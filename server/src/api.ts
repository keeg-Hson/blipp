import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import Fastify, { type FastifyReply, type FastifyRequest, type FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { scheduleOutput, scheduleSources, withTransaction as transaction } from './lifecycle.js';

export const maxBytes = 32 * 1024 * 1024;
export const maxDuration = 15_000;
export const maxSegments = 20;
const grantLifetime = 300;
const uuid = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const segmentRequest = z.strictObject({ bytes: z.int().min(1).max(maxBytes), sha256: digest });
const edit = z.strictObject({
  segment: uuid,
  startMs: z.int().min(0).max(maxDuration),
  endMs: z.int().min(1).max(maxDuration),
});
export const manifestSchema = z.strictObject({
  edits: z.array(edit).min(1).max(maxSegments),
  crop: z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), zoom: z.number().min(1).max(3) }),
}).superRefine(({ edits }, ctx) => {
  const total = edits.reduce((sum, e) => sum + e.endMs - e.startMs, 0);
  if (total > maxDuration || edits.some(e => e.endMs - e.startMs < 100) ||
      new Set(edits.map(e => e.segment)).size !== edits.length) {
    ctx.addIssue({ code: 'custom', message: 'Invalid edit timeline' });
  }
});
export type Manifest = z.infer<typeof manifestSchema>;
const publishRequest = z.strictObject({ requestId: uuid, manifest: manifestSchema });
const reviewRequest = z.strictObject({ decision: z.enum(['approve', 'reject', 'takedown']) });
const reportRequest = z.strictObject({ reason: z.enum(['abuse', 'privacy', 'spam', 'other']) });

export type Principal = { user: string; moderator: boolean };
export type Media = {
  putIntake(key: string, data: Buffer, checksum: string): Promise<void>;
  playback(key: string, range?: string): Promise<{ body: Readable; length: number; contentRange?: string }>;
};
export type Segment = {
  owner: string; session_id: string; id: string; object_key: string;
  bytes: number; sha256: string; expires_at: Date; received: boolean;
};
type Video = { id: string; request_id: string; manifest: Manifest; state: string; playback_key: string | null; thumbnail_key: string | null };
type Session = { id: string; expires_at: Date; state: 'open' | 'sealed' | 'expired' | 'deleted' };
const audience = "state='published' AND playback_key IS NOT NULL";
const feedCursor = z.strictObject({ before: z.iso.datetime().optional(), id: uuid.optional() })
  .refine(value => Boolean(value.before) === Boolean(value.id));

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}
function requireRow<T>(row: T | undefined): T {
  if (row === undefined) throw new HttpError(404, 'Not found');
  return row;
}
function conflict(message: string): never { throw new HttpError(409, message); }
export function hash(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex'); }
function grant(secret: Buffer, s: Segment) {
  return createHmac('sha256', secret).update(JSON.stringify([
    'blipp-upload-v1', s.owner, s.session_id, s.id, s.object_key, s.bytes, s.sha256, s.expires_at.toISOString(),
  ])).digest('hex');
}
function validGrant(secret: Buffer, s: Segment, token: unknown) {
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) &&
    timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(grant(secret, s), 'hex'));
}

declare module 'fastify' {
  interface FastifyContextConfig { desktopPublic?: boolean }
}

