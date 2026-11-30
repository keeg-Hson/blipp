BEGIN;

ALTER TABLE capture_sessions ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE segments ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX capture_recent_by_owner ON capture_sessions (owner, created_at);
CREATE INDEX segment_recent_by_owner ON segments (owner, created_at);
CREATE INDEX submission_recent_by_owner ON videos (owner, created_at);

CREATE TABLE video_reports (
    video_id uuid NOT NULL REFERENCES videos (id),
    reporter text NOT NULL,
    reason text NOT NULL CHECK (reason IN ('abuse','privacy','spam','other')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (video_id, reporter)
);
CREATE INDEX report_recent_by_account ON video_reports (reporter, created_at);

CREATE TABLE moderation_actions (
    video_id uuid NOT NULL REFERENCES videos (id),
    action text NOT NULL CHECK (action IN ('approve','reject','takedown')),
    actor text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (video_id, action)
);

CREATE OR REPLACE FUNCTION enforce_video_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.state = NEW.state OR NEW.state = 'deleted'
      OR (OLD.state = 'queued' AND NEW.state = 'processing')
      OR (OLD.state = 'processing' AND NEW.state IN ('queued', 'review', 'failed'))
      OR (OLD.state = 'review' AND NEW.state IN ('published', 'rejected'))
      OR (OLD.state = 'published' AND NEW.state = 'rejected') THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Invalid video lifecycle transition';
END;
$$;

COMMIT;
