/** BhashSMS uses S.<message id> for a successfully queued WhatsApp OTP. */
export function parseGatewayResponse(status: number, body: string): boolean {
  const text = body.trim();
  if (!text) return false;

  // BhashSMS's S.<id> receipt is the authoritative queued-message response.
  // Check it before the HTTP status: some gateways/proxies return a non-2xx
  // status even though BhashSMS has already accepted and queued the message.
  const receiptText = text.replace(/^"|"$/g, '');
  if (/^S\.\d+$/i.test(receiptText)) return true;

  if (status < 200 || status >= 300) return false;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || parsed.error || parsed.success === false) return false;
    const value = String(parsed.status ?? parsed.Status ?? parsed.result ?? '').toLowerCase();
    return /^s\.\d+$/i.test(value) || ['success', 'sent', 'ok', 'true', '1'].includes(value) ||
      (parsed.success === true && !parsed.error);
  } catch {
    return /^(success|sent|ok)\b/i.test(text) || /^\d{6,}$/.test(text);
  }
}

/** Return known, safe explanations rather than exposing the provider's raw response. */
export function gatewayFailureMessage(status: number, body: string): string {
  if (/quota|insufficient.*(?:balance|credit)|(?:balance|credit).*?(?:low|exhaust|insufficient)|limit.*exceed|exceed.*limit/i.test(body)) {
    return 'WhatsApp OTP delivery is unavailable because the messaging provider quota or credits are exhausted. Please contact support.';
  }
  if (status === 429 || /too many requests|rate.?limit/i.test(body)) {
    return 'The messaging provider is temporarily rate-limiting OTP delivery. Please try again later.';
  }
  if ([401, 403].includes(status) || /invalid.*(?:password|credential|api.?key)|authentication failed|unauthori[sz]ed/i.test(body)) {
    return 'WhatsApp OTP delivery is unavailable because of a messaging provider configuration issue. Please contact support.';
  }
  return 'WhatsApp OTP could not be delivered. Please try again.';
}
