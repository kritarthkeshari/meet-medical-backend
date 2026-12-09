module.exports = {
  preset: 'ts-jest', testEnvironment: 'node', testMatch: ['<rootDir>/tests/integration/custom-pages.real.test.ts'],
  testTimeout: 60000, maxWorkers: 1, clearMocks: false,
  moduleNameMapper: { '^firebase-admin/(.*)$': '<rootDir>/tests/mocks/firebase-admin.ts' },
};
