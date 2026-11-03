import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

test('original artifact stays unchanged and bounded artifact matches its reviewed pin', () => {
  const sha256 = name => createHash('sha256').update(readFileSync(new URL(`../${name}`, import.meta.url))).digest('hex');
  assert.equal(sha256('flows.json'), '90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db');
  assert.equal(sha256('flows-cerbo-test.json'), '86285b6c833414a7a4d951db6fc7e8d4b81988b78724543b71ea47549d2c6515');
});
