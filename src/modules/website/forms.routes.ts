import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as schema from './forms.schema';
import * as service from './forms.service';

const router = Router();
const captureLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
  message: { status: 'error', message: 'Too many submissions. Please try again later.' } });
router.post('/public/submissions', captureLimit, validate(schema.captureSubmissionSchema), async (req, res) => {
  if (req.body.website) { res.status(202).json({ status: 'success', data: { received: true } }); return; }
  const receipt = await service.captureSubmission(req.body);
  res.status(201).json({ status: 'success', data: receipt });
});
router.post('/public/newsletter', captureLimit, validate(schema.captureNewsletterSchema), async (req, res) => {
  if (!req.body.website) await service.captureNewsletter(req.body);
  res.status(200).json({ status: 'success', data: { received: true } });
});
router.post('/public/newsletter/unsubscribe', captureLimit, validate(schema.unsubscribeSchema), async (req, res) => {
  await service.unsubscribe(req.body.token);
  res.json({ status: 'success', data: { received: true } });
});
router.use(authenticate, restrictTo('ADMIN'));
router.get('/submissions', validate(schema.listFormsSchema), async (req, res) => {
  res.json({ status: 'success', data: await service.listSubmissions(req.query as unknown as Parameters<typeof service.listSubmissions>[0]) });
});
router.get('/submissions/:id', validate(schema.formIdSchema), async (req, res) => {
  res.json({ status: 'success', data: await service.getSubmission(req.params.id) });
});
router.patch('/submissions/:id', validate(schema.updateSubmissionSchema), async (req, res) => {
  res.json({ status: 'success', data: await service.updateSubmission(req.params.id, req.body) });
});
router.get('/newsletter', validate(schema.listFormsSchema), async (req, res) => {
  res.json({ status: 'success', data: await service.listSubscribers(req.query as unknown as Parameters<typeof service.listSubscribers>[0]) });
});
router.patch('/newsletter/:id', validate(schema.updateNewsletterSchema), async (req, res) => {
  await service.setSubscriberActive(req.params.id, req.body.active);
  res.json({ status: 'success', data: { updated: true } });
});
export default router;
