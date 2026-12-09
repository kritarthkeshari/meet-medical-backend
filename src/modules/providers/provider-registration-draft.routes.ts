import { Router } from 'express';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import { ProviderRegistrationDraftService, registrationDraftSchema } from './provider-registration-draft.service';
const router = Router();
router.use(authenticate, restrictTo('STAFF', 'VENDOR'));
router.get('/', async (req, res) => res.json({ status: 'success', data: await ProviderRegistrationDraftService.get(req.user!.id) }));
router.put('/', validate(registrationDraftSchema), async (req, res) => res.json({ status: 'success', data: await ProviderRegistrationDraftService.save(req.user!.id, req.body) }));
export default router;
