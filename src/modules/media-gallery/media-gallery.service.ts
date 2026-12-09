import path from 'path';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import prisma from '../../utils/prisma';
import { AppError } from '../../utils/errors';
import config from '../../config';
import { resolveMediaReference } from '../../utils/media-reference';
import { s3Client } from '../uploads/uploads.service';
import { isProtectedFolder } from './media-gallery.policy';

export type MediaFileType = 'image' | 'pdf' | 'video' | 'document' | 'other';
export type MediaSort = 'newest' | 'oldest' | 'name' | 'largest' | 'smallest';

interface StoredObject {
  key: string;
  name: string;
  size: number;
  lastModified: string;
  type: MediaFileType;
}

export interface MediaFile extends StoredObject {
  /** Short-lived signed link for thumbnails and previews. */
  previewUrl: string;
  /** Stable public link. Always null for a protected folder. */
  publicUrl: string | null;
}

export interface ListFilesOptions {
  page: number;
  limit: number;
  search?: string;
  type?: MediaFileType;
  sort: MediaSort;
  fresh?: boolean;
}

const OPEN_PREVIEW_SECONDS = 15 * 60;
const PROTECTED_LINK_SECONDS = 5 * 60;

/**
 * The most keys read from one folder. S3 returns keys alphabetically and has no
 * search, date order or count, so all three are worked out here from one
 * folder's key list. The cap keeps a runaway folder from costing unbounded time.
 */
export const MAX_FOLDER_KEYS = 20_000;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_FOLDERS = 6;
const S3_TIMEOUT_MS = 20_000;

const TYPE_BY_EXTENSION: Record<string, MediaFileType> = {
  jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', gif: 'image', svg: 'image',
  heic: 'image', heif: 'image', bmp: 'image', avif: 'image', ico: 'image',
  pdf: 'pdf',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video',
  doc: 'document', docx: 'document', xls: 'document', xlsx: 'document', csv: 'document',
  ppt: 'document', pptx: 'document', txt: 'document', rtf: 'document',
};

export function fileTypeOf(key: string): MediaFileType {
  return TYPE_BY_EXTENSION[path.extname(key).slice(1).toLowerCase()] ?? 'other';
}

function bucket(): string {
  const name = process.env.AWS_S3_BUCKET;
  if (!name || !process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    throw new AppError('File storage is not configured on the server.', 503);
  }
  return name;
}

function storageFailure(error: unknown): AppError {
  const { name, message } = error as Error;
  console.error('[MediaGallery] Storage request failed:', name, message);
  if (name === 'AccessDenied') {
    return new AppError('The storage credentials do not allow this action. Check the IAM policy on the server.', 503);
  }
  return new AppError('File storage is temporarily unavailable. Please retry shortly.', 503);
}

async function send<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  try {
    return await run(AbortSignal.timeout(S3_TIMEOUT_MS));
  } catch (error) {
    throw storageFailure(error);
  }
}

interface FolderListing {
  at: number;
  objects: StoredObject[];
  truncated: boolean;
}

const listingCache = new Map<string, FolderListing>();
const inFlight = new Map<string, Promise<FolderListing>>();

async function scanFolder(folder: string): Promise<FolderListing> {
  const Bucket = bucket();
  const prefix = `${folder}/`;
  const objects: StoredObject[] = [];
  let ContinuationToken: string | undefined;
  let truncated = false;

  do {
    const page = await send((abortSignal) =>
      s3Client.send(
        new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken, MaxKeys: 1000 }),
        { abortSignal }
      )
    );
    for (const item of page.Contents ?? []) {
      // A zero-byte key ending in "/" is the console's folder marker, not a file.
      if (!item.Key || item.Key.endsWith('/')) continue;
      objects.push({
        key: item.Key,
        name: item.Key.slice(prefix.length),
        size: item.Size ?? 0,
        lastModified: (item.LastModified ?? new Date(0)).toISOString(),
        type: fileTypeOf(item.Key),
      });
    }
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    if (ContinuationToken && objects.length >= MAX_FOLDER_KEYS) {
      truncated = true;
      ContinuationToken = undefined;
    }
  } while (ContinuationToken);

  return { at: Date.now(), objects, truncated };
}

