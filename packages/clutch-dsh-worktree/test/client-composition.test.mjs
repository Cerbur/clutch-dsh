import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { loadClientEntry } from './client-fixture.mjs';

const packageDirectory = path.resolve('.');
const packageManifest = JSON.parse(
  await readFile(path.join(packageDirectory, 'package.json'), 'utf8'),
);

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function loadRuntimeClientExports() {
  const rendererPath = fileURLToPath(
    import.meta.resolve('@deepseek-ai/dsh-client-ui-renderer/client'),
  );
  const rendererBundle = await readFile(rendererPath, 'utf8');
  const handoffs = [];
  new Function('window', rendererBundle)({
    __ModuleLoader__: {
      load(handoff) {
        handoffs.push(handoff);
      },
    },
  });
  assert.equal(handoffs.length, 1);
  const [cordis, react, jsxRuntime, slots] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('react'),
    import('react/jsx-runtime'),
    import('./fixtures/client-modules.mjs').then(m => m.slots),
  ]);
  return handoffs[0].factory((specifier) => {
    if (specifier === '@deepseek-ai/cordis') return cordis;
    if (specifier === 'react') return react;
    if (specifier === 'react-dom') return { createPortal: (node) => node };
    if (specifier === 'react-dom/client') return {};
    if (specifier === 'react/jsx-runtime') return jsxRuntime;
    if (specifier === '@deepseek-ai/dsh-client-ui-slots/client') return slots;
    throw new Error(`unexpected DSH renderer module request: ${specifier}`);
  });
}

test('publishes an official DSH client-module handoff with a browser-safe apply entry', async () => {
  const clientBundle = await readFile(path.join(packageDirectory, 'lib', 'client.js'), 'utf8');
  assert.match(clientBundle, /window\.__ModuleLoader__\.load/);
  assert.match(clientBundle, /@cerbur\/clutch-dsh-worktree/);
  assert.match(clientBundle, /data-sidebar-workspace-header/);
  assert.match(clientBundle, /data-sidebar-list-area/);
  assert.doesNotMatch(clientBundle, /sidebar\.footer\.action/);
  assert.match(clientBundle, /shell\.overlay/);
  assert.doesNotMatch(clientBundle, /@deepseek-ai\/dsh-api-remotes|\.\/remote/);
  assert.doesNotMatch(clientBundle, /(?:Host|Manage|Provider) runtime/i);
  assert.doesNotMatch(clientBundle, /ctx\.remote\.\$mount|remote\.\$mount/);
});

