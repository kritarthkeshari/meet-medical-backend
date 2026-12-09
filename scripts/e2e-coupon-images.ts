/** Own fixtures only. Exercises HTTP, auth, DB persistence and actual AWS storage. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app';
import prisma from '../src/utils/prisma';
import config from '../src/config';
import redis from '../src/utils/redis';
import { UploadsService } from '../src/modules/uploads/uploads.service';

const code = `E2E_${randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
let imageKey: string | undefined;
let checks = 0;
const check = (value: unknown, message: string) => { assert.ok(value, message); checks++; };
async function main() {
  const admin = await prisma.user.findFirstOrThrow({ where: { role: 'ADMIN', status: 'ACTIVE' } });
  const token = jwt.sign({ userId: admin.id, phone: admin.phone, role: admin.role }, config.JWT_SECRET, { expiresIn: '15m' });
  const auth = { Authorization: `Bearer ${token}` };
  const base = '/api/v1/coupons';
  const input = { code, title: 'E2E coupon artwork', description: 'Disposable test offer', discountType: 'PERCENTAGE', discountValue: 20, isActive: false, imageUrl: 'https://example.com/care.png' };
  check((await request(app).post(`${base}/admin`).send(input)).status === 401, 'Creation requires authentication');
  for (const patch of [{ title: '' }, { description: '' }, { discountValue: 101 }, { usageLimit: -1 }, { imageUrl: 'javascript:alert(1)' }, { validFrom: '2026-10-10T00:00:00Z', validUntil: '2026-10-09T00:00:00Z' }]) {
    const response = await request(app).post(`${base}/admin`).set(auth).send({ ...input, ...patch });
    check(response.status === 400, `Invalid coupon rejected: ${response.status}`);
  }
  const created = await request(app).post(`${base}/admin`).set(auth).send(input);
  check(created.status === 201, `Create coupon: ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.data.coupon.id;
  check((await prisma.coupon.findUniqueOrThrow({ where: { id } })).imageUrl === input.imageUrl, 'External URL stored in DB');
  const duplicate = await request(app).post(`${base}/admin`).set(auth).send(input);
  check(duplicate.status === 400, 'Duplicate code rejected');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGfkAAAAASUVORK5CYII=', 'base64');
  const upload = await request(app).post('/api/v1/uploads').set(auth).field('folder', 'coupons').attach('file', bytes, { filename: 'e2e-coupon.png', contentType: 'image/png' });
  imageKey = upload.body.data?.key;
  check(upload.status === 201 && imageKey?.startsWith('coupons/'), `AWS upload returns coupon key: ${upload.status}`);
  check((await UploadsService.getFileBuffer(imageKey!)).equals(bytes), 'Uploaded AWS bytes match');
  const publicImage = await fetch(`https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION || 'ap-south-1'}.amazonaws.com/${imageKey}`);
  check(publicImage.ok && Buffer.from(await publicImage.arrayBuffer()).equals(bytes), 'Image is publicly readable by the app');
  const edited = await request(app).patch(`${base}/admin/${id}`).set(auth).send({ imageUrl: imageKey });
  check(edited.status === 200 && edited.body.data.coupon.imageUrl === imageKey, 'Coupon artwork can be replaced with uploaded image');
  const list = await request(app).get(`${base}/admin`).set(auth);
  check(list.body.data.coupons.some((c: { id: string; imageUrl: string }) => c.id === id && c.imageUrl === imageKey), 'Admin list preserves the image');
  const publicList = await request(app).get(base);
  check(publicList.status === 200 && publicList.body.data.coupons.every((c: object) => 'imageUrl' in c), 'Public app API includes image references');
  // Keep disposable test offers inactive throughout the run.
  const service = await import('../src/modules/coupons/coupons.service');
  check((await service.CouponsService.listActive({})).every(c => c.id !== id), 'Inactive test offer stays hidden');
  const removed = await request(app).patch(`${base}/admin/${id}`).set(auth).send({ imageUrl: null });
  check(removed.status === 200 && removed.body.data.coupon.imageUrl === null, 'Image removal persists null for the app fallback');
  check((await request(app).patch(`${base}/admin/${id}`).set(auth).send({ usageLimit: 0 })).status === 400, 'Invalid edits rejected');
  console.log(`Passed ${checks} coupon API / database / AWS checks.`);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => {
  await prisma.coupon.deleteMany({ where: { code } });
  if (imageKey) await UploadsService.deleteFiles([imageKey]);
  await prisma.$disconnect();
  redis.disconnect();
});
