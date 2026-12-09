import { NotificationsService } from '../notifications/notifications.service';
import logger from '../../utils/logger';

/** Run after the approval write succeeds. Push failures must not undo approval. */
export async function notifyProviderApproved(provider: {
  userId: string; profileId: string; role: string;
}, previousStatus: string, nextStatus: string): Promise<void> {
  if (previousStatus === 'APPROVED' || nextStatus !== 'APPROVED') return;
  const roleName = provider.role.toLowerCase().replace(/_/g, ' ');
  try {
    await NotificationsService.sendCustomNotification(provider.userId, {
      type: 'PROVIDER_APPROVED',
      role: provider.role,
      profileId: provider.profileId,
      status: 'APPROVED',
      title: 'Your provider registration is approved',
      body: `Docnity has approved your ${roleName} registration. Open the provider app to check your account and start providing care.`,
    }, 'high', '86400s');
  } catch (error) {
    logger.error(`Provider approval notification failed for ${provider.userId}: ${(error as Error).message}`);
  }
}
