# DOCNITY API Reference

Auto-generated reference of all API endpoints.

## Admin

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/admin/bookings` | |
| `GET` | `/api/v1/admin/users` | |
| `POST` | `/api/v1/admin/users/:id/verify` | |

## Ambulance

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/ambulance` | |
| `GET` | `/api/v1/ambulance/:id` | |

## Analytics

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/analytics/dashboard` | |
| `GET` | `/api/v1/analytics/revenue` | |
| `GET` | `/api/v1/analytics/services` | |
| `GET` | `/api/v1/analytics/staff-performance` | |
| `GET` | `/api/v1/analytics/user-growth` | |

## Auth

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/auth/register` | |
| `POST` | `/api/v1/auth/login` | |
| `POST` | `/api/v1/auth/otp/request` | |
| `POST` | `/api/v1/auth/otp/verify` | |
| `POST` | `/api/v1/auth/reset-password` | |
| `POST` | `/api/v1/auth/temp-toggle-status` | |

## Bookings

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/bookings` | |

## Chat

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/chat/messages` | |
| `POST` | `/api/v1/chatbot/chat` | |

## Crm

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/crm/stats` | |
| `GET` | `/api/v1/crm/:id` | |
| `DELETE` | `/api/v1/crm/:id` | |

## Doctor

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/doctor/specialities` | |
| `GET` | `/api/v1/doctor/symptoms` | |
| `GET` | `/api/v1/doctor` | |
| `GET` | `/api/v1/doctor/:doctorId` | |
| `GET` | `/api/v1/doctor/:doctorId/slots` | |

## Equipment

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/equipment` | |
| `GET` | `/api/v1/equipment/:id` | |

## Family

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/family/members` | |

## Labs

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/labs` | |
| `GET` | `/api/v1/labs/:id` | |

## Notifications

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/notifications/token` | |
| `DELETE` | `/api/v1/notifications/token` | |
| `GET` | `/api/v1/notifications` | |
| `PATCH` | `/api/v1/notifications/:notificationId/read` | |

## Nursing

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/nursing/services` | |
| `GET` | `/api/v1/nursing/services/:serviceId` | |
| `GET` | `/api/v1/nursing/care-plans` | |
| `GET` | `/api/v1/nursing/care-plans/:planId` | |

## Partner Doctor

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/partner/doctor/auth/register` | |
| `POST` | `/api/v1/partner/doctor/auth/login` | |
| `POST` | `/api/v1/partner/doctor/auth/firebase-login` | |
| `POST` | `/api/v1/partner/doctor/auth/reset-password-firebase` | |
| `POST` | `/api/v1/partner/doctor/upload` | |
| `POST` | `/api/v1/partner/doctor/device-token` | |
| `PUT` | `/api/v1/partner/doctor/register` | |
| `GET` | `/api/v1/partner/doctor/register` | |
| `GET` | `/api/v1/partner/doctor/access` | |
| `GET` | `/api/v1/partner/doctor/bookings/current` | |
| `GET` | `/api/v1/partner/doctor/bookings/history` | |
| `GET` | `/api/v1/partner/doctor/bookings/ongoing` | |
| `GET` | `/api/v1/partner/doctor/bookings/user/:userId` | |
| `GET` | `/api/v1/partner/doctor/bookings/:bookingId` | |
| `GET` | `/api/v1/partner/doctor/bookings/:bookingId/status` | |
| `GET` | `/api/v1/partner/doctor/bookings/:bookingId/summary` | |
| `PATCH` | `/api/v1/partner/doctor/bookings/:bookingId/approve` | |
| `PATCH` | `/api/v1/partner/doctor/bookings/:bookingId/reject` | |
| `POST` | `/api/v1/partner/doctor/bookings/:bookingId/start` | |
| `POST` | `/api/v1/partner/doctor/bookings/:bookingId/reached` | |
| `POST` | `/api/v1/partner/doctor/bookings/:bookingId/acceptedCall` | |
| `POST` | `/api/v1/partner/doctor/bookings/:bookingId/checkup-complete` | |
| `POST` | `/api/v1/partner/doctor/bookings/:bookingId/close/request-otp` | |
| `POST` | `/api/v1/partner/doctor/bookings/:bookingId/close` | |
| `GET` | `/api/v1/partner/doctor/bookings/:bookingId/consultation` | |
| `POST` | `/api/v1/partner/doctor/bookings/:bookingId/consultation` | |
| `GET` | `/api/v1/partner/doctor/wallet` | |
| `GET` | `/api/v1/partner/doctor/wallet/transactions` | |
| `POST` | `/api/v1/partner/doctor/wallet/withdraw` | |
| `GET` | `/api/v1/partner/doctor/availability` | |
| `POST` | `/api/v1/partner/doctor/availability` | |
| `DELETE` | `/api/v1/partner/doctor/availability/:id` | |
| `GET` | `/api/v1/partner/doctor/profile` | |
| `PATCH` | `/api/v1/partner/doctor/profile/public` | |
| `PATCH` | `/api/v1/partner/doctor/profile/private` | |
| `PATCH` | `/api/v1/partner/doctor/profile/settings` | |
| `GET` | `/api/v1/partner/doctor/profile/toggle-status` | |
| `PATCH` | `/api/v1/partner/doctor/profile/toggle-status` | |
| `GET` | `/api/v1/partner/doctor/reviews` | |
| `POST` | `/api/v1/partner/doctor/chat/initiate` | |
| `GET` | `/api/v1/partner/doctor/chat/inbox` | |
| `GET` | `/api/v1/partner/doctor/chat/user/:patientId` | |
| `GET` | `/api/v1/partner/doctor/chat/:roomId/messages` | |
| `POST` | `/api/v1/partner/doctor/chat/:roomId/messages` | |
| `PATCH` | `/api/v1/partner/doctor/chat/:roomId/messages/:messageId/seen` | |
| `DELETE` | `/api/v1/partner/doctor/chat/messages/:messageId` | |

## Payments

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/payments/webhook` | |
| `POST` | `/api/v1/payments/create-order` | |
| `POST` | `/api/v1/payments/verify` | |

## Pharmacy

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/pharmacy` | |
| `GET` | `/api/v1/pharmacy/:id` | |

## Referrals

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/referrals/my-code` | |
| `GET` | `/api/v1/referrals/my-rewards` | |
| `GET` | `/api/v1/referrals/leaderboard` | |

## Reviews

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/reviews/staff/:staffId` | |

## Subscriptions

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/subscriptions/plans` | |

## Teleconsult

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/teleconsult/turn-credentials` | |

## Users

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/users/me` | |
| `PUT` | `/api/v1/users/me` | |

## Vendors

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/vendors` | |
| `GET` | `/api/v1/vendors/profile` | |
| `PATCH` | `/api/v1/vendors/profile` | |
| `GET` | `/api/v1/vendors` | |

## Whatsapp

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/whatsapp/webhook` | |
| `POST` | `/api/v1/whatsapp/webhook` | |

