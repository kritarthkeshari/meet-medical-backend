/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  projects: [
    // Unit Tests
    {
      displayName: 'unit',
      preset: 'ts-jest',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/tests/unit/**/*.test.ts'],
      setupFilesAfterEnv: [],
      verbose: true,
      clearMocks: true,
      resetModules: true,
      moduleNameMapper: {
        '^firebase-admin/(.*)$': '<rootDir>/tests/mocks/firebase-admin.ts',
      },
    },
    // E2E Tests
    {
      displayName: 'e2e',
      preset: 'ts-jest',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/tests/e2e/**/*.test.ts'],
      setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
      verbose: true,
      clearMocks: true,
      resetModules: true,
      moduleNameMapper: {
        '^firebase-admin/(.*)$': '<rootDir>/tests/mocks/firebase-admin.ts',
      },
    },
  ],
  // Coverage configuration
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/server.ts',
    '!src/config/**',
    '!src/utils/swagger.ts',
    '!src/utils/logger.ts',
    '!src/types/**',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'text-summary', 'lcov'],
};
