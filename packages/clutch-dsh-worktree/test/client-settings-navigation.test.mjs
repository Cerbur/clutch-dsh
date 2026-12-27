import assert from 'node:assert/strict';
import test from 'node:test';
import { openWorktreeErrorSettings } from '../lib/client/settings/settings-navigation.js';

test('opens the Worktree Settings section through DSH 0.4.0-rc.1+ settingsNavigation', () => {
  const opened = [];
  assert.equal(
    openWorktreeErrorSettings({
      open(target) {
        opened.push(target);
      },
    }),
    true,
  );
  assert.deepEqual(opened, [{ section: 'clutch-dsh-worktree' }]);
});

test('a missing or incompatible settingsNavigation service preserves manual navigation fallback', () => {
  for (const service of [undefined, {}, { open: null }]) {
    assert.equal(openWorktreeErrorSettings(service), false);
  }
});
