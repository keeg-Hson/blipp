import type { Pool, PoolClient } from 'pg';

export type Bucket = 'intake' | 'playback';
export type CleanupReason = 'expired' | 'deleted' | 'finished' | 'orphan';
export type CleanupStorage = { remove(bucket: Bucket, key: string): Promise<void> };

export async function scheduleSources(tx: PoolClient, owner: string, session: string, reason: CleanupReason) {
  // Include reservations without a receipt. Their PUT may have succeeded before DB commit.
  await tx.query(`
    INSERT INTO media_cleanup(bucket,object_key,reason,due_at)
    SELECT 'intake',object_key,$3,
      CASE WHEN received THEN now()
           ELSE greatest(now(),least(expires_at,now())+interval '5 minutes') END
    FROM segments WHERE owner=$1 AND session_id=$2
    ON CONFLICT (bucket,object_key) DO NOTHING
  `, [owner, session, reason]);
}

export async function scheduleOutput(tx: PoolClient, key: string, reason: CleanupReason, due: Date) {
  await tx.query(`
    INSERT INTO media_cleanup(bucket,object_key,reason,due_at) VALUES('playback',$1,$2,$3)
    ON CONFLICT (bucket,object_key) DO NOTHING
  `, [key, reason, due]);
}

export async function expireDraft(db: Pool) {
  await withTransaction(db, async tx => {
    const session = (await tx.query<{ owner: string; id: string }>(`
      WITH expired AS (
        SELECT owner,id FROM capture_sessions WHERE state='open' AND expires_at <= now()
        ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE capture_sessions s SET state='expired' FROM expired e
      WHERE s.owner=e.owner AND s.id=e.id RETURNING s.owner,s.id
    `)).rows[0];
    if (session) await scheduleSources(tx, session.owner, session.id, 'expired');
  });
}

export async function cleanOnce(db: Pool, storage: CleanupStorage) {
  return withTransaction(db, async tx => {
    const task = (await tx.query<{ bucket: Bucket; object_key: string }>(`
      SELECT bucket,object_key FROM media_cleanup WHERE due_at <= now()
      ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED
    `)).rows[0];
    if (!task) return false;
    try {
      await storage.remove(task.bucket, task.object_key);
    } catch {
      await tx.query(`
        UPDATE media_cleanup SET failures=failures+1,
          due_at=now()+make_interval(secs => LEAST(3600, 15 * (1 << LEAST(failures,8))))
        WHERE bucket=$1 AND object_key=$2
      `, [task.bucket, task.object_key]);
      return true;
    }
    await tx.query('DELETE FROM media_cleanup WHERE bucket=$1 AND object_key=$2', [task.bucket, task.object_key]);
    return true;
  });
}

export async function withTransaction<T>(db: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    const result = await run(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    await tx.query('ROLLBACK');
    throw error;
  } finally {
    tx.release();
  }
}
