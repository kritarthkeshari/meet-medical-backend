# Provider contact access

New chat and calls require an accepted, active booking assigned to the current
provider. Pending, expired, cancelled, rejected, completed and unknown bookings
do not enable contact actions. Accepted doctor visits remain resumable after
their scheduled time; only pending doctor requests expire at the slot boundary.

Doctor details, home-visit navigation, nurse and physiotherapy contact controls
use explicit active-state checks. Lab and pharmacy contact controls are hidden
on closed orders. Shared voice-call adapters carry the real booking status
instead of manufacturing an active status. Doctor status refresh updates the
contact controls, and direct closed-booking call routes cannot open media.

Backend doctor call joins verify both assignment and status. Subsequent call
signalling rechecks the live booking, so a stale socket cannot start or
renegotiate a closed booking. Hangup/decline cleanup remains available.
Marking CALL_ONGOING also requires an accepted visit. Booking-specific chat
entry checks the referenced booking's patient, provider and active status;
it cannot borrow permission from another active booking. Inbox threads still
allow saved history to be read, and another active booking for the same pair
can keep the shared conversation usable through the inbox.

Deploy the backend and release the provider app to activate these changes.
No database migration is required.
