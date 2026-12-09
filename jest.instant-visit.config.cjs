module.exports = {
  preset: 'ts-jest', testEnvironment: 'node', testMatch: ['<rootDir>/tests/integration/instant-visit.real.test.ts', '<rootDir>/tests/integration/system-control.real.test.ts'],
  testTimeout: 60000, maxWorkers: 1, clearMocks: false,
  moduleNameMapper: { '^firebase-admin/(.*)$': '<rootDir>/tests/mocks/firebase-admin.ts' },
};
