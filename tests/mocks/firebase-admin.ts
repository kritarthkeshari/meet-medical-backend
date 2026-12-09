// Expanded Firebase Admin mock for tests
// Covers auth (verifyIdToken) and messaging (sendEachForMulticast)

export const initializeApp = jest.fn();
export const cert = jest.fn();
export const getApps = jest.fn(() => []);

export const getAuth = jest.fn(() => ({
  verifyIdToken: jest.fn().mockResolvedValue({ phone_number: '+1234567890' }),
}));

export const getMessaging = jest.fn(() => ({
  sendEachForMulticast: jest.fn().mockResolvedValue({
    successCount: 1,
    failureCount: 0,
    responses: [{ success: true }],
  }),
}));
