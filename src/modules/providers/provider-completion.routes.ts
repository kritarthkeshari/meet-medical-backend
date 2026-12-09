import { Router } from 'express';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import { completionSchema, ProviderCompletionService } from './provider-completion.service';
const router = Router();
router.use(authenticate, restrictTo('STAFF', 'VENDOR'));
router.get('/', async (req, res, next) => {
  try { res.json({ status: 'success', data: await ProviderCompletionService.get(req.user!.id) }); }
  catch (error) { next(error); }
});
router.post('/', validate(completionSchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await ProviderCompletionService.submit(req.user!.id, req.body) }); }
  catch (error) { next(error); }
});
export default router;
