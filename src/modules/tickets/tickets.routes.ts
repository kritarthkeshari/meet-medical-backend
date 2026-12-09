import { Router } from 'express';
import { TicketsController } from './tickets.controller';
import { authenticate } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import {
  createTicketSchema,
  listMyTicketsSchema,
  ticketIdParamSchema,
  postMessageSchema,
  reopenTicketSchema,
  rateTicketSchema,
  addAttachmentSchema,
} from './tickets.schema';

const router = Router();

/**
 * The customer's own support surface. Every handler here is scoped to
 * `req.user.id` inside the service — there is no ticket id on this router that
 * can reach someone else's ticket.
 */

// The category tree the "raise a ticket" form is built from. Authenticated
// like everything else here, but it holds nothing user-specific.
router.get('/config', authenticate, TicketsController.getPublicConfig);

router.use(authenticate);

router.post('/', validate(createTicketSchema), TicketsController.create);
router.get('/', validate(listMyTicketsSchema), TicketsController.listMine);
router.get('/:id', validate(ticketIdParamSchema), TicketsController.getMine);

// Conversation
router.post('/:id/messages', validate(postMessageSchema), TicketsController.postMessage);
router.post('/:id/read', validate(ticketIdParamSchema), TicketsController.markRead);
router.post('/:id/attachments', validate(addAttachmentSchema), TicketsController.addAttachment);

// Lifecycle the customer controls
router.post('/:id/reopen', validate(reopenTicketSchema), TicketsController.reopen);
router.post('/:id/rate', validate(rateTicketSchema), TicketsController.rate);
router.post('/:id/close', validate(ticketIdParamSchema), TicketsController.closeMine);

export default router;
