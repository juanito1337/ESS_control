import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildEssShadowFlow, serializeEssShadowFlow } from '../scripts/build-ess-shadow-flow.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// Removing either generator or the build-before-test verification step breaks release coverage.
test('release build includes both independent flow generators', () => {
  assert.match(pkg.scripts.build, /build:cerbo-test/);
  assert.match(pkg.scripts.build, /build:ess-shadow/);
  assert.match(pkg.scripts.verify, /build/);
  assert.match(pkg.scripts.verify, /test/);
});

// A build that leaves a checked-in shadow artifact untouched must not appear to regenerate it.
test('release build regenerates the deterministic shadow artifact', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ess-shadow-release-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['package.json', 'scripts', 'src', 'flows-cerbo-test.json', 'flows-ess-shadow.json']) {
    cpSync(join(root, name), join(directory, name), { recursive: true });
  }
  rmSync(join(directory, 'flows-ess-shadow.json'));
  const npm = resolve(dirname(process.execPath), 'npm');
  const result = spawnSync(npm, ['run', 'build', '--silent'], {
    cwd: directory, encoding: 'utf8',
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` },
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.ok(existsSync(join(directory, 'flows-cerbo-test.json')), 'release build must produce the Cerbo test artifact');
  assert.ok(existsSync(join(directory, 'flows-ess-shadow.json')), 'release build must regenerate the removed shadow artifact');
  assert.equal(readFileSync(join(directory, 'flows-ess-shadow.json'), 'utf8'),
    serializeEssShadowFlow(buildEssShadowFlow()));
});
