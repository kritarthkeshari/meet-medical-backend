# Temporary patient login OTP diagnostics

Set `LOG_USER_LOGIN_OTP=true` to log patient LOGIN codes with the prefix
`[USER_LOGIN_OTP_TEMP]`. Phone numbers are masked except for the last four digits.
The log includes the challenge ID, expiry time and gateway delivery result.
Provider login and signup codes are not covered by this flag.

Set `USER_LOGIN_OTP_LOG_FALLBACK=true` as well to keep the normal challenge
usable when gateway delivery fails. The API reports the delivery failure and
that support can retrieve the temporary code from backend logs; it never
includes the OTP. Normal expiry, resend cooldown, attempt limits and single-use
verification still apply. Without both flags, failed delivery deletes the code.

The local `.env` has both flags enabled for this temporary request. Enable them
in the deployed backend environment and restart/redeploy that backend for live
logging. Codes appear in the existing console and Winston log transports.
Disable both flags after gateway delivery is restored.

Gateway quota/credit exhaustion, rate limiting and authentication/configuration
failures have distinct safe messages for the app.

Full gateway response logging is enabled by default via
`LOG_WHATSAPP_GATEWAY_RESPONSE=true`. Look for
`[WHATSAPP_OTP_GATEWAY_RESPONSE]` in the console or `logs/combined.log`.
Each JSON record includes the complete untruncated response body, HTTP status,
status text, content type, elapsed time, masked phone and challenge ID. It is
recorded before classifying either successful or failed delivery. Network
failures without a response use `[WHATSAPP_OTP_GATEWAY_NO_RESPONSE]` instead.
Outgoing credentials, API keys and request payloads are not logged. Full
provider bodies are backend-only and are not returned to the app. Set the flag
to `false` to disable response logging.
