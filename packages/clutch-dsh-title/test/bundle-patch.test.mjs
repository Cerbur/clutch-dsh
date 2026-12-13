import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { readFile, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { URL, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import * as yaml from 'js-yaml';
import Include, { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include';
import * as includeModule from '@deepseek-ai/cordis-plugin-include';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createSession, sessionPlugins } from './support/session-context.mjs';
import SessionTitleService from '@deepseek-ai/dsh-session-title';
import * as titlePlugin from '../lib/index.js';

const applyPatch = (...args) => {
  const result = applyEntryPatches(...args);
  return Array.isArray(result) ? result : result.data;
};
const parsePatch = (text) =>
  typeof includeModule.parseEntryYaml === 'function'
    ? includeModule.parseEntryYaml(text)
    : yaml.load(text, { schema: includeModule.entryListSchema });

const patchPath = new URL('../cordis.patch.yml', import.meta.url);
const temporaryRoots = [];
const contexts = [];

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()));
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

test('folds the real package patch into the DSH session-title entry list', async () => {
  const patchText = await readFile(patchPath, 'utf8');
  const patch = parsePatch(patchText);
  const base = [
    {
      id: 'session-title-llm',
      name: '@deepseek-ai/dsh-session-title-first-prompt-llm',
      config: { targetWords: 5 },
    },
  ];

  const warnings = [];
  const composed = applyPatch(base, patch, (...args) => warnings.push(args));

  assert.deepEqual(warnings, []);
  assert.equal(composed.find((entry) => entry.id === 'session-title-llm').disabled, true);
  const titleEntry = composed.find((entry) => entry.id === 'clutch-dsh-title');
  assert.equal(titleEntry.name, '@cerbur/clutch-dsh-title');
  assert.equal(titleEntry.config.preset, 'default');
  assert.equal(yaml.load(titleEntry.config.templates.emoji).fields.desc.maxCharacters, 64);
});

test('does not disable a same-id entry whose package name changed', async () => {
  const patchText = await readFile(patchPath, 'utf8');
  const patch = parsePatch(patchText);
  const warnings = [];
  const composed = applyPatch(
    [
      {
        id: 'session-title-llm',
        name: '@deepseek-ai/dsh-session-title-first-prompt-llm-next',
      },
    ],
    patch,
    (...args) => warnings.push(args),
  );

  assert.equal(composed.find((entry) => entry.id === 'session-title-llm').disabled, undefined);
  assert.ok(warnings.some((args) => args.join(' ').includes('name mismatch')));
});

class LoaderAdapter extends LlmAdapter {
  async resolveModel(provider, model, signal) {
    return {
      ...(await super.resolveModel(provider, model, signal)),
      reasoning: { efforts: [{ id: 'off', name: 'Off' }] },
    };
  }

  requests = [];

  async *stream(options) {
    this.requests.push(options);
    yield { type: 'text-delta', index: 0, text: '{"type":"功能","desc":"Loader title"}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function loadComposition({ includeDefaultProvider = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'clutch-dsh-title-loader-'));
  temporaryRoots.push(root);
  const configPath = join(root, 'cordis.yml');
  const defaultProvider = includeDefaultProvider
    ? [
        "- name: '@deepseek-ai/dsh-session-title-first-prompt-llm'",
        '  config:',
        '    targetWords: 5',
        '    targetCjkCharacters: 10',
        '    maxInputBytes: 1000',
        '    maxOutputTokens: 32',
        '    timeoutMs: 1000',
        "    provider: 'title-route'",
        "    model: 'title-model'",
      ]
    : [];
  await writeFile(
    configPath,
    [
      "- name: '@deepseek-ai/dsh-llm'",
      ...Array.from(sessionPlugins.keys(), (name) => `- name: '${name}'`),
      "- name: '@deepseek-ai/dsh-session-title'",
      '  config:',
      '    fallbackMaxWords: 5',
      '    fallbackMaxBytes: 80',
      '    maxTitleBytes: 120',
      ...defaultProvider,
      "- name: '@cerbur/clutch-dsh-title'",
      '  config:',
      '    preset: default',
      '',
    ].join('\n'),
  );

  const ctx = new Context();
  contexts.push(ctx);
  ctx.baseUrl = `${pathToFileURL(root).href}/`;
  await ctx.plugin(Loader);
  ctx.loader.builtins.include = Include;
  const modules = new Map([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ...sessionPlugins,
    ['@deepseek-ai/dsh-session-title', SessionTitleService],
    [
      '@deepseek-ai/dsh-session-title-first-prompt-llm',
      await import('@deepseek-ai/dsh-session-title-first-prompt-llm'),
    ],
    ['@cerbur/clutch-dsh-title', titlePlugin],
  ]);
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`);
      return modules.get(specifier);
    },
  };
  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  });
  await ctx.loader.await();
  return ctx;
}

test('loads the custom provider through the real DSH Loader composition path', async () => {
  const ctx = await loadComposition();
  const unloaded = [...ctx.loader.entries()]
    .filter((entry) => entry.fiber === undefined && !entry.disabled)
    .map((entry) => entry.options.name);
  assert.deepEqual(unloaded, []);

  const adapter = new LoaderAdapter();
  ctx.llm.registerAdapter(['title-route'], adapter);
  const session = await createSession(ctx, SessionId('loader-title'), {
    meta: { createdAt: Date.UTC(2026, 8, 3, 16, 0) },
  });
  session.append('turn/start', { turn: 1 });
  const message = session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: 'Loader composition prompt' }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  );
  await delay(0);
  session.append('request/header', {
    header: { config: { provider: 'title-route', model: 'title-model' } },
    reason: 'initial',
  });
  await delay(0);

  assert.equal(adapter.requests.length, 1);
  const title = ctx.sessionTitle.get(session);
  assert.deepEqual(title, {
    title: '0904|功能|Loader title',
    messageSeqs: [message.seq],
    source: {
      kind: 'provider',
      provider: 'clutch-dsh-title',
      model: { provider: 'title-route', model: 'title-model' },
    },
    eventSeq: title.eventSeq,
    updatedAt: title.updatedAt,
  });
  assert.equal(typeof title.eventSeq, 'number');
});

test('keeps the native single-provider invariant when the old provider is also enabled', async () => {
  const ctx = await loadComposition({ includeDefaultProvider: true });
  const entries = [...ctx.loader.entries()].filter((entry) =>
    ['@cerbur/clutch-dsh-title', '@deepseek-ai/dsh-session-title-first-prompt-llm'].includes(
      entry.options.name,
    ),
  );
  assert.equal(entries.length, 2);
  assert.equal(entries.filter((entry) => entry.fiber?.state === 2 /* Cordis ACTIVE */).length, 1);
  const failed = entries.find((entry) => entry.fiber?.state === 3 /* Cordis FAILED */);
  assert.ok(failed);
});
