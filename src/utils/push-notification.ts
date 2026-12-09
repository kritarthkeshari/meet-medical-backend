import { deliverToDevices } from './fcm-delivery';
import logger from './logger';
import { getMessaging } from 'firebase-admin/messaging';
import { isFirebaseConfigured } from './firebase';
import prisma from './prisma';

export class PushNotificationService {
  // Sends a push notification to a specific user or topic
  static async sendNotification(token: string, title: string, body: string, data?: any) {
    logger.info(`Sending push notification to ${token} | Title: ${title} | Body: ${body}`);
    
    if (!isFirebaseConfigured()) {
      logger.error(
        'Firebase is NOT configured — push notification dropped. ' +
          'FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must all be set.'
      );
      return { success: false, skipped: true, error: 'Firebase not configured' };
    }

    try {
      const message = {
        token,
        notification: { title, body },
        data: data || {},
      };
      const response = await getMessaging().send(message);
      return { success: true, messageId: response };
    } catch (error: any) {
      logger.error(`Error sending push notification: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  // Sends a push notification to all active devices of a specific user
  static async sendToUser(userId: string, title: string, body: string, data?: any) {
    // The in-app inbox must receive service updates even without a push token
    // or when Firebase cannot deliver to the device.
    await prisma.notification.create({
      data: { userId, title, body, data: data ? JSON.stringify(data) : null },
    });
    if (!isFirebaseConfigured()) {
      logger.error(
        `Firebase is NOT configured — push notification to user ${userId} dropped. ` +
          'FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must all be set.'
      );
      return { success: false, skipped: true, error: 'Firebase not configured' };
    }


    const tokens = await prisma.deviceToken.findMany({
      where: { userId },
      select: { token: true }
    });

    if (!tokens.length) {
      logger.info(`No active device tokens found for user ${userId}.`);
      return { success: false, error: 'No tokens found' };
    }

    const tokenStrings = tokens.map((t: any) => t.token);

    try {
      const message = {
        tokens: tokenStrings,
        notification: { title, body },
        data: data || {},
      };
      const response = await deliverToDevices(message, userId);
      return { success: response.successCount > 0, response };
    } catch (error: any) {
      logger.error(`Error sending multicast push notification to user ${userId}: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  static async broadcastToTopic(topic: string, title: string, body: string, data?: any) {
    logger.info(`Broadcasting push notification to topic ${topic} | Title: ${title}`);

    if (!isFirebaseConfigured()) {
      logger.warn('Firebase is not configured. Skipping real push notification.');
      return { success: true, messageId: `mock_topic_message_${Date.now()}` };
    }

    try {
      const message = {
        topic,
        notification: { title, body },
        data: data || {},
      };
      const response = await getMessaging().send(message);
      return { success: true, messageId: response };
    } catch (error: any) {
      logger.error(`Error broadcasting push notification: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  // Sends a booking notification in the format requested by the user
  static async sendBookingNotification(token: string, booking: {
    id: string;
    patientName: string;
    patientPhone: string;
    age: number | string;
    gender: string;
    concern: string;
    consultationType: string;
    amount: number | string;
    paymentMode: string;
    staffType?: string;
    address?: string;
    distanceKm?: number | string;
  }) {
    logger.info(`Sending booking push notification to token: ${token} | Booking ID: ${booking.id}`);
    
    if (!isFirebaseConfigured()) {
      logger.warn('Firebase is not configured. Skipping real push notification.');
      return { success: true, messageId: `mock_booking_message_${Date.now()}` };
    }

    try {
      const message = {
        token,
        android: {
          priority: "high" as const,
          ttl: 30000
        },
        apns: {
          headers: { 'apns-push-type': 'alert', 'apns-priority': '10' },
          payload: { aps: { alert: { title: 'New booking request',
            body: 'Open the request to review details and accept or reject.' },
            sound: 'default', category: 'booking_request' } },
        },
        data: {
          type: "NEW_BOOKING",
          staffType: booking.staffType || "DOCTOR",
          bookingId: booking.id,
          patientName: booking.patientName,
          patientPhone: booking.patientPhone,
          age: booking.age.toString(),
          gender: booking.gender,
          concern: booking.concern,
          consultationType: booking.consultationType,
          amount: booking.amount.toString(),
          address: booking.address || "Address not provided",
          distanceKm: booking.distanceKm ? booking.distanceKm.toString() : "0.0",
          paymentMode: booking.paymentMode,
          expiresIn: "30"
        }
      };
      const response = await getMessaging().send(message);
      logger.info(`FCM booking notification sent: ${response}`);
      return { success: true, messageId: response };
    } catch (error: any) {
      logger.error(`Error sending booking push notification: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  // Sends a booking notification to all active devices of a specific user in the requested format
  static async sendBookingToUser(userId: string, booking: {
    id: string;
    patientName: string;
    patientPhone: string;
    age: number | string;
    gender: string;
    concern: string;
    consultationType: string;
    amount: number | string;
    paymentMode: string;
    staffType?: string;
    address?: string;
    distanceKm?: number | string;
  }) {
    if (!isFirebaseConfigured()) {
      logger.error(
        `Firebase is NOT configured — push notification to user ${userId} dropped. ` +
          'FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must all be set.'
      );
      return { success: false, skipped: true, error: 'Firebase not configured' };
    }


    const tokens = await prisma.deviceToken.findMany({
      where: { userId },
      select: { token: true }
    });

    if (!tokens.length) {
      logger.info(`No active device tokens found for user ${userId}.`);
      return { success: false, error: 'No tokens found' };
    }

    const tokenStrings = tokens.map((t: any) => t.token);

    try {
      const responses = await Promise.all(
        tokenStrings.map(async (token: string) => {
          try {
            const message = {
              token,
              android: {
                priority: "high" as const,
                ttl: 30000
              },
              apns: {
                headers: { 'apns-push-type': 'alert', 'apns-priority': '10' },
                payload: { aps: { alert: { title: 'New booking request',
                  body: 'Open the request to review details and accept or reject.' },
                  sound: 'default', category: 'booking_request' } },
              },
              data: {
                type: "NEW_BOOKING",
                staffType: booking.staffType || "DOCTOR",
                bookingId: booking.id,
                patientName: booking.patientName,
                patientPhone: booking.patientPhone,
                age: booking.age.toString(),
                gender: booking.gender,
                concern: booking.concern,
                consultationType: booking.consultationType,
                amount: booking.amount.toString(),
                address: booking.address || "Address not provided",
                distanceKm: booking.distanceKm ? booking.distanceKm.toString() : "0.0",
                paymentMode: booking.paymentMode,
                expiresIn: "30"
              }
            };
            const res = await getMessaging().send(message);
            return { token, success: true, messageId: res };
          } catch (err: any) {
            logger.error(`Failed to send booking notification to token ${token}: ${err.message}`);
            return { token, success: false, error: err.message };
          }
        })
      );
      return { success: true, responses };
    } catch (error: any) {
      logger.error(`Error sending multicast booking push notification to user ${userId}: ${error.message}`);
      return { success: false, error: error.message };
    }
  }
}
