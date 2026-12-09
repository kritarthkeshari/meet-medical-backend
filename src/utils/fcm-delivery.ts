import { BatchResponse, getMessaging, MulticastMessage } from 'firebase-admin/messaging';
import prisma from './prisma';
import logger from './logger';

// Invalid arguments can describe the payload, so they must not delete devices.
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

/** Fan out to every registered device, respecting FCM's 500-token batch size. */
export async function deliverToDevices(message: MulticastMessage, userId: string): Promise<BatchResponse> {
  const tokens = [...new Set(message.tokens)].filter(Boolean);
  const responses: BatchResponse['responses'] = [];
  for (let offset = 0; offset < tokens.length; offset += 500) {
    const batch = tokens.slice(offset, offset + 500);
    try {
      const result = await getMessaging().sendEachForMulticast({
        ...message,
        tokens: batch,
        data: Object.fromEntries(Object.entries(message.data || {}).filter(([, value]) => value != null).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])),
        android: {
          priority: 'high', ttl: 24 * 60 * 60 * 1000, ...message.android,
          ...(message.notification ? { notification: { channelId: 'high_importance_channel', sound: 'default', ...message.android?.notification } } : {}),
        },
        ...(message.notification ? { apns: {
          ...message.apns,
          headers: { 'apns-push-type': 'alert', 'apns-priority': '10', ...message.apns?.headers },
          payload: { ...message.apns?.payload, aps: { sound: 'default', ...message.apns?.payload?.aps } },
        } } : {}),
      });
      responses.push(...result.responses);
    } catch (error) {
      // Keep devices registered on outages, configuration or malformed payloads.
      logger.error(`FCM batch delivery failed for ${userId}: ${(error as Error).message}`);
      responses.push(...batch.map(() => ({ success: false, error: error as any })));
    }
  }
  const deadTokens = tokens.filter((_, index) => DEAD_TOKEN_CODES.has(responses[index]?.error?.code ?? ''));
  if (deadTokens.length) {
    await prisma.deviceToken.deleteMany({ where: { userId, token: { in: deadTokens } } });
  }
  const successCount = responses.filter(response => response.success).length;
  return { responses, successCount, failureCount: responses.length - successCount };
}
