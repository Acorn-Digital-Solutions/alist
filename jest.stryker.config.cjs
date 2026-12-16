const jestConfig = require('./jest.config.cjs');

module.exports = {
  ...jestConfig,
  testPathIgnorePatterns: [
    ...(jestConfig.testPathIgnorePatterns ?? []),
    '/component/Core/__tests__/Migration\\.test\\.ts$',
  ],
};
