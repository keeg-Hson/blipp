# Authenticated ingestion and publishing

The iOS recorder still keeps its source clips in the app sandbox. The backend accepts a rendered composition as one segment, or accepts private source segments with an edit manifest when server-side editing is needed. The intended iOS path is to upload the rendered MP4, using its video track duration rounded down to milliseconds with a full-frame crop and a single edit. That preserves the crop and edit decisions already applied by AVFoundation. The API cannot inspect the local edits behind a baked composition. This implementation supplies the backend and API contract. Mobile sign-in, the upload UI, and CDN delivery are separate integration work. See the [lifecycle contract](lifecycle.md) for feed visibility, deletion and operations. The [desktop preview](../preview/README.md) exercises this API with webcam segments, an ordered edit manifest and separate local creator, moderator and viewer accounts.

## HTTP contract

All requests require a bearer access token from the configured issuer for the Blipp API audience. IDs are UUIDs. Generate and retain them before sending requests so a lost response can be retried.

| Route | Authorization and behavior |
|---|---|
| `PUT /v1/capture-sessions/:session` | Creates an account-scoped draft with a one-hour lifetime. The same UUID returns the existing session for that account. Ten active sessions per account. |
| `GET /v1/capture-sessions/:session` | Owner only. Returns segment receipt metadata. Does not return storage URLs. |
| `PUT /v1/capture-sessions/:session/segments/:segment` | Owner of an active, unsealed draft. Body is `{ "bytes": 1234, "sha256": "<lowercase hex>" }`. Returns a token expiring within five minutes, or confirmation of a prior receipt. |
| `PUT /v1/capture-sessions/:session/segments/:segment/bytes` | Owner with the matching `Blipp-Upload-Token`. Send the reserved byte length as `Content-Length` and use `application/octet-stream`. |
| `POST /v1/capture-sessions/:session/publish` | Owner only. Seals the session and queues one job. Returns `202` with an ID and current state. |
| `GET /v1/videos/:video` | Owner only. Returns processing and publication status. |
| `GET /v1/videos/:video/playback` | Authenticated audience. Only returns the reviewed and published rendition. Supports a single byte range. |
| `GET /v1/moderation/videos`, `GET /v1/moderation/videos/:video/playback` | Moderator only. Review queue and private preview of a processed candidate. |
| `POST /v1/videos/:video/reports` | Authenticated viewer of a published video. Body carries a fixed `reason` of `abuse`, `privacy`, `spam`, or `other`. An identical retry is safe. |
| `GET /v1/moderation/reports` | Moderator only. Lists published videos with report counts. |
| `PUT /v1/moderation/videos/:video/decision` | Moderator only. `approve` or `reject` a candidate, or `takedown` a published video. Records each action with the moderator and time. |

Publication example:

```json
{
  "requestId": "8e1bc7d6-a754-4509-a63c-83aa80d89eff",
  "manifest": {
    "edits": [
      { "segment": "d6fe3490-51e6-4627-ae0f-f69b99136f98", "startMs": 0, "endMs": 1200 }
    ],
    "crop": { "x": 0.5, "y": 0.5, "zoom": 1 }
  }
}
```

An edit visits each selected segment at most once. Array order is playback order. Bounds are relative to the first video timestamp. Crop positions run from 0 to 1 and zoom from 1 to 3 after aspect fill into a 720×1280 frame. Each edit must be at least 100 ms and the total at most 15 seconds. A submission can reference at most 20 segments totaling at most 32 MiB. The same byte budget applies to live reservations and completed uploads per session.

## Authorization, replay, and retry

Per-account budgets allow ten open sessions, 30 session creations an hour, 256 MiB of upload reservations a day, 20 submissions a day, and 20 reports a day. The service admits up to 100 queued, processing, or review videos across accounts. Deletion does not restore budget. Exact retries do not consume new budget. These are usage budgets. Apply request and response rate controls at the ingress for reads, invalid attempts, and repeated valid requests.

