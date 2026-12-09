import { startBookingReminders, stopBookingReminders } from './modules/notifications/booking-reminders.worker';
import { resolveHomeCareCall, homeCareCallParties } from './utils/home-care-contact-policy';
import { flushBookingRefunds } from './modules/payments/booking-refund.service';
import { flushRazorpayRefunds } from './modules/payments/razorpay-refund.service';
import { flushRazorpayLedger } from './modules/payments/razorpay-automation.service';
import { flushDeletionAlerts } from './modules/account-deletion/account-deletion.service';
import { flushProviderRequestAlerts } from './modules/providers/provider-requests.service';
import { doctorCallIsVoiceOnly, doctorCallAllowed } from './utils/doctor-call-policy';
import { canAccessActiveCall } from './utils/active-call-access';
import { joinVideoSignalingRoom } from './utils/video-session-join';
import { signalVideoHangup } from './utils/video-session-hangup';
import http from 'http';
import { CallReconnectGrace } from './utils/call-reconnect-grace';
import app from './app';
import config from './config';
import prisma from './utils/prisma';
import logger from './utils/logger';
import { initializeSocket } from './config/socket';
import { socketAuthMiddleware } from './middleware/socket.middleware';
import { initializeTrackingGateway, shutdownTrackingGateway } from './modules/tracking/tracking.gateway';
import { startScheduler as startWebsiteScheduler, stopScheduler as stopWebsiteScheduler } from './modules/website/website.service';
import { publishDuePosts } from './modules/blog/blog.service';
import { initializeChatGateway } from './modules/partner/doctor/partner-doctor.gateway';
import { initializeTicketGateway } from './modules/tickets/tickets.gateway';
import { initializeAdminNotificationGateway } from './modules/admin-notifications/admin-notifications.gateway';
import { initializeAvailabilityNamespace } from './modules/scheduling/availability-events';
import { registerAdminNotificationListeners } from './modules/admin-notifications/admin-notifications.listeners';
import { initializeProviderMapHub, shutdownProviderMapHub } from './modules/provider-map/provider-map.hub';
import { TicketSlaService } from './modules/tickets/ticket-sla.service';
import { startLeadWorker } from './modules/crm/lead-capture.service';
import { ensureSystemRolesInBackground } from './modules/access-control/access.service';
import { startCounterWorker, stopCounterWorker } from './utils/counter.worker';
import { startNotificationRetention, stopNotificationRetention } from './modules/notifications/notification-retention';
import redis from './utils/redis';
import { runSubscriptionJobs } from './modules/subscriptions/subscriptions.jobs';
import { startAiAssistant } from './modules/ai-assistant/ai.startup';

// Create HTTP server
const server = http.createServer(app);

// Track rooms that had both participants join to prevent "missed call" on normal hangup
const connectedVideoRooms = new Set<string>();
const callReconnectGrace = new CallReconnectGrace();

// Initialize Socket.io with the singleton factory
const io = initializeSocket(server);

// Apply JWT authentication middleware to all socket connections
io.use(socketAuthMiddleware);

// Initialize the real-time tracking & dispatch gateway
initializeTrackingGateway(io);
initializeChatGateway(io);
initializeTicketGateway(io);
// Admin notifications: the live room, and the event-bus listeners that raise them.
initializeAdminNotificationGateway(io);
// Public, read-only: booking screens hear "availability changed" instantly.
initializeAvailabilityNamespace(io);
registerAdminNotificationListeners();
// "Where is Provider": live provider positions for admins who have the map open.
initializeProviderMapHub(io);

// Start background workers
startCounterWorker();
// Watches SLA deadlines, fires escalation rules and auto-closes settled tickets.
TicketSlaService.startWorker(5);
// Turns abandoned app checkouts, refused bookings and never-booked signups into leads.
startLeadWorker(2);

