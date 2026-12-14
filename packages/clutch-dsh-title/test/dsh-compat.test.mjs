import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectCompatVersions } from '../scripts/dsh-compat-versions.mjs';
import { loadSessionStore } from './support/session-store.mjs';

test('matrix accepts exact rc and alpha versions, trims and deduplicates them', () => {
  assert.deepEqual(selectCompatVersions({ versions: '0.3.0-rc.1, 0.3.1-alpha.1,0.3.0-rc.1' }), [
    '0.3.0-rc.1',
    '0.3.1-alpha.1',
  ]);
  for (const versions of [
    '',
    'alpha',
    '../0.3.0-rc.1',
    '0.3.0-rc.1,',
    '0.3.0-rc.1,0.2.3-alpha.4',
    '0.3.0-alpha.1',
    '0.3.0-rc.0',
  ]) {
    assert.throws(() => selectCompatVersions({ versions }), /exact-rc-or-alpha-version/);
  }
});

test('tag discovery includes supported rc and alpha lines and excludes older or unrelated tags', () => {
  const tags = [
    'dsh-v0.1.6-alpha.2',
    'dsh-v0.2.0-rc.9',
    'dsh-v0.2.1-alpha.1',
    'dsh-v0.2.1-rc.1',
    'dsh-v0.2.2-rc.5',
    'dsh-v0.2.3-alpha.4',
    'dsh-v0.3.0-alpha.1',
    'dsh-v0.3.0-rc.0',
    'dsh-v0.3.0-rc.1',
    'dsh-v0.3.0-rc.10',
    'dsh-v0.3.1-alpha.1',
    'other-release',
    '',
  ].join('\n');
  assert.deepEqual(selectCompatVersions({ tags }), ['0.3.0-rc.1', '0.3.0-rc.10', '0.3.1-alpha.1']);
  assert.throws(() => selectCompatVersions(), /exact-rc-or-alpha-version/);
});

test('legacy SessionStore never resolves or installs the new package', async () => {
  class Store {}
  const result = await loadSessionStore({
    sessionModule: { default: Store },
    resolve() {
      throw new Error('new package must not be resolved');
    },
  });
  assert.equal(result.SessionStore, Store);
  assert.equal(result.sessionStorePackage, '@deepseek-ai/dsh-session');
});

test('split SessionStore resolves and loads the declared package', async () => {
  class Store {}
  const result = await loadSessionStore({
    sessionModule: {},
    resolve(name) {
      assert.equal(name, '@deepseek-ai/dsh-session-store');
      return 'store-url';
    },
    async load(url) {
      assert.equal(url, 'store-url');
      return { default: Store };
    },
  });
  assert.equal(result.SessionStore, Store);
  assert.equal(result.sessionStorePackage, '@deepseek-ai/dsh-session-store');
});

test('missing split package is actionable while real resolution and dependency errors propagate', async () => {
  const missing = Object.assign(new Error('missing package'), { code: 'ERR_MODULE_NOT_FOUND' });
  await assert.rejects(
    loadSessionStore({
      sessionModule: {},
      resolve() {
        throw missing;
      },
    }),
    (error) => /Declare and install/.test(error.message) && error.cause === missing,
  );
  const dependency = Object.assign(new Error('missing transitive dependency'), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
  await assert.rejects(
    loadSessionStore({
      sessionModule: {},
      resolve: () => 'store-url',
      load() {
        throw dependency;
      },
    }),
    (error) => error === dependency,
  );
  const exportsError = Object.assign(new Error('invalid exports'), {
    code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  });
  await assert.rejects(
    loadSessionStore({
      sessionModule: {},
      resolve() {
        throw exportsError;
      },
    }),
    (error) => error === exportsError,
  );
  await assert.rejects(
    loadSessionStore({ sessionModule: {}, resolve: () => 'store-url', load: async () => ({}) }),
    /must default-export/,
  );
});