async function folderListing(folder: string, fresh = false): Promise<FolderListing> {
  const cached = listingCache.get(folder);
  if (!fresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;

  const running = inFlight.get(folder);
  if (running) return running;

  const scan = scanFolder(folder)
    .then((listing) => {
      listingCache.delete(folder);
      listingCache.set(folder, listing);
      if (listingCache.size > CACHE_MAX_FOLDERS) {
        listingCache.delete(listingCache.keys().next().value as string);
      }
      return listing;
    })
    .finally(() => inFlight.delete(folder));
  inFlight.set(folder, scan);
  return scan;
}

const COMPARE: Record<MediaSort, (a: StoredObject, b: StoredObject) => number> = {
  newest: (a, b) => b.lastModified.localeCompare(a.lastModified),
  oldest: (a, b) => a.lastModified.localeCompare(b.lastModified),
  name: (a, b) => a.name.localeCompare(b.name),
  largest: (a, b) => b.size - a.size,
  smallest: (a, b) => a.size - b.size,
};

/** A short-lived signed link, inline for viewing or as an attachment for download. */
export async function signedFileUrl(key: string, options: { download?: boolean; expiresIn?: number } = {}): Promise<string> {
  const fileName = path.basename(key).replace(/["\\\r\n]/g, '');
  const command = new GetObjectCommand({
    Bucket: bucket(),
    Key: key,
    ResponseContentDisposition: options.download ? `attachment; filename="${fileName}"` : 'inline',
  });
  const expiresIn = options.expiresIn ?? (isProtectedFolder(key.split('/')[0]) ? PROTECTED_LINK_SECONDS : OPEN_PREVIEW_SECONDS);
  return getSignedUrl(s3Client, command, { expiresIn });
}

function publicUrlOf(key: string): string {
  return resolveMediaReference(key, config.MEDIA_CDN_BASE_URL, config.S3_PUBLIC_BASE_URL);
}

export const MediaGalleryService = {
  /** Top-level folders only: one delimited listing, never a walk of the bucket. */
  async listFolders(): Promise<string[]> {
    const Bucket = bucket();
    const folders: string[] = [];
    let ContinuationToken: string | undefined;
    do {
      const page = await send((abortSignal) =>
        s3Client.send(new ListObjectsV2Command({ Bucket, Delimiter: '/', ContinuationToken }), { abortSignal })
      );
      for (const prefix of page.CommonPrefixes ?? []) {
        if (prefix.Prefix) folders.push(prefix.Prefix.replace(/\/$/, ''));
      }
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return folders.sort((a, b) => a.localeCompare(b));
  },

  async listFiles(folder: string, options: ListFilesOptions) {
    const listing = await folderListing(folder, options.fresh);
    const needle = options.search?.trim().toLowerCase();
    const matches = listing.objects
      .filter((item) => !options.type || item.type === options.type)
      .filter((item) => !needle || item.name.toLowerCase().includes(needle))
      .sort(COMPARE[options.sort]);

    const totalPages = Math.max(1, Math.ceil(matches.length / options.limit));
    const page = Math.min(options.page, totalPages);
    const start = (page - 1) * options.limit;
    const isProtected = isProtectedFolder(folder);

    const items: MediaFile[] = await Promise.all(
      matches.slice(start, start + options.limit).map(async (item) => ({
        ...item,
        previewUrl: await signedFileUrl(item.key),
        publicUrl: isProtected ? null : publicUrlOf(item.key),
      }))
    );

    return {
      items,
      page,
      limit: options.limit,
      total: matches.length,
      totalPages,
      totalBytes: matches.reduce((sum, item) => sum + item.size, 0),
      truncated: listing.truncated,
    };
  },

  /** Removes keys and reports each failure: S3 answers 200 even when some fail. */
  async deleteFiles(keys: string[]): Promise<{ deleted: string[]; failed: { key: string; message: string }[] }> {
    const Bucket = bucket();
    const result = await send((abortSignal) =>
      s3Client.send(
        new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }),
        { abortSignal }
      )
    );
    const failed = (result.Errors ?? []).map((error) => ({
      key: error.Key ?? '',
      message: error.Code === 'AccessDenied' ? 'Not allowed by the storage credentials.' : error.Message ?? 'Could not delete.',
    }));
    const failedKeys = new Set(failed.map((item) => item.key));
    for (const folder of new Set(keys.map((key) => key.split('/')[0]))) listingCache.delete(folder);
    return { deleted: keys.filter((key) => !failedKeys.has(key)), failed };
  },
};

// --- Reference check ------------------------------------------------------

/**
 * Columns that can hold a file: one for a key, a full URL, a /uploads/view link,
 * or rich text and JSON with links inside. Read from the live schema so a column
 * added later is covered without anyone remembering to list it here.
 */
const REFERENCE_COLUMN_PATTERN =
  '(url|image|photo|icon|file_?key|filekey|attachment|pic$|banner|logo|qr|media|thumbnail|letterhead|prescription|report|document|^content$|^body$|sections|gallery|^value$|^data$|^config$)';
const REFERENCE_TABLE_TIMEOUT_MS = 2_500;
const REFERENCE_TOTAL_BUDGET_MS = 15_000;
const COLUMN_CACHE_TTL_MS = 10 * 60_000;

export interface FileReference {
  key: string;
  places: { table: string; column: string; count: number }[];
}

export interface ReferenceReport {
  references: FileReference[];
  /** False when some tables could not be checked in time: absence proves nothing then. */
  complete: boolean;
  tablesChecked: number;
  tablesSkipped: string[];
}

type TableColumns = Map<string, string[]>;
let columnCache: { at: number; tables: TableColumns } | null = null;

async function referenceColumns(): Promise<TableColumns> {
  if (columnCache && Date.now() - columnCache.at < COLUMN_CACHE_TTL_MS) return columnCache.tables;
  const rows = await prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')
      AND column_name ~* ${REFERENCE_COLUMN_PATTERN}
      AND column_name !~* '(type|name|alt|mime|status|id)$'
      AND table_name NOT LIKE '\\_prisma%'
  `;
  const tables: TableColumns = new Map();
  for (const row of rows) {
    tables.set(row.table_name, [...(tables.get(row.table_name) ?? []), row.column_name]);
  }
  columnCache = { at: Date.now(), tables };
  return tables;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * Matches on the file's own name, not its full key: the same file is stored as
 * a bare key, a full S3 or CDN URL, or a /uploads/view?key= link with an encoded
 * slash, and the name is the one part common to all of them. Upload names are
 * UUIDs, so this does not over-match; a hand-named file can, which errs towards
 * a warning rather than a broken record.
 */
export async function findReferences(keys: string[]): Promise<ReferenceReport> {
  const needles = keys.map((key) => ({ key, name: path.posix.basename(key) }));
  const patterns = needles.map((needle) => likePattern(needle.name));
  const found = new Map<string, Map<string, { table: string; column: string; count: number }>>();
  const skipped: string[] = [];
  let checked = 0;

  const tables = await referenceColumns();
  const deadline = Date.now() + REFERENCE_TOTAL_BUDGET_MS;

  for (const [table, columns] of tables) {
    if (Date.now() > deadline) {
      skipped.push(table);
      continue;
    }
    const cast = columns.map((column) => `${quoteIdent(column)}::text AS ${quoteIdent(column)}`).join(', ');
    const where = columns.map((column) => `${quoteIdent(column)}::text LIKE ANY($1::text[])`).join(' OR ');
    const sql = `SELECT ${cast} FROM ${quoteIdent(table)} WHERE ${where} LIMIT 200`;
    try {
      const rows = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${REFERENCE_TABLE_TIMEOUT_MS}`);
        return tx.$queryRawUnsafe<Record<string, string | null>[]>(sql, patterns);
      }, { timeout: REFERENCE_TABLE_TIMEOUT_MS + 2_000 });
      checked += 1;
      for (const row of rows) {
        for (const column of columns) {
          const value = row[column];
          if (!value) continue;
          for (const needle of needles) {
            if (!value.includes(needle.name)) continue;
            const places = found.get(needle.key) ?? new Map();
            const id = `${table}.${column}`;
            const place = places.get(id) ?? { table, column, count: 0 };
            place.count += 1;
            places.set(id, place);
            found.set(needle.key, places);
          }
        }
      }
    } catch (error) {
      console.warn('[MediaGallery] Reference check skipped a table:', table, (error as Error).message);
      skipped.push(table);
    }
  }

  return {
    references: [...found.entries()].map(([key, places]) => ({ key, places: [...places.values()] })),
    complete: skipped.length === 0,
    tablesChecked: checked,
    tablesSkipped: skipped,
  };
}