io.on('connection', (socket) => {
  // Join user room for dispatch/updates targeting specific users
  socket.on('join_room', (roomName: string) => {
    // Rooms that carry admin data or another user's data are joined only by the
    // server after checking who is asking. Before this, any signed-in client
    // could name one here and receive admin notifications or provider positions.
    if (typeof roomName !== 'string' || /^(admin|provider-map|staff_room_|patient_room_|booking:)/.test(roomName)) {
      return;
    }
    socket.join(roomName);
    logger.debug(`Socket ${socket.id} joined room: ${roomName}`);
  });

  // Receive GPS updates from staff application
  socket.on('update_location', async (data: { userId: string; lat: number; lng: number }) => {
    const { userId, lat, lng } = data;
    // A position may only be reported by that provider themself. Before this,
    // any client could move any provider, on the map and in dispatch.
    const sender = (socket.data as { user?: { id: string; role: string } }).user;
    if (!sender || sender.id !== userId || sender.role !== 'STAFF') return;
    logger.debug(`GPS update from staff ${userId}: [${lat}, ${lng}]`);

    // Broadcast location to listening patient/family monitoring dashboards
    io.to(`booking_tracking_${userId}`).emit('location_update', { lat, lng });

    // Side-effect: update db coordinates
    try {
      await prisma.staffProfile.update({
        where: { userId },
        data: { latitude: lat, longitude: lng },
      });
    } catch (err) {
      logger.error(`Failed to persist live socket location for ${userId}: ${(err as Error).message}`);
    }
  });

  // Only registered call rooms participate here. Chat, GPS and personal
  // notification rooms must never be interpreted as abandoned calls.
  socket.on('disconnecting', () => {
    const userId = socket.data?.user?.id;
    const rooms: Set<string> = socket.data.videoSessionRooms ?? new Set();
    if (!userId) return;
    for (const room of rooms) {
      if (!socket.rooms.has(room)) continue;
      io.to(room).emit('video_peer_reconnecting', { socketId: socket.id });
      callReconnectGrace.defer(room, userId, async () => {
        const peers = await io.in(room).fetchSockets();
        if (peers.some(peer => peer.data?.user?.id === userId)) return;
        const callStatus = connectedVideoRooms.has(room) ? 'completed' : 'missed';
        callReconnectGrace.end(room);
        // Remove call membership before clients disconnect in response to end.
        // Otherwise those disconnects would schedule another CALL_ENDED push.
        for (const peer of peers) peer.data.videoSessionRooms?.delete(room);
        io.to(room).emit('user_left_video', { socketId: socket.id, reason: 'connection_timeout' });
        for (const peer of peers) await peer.leave(room);
        connectedVideoRooms.delete(room);
        try {
          let patientUserId = '';
          let staffUserId = '';

          const docBooking = await prisma.doctorBooking.findUnique({
            where: { id: room },
            include: {
              patient: { include: { user: true } },
              doctor: { include: { staffProfile: { include: { user: true } } } },
            }
          });

          if (docBooking) {
            patientUserId = docBooking.patient.user.id;
            if (docBooking.doctor?.staffProfile?.user) {
              staffUserId = docBooking.doctor.staffProfile.user.id;
            }
          } else {
            ({patientUserId,staffUserId}=await homeCareCallParties(room));
          }

          const disconnectedUserId = socket.data?.user?.id;

          const { NotificationsService } = require('./modules/notifications/notifications.service');
          if (patientUserId && patientUserId !== disconnectedUserId) {
            await NotificationsService.sendCustomNotification(patientUserId, { type: 'CALL_ENDED', bookingId: room, status: callStatus }, 'high');
          }
          if (staffUserId && staffUserId !== disconnectedUserId) {
            await NotificationsService.sendCustomNotification(staffUserId, { type: 'CALL_ENDED', bookingId: room, status: callStatus }, 'high');
            io.to(`staff_room_${staffUserId}`).emit('call_ended', { bookingId: room, status: callStatus });
          }
        } catch(err) {
          logger.error('Error on disconnect CALL_ENDED emit: ' + err);
        }

        if (!io.sockets.adapter.rooms.get(room)?.size) connectedVideoRooms.delete(room);
      });
    }
  });

  socket.on('disconnect', () => {
    logger.debug(`Client disconnected: ${socket.id}`);
  });

  // --- WebRTC Video Session Signaling ---
  
  socket.on('join_video_session', async (payload: any, ack?: (data: any) => void) => {
    let roomId = '';
    let isVoiceOnly = false;
    if (typeof payload === 'string') {
      roomId = payload;
    } else if (payload && typeof payload === 'object') {
      roomId = payload.roomId;
      isVoiceOnly = payload.isVoiceOnly === true;
    }
    
    if (!roomId) { ack?.({ ok: false, message: 'Call booking is missing.' }); return; }

    // Resolve the booked service before signalling either side. Legacy callers
    // may omit the audio flag; a home visit still must never open a camera.
    let docBooking;
    try {
      docBooking = await prisma.doctorBooking.findUnique({
        where: { id: roomId },
        include: {
          patient: { include: { user: true } },
          doctor: { include: { staffProfile: { include: { user: true } } } },
        }
      });
      isVoiceOnly = doctorCallIsVoiceOnly(docBooking?.consultationType, isVoiceOnly);
    } catch (error: any) {
      logger.error('Could not resolve call booking: ' + error.message);
      ack?.({ ok: false, message: 'Unable to load this call. Please retry.' });
      return;
    }

    // Enforce that the authenticated user is a participant before joining.
    const callUserId = socket.data?.user?.id;
    if (docBooking && !doctorCallAllowed(docBooking.status, docBooking.doctor?.staffProfile?.user?.id)) {
      ack?.({ ok: false, message: 'Calls are available only for accepted, active bookings.' });
      return;
    }
    let participantIds = docBooking
      ? [docBooking.patient.user.id, docBooking.doctor?.staffProfile?.user?.id]
      : [];
    let homeCareCall: Awaited<ReturnType<typeof resolveHomeCareCall>> | null = null;
    if (!docBooking) {
      try {
        homeCareCall = await resolveHomeCareCall(roomId, callUserId);
        participantIds = [homeCareCall.patientUserId, homeCareCall.staffUserId];
        isVoiceOnly = true;
      } catch (error: any) {
        logger.error('Could not resolve service call booking: ' + error.message);
        ack?.({ ok: false, message: 'Patient contact is available only after accepting an active booking.' });
        return;
      }
    }
    if (!callUserId || !participantIds.includes(callUserId)) {
      ack?.({ ok: false, message: 'This call is not available to your account.' });
      return;
    }
    const resumed = callReconnectGrace.resume(roomId, callUserId);
    const { alreadyJoined, peerCount } = await joinVideoSignalingRoom(io, socket, roomId, isVoiceOnly, resumed, ack);
    if (alreadyJoined) return;
    logger.info(`Socket ${socket.id} joined video session room: ${roomId} (VoiceOnly: ${isVoiceOnly})`);
    
    // Mark room as connected if both parties are in
    const roomSize = peerCount + 1;
    if (roomSize >= 2) {
      connectedVideoRooms.add(roomId);
    }

    // Notify others in the room. The medium rides along: when the callee is
    // already sitting in the room there is no push notification to carry it, so
    // without this the answering side always fell back to video.

    // Handle Push Notification Logic
    try {
      const user = socket.data?.user as any;
      if (!user) return;

      let targetUserId = null;
      let callerName = '';
      let bookingId = '';
      let patientUserId = '';
      let patientName = '';
      let staffUserId = '';
      let staffName = '';
      let scheduledAt = '';

      if (docBooking) {
        bookingId = docBooking.id;
        patientUserId = docBooking.patient.user.id;
        patientName = docBooking.patient.user.name;
        if (docBooking.doctor?.staffProfile?.user) {
          staffUserId = docBooking.doctor.staffProfile.user.id;
          staffName = docBooking.doctor.staffProfile.user.name;
        }
        scheduledAt = docBooking.scheduledAt.toISOString();
      } else if (homeCareCall) {
        ({bookingId, patientUserId, patientName, staffUserId, staffName, scheduledAt} = homeCareCall);
      }

      if (bookingId && patientUserId && roomSize === 1 && payload?.isIncoming !== true && !resumed && !connectedVideoRooms.has(roomId)) {
        if (user.role === 'PATIENT' || user.id === patientUserId) {
          // Patient joined, notify Doctor/Staff (if assigned)
          if (staffUserId) {
            targetUserId = staffUserId;
            callerName = patientName;
          }
        } else {
          // Doctor/Staff joined, notify Patient unconditionally
          targetUserId = patientUserId;
          callerName = user.name || staffName || 'Doctor';
        }

        if (targetUserId) {
          const { NotificationsService } = require('./modules/notifications/notifications.service');
          await NotificationsService.sendCustomNotification(
            targetUserId,
            {
              type: 'INCOMING_CALL',
              bookingId: bookingId,
              patientName: patientName,
              doctorName: callerName,
              callerName: callerName,
              scheduledAt: scheduledAt,
              consultationType: docBooking?.consultationType || '',
              isVoiceOnly: isVoiceOnly ? 'true' : 'false',
              callKind: (homeCareCall as { kind?: string } | null)?.kind ?? '',
            },
            'high',
            '30s'
          );
          
          // Ring both room shapes. Patients join `patient_room_<id>` and staff
          // join `staff_room_<id>` (see tracking.gateway.ts), so emitting only
          // to the staff room meant a provider-initiated call never reached a
          // connected patient in-app — it relied entirely on the push.
          const incomingCallPayload = {
            bookingId: bookingId,
            patientName: patientName,
            callerName: callerName,
            scheduledAt: scheduledAt,
            consultationType: docBooking?.consultationType || '',
            isVoiceOnly: isVoiceOnly,
            callKind: (homeCareCall as { kind?: string } | null)?.kind ?? '',
          };
          io.to(`staff_room_${targetUserId}`).emit('incoming_call', incomingCallPayload);
          io.to(`patient_room_${targetUserId}`).emit('incoming_call', incomingCallPayload);
        }
      }
    } catch(err: any) {
      logger.error('Error sending push notification for video join: ' + err.message);
    }
  });

  socket.on('video_offer', async (data: { offer: any; roomId: string }) => {
    if (!socket.data.videoSessionRooms?.has(data?.roomId) || !socket.rooms.has(data.roomId)) return;
    if (!await canAccessActiveCall(data.roomId, socket.data.user?.id)) return;
    // Send the offer to the specific room (or user)
    socket.to(data.roomId).emit('video_offer', { offer: data.offer, senderId: socket.id });
  });

  socket.on('video_restart_request', async (data: { roomId: string }) => {
    if (!socket.data.videoSessionRooms?.has(data?.roomId) || !socket.rooms.has(data.roomId)) return;
    if (!await canAccessActiveCall(data.roomId, socket.data.user?.id)) return;
    socket.to(data.roomId).emit('video_restart_request');
  });

  socket.on('video_answer', async (data: { answer: any; roomId: string }) => {
    if (!socket.data.videoSessionRooms?.has(data?.roomId) || !socket.rooms.has(data.roomId)) return;
    if (!await canAccessActiveCall(data.roomId, socket.data.user?.id)) return;
    socket.to(data.roomId).emit('video_answer', { answer: data.answer, senderId: socket.id });
  });

  socket.on('new_ice_candidate', async (data: { candidate: any; roomId: string }) => {
    if (!socket.data.videoSessionRooms?.has(data?.roomId) || !socket.rooms.has(data.roomId)) return;
    if (!await canAccessActiveCall(data.roomId, socket.data.user?.id)) return;
    socket.to(data.roomId).emit('new_ice_candidate', { candidate: data.candidate, senderId: socket.id });
  });

  socket.on('decline_video_session', async (data: { roomId: string }, ack?: (data: any) => void) => {
    const roomId = data?.roomId;
    const userId = socket.data?.user?.id;
    if (!roomId || !userId) { ack?.({ ok: false }); return; }
    try {
      const booking = await prisma.doctorBooking.findUnique({
        where: { id: roomId }, include: { patient: true, doctor: { include: { staffProfile: true } } },
      });
      const homeCare = booking ? null : await homeCareCallParties(roomId);
      const patientId = booking?.patient.userId ?? homeCare?.patientUserId;
      const staffId = booking?.doctor?.staffProfile.userId ?? homeCare?.staffUserId;
      if (userId !== patientId && userId !== staffId) { ack?.({ ok: false }); return; }
      // Foreground and background CallKit events may report the same decline.
      if (!io.sockets.adapter.rooms.has(roomId) && !callReconnectGrace.hasRoom(roomId)) {
        ack?.({ ok: true });
        return;
      }
      callReconnectGrace.end(roomId);
      io.to(roomId).emit('user_left_video', { reason: 'declined' });
      const peers = await io.in(roomId).fetchSockets();
      for (const peer of peers) {
        peer.data.videoSessionRooms?.delete(roomId);
        await peer.leave(roomId);
      }
      connectedVideoRooms.delete(roomId);
      const targetId = userId === patientId ? staffId : patientId;
      if (targetId) {
        const { NotificationsService } = require('./modules/notifications/notifications.service');
        await NotificationsService.sendCustomNotification(targetId,
          { type: 'CALL_ENDED', bookingId: roomId, status: 'declined' }, 'high');
      }
      ack?.({ ok: true });
    } catch (error) { logger.error('Could not decline call: ' + error); ack?.({ ok: false }); }
  });

  socket.on('leave_video_session', async (roomId: string, ack?: (data: any) => void) => {
    const callStatus = connectedVideoRooms.has(roomId) ? 'completed' : 'missed';

    if (!signalVideoHangup(io, socket, roomId, callReconnectGrace, ack)) return;
    await socket.leave(roomId);
    const remainingPeers = await io.in(roomId).fetchSockets();
    for (const peer of remainingPeers) peer.data.videoSessionRooms?.delete(roomId);
    for (const peer of remainingPeers) await peer.leave(roomId);
    connectedVideoRooms.delete(roomId);
    logger.info(`Socket ${socket.id} left video session room: ${roomId}, status: ${callStatus}`);

    const roomSize = io.sockets.adapter.rooms.get(roomId)?.size || 0;
    if (roomSize === 0) {
      connectedVideoRooms.delete(roomId);
    }

    try {
      let patientUserId = '';
      let staffUserId = '';

      const docBooking = await prisma.doctorBooking.findUnique({
        where: { id: roomId },
        include: {
          patient: { include: { user: true } },
          doctor: { include: { staffProfile: { include: { user: true } } } },
        }
      });

      if (docBooking) {
        patientUserId = docBooking.patient.user.id;
        if (docBooking.doctor?.staffProfile?.user) {
          staffUserId = docBooking.doctor.staffProfile.user.id;
        }
      } else {
        ({patientUserId,staffUserId}=await homeCareCallParties(roomId));
      }

      const leavingUserId = socket.data?.user?.id;

      const { NotificationsService } = require('./modules/notifications/notifications.service');
      // Send CALL_ENDED to the OTHER party so any ringing devices stop ringing
      if (patientUserId && patientUserId !== leavingUserId) {
        await NotificationsService.sendCustomNotification(patientUserId, { type: 'CALL_ENDED', bookingId: roomId, status: callStatus }, 'high');
      }
      if (staffUserId && staffUserId !== leavingUserId) {
        await NotificationsService.sendCustomNotification(staffUserId, { type: 'CALL_ENDED', bookingId: roomId, status: callStatus }, 'high');
        io.to(`staff_room_${staffUserId}`).emit('call_ended', { bookingId: roomId, status: callStatus });
      }
    } catch(err: any) {
      logger.error('Error sending CALL_ENDED notification: ' + err.message);
    }
  });
});

