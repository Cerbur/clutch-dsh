import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import test from 'node:test';
import { URL, fileURLToPath } from 'node:url';

test('the host owns the required SessionStore and the library', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const name of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']) {
    assert.equal(manifest.peerDependencies[name], '>=0.3.0-rc.1');
    assert.equal(manifest.devDependencies[name], manifest.peerDependencies[name]);
    assert.ok(!manifest.peerDependenciesMeta?.[name]?.optional);
    assert.equal(manifest.dependencies[name], undefined);
    assert.equal(manifest.optionalDependencies?.[name], undefined);
  }
});

for (const mode of ['split', 'legacy', 'both', 'partial-store', 'unpaired', 'missing-append', 'missing-reader', 'neither', 'internal-missing', 'evaluation-error', 'broken-entry', 'exports-error']) test('native Forge initialization across Session package graphs: ' + mode, () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/forge-session-compat.mjs', import.meta.url)), mode], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
