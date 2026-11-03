import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

test('existing artifacts remain byte-identical', () => {
  const sha256 = name => createHash('sha256').update(readFileSync(new URL(`../${name}`, import.meta.url))).digest('hex');
  assert.equal(sha256('flows.json'), '90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db');
  assert.equal(sha256('flows-cerbo-test.json'), 'd928d9250274e465bb32bde23fdce08ac74adda393e3eb95f6cc260d0b746954');
});
