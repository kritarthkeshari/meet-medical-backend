# Caretaker notifications and patient contact

Caretaker now has a notification inbox in the home header, backed by the existing
authenticated notifications API. It includes approval, booking and chat notices,
with refresh, retry and mark-all-read. Existing shared approval/chat push delivery
is retained. Main-page startup re-registers the caretaker device token.

Booking notifications use home-care actions in the background. Caretaker accept
actions use the caretaker route. New-booking and schedule-change taps resolve the
saved role, including cold start without staffType, queue the caretaker booking
screen and refresh the caretaker list and open details. Incoming caretaker calls
load caretaker booking details and use voice-only calling instead of the doctor
loader. Call decline, hangup and disconnect resolve both service-booking and
nursing-request participants.

Contact controls and phone/emergency numbers are hidden until a fresh booking
fetch confirms acceptance. Pending, requested, unknown, cancelled and completed
bookings do not enable calls. Nursing-request NURSE_ASSIGNED is the successful
claim state, and is displayed as ACCEPTED in the caretaker model. Failed refreshes
do not keep stale acceptance enabled. Actions recheck the server before opening.

The backend independently requires accepted active care and the assigned provider
or patient for call signalling. Booking-based chat requires acceptance; opening
an old room by id, sending via HTTP, and joining/sending via the chat socket share
an accepted-relationship check for caretaker/nurse/physio. Completed care retains
existing chat history/relationships; calls remain restricted to active care.

Verification on 2026-10-26:
- 30 focused Flutter tests pass, including caretaker contact UI, inbox retries,
  cold-start booking notification routing and shared approval/chat/nurse regressions.
- 46 backend tests pass, including HTTP, shared socket-membership authorization,
  service/nursing call participants, outsiders, pending and cancelled access.
- Backend TypeScript compilation passes. Focused Flutter/Dart analysis has no errors;
  the existing experimental navigation API warning and style notices remain.
- Real PostgreSQL cases covering actual caretaker acceptance then cancellation
  for both booking tables were added to the isolated integration suite. Docker
  Desktop could not start on this machine, so those new cases are not verified.
- Physical-device FCM/background CallKit and voice media still need device testing.

Deploy updated backend and provider app together. No schema migration is needed
for this change. No live account, booking or database data was modified.