test('injects native Session actions into the Worktree surface', async () => {
  const source = await readFile(path.join(packageDirectory, 'src', 'client', 'entry.ts'), 'utf8');
  assert.match(source, /renameSession/);
  assert.match(source, /forkSession/);
  assert.match(source, /archiveSession/);
  assert.match(source, /renameWorktreeSession/);
  assert.match(source, /const sessions = clientSessions\(ctx\)/);
  assert.match(source, /void sessions\.fork\(/);
  assert.match(source, /nativeFork\.call\(sessions, input\)/);
  assert.match(source, /ctx\.workspaces\.archiveSession/);
  assert.match(source, /renameWorkspace/);
  assert.match(source, /deleteWorkspace/);
  assert.match(source, /insertWorkspaceBefore/);
  assert.match(source, /insertSessionBefore/);
  assert.match(source, /ctx\.workspaces\.rename/);
  assert.match(source, /ctx\.workspaces\.delete/);
  assert.match(source, /ctx\.workspaces\.insertBefore/);
  assert.match(source, /ctx\.workspaces\.insertSessionBefore/);
});

test('adapts both size-named and weighted DSH icon exports', async () => {
  const { createDshIconAlias } = await import('../lib/client/dsh-icon-compat.js');
  const legacyIcon = () => null;
  const weightedIcon = () => null;
  const legacyAlias = createDshIconAlias({ IconBranchOutline16: legacyIcon }, 'IconBranchOutline16', 'IconBranchOutlineRegular');
  const weightedAlias = createDshIconAlias({ IconBranchOutlineRegular: weightedIcon }, 'IconBranchOutline16', 'IconBranchOutlineRegular');

  assert.equal(legacyAlias({ size: 14 }).type, legacyIcon);
  assert.equal(weightedAlias({ size: 14 }).type, weightedIcon);
  assert.throws(
    () => createDshIconAlias({}, 'IconBranchOutline16', 'IconBranchOutlineRegular')({}),
    /Missing DSH icon export/,
  );
});

test('renames a listed Worktree Session when DSH has not retained its generation', async () => {
  const sessionId = 'session-f9ba560d-8497-42d8-9cbd-4508d5f6ce77';
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: [sessionId],
      byId: {
        [sessionId]: {
          id: sessionId,
          displayTitle: 'Old Worktree Session',
          running: false,
          blank: false,
          cwd: '/tmp/legacy-worktree',
          updatedAt: 1,
        },
      },
      current: undefined,
    },
  });
  const renameCalls = [];
  const usingCalls = [];
  let releases = 0;
  fixture.fakeContext.sessions.binding = (id) => {
    assert.equal(id, sessionId);
    return undefined;
  };
  fixture.fakeContext.sessions.using = async (target, options, operation) => {
    usingCalls.push({ target, options });
    const reference = {
      binding: {
        session: {
          async rename(title) {
            renameCalls.push({ sessionId: target, title });
            return { ok: true, value: { title, seq: 2 } };
          },
        },
      },
      release() {
        releases += 1;
      },
    };
    try {
      return await operation(reference);
    } finally {
      reference.release();
    }
  };

  const overlay = fixture.registrationsBySlot.get('shell.overlay');
  await overlay.options.inject().renameSession(sessionId, 'Renamed from Worktree');

  assert.deepEqual(usingCalls, [{ target: sessionId, options: { source: 'workspaceOperation' } }]);
  assert.deepEqual(renameCalls, [{ sessionId, title: 'Renamed from Worktree' }]);
  assert.equal(releases, 1);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('opens Worktree Sessions through DSH uiWorkspace navigation when available', async () => {
  const sessionId = 'session-f9ba560d-8497-42d8-9cbd-4508d5f6ce77';
  const fixture = await loadClientEntry();
  const opened = [];
  fixture.fakeContext.uiWorkspace.openSession = (id) => opened.push(id);
  fixture.fakeContext.sessions.open = () => {
    throw new Error('legacy Session open must not be used when uiWorkspace.openSession exists');
  };
  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  overlay.openSession(sessionId);
  assert.deepEqual(opened, [sessionId]);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('renames through the legacy listed-session binding when retain APIs are unavailable', async () => {
  const sessionId = 'session-legacy-binding';
  const renameCalls = [];
  const fixture = await loadClientEntry();
  delete fixture.fakeContext.sessions.using;
  fixture.fakeContext.sessions.binding = (id) => ({
    session: {
      async rename(title) {
        renameCalls.push({ sessionId: id, title });
        return { ok: true, value: { title, seq: 1 } };
      },
    },
  });

  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  await overlay.renameSession(sessionId, 'Legacy rename');

  assert.deepEqual(renameCalls, [{ sessionId, title: 'Legacy rename' }]);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('wraps the shared native fork entry point for Worktree child binding', async () => {
  const source = await readFile(
    path.join(packageDirectory, 'src', 'client', 'entry.ts'),
    'utf8',
  );
  assert.match(source, /createWorktreeSessionForkCoordinator/);
  assert.match(source, /sessions\.fork/);
  assert.match(source, /forkCoordinator\.reconcile\(\)/);
  assert.match(source, /forkCoordinator\.dispose\(\)/);
  assert.match(source, /ensureSessionWorkspace/);
  assert.match(source, /manager\.listBindings/);
});

test('binds a native fork child through the existing browser-local membership overlay', async () => {
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['parent-session'],
      byId: { 'parent-session': { blank: false } },
      current: 'parent-session',
    },
    fork: async (input) => {
      assert.deepEqual(input, {
        sessionId: 'parent-session',
        atSeq: 17,
        increaseTitle: true,
      });
      return 'child-session';
    },
    rpc: {
      call(_channel, endpoint, payload) {
        const input = payload.args.input;
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          return Promise.resolve({
            ok: true,
            value: {
              ok: true,
              value: input.workspaceId === 'workspace-current'
                ? [{
                    workspaceId: 'workspace-current',
                    worktreeId: 'worktree-one',
                    sessionId: 'parent-session',
                    status: 'active',
                  }]
                : [],
            },
          });
        }
        if (endpoint === 'worktreeManager/bindSession') {
          return Promise.resolve({
            ok: true,
            value: { ok: true, value: { ...input, status: 'active' } },
          });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });

  assert.notEqual(fixture.fakeContext.sessions.fork, fixture.nativeFork);
  assert.equal(
    await fixture.fakeContext.sessions.fork({
      sessionId: 'parent-session',
      atSeq: 17,
      increaseTitle: true,
    }),
    'child-session',
  );
  assert.deepEqual(
    fixture.fakeContext.workspaces.list.getSnapshot().items[0].sessionIds,
    ['session-current'],
  );
  fixture.registrationsBySlot.get('shell.overlay').options.inject().syncSessionWorkspaces([
    { workspaceId: 'workspace-current', sessionId: 'child-session' },
  ]);
  assert.deepEqual(
    fixture.fakeContext.workspaces.list.getSnapshot().items[0].sessionIds,
    ['session-current', 'child-session'],
  );
  assert.deepEqual(
    fixture.fakeContext.sessions.list.getSnapshot().ids,
    ['parent-session'],
  );

  for (const dispose of fixture.disposers.reverse()) dispose();
  assert.equal(fixture.fakeContext.sessions.fork, fixture.nativeFork);
});

test('coalesces fork binding reads across repeated Client notifications', async () => {
  const bindingRequests = [];
  let parentOneBindingAvailable = false;
  const sessionSnapshot = {
    phase: 'ready',
    ids: ['parent-one', 'child-one', 'parent-two', 'child-two'],
    current: 'unowned-session',
    byId: {
      'parent-one': { blank: false },
      'child-one': { blank: false, parentId: 'parent-one' },
      'parent-two': { blank: false },
      'child-two': { blank: false, parentId: 'parent-two' },
    },
  };
  const workspaceSnapshot = {
    items: [
      {
        workspaceId: 'workspace-one',
        path: '/tmp/workspace-one',
        title: 'One',
        sessionIds: ['parent-one'],
      },
      {
        workspaceId: 'workspace-two',
        path: '/tmp/workspace-two',
        title: 'Two',
        sessionIds: ['parent-two'],
      },
    ],
  };
  const fixture = await loadClientEntry({
    sessionListSnapshot: sessionSnapshot,
    workspaceSnapshot,
    fork: async () => 'unused',
    rpc: {
      call(_channel, endpoint, payload) {
        const input = payload.args.input;
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          bindingRequests.push(input.workspaceId);
          if (input.workspaceId === 'workspace-one' && !parentOneBindingAvailable) {
            return Promise.resolve({
              ok: true,
              value: { ok: true, value: [] },
            });
          }
          const parentSessionId =
            input.workspaceId === 'workspace-one' ? 'parent-one' : 'parent-two';
          return Promise.resolve({
            ok: true,
            value: {
              ok: true,
              value: [
                {
                  workspaceId: input.workspaceId,
                  worktreeId: `worktree-${input.workspaceId}`,
                  sessionId: parentSessionId,
                  status: 'active',
                },
              ],
            },
          });
        }
        if (endpoint === 'worktreeManager/bindSession') {
          return Promise.resolve({
            ok: true,
            value: { ok: true, value: { ...input, status: 'active' } },
          });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });
  const flush = async () => {
    await setImmediate();
    await setImmediate();
  };

  await flush();
  assert.deepEqual(bindingRequests, ['workspace-one', 'workspace-two']);

  fixture.setSessionListSnapshot({
    ...sessionSnapshot,
    byId: {
      ...sessionSnapshot.byId,
      'parent-one': { blank: false, running: true, updatedAt: 42 },
    },
  });
  await flush();
  assert.deepEqual(bindingRequests, ['workspace-one', 'workspace-two']);

  parentOneBindingAvailable = true;
  fixture.setWorkspaceSnapshot({
    items: workspaceSnapshot.items.map((workspace) => ({
      ...workspace,
      title: `${workspace.title} renamed`,
    })),
  });
  await flush();
  assert.deepEqual(bindingRequests, ['workspace-one', 'workspace-two']);

  fixture.setWorkspaceSnapshot({
    items: [
      { ...workspaceSnapshot.items[0], sessionIds: ['parent-one', 'child-one'] },
      workspaceSnapshot.items[1],
    ],
  });
  await flush();
  assert.deepEqual(bindingRequests, [
    'workspace-one',
    'workspace-two',
    'workspace-one',
  ]);

  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('keeps Worktree Session preflight in the requested Workspace', async () => {
  const bindingRequests = [];
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: [],
      byId: {},
      current: 'unowned-session',
    },
    workspaceSnapshot: {
      items: [
        { workspaceId: 'workspace-one', title: 'One', sessionIds: [] },
        { workspaceId: 'workspace-two', title: 'Two', sessionIds: [] },
      ],
    },
    rpc: {
      call(_channel, endpoint, payload) {
        const input = payload.args.input;
        if (endpoint === 'worktreeManager/readWorktreeSessionState') {
          bindingRequests.push(input.workspaceId);
          return Promise.resolve({ ok: true, value: { ok: true, value: {
            workspaceId: input.workspaceId, revision: '1', bindings: [],
            target: { workspaceId: input.workspaceId, worktreeId: 'worktree-target',
              absolutePath: '/tmp/worktree-target', status: 'active', health: 'ready' },
          } } });
        }
        if (endpoint === 'worktreeManager/listWorktrees') {
          return Promise.resolve({
            ok: true,
            value: {
              ok: true,
              value: [{
                workspaceId: input.workspaceId,
                worktreeId: 'worktree-target',
                absolutePath: '/tmp/worktree-target',
                status: 'active',
                health: 'ready',
              }],
            },
          });
        }
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          bindingRequests.push(input.workspaceId);
          return Promise.resolve({
            ok: true,
            value: { ok: true, value: [] },
          });
        }
        if (endpoint === 'worktreeManager/createWorktreeSession') {
          assert.equal(input.workspaceId, 'workspace-two');
          assert.equal(input.worktreeId, 'worktree-target');
          return Promise.resolve({ ok: true, value: { ok: true, value: { sessionId: 'session-created', bound: true } } });
        }
        if (endpoint === 'worktreeManager/bindSession') {
          return Promise.resolve({
            ok: true,
            value: { ok: true, value: { ...input, status: 'active' } },
          });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });

  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  await overlay.createSessionForWorktree({
    workspaceId: 'workspace-two',
    worktreeId: 'worktree-target',
    cwd: '/tmp/worktree-target',
  });

  assert.deepEqual(bindingRequests, ['workspace-two']);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('does not globally rescan Fork bindings while waiting for native Worktree Session creation', async () => {
  const previousDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        dataset: {},
        setAttribute() {},
        remove() {},
        textContent: '',
      }),
      head: { append() {}, appendChild() {} },
      documentElement: {},
    },
  });

  let fixture;
  try {
    const bindingRequests = [];
    const creation = deferred();
    const initialSessionSnapshot = {
      phase: 'ready',
      ids: ['parent-session', 'child-session'],
      current: 'unowned-session',
      byId: {
        'parent-session': { blank: false },
        'child-session': { blank: false, parentId: 'parent-session' },
      },
    };
    fixture = await loadClientEntry({
      sessionListSnapshot: initialSessionSnapshot,
      workspaceSnapshot: {
        items: [
          { workspaceId: 'workspace-one', title: 'One', sessionIds: [] },
          { workspaceId: 'workspace-two', title: 'Two', sessionIds: [] },
        ],
      },
      fork: async () => 'unused',
      rpc: {
        call(_channel, endpoint, payload) {
          const input = payload.args.input;
          if (endpoint === 'worktreeManager/readWorktreeSessionState') {
            bindingRequests.push(input.workspaceId);
            return Promise.resolve({ ok: true, value: { ok: true, value: {
              workspaceId: input.workspaceId, revision: '1', bindings: [],
              target: { workspaceId: input.workspaceId, worktreeId: 'worktree-one',
                absolutePath: '/tmp/worktree-one', status: 'active', health: 'ready' },
            } } });
          }
          if (endpoint === 'worktreeManager/listWorktrees') {
            return Promise.resolve({
              ok: true,
              value: {
                ok: true,
                value: [{
                  workspaceId: input.workspaceId,
                  worktreeId: 'worktree-one',
                  absolutePath: '/tmp/worktree-one',
                  status: 'active',
                  health: 'ready',
                }],
              },
            });
          }
          if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
            bindingRequests.push(input.workspaceId);
            return Promise.resolve({
              ok: true,
              value: { ok: true, value: [] },
            });
          }
          if (endpoint === 'worktreeManager/createWorktreeSession') {
            assert.equal(input.workspaceId, 'workspace-one');
            return creation.promise;
          }
          if (endpoint === 'worktreeManager/bindSession') {
            return Promise.resolve({
              ok: true,
              value: { ok: true, value: { ...input, status: 'active' } },
            });
          }
          return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
        },
      },
    });
    const flush = async () => {
      await setImmediate();
      await setImmediate();
    };

    await flush();
    const initialBindingRequestCount = bindingRequests.length;
    assert.deepEqual(bindingRequests, ['workspace-one', 'workspace-two']);

    const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
    const createPromise = overlay.createSessionForWorktree({
      workspaceId: 'workspace-one',
      worktreeId: 'worktree-one',
      cwd: '/tmp/worktree-one',
    });
    await flush();
    assert.equal(overlay.fullAccessConfirmation, undefined);

    fixture.setSessionListSnapshot({
      ...initialSessionSnapshot,
      ids: [...initialSessionSnapshot.ids, 'session-created'],
      byId: {
        ...initialSessionSnapshot.byId,
        'session-created': { blank: true },
      },
    });
    await flush();
    fixture.setSessionListSnapshot({
      ...initialSessionSnapshot,
      ids: [...initialSessionSnapshot.ids, 'session-created'],
      byId: {
        ...initialSessionSnapshot.byId,
        'session-created': { blank: false },
      },
    });
    await flush();

    creation.resolve({ ok: true, value: { ok: true, value: { sessionId: 'session-created', bound: true } } });
    assert.equal(await createPromise, 'session-created');
    assert.deepEqual(bindingRequests.slice(initialBindingRequestCount), ['workspace-one']);
  } finally {
    if (fixture !== undefined) {
      for (const dispose of fixture.disposers.reverse()) dispose();
    }
    if (previousDocument === undefined) {
      delete globalThis.document;
    } else {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: previousDocument,
      });
    }
  }
});

