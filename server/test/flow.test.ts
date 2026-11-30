import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { hash, HttpError, makeApi, maxBytes } from '../src/api.js';
import { workOnce } from '../src/worker.js';
import { cleanOnce, expireDraft, type Bucket } from '../src/lifecycle.js';

const databaseURL = process.env.BLIPP_TEST_DATABASE_URL;
if (!databaseURL) throw new Error('Set BLIPP_TEST_DATABASE_URL to a disposable PostgreSQL database');
const admin = new pg.Pool({ connectionString: databaseURL });
const schema = 'test_' + randomUUID().replaceAll('-', '');
const db = new pg.Pool({ connectionString: databaseURL, options: '-c search_path=' + schema });
let buckets: string;
let writes = 0;
function objectPath(bucket: Bucket, key: string) { return join(buckets, bucket, key); }
async function createObject(bucket: Bucket, key: string, bytes: Buffer) {
  const path = objectPath(bucket, key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: 'wx' });
}
const media = {
  async putIntake(key: string, bytes: Buffer) { writes++; await createObject('intake', key, bytes); },
  async playback(key: string, range?: string) {
    const path = objectPath('playback', key);
    const length = (await stat(path)).size;
    if (range === 'bytes=0-15') {
      return { body: createReadStream(path, { start: 0, end: 15 }), length: 16, contentRange: `bytes 0-15/${length}` };
    }
    return { body: createReadStream(path), length };
  },
  async source(row: { object_key: string; bytes: number; sha256: string }) {
    const bytes = await readFile(objectPath('intake', row.object_key));
    assert.equal(bytes.length, row.bytes);
    assert.equal(hash(bytes), row.sha256);
    return bytes;
  },
  async putPlayback(key: string, bytes: Buffer) { await createObject('playback', key, bytes); },
  async remove(bucket: Bucket, key: string) { await rm(objectPath(bucket, key), { force: true }); },
};
let time = Date.now();
const api = makeApi({
  db, media, now: () => time, grantSecret: Buffer.alloc(32, 19),
  async authenticate(header) {
    const user = header?.replace('Bearer ', '');
    if (!user || !['alice', 'bob', 'moderator'].includes(user)) throw new HttpError(401, 'Authentication required');
    return { user, moderator: user === 'moderator' };
  },
});

