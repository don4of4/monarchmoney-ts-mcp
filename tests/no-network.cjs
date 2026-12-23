// Stands in for node-fetch in every test (see jest.config.js).
const fail = () => {
  throw new Error('Tests must not use the network');
};
module.exports = { __esModule: true, default: fail, Headers: class Headers {} };
