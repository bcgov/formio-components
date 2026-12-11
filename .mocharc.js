'use strict';

// Specs run through ts-node, which type-checks them. Node 22.18+ and 23.6+ strip TypeScript
// themselves and would otherwise load some specs without ts-node, and so without type checks.
//
// While node-option is set, mocha drops a plain --inspect / --inspect-brk without a word, so
// pass the inspector through it instead: npx mocha --node-option inspect-brk
const config = {
  require: 'ts-node/register',
  spec: 'test/**/*.spec.ts',
};

if (process.features.typescript) {
  config['node-option'] = ['no-experimental-strip-types'];
}

module.exports = config;
