CREATE TABLE capture_sessions (
    id uuid NOT NULL,
    owner text NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '1 hour'),
    PRIMARY KEY (owner, id)
);

CREATE TABLE segments (
    owner text NOT NULL,
    session_id uuid NOT NULL,
    id uuid NOT NULL,
    object_key text NOT NULL UNIQUE,
    bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 33554432),
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    expires_at timestamptz NOT NULL,
    received boolean NOT NULL DEFAULT false,
    PRIMARY KEY (owner, session_id, id),
    FOREIGN KEY (owner, session_id) REFERENCES capture_sessions (owner, id)
);

CREATE TABLE videos (
    id uuid PRIMARY KEY,
    owner text NOT NULL,
    session_id uuid NOT NULL,
    request_id uuid NOT NULL,
    manifest jsonb NOT NULL,
    state text NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'processing', 'review', 'rejected', 'failed', 'published')),
    attempts integer NOT NULL DEFAULT 0,
    lease uuid,
    lease_until timestamptz,
    playback_key text UNIQUE,
    reviewed_by text,
    reviewed_at timestamptz,
    UNIQUE (owner, session_id),
    FOREIGN KEY (owner, session_id) REFERENCES capture_sessions (owner, id)
);

CREATE INDEX video_job_queue ON videos (state, lease_until) WHERE state IN ('queued', 'processing');
