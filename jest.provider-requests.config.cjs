module.exports = {
  preset: 'ts-jest', testEnvironment: 'node', testMatch: ['<rootDir>/tests/integration/provider-requests.real.test.ts'],
  testTimeout: 360000, maxWorkers: 1, clearMocks: true,
};
