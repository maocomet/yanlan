// Reproduce the existing Preview 3 assets without release-write or signing access.
// Manifest copied from the actual APK whose SHA256 was verified by extract-preview3-compat.mjs.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const root=path.resolve(process.argv[2]||'');
assert.ok(process.argv[2], 'rebuilt Preview 3 asset directory required');
const expected=readFileSync(new URL('../tests/fixtures/preview3-asset-manifest.json',import.meta.url));
const manifest=JSON.parse(expected);
assert.equal(manifest.commit,'52fc6f77b0803fdd3f9bd257e84b9e05d9d4d9bd');
assert.equal(manifest.files.length,504);
assert.deepEqual(readFileSync(path.join(root,'asset-manifest.json')),expected,'asset manifest must match the verified APK byte for byte');
for(const file of manifest.files){
 const target=path.resolve(root,file.path);
 assert.ok(target.startsWith(root+path.sep),'resource must stay within bundle');
 assert.equal(createHash('sha256').update(readFileSync(target)).digest('hex'),file.sha256,'Preview 3 resource mismatch: '+file.path);
}
console.log('PASS: all 504 rebuilt resources and manifest match the verified fixed-signature Preview 3 APK byte for byte; no signing or release-write permission.');
