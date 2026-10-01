// A CommonJS consumer (B232): both entries load through `require` (Node's
// require(esm)), which holds only while cosmo's module graph has no
// top-level await.
const assert = require('node:assert/strict');
const cosmo = require('cosmo');
const migrate = require('cosmo/migrate');
assert.equal(typeof cosmo.createClient, 'function');
assert.equal(typeof cosmo.CosmoError, 'function');
assert.ok(Object.keys(migrate).length > 0);
console.log('require ok');
