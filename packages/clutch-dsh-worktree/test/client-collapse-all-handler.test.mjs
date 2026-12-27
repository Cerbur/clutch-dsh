import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import ts from 'typescript';

import {
  allowsMultipleWorkspaces,
  isMainExpanded,
  isWorkspaceExpanded,
  isWorktreeExpanded,
  resolveOpenWorkspaceId,
} from '../lib/client/view/worktree-expand-state.js';

const expandStateModule = {
  allowsMultipleWorkspaces,
  isMainExpanded,
  isWorkspaceExpanded,
  isWorktreeExpanded,
  resolveOpenWorkspaceId,
};

// Execute production source without rebuilding the browser's live lib/ directory.
async function loadSource(path, dependencies = {}) {
  const source = await readFile(new URL('../src/client/' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  new Function('require', 'exports', outputText)((name) => dependencies[name] ?? {}, exports);
  return exports;
}

const selectors = await loadSource('surface/selectors.ts');
const jsx = (type, props) => ({ type, props });
const { SurfaceHeader } = await loadSource('surface/components/SurfaceHeader.tsx', {
  'react/jsx-runtime': { jsx, jsxs: jsx },
  '../../worktree.css': { default: {} },
  '../shared.js': { cx: () => '' },
  '../../session/active-sessions.js': { activeSessions: () => [] },
});

function collapseButton(node) {
  if (!node || typeof node !== 'object') return undefined;
  if (node.props?.['aria-label'] === 'workspace.collapseAll') return node;
  for (const child of [node.props?.children].flat()) {
    const button = collapseButton(child);
    if (button) return button;
  }
}

for (const kind of ['main', 'active', 'archived']) {
  test('Collapse All handles the ' + kind + ' current Session path correctly', async () => {
    const state = [];
    const effects = [];
    let cursor = 0;
    let pending = [];
    const react = {
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = initial;
        return [
          state[index],
          (value) => {
            state[index] = typeof value === 'function' ? value(state[index]) : value;
          },
        ];
      },
      useRef(initial) {
        const [ref] = react.useState({ current: initial });
        return ref;
      },
      useMemo: (calculate) => calculate(),
      useEffect() {},
      useLayoutEffect(effect, dependencies) {
        const index = cursor++;
        if (!effects[index] || dependencies.some((value, i) => value !== effects[index][i])) {
          effects[index] = dependencies;
          pending.push(effect);
        }
      },
    };
    const { useSessionExpansion } = await loadSource('surface/state/useSessionExpansion.tsx', {
      react,
      '../selectors.js': selectors,
      '../../view/worktree-expand-state.js': expandStateModule,
    });
    const worktrees =
      kind === 'main'
        ? []
        : [
            {
              workspaceId: 'repo',
              worktreeId: 'wt',
              status: kind === 'active' ? 'active' : 'removed',
            },
            {
              workspaceId: 'repo',
              worktreeId: 'other-wt',
              status: 'active',
            },
          ];
    const views = [
      {
        workspaceId: 'repo',
        worktrees,
        bindings:
          kind === 'main'
            ? []
            : ['current', 'next'].map((sessionId) => ({
                workspaceId: 'repo',
                worktreeId: 'wt',
                sessionId,
                status: 'active',
              })),
      },
    ];
    const source = {
      bounds: { ready: true, top: 0, height: 600 },
      currentSessionId: 'current',
      mode: 'worktree',
      workspaceIds: ['repo', 'other'],
      workspaces: { items: [{ workspaceId: 'repo', sessionIds: ['current', 'next'] }] },
      ref: { current: null },
      expandSnapshot: {},
    };
    const read = { readState: { status: 'ready', views }, viewByWorkspace: new Map() };
    const calls = [];
    const props = {
      t: (key) => key,
      expandState: { actions: { collapseAll: (...args) => calls.push(args) } },
    };
    function render() {
      cursor = 0;
      pending = [];
      return useSessionExpansion({ source, read, props });
    }
    // Run the real Session-change effect; leave the unrelated DOM positioning effect idle.
    render();
    pending[0]();
    let expansion = render();
    const keys = [...expansion.currentRevealKeys];
    assert.ok(keys.length >= 3);
    assert.ok(keys.every(expansion.isCurrentSessionReveal));
    expansion.setExpandedArchivedWorkspaces({ repo: true });
    expansion.setExpandedSessionGroups({ [expansion.currentSessionLocation.groupKey]: true });
    expansion = render();
    const button = collapseButton(SurfaceHeader({ expansion, props, source, read, mutation: {} }));
    assert.ok(button, 'find the actual Collapse All button');
    button.props.onClick();
    expansion = render();
    assert.deepEqual(calls, [[['other'], kind === 'main' ? [] : ['other-wt'], ['repo', 'other']]]);
    assert.equal(
      keys.every((key) => expansion.isCurrentSessionReveal(key)),
      true,
    );
    assert.deepEqual(expansion.expandedArchivedWorkspaces, {});
    assert.deepEqual(expansion.expandedSessionGroups, {});
    // A refreshed snapshot of the same Session must preserve the current Worktree reveal.
    read.readState = { ...read.readState, views: [...views] };
    expansion = render();
    assert.equal(
      keys.every((key) => expansion.isCurrentSessionReveal(key)),
      true,
    );
    source.currentSessionId = 'next';
    // The active reveal must synchronize immediately during render without collapsing for a frame.
    expansion = render();
    assert.equal(expansion.currentSessionReveal?.sessionId, 'next');
    assert.ok(keys.every(expansion.isCurrentSessionReveal));
    pending[0]();
    expansion = render();
    assert.equal(expansion.currentSessionReveal?.sessionId, 'next');
    assert.ok(keys.every(expansion.isCurrentSessionReveal));
  });
}
