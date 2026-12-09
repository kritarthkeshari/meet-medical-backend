import { Router } from 'express';
import { NotificationsController } from './notifications.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware'; // Assuming an auth middleware exists
import { Role } from '@prisma/client';

const router = Router();

// All notification routes require authentication
router.use(authenticate);

// Register a new FCM device token
router.post('/token', NotificationsController.registerToken);

// Remove an FCM device token (logout)
router.delete('/token', NotificationsController.removeToken);

// Get user notifications
router.get('/', NotificationsController.getUserNotifications);

// Mark all notifications as read
router.patch('/read-all', NotificationsController.markAllAsRead);

// Mark a notification as read
router.patch('/:notificationId/read', NotificationsController.markAsRead);

// Delete a notification
router.delete('/bulk', NotificationsController.deleteSelected);
router.delete('/', NotificationsController.clearAll);
router.delete('/:notificationId', NotificationsController.deleteNotification);

// Send custom notification (Admin only)
router.post('/custom', restrictTo(Role.ADMIN), NotificationsController.sendCustom);

export default router;