// Start listening
const PORT = config.PORT;
server.listen(PORT, () => {
  logger.info(`DOCNITY Service Management API server running on port ${PORT} in ${config.NODE_ENV} mode.`);
  logger.info(`Real-time tracking & dispatch gateway active.`);
  // Flips scheduled website pages live once their publish time passes.
  startWebsiteScheduler();
  ensureSystemRolesInBackground();
  startNotificationRetention();
  startBookingReminders();
  startAiAssistant();

  // The blog has its own scheduled posts. Checked on the same cadence but on a
  // separate timer, so a failure in one does not stop the other.
  blogScheduler = setInterval(() => {
    void publishDuePosts().catch((error) =>
      logger.error(`[blog] Scheduler run failed: ${(error as Error).message}`),
    );
  }, 60_000);
  blogScheduler.unref?.();
});

let blogScheduler: NodeJS.Timeout | null = null;
const bookingRefundWorker = setInterval(() => { void flushBookingRefunds(); }, 15_000);
bookingRefundWorker.unref();
void flushBookingRefunds();
const razorpayRefundWorker = setInterval(() => { void flushRazorpayRefunds(); }, 30_000);
razorpayRefundWorker.unref();
const razorpayLedgerWorker = setInterval(() => { void flushRazorpayLedger(); }, 5 * 60_000);
razorpayLedgerWorker.unref();
void flushRazorpayLedger();
const providerRequestAlerts = setInterval(() => { void flushProviderRequestAlerts(); void flushDeletionAlerts(); }, 60_000);
providerRequestAlerts.unref();
void flushProviderRequestAlerts();
void flushDeletionAlerts();
// Care subscriptions: expiry, abandoned checkouts, missed visits, renewal reminders.
const subscriptionJobs = setInterval(() => { void runSubscriptionJobs(); }, 5 * 60_000);
subscriptionJobs.unref();

