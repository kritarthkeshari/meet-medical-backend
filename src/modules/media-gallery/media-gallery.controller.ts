import { NextFunction, Request, Response } from 'express';
import { logAudit } from '../../utils/logger';
import {
  folderOfKey,
  isProtectedFolder,
  isUnlockTokenValid,
  isValidFolder,
  issueUnlockToken,
  passwordHash,
  verifyGalleryPassword,
} from './media-gallery.policy';
import {
  findReferences,
  MediaFileType,
  MediaGalleryService,
  MediaSort,
  signedFileUrl,
} from './media-gallery.service';

export const MIN_PAGE_SIZE = 6;
export const MAX_PAGE_SIZE = 200;
export const MAX_KEYS_PER_REQUEST = 200;

const SORTS: readonly MediaSort[] = ['newest', 'oldest', 'name', 'largest', 'smallest'];
const TYPES: readonly MediaFileType[] = ['image', 'pdf', 'video', 'document', 'other'];

type Refusal = { status: number; code: string; message: string };

const LOCKED: Refusal = {
  status: 403,
  code: 'MEDIA_LOCKED',
  message: 'The media gallery is locked. Unlock it to continue.',
};
const NOT_CONFIGURED: Refusal = {
  status: 503,
  code: 'MEDIA_PASSWORD_NOT_CONFIGURED',
  message: 'The gallery password has not been set on the server, so the gallery stays locked. Set MEDIA_GALLERY_PASSWORD_HASH.',
};
// Not 401: the admin panel treats any 401 as an ended login and signs the user out.
const BAD_PASSWORD: Refusal = {
  status: 403,
  code: 'MEDIA_BAD_PASSWORD',
  message: 'That password is not correct.',
};

const refuse = (res: Response, refusal: Refusal) =>
  res.status(refusal.status).json({ status: 'error', code: refusal.code, message: refusal.message });

const badRequest = (res: Response, message: string) =>
  res.status(400).json({ status: 'error', message });

const hasUnlock = (req: Request) => isUnlockTokenValid(req.get('x-media-unlock'), req.user!.id);

/** The single place the unlock is checked. Returns false once it has refused. */
function requireUnlock(req: Request, res: Response, target: string): boolean {
  if (!passwordHash()) {
    refuse(res, NOT_CONFIGURED);
    return false;
  }
  if (!hasUnlock(req)) {
    logAudit('MEDIA_GALLERY_LOCKED_REFUSAL', req.user!.id, `Refused ${req.method} on ${target}`, req.ip);
    refuse(res, LOCKED);
    return false;
  }
  return true;
}

/**
 * Validates a key list before any work is done. Only the upload-form picker works
 * without an unlock, and it only lists open folders: every action on a file, in
 * any folder, needs the gallery unlocked.
 */
function readKeys(req: Request, res: Response): string[] | null {
  const raw: unknown = req.body?.keys;
  if (!Array.isArray(raw) || raw.length === 0) {
    badRequest(res, 'Choose at least one file.');
    return null;
  }
  if (raw.length > MAX_KEYS_PER_REQUEST) {
    badRequest(res, `Choose at most ${MAX_KEYS_PER_REQUEST} files at a time.`);
    return null;
  }
  const folders = new Set<string>();
  for (const key of raw) {
    const folder = folderOfKey(key);
    if (!folder) {
      badRequest(res, 'One of the chosen files has an invalid key.');
      return null;
    }
    folders.add(folder);
  }
  if (!requireUnlock(req, res, [...folders].join(', '))) return null;
  return [...new Set(raw as string[])];
}

