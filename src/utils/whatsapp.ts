import logger from './logger';

export class WhatsAppService {
  /**
   * Send a template message using Meta WhatsApp Cloud API
   */
  static async sendTemplateMessage(to: string, templateName: string, languageCode: string = 'en_US', components: any[] = []) {
    try {
      const token = process.env.WHATSAPP_TOKEN;
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

      if (!token || !phoneNumberId) {
        throw new Error('WhatsApp credentials are not configured.');
      }

      // Meta Graph API Endpoint
      const url = `https://graph.facebook.com/v17.0/${phoneNumberId}/messages`;

      const payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: templateName,
          language: {
            code: languageCode
          },
          components
        }
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
      
      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(`WhatsApp API error: ${JSON.stringify(errorData)}`);
      }
      return await response.json();
    } catch (error) {
      logger.error(`Error sending WhatsApp message: ${(error as Error).message}`);
      throw new Error('Failed to send WhatsApp message');
    }
  }

  /**
   * Send a booking confirmation
   */
  static async sendBookingConfirmation(to: string, patientName: string, serviceName: string, date: string) {
    return this.sendTemplateMessage(to, 'booking_confirmation', 'en', [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: patientName },
          { type: 'text', text: serviceName },
          { type: 'text', text: date }
        ]
      }
    ]);
  }
}
