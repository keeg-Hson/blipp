import {
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import type { Bucket } from './lifecycle.js';
import { hash, HttpError, maxBytes, type Media, type Segment } from './api.js';

export class Storage implements Media {
  constructor(private s3: S3Client, private intakeBucket: string, private playbackBucket: string) {}

  async putIntake(key: string, data: Buffer, checksum: string) {
    const encoded = Buffer.from(checksum, 'hex').toString('base64');
    try {
      await this.s3.send(new PutObjectCommand({
        Bucket: this.intakeBucket, Key: key, Body: data,
        ContentLength: data.length, ChecksumSHA256: encoded, IfNoneMatch: '*',
      }));
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw error;
      // Recover if storage committed before the API transaction did.
      const head = await this.s3.send(new HeadObjectCommand({
        Bucket: this.intakeBucket, Key: key, ChecksumMode: 'ENABLED',
      }));
      if (head.ContentLength !== data.length || head.ChecksumSHA256 !== encoded) throw error;
    }
  }

  async source(row: Segment): Promise<Buffer> {
    const item = await this.s3.send(new GetObjectCommand({
      Bucket: this.intakeBucket, Key: row.object_key,
    }));
    if (item.ContentLength !== row.bytes || !item.Body) {
      (item.Body as Readable | undefined)?.destroy();
      throw new Error('Intake length mismatch');
    }
    const bytes = Buffer.from(await item.Body.transformToByteArray());
    if (bytes.length !== row.bytes || bytes.length > maxBytes || hash(bytes) !== row.sha256) {
      throw new Error('Intake integrity mismatch');
    }
    return bytes;
  }

  async putPlayback(key: string, data: Buffer, contentType: 'video/mp4' | 'image/jpeg') {
    await this.s3.send(new PutObjectCommand({
      Bucket: this.playbackBucket, Key: key, Body: data, ContentType: contentType, IfNoneMatch: '*',
    }));
  }

  async remove(bucket: Bucket, key: string) {
    const name = bucket === 'intake' ? this.intakeBucket : this.playbackBucket;
    await this.s3.send(new DeleteObjectCommand({ Bucket: name, Key: key }));
  }

  async playback(key: string, range?: string) {
    try {
      const result = await this.s3.send(new GetObjectCommand({ Bucket: this.playbackBucket, Key: key, Range: range }));
      if (!result.Body || result.ContentLength === undefined) throw new Error('Missing rendition body');
      return { body: result.Body as Readable, length: result.ContentLength, contentRange: result.ContentRange };
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 416) {
        throw new HttpError(416, 'Unsatisfiable byte range');
      }
      throw error;
    }
  }
}
