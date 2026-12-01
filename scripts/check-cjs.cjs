// A host that `require`s the package gets the same renderer as one that
// imports it. Run after `npm run build`.
const assert = require('node:assert/strict');

const cjs = require('../dist/cjs/index.js');
const { version } = require('../package.json');

assert.equal(typeof cjs.renderProgram, 'function', 'renderProgram is a function');
assert.equal(cjs.RENDERER_VERSION, version, 'RENDERER_VERSION is the package version');
assert.equal(typeof cjs.vocabularyFromManifests, 'function', 'vocabularyFromManifests is a function');
console.log('cjs ok');
