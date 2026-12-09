module.exports = {
  preset: 'ts-jest', testEnvironment: 'node', testMatch: ['<rootDir>/tests/integration/razorpay-payments.real.test.ts'],
  testTimeout: 60000, maxWorkers: 1, clearMocks: true,
};
