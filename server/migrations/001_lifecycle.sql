BEGIN;

ALTER TABLE capture_sessions ADD COLUMN state text NOT NULL DEFAULT 'open'
    CHECK (state IN ('open', 'sealed', 'expired', 'deleted'));
UPDATE capture_sessions s SET state='sealed'
WHERE EXISTS (SELECT 1 FROM videos v WHERE v.owner=s.owner AND v.session_id=s.id);

ALTER TABLE videos DROP CONSTRAINT videos_state_check;
ALTER TABLE videos ADD CONSTRAINT videos_state_check
    CHECK (state IN ('queued', 'processing', 'review', 'rejected', 'failed', 'published', 'deleted'));
ALTER TABLE videos ADD COLUMN thumbnail_key text UNIQUE,
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN published_at timestamptz,
    ADD COLUMN deleted_at timestamptz;
UPDATE videos SET published_at=date_trunc('milliseconds', coalesce(reviewed_at, now())) WHERE state='published';

CREATE INDEX published_feed ON videos (published_at DESC, id DESC) WHERE state='published';
CREATE INDEX open_session_expiry ON capture_sessions (expires_at) WHERE state='open';

CREATE TABLE media_cleanup (
    bucket text NOT NULL CHECK (bucket IN ('intake', 'playback')),
    object_key text NOT NULL,
    reason text NOT NULL CHECK (reason IN ('expired', 'deleted', 'finished', 'orphan')),
    due_at timestamptz NOT NULL,
    failures integer NOT NULL DEFAULT 0,
    PRIMARY KEY (bucket, object_key)
);
CREATE INDEX media_cleanup_due ON media_cleanup (due_at);

CREATE FUNCTION enforce_video_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.state = NEW.state OR NEW.state = 'deleted'
      OR (OLD.state = 'queued' AND NEW.state = 'processing')
      OR (OLD.state = 'processing' AND NEW.state IN ('queued', 'review', 'failed'))
      OR (OLD.state = 'review' AND NEW.state IN ('published', 'rejected')) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Invalid video lifecycle transition';
END;
$$;
CREATE TRIGGER video_transition BEFORE UPDATE OF state ON videos
    FOR EACH ROW EXECUTE FUNCTION enforce_video_transition();

CREATE FUNCTION enforce_session_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.state = NEW.state OR NEW.state = 'deleted'
      OR (OLD.state = 'open' AND NEW.state IN ('sealed', 'expired')) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Invalid capture session lifecycle transition';
END;
$$;
CREATE TRIGGER session_transition BEFORE UPDATE OF state ON capture_sessions
    FOR EACH ROW EXECUTE FUNCTION enforce_session_transition();

COMMIT;
