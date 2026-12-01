// A host that `require`s the package gets the same renderer as one that
// imports it. Run after `npm run build`.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const file = join(__dirname, '..', 'dist', 'cjs', 'index.cjs');
const cjs = require(file);
const { version } = require('../package.json');

assert.equal(typeof cjs.renderProgram, 'function', 'renderProgram is a function');
assert.equal(cjs.RENDERER_VERSION, version, 'RENDERER_VERSION is the package version');
assert.equal(typeof cjs.vocabularyFromManifests, 'function', 'vocabularyFromManifests is a function');
// A CommonJS loader with no ES module support reads the bundle too: nothing in
// it is an import statement, and nothing it requires is ES modules only.
const text = readFileSync(file, 'utf8');
assert.doesNotThrow(() => new vm.Script(text), 'the bundle is plain CommonJS');
assert.doesNotMatch(text, /require\("(bpmn-moddle|moddle|moddle-xml|saxen|min-dash)"\)/, 'ES-module-only dependencies are bundled in');
console.log('cjs ok');
