import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';

/** The S3 calls the services need, behind a small interface so tests can use memory. */
export interface ObjectStore {
  putFile(key: string, path: string): Promise<void>;
  put(key: string, body: Buffer | string): Promise<void>;
  getStream(key: string): Promise<Readable>;
  getBytes(key: string): Promise<Buffer>;
  /** Last byte of the object, or null when it is empty. */
  lastByte(key: string): Promise<number | null>;
}

export class S3ObjectStore implements ObjectStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}

  async putFile(key: string, path: string): Promise<void> {
    const { size } = await stat(path);
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(path),
        ContentLength: size,
      }),
    );
  }

  async put(key: string, body: Buffer | string): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }));
  }

  async getStream(key: string): Promise<Readable> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return res.Body as Readable;
  }

  async getBytes(key: string): Promise<Buffer> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async lastByte(key: string): Promise<number | null> {
    try {
      const res = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: 'bytes=-1' }),
      );
      const bytes = await res.Body!.transformToByteArray();
      return bytes.length ? bytes[bytes.length - 1]! : null;
    } catch (err) {
      // An empty object can't satisfy a range request.
      if ((err as { name?: string }).name === 'InvalidRange') return null;
      throw err;
    }
  }
}

/** Raw copy of a picked file: one key per content, so a re-drop never overwrites a file in use. */
export function rawFileKey(accountId: string, day: string, sha256: Uint8Array, name: string): string {
  return `raw/${accountId}/${day}/${Buffer.from(sha256).toString('hex')}/${name}`;
}
