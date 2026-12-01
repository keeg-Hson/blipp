import { createReadStream } from 'node:fs';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { hash, HttpError, type Media, type Segment } from './api.js';
import type { Bucket } from './lifecycle.js';

export class DesktopStorage implements Media {
  constructor(private readonly root: string) {}

  private object(bucket: Bucket, key: string) {
    return join(this.root, bucket, key);
  }

  private async write(path: string, data: Buffer) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = path + '.' + randomUUID();
    try {
      await writeFile(temporary, data, { mode: 0o600 });
      await link(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async putIntake(key: string, data: Buffer, checksum: string) {
    const path = this.object('intake', key);
    try { await this.write(path, data); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || hash(await readFile(path)) !== checksum) throw error;
    }
  }

  async source(row: Segment) {
    const data = await readFile(this.object('intake', row.object_key));
    if (data.length !== row.bytes || hash(data) !== row.sha256) throw new Error('Invalid stored source');
    return data;
  }

  async putPlayback(key: string, data: Buffer) { await this.write(this.object('playback', key), data); }
  async remove(bucket: Bucket, key: string) { await rm(this.object(bucket, key), { force: true }); }

  async playback(key: string, range?: string) {
    const path = this.object('playback', key);
    const length = (await stat(path)).size;
    if (!range) return { body: createReadStream(path), length };
    const [left, right] = range.slice(6).split('-');
    const start = left ? Number(left) : Math.max(0, length - Number(right));
    const end = left && right ? Math.min(length - 1, Number(right)) : length - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      throw new HttpError(416, 'Unsatisfiable byte range');
    }
    return { body: createReadStream(path, { start, end }), length: end - start + 1, contentRange: `bytes ${start}-${end}/${length}` };
  }
}
