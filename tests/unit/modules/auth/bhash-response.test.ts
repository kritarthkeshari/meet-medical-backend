import { parseGatewayResponse, gatewayFailureMessage } from '../../../../src/modules/auth/bhash-response';

describe('BhashSMS OTP acknowledgement', () => {
  it('accepts the actual success response with a trailing newline', () => {
    expect(parseGatewayResponse(200, 'S.791321  \r\n')).toBe(true);
  });

  it('rejects failure or ambiguous responses', () => {
    expect(parseGatewayResponse(400, 'S.791321')).toBe(false);
    expect(parseGatewayResponse(200, 'E.791321')).toBe(false);
    expect(parseGatewayResponse(200, 'S.')).toBe(false);
    expect(parseGatewayResponse(200, '')).toBe(false);
  });
});

it.each(['Quota exceeded', 'API quota limit exceeded', 'Insufficient balance', 'Credits exhausted'])('explains provider credits/quota: %s', body => {
  expect(gatewayFailureMessage(200, body)).toContain('quota or credits');
});
it('explains rate limits and configuration failures without exposing raw responses', () => {
  expect(gatewayFailureMessage(429, '')).toContain('rate-limiting');
  expect(gatewayFailureMessage(401, 'private provider data')).toContain('configuration');
  expect(gatewayFailureMessage(500, 'private provider data')).not.toContain('private provider data');
});
