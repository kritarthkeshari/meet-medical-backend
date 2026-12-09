import OpenAI from 'openai';
import logger from '../../utils/logger';
import config from '../../config';

const openai = config.OPENAI_API_KEY ? new OpenAI({
  apiKey: config.OPENAI_API_KEY,
}) : null;

export class ChatbotService {
  /**
   * Interact with the OpenAI symptom checker and support chatbot.
   */
  static async processMessage(userId: string, message: string, history: {role: string, content: string}[] = []) {
    try {
      if (!openai) {
        logger.warn('OpenAI API key is not configured. Chatbot is disabled.');
        return 'Sorry, the chatbot service is currently unavailable as it is not configured.';
      }

      const messages = [
        { 
          role: 'system', 
          content: 'You are the DOCNITY AI Healthcare Assistant. You help patients analyze symptoms, recommend services (Doctor Visit, Nursing, Physiotherapy, Lab Tests), and answer general platform questions. Do not provide definitive medical diagnoses, always advise consulting a professional. Be empathetic and professional.' 
        },
        ...history,
        { role: 'user', content: message }
      ];

      const completion = await openai.chat.completions.create({
        model: 'gpt-4o',
        messages: messages as any,
        max_tokens: 300,
      });

      return completion.choices[0]?.message?.content || 'Sorry, I am unable to process that right now.';
    } catch (error) {
      logger.error(`OpenAI error: ${(error as Error).message}`);
      throw new Error('Chatbot processing failed');
    }
  }
}
