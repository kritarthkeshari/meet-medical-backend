import { Router } from 'express';
import * as controller from './admin-notifications.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  channelSchema,
  deleteSchema,
  deliveriesSchema,
  eventSettingSchema,
  idSchema,
  importantSchema,
  listSchema,
  readSchema,
  pushSubscribeSchema,
  pushUnsubscribeSchema,
  testSchema,
} from './admin-notifications.schema';

const router = Router();

router.use(authenticate, restrictTo('ADMIN'));

// ── The inbox ────────────────────────────────────────────────────────────────
router.get('/', validate(listSchema), controller.list);
router.get('/unread-count', controller.unreadCount);
router.get('/export', validate(listSchema), controller.exportCsv);
router.post('/read', validate(readSchema), controller.markRead);
router.post('/read-all', controller.markAllRead);
router.post('/important', validate(importantSchema), controller.setImportant);
// Deletes for everyone — the access rules keep it to the super admin.
router.post('/delete', validate(deleteSchema), controller.remove);

// ── Rules, channels and logs ─────────────────────────────────────────────────
// Registered before `/:id`, or "settings" would be read as a notification id.
router.get('/settings/events', controller.listEventSettings);
router.patch('/settings/events/:key', validate(eventSettingSchema), controller.updateEventSetting);
router.post('/settings/events/reset', controller.resetEventSettings);
router.get('/settings/channels', controller.listChannels);
router.patch('/settings/channels/:channel', validate(channelSchema), controller.updateChannel);
router.get('/deliveries', validate(deliveriesSchema), controller.listDeliveries);
router.post('/test', validate(testSchema), controller.sendTest);

// ── Web push (this admin's own browsers) ─────────────────────────────────────
router.get('/push/public-key', controller.pushPublicKey);
router.get('/push/devices', controller.pushDevices);
router.post('/push/subscribe', validate(pushSubscribeSchema), controller.pushSubscribe);
router.post('/push/unsubscribe', validate(pushUnsubscribeSchema), controller.pushUnsubscribe);

router.get('/:id', validate(idSchema), controller.detail);

export default router;
