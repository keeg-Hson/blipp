# Blipp architecture decision

Status: proposed. The repository was empty at the time of the decision.

## Initial stack

Start iOS-first with Swift, SwiftUI and AVFoundation. Use a TypeScript REST API and one isolated FFmpeg worker on managed containers, managed authentication and PostgreSQL, and private S3-compatible storage with a CDN. Keep the API and worker together and use PostgreSQL for durable work. Start with one normalized fast-start H.264/AAC MP4 and poster per post. Android would use CameraX and Media3. Sharing UI across platforms still leaves capture lifecycle, editing and export pipelines to implement and test on each platform.

## Clip path

```mermaid
flowchart LR
    subgraph Client["Client device · client-controlled"]
        Camera["Hold/release → private segments"]
        Edit["Trim, crop, delete and reorder"]
        Export["Compose one MP4"]
        Camera --> Edit --> Export
    end
    subgraph Service["Blipp service · authenticated API and service roles"]
        API["REST API"]
        DB["PostgreSQL"]
        Intake["Private intake"]
        Worker["Isolated FFmpeg worker"]
        Review["Moderation gate"]
        Media["Private MP4 and poster"]
        API <--> DB
        DB --> Worker
        Intake --> Worker
        Worker --> Media
        Worker --> Review --> DB
    end
    Export -->|"Trust boundary · authenticated create and finalize"| API
    Export -->|"Trust boundary · object-scoped upload grant"| Intake
    Media -->|"Trust boundary · private origin access"| CDN["CDN · validates delivery grants"]
    API -->|"Trust boundary · authorized feed and playback grant"| Viewer["Viewer device · loops MP4"]
    CDN -->|"Trust boundary · authorized delivery"| Viewer
```

## Capture and editing

Record short files in Application Support. Persist order, time ranges and a normalized crop in a draft manifest. Both playback preview and final local export use the same AVComposition and AVVideoComposition builder. Render only at export time. On-device composition keeps unused footage on the device and saves upload bandwidth at the cost of battery, export latency and temporary disk space. The official creation flow starts at the camera and has no media import. See [recorder details](recorder.md).

## API, storage and processing

See the [implemented ingestion contract](ingestion.md) for upload retries, private worker processing and moderator approval. The initial backend proxies authenticated playback while CDN delivery remains a deployment decision.

Validate identity tokens on every authenticated route and resolve owner IDs server-side. Allocate a random intake key and give the owner a short-lived, write-only, size-limited grant for that object. Enforce quotas and expiration. Finalization checks ownership and object completion, pins an immutable object version or copies to a write-protected key, and transactionally creates the post and job. Use idempotency keys for retries. Keep accounts, uploads, posts, assets, jobs, reports and audit actions in PostgreSQL. Keep visibility, processing and moderation states separate.

Use leased jobs with bounded retries and stable output keys. Limit input size, dimensions, tracks, decoded duration, memory, CPU and disk. Deny worker network access. Validate decodable input, normalize orientation and format, strip source metadata and generate a poster. Apply the same final duration and framing constraints as the editor. Publish only after processing and moderation pass. Expire abandoned uploads and reconcile orphaned objects. Monitor queue age, failure rate and deletion backlog.

Use cursor pagination by publication time and post ID. Apply identical audience and moderation checks for feed and direct playback, and give eligible viewers short-lived CDN credentials. The CDN reads only the private playback origin. Native players use byte ranges and loop the visible item. Start with a single rendition and measure startup and stalls before adding adaptive streaming.

## Moderation and deletion

Start with reports, a role-restricted review queue, and audited approvals, restrictions and takedowns. Use pre-publication review for an invite-only release if staffing allows. Deletion hides the post and cuts off new credentials immediately. A terminal deletion marker prevents late jobs from republishing it. Remove intake, playback, poster, object versions and temporary artifacts through idempotent cleanup. Purge CDN entries where supported. Previously issued credentials can survive until expiration or revocation. Keep backup and moderation evidence retention bounded and reapply deletion markers after restores. Viewer downloads cannot be recalled.

## Verification and product choices

The server can verify account authorization, the exact object version processed, measured media limits, and visibility and moderation rules. Permissions, capture behavior and on-device edits depend on the client. Platform attestation can raise confidence in the client but cannot prove that each frame came from a physical camera in that session, that a modified client followed the workflow, or that the camera saw a live scene.

Open decisions include launch platforms, minimum and maximum clip length, raw recording and segment caps, draft expiry and post-publication retention, audience visibility, and moderation coverage and evidence retention. Prototype with iOS, a 15-second raw draft budget, local-only drafts and an invite-only audience. Validate capture interruption, preview/export parity and looping on physical hardware before expanding the release.
