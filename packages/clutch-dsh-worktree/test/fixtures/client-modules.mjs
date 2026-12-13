import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';

// rc.1 supplies browser exports through the handoff, including package-local chunks.
export async function clientModule(specifier, externals = {}) {
  const entries = new Map();
  const code = await readFile(new URL(import.meta.resolve(specifier)), 'utf8');
  new Function('window', code)({ addEventListener() {}, __ModuleLoader__: { load(entry) {
    entries.set(entry.chunk ? './' + entry.chunk : specifier, entry);
  } } });
  const loaded = new Map(Object.entries(externals));
  function load(id) {
    if (!loaded.has(id)) {
      const entry = entries.get(id);
      assert.ok(entry, 'Missing browser module: ' + id);
      loaded.set(id, entry.factory(load));
    }
    return loaded.get(id);
  }
  return load(specifier);
}

export const slots = await clientModule('@deepseek-ai/dsh-client-ui-slots/client');