let spool: string;
let sandbox: ChildProcess;
let fixture: Buffer;
let audible: Buffer;
before(async () => {
  await admin.query('CREATE SCHEMA ' + schema);
  await db.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('../migrations/001_lifecycle.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('../migrations/002_abuse_controls.sql', import.meta.url), 'utf8'));
  buckets = await mkdtemp(join(tmpdir(), 'blipp-buckets-'));
  spool = await mkdtemp(join(tmpdir(), 'blipp-flow-'));
  const video = ['-f', 'lavfi', '-i', 'color=blue:size=160x120:rate=30'];
  const output = ['-t', '1', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p'];
  execFileSync('ffmpeg', ['-v', 'error', ...video, ...output, join(spool, 'fixture.mp4')]);
  execFileSync('ffmpeg', [
    '-v', 'error', ...video, '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000',
    ...output, '-c:a', 'aac', join(spool, 'audible.mp4'),
  ]);
  fixture = await readFile(join(spool, 'fixture.mp4'));
  audible = await readFile(join(spool, 'audible.mp4'));
  sandbox = spawn(process.execPath, ['--import', 'tsx', 'src/sandbox.ts'], {
    env: { PATH: process.env.PATH, BLIPP_SPOOL: spool }, stdio: 'inherit',
  });
});

after(async () => {
  if (sandbox && sandbox.exitCode === null) {
    const exited = new Promise(resolve => sandbox.once('exit', resolve));
    sandbox.kill();
    await exited;
  }
  if (buckets) await rm(buckets, { recursive: true, force: true });
  if (spool) await rm(spool, { recursive: true, force: true });
  await api.close();
  await db.end();
  await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await admin.end();
});

function request(method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, user?: string, payload?: object | Buffer, headers = {}) {
  return api.inject({ method, url, payload, headers: { ...(user && { authorization: 'Bearer ' + user }), ...headers } });
}
async function create() {
  const path = '/v1/capture-sessions/' + randomUUID();
  assert.equal((await request('PUT', path, 'alice')).statusCode, 200);
  return path;
}
async function reserve(path: string, bytes = fixture) {
  const id = randomUUID();
  const url = path + '/segments/' + id;
  const input = { bytes: bytes.length, sha256: hash(bytes) };
  const result = await request('PUT', url, 'alice', input);
  assert.equal(result.statusCode, 200, result.body);
  return { url, id, input, token: result.json().token as string };
}
function upload(url: string, token: string, bytes: Buffer, user = 'alice') {
  return request('PUT', url + '/bytes', user, bytes, {
    'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'blipp-upload-token': token,
  });
}
function publishBody(segment: string, endMs = 900) {
  return { requestId: randomUUID(), manifest: {
    edits: [{ segment, startMs: 0, endMs }], crop: { x: 0.5, y: 0.5, zoom: 1 },
  } };
}

test('session and segment routes require authentication and matching account', async () => {
  const path = await create();
  const s = await reserve(path);
  assert.equal((await request('GET', path)).statusCode, 401);
  assert.equal((await request('GET', path, 'bob')).statusCode, 404);
  assert.equal((await request('PUT', s.url, 'bob', s.input)).statusCode, 404);
  assert.equal((await upload(s.url, s.token, fixture, 'bob')).statusCode, 404);
  assert.equal((await request('POST', path + '/publish', 'bob', publishBody(s.id))).statusCode, 404);
});

test('grant rejects wrong object, altered bytes and expiry; exact upload retries write once', async () => {
  const path = await create();
  const s = await reserve(path);
  const other = await reserve(path);
  assert.equal((await request('PUT', s.url, 'alice', s.input)).json().token, s.token);
  assert.equal((await request('PUT', s.url, 'alice', { ...s.input, bytes: s.input.bytes + 1 })).statusCode, 409);
  assert.equal((await request('PUT', path + '/segments/' + randomUUID(), 'alice', {
    bytes: maxBytes + 1, sha256: s.input.sha256,
  })).statusCode, 400);
  assert.equal((await upload(other.url, s.token, fixture)).statusCode, 403);
  const changed = Buffer.from(fixture);
  changed[0] = changed[0]! ^ 1;
  assert.equal((await upload(s.url, s.token, changed)).statusCode, 422);
  const prior = writes;
  const replies = await Promise.all([upload(s.url, s.token, fixture), upload(s.url, s.token, fixture)]);
  assert.deepEqual(replies.map(r => r.statusCode), [200, 200]);
  assert.equal(writes, prior + 1);
  time += 301_000;
  try {
    assert.equal((await upload(s.url, s.token, fixture)).statusCode, 410);
    assert.equal((await upload(other.url, other.token, fixture)).statusCode, 410);
    assert.equal((await request('GET', path, 'alice')).json().segments.filter((x: { received: boolean }) => x.received).length, 1);
  } finally { time -= 301_000; }
});

test('publish rejects foreign-session objects and tampered metadata; duplicate publish is idempotent', async () => {
  const origin = await create(), target = await create();
  const s = await reserve(origin);
  const a = await reserve(origin, audible);
  assert.equal((await upload(s.url, s.token, fixture)).statusCode, 200);
  assert.equal((await upload(a.url, a.token, audible)).statusCode, 200);
  assert.equal((await request('POST', target + '/publish', 'alice', publishBody(s.id))).statusCode, 422);
  const submission = publishBody(s.id);
  submission.manifest.edits.push({ segment: a.id, startMs: 100, endMs: 800 });
  const tampered = structuredClone(submission);
  tampered.manifest.crop.x = 20;
  assert.equal((await request('POST', origin + '/publish', 'alice', tampered)).statusCode, 400);
  const reversed = structuredClone(submission);
  reversed.manifest.edits[0]!.startMs = 950;
  assert.equal((await request('POST', origin + '/publish', 'alice', reversed)).statusCode, 400);
  const responses = await Promise.all([
    request('POST', origin + '/publish', 'alice', submission),
    request('POST', origin + '/publish', 'alice', submission),
  ]);
  assert.deepEqual(responses.map(r => r.statusCode), [202, 202]);
  const id = responses[0]!.json().id;
  assert.equal(responses[1]!.json().id, id);
  submission.manifest.edits.reverse();
  assert.equal((await request('POST', origin + '/publish', 'alice', submission)).statusCode, 409);
  const video = '/v1/videos/' + id;
  const review = '/v1/moderation/videos/' + id;
  assert.equal((await request('GET', video, 'bob')).statusCode, 404);
  assert.equal((await request('GET', video + '/playback', 'bob')).statusCode, 404);
  assert.equal((await request('PUT', review + '/decision', 'alice', { decision: 'approve' })).statusCode, 403);
  assert.equal((await request('PUT', review + '/decision', 'moderator', { decision: 'approve' })).statusCode, 409);
  assert.equal(await workOnce(db, media, spool), true);
  assert.equal((await request('GET', video, 'alice')).json().state, 'review');
  assert.equal((await request('GET', video + '/playback', 'bob')).statusCode, 404);
  assert.equal((await request('GET', video + '/thumbnail', 'bob')).statusCode, 404);
  assert.deepEqual((await request('GET', '/v1/feed', 'bob')).json().items, []);
  assert.equal((await request('GET', review + '/playback', 'moderator')).statusCode, 200);
  assert.equal((await request('PUT', review + '/decision', 'moderator', { decision: 'approve' })).statusCode, 200);
  assert.equal((await request('GET', video + '/playback')).statusCode, 401);
  const played = await request('GET', video + '/playback', 'bob');
  assert.equal(played.statusCode, 200);
  assert.equal(played.headers['cache-control'], 'private, no-store');
  assert.notDeepEqual(played.rawPayload, fixture);
  const range = await request('GET', video + '/playback', 'bob', undefined, { range: 'bytes=0-15' });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.length, 16);
  const thumbnail = await request('GET', video + '/thumbnail', 'bob');
  assert.equal(thumbnail.statusCode, 200);
  assert.equal(thumbnail.headers['content-type'], 'image/jpeg');
  assert.deepEqual(thumbnail.rawPayload.subarray(0, 2), Buffer.from([0xff, 0xd8]));
  const feed = await request('GET', '/v1/feed', 'bob');
  assert.equal(feed.json().items[0].id, id);
  assert.equal(feed.json().items[0].thumbnail, video + '/thumbnail');

  const keys = (await db.query<{ playback_key: string; thumbnail_key: string }>(
    'SELECT playback_key,thumbnail_key FROM videos WHERE id=$1', [id],
  )).rows[0]!;
  assert.equal((await request('DELETE', video, 'bob')).statusCode, 404);
  assert.equal((await request('DELETE', video, 'alice')).statusCode, 204);
  assert.equal((await request('DELETE', video, 'alice')).statusCode, 204);
  assert.equal((await request('GET', video, 'alice')).json().state, 'deleted');
  assert.equal((await request('GET', video + '/playback', 'bob')).statusCode, 404);
  assert.equal((await request('GET', video + '/thumbnail', 'bob')).statusCode, 404);
  assert.deepEqual((await request('GET', '/v1/feed', 'bob')).json().items, []);
  while (await cleanOnce(db, media)) { /* Drain the durable cleanup outbox. */ }
  for (const key of Object.values(keys)) {
    await assert.rejects(stat(objectPath('playback', key)), { code: 'ENOENT' });
  }
  const sources = await db.query<{ object_key: string }>('SELECT object_key FROM segments WHERE session_id=$1', [origin.split('/').at(-1)]);
  for (const source of sources.rows) {
    await assert.rejects(stat(objectPath('intake', source.object_key)), { code: 'ENOENT' });
  }
  assert.equal(await workOnce(db, media, spool), false);
  assert.equal((await request('POST', origin + '/publish', 'alice', submission)).statusCode, 410);
});

test('worker rejects an edit past the measured track and bytes that are not video', async () => {
  for (const [bytes, end] of [[fixture, 1200], [Buffer.from('not media'), 200]] as const) {
    const path = await create();
    const s = await reserve(path, bytes);
    assert.equal((await upload(s.url, s.token, bytes)).statusCode, 200);
    const job = await request('POST', path + '/publish', 'alice', publishBody(s.id, end));
    assert.equal(job.statusCode, 202);
    assert.equal(await workOnce(db, media, spool), true);
    const video = '/v1/videos/' + job.json().id;
    assert.equal((await request('GET', video, 'alice')).json().state, 'failed');
    assert.equal((await request('GET', video + '/playback', 'alice')).statusCode, 404);
  }
});


test('deletion racing an acquired lease blocks stale rendition writes and review', async () => {
  const path = await create();
  const s = await reserve(path);
  assert.equal((await upload(s.url, s.token, fixture)).statusCode, 200);
  const job = await request('POST', path + '/publish', 'alice', publishBody(s.id));
  const id = job.json().id;
  let resume!: () => void;
  let started!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const reading = new Promise<void>(resolve => { started = resolve; });
  let staleWrites = 0;
  const running = workOnce(db, {
    ...media,
    async source(row) {
      const bytes = await media.source(row);
      started();
      await paused;
      return bytes;
    },
    async putPlayback() { staleWrites++; },
  }, spool);
  try {
    await reading;
    assert.equal(await workOnce(db, media, spool), false, 'A duplicate delivery cannot claim a live lease');
    assert.equal((await request('DELETE', path, 'alice')).statusCode, 204);
  } finally {
    resume();
    await running;
  }
  assert.equal(staleWrites, 0, 'A deleted lease cannot upload output');
  assert.equal((await request('GET', '/v1/videos/' + id, 'alice')).json().state, 'deleted');
  await assert.rejects(readdir(join(buckets, 'playback', 'playback', id)), { code: 'ENOENT' });
  await assert.rejects(db.query("UPDATE videos SET state='published' WHERE id=$1", [id]), /Invalid video lifecycle/);
  const metrics = await request('GET', '/v1/operations/metrics', 'moderator');
  assert.equal(metrics.statusCode, 200);
  assert.match(metrics.body, /blipp_orphaned_media_candidates [1-9]/);
  assert.equal((await request('GET', '/v1/operations/metrics', 'alice')).statusCode, 403);
});

test('expired partial draft cleans a reserved object even without a receipt', async () => {
  const path = await create();
  const s = await reserve(path);
  const session = path.split('/').at(-1);
  const key = (await db.query<{ object_key: string }>(
    'SELECT object_key FROM segments WHERE session_id=$1 AND id=$2', [session, s.id],
  )).rows[0]!.object_key;
  await createObject('intake', key, fixture); // Crash after PUT and before database commit.
  await db.query("UPDATE capture_sessions SET expires_at=now()-interval '1 minute' WHERE id=$1", [session]);
  await expireDraft(db);
  assert.equal((await request('GET', path, 'alice')).json().state, 'expired');
  assert.equal((await upload(s.url, s.token, fixture)).statusCode, 410);
  // Advance the reserved-object cleanup past its ambiguity grace.
  await db.query("UPDATE media_cleanup SET due_at=now() WHERE bucket='intake' AND object_key=$1", [key]);
  while (await cleanOnce(db, media)) { /* Drain the durable cleanup outbox. */ }
  await assert.rejects(stat(objectPath('intake', key)), { code: 'ENOENT' });
});


test('failed partial rendition is collected and a new lease can publish', async () => {
  const path = await create();
  const s = await reserve(path);
  assert.equal((await upload(s.url, s.token, fixture)).statusCode, 200);
  const job = await request('POST', path + '/publish', 'alice', publishBody(s.id));
  const id = job.json().id;
  const video = '/v1/videos/' + id;
  let abandoned: string | undefined;
  await workOnce(db, {
    ...media,
    async putPlayback(key, bytes) {
      if (key.endsWith('.jpg')) throw new Error('Simulated connection loss');
      await media.putPlayback(key, bytes);
      abandoned = key;
    },
  }, spool);
  assert.ok(abandoned);
  assert.equal((await request('GET', video, 'alice')).json().state, 'queued');
  assert.equal((await request('GET', video + '/playback', 'bob')).statusCode, 404);
  await stat(objectPath('playback', abandoned));
  assert.equal(await workOnce(db, media, spool), true);
  const accepted = (await db.query<{ playback_key: string; attempts: number }>(
    'SELECT playback_key,attempts FROM videos WHERE id=$1', [id],
  )).rows[0]!;
  assert.equal(accepted.attempts, 2);
  assert.notEqual(accepted.playback_key, abandoned);
  await db.query("UPDATE media_cleanup SET due_at=now() WHERE reason='orphan'");
  while (await cleanOnce(db, media)) { /* Clear abandoned objects. */ }
  await assert.rejects(stat(objectPath('playback', abandoned)), { code: 'ENOENT' });
  await stat(objectPath('playback', accepted.playback_key));
  assert.equal((await request('GET', video, 'alice')).json().state, 'review');
  const decision = '/v1/moderation/videos/' + id + '/decision';
  assert.equal((await request('PUT', decision, 'moderator', { decision: 'reject' })).statusCode, 200);
  assert.equal((await request('PUT', decision, 'moderator', { decision: 'approve' })).statusCode, 409);
  while (await cleanOnce(db, media)) { /* Rejected renditions are private and disposable. */ }
  await assert.rejects(stat(objectPath('playback', accepted.playback_key)), { code: 'ENOENT' });
});

test('an expired worker lease is reclaimed and only its replacement can attach media', async () => {
  const path = await create();
  const s = await reserve(path);
  assert.equal((await upload(s.url, s.token, fixture)).statusCode, 200);
  const id = (await request('POST', path + '/publish', 'alice', publishBody(s.id))).json().id;
  let resume!: () => void;
  let started!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const reading = new Promise<void>(resolve => { started = resolve; });
  let staleWrites = 0;
  const original = workOnce(db, {
    ...media,
    async source(row) {
      const bytes = await media.source(row);
      started();
      await paused;
      return bytes;
    },
    async putPlayback() { staleWrites++; },
  }, spool);
  try {
    await reading;
    await db.query("UPDATE videos SET lease_until=now()-interval '1 second' WHERE id=$1", [id]);
    const metrics = await request('GET', '/v1/operations/metrics', 'moderator');
    assert.match(metrics.body, /blipp_jobs_expired_lease 1/);
    assert.equal(await workOnce(db, media, spool), true);
  } finally {
    resume();
    await original;
  }
  const row = (await db.query<{ state: string; attempts: number }>(
    'SELECT state,attempts FROM videos WHERE id=$1', [id],
  )).rows[0]!;
  assert.deepEqual(row, { state: 'review', attempts: 2 });
  assert.equal(staleWrites, 0);
});

test('published video reports are private and a takedown revokes all viewer delivery', async () => {
  const path = await create();
  const s = await reserve(path);
  assert.equal((await upload(s.url, s.token, fixture)).statusCode, 200);
  const id = (await request('POST', path + '/publish', 'alice', publishBody(s.id))).json().id;
  const video = '/v1/videos/' + id;
  const report = video + '/reports';
  const decision = '/v1/moderation/videos/' + id + '/decision';
  assert.equal((await request('POST', report, 'bob', { reason: 'abuse' })).statusCode, 404);
  await workOnce(db, media, spool);
  assert.equal((await request('PUT', decision, 'moderator', { decision: 'approve' })).statusCode, 200);
  assert.equal((await request('POST', report, 'bob', { reason: 'abuse' })).statusCode, 204);
  assert.equal((await request('POST', report, 'bob', { reason: 'abuse' })).statusCode, 204);
  assert.equal((await request('POST', report, 'bob', { reason: 'privacy' })).statusCode, 409);
  assert.equal((await request('GET', '/v1/moderation/reports', 'bob')).statusCode, 403);
  assert.deepEqual((await request('GET', '/v1/moderation/reports', 'moderator')).json(), [{ id, reports: 1 }]);
  assert.equal((await request('PUT', decision, 'bob', { decision: 'takedown' })).statusCode, 403);
  assert.equal((await request('PUT', decision, 'moderator', { decision: 'takedown' })).statusCode, 200);
  assert.equal((await request('PUT', decision, 'moderator', { decision: 'takedown' })).statusCode, 200);
  assert.equal((await request('GET', video + '/thumbnail', 'bob')).statusCode, 404);
  assert.equal((await request('GET', video + '/playback', 'bob')).statusCode, 404);
  assert.ok(!(await request('GET', '/v1/feed', 'bob')).json().items.some((item: { id: string }) => item.id === id));
  const { rows } = await db.query('SELECT action FROM moderation_actions WHERE video_id=$1 ORDER BY action', [id]);
  assert.deepEqual(rows.map(row => row.action), ['approve', 'takedown']);
});

test('deleting a session does not restore its hourly creation budget', async () => {
  await db.query(`
    INSERT INTO capture_sessions(id,owner,state)
    SELECT gen_random_uuid(),'bob','deleted' FROM generate_series(1,29)
  `);
  const path = '/v1/capture-sessions/' + randomUUID();
  assert.equal((await request('PUT', path, 'bob')).statusCode, 200);
  assert.equal((await request('DELETE', path, 'bob')).statusCode, 204);
  assert.equal((await request('PUT', path, 'bob')).statusCode, 200);
  assert.equal((await request('PUT', '/v1/capture-sessions/' + randomUUID(), 'bob')).statusCode, 429);
});

test('full publication backlog rejects new work without sealing its draft', async () => {
  const path = await create();
  const s = await reserve(path);
  assert.equal((await upload(s.url, s.token, fixture)).statusCode, 200);
  await db.query(`
    WITH sessions AS (
      INSERT INTO capture_sessions (id,owner,state)
      SELECT gen_random_uuid(),'backlog','sealed' FROM generate_series(1,100)
      RETURNING id
    )
    INSERT INTO videos(id,owner,session_id,request_id,manifest)
    SELECT gen_random_uuid(),'backlog',id,gen_random_uuid(),'{}'::jsonb FROM sessions
  `);
  assert.equal((await request('POST', path + '/publish', 'alice', publishBody(s.id))).statusCode, 503);
  assert.equal((await request('GET', path, 'alice')).json().state, 'open');
});
