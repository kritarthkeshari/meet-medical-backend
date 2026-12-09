import { Router } from 'express';
import { ChatController } from './chat.controller';
import { authenticate } from '../../middleware/auth.middleware';

const router = Router();

router.use(authenticate);

// Fetch message history for a specific booking
router.get('/messages', ChatController.getMessagesByBooking);

// History by room — what a chat notification can open directly.
router.get('/:roomId/messages', ChatController.getMessagesByRoom);

// HTTP send / read, so chat still works when the socket cannot connect.
router.post('/:roomId/messages', ChatController.sendMessage);
router.patch('/:roomId/read', ChatController.markRead);

export default router;
