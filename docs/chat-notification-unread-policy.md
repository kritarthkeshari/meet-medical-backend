# Unread-only chat notifications

Chat alert persistence checks the message's unread/deleted state and recipient membership. New alert payloads carry a message ID and stable notification ID. Read receipts update incoming message state, recalculate the remaining unread count and delete alerts for the messages read. A shared PostgreSQL advisory transaction lock serializes alert creation and read cleanup, preventing delayed notification work from recreating a seen alert. Chat history is retained.

Inbox retrieval also removes legacy chat alerts whose message is already read, deleted or missing. Older alerts without a message ID are removed when their conversation has no unread incoming messages. Other notification types retain their existing read history. Single-notification reads are scoped to the authenticated recipient; reading a chat alert deletes that alert. Mark-all deletes chat alerts and marks the existing non-chat alerts read.

The user app acknowledges displayed incoming messages through the HTTP read endpoint, independently of socket connectivity. It retries failed acknowledgements and updates notification counts only after server confirmation. Background or covered chat screens do not acknowledge newly arriving messages. Returning to chat reloads its history and acknowledges the displayed messages. An incoming push for an open conversation refreshes its history without showing a redundant foreground alert. The notification inbox removes chat rows after reading and refreshes when chat read acknowledgements complete.

Validation: 50 backend regression tests and 22 user-app tests passed, covering both read/send orderings, partial reads, legacy cleanup, recipient ownership, network failures, badges, chat rendering dependencies, reminder navigation and call regressions. Targeted Dart analysis reported no errors or warnings (style suggestions remain).

Deploy the backend and update the user app. No schema migration is required. Existing seen chat alerts are cleaned when that user's notification inbox is fetched, including badge refreshes. Live database chat/message records were not manually deleted during implementation.
