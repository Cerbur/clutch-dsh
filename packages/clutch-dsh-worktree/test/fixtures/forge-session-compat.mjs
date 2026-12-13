import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { SessionId, SESSION_FORMAT_VERSION, checkSessionLog } from '@deepseek-ai/dsh-session';
import { Session, pluginRecordOf } from '@deepseek-ai/dsh-session-store';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';

// Only the production import site sees the selected host graph, in a fresh process.
// Fixture helpers delegate to official DSH helpers; no record writer is reimplemented.
const { AbortController } = globalThis;
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'clutch-forge-compat-')));
try {
  const sessionUrl = import.meta.resolve('@deepseek-ai/dsh-session-store');
  const mode = process.argv[2];
  const calls = [];
  const selected = [];
  globalThis.selectedHelpers = selected;
  globalThis.expectedFailure = new Error('store initialization failed');
  const pair = owner => 'import * as official from ' + JSON.stringify(sessionUrl) + ';' +
    'export function appendPluginRecord(...args) { globalThis.selectedHelpers.push(' + JSON.stringify(owner) + '); return official.appendPluginRecord(...args); }' +
    'export const pluginRecordOf = official.pluginRecordOf;';
  let store = pair('store');
  let library = 'export const libraryOnly = true;';
  if (['legacy', 'both', 'partial-store', 'internal-missing', 'evaluation-error', 'broken-entry', 'exports-error'].includes(mode)) library = pair('legacy');
  if (['legacy', 'neither'].includes(mode)) store = undefined;
  if (mode === 'partial-store' || mode === 'unpaired') store = 'export function appendPluginRecord() { throw new Error("must not mix helpers"); }';
  if (mode === 'unpaired' || mode === 'missing-append') library = 'export const pluginRecordOf = () => undefined;';
  if (mode === 'missing-append') store = library;
  if (mode === 'missing-reader') store = 'export const appendPluginRecord = () => {};';
  if (mode === 'neither') library = undefined;
  if (mode === 'internal-missing') store = 'import "@clutch-test/missing-transitive";';
  if (mode === 'evaluation-error') store = 'throw globalThis.expectedFailure;';
  for (const [name, content] of [['dsh-session-store', store], ['dsh-session', library]]) {
    if (content === undefined) continue;
    const dir = path.join(root, 'node_modules', '@deepseek-ai', name);
    await mkdir(dir, { recursive: true });
    const exports = mode === 'exports-error' && name === 'dsh-session-store' ? {} : './index.mjs';
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/' + name, type: 'module', exports }));
    if (mode !== 'broken-entry' || name !== 'dsh-session-store') await writeFile(path.join(dir, 'index.mjs'), content);
  }
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/lib/host/forge-session.js') && ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session'].includes(specifier)) {
      calls.push('resolve:' + specifier);
      return nextResolve(specifier, { ...context, parentURL: pathToFileURL(path.join(root, 'host.mjs')).href });
    }
    return nextResolve(specifier, context);
  } });
  const { initializeForgeSession } = await import('../../lib/host/forge-session.js');
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo, encoding: 'utf8', timeout: 10000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '' },
  }).trim();
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'fixture');
  const baseCommit = git('rev-parse', 'HEAD');
  const checkout = path.join(root, 'checkout');
  git('worktree', 'add', '-b', 'feature/test', checkout);
  const header = { id: SessionId('compat'), version: SESSION_FORMAT_VERSION, createdAt: 0, isSeeded: false, cwd: repo };
  const data = new ArraySessionData(checkSessionLog(header.id, header, [], undefined, 'snapshot'));
  const session = Session.fromData(data, { mode: 'create' });
  const records = () => session.snapshotEvents().map(pluginRecordOf).filter(Boolean);
  let cwd = repo;
  let persisted;
  const services = {
    workingDirectory: { get: () => cwd, async set(_agent, value) {
      assert.equal(records().length, 0, 'directory entry precedes request');
      calls.push('directory'); cwd = value; return cwd;
    } },
    sessions: { async flush() { calls.push('flush'); persisted = records(); return true; } },
  };
  const ctx = { get: name => services[name] };
  const agent = { session, async runMaintenance(work) { calls.push('maintenance:start'); try { await work(new AbortController().signal); } finally { calls.push('maintenance:end'); } } };
  const before = session.snapshotEvents();
  const initialize = () => initializeForgeSession(ctx, agent, { absolutePath: checkout, branch: 'feature/test', baseCommit }, new AbortController().signal, async () => {
    assert.deepEqual(persisted.map(r => r.data.action), ['request', 'created']);
    assert.equal(cwd, checkout); calls.push('bind');
  }, () => calls.push('enter'));
  const failureModes = ['legacy', 'partial-store', 'unpaired', 'missing-append', 'missing-reader', 'neither', 'internal-missing', 'evaluation-error', 'broken-entry', 'exports-error'];
  if (failureModes.includes(mode)) {
    await assert.rejects(initialize, error => {
      if (mode === 'evaluation-error') assert.equal(error, globalThis.expectedFailure);
      else if (mode === 'internal-missing') { assert.equal(error.code, 'ERR_MODULE_NOT_FOUND'); assert.ok(error.message.includes("@clutch-test/missing-transitive")); }
      else if (mode === 'broken-entry') { assert.equal(error.code, 'ERR_MODULE_NOT_FOUND'); assert.match(error.message, /index.mjs/); }
      else if (mode === 'exports-error') assert.equal(error.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
      else {
        assert.ok(error.message.includes('@deepseek-ai/dsh-session-store'));
        if (mode === 'neither' || mode === 'legacy') assert.equal(error.code, 'ERR_MODULE_NOT_FOUND');
        else assert.match(error.message, mode === 'missing-append' ? /appendPluginRecord/ : /pluginRecordOf/);
      }
      return true;
    });
    assert.deepEqual(calls.filter(c => !c.startsWith('resolve:')), [], 'no maintenance, directory, flush, entry callback or binding before capability validation');
    assert.deepEqual(session.snapshotEvents(), before);
    assert.equal(cwd, repo);
    assert.deepEqual(selected, []);
  } else {
    await initialize();
    calls.push('input');
    assert.deepEqual(calls.filter(c => !c.startsWith('resolve:')), ['maintenance:start', 'enter', 'directory', 'flush', 'bind', 'maintenance:end', 'input']);
    assert.deepEqual(selected, ['store', 'store']);
    assert.equal(session.header.cwd, repo);
    assert.deepEqual(records().map(r => r.data.action), ['request', 'created']);
    assert.equal(records()[1].data.worktree.baseCommit, baseCommit);
  }
  assert.ok(!calls.includes('resolve:@deepseek-ai/dsh-session'), 'never fall back to library helpers');
  hooks.deregister();
} finally {
  await rm(root, { recursive: true, force: true });
}
