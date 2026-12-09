import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';

const mockSend = jest.fn();
const mockQueryRaw = jest.fn();
const mockTransaction = jest.fn();
const CURRENT_USER = { id: 'admin-1', role: 'ADMIN' };

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockSend })),
  PutObjectCommand: jest.fn((input) => ({ kind: 'put', input })),
  GetObjectCommand: jest.fn((input) => ({ kind: 'get', input })),
  ListObjectsV2Command: jest.fn((input) => ({ kind: 'list', input })),
  DeleteObjectsCommand: jest.fn((input) => ({ kind: 'delete', input })),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(async (_client, command, options) => `https://signed.test/${command.input.Key}?expires=${options.expiresIn}`),
}));
jest.mock('uuid', () => ({ v4: () => 'uuid' }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, logAudit: jest.fn(), default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => ({ onSystemError: jest.fn() }));
jest.mock('../../src/config', () => ({
  __esModule: true,
  default: { NODE_ENV: 'test', JWT_SECRET: 'unit-test-secret', MEDIA_CDN_BASE_URL: 'https://cdn.test', S3_PUBLIC_BASE_URL: 'https://s3.test' },
}));
jest.mock('../../src/utils/prisma', () => ({
  __esModule: true,
  default: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args), $transaction: (...args: unknown[]) => mockTransaction(...args) },
}));
jest.mock('../../src/middleware/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => { req.user = CURRENT_USER; next(); },
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
}));

const PASSWORD = 'unit-test-password';
const object = (Key: string, Size = 10, day = 1) => ({ Key, Size, LastModified: new Date(Date.UTC(2026, 0, day)) });

function buildApp() {
  // resetModules gives each test a fresh listing cache.
  const routes = require('../../src/modules/media-gallery/media-gallery.routes').default;
  const errorHandler = require('../../src/middleware/error.middleware').default;
  const app = express();
  app.use(express.json());
  app.use('/media', routes);
  app.use(errorHandler);
  return app;
}

function sentCommands(kind: string) {
  return mockSend.mock.calls.map((call) => call[0]).filter((command) => command.kind === kind);
}

async function unlockToken(app: express.Express) {
  const response = await request(app).post('/media/unlock').send({ password: PASSWORD });
  expect(response.status).toBe(200);
  return response.body.data.token as string;
}

beforeAll(async () => {
  process.env.MEDIA_GALLERY_PASSWORD_HASH = await bcrypt.hash(PASSWORD, 4);
});

beforeEach(() => {
  jest.resetModules();
  process.env.AWS_S3_BUCKET = 'test-bucket';
  process.env.AWS_ACCESS_KEY_ID = 'id';
  process.env.AWS_SECRET_ACCESS_KEY = 'secret';
  mockSend.mockReset();
  mockQueryRaw.mockReset().mockResolvedValue([]);
  mockTransaction.mockReset().mockResolvedValue([]);
});

describe('folder classification', () => {
  test('unknown, misspelt and private folders are protected; listed public ones are open', () => {
    const { isProtectedFolder } = require('../../src/modules/media-gallery/media-gallery.policy');
    for (const folder of ['lab-reports', 'documents', 'lab-letterheads', 'prescriptions', 'registrations', 'ticket_attachments', 'payment', 'user-profile-pic', 'brand-new-folder', 'Blog']) {
      expect(isProtectedFolder(folder)).toBe(true);
    }
    for (const folder of ['blog', 'care-team', 'website', 'notifications']) {
      expect(isProtectedFolder(folder)).toBe(false);
    }
  });

  test('keys cannot disguise the folder they belong to', () => {
    const { folderOfKey } = require('../../src/modules/media-gallery/media-gallery.policy');
    expect(folderOfKey('blog/a.png')).toBe('blog');
    expect(folderOfKey('lab-reports/sub/a.pdf')).toBe('lab-reports');
    for (const key of ['blog/../lab-reports/a.pdf', '/lab-reports/a.pdf', 'blog//a.png', 'blog/', 'a.png', '', 'blog\\a.png', 7]) {
      expect(folderOfKey(key)).toBeNull();
    }
  });
});