- The bearer identity supplies the account. Client-provided IDs carry no authority. Session and segment queries scope by account and session. Workers resolve storage keys through those same relationships. Submission never accepts an object key or URL.
- An HMAC binds the upload token to the owner, session, segment, server-generated object key, byte count, SHA-256 and expiry. The token requires a valid bearer for the same account. Admission validates grant and length before buffering, then validates again under the session lock before storing. The first receipt is a conditional write to private intake. If the write succeeded before its database transaction failed, the same bytes can finish receipt while the grant is live, after the object checksum and size are confirmed.
- While live, a replay with the same account, scope and exact bytes acknowledges the existing receipt without writing again. A different token, account, object, size or digest fails. Expired grants fail even for received uploads. An authenticated draft read reconciles an uncertain receipt after expiry. For an unreceived expired reservation, use a fresh segment ID in an active session.
- Publish retries require the same account, session, request UUID and manifest. An exact retry returns the existing job after sealing or session expiration. Changing the UUID or any edit conflicts. Approval retries with the same decision acknowledge the existing result. No public path serves originals or pending renditions.

## Media boundary

The coordinator validates stored byte count and SHA-256 before handing each job to a parser container. The parser gets a private spool and has no network, cloud credentials, database credentials or container socket. Its filesystem is read-only outside the private spool and bounded temporary storage. Compose caps CPU, memory, process count and per-file size. The commands also cap runtime, allocation size, output logging and threads. Keep one coordinator and one parser per spool. This is process and container isolation on a trusted host.

The parser uses FFprobe to inspect the actual MOV/MP4-family container and permits one H.264 or HEVC video track and optional AAC. It checks dimensions, duration and actual per-track edit ranges, then decodes and renders the selected timeline. The worker checks the resulting H.264/AAC MP4 for expected dimensions, duration and track types before review. A malformed input, invalid edit, decode error or failed output check cannot reach review. Operational failures retry with distinct leases and private output keys. Only the lease holder can move its rendition into review. Moderator approval opens authenticated playback for the configured launch audience, currently every authenticated account.

The checksum authenticates neither the capture source nor the scene. It binds receipt and processing to the byte sequence declared by the authenticated uploader. A capture session is authorization to submit media. The server can verify account, scope, storage integrity, edit eligibility, media properties, processing outcome and publication state. It cannot establish that the official hold gesture occurred, that a device camera supplied the bytes, or that a physical camera saw a live scene.

## Platform integrity signals

**iOS · Apple App Attest.** Evaluate App Attest for higher-risk session creation or publish requests. Enroll a per-install key with server-verified attestation bound to a fresh server challenge. For assertions, bind a fresh challenge to a canonical action digest covering the account, session, request ID and manifest or checksums. Verify the app identity, environment, signature and monotonic counter server-side. Associate keys with their enrolled account and store verified results with the operation when acknowledging exact retries.

**Android · Google Play Integrity.** The current app targets iOS. For an Android release distributed through Play, evaluate Standard requests using a canonical action digest as the request hash. Decode and verify verdicts on the server, checking package, expected request hash, timestamp, app recognition and device verdict. Retain server-side operation replay and idempotency checks even with Google's replay protection. Evaluate licensing only if Play distribution is a product requirement.

Start both integrations in observation mode before relying on signal coverage. A strong signal can inform abuse triage, quota decisions or review priority. A missing signal on unsupported devices or during outages can retain normal authorization and mandatory review with baseline limits. If enforcement is adopted later, separately classify invalid/replayed assertions and temporary provider errors. Deny an invalid asserted proof on routes that require it and allow an exact retry of an already accepted operation without consuming a second challenge. Neither provider proves which camera captured a frame, the timing or origin of the bytes, or the authenticity of the depicted scene. Provider integrations and policy enforcement are deferred.

Apple and Google references:

- [Apple · Establishing your app’s integrity](https://developer.apple.com/documentation/devicecheck/establishing-your-app-s-integrity)
- [Google · Standard Play Integrity requests](https://developer.android.com/google/play/integrity/standard)
