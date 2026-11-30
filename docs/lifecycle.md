# Media lifecycle and deletion

PostgreSQL owns state for capture sessions, publication, work leases and cleanup. The database rejects invalid session and video transitions. The API and coordinator keep state changes and cleanup intents in the same transaction.

| Resource | Valid transitions |
|---|---|
| Capture session | `open → sealed` after submission or `open → expired` at expiry. Any state can go to terminal `deleted`. Expiration blocks new operations even before the cleanup loop marks the row. |
| Segment | A reservation can receive the exact authorized object once while the session is open. Receipt is immutable. Source cleanup becomes eligible when processing completes or terminally fails, or when the session expires or is deleted. Cleanup includes unreceived reservations because storage may have committed before receipt was recorded. |
| Video | `queued → processing`. Processing can retry as `queued`, move to `review` after both outputs are stored, or end as `failed`. Review can move to `published` or `rejected`. A moderator can take a published video down into `rejected`. Any state can go to terminal `deleted`. |
| Cleanup | A durable outbox entry becomes eligible at its due time. It is removed only after an idempotent object delete succeeds. Errors delay the next attempt with exponential backoff capped at one hour. |

Publishing seals the session and creates one video and queue entry in a single transaction. The original request ID and identical manifest return the existing video. Changed submissions conflict. After deletion, a publish replay returns HTTP 410. Owners can repeat either delete endpoint without generating a new job.

Processing claims one job with `FOR UPDATE SKIP LOCKED`. Each attempt gets a three-minute lease and unique output paths, and records cleanup intents before writing anything to object storage. A duplicate delivery cannot claim a live lease. After a crash, the next worker can reclaim an expired lease and exhausted attempts fail after the third claim. A stale worker cannot attach media. It needs the current unexpired lease and the video row lock before it writes either rendition. A confirmed attachment removes the orphan cleanup intents in the same transaction. A crash or ambiguous storage write leaves the intents intact.

Deletion takes the same video row lock, atomically writes a terminal tombstone, and clears links to both output assets. A worker that already holds that lock can finish its transaction before deletion. In that case deletion sees and schedules both assets. If deletion acquires the lock first, the worker cannot write or attach output afterward. A previously queued job cannot move a tombstone back into the feed.

## Feed and access

The initial audience is every authenticated account. Feed, playback and thumbnails use the same published-state predicate. Processing, review, rejection, failure and deletion are all hidden from that audience. The separate review endpoint requires a moderator and only streams the review rendition. Historical published clips predating thumbnail generation stay playable and have no thumbnail until one is backfilled.

The feed returns up to 20 newest items per page. Pass both `before` and `id` from `next` as query parameters to continue. Every media fetch rechecks state and returns `Cache-Control: private, no-store`. There are no client-facing storage URLs or reusable signed playback URLs in this release. Never configure a CDN to cache these routes. If infrastructure previously cached a route, purge it during migration. Any future cached delivery must check revocation at the edge or document its purge and token-expiry windows before enabling it.

## Deletion propagation

1. **API and feed.** New requests see the tombstone as soon as deletion commits. A stream that already passed authorization can finish, and bytes a client already downloaded cannot be recalled.
2. **Object storage.** The independent cleanup loop checks due work once per second when idle. Received source objects and attached renditions are immediately eligible. Unconfirmed uploads have up to five minutes of grace, and orphaned attempt outputs are due five minutes after lease expiry, up to eight minutes after claim. Those windows allow an in-flight storage request with an ambiguous result to settle. Storage failures or backlog can extend physical deletion. Default to dedicated unversioned buckets so a successful delete removes the object. On a versioned bucket, a delete marker hides the current object and noncurrent data remains until a configured lifecycle rule removes it. Track that retention separately. Use periodic storage inventory to reconcile unexpected keys outside the tracked outbox, and never remove a live lease's candidate or an attached asset.
3. **Caches.** The first release does not cache authenticated delivery. An accidental edge cache should be purged for both playback and thumbnail paths. Clients may hold previously downloaded bytes.
4. **Backups.** Keep database backups and any separately backed-up media under a defined retention window. A 30-day ceiling is the proposed deployment policy. Neither storage lifecycle rules nor backup retention are provisioned by this repository. Export deletion tombstones to a protected recovery location outside the backup set before relying on point-in-time restores. Restore with API and workers stopped, replay all later tombstones and cleanup intents, and verify published state before reopening traffic. Offline copies expire under the backup provider's policy.

## Operations

A moderator can scrape `GET /v1/operations/metrics` as Prometheus text. It reports queued work older than five minutes, expired leases, videos in processing failure, orphan candidates, due cleanup, oldest due age, cleanup retries and expired drafts awaiting collection. Orphan candidates are tracked attempt keys that may exist. The metric does not count physical objects or replace bucket inventory. Alert on growing age or repeated retries. Deploy workers with bounded storage request timeouts and the no-network media parser. Logs use fixed messages and route templates or attempt counts. Do not capture Authorization, upload grants, signed URLs, storage errors, or request bodies at the ingress or in observability middleware.
