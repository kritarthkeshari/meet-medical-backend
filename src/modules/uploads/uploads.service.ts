import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import { AppError } from '../../utils/errors';

export const s3Client = new S3Client({
  region: process.env.AWS_REGION || 'ap-south-1',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
  },
});

export class UploadsService {
  /**
   * Upload a file buffer to AWS S3
   * @param fileBuffer The file content buffer
   * @param mimetype The file's MIME type
   * @param originalName The original file name
   * @param folder The target folder inside S3 (e.g., 'prescriptions', 'reports')
   * @returns The S3 key string
   */
  static async uploadFile(
    fileBuffer: Buffer,
    mimetype: string,
    originalName: string,
    folder: string = 'general'
  ): Promise<string> {
    // Name every missing variable at once. A partially-configured S3 setup
    // previously failed deep inside the AWS SDK with an opaque message, which
    // reached the admin panel only as "Something went wrong".
    const missing = [
      !process.env.AWS_S3_BUCKET && 'AWS_S3_BUCKET',
      !process.env.AWS_ACCESS_KEY_ID && 'AWS_ACCESS_KEY_ID',
      !process.env.AWS_SECRET_ACCESS_KEY && 'AWS_SECRET_ACCESS_KEY',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new AppError(
        `File storage is not configured on the server (missing ${missing.join(', ')}). ` +
          'Uploads cannot work until these are set.',
        503
      );
    }
    const bucketName = process.env.AWS_S3_BUCKET as string;

    const extension = path.extname(originalName) || '';
    const uniqueFileName = `${uuidv4()}${extension}`;
    const key = `${folder}/${uniqueFileName}`;

    const command = new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: fileBuffer,
      ContentType: mimetype,
    });

    try {
      await s3Client.send(command, { abortSignal: AbortSignal.timeout(60_000) });
    } catch (error) {
      const name = (error as Error).name;
      console.error('[Uploads] Storage upload failed:', name, (error as Error).message);
      if (['TimeoutError', 'AbortError', 'RequestTimeout'].includes(name)) {
        throw new AppError('File storage took too long to respond. Please check your connection and retry the upload.', 504);
      }
      throw new AppError('File storage is temporarily unavailable. Please retry shortly. If a small file still fails, contact support.', 503);
    }

    return key;
  }

  /**
   * Generates a short-lived presigned URL for downloading/viewing a file
   * @param key The S3 key of the file
   * @param expiresIn Expiration time in seconds (default 300s = 5m)
   * @returns The signed URL
   */
  static async getPresignedUrl(key: string, expiresIn: number = 300): Promise<string> {
    const bucketName = process.env.AWS_S3_BUCKET;
    if (!bucketName) {
      throw new Error('AWS_S3_BUCKET is not configured in the environment.');
    }

    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: key,
    });

    const signedUrl = await getSignedUrl(s3Client, command, { expiresIn });
    return signedUrl;
  }

  /**
   * Reads a stored file back into memory.
   *
   * For work the server has to do on the bytes themselves — stamping a
   * letterhead onto a report, say — where a link the browser can follow is no
   * use.
   */
  static async getFileBuffer(key: string): Promise<Buffer> {
    const bucketName = process.env.AWS_S3_BUCKET;
    if (!bucketName) {
      throw new Error('AWS_S3_BUCKET is not configured in the environment.');
    }

    const response = await s3Client.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));
    const body = response.Body as unknown as AsyncIterable<Uint8Array> | undefined;
    if (!body) throw new Error(`No content stored at ${key}.`);

    const chunks: Uint8Array[] = [];
    for await (const chunk of body) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  /**
   * Returns true if `ref` is a bare S3 key we own (i.e. something uploaded to
   * our bucket), as opposed to a full external URL (seed/legacy images) or an
   * empty value. Only owned keys are safe to delete.
   */
  static isOwnKey(ref?: string | null): boolean {
    const value = (ref ?? '').trim();
    if (!value) return false;
    if (/^(https?:)?\/\//i.test(value)) return false; // full/protocol-relative URL
    if (/^(data|blob):/i.test(value)) return false;
    return true;
  }

  /**
   * Delete one or more objects from S3. Full external URLs and empty values are
   * ignored — only bare keys we own are removed. Never throws: image cleanup is
   * best-effort and must not fail the surrounding DB operation.
   */
  static async deleteFiles(keys: Array<string | null | undefined>): Promise<void> {
    const bucketName = process.env.AWS_S3_BUCKET;
    if (!bucketName) return;

    const ownKeys = Array.from(
      new Set(
        keys
          .map((k) => (k ?? '').trim())
          .filter((k) => UploadsService.isOwnKey(k))
      )
    );
    if (ownKeys.length === 0) return;

    try {
      await s3Client.send(
        new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: { Objects: ownKeys.map((Key) => ({ Key })), Quiet: true },
        })
      );
    } catch (err) {
      // Log and swallow — an orphaned object is far less harmful than a failed update.
      console.error('[Uploads] Failed to delete S3 objects:', ownKeys, err);
    }
  }

  /**
   * Given the previous and next image references for a record, delete from S3
   * any owned key that was present before but is no longer referenced.
   */
  static async deleteRemovedImages(
    oldRefs: Array<string | null | undefined>,
    newRefs: Array<string | null | undefined>
  ): Promise<void> {
    const keep = new Set(
      newRefs.map((r) => (r ?? '').trim()).filter((r) => r.length > 0)
    );
    const removed = oldRefs.filter(
      (r) => UploadsService.isOwnKey(r) && !keep.has((r ?? '').trim())
    );
    await UploadsService.deleteFiles(removed);
  }
}
