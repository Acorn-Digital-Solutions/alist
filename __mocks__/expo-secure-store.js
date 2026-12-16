// __mocks__/expo-secure-store.js
module.exports = {
  setItemAsync: jest.fn(async (_key, _value, _options) => true),
  getItemAsync: jest.fn(async (_key, _options) => null),
  deleteItemAsync: jest.fn(async (_key, _options) => true),
  isAvailableAsync: jest.fn(async () => true),
};