const clampInt = (value: unknown, fallback: number, min: number, max: number) => {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

export const MediaGalleryController = {
  async listFolders(req: Request, res: Response, next: NextFunction) {
    try {
      const names = await MediaGalleryService.listFolders();
      res.set('Cache-Control', 'no-store').json({
        status: 'success',
        data: {
          folders: names.map((name) => ({ name, protected: isProtectedFolder(name) })),
          passwordConfigured: Boolean(passwordHash()),
          unlocked: hasUnlock(req),
          pageSize: { min: MIN_PAGE_SIZE, max: MAX_PAGE_SIZE },
        },
      });
    } catch (error) {
      next(error);
    }
  },

  async unlock(req: Request, res: Response, next: NextFunction) {
    try {
      if (!passwordHash()) {
        refuse(res, NOT_CONFIGURED);
        return;
      }
      if (!(await verifyGalleryPassword(req.body?.password))) {
        logAudit('MEDIA_GALLERY_UNLOCK_FAILED', req.user!.id, 'Wrong gallery password', req.ip);
        refuse(res, BAD_PASSWORD);
        return;
      }
      logAudit('MEDIA_GALLERY_UNLOCKED', req.user!.id, 'Protected folders unlocked', req.ip);
      res.set('Cache-Control', 'no-store').json({ status: 'success', data: issueUnlockToken(req.user!.id) });
    } catch (error) {
      next(error);
    }
  },

  async listFiles(req: Request, res: Response, next: NextFunction) {
    try {
      const { folder, search, type, sort } = req.query;
      if (!isValidFolder(folder)) {
        badRequest(res, 'Choose a folder.');
        return;
      }
      // Open folders list without an unlock: this is what the upload-form picker reads.
      if (isProtectedFolder(folder) && !requireUnlock(req, res, folder)) return;

      const data = await MediaGalleryService.listFiles(folder, {
        page: clampInt(req.query.page, 1, 1, 1_000_000),
        limit: clampInt(req.query.limit, 24, MIN_PAGE_SIZE, MAX_PAGE_SIZE),
        search: typeof search === 'string' ? search.slice(0, 200) : undefined,
        type: TYPES.includes(type as MediaFileType) ? (type as MediaFileType) : undefined,
        sort: SORTS.includes(sort as MediaSort) ? (sort as MediaSort) : 'newest',
        fresh: req.query.fresh === '1',
      });
      if (isProtectedFolder(folder)) {
        logAudit('MEDIA_GALLERY_LIST', req.user!.id, `Listed protected folder ${folder}`, req.ip);
      }
      res.set('Cache-Control', 'no-store').json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  },

  async fileUrl(req: Request, res: Response, next: NextFunction) {
    try {
      const { key } = req.query;
      const folder = folderOfKey(key);
      if (!folder) {
        badRequest(res, 'A valid file key is required.');
        return;
      }
      if (!requireUnlock(req, res, folder)) return;

      const download = req.query.download === '1';
      const url = await signedFileUrl(key as string, { download });
      if (isProtectedFolder(folder)) {
        logAudit('MEDIA_GALLERY_SIGNED_LINK', req.user!.id, `${download ? 'Download' : 'View'} link for ${key}`, req.ip);
      }
      res.set('Cache-Control', 'no-store').json({ status: 'success', data: { url } });
    } catch (error) {
      next(error);
    }
  },

  async references(req: Request, res: Response, next: NextFunction) {
    try {
      const keys = readKeys(req, res);
      if (!keys) return;
      res.set('Cache-Control', 'no-store').json({ status: 'success', data: await findReferences(keys) });
    } catch (error) {
      next(error);
    }
  },

  async deleteFiles(req: Request, res: Response, next: NextFunction) {
    try {
      const keys = readKeys(req, res);
      if (!keys) return;

      if (keys.length > 1) {
        if (!passwordHash()) {
          refuse(res, NOT_CONFIGURED);
          return;
        }
        if (!(await verifyGalleryPassword(req.body?.password))) {
          logAudit('MEDIA_GALLERY_BULK_DELETE_REFUSED', req.user!.id, `Wrong password for ${keys.length} files`, req.ip);
          refuse(res, BAD_PASSWORD);
          return;
        }
      }

      // Checked here as well as in the dialog: a deletion must never go ahead
      // unwarned because a client skipped the check or it ran before a record changed.
      if (req.body?.acknowledgeReferences !== true) {
        const report = await findReferences(keys);
        if (report.references.length > 0 || !report.complete) {
          res.status(409).json({
            status: 'error',
            code: 'MEDIA_REFERENCED',
            message: report.references.length > 0
              ? 'Some of these files are still used elsewhere. Confirm to delete them anyway.'
              : 'Not every record could be checked for these files. Confirm to delete them anyway.',
            data: report,
          });
          return;
        }
      }

      const result = await MediaGalleryService.deleteFiles(keys);
      logAudit(
        'MEDIA_GALLERY_DELETE',
        req.user!.id,
        `Deleted ${result.deleted.length} of ${keys.length}: ${result.deleted.join(', ')}`,
        req.ip
      );
      res.json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  },
};