describe('protected folders without an unlock', () => {
  test('listing is refused and S3 is never asked', async () => {
    const response = await request(buildApp()).get('/media/files').query({ folder: 'lab-reports' });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('MEDIA_LOCKED');
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('a signed link is refused', async () => {
    const response = await request(buildApp()).get('/media/file-url').query({ key: 'lab-reports/a.pdf' });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('MEDIA_LOCKED');
  });

  test('delete and the reference check are refused, including when mixed with open files', async () => {
    const app = buildApp();
    for (const path of ['/media/delete', '/media/references']) {
      const response = await request(app).post(path).send({ keys: ['blog/a.png', 'documents/b.pdf'], password: PASSWORD, acknowledgeReferences: true });
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('MEDIA_LOCKED');
    }
    expect(sentCommands('delete')).toHaveLength(0);
  });

  test('a forged token, or one signed for another admin, does not open them', async () => {
    const jwt = require('jsonwebtoken');
    const app = buildApp();
    const valid = await unlockToken(app);
    const { sub, aud, exp } = jwt.decode(valid);
    const forged = jwt.sign({ sub, aud, exp }, 'unit-test-secret');
    const refused = await request(app).get('/media/files').query({ folder: 'documents' }).set('x-media-unlock', forged);
    expect(refused.status).toBe(403);
    const { isUnlockTokenValid } = require('../../src/modules/media-gallery/media-gallery.policy');
    expect(isUnlockTokenValid(valid, 'someone-else')).toBe(false);
    expect(isUnlockTokenValid(valid, CURRENT_USER.id)).toBe(true);
  });

  test('stay closed with a clear message when no password has been set', async () => {
    const saved = process.env.MEDIA_GALLERY_PASSWORD_HASH;
    delete process.env.MEDIA_GALLERY_PASSWORD_HASH;
    try {
      const response = await request(buildApp()).get('/media/files').query({ folder: 'documents' });
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('MEDIA_PASSWORD_NOT_CONFIGURED');
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      process.env.MEDIA_GALLERY_PASSWORD_HASH = saved;
    }
  });
});

describe('unlock', () => {
  test('a wrong password is refused without a 401, which would sign the admin out', async () => {
    const response = await request(buildApp()).post('/media/unlock').send({ password: 'nope' });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('MEDIA_BAD_PASSWORD');
  });

  test('repeated wrong passwords are rate limited', async () => {
    const app = buildApp();
    let last = 0;
    for (let attempt = 0; attempt < 9; attempt += 1) {
      last = (await request(app).post('/media/unlock').send({ password: 'nope' })).status;
    }
    expect(last).toBe(429);
  });

  test('protected files list with signed links only, never a public URL', async () => {
    const app = buildApp();
    const token = await unlockToken(app);
    mockSend.mockResolvedValueOnce({ Contents: [object('documents/a.pdf')], IsTruncated: false });
    const response = await request(app).get('/media/files').query({ folder: 'documents' }).set('x-media-unlock', token);
    expect(response.status).toBe(200);
    const [file] = response.body.data.items;
    expect(file.publicUrl).toBeNull();
    expect(file.previewUrl).toContain('expires=300');
  });
});

describe('listing an open folder', () => {
  test('reads only the chosen prefix and pages, sorts and searches it', async () => {
    const app = buildApp();
    mockSend.mockResolvedValueOnce({
      Contents: [{ Key: 'blog/', Size: 0 }, object('blog/old.png', 5, 1), object('blog/new.png', 50, 9), object('blog/report.pdf', 20, 5)],
      IsTruncated: false,
    });
    const first = await request(app).get('/media/files').query({ folder: 'blog', limit: 6 });
    expect(first.status).toBe(200);
    expect(sentCommands('list')[0].input).toMatchObject({ Bucket: 'test-bucket', Prefix: 'blog/' });
    expect(first.body.data.total).toBe(3);
    expect(first.body.data.items.map((f: any) => f.name)).toEqual(['new.png', 'report.pdf', 'old.png']);
    expect(first.body.data.items[0].publicUrl).toBe('https://cdn.test/blog/new.png');

    const images = await request(app).get('/media/files').query({ folder: 'blog', type: 'image', sort: 'largest', limit: 6 });
    expect(images.body.data.items.map((f: any) => f.name)).toEqual(['new.png', 'old.png']);
    const searched = await request(app).get('/media/files').query({ folder: 'blog', search: 'REPO' });
    expect(searched.body.data.items.map((f: any) => f.name)).toEqual(['report.pdf']);
    // Served from the one scan of this folder.
    expect(sentCommands('list')).toHaveLength(1);
  });

  test('page size is clamped and an out-of-range page falls back to the last', async () => {
    mockSend.mockResolvedValueOnce({ Contents: Array.from({ length: 10 }, (_, i) => object(`blog/${i}.png`)), IsTruncated: false });
    const response = await request(buildApp()).get('/media/files').query({ folder: 'blog', limit: 1, page: 99 });
    expect(response.body.data.limit).toBe(6);
    expect(response.body.data.totalPages).toBe(2);
    expect(response.body.data.page).toBe(2);
    expect(response.body.data.items).toHaveLength(4);
  });

  test('folders come from one delimited listing, not a walk of the bucket', async () => {
    mockSend.mockResolvedValueOnce({ CommonPrefixes: [{ Prefix: 'lab-reports/' }, { Prefix: 'blog/' }], IsTruncated: false });
    const response = await request(buildApp()).get('/media/folders');
    expect(response.body.data.folders).toEqual([{ name: 'blog', protected: false }, { name: 'lab-reports', protected: true }]);
    expect(sentCommands('list')[0].input.Delimiter).toBe('/');
    expect(sentCommands('list')[0].input.Prefix).toBeUndefined();
  });
});

describe('the gallery lock covers open folders too', () => {
  test('the picker can list an open folder with no unlock at all', async () => {
    mockSend.mockResolvedValueOnce({ Contents: [object('blog/a.png')], IsTruncated: false });
    const response = await request(buildApp()).get('/media/files').query({ folder: 'blog' });
    expect(response.status).toBe(200);
    expect(response.body.data.items[0].key).toBe('blog/a.png');
  });

  test('view links, the reference check and delete are refused on an open folder without an unlock', async () => {
    const app = buildApp();
    const link = await request(app).get('/media/file-url').query({ key: 'blog/a.png' });
    expect(link.status).toBe(403);
    expect(link.body.code).toBe('MEDIA_LOCKED');
    for (const path of ['/media/references', '/media/delete']) {
      const response = await request(app).post(path).send({ keys: ['blog/a.png'], acknowledgeReferences: true });
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('MEDIA_LOCKED');
    }
    expect(sentCommands('delete')).toHaveLength(0);
  });
});

describe('delete', () => {
  test('bulk delete still needs the password when the gallery is unlocked', async () => {
    const app = buildApp();
    const token = await unlockToken(app);
    const response = await request(app).post('/media/delete').set('x-media-unlock', token).send({ keys: ['blog/a.png', 'blog/b.png'], acknowledgeReferences: true });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('MEDIA_BAD_PASSWORD');
    expect(sentCommands('delete')).toHaveLength(0);
  });

  test('with the gallery unlocked, a single file deletes without retyping the password', async () => {
    mockSend.mockResolvedValueOnce({ Errors: [] });
    const app = buildApp();
    const token = await unlockToken(app);
    const response = await request(app).post('/media/delete').set('x-media-unlock', token).send({ keys: ['blog/a.png'], acknowledgeReferences: true });
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ deleted: ['blog/a.png'], failed: [] });
    expect(sentCommands('delete')[0].input.Delete.Objects).toEqual([{ Key: 'blog/a.png' }]);
  });

  test('a partial S3 failure is reported, not hidden', async () => {
    mockSend.mockResolvedValueOnce({ Errors: [{ Key: 'blog/b.png', Code: 'AccessDenied' }] });
    const app = buildApp();
    const token = await unlockToken(app);
    const response = await request(app).post('/media/delete').set('x-media-unlock', token).send({ keys: ['blog/a.png', 'blog/b.png'], password: PASSWORD, acknowledgeReferences: true });
    expect(response.body.data.deleted).toEqual(['blog/a.png']);
    expect(response.body.data.failed[0].key).toBe('blog/b.png');
  });

  test('a file still in use is not deleted until the admin acknowledges it', async () => {
    mockQueryRaw.mockResolvedValue([{ table_name: 'BlogPost', column_name: 'coverImageUrl' }]);
    mockTransaction.mockResolvedValue([{ coverImageUrl: 'https://x.test/uploads/view?key=blog%2Fa.png' }]);
    const app = buildApp();
    const token = await unlockToken(app);
    const response = await request(app).post('/media/delete').set('x-media-unlock', token).send({ keys: ['blog/a.png'] });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('MEDIA_REFERENCED');
    expect(response.body.data.references).toEqual([{ key: 'blog/a.png', places: [{ table: 'BlogPost', column: 'coverImageUrl', count: 1 }] }]);
    expect(sentCommands('delete')).toHaveLength(0);
  });

  test('an incomplete check also needs acknowledging', async () => {
    mockQueryRaw.mockResolvedValue([{ table_name: 'BlogPost', column_name: 'content' }]);
    mockTransaction.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    const app = buildApp();
    const token = await unlockToken(app);
    const response = await request(app).post('/media/delete').set('x-media-unlock', token).send({ keys: ['blog/a.png'] });
    expect(response.status).toBe(409);
    expect(response.body.data.complete).toBe(false);
    expect(response.body.data.tablesSkipped).toEqual(['BlogPost']);
  });

  test('invalid keys and oversized batches are rejected', async () => {
    const app = buildApp();
    expect((await request(app).post('/media/delete').send({ keys: ['blog/../documents/a.pdf'] })).status).toBe(400);
    expect((await request(app).post('/media/delete').send({ keys: [] })).status).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => `blog/${i}.png`);
    expect((await request(app).post('/media/delete').send({ keys: many, password: PASSWORD })).status).toBe(400);
  });
});
