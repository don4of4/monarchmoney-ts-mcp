export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/tests/tsconfig.json' }]
  },
  moduleNameMapper: {
    // Sources import each other as ./x.js, the name after compiling.
    '^(\\.{1,2}/.*)\\.js$': '$1',
    // Tests must never reach Monarch, and jest cannot require() this ESM package.
    '^node-fetch$': '<rootDir>/tests/no-network.cjs'
  },
  collectCoverageFrom: ['src/**/*.ts'],
  setupFilesAfterEnv: ['<rootDir>/tests/setup.ts']
};
