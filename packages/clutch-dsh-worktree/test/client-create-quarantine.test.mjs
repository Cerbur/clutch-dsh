import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import * as JSX from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import * as view from '../lib/client/view/worktree-view.js';
import { en, zh } from '../lib/client/locales.js';
import { createNotificationCenter } from '../lib/client/surface/notification-center.js';
import { createWorktreeDiagnostics } from '../lib/client/settings/diagnostics.js';

async function load(file, modules = {}) {
  const source = await readFile(new URL('../src/client/surface/' + file, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  const dependencies = { react: React, 'react/jsx-runtime': JSX, ...modules };
  new Function('require', 'exports', compiled)(name => { assert.ok(dependencies[name], name); return dependencies[name]; }, exports);
  return exports;
}

for (const outcome of ['success', 'failure', 'retired']) test('real React create quarantine confirmation: ' + outcome, async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const previous = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const diagnostics = createWorktreeDiagnostics();
  const center = createNotificationCenter(diagnostics);
  const modules = { '../../view/worktree-view.js': view, '../notification-center.js': { worktreeNotifications: center } };
  const { useLifecycleState } = await load('state/useLifecycleState.tsx', modules);
  const { useSurfaceMutation } = await load('actions/useSurfaceMutation.tsx', modules);
  const { useLifecycleActions } = await load('actions/useLifecycleActions.tsx', modules);
  const { PendingCreateQuarantineDialog } = await load('components/PendingCreateQuarantineDialog.tsx', {
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: ({ children, disabled, onClick }) => React.createElement('button', { disabled, onClick }, children),
      Modal: ({ open, title, description, children, footer, onClose }) => open ? React.createElement('div', {
        role: 'dialog', onKeyDown: event => { if (event.key === 'Escape') onClose(); },
      }, title, description, children, footer) : null,
    },
  });
  const { LifecycleDialogs } = await load('components/LifecycleDialogs.tsx', {
    './dialogs.js': Object.fromEntries(['WorktreeAdoptBranchDialog', 'WorktreeCleanDiskDialog', 'WorktreeForgetDialog', 'WorktreeRemovalDialog'].map(key => [key, () => null])),
    './PendingCreateQuarantineDialog.js': { PendingCreateQuarantineDialog },
    '../actions/lifecycle-commands.js': { createLifecycleCommands: () => ({}) },
  });
  const deferred = Promise.withResolvers();
  const calls = [];
  const refreshes = [];
  const manager = { recoverWorktrees: async input => { calls.push(input); await deferred.promise; } };
  const viewReader = {};
  const ready = { status: 'ready', views: [{ workspaceId: 'ws1' }, { workspaceId: 'sibling' }] };
  let mode = 'worktree';
  let locale = en;
  const rawError = { code: 'WORKTREE_RECOVERY_REQUIRED', message: 'partial create', details: {
    workspaceId: 'ws1', quarantineOperationId: 'exact-op', quarantineOperationType: 'create-worktree', targetPath: '/repo/partial', branch: 'partial-branch',
  } };
  const error = center.reportError(rawError);
  let actions;
  function App() {
    const read = { refresh: async options => refreshes.push(options), readState: ready, viewByWorkspace: new Map(), readStateRef: { current: ready } };
    const source = { mode, workspaceIdsRef: { current: ['ws1', 'sibling'] } };
    const props = { manager, viewReader, t: key => locale[key] };
    const mutation = useSurfaceMutation({ read, source });
    const lifecycleState = useLifecycleState({ props, source, mutation });
    actions = useLifecycleActions({ read, lifecycleState, source, props, mutation });
    return React.createElement(React.Fragment, null,
      React.createElement('div', { 'data-ready': true }, read.readState.views.map(v => v.workspaceId).join(',')),
      React.createElement(LifecycleDialogs, { props, lifecycleState, mutation, lifecycle: actions, read, session: {}, expansion: {} }));
  }
  const root = createRoot(dom.window.document.getElementById('root'));
  const render = () => React.act(async () => root.render(React.createElement(App)));
  const open = () => React.act(async () => actions.recoveryAction(error).onClick());
  try {
    await render();
    for (locale of [en, zh]) {
      await open();
      const dialog = dom.window.document.querySelector('[role="dialog"]');
      assert.match(dialog.textContent, /\/repo\/partial/);
      assert.match(dialog.textContent, /partial-branch/);
      assert.match(dialog.textContent, /exact-op/);
      assert.ok(dialog.textContent.includes(locale['worktree.cancelPendingCreateDescription']));
      assert.equal(calls.length, 0);
      await React.act(async () => dialog.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      assert.equal(dom.window.document.querySelector('[role="dialog"]'), null);
      assert.equal(calls.length, 0);
      assert.notEqual(diagnostics.getSnapshot()[0].status, 'resolved');
    }
    await open();
    mode = 'project';
    await render();
    assert.equal(dom.window.document.querySelector('[role="dialog"]'), null, 'mode change retires confirmation');
    mode = 'worktree';
    await render();
    await open();
    await React.act(async () => dom.window.document.querySelector('[role="dialog"] button:last-child').click());
    assert.deepEqual(calls, [{ workspaceId: 'ws1', quarantineOperationId: 'exact-op', quarantineConfirmed: true }]);
    assert.ok([...dom.window.document.querySelectorAll('[role="dialog"] button')].every(b => b.disabled));
    assert.equal(dom.window.document.querySelector('[data-ready]').textContent, 'ws1,sibling');
    if (outcome === 'retired') await React.act(async () => root.unmount());
    await React.act(async () => {
      if (outcome === 'success') deferred.resolve();
      else deferred.reject(Object.assign(new Error('backup EIO'), { code: 'SIDECAR_UNAVAILABLE', details: { causeCode: 'EIO', workspaceId: 'ws1' } }));
    });
    if (outcome === 'success') {
      assert.equal(dom.window.document.querySelector('[role="dialog"]'), null);
      assert.equal(diagnostics.getSnapshot()[0].status, 'resolved');
      assert.deepEqual(refreshes, [{ scope: { kind: 'workspace', workspaceId: 'ws1' }, preserveCurrent: true }]);
    } else {
      const events = diagnostics.getSnapshot();
      assert.equal(events.length, 2);
      assert.notEqual(events[0].status, 'resolved');
      assert.equal(events[1].error.code, 'SIDECAR_UNAVAILABLE');
      assert.equal(events[1].error.details.causeCode, 'EIO');
      if (outcome === 'retired') assert.equal(events[1].origin, 'retired');
      assert.equal(refreshes.length, 0);
    }
    if (outcome !== 'retired') assert.equal(dom.window.document.querySelector('[data-ready]').textContent, 'ws1,sibling');
  } finally {
    await React.act(async () => root.unmount());
    center.dispose();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