export function makeApi(options: {
  db: Pool; media: Media; grantSecret: Buffer;
  authenticate: (authorization: string | undefined) => Promise<Principal>;
  now?: () => number;
  desktop?: {
    permit: (request: FastifyRequest) => void;
    publicRoutes: (api: FastifyInstance) => void;
  };
}) {
  const { db, media, grantSecret } = options;
  const now = options.now ?? Date.now;
  const api = Fastify({ bodyLimit: 16 * 1024, requestTimeout: 30_000, logger: false });
  const principals = new WeakMap<FastifyRequest, Principal>();
  const bufferedUploads = new Set<FastifyRequest>();
  api.addHook('onResponse', async req => { bufferedUploads.delete(req); });
  api.addHook('onRequestAbort', async req => { bufferedUploads.delete(req); });
  api.addHook('onRequest', async req => {
    options.desktop?.permit(req);
    if (options.desktop && req.routeOptions.config.desktopPublic === true) return;
    principals.set(req, await options.authenticate(req.headers.authorization));
  });
  api.addHook('onSend', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
  api.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  api.setErrorHandler((error, req, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: error.message });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'Invalid request' });
    const status = (error as { statusCode?: number } | null)?.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'Invalid request' });
    }
    console.error('API request failed', { route: req.routeOptions.url, method: req.method });
    return reply.code(500).send({ error: 'Internal error' });
  });

  function owner(req: FastifyRequest) { return principals.get(req)!.user; }
  function moderator(req: FastifyRequest) {
    if (!principals.get(req)!.moderator) throw new HttpError(403, 'Moderator required');
  }
  function sessionId(req: FastifyRequest) { return z.object({ session: uuid }).parse(req.params).session; }
  async function lockSession(tx: PoolClient, user: string, id: string) {
    return requireRow((await tx.query<Session>(
      'SELECT id, expires_at, state FROM capture_sessions WHERE owner=$1 AND id=$2 FOR UPDATE', [user, id],
    )).rows[0]);
  }
  function active(s: Session) {
    if (s.state === 'deleted' || s.state === 'expired' || (s.state === 'open' && s.expires_at.getTime() <= now())) {
      throw new HttpError(410, 'Capture session unavailable');
    }
  }
  function ensureDraft(session: Session) {
    if (session.state !== 'open') conflict('Capture session is sealed');
  }
  async function getSegment(tx: Pool | PoolClient, user: string, session: string, id: string) {
    return requireRow((await tx.query<Segment>(
      'SELECT * FROM segments WHERE owner=$1 AND session_id=$2 AND id=$3', [user, session, id],
    )).rows[0]);
  }

  async function lockAccount(tx: PoolClient, user: string) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [user]);
  }

  api.put('/v1/capture-sessions/:session', async req => {
    const user = owner(req), id = sessionId(req);
    return transaction(db, async tx => {
      await lockAccount(tx, user);
      const existing = (await tx.query<Session>(
        'SELECT id, expires_at, state FROM capture_sessions WHERE owner=$1 AND id=$2', [user, id],
      )).rows[0];
      if (existing) return existing;
      const recent = await tx.query(
        "SELECT 1 FROM capture_sessions WHERE owner=$1 AND created_at > now()-interval '1 hour' LIMIT 30", [user],
      );
      if (recent.rowCount === 30) throw new HttpError(429, 'Capture session rate exceeded');
      const limit = await tx.query("SELECT 1 FROM capture_sessions WHERE owner=$1 AND state='open' AND expires_at > now() LIMIT 10", [user]);
      if ((limit.rowCount ?? 0) >= 10) throw new HttpError(429, 'Too many active capture sessions');
      return (await tx.query<Session>(
        'INSERT INTO capture_sessions (owner,id) VALUES ($1,$2) RETURNING id, expires_at, state', [user, id],
      )).rows[0];
    });
  });

  api.get('/v1/capture-sessions/:session', async req => {
    const user = owner(req), id = sessionId(req);
    const session = requireRow((await db.query<Session>(
      'SELECT id, expires_at, state FROM capture_sessions WHERE owner=$1 AND id=$2', [user, id],
    )).rows[0]);
    if (session.state === 'deleted') return { ...session, segments: [] };
    const segments = (await db.query(
      'SELECT id, bytes, sha256, received, expires_at FROM segments WHERE owner=$1 AND session_id=$2 ORDER BY id',
      [user, id],
    )).rows;
    return { ...session, segments };
  });

  api.put('/v1/capture-sessions/:session/segments/:segment', async req => {
    const user = owner(req), session = sessionId(req);
    const id = z.object({ segment: uuid }).parse(req.params).segment;
    const input = segmentRequest.parse(req.body);
    return transaction(db, async tx => {
      await lockAccount(tx, user);
      const capture = await lockSession(tx, user, session);
      const existing = (await tx.query<Segment>(
        'SELECT * FROM segments WHERE owner=$1 AND session_id=$2 AND id=$3', [user, session, id],
      )).rows[0];
      if (existing && (existing.bytes !== input.bytes || existing.sha256 !== input.sha256)) conflict('Segment ID already bound');
      if (capture.state === 'deleted') active(capture);
      if (existing?.received) return { id, received: true };
      active(capture);
      ensureDraft(capture);
      if (!existing && (await tx.query(
        'SELECT 1 FROM segments WHERE owner=$1 AND session_id=$2 LIMIT 40', [user, session],
      )).rowCount === 40) throw new HttpError(429, 'Segment reservation limit reached');
      const usage = (await tx.query<{ count: number; bytes: number }>(
        'SELECT count(*)::int AS count, coalesce(sum(bytes),0)::int AS bytes FROM segments WHERE owner=$1 AND session_id=$2 AND (received OR expires_at > now())',
        [user, session],
      )).rows[0]!;
      if (!existing && (usage.count >= maxSegments || usage.bytes + input.bytes > maxBytes)) {
        throw new HttpError(429, 'Capture session capacity reached');
      }
      if (!existing) {
        const reserved = (await tx.query<{ bytes: string }>(`
          SELECT coalesce(sum(bytes),0) AS bytes FROM segments
          WHERE owner=$1 AND created_at > now()-interval '1 day'
        `, [user])).rows[0]!;
        if (Number(reserved.bytes) + input.bytes > 8 * maxBytes) {
          throw new HttpError(429, 'Daily upload reservation limit reached');
        }
      }
      const expires = new Date(Math.min(now() + grantLifetime * 1000, capture.expires_at.getTime()));
      const s = existing ?? requireRow((await tx.query<Segment>(
        `INSERT INTO segments (owner,session_id,id,object_key,bytes,sha256,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [user, session, id, 'intake/' + randomUUID(), input.bytes, input.sha256, expires],
      )).rows[0]);
      if (s.expires_at.getTime() <= now()) throw new HttpError(410, 'Upload authorization expired');
      return { id, received: false, token: grant(grantSecret, s), expiresAt: s.expires_at };
    });
  });

  api.put('/v1/capture-sessions/:session/segments/:segment/bytes', {
    bodyLimit: maxBytes,
    preParsing: async (req, _reply, payload) => {
      const session = sessionId(req);
      const id = z.object({ segment: uuid }).parse(req.params).segment;
      const s = await getSegment(db, owner(req), session, id);
      if (!validGrant(grantSecret, s, req.headers['blipp-upload-token'])) throw new HttpError(403, 'Invalid upload authorization');
      if (s.expires_at.getTime() <= now()) throw new HttpError(410, 'Upload authorization expired');
      if (req.headers['content-type'] !== 'application/octet-stream' ||
          req.headers['content-length'] !== String(s.bytes)) throw new HttpError(400, 'Incorrect upload type or length');
      if (bufferedUploads.size >= 4) throw new HttpError(429, 'Upload capacity reached; retry shortly');
      bufferedUploads.add(req);
      return payload;
    },
  }, async req => {
    const user = owner(req), session = sessionId(req);
    const id = z.object({ segment: uuid }).parse(req.params).segment;
    return transaction(db, async tx => {
      const capture = await lockSession(tx, user, session);
      const s = await getSegment(tx, user, session, id);
      if (!validGrant(grantSecret, s, req.headers['blipp-upload-token'])) throw new HttpError(403, 'Invalid upload authorization');
      active(capture);
      if (s.expires_at.getTime() <= now()) throw new HttpError(410, 'Upload authorization expired');
      if (!Buffer.isBuffer(req.body) || req.body.length !== s.bytes || hash(req.body) !== s.sha256) {
        throw new HttpError(422, 'Upload does not match the authorized bytes');
      }
      if (!s.received) {
        ensureDraft(capture);
        await media.putIntake(s.object_key, req.body, s.sha256);
        await tx.query('UPDATE segments SET received=true WHERE owner=$1 AND session_id=$2 AND id=$3', [user, session, id]);
      }
      return { id, received: true };
    });
  });

  api.post('/v1/capture-sessions/:session/publish', async (req, reply) => {
    const user = owner(req), session = sessionId(req);
    const { requestId, manifest } = publishRequest.parse(req.body);
    const video = await transaction(db, async tx => {
      await lockAccount(tx, user);
      const capture = await lockSession(tx, user, session);
      // JSONB equality ignores object member order and preserves edit array order.
      const existing = (await tx.query<Video & { same: boolean }>(
        'SELECT *, manifest = $3::jsonb AS same FROM videos WHERE owner=$1 AND session_id=$2',
        [user, session, JSON.stringify(manifest)],
      )).rows[0];
      if (existing) {
        if (existing.state === 'deleted') throw new HttpError(410, 'Video deleted');
        if (!existing.same || existing.request_id !== requestId) conflict('Capture session already submitted');
        return existing;
      }
      active(capture);
      ensureDraft(capture);
      const ids = manifest.edits.map(e => e.segment);
      const segments = await tx.query<Pick<Segment, 'bytes'>>(
        'SELECT bytes FROM segments WHERE owner=$1 AND session_id=$2 AND received AND id=ANY($3::uuid[])', [user, session, ids],
      );
      if (segments.rowCount !== ids.length) throw new HttpError(422, 'Manifest references an unavailable segment');
      if (segments.rows.reduce((sum, row) => sum + row.bytes, 0) > maxBytes) {
        throw new HttpError(422, 'Combined segment byte limit exceeded');
      }
      const recent = await tx.query(
        "SELECT 1 FROM videos WHERE owner=$1 AND created_at > now()-interval '1 day' LIMIT 20", [user],
      );
      if (recent.rowCount === 20) throw new HttpError(429, 'Daily submission limit reached');
      // The two-int lock namespace is independent of account locks.
      await tx.query('SELECT pg_advisory_xact_lock(54641, 1)');
      const backlog = await tx.query("SELECT 1 FROM videos WHERE state IN ('queued','processing','review') LIMIT 100");
      if (backlog.rowCount === 100) throw new HttpError(503, 'Publication queue is full; retry later');
      await tx.query("UPDATE capture_sessions SET state='sealed' WHERE owner=$1 AND id=$2", [user, session]);
      return requireRow((await tx.query<Video>(
        'INSERT INTO videos(id,owner,session_id,request_id,manifest) VALUES($1,$2,$3,$4,$5) RETURNING *',
        [randomUUID(), user, session, requestId, manifest],
      )).rows[0]);
    });
    return reply.code(202).send({ id: video.id, state: video.state });
  });

  api.get('/v1/videos/:video', async req => {
    const id = z.object({ video: uuid }).parse(req.params).video;
    return requireRow((await db.query('SELECT id, state FROM videos WHERE id=$1 AND owner=$2', [id, owner(req)])).rows[0]);
  });

  api.post('/v1/videos/:video/reports', async (req, reply) => {
    const id = z.object({ video: uuid }).parse(req.params).video;
    const { reason } = reportRequest.parse(req.body);
    const user = owner(req);
    await transaction(db, async tx => {
      await lockAccount(tx, user);
      const existing = (await tx.query<{ reason: string }>(
        'SELECT reason FROM video_reports WHERE video_id=$1 AND reporter=$2', [id, user],
      )).rows[0];
      if (existing) {
        if (existing.reason !== reason) conflict('Video already reported');
        return;
      }
      requireRow((await tx.query(`SELECT id FROM videos WHERE id=$1 AND ${audience} FOR SHARE`, [id])).rows[0]);
      const recent = await tx.query(
        "SELECT 1 FROM video_reports WHERE reporter=$1 AND created_at > now()-interval '1 day' LIMIT 20", [user],
      );
      if (recent.rowCount === 20) throw new HttpError(429, 'Daily report limit reached');
      await tx.query('INSERT INTO video_reports(video_id,reporter,reason) VALUES($1,$2,$3)', [id, user, reason]);
    });
    return reply.code(204).send();
  });

  api.get('/v1/moderation/reports', async req => {
    moderator(req);
    return (await db.query(`
      SELECT r.video_id AS id, count(*)::int AS reports FROM video_reports r
      JOIN videos v ON v.id=r.video_id WHERE v.state='published'
      GROUP BY r.video_id ORDER BY min(r.created_at),r.video_id LIMIT 100
    `)).rows;
  });

  api.get('/v1/moderation/videos', async req => {
    moderator(req);
    return (await db.query("SELECT id FROM videos WHERE state='review' ORDER BY id LIMIT 100")).rows;
  });

  api.put('/v1/moderation/videos/:video/decision', async req => {
    moderator(req);
    const id = z.object({ video: uuid }).parse(req.params).video;
    const { decision } = reviewRequest.parse(req.body);
    const state = decision === 'approve' ? 'published' : 'rejected';
    return transaction(db, async tx => {
      const video = requireRow((await tx.query<Video>('SELECT * FROM videos WHERE id=$1 FOR UPDATE', [id])).rows[0]);
      const previous = await tx.query('SELECT 1 FROM moderation_actions WHERE video_id=$1 AND action=$2', [id, decision]);
      if (previous.rowCount && video.state === state) return { id, state };
      const expected = decision === 'takedown' ? 'published' : 'review';
      if (video.state !== expected || !video.playback_key) conflict('Video cannot accept this moderation decision');
      await tx.query('INSERT INTO moderation_actions(video_id,action,actor) VALUES($1,$2,$3)', [id, decision, owner(req)]);
      await tx.query(`UPDATE videos SET state=$2, reviewed_by=$3, reviewed_at=now(),
        published_at=CASE WHEN $2='published' THEN date_trunc('milliseconds',now()) ELSE published_at END WHERE id=$1`, [id, state, owner(req)]);
      if (state === 'rejected') await queueRenditions(tx, video, 'finished');
      return { id, state };
    });
  });

  async function queueRenditions(tx: PoolClient, video: Video, reason: 'deleted' | 'finished') {
    for (const key of [video.playback_key, video.thumbnail_key]) {
      if (key) await scheduleOutput(tx, key, reason, new Date(now()));
    }
  }

  async function deleteSession(tx: PoolClient, user: string, id: string) {
    const session = await lockSession(tx, user, id);
    if (session.state === 'deleted') return;
    const video = (await tx.query<Video>(
      'SELECT * FROM videos WHERE owner=$1 AND session_id=$2 FOR UPDATE', [user, id],
    )).rows[0];
    if (video) {
      await tx.query(`UPDATE videos SET state='deleted', deleted_at=now(), lease=NULL,
        lease_until=NULL, playback_key=NULL, thumbnail_key=NULL WHERE id=$1`, [video.id]);
      await queueRenditions(tx, video, 'deleted');
    }
    await tx.query("UPDATE capture_sessions SET state='deleted' WHERE owner=$1 AND id=$2", [user, id]);
    await scheduleSources(tx, user, id, 'deleted');
  }

  api.delete('/v1/capture-sessions/:session', async (req, reply) => {
    await transaction(db, tx => deleteSession(tx, owner(req), sessionId(req)));
    return reply.code(204).send();
  });

  api.delete('/v1/videos/:video', async (req, reply) => {
    const id = z.object({ video: uuid }).parse(req.params).video;
    const user = owner(req);
    await transaction(db, async tx => {
      const video = requireRow((await tx.query<{ session_id: string }>(
        'SELECT session_id FROM videos WHERE id=$1 AND owner=$2', [id, user],
      )).rows[0]);
      await deleteSession(tx, user, video.session_id);
    });
    return reply.code(204).send();
  });

  api.get('/v1/feed', async req => {
    const { before, id } = feedCursor.parse(req.query);
    const rows = (await db.query<{ id: string; published_at: Date; thumbnail_key: string | null }>(`
      SELECT id,published_at,thumbnail_key FROM videos WHERE ${audience}
      AND ($1::timestamptz IS NULL OR (published_at,id) < ($1::timestamptz,$2::uuid))
      ORDER BY published_at DESC,id DESC LIMIT 21
    `, [before ?? null, id ?? null])).rows;
    const items = rows.slice(0, 20).map(row => ({
      id: row.id, publishedAt: row.published_at,
      playback: `/v1/videos/${row.id}/playback`,
      thumbnail: row.thumbnail_key ? `/v1/videos/${row.id}/thumbnail` : null,
    }));
    const last = items.at(-1);
    return { items, next: rows.length > 20 && last ? { before: last.publishedAt, id: last.id } : null };
  });

  api.get('/v1/operations/metrics', async (req, reply) => {
    moderator(req);
    const counts = (await db.query<Record<string, string>>(`
      SELECT
        (SELECT count(*) FROM videos WHERE state='queued' AND created_at < now()-interval '5 minutes') AS blipp_jobs_stuck_queued,
        (SELECT count(*) FROM videos WHERE state='processing' AND lease_until <= now()) AS blipp_jobs_expired_lease,
        (SELECT count(*) FROM videos WHERE state='failed') AS blipp_videos_processing_failed,
        (SELECT count(*) FROM media_cleanup WHERE reason='orphan') AS blipp_orphaned_media_candidates,
        (SELECT count(*) FROM media_cleanup WHERE due_at <= now()) AS blipp_media_cleanup_due,
        (SELECT count(*) FROM media_cleanup WHERE failures > 0) AS blipp_media_cleanup_retrying,
        (SELECT coalesce(extract(epoch FROM now()-min(due_at))::bigint,0)
         FROM media_cleanup WHERE due_at <= now()) AS blipp_media_cleanup_oldest_due_seconds,
        (SELECT count(*) FROM capture_sessions WHERE state='open' AND expires_at <= now()) AS blipp_expired_drafts_pending
    `)).rows[0]!;
    return reply.type('text/plain; version=0.0.4').send(
      Object.entries(counts).map(([name, value]) => `# TYPE ${name} gauge
${name} ${value}
`).join(''),
    );
  });

  async function sendMedia(req: FastifyRequest, reply: FastifyReply, review: boolean, thumbnail: boolean) {
    if (review) moderator(req);
    const id = z.object({ video: uuid }).parse(req.params).video;
    const column = thumbnail ? 'thumbnail_key' : 'playback_key';
    const row = requireRow((await db.query<{ key: string }>(
      `SELECT ${column} AS key FROM videos WHERE id=$1 AND ${review ? "state='review'" : audience}
       AND ${column} IS NOT NULL`, [id],
    )).rows[0]);
    const range = thumbnail ? undefined : req.headers.range;
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new HttpError(416, 'Unsupported byte range');
    const clip = await media.playback(row.key, range);
    reply.type(thumbnail ? 'image/jpeg' : 'video/mp4').header('Content-Length', clip.length);
    if (!thumbnail) reply.header('Accept-Ranges', 'bytes');
    if (clip.contentRange) reply.code(206).header('Content-Range', clip.contentRange);
    return reply.send(clip.body);
  }

  api.get('/v1/moderation/videos/:video/playback', (req, reply) => sendMedia(req, reply, true, false));
  api.get('/v1/videos/:video/playback', (req, reply) => sendMedia(req, reply, false, false));
  api.get('/v1/videos/:video/thumbnail', (req, reply) => sendMedia(req, reply, false, true));
  options.desktop?.publicRoutes(api);
  return api;
}
