// Explicit real-package check; run with an isolated installation's package.json.
// Never reads or writes a DSH profile or user Session data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import ts from 'typescript';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';

const { AbortController, structuredClone, console } = globalThis;
const anchor = path.resolve(process.argv[2]);
const layout = process.argv[3];
assert.ok(['npm', 'linked'].includes(layout), 'usage: node forge-session-upstream.mjs /isolated/install/package.json npm|linked');
const requireHost = createRequire(anchor);
const load = name => import(pathToFileURL(requireHost.resolve(name)).href);
const { createRuntimeResolution, evaluatePluginCompatibility } = await load('@deepseek-ai/dsh-app-boot');
// Npm ships the exact resolver source; strip types without editing upstream or
// keeping a test hook installed while DSH's own resolver is under test.
const resolverURL = pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-app-boot/src/profile-resolution/resolver.ts')).href;
const sourceHook = registerHooks({ load(url, context, nextLoad) {
  if (url === resolverURL) return { format: 'module', source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText, shortCircuit: true };
  return nextLoad(url, context);
} });
let installRuntimeInterception;
try { ({ installRuntimeInterception } = await import(resolverURL)); } finally { sourceHook.deregister(); }
const library = await load('@deepseek-ai/dsh-session');
const owner = await load('@deepseek-ai/dsh-session-store');
const { ArraySessionData } = await load('@deepseek-ai/dsh-session-data');
assert.equal(library.pluginRecordOf, undefined);
const runtimeVersion = JSON.parse(await readFile(requireHost.resolve('@deepseek-ai/dsh-session/package.json'), 'utf8')).version;
const source = fileURLToPath(new URL('../../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
assert.equal(evaluatePluginCompatibility(manifest, {}, runtimeVersion), undefined);
assert.ok(evaluatePluginCompatibility(manifest, {}, '0.4.0-rc.0'));
assert.ok(evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.1'));
assert.ok(evaluatePluginCompatibility(manifest, {}, '0.3.0-alpha.4'));
assert.ok(evaluatePluginCompatibility(manifest, {}, '0.2.2-rc.5'));
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'clutch-real-session-')));
let interception;
try {
  const home = path.join(root, 'home');
  const profilesDir = path.join(home, 'profiles');
  const profileDir = path.join(profilesDir, 'web');
  const candidate = path.join(root, 'linked');
  await mkdir(candidate, { recursive: true });
  await cp(path.join(source, 'lib'), path.join(candidate, 'lib'), { recursive: true });
  await writeFile(path.join(candidate, 'package.json'), JSON.stringify(manifest));
  let target;
  if (layout === 'npm') {
    await mkdir(profileDir, { recursive: true });
    await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    // Same package content/layout as registry installation, without publishing or npm pack.
    execFileSync('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--install-links', '--omit=dev', '--prefer-offline', '--no-audit', '--no-fund', candidate], { cwd: profileDir, encoding: 'utf8', timeout: 180000, maxBuffer: 65536 });
    target = path.join(profileDir, 'node_modules', '@cerbur', 'clutch-dsh-worktree');
    assert.equal(await realpath(target), target, 'npm install must copy, not link, the plugin');
    await assert.rejects(readFile(path.join(target, 'node_modules', '@deepseek-ai', 'dsh-session-store', 'package.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-session-store', 'package.json')), { code: 'ENOENT' });
  } else {
    target = source;
  }
  const resolution = await createRuntimeResolution({ installAnchor: anchor, home });
  interception = installRuntimeInterception({ ...resolution, profilesDir, profileDir,
    localPackageNames: [manifest.name], linkedRoots: layout === 'linked' ? [{ name: manifest.name, realPath: target }] : [],
  });
  // The host's real resolver must override the development graph for linked imports.
  const requirePlugin = createRequire(path.join(target, 'package.json'));
  const resolvePlugin = name => import(pathToFileURL(requirePlugin.resolve(name)).href);
  assert.equal(await resolvePlugin('@deepseek-ai/dsh-session'), library);
  assert.equal(await resolvePlugin('@deepseek-ai/dsh-session-store'), owner);
  const { initializeForgeSession } = await import(pathToFileURL(path.join(target, 'lib/host/forge-session.js')).href);
  const repo = path.join(root, 'repo'); await mkdir(repo);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', timeout: 10000, maxBuffer: 65536,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'fixture');
  const baseCommit = git('rev-parse', 'HEAD');
  const checkout = path.join(root, 'checkout'); git('worktree', 'add', '-b', 'feature/real', checkout);
  const id = library.SessionId('real');
  const header = { id, version: library.SESSION_FORMAT_VERSION, createdAt: 0, isSeeded: false, cwd: repo };
  const data = new ArraySessionData(library.checkSessionLog(id, header, [], undefined, 'snapshot'));
  const session = owner.Session.fromData(data, { mode: 'create' });
  const records = () => session.snapshotEvents().map(owner.pluginRecordOf).filter(Boolean);
  const order = [];
  let cwd = repo;
  let durable;
  const services = { workingDirectory: { get: () => cwd, async set(_agent, value) { assert.equal(records().length, 0); order.push('directory'); cwd = value; return value; } },
    sessions: { async flush() { await data.flush(); durable = structuredClone(session.snapshotEvents()); order.push('flush'); return true; } } };
  const agent = { session, async runMaintenance(work) { order.push('maintenance:start'); try { await work(new AbortController().signal); } finally { order.push('maintenance:end'); } } };
  await initializeForgeSession({ get: name => services[name] }, agent, { absolutePath: checkout, branch: 'feature/real', baseCommit }, new AbortController().signal, async () => {
    assert.deepEqual(durable.map(owner.pluginRecordOf).filter(Boolean).map(r => r.data.action), ['request', 'created']);
    order.push('bind');
  });
  order.push('input');
  assert.deepEqual(order, ['maintenance:start', 'directory', 'flush', 'bind', 'maintenance:end', 'input']);
  assert.equal(session.header.cwd, repo);
  assert.equal(cwd, checkout);
  const cold = owner.Session.fromData(new ArraySessionData(library.checkSessionLog(id, header, durable, undefined, 'snapshot')), { mode: 'restore' });
  assert.deepEqual(cold.snapshotEvents().map(owner.pluginRecordOf).filter(Boolean), records());
  console.log(JSON.stringify({ runtimeVersion, layout, records: records().map(r => r.data.action), order, replay: true, compatibility: 'accepted' }));
} finally {
  interception?.dispose();
  await rm(root, { recursive: true, force: true });
}
