import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { manifestSchema, maxBytes, type Manifest, type Segment } from './api.js';
import type { Storage } from './storage.js';
import { cleanOnce, expireDraft, scheduleOutput, scheduleSources, withTransaction } from './lifecycle.js';

type WorkerStorage = Pick<Storage, 'source' | 'putPlayback' | 'remove'>;

type Job = { id: string; owner: string; session_id: string; manifest: Manifest; attempts: number };

async function readSpool(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error('Invalid worker output');
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== buffer.length) throw new Error('Incomplete worker output');
    return buffer;
  } finally { await file.close(); }
}

export async function workOnce(db: Pool, storage: Pick<Storage, 'source' | 'putPlayback'>, spool: string) {
  const lease = randomUUID();
  const claimed = await withTransaction(db, async tx => {
    const exhausted = (await tx.query<Job>(`
      WITH candidate AS (
        SELECT id FROM videos WHERE state='processing' AND lease_until <= now() AND attempts >= 3
        LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE videos v SET state='failed', lease=NULL, lease_until=NULL
      FROM candidate WHERE v.id=candidate.id RETURNING v.*
    `)).rows[0];
    if (exhausted) await scheduleSources(tx, exhausted.owner, exhausted.session_id, 'finished');
    const job = (await tx.query<Job & { lease_until: Date }>(`
      WITH candidate AS (
        SELECT id FROM videos
        WHERE state='queued' OR (state='processing' AND lease_until <= now() AND attempts < 3)
        ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE videos SET state='processing', lease=$1, lease_until=now()+interval '3 minutes', attempts=attempts+1
      FROM candidate WHERE videos.id=candidate.id RETURNING videos.*
    `, [lease])).rows[0];
    if (!job) return;
    const playbackKey = `playback/${job.id}/${lease}.mp4`;
    const thumbnailKey = `playback/${job.id}/${lease}.jpg`;
    // Persist cleanup before any media write. Retain a grace window for in-flight writes
    // after a crash or ambiguous object-store response.
    const due = new Date(job.lease_until.getTime() + 5 * 60_000);
    await scheduleOutput(tx, playbackKey, 'orphan', due);
    await scheduleOutput(tx, thumbnailKey, 'orphan', due);
    return { job, playbackKey, thumbnailKey };
  });
  if (!claimed) return false;
  const { job, playbackKey, thumbnailKey } = claimed;
  const directory = join(spool, lease);
  let invalid = false;
  try {
    await mkdir(directory, { mode: 0o700 });
    const manifest = manifestSchema.parse(job.manifest);
    const { rows } = await db.query<Segment>(
      'SELECT * FROM segments WHERE owner=$1 AND session_id=$2 AND received AND id=ANY($3::uuid[])',
      [job.owner, job.session_id, manifest.edits.map(e => e.segment)],
    );
    const byId = new Map(rows.map(row => [row.id, row]));
    if (rows.length !== manifest.edits.length || rows.reduce((n, row) => n + row.bytes, 0) > maxBytes) {
      throw new Error('Job input scope or size mismatch');
    }
    for (const [i, edit] of manifest.edits.entries()) {
      const source = await storage.source(byId.get(edit.segment)!);
      await writeFile(join(directory, `source-${i}.mp4`), source, { mode: 0o600 });
    }
    await writeFile(join(directory, 'manifest.tmp'), JSON.stringify(manifest));
    await rename(join(directory, 'manifest.tmp'), join(directory, 'ready.json'));
    const deadline = Date.now() + 120_000;
    for (;;) {
      let result: Buffer | undefined;
      try {
        result = await readSpool(join(directory, 'result'), 16);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (result) {
        if (result.toString() !== 'ok') {
          invalid = true;
          throw new Error('Media rejected');
        }
        break;
      }
      if (Date.now() >= deadline) throw new Error('Media sandbox timeout');
      await sleep(200);
    }
    const playback = await readSpool(join(directory, 'playback.mp4'), maxBytes);
    const thumbnail = await readSpool(join(directory, 'thumbnail.jpg'), 1024 * 1024);
    await withTransaction(db, async tx => {
      const leaseValid = await tx.query(`SELECT 1 FROM videos WHERE id=$1 AND lease=$2
        AND state='processing' AND lease_until > clock_timestamp() FOR UPDATE`, [job.id, lease]);
      if (!leaseValid.rowCount) return;
      // Serialize writes and their authorization with deletion. A deleted or replaced
      // lease cannot attach or upload a rendition through this path.
      await storage.putPlayback(playbackKey, playback, 'video/mp4');
      await storage.putPlayback(thumbnailKey, thumbnail, 'image/jpeg');
      const accepted = await tx.query(`
        UPDATE videos SET state='review', playback_key=$3, thumbnail_key=$4, lease=NULL, lease_until=NULL
        WHERE id=$1 AND lease=$2 AND state='processing' AND lease_until > clock_timestamp()
      `, [job.id, lease, playbackKey, thumbnailKey]);
      if (!accepted.rowCount) return;
      await tx.query(`DELETE FROM media_cleanup WHERE bucket='playback' AND object_key IN ($1,$2)`, [playbackKey, thumbnailKey]);
      await scheduleSources(tx, job.owner, job.session_id, 'finished');
    });
  } catch {
    // A commit can succeed before its connection fails. The persisted cleanup intents
    // survive ambiguous writes and are canceled only when both assets reach review.
    const state = invalid || job.attempts >= 3 ? 'failed' : 'queued';
    await withTransaction(db, async tx => {
      const changed = await tx.query(`UPDATE videos SET state=$3, lease=NULL, lease_until=NULL
        WHERE id=$1 AND lease=$2 AND state='processing' AND lease_until > clock_timestamp()`,
      [job.id, lease, state]);
      if (changed.rowCount && state === 'failed') await scheduleSources(tx, job.owner, job.session_id, 'finished');
    });
    console.error('Media job failed', { attempt: job.attempts, invalid });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return true;
}

async function processJobs(db: Pool, storage: WorkerStorage, spool: string) {
  for (;;) {
    if (!(await workOnce(db, storage, spool))) await sleep(1000);
  }
}

async function processCleanup(db: Pool, storage: WorkerStorage) {
  for (;;) {
    await expireDraft(db);
    for (let n = 0; n < 10; n++) {
      if (!(await cleanOnce(db, storage))) break;
    }
    await sleep(1000);
  }
}

export async function runWorker(db: Pool, storage: WorkerStorage, spool: string) {
  await Promise.all([processJobs(db, storage, spool), processCleanup(db, storage)]);
}
