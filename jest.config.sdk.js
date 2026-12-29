module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'jsdom',
    collectCoverage: true,
    collectCoverageFrom: ['src/**'],
    coverageDirectory: 'coverage/sdk/',
    // coverageReporters: ['lcov', 'text', 'cobertura'],
    coveragePathIgnorePatterns: ['/node_modules/', '/test/'],
    coverageThreshold: {
        './src/': {
            branches: 87,
            functions: 88,
            lines: 96,
        },
    },
    testPathIgnorePatterns: ['/lib/', '/docs/', '/cjs/'],
    testMatch: ['**/src/**/*.spec.(ts|tsx)'],
    setupFilesAfterEnv: ['<rootDir>/jest-setup.js'],
    moduleNameMapper: {
        '^\\./design-system$': '<rootDir>/src/contracts/design-system/index.cjs',
    },
    globals: {
        window: {
            location: {
                protocol: 'https:',
            },
        },
    },
};
