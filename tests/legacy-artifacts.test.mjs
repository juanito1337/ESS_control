import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

test('existing artifacts remain byte-identical', () => {
  const sha256 = name => createHash('sha256').update(readFileSync(new URL(`../${name}`, import.meta.url))).digest('hex');
  assert.equal(sha256('flows.json'), '90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db');
  assert.equal(sha256('flows-cerbo-test.json'), 'd8e5b64aa7006feaca83ba89cf2e19fb9de8c943ffceb344d51b8d8f4911505f');
});
