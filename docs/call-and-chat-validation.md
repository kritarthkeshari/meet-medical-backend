# Incoming calls and active-booking chat

Both Android apps use the native full-screen incoming-call activity in foreground and background. The notification remains as the system fallback when Android blocks a background activity or full-screen access is disabled. App initialization checks full-screen intent access. Native ringing uses the system ringtone in a loop and respects silent/vibrate settings and ring volume.

Duplicate incoming events do not restart an existing call. Cancellation closes only the matching call. Programmatic teardown emits an ended event rather than a user decline. Screen sleep and internal audio-volume broadcasts no longer silence an incoming call.

Provider calls route speaker/earpiece changes through Telecom when available, otherwise Android communication devices. Hardware volume controls use the voice-call stream during a call.

Chat history remains readable. Sending requires an accepted or ongoing booking between the same patient and provider, checked by both REST and socket writes. Completed, pending and cancelled bookings do not unlock chat. Another active booking for that pair keeps chat open. The provider UI refreshes access on resume and periodically while the conversation is visible, and fails closed if access cannot be confirmed.

## Deployment

1. Deploy the backend changes (including data-only incoming/ended call pushes).
2. Rebuild and reinstall both Android apps. Hot restart does not update native call code.
3. Allow notifications and full-screen call access in Android settings when requested.

No database migration is needed for these call/chat changes.

## Automated validation

- Backend: 46 targeted tests across chat active-booking policy, caretaker contact transport, home-care contact policy and notification payloads; TypeScript compilation passed.
- Provider: 19 call presentation, audio controls and chat UI/access tests passed.
- Patient: 11 call presentation and platform lifecycle tests passed.
- Android compilation passed for the provider app and patient native call plugin. Targeted Dart analysis reported no errors or warnings (style suggestions remain).

## Physical-device verification still required

Automated tests mock platform channels and push delivery. They do not prove audible ringing on real devices. Test both directions on two phones: foreground, background and locked screen; answer, decline, caller cancellation and 60-second timeout; duplicate events; screen sleep; silent/vibrate; speaker/earpiece and hardware volume. Check that completed-only chats retain history but reject text/location sends, including from an already-open conversation, and that another active booking restores access.

Full-screen access and background delivery remain subject to Android permissions and manufacturer restrictions.
