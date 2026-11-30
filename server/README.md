# Blipp ingestion service

Run from this directory with Node 24 and PostgreSQL. On an empty database, apply `schema.sql` followed by all numbered files under `migrations/` in order using a migration role. For existing databases, stop the API and coordinator and apply only outstanding migrations in order. Give the API and coordinator service credentials only the database permissions they need. Terminate TLS at your ingress and point the API to an identity provider issuing short-lived RS256 or ES256 access tokens for its dedicated audience.

Use two private S3 buckets with public access blocked. Give the API role conditional intake writes, intake HEAD for receipt recovery, and playback reads. Give the coordinator role intake reads and deletes, and playback writes and deletes. Bucket policy should prevent overwriting intake and playback keys. The parser has neither service role. Configure intake expiration with enough time for interrupted uploads and queued jobs, and reconcile unreferenced private playback objects against the database before removing them. Never enable public reads on either bucket.

Create local `api.env` and `worker.env` or inject the same variables through your environment manager.

| Variables | Process |
|---|---|
| `DATABASE_URL`, `AWS_REGION`, `BLIPP_INTAKE_BUCKET`, `BLIPP_PLAYBACK_BUCKET` | API and coordinator |
| `S3_ENDPOINT` | Optional HTTPS endpoint for compatible storage. Requires conditional puts and SHA-256 checksum support. |
| `BLIPP_AUTH_ISSUER`, `BLIPP_AUTH_AUDIENCE`, `BLIPP_JWKS_URL` | API token verification |
| `BLIPP_GRANT_SECRET` | API secret containing 32 random bytes as 64 hex characters |
| `BLIPP_MODERATORS` | API comma-separated subject IDs. An empty list leaves every successful job in review. |

Run `docker compose up --build` with the environment files supplied. The API listens on localhost port 8080 by default. Keep the no-network parser controls from Compose if deploying elsewhere. Use a capacity-limited spool and remove abandoned job directories after stopping the spool's processes. Monitor storage, queue age, repeated failures and abandoned outputs. Put identity-aware rate limiting at the ingress in addition to the API's concurrent upload and session limits.

For local verification, install FFmpeg with libx264 available. Run `npm ci`, `npm run check`, and `BLIPP_TEST_DATABASE_URL=<disposable PostgreSQL URL> npm test`. The integration tests create and drop an isolated schema, inject test identities and use persistent local filesystem buckets while exercising the PostgreSQL queue, cleanup outbox, API routes and FFmpeg. See the [API and trust contract](../docs/ingestion.md).

See the [lifecycle and operations contract](../docs/lifecycle.md) for visibility, storage and backup deletion, and metrics.