test('does not treat browser-local Worktree membership as a Fork scope change', async () => {
  const bindingRequests = [];
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['parent-session', 'child-session'],
      current: 'unowned-session',
      byId: {
        'parent-session': { blank: false },
        'child-session': { blank: false, parentId: 'parent-session' },
      },
    },
    workspaceSnapshot: {
      items: [
        { workspaceId: 'workspace-one', title: 'One', sessionIds: [] },
        { workspaceId: 'workspace-two', title: 'Two', sessionIds: [] },
      ],
    },
    fork: async () => 'unused',
    rpc: {
      call(_channel, endpoint, payload) {
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          bindingRequests.push(payload.args.input.workspaceId);
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });
  const flush = async () => {
    await setImmediate();
    await setImmediate();
  };

  await flush();
  const baseline = [...bindingRequests];
  assert.deepEqual(baseline, ['workspace-one', 'workspace-two']);

  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  overlay.syncSessionWorkspaces([
    { workspaceId: 'workspace-one', sessionId: 'session-created' },
  ]);
  await flush();

  assert.deepEqual(bindingRequests, baseline);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('does not rescan bindings when Workspace order changes', async () => {
  const bindingRequests = [];
  const workspaceSnapshot = {
    items: [
      { workspaceId: 'workspace-one', title: 'One', sessionIds: [] },
      { workspaceId: 'workspace-two', title: 'Two', sessionIds: [] },
    ],
  };
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['parent-session', 'child-session'],
      current: 'unowned-session',
      byId: {
        'parent-session': { blank: false },
        'child-session': { blank: false, parentId: 'parent-session' },
      },
    },
    workspaceSnapshot,
    fork: async () => 'unused',
    rpc: {
      call(_channel, endpoint, payload) {
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          bindingRequests.push(payload.args.input.workspaceId);
          return Promise.resolve({
            ok: true,
            value: { ok: true, value: [] },
          });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });
  const flush = async () => {
    await setImmediate();
    await setImmediate();
  };

  await flush();
  assert.deepEqual(bindingRequests, ['workspace-one', 'workspace-two']);

  fixture.setWorkspaceSnapshot({
    items: [...workspaceSnapshot.items].reverse(),
  });
  await flush();

  assert.deepEqual(bindingRequests, ['workspace-one', 'workspace-two']);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('looks up a Fork parent only in its known owning Workspace', async () => {
  const bindingRequests = [];
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['parent-one'],
      current: 'unowned-session',
      byId: { 'parent-one': { blank: false } },
    },
    workspaceSnapshot: {
      items: [
        {
          workspaceId: 'workspace-one',
          path: '/tmp/workspace-one',
          title: 'One',
          sessionIds: ['parent-one'],
        },
        {
          workspaceId: 'workspace-two',
          path: '/tmp/workspace-two',
          title: 'Two',
          sessionIds: [],
        },
      ],
    },
    fork: async () => 'child-one',
    rpc: {
      call(_channel, endpoint, payload) {
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          bindingRequests.push(payload.args.input.workspaceId);
          return Promise.resolve({
            ok: true,
            value: {
              ok: true,
              value: payload.args.input.workspaceId === 'workspace-one'
                ? [{
                    workspaceId: 'workspace-one',
                    worktreeId: 'worktree-one',
                    sessionId: 'parent-one',
                    status: 'active',
                  }]
                : [],
            },
          });
        }
        if (endpoint === 'worktreeManager/bindSession') {
          return Promise.resolve({ ok: true, value: { ok: true, value: payload.args.input } });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });

  assert.equal(await fixture.fakeContext.sessions.fork({ sessionId: 'parent-one' }), 'child-one');
  assert.deepEqual(bindingRequests, ['workspace-one']);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('uses a found Fork binding when an unrelated fallback Workspace read fails', async () => {
  const bindingRequests = [];
  const bindCalls = [];
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['parent-known', 'child-known', 'parent-unknown', 'child-unknown'],
      current: 'unowned-session',
      byId: {
        'parent-known': { blank: false },
        'child-known': { blank: false, parentId: 'parent-known' },
        'parent-unknown': { blank: false },
        'child-unknown': { blank: false, parentId: 'parent-unknown' },
      },
    },
    workspaceSnapshot: {
      items: [
        {
          workspaceId: 'workspace-known',
          path: '/tmp/workspace-known',
          title: 'Known',
          sessionIds: ['parent-known'],
        },
        {
          workspaceId: 'workspace-unrelated',
          path: '/tmp/workspace-unrelated',
          title: 'Unrelated',
          sessionIds: [],
        },
      ],
    },
    fork: async () => 'unused',
    rpc: {
      call(_channel, endpoint, payload) {
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          const workspaceId = payload.args.input.workspaceId;
          bindingRequests.push(workspaceId);
          if (workspaceId === 'workspace-unrelated') {
            return Promise.reject(new Error('unrelated Workspace unavailable'));
          }
          return Promise.resolve({
            ok: true,
            value: {
              ok: true,
              value: [{
                workspaceId: 'workspace-known',
                worktreeId: 'worktree-known',
                sessionId: 'parent-known',
                status: 'active',
              }],
            },
          });
        }
        if (endpoint === 'worktreeManager/bindSession') {
          bindCalls.push(payload.args.input);
          return Promise.resolve({
            ok: true,
            value: { ok: true, value: payload.args.input },
          });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });

  await setImmediate();
  await setImmediate();

  assert.deepEqual(bindingRequests, ['workspace-known', 'workspace-unrelated']);
  assert.deepEqual(bindCalls, [{
    workspaceId: 'workspace-known',
    worktreeId: 'worktree-known',
    sessionId: 'child-known',
  }]);
  const recovery = fixture.registrationsBySlot.get('shell.overlay').options.inject()
    .forkRecovery.getSnapshot();
  assert.deepEqual(recovery.pending.map((item) => item.childSessionId), ['child-unknown']);
  assert.deepEqual(recovery.affectedWorkspaceIds, ['workspace-known']);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('shares an overlapping direct Fork lookup with notification reconciliation', async () => {
  const bindingRequests = [];
  const nativeForkResult = deferred();
  const bindingResult = deferred();
  let fixture;
  fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['parent-one'],
      current: 'unowned-session',
      byId: { 'parent-one': { blank: false } },
    },
    workspaceSnapshot: {
      items: [{
        workspaceId: 'workspace-one',
        path: '/tmp/workspace-one',
        title: 'One',
        sessionIds: ['parent-one'],
      }],
    },
    fork: async () => {
      fixture.setSessionListSnapshot({
        phase: 'ready',
        ids: ['parent-one', 'child-one'],
        current: 'unowned-session',
        byId: {
          'parent-one': { blank: false },
          'child-one': { blank: false, parentId: 'parent-one' },
        },
      });
      return nativeForkResult.promise;
    },
    rpc: {
      call(_channel, endpoint, payload) {
        if (endpoint === 'worktreeManager/listBindings' && payload.args.input.workspaceId !== '') {
          bindingRequests.push(payload.args.input.workspaceId);
          return bindingResult.promise;
        }
        if (endpoint === 'worktreeManager/bindSession') {
          return Promise.resolve({
            ok: true,
            value: { ok: true, value: { ...payload.args.input, status: 'active' } },
          });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });

  const forkPromise = fixture.fakeContext.sessions.fork({ sessionId: 'parent-one' });
  nativeForkResult.resolve('child-one');
  fixture.setWorkspaceSnapshot({
    items: [{
      workspaceId: 'workspace-one',
      path: '/tmp/workspace-one',
      title: 'One',
      sessionIds: ['parent-one', 'child-one'],
    }],
  });
  await setImmediate();
  await setImmediate();
  assert.deepEqual(bindingRequests, ['workspace-one']);
  bindingResult.resolve({
    ok: true,
    value: {
      ok: true,
      value: [{
        workspaceId: 'workspace-one',
        worktreeId: 'worktree-one',
        sessionId: 'parent-one',
        status: 'active',
      }],
    },
  });
  assert.equal(await forkPromise, 'child-one');
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('routes Worktree Session creation through the browser Session connector', async () => {
  const source = await readFile(path.join(packageDirectory, 'src', 'client', 'entry.ts'), 'utf8');
  assert.match(source, /createWorktreeSessionConnector/);
  assert.match(source, /worktreeSessionConnector\.create\(input, beforeOpen\)/);
  assert.match(source, /worktreeSessionConnector\.dispose\(\)/);
  assert.doesNotMatch(source, /createSessionForWorktree\(\{/);
});

test('routes native Workspace creation through the composed picker and workspaces commands', async () => {
  const source = await readFile(path.join(packageDirectory, 'src', 'client', 'entry.ts'), 'utf8');
  assert.doesNotMatch(source, /ctx\.uiWorkspace\.pickDirectory\(\)/);
  assert.match(source, /createMainSession:.*localSessionConnector\.create\(workspaceId\)/);
  assert.match(source, /createLocalSessionConnector\(/);
  assert.doesNotMatch(source, /ctx\.workspaces\.pickDirectory/);
  assert.doesNotMatch(source, /ctx\.workspaces\.startSession/);

  const fixture = await loadClientEntry();
  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  fixture.fakeContext.uiWorkspace.pickDirectory = () => { throw new Error('directory-picker/unavailable'); };
  const action = overlay.createWorkspace();
  assert.deepEqual(fixture.createdWorkspaces, [], 'opening the flow does not create a Workspace');
  const flow = overlay.hooks.workspaceDirectoryFlow.getSnapshot();
  assert.equal(flow.owner.open, true);
  flow.owner.onPicked('/tmp/workspace-picked');
  await action;

  assert.deepEqual(fixture.createdWorkspaces, [{ path: '/tmp/workspace-picked' }]);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('bridges Dashboard header actions to the native rightbar controller', async () => {
  let expanded = true;
  let toggles = 0;
  const sidebarRight = {
    isExpanded: () => expanded,
    toggleExpanded: () => {
      expanded = !expanded;
      toggles += 1;
    },
  };
  const fixture = await loadClientEntry({ sidebarRight });
  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();

  overlay.closeRightSidebar();
  assert.equal(expanded, false);
  assert.equal(toggles, 1);
  overlay.openRightSidebar();
  assert.equal(expanded, true);
  assert.equal(toggles, 2);
  overlay.openRightSidebar();
  assert.equal(toggles, 2);

  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('initializes against the rc.1 read-only WorkspaceSource without requiring set', async () => {
  let fixture;
  await assert.doesNotReject(async () => {
    fixture = await loadClientEntry();
  });

  assert.ok(fixture);
  assert.equal('set' in fixture.fakeContext.workspaces.list, false);
  assert.equal(typeof fixture.fakeContext.workspaces.list.getSnapshot, 'function');
  assert.equal(typeof fixture.fakeContext.workspaces.list.subscribe, 'function');
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('loads and disposes the Client entry through the DSH module handoff', async () => {
  const clientBundle = await readFile(path.join(packageDirectory, 'lib', 'client.js'), 'utf8');
  const registrations = [];
  const windowObject = {
    __ModuleLoader__: {
      load(registration) {
        registrations.push(registration);
      },
    },
  };

  const evaluate = new Function('window', clientBundle);
  evaluate(windowObject);

  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].id, packageManifest.name);

  const fixture = await loadClientEntry();
  assert.equal(typeof fixture.exports.apply, 'function');
  assert.deepEqual([...fixture.registrationsBySlot.keys()].sort(), [
    'clutch.worktree.directoryFlow',
    'conversation.input.dock',
    'conversation.session.header.actions',
    'conversation.session.header.utilities',
    'conversation.session.panel.section',
    'conversation.session.panel.section.actions',
    'settings.section',
    'settings.section.icon',
    'shell.overlay',
  ]);

  for (const dispose of fixture.disposers.reverse()) dispose();
  assert.equal(fixture.registrationsBySlot.size, 0);
});

test('contributes context to the active Session title row and the Hero overlay', async () => {
  const fixture = await loadClientEntry();
  assert.deepEqual([...fixture.registrationsBySlot.keys()].sort(), [
    'clutch.worktree.directoryFlow',
    'conversation.input.dock',
    'conversation.session.header.actions',
    'conversation.session.header.utilities',
    'conversation.session.panel.section',
    'conversation.session.panel.section.actions',
    'settings.section',
    'settings.section.icon',
    'shell.overlay',
  ]);
  assert.equal(
    fixture.registrationsBySlot.get('conversation.session.header.actions').options.order,
    -5,
  );
  const store = fixture.registrationsBySlot
    .get('conversation.session.header.actions')
    .options.inject().hooks.worktreeContext;
  assert.equal(typeof store.getSnapshot, 'function');
  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  assert.equal(overlay.hooks.worktreeContext, store);

  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('steer dock borrows only its scoped native Conversation source without RPC or list scans', async () => {
  const fixture = await loadClientEntry();
  const source = { getSnapshot: () => undefined, subscribe: () => () => {} };
  const binding = {};
  const calls = [];
  fixture.fakeContext.sessions.binding = id => { calls.push(id); return binding; };
  fixture.fakeContext.uiConversation.binding = value => {
    assert.equal(value, binding);
    return { target: target => { assert.equal(target, 'clutch-dsh-worktree-steer'); return source; } };
  };
  const dock = fixture.registrationsBySlot.get('conversation.input.dock');
  assert.equal(dock.options.id, 'clutch-dsh-worktree-steer');
  assert.equal(dock.options.order, 21);
  const before = fixture.rpcCalls.length;
  assert.equal(dock.options.inject('viewed-session').steer, source);
  assert.deepEqual(calls, ['viewed-session']);
  assert.equal(fixture.rpcCalls.length, before);
  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('registers a quick Dashboard utility before the native More action', async () => {
  const fixture = await loadClientEntry({ rpc: { call: async (_channel, endpoint) => ({
    ok: true, value: { ok: true, value: endpoint === 'worktreeManager/readWorkspaceNavigation'
      ? { worktrees: [], bindings: [], checkout: { gitRootPath: '/tmp/workspace-current',
        currentHead: { kind: 'branch', name: 'main', commit: 'a' } },
        gitState: { ok: true, value: { currentBranch: 'main' } } }
      : [] },
  }) } });
  const header = fixture.registrationsById.get('clutch-dsh-worktree-dashboard-header');
  assert.ok(header);
  assert.equal(header.options.id, 'clutch-dsh-worktree-dashboard-header');
  assert.equal(header.options.order, -10);
  const section = fixture.registrationsById.get('clutch-dsh-worktree');
  assert.equal(section.options.name, 'conversation.session.panel.section');
  assert.equal(typeof section.options.label, 'function');
  assert.equal(section.options.label(), 'Worktree');
  assert.equal(section.options.order, 150);
  const sectionAction = fixture.registrationsBySlot.get('conversation.session.panel.section.actions');
  assert.equal(sectionAction.options.key, 'clutch-dsh-worktree');
  assert.equal(sectionAction.options.locale, 'worktree');
  assert.strictEqual(sectionAction.options.inject().resources, section.options.inject().resources);

  const injected = header.options.inject();
  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  assert.strictEqual(injected.hooks.worktreeContext, overlay.hooks.worktreeContext);
  injected.openDashboard('session-current');
  assert.deepEqual(overlay.dashboardStore.getSnapshot(), {
    workspaceId: 'workspace-current',
    worktreeId: 'main',
    sessionId: 'session-current',
  });
  injected.hooks.worktreeContext.set({
    status: 'ready',
    sessionId: 'session-current',
    workspaceId: 'workspace-current',
    value: {
      kind: 'worktree',
      workspaceId: 'workspace-current',
      worktreeId: 'worktree-one',
      label: 'feature/dashboard',
      source: 'active-binding',
    },
  });
  injected.openDashboard('session-current');
  assert.deepEqual(overlay.dashboardStore.getSnapshot(), {
    workspaceId: 'workspace-current',
    worktreeId: 'worktree-one',
    sessionId: 'session-current',
  });
  const compact = section.options.inject();
  assert.strictEqual(compact.viewReader, overlay.viewReader);
  assert.notStrictEqual(compact.manager, overlay.manager);
  assert.strictEqual(compact.manager.listBranches, overlay.manager.listBranches);
  assert.strictEqual(compact.dialogStore, overlay.sectionDialogs.dialogStore);
  await compact.viewReader.read('workspace-current');
  assert.equal(compact.expand('session-current', 'git', 'workspace-current', 'main'), true);
  assert.equal(overlay.dashboardStore.getSnapshot().initialTab, 'git');
  assert.equal(compact.expand('session-current', 'overview', 'workspace-current', 'wrong-target'), false);
  assert.equal(overlay.dashboardStore.getSnapshot().initialTab, 'git', 'mismatched identity cannot navigate');
  const sampleRecord = { workspaceId: 'workspace-current', worktreeId: 'wt-1', branch: 'feat/a', baseBranch: 'main', absolutePath: '/tmp/wt-1', source: 'plugin', status: 'active' };
  compact.openBaselineEditor(sampleRecord);
  assert.equal(overlay.sectionDialogs.dialogStore.getSnapshot().kind, 'baseline');
  compact.openBaselineSync(sampleRecord);
  assert.equal(overlay.sectionDialogs.dialogStore.getSnapshot().kind, 'sync');

  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('General setting, section body and header share one visibility preference without changing Dashboard registration', async () => {
  const fixture = await loadClientEntry();
  try {
    const settings = fixture.registrationsBySlot.get('settings.section');
    const preference = settings.component({}).props.panelPreference;
    const body = fixture.registrationsBySlot.get('conversation.session.panel.section');
    const header = fixture.registrationsBySlot.get('conversation.session.panel.section.actions');
    assert.strictEqual(body.options.inject().panelPreference, preference);
    assert.strictEqual(header.options.inject().panelPreference, preference);
    assert.equal(preference.getSnapshot(), true);
    preference.setVisible(false);
    assert.equal(body.options.inject().panelPreference.getSnapshot(), false);
    assert.ok(fixture.registrationsById.get('clutch-dsh-worktree-dashboard-header'));
    assert.ok(fixture.registrationsBySlot.get('shell.overlay'));
  } finally { for (const dispose of fixture.disposers.reverse()) dispose(); }
});

test('shares one Worktree view reader between Context and Surface for one Client fiber', async () => {
  const pending = deferred();
  const calls = [];
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['session-one'],
      byId: { 'session-one': { blank: false } },
      current: 'session-one',
    },
    workspaceSnapshot: {
      items: [
        {
          workspaceId: 'workspace-one',
          path: '/tmp/workspace-one',
          title: 'One',
          sessionIds: ['session-one'],
        },
        {
          workspaceId: 'workspace-two',
          path: '/tmp/workspace-two',
          title: 'Two',
          sessionIds: [],
        },
      ],
    },
    rpc: {
      call(_channel, endpoint) {
        calls.push(endpoint);
        return pending.promise;
      },
    },
  });
  const overlay = fixture.registrationsBySlot.get('shell.overlay').options.inject();
  const reader = overlay.viewReader;
  const surfaceRead = reader.read('workspace-one');

  assert.equal(typeof reader.readMany, 'function');
  assert.deepEqual(calls, [
    'worktreeManager/listBindings', // Host readiness probe; no Workspace projection is read.
    'worktreeManager/readWorkspaceNavigation',
  ]);

  for (const dispose of fixture.disposers.reverse()) dispose();
  pending.resolve({ ok: true, value: { ok: true, value: {
    worktrees: [], bindings: [], mainInstructions: '',
    gitState: { ok: true, value: { currentBranch: null } },
  } } });
  await surfaceRead;
  await assert.rejects(reader.read('workspace-one'), /reader disposed/);

  const nextFixture = await loadClientEntry();
  const nextReader = nextFixture.registrationsBySlot.get('shell.overlay').options.inject()
    .viewReader;
  assert.notEqual(nextReader, reader);
  for (const dispose of nextFixture.disposers.reverse()) dispose();
});

test('declares the native Conversation package without depending on a Hero context seat', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const clientReadme = await readFile(new URL('../src/client/README.md', import.meta.url), 'utf8');
  const source = await readFile(new URL('../src/client/entry.ts', import.meta.url), 'utf8');

  assert.equal(
    manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'),
    true,
  );
  assert.equal(
    manifest.peerDependencies['@deepseek-ai/dsh-client-ui-conversation'],
    '>=0.4.0-rc.1',
  );
  assert.equal(manifest.devDependencies['@deepseek-ai/dsh-client-ui-conversation'], '>=0.4.0-rc.1');
  assert.match(clientReadme, /conversation\.session\.header\.actions/);
  assert.doesNotMatch(clientReadme, /conversation\.hero\.context/);
  assert.match(source, /conversation\.session\.header\.actions/);
  assert.doesNotMatch(source, /conversation\.hero\.context/);
});

test('declares the DSH locale service and namespace on both Client Slots', async () => {
  const source = await readFile(path.join(packageDirectory, 'src', 'client', 'entry.ts'), 'utf8');
  assert.match(source, /@deepseek-ai\/dsh-client-locale\/client/);
  assert.match(source, /locale:\s*WORKTREE_NS/);
  assert.equal(packageManifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'), true);

  const fixture = await loadClientEntry();
  assert.equal(fixture.fakeContext.localeRegistrations.length, 1);
  assert.equal(fixture.fakeContext.localeRegistrations[0].namespace, 'worktree');
  assert.deepEqual(Object.keys(fixture.fakeContext.localeRegistrations[0].dictionaries).sort(), [
    'en',
    'zh',
  ]);
  assert.equal(fixture.registrationsBySlot.get('shell.overlay').options.locale, 'worktree');

  for (const dispose of fixture.disposers.reverse()) dispose();
  assert.equal(fixture.fakeContext.localeRegistrations.length, 0);
});

test('disposes Client slot contributions through a real Cordis Client context', async () => {
  const clientBundle = await readFile(path.join(packageDirectory, 'lib', 'client.js'), 'utf8');
  const handoffs = [];
  new Function('window', clientBundle)({
    __ModuleLoader__: {
      load(handoff) {
        handoffs.push(handoff);
      },
    },
  });
  assert.equal(handoffs.length, 1);

  const [{ Context }, runtime, react, jsxRuntime, slots] = await Promise.all([
    import('@deepseek-ai/cordis'),
    loadRuntimeClientExports(),
    import('react'),
    import('react/jsx-runtime'),
    import('./fixtures/client-modules.mjs').then(m => m.slots),
  ]);
  const { SlotRegistry } = runtime;
  const { apply, inject } = handoffs[0].factory((specifier) => {
    if (specifier === '@deepseek-ai/dsh-client-ui-renderer/client') return runtime;
    if (specifier === 'react') return react;
    if (specifier === 'react/jsx-runtime') return jsxRuntime;
    if (specifier === 'react-dom') return { createPortal: (node) => node };
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return {};
    if (specifier === '@deepseek-ai/dsh-client-ui-slots') return slots;
    throw new Error(`unexpected browser module request: ${specifier}`);
  });

  const ctx = new Context();
  ctx.provide('uiSession.sessionStatus', {});
  ctx.provide('uiConversation', {
    events: { register: () => () => {} },
    views: { register: () => () => {} },
  });
  let rightExpanded = true;
  const openedResources = [];
  const rightbarFiber = ctx.plugin((provider) => provider.provide('sidebarRight', {
    isExpanded: () => rightExpanded,
    toggleExpanded: () => { rightExpanded = !rightExpanded; },
    openResource: (...args) => { openedResources.push(args); rightExpanded = true; },
  }));
  await rightbarFiber.await();
  ctx.provide('connection', {
    rpc: {
      call: async () => ({ ok: true, value: { ok: true, value: [] } }),
    },
  });
  const dictionaries = new Map();
  ctx.provide('locale', {
    register(namespace, entries) {
      dictionaries.set(namespace, entries);
      return () => dictionaries.delete(namespace);
    },
    bind(namespace) {
      return (key) => dictionaries.get(namespace)?.en?.[key] ?? key;
    },
  });
  ctx.provide('sessions', {
    list: {
      getSnapshot: () => ({ current: undefined, byId: {} }),
      subscribe: () => () => {},
    },
    open() {},
  });
  let workspaceSnapshot = { items: [] };
  const workspaceSubscribers = new Set();
  const nativeWorkspaceList = {
    getSnapshot: () => workspaceSnapshot,
    subscribe(listener) {
      workspaceSubscribers.add(listener);
      return () => workspaceSubscribers.delete(listener);
    },
  };
  ctx.provide('workspaces', {
    list: nativeWorkspaceList,
    create: async () => ({}),
    rename: async () => ({}),
    delete: async () => {},
    insertBefore: async () => {},
    insertSessionBefore: async () => ({}),
    archiveSession: async () => {},
  });
  ctx.provide('uiWorkspace', {
    startSession() {},
    pickDirectory: async () => null,
  });
  ctx.provide('layout', {
    panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
    selectPanel() {},
  });
  const slotsFiber = ctx.plugin(SlotRegistry);
  await slotsFiber.await();
  const rootDisposer = ctx.slots.register(
    {
      name: 'root',
      children: {
        'conversation.session.header.actions': { kind: 'list', scope: 'session' },
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'conversation.session.panel.section': { kind: 'list', scope: 'session' },
        'conversation.session.panel.section.actions': { kind: 'keyed', scope: 'session' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
        'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
      },
    },
    () => null,
  );
  const uiWorkspaceRootHook = {
    hooks: { workspaces: ctx.workspaces.list },
  };
  const uiWorkspaceRootDisposer = ctx.slots.provideRoot(uiWorkspaceRootHook);

  try {
    const clientFiber = ctx.plugin({ inject, apply });
    await assert.doesNotReject(() => clientFiber.await());
    assert.strictEqual(ctx.workspaces.list, nativeWorkspaceList);
    assert.strictEqual(uiWorkspaceRootHook.hooks.workspaces, ctx.workspaces.list);
    assert.equal('set' in ctx.workspaces.list, false);
    workspaceSnapshot = {
      items: [{ workspaceId: 'ws_native', sessionIds: [] }],
    };
    for (const listener of [...workspaceSubscribers]) listener();
    assert.deepEqual(uiWorkspaceRootHook.hooks.workspaces.getSnapshot().items, workspaceSnapshot.items);
    const overlay = ctx.slots.entries('shell.overlay').find((entry) =>
      entry.options.id === 'clutch-dsh-worktree-navigation');
    const injected = overlay.inject();
    assert.strictEqual(injected.dashboardLayout, ctx.layout);
    assert.equal(injected.isRightSidebarExpanded(), true);
    injected.closeRightSidebar();
    assert.equal(rightExpanded, false);
    assert.equal(injected.isRightSidebarExpanded(), false);
    injected.openRightSidebar();
    assert.equal(rightExpanded, true);
    assert.equal(injected.isRightSidebarExpanded(), true);
    injected.closeRightSidebar();
    assert.equal(injected.isRightSidebarExpanded(), false);
    injected.openResource('dsh-resource://file/session/s_virtual/src/index.ts', { line: 7 });
    assert.equal(rightExpanded, true);
    assert.equal(injected.isRightSidebarExpanded(), true);
    assert.deepEqual(openedResources, [
      ['dsh-resource://file/session/s_virtual/src/index.ts', { params: { line: 7 } }],
    ]);
    await rightbarFiber.dispose();
    assert.equal(injected.isRightSidebarExpanded(), false);
    assert.doesNotThrow(() => injected.closeRightSidebar());
    assert.doesNotThrow(() => injected.openRightSidebar());
    assert.equal(injected.openResource('dsh-resource://file/session/s_virtual/README.md'), false);
    injected.syncSessionWorkspaces([{ workspaceId: 'ws_native', sessionId: 's_virtual' }]);
    assert.deepEqual(uiWorkspaceRootHook.hooks.workspaces.getSnapshot().items, [
      { workspaceId: 'ws_native', sessionIds: ['s_virtual'] },
    ]);
    assert.equal(ctx.slots.entries('conversation.session.header.actions').length, 1);
    assert.deepEqual(ctx.slots.entries('conversation.session.header.utilities').map((entry) => entry.options.id).sort(),
      ['clutch-dsh-worktree-dashboard-header']);
    assert.equal(ctx.slots.entries('conversation.session.panel.section').length, 1);
    assert.equal(ctx.slots.entries('conversation.session.panel.section')[0].options.label(), 'Worktree');
    assert.equal(ctx.slots.entries('conversation.session.panel.section.actions').length, 1);
    assert.equal(ctx.slots.entries('sidebar.footer.action').length, 0);
    assert.equal(ctx.slots.entries('settings.section').length, 1);
    assert.equal(ctx.slots.entries('settings.section.icon').length, 1);
    assert.equal(ctx.slots.entries('settings.section.icon')[0].options.id, 'clutch-dsh-worktree');
    assert.equal(ctx.slots.entries('shell.overlay').length, 2);

    await clientFiber.dispose();
    assert.equal(ctx.slots.entries('conversation.session.header.actions').length, 0);
    assert.equal(ctx.slots.entries('conversation.session.header.utilities').length, 0);
    assert.equal(ctx.slots.entries('sidebar.footer.action').length, 0);
    assert.equal(ctx.slots.entries('conversation.session.panel.section').length, 0);
    assert.equal(ctx.slots.entries('conversation.session.panel.section.actions').length, 0);
    assert.equal(ctx.slots.entries('settings.section').length, 0);
    assert.equal(ctx.slots.entries('settings.section.icon').length, 0);
    assert.equal(ctx.slots.entries('shell.overlay').length, 0);
  } finally {
    uiWorkspaceRootDisposer();
    rootDisposer();
    await ctx.fiber.dispose();
  }
});

test('Client fiber disposal aborts an in-flight Worktree Connection call', async () => {
  let signal;
  const fixture = await loadClientEntry({
    rpc: {
      call: (_channel, _endpoint, _payload, requestSignal) => {
        signal = requestSignal;
        return new Promise((_resolve, reject) => {
          requestSignal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      },
    },
  });
  const manager = fixture.registrationsBySlot.get('shell.overlay').options.inject().manager;
  const pending = manager.listWorktrees({ workspaceId: 'ws1' });

  for (const dispose of fixture.disposers.reverse()) dispose();

  assert.equal(signal.aborted, true);
  await assert.rejects(pending);
});

test('injects a separate structural expand-state store alongside view mode', async () => {
  const fixture = await loadClientEntry();
  const overlay = fixture.registrationsBySlot.get('shell.overlay');
  const settings = fixture.registrationsBySlot.get('settings.section');
  const injected = overlay.options.inject();
  const settingsExpandState = settings.component({}).props.expandState;
  const viewStore = overlay.options.store.create();

  assert.equal(typeof injected.expandState.getSnapshot, 'function');
  assert.equal(typeof injected.expandState.subscribe, 'function');
  assert.equal(typeof injected.expandState.actions.toggleWorkspace, 'function');
  assert.equal(typeof injected.expandState.actions.openWorkspaceExclusive, 'function');
  assert.equal(typeof injected.expandState.actions.setAllowMultipleWorkspaces, 'function');
  assert.equal(typeof injected.expandState.actions.toggleMain, 'function');
  assert.equal(typeof injected.expandState.actions.toggleWorktree, 'function');
  assert.equal(typeof injected.expandState.actions.retain, 'function');
  assert.strictEqual(settingsExpandState, injected.expandState);
  assert.equal(injected.expandState.getSnapshot().allowMultipleWorkspaces, undefined);
  settingsExpandState.actions.setAllowMultipleWorkspaces(true);
  assert.equal(injected.expandState.getSnapshot().allowMultipleWorkspaces, true);
  settingsExpandState.actions.setAllowMultipleWorkspaces(false);
  assert.equal(injected.expandState.getSnapshot().allowMultipleWorkspaces, undefined);
  assert.notEqual(injected.expandState, viewStore);

  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('injects a separate browser-local Session order store', async () => {
  const fixture = await loadClientEntry();
  const overlay = fixture.registrationsBySlot.get('shell.overlay');
  const injected = overlay.options.inject();

  assert.equal(typeof injected.sessionOrder.getSnapshot, 'function');
  assert.equal(typeof injected.sessionOrder.subscribe, 'function');
  assert.equal(typeof injected.sessionOrder.actions.reconcile, 'function');
  assert.equal(typeof injected.sessionOrder.actions.setOrder, 'function');
  assert.notEqual(injected.sessionOrder, injected.expandState);

  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('registers "前往 Dashboard" into sessionLogDownload when available', async () => {
  let registeredItem;
  const sessionLogDownload = {
    registerMoreItem: (item) => {
      registeredItem = item;
      return () => {
        registeredItem = undefined;
      };
    },
  };
  const fixture = await loadClientEntry();
  const fakeCtx = {
    ...fixture.fakeContext,
    locale: { getLocale: () => ({ active: 'zh' }), register: () => () => {} },
    inject: (deps, cb) => {
      if (deps.includes('sessionLogDownload')) {
        cb({
          ...fixture.fakeContext,
          sessionLogDownload,
          get: (name) => name === 'sessionLogDownload' ? sessionLogDownload : undefined,
          locale: { getLocale: () => ({ active: 'zh' }) },
          effect: (fn) => fn(),
        });
      }
    },
  };
  fixture.exports.apply(fakeCtx);

  assert.ok(registeredItem !== undefined);
  assert.equal(registeredItem.id, 'clutch-dsh-worktree-dashboard');
  assert.equal(registeredItem.label('session-1'), '前往 Dashboard');

  for (const dispose of fixture.disposers.reverse()) dispose();
});

test('entry wires settled Workspace path changes to sectionResources with one shared read and main Git watch restart', async () => {
  const navReads = [];
  const watchStarts = [];
  const watchStops = [];
  let leaseSeq = 0;
  const leaseById = new Map();
  const fixture = await loadClientEntry({
    sessionListSnapshot: {
      phase: 'ready',
      ids: ['session-current'],
      byId: { 'session-current': { id: 'session-current', blank: false } },
      current: 'session-current',
    },
    workspaceSnapshot: {
      phase: 'ready',
      items: [
        { workspaceId: 'workspace-current', path: '/env-a', title: 'Current', sessionIds: ['session-current'] },
        { workspaceId: 'workspace-other', path: '/other-a', title: 'Other', sessionIds: [] },
      ],
    },
    rpc: {
      call(_channel, endpoint, payload, signal) {
        const input = payload?.args?.input;
        if (endpoint === 'worktreeManager/readWorkspaceNavigation') {
          navReads.push(input.workspaceId);
          return Promise.resolve({
            ok: true,
            value: {
              ok: true,
              value: {
                worktrees: [],
                bindings: [],
                checkout: {
                  workspacePath: '/env-b',
                  gitRootPath: '/env-b',
                  currentHead: { kind: 'branch', name: 'main', commit: 'abc' },
                },
                gitState: { ok: true, value: { currentBranch: 'main' } },
                mainInstructions: '',
              },
            },
          });
        }
        if (endpoint === 'worktreeManager/startGitWatch') {
          const id = `lease-${++leaseSeq}`;
          watchStarts.push([input.workspaceId, input.worktreeId]);
          leaseById.set(id, [input.workspaceId, input.worktreeId]);
          return Promise.resolve({ ok: true, value: { ok: true, value: id } });
        }
        if (endpoint === 'worktreeManager/watchGitChanges') {
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ ok: true, value: { ok: true, value: 0 } }), { once: true });
          });
        }
        if (endpoint === 'worktreeManager/stopGitWatch') {
          watchStops.push(leaseById.get(input.watchId));
          return Promise.resolve({ ok: true, value: { ok: true, value: null } });
        }
        return Promise.resolve({ ok: true, value: { ok: true, value: [] } });
      },
    },
  });
  const flush = async () => {
    await setImmediate();
    await setImmediate();
  };
  await flush();
  const section = fixture.registrationsBySlot.get('conversation.session.panel.section').options.inject();
  const polls = [];
  const releaseWs = section.resources.observeWorkspace('workspace-current', (poll) => {
    polls.push(poll);
    void section.viewReader.read('workspace-current', { current: true });
  });
  const releaseMain = section.resources.observeGit({ workspaceId: 'workspace-current', worktreeId: 'main' });
  const releaseOther = section.resources.observeGit({ workspaceId: 'workspace-other', worktreeId: 'main' });
  await flush();

  navReads.length = 0;
  watchStarts.length = 0;
  watchStops.length = 0;

  fixture.setWorkspaceSnapshot({
    phase: 'pending',
    items: [
      { workspaceId: 'workspace-current', path: '/env-pending', title: 'Current', sessionIds: ['session-current'] },
      { workspaceId: 'workspace-other', path: '/other-a', title: 'Other', sessionIds: [] },
    ],
  });
  await flush();
  assert.deepEqual(polls, []);
  assert.deepEqual(navReads, []);
  assert.deepEqual(watchStarts, []);
  assert.deepEqual(watchStops, []);

  fixture.setWorkspaceSnapshot({
    phase: 'ready',
    items: [
      { workspaceId: 'workspace-current', path: '/env-b', title: 'Current', sessionIds: ['session-current'] },
      { workspaceId: 'workspace-other', path: '/other-a', title: 'Other', sessionIds: [] },
    ],
  });
  await flush();

  assert.deepEqual(polls, [false]);
  assert.deepEqual(navReads, ['workspace-current'], 'context projection and section consumer share one read');
  assert.deepEqual(watchStops, [['workspace-current', 'main']]);
  assert.deepEqual(watchStarts, [['workspace-current', 'main']]);

  releaseWs();
  releaseMain();
  releaseOther();
  for (const dispose of fixture.disposers.reverse()) dispose();
});
