import { Request, Response } from 'express';
import { ChatbotService } from './chatbot.service';
import logger from '../../utils/logger';

export class ChatbotController {
  static async chat(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.id || 'anonymous';
      const { message, history } = req.body;

      if (!message) {
        return res.status(400).json({ success: false, message: 'Message is required' });
      }

      const reply = await ChatbotService.processMessage(userId, message, history);
      return res.status(200).json({ success: true, data: { reply } });
    } catch (error) {
      logger.error(`Error in Chatbot controller: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }
}
