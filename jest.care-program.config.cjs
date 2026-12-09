module.exports = {
  preset: 'ts-jest', testEnvironment: 'node', testMatch: ['<rootDir>/tests/integration/care-program.real.test.ts'],
  testTimeout: 60000, maxWorkers: 1, clearMocks: false,
  moduleNameMapper: {
    '^firebase-admin/(.*)$': '<rootDir>/tests/mocks/firebase-admin.ts',
    '^uuid$': '<rootDir>/tests/mocks/uuid.ts',
  },
};