// Graceful Shutdown Handler
const gracefulShutdown = async (signal: string) => {
  logger.warn(`Received ${signal}. Starting graceful shutdown...`);

  stopWebsiteScheduler();
  await stopNotificationRetention();
  await stopBookingReminders();
  if (blogScheduler) clearInterval(blogScheduler);
  clearInterval(providerRequestAlerts);
  clearInterval(bookingRefundWorker);

  // 1. Stop accepting new socket connections and flush tracking data
  try {
    await shutdownTrackingGateway();
    await shutdownProviderMapHub();
    logger.info('Tracking gateway shut down.');
  } catch (err) {
    logger.error(`Tracking shutdown error: ${(err as Error).message}`);
  }

  // 2. Close Socket.io
  io.close(() => {
    logger.info('Socket.io server closed.');
  });

  // 3. Close HTTP server
  server.close(async () => {
    logger.info('HTTP server closed.');

    try {
      await prisma.$disconnect();
      logger.info('Prisma database connections disconnected.');
      
      stopCounterWorker();
      await redis.quit();
      logger.info('Redis connection closed.');
      
      process.exit(0);
    } catch (err) {
      logger.error(`Error during DB disconnect: ${(err as Error).message}`);
      process.exit(1);
    }
  });

  // Force shutdown after 10s if graceful close hangs
  setTimeout(() => {
    logger.error('Forceful shutdown triggered after timeout.');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (reason: any) => {
  logger.error(`Unhandled Rejection: ${reason?.message || reason}`);
  gracefulShutdown('unhandledRejection');
});

process.on('uncaughtException', (err: Error) => {
  logger.error(`Uncaught Exception: ${err.message}`);
  if (err.stack) logger.error(err.stack);
  gracefulShutdown('uncaughtException');
});

