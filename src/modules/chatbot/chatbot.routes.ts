import { Router } from 'express';
import { ChatbotController } from './chatbot.controller';
import { authenticate } from '../../middleware/auth.middleware';

const router = Router();

// Allow authenticated users to chat
router.use(authenticate);

router.post('/chat', ChatbotController.chat);

export default router;
