// Test stub for client modules bundled in tests: no network, no chart library.
module.exports = { default: { get: () => Promise.reject(new Error('no network')) }, get: () => Promise.reject(new Error('no network')), registerIndicator: () => {} };
