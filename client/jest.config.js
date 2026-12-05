// Mirrors the settings react-scripts used to provide: jsdom, src-only tests,
// babel transform, resetMocks, and asset/CSS stubs. Keeping the CRA defaults
// means the 127 existing suites run unchanged.
module.exports = {
  roots: ['<rootDir>/src'],
  testEnvironment: 'jsdom',
  testMatch: [
    '<rootDir>/src/**/__tests__/**/*.{js,jsx}',
    '<rootDir>/src/**/*.{spec,test}.{js,jsx}',
  ],
  setupFiles: ['<rootDir>/jest.setup.js'],
  setupFilesAfterEnv: ['<rootDir>/src/setupTests.js'],
  transform: {
    '^.+\\.(js|jsx|mjs|cjs)$': 'babel-jest',
  },
  transformIgnorePatterns: ['[/\\\\]node_modules[/\\\\].+\\.(js|jsx|mjs|cjs)$'],
  moduleFileExtensions: ['js', 'jsx', 'json', 'node'],
  moduleNameMapper: {
    '^react-router/dom$': '<rootDir>/node_modules/react-router/dist/development/dom-export.js',
    '^.+\\.module\\.(css|sass|scss)$': 'identity-obj-proxy',
    '^.+\\.(css|sass|scss)$': '<rootDir>/src/__mocks__/styleMock.js',
    '^.+\\.(png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|eot|ttf|otf|mp4|webm)$': '<rootDir>/src/__mocks__/fileMock.js',
  },
  resetMocks: true,
  collectCoverageFrom: ['src/**/*.{js,jsx}', '!src/**/*.d.ts'],
};
