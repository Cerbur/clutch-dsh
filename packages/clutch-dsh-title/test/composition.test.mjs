import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createSession, installSessionSupport, forkSession } from './support/session-context.mjs';
import SessionTitleService from '@deepseek-ai/dsh-session-title';
import { SettingsProvider } from '@deepseek-ai/dsh-settings-legacy';

class MemorySettings extends SettingsProvider {
  writable = true;
  async load() {
    return {};
  }
  async persist() {}
  external(section) {
    this.publish({ 'clutch-dsh-title': section });
  }
}

const titlePlugin = await import('../lib/index.js');
const { mergeFieldValues } = titlePlugin;

const TITLE_CONFIG = {
  fallbackMaxWords: 5,
  fallbackMaxBytes: 80,
  maxTitleBytes: 120,
};
const CREATED_AT = Date.UTC(2026, 8, 3, 16, 0);
const contexts = [];

class RecordingAdapter extends LlmAdapter {
  async resolveModel(provider, model, signal) {
    return {
      ...(await super.resolveModel(provider, model, signal)),
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'low', name: 'Low' },
        ],
      },
    };
  }

  requests = [];
  response = '{"type":"优化","desc":"优化 session title 生成规则"}';
  responseFor = undefined;
  waitFor = undefined;

  async *stream(options) {
    this.requests.push(options);
    await this.waitFor?.(options);
    const response = this.responseFor?.(options) ?? this.response;
    yield { type: 'text-delta', index: 0, text: response };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()));
});

async function settle() {
  await delay(0);
  await delay(0);
}

async function makeContext({
  adapter = new RecordingAdapter(),
  installPlugin = true,
  config = { preset: 'default' },
} = {}) {
  const ctx = new Context();
  contexts.push(ctx);
  await ctx.plugin(LlmRuntime);
  await installSessionSupport(ctx);
  assert.ok(ctx.sessionData, 'session projections require the native SessionData service');
  assert.ok(ctx.sessionProjections, 'the projection registry must activate');
  await ctx.plugin(SessionTitleService, TITLE_CONFIG);
  assert.ok(ctx.sessionTitle, 'the native title service must activate');
  ctx.llm.registerAdapter(['title-route'], adapter);
  if (installPlugin) await ctx.plugin(titlePlugin, config);
  return { ctx, adapter };
}

async function appendSession(ctx, id, prompt, { route = true } = {}) {
  const session = await createSession(ctx, SessionId(id), { meta: { createdAt: CREATED_AT } });
  session.append('turn/start', { turn: 1 });
  const first = session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  );
  if (route) {
    session.append('request/header', {
      header: { config: { provider: 'title-route', model: 'title-model' } },
      reason: 'initial',
    });
  }
  return { session, first };
}

test('apply registers one first-prompt native provider with the stable id', async () => {
  const { ctx } = await makeContext({ installPlugin: false });
  let registered;
  const register = ctx.sessionTitle.register.bind(ctx.sessionTitle);
  ctx.sessionTitle.register = (provider) => {
    registered = provider;
    return register(provider);
  };

  titlePlugin.apply(ctx, { preset: 'default' });

  assert.equal(registered.id, 'clutch-dsh-title');
  assert.equal(registered.automatic, 'first-prompt');
});

test('rejects non-string values from deterministic and extracted fields', () => {
  assert.throws(() => mergeFieldValues({ scope: 1 }, undefined), /scope|string/i);
  assert.throws(() => mergeFieldValues({}, { scope: 1 }), /scope|string/i);
});

test('model without reasoning capability automatically omits reasoning effort and dispatches successfully', async () => {
  const adapter = new RecordingAdapter();
  adapter.resolveModel = LlmAdapter.prototype.resolveModel;
  const { ctx } = await makeContext({ adapter });
  const { session } = await appendSession(ctx, 'auto-no-reasoning', 'Please improve titles');
  await settle();
  assert.equal(adapter.requests.length, 1);
  assert.equal(adapter.requests[0].reasoningEffort, undefined);
  assert.equal(ctx.sessionTitle.get(session).title, '0904|优化|优化 session title 生成规则');
});

test('unsupported explicit reasoning effort uses native fallback without retry', async () => {
  const adapter = new RecordingAdapter();
  adapter.resolveModel = LlmAdapter.prototype.resolveModel;
  const { ctx } = await makeContext({ adapter, installPlugin: false });
  await ctx.plugin(titlePlugin, { reasoningEffort: 'off' });
  const { session } = await appendSession(ctx, 'unsupported-off', 'Please improve titles');
  await settle();
  assert.equal(adapter.requests.length, 0);
  assert.equal(ctx.sessionTitle.get(session).title, 'Please improve titles');
});

test('settings select templates, external corruption falls back, and disabling uses native plain title generation', async () => {
  const { ctx, adapter } = await makeContext({ installPlugin: false });
  await ctx.plugin(MemorySettings);
  ctx.settings.external({ active: 'custom', templates: { custom: 'template: Custom' } });
  await ctx.plugin(titlePlugin, {});
  const { session } = await appendSession(ctx, 'managed-title', 'Please improve templates');
  await settle();
  assert.equal(ctx.sessionTitle.get(session).title, 'Custom');
  ctx.settings.external({ active: 'custom', templates: { custom: 'template: "${missing}"' } });
  await ctx.sessionTitle.refresh(session);
  assert.equal(ctx.sessionTitle.get(session).title, '0904|优化|优化 session title 生成规则');
  adapter.response = 'Native title';
  ctx.settings.external({ enabled: false, active: 'custom', templates: { custom: 'template: [' } });
  await ctx.sessionTitle.refresh(session);
  assert.equal(ctx.sessionTitle.get(session).title, 'Native title');
  assert.match(adapter.requests.at(-1).system, /plain text/);
  assert.equal(adapter.requests.at(-1).maxTokens, 64);
});

test('Cordis reasoning effort survives managed template selection and fallback', async () => {
  for (const reasoningEffort of ['low', null, undefined]) {
    const expectedEffort = reasoningEffort === undefined ? 'off' : (reasoningEffort ?? undefined);
    const { ctx, adapter } = await makeContext({ installPlugin: false });
    await ctx.plugin(MemorySettings);
    await ctx.plugin(titlePlugin, { reasoningEffort });
    const { session } = await appendSession(ctx, 'effort-' + reasoningEffort, 'Improve titles');
    await settle();
    assert.equal(adapter.requests.at(-1).reasoningEffort, expectedEffort);
    ctx.settings.external({ active: 'custom', templates: { custom: 'template: "${desc}"' } });
    adapter.response = '{"desc":"Custom title"}';
    await ctx.sessionTitle.refresh(session);
    assert.equal(ctx.sessionTitle.get(session).title, 'Custom title');
    assert.equal(adapter.requests.at(-1).reasoningEffort, expectedEffort);
    ctx.settings.external({ active: 'missing' });
    adapter.response = '{"type":"优化","desc":"Fallback template"}';
    await ctx.sessionTitle.refresh(session);
    assert.equal(adapter.requests.at(-1).reasoningEffort, expectedEffort);
  }
});

test('invalid managed templates at startup leave provider and repair settings available', async () => {
  const { ctx } = await makeContext({ installPlugin: false });
  await ctx.plugin(MemorySettings);
  ctx.settings.external({ active: 'bad', templates: { bad: 42 } });
  await ctx.plugin(titlePlugin, {});
  const { session } = await appendSession(ctx, 'invalid-startup', 'Fix title');
  await settle();
  assert.equal(ctx.sessionTitle.get(session).title, '0904|优化|优化 session title 生成规则');
  assert.equal(
    ctx.settings.describe().find((item) => item.ns === 'clutch-dsh-title').user.templates.bad,
    42,
  );
});

test('repair budgets survive managed templates and change live through native settings', async () => {
  const { ctx, adapter } = await makeContext({ installPlugin: false });
  await ctx.plugin(MemorySettings);
  adapter.response = '{}';
  await ctx.plugin(titlePlugin, { repairAttempts: 0 });
  const { session } = await appendSession(ctx, 'managed-repair-budget', 'Repair title');
  await settle();
  assert.equal(adapter.requests.length, 1);
  ctx.settings.external({ repairAttempts: 2 });
  await assert.rejects(ctx.sessionTitle.refresh(session), /structured|configured/);
  assert.equal(adapter.requests.length, 4);
  ctx.settings.external({ repairAttempts: 0 });
  await assert.rejects(ctx.sessionTitle.refresh(session), /structured|configured/);
  assert.equal(adapter.requests.length, 5);
});

test('renders the default title from session.createdAt and the first message', async () => {
  const { ctx, adapter } = await makeContext();
  const { session, first } = await appendSession(
    ctx,
    'default-title',
    '请优化 session title 生成规则',
  );
  await settle();

  const title = ctx.sessionTitle.get(session);
  assert.equal(title?.title, '0904|优化|优化 session title 生成规则');
  assert.deepEqual(title?.messageSeqs, [first.seq]);
  assert.deepEqual(title?.source, {
    kind: 'provider',
    provider: 'clutch-dsh-title',
    model: { provider: 'title-route', model: 'title-model' },
  });
  assert.equal(adapter.requests.length, 1);
  assert.equal(session.header.createdAt, CREATED_AT);
});

test('deterministic templates ignore inherited LLM fields without calls or request events', async () => {
  for (const [template, expected] of [
    ['${daytime}|${label}', '0904|固定'],
    ['Literal title', 'Literal title'],
  ]) {
    const { ctx, adapter } = await makeContext({
      config: {
        template,
        fields: { label: { kind: 'literal', value: '固定' } },
      },
    });
    const { session } = await appendSession(ctx, `deterministic-${template}`, 'first prompt');
    await settle();
    assert.equal(ctx.sessionTitle.get(session).title, expected);
    assert.equal(ctx.sessionTitle.get(session).source.kind, 'provider');
    assert.equal(adapter.requests.length, 0);
    assert.equal(
      session.snapshotEvents().filter((e) => e.type === 'session/title-llm-request').length,
      0,
    );
    const withoutRoute = await appendSession(ctx, `no-route-${template}`, 'first prompt', {
      route: false,
    });
    await ctx.sessionTitle.refresh(withoutRoute.session);
    assert.equal(ctx.sessionTitle.get(withoutRoute.session).title, expected);
    assert.equal(adapter.requests.length, 0);
    assert.equal(
      withoutRoute.session.snapshotEvents().filter((e) => e.type === 'session/title-llm-request')
        .length,
      0,
    );
  }
});

test('unused deterministic fields are not resolved but invalid unused definitions still fail validation', async () => {
  const { resolveTitleConfig } = await import('../lib/config.js');
  const { createTitleProvider } = await import('../lib/provider.js');
  const config = resolveTitleConfig({ template: 'Fixed' });
  const provider = createTitleProvider({}, config);
  const result = await provider.generate({
    session: { header: { createdAt: Number.NaN } },
    messages: [{ seq: 7, text: 'first prompt' }],
    signal: new globalThis.AbortController().signal,
  });
  assert.equal(result.title, 'Fixed');
  for (const field of [
    { kind: 'datetime', source: 'session.createdAt', format: 'MMDD', timezone: 'Mars/Olympus' },
    { kind: 'llm-text', instruction: '', maxCharacters: 32 },
    { kind: 'llm-enum', instruction: 'classify', values: [] },
    { kind: 'literal', value: '' },
  ]) {
    assert.throws(() => resolveTitleConfig({ template: 'Fixed', fields: { unused: field } }));
  }
});

test('partial and repeated references render from one extraction without default type output', async () => {
  const adapter = new RecordingAdapter();
  adapter.response = '{"desc":"目标"}';
  const { ctx } = await makeContext({ adapter, config: { template: '${desc}|${desc}' } });
  const { session } = await appendSession(ctx, 'partial-reference', 'first prompt');
  await settle();
  assert.equal(ctx.sessionTitle.get(session).title, '目标|目标');
  assert.equal(adapter.requests.length, 1);
});

test('long first prompt produces a provider title, preserves messages and keeps native tiny-budget fallback', async () => {
  for (const maxInputBytes of [4096, 1]) {
    const { ctx, adapter } = await makeContext({ config: { maxInputBytes } });
    const prompt = '任务开头' + '中文😀"\\\n'.repeat(3000) + '最终要求';
    const { session, first } = await appendSession(ctx, `long-${maxInputBytes}`, prompt);
    await settle();
    assert.equal(
      ctx.sessionTitle.get(session).source.kind,
      maxInputBytes === 1 ? 'fallback' : 'provider',
    );
    assert.equal(adapter.requests.length, maxInputBytes === 1 ? 0 : 1);
    assert.equal(
      session.snapshotEvents().find((e) => e.seq === first.seq).data.content[0].text,
      prompt,
    );
    assert.deepEqual(ctx.sessionTitle.get(session).messageSeqs, [first.seq]);
  }
});

test('automatic and explicit refresh use only the first eligible message', async () => {
  const { ctx, adapter } = await makeContext();
  const { session, first } = await appendSession(ctx, 'first-only', 'first prompt');
  await settle();

  const second = session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: 'second prompt must be ignored' }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  );
  session.append('request/header', {
    header: { config: { provider: 'title-route', model: 'title-model' } },
    reason: 'change',
  });
  await settle();
  assert.equal(adapter.requests.length, 1);

  await ctx.sessionTitle.refresh(session);
  assert.equal(adapter.requests.length, 2);
  for (const request of adapter.requests) {
    const text = request.messages[0].content[0].text;
    assert.match(text, /first prompt/);
    assert.doesNotMatch(text, /second prompt must be ignored/);
  }
  assert.deepEqual(ctx.sessionTitle.get(session)?.messageSeqs, [first.seq]);
  assert.notEqual(first.seq, second.seq);
});

test('falls back through native SessionTitleService when extraction fails', async () => {
  const { ctx, adapter } = await makeContext();
  adapter.response = '{invalid-json}';
  const { session } = await appendSession(ctx, 'invalid-json', 'fallback words remain visible');
  await settle();

  assert.equal(ctx.sessionTitle.get(session)?.source.kind, 'fallback');
  await assert.rejects(ctx.sessionTitle.refresh(session), /JSON|structured extraction/i);
  assert.equal(ctx.sessionTitle.get(session)?.source.kind, 'fallback');
  assert.equal(ctx.sessionTitle.get(session)?.title, 'fallback words remain visible');
});

test('keeps native rename pin semantics and uses refresh as the explicit re-derivation', async () => {
  const { ctx, adapter } = await makeContext();
  const { session } = await appendSession(ctx, 'rename-pin', 'first prompt');
  await settle();
  ctx.sessionTitle.rename(session, 'Pinned by hand');

  session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: 'later prompt' }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  );
  session.append('request/header', {
    header: { config: { provider: 'title-route', model: 'title-model' } },
    reason: 'change',
  });
  await settle();
  assert.equal(adapter.requests.length, 1);
  assert.equal(ctx.sessionTitle.get(session)?.title, 'Pinned by hand');

  await ctx.sessionTitle.refresh(session);
  assert.equal(adapter.requests.length, 2);
  assert.notEqual(ctx.sessionTitle.get(session)?.title, 'Pinned by hand');
  assert.equal(ctx.sessionTitle.get(session)?.source.kind, 'provider');
});

test('rename supersedes an in-flight clipped request and blocks its stale result', async () => {
  const { ctx, adapter } = await makeContext();
  const { session } = await appendSession(
    ctx,
    'clipped-stale',
    '开始' + '中文😀'.repeat(3000) + '结束',
  );
  await settle();
  let release;
  let started;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const dispatched = new Promise((resolve) => {
    started = resolve;
  });
  adapter.waitFor = async () => {
    started();
    await pending;
  };
  const refreshing = ctx.sessionTitle.refresh(session);
  const rejected = assert.rejects(refreshing, /abort|supersed|rename/i);
  await dispatched;
  ctx.sessionTitle.rename(session, 'Pinned during extraction');
  release();
  await rejected;
  assert.equal(ctx.sessionTitle.get(session).title, 'Pinned during extraction');
  assert.equal(ctx.sessionTitle.get(session).source.kind, 'user');
  assert.equal(adapter.requests.length, 2);
  assert.ok(Buffer.byteLength(adapter.requests[1].messages[0].content[0].text) <= 4096);
});

test('keeps createdAt stable across explicit refresh and does not migrate old title events', async () => {
  const { ctx, adapter } = await makeContext();
  const { session } = await appendSession(ctx, 'refresh-stability', 'first prompt');
  await settle();
  const original = ctx.sessionTitle.get(session);
  assert.equal(original?.title, '0904|优化|优化 session title 生成规则');

  await ctx.sessionTitle.refresh(session);

  assert.equal(session.header.createdAt, CREATED_AT);
  assert.equal(adapter.requests.length, 2);
  assert.equal(ctx.sessionTitle.get(session)?.title, original?.title);
  const titleEvents = session.snapshotEvents().filter((event) => event.type === 'session/title');
  assert.ok(titleEvents.length >= 2);
  assert.equal(titleEvents.at(-1).data.title, original?.title);
  assert.equal(titleEvents.filter((event) => event.data.source.kind === 'provider').length, 2);
});

test('inherits native title events across forks', async () => {
  const { ctx } = await makeContext();
  const { session: parent } = await appendSession(ctx, 'fork-parent', 'first prompt');
  await settle();
  parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const child = await forkSession(ctx, parent, SessionId('fork-child'));

  assert.deepEqual(ctx.sessionTitle.get(child), ctx.sessionTitle.get(parent));
  assert.deepEqual(
    child.snapshotEvents().find((event) => event.type === 'session/title'),
    parent.snapshotEvents().find((event) => event.type === 'session/title'),
  );
});

test('prevents a second registered provider through the native single-provider invariant', async () => {
  const { ctx } = await makeContext();

  assert.throws(
    () =>
      ctx.sessionTitle.register({
        id: 'second-provider',
        automatic: 'first-prompt',
        async generate() {
          return { title: 'unexpected', messageSeqs: [] };
        },
      }),
    /provider|registered|only one|one/i,
  );
});

test('keeps concurrent generations isolated by native session snapshots', async () => {
  const adapter = new RecordingAdapter();
  adapter.responseFor = (options) => {
    const prompt = options.messages[0].content[0].text;
    return prompt.includes('session A')
      ? '{"type":"优化","desc":"A title"}'
      : '{"type":"优化","desc":"B title"}';
  };
  const { ctx } = await makeContext({ adapter });
  const a = await appendSession(ctx, 'concurrent-a', 'session A');
  const b = await appendSession(ctx, 'concurrent-b', 'session B');
  await settle();
  adapter.waitFor = async (options) => {
    if (options.messages[0].content[0].text.includes('session A')) await delay(15);
  };

  const results = await Promise.all([
    ctx.sessionTitle.refresh(a.session),
    ctx.sessionTitle.refresh(b.session),
  ]);
  assert.deepEqual(results.map((result) => result?.title).sort(), [
    '0904|优化|A title',
    '0904|优化|B title',
  ]);
  assert.equal(adapter.requests.length, 4);
  const bySession = new Map(adapter.requests.map((request) => [request.sessionId, request]));
  assert.match(bySession.get('concurrent-a').messages[0].content[0].text, /session A/);
  assert.match(bySession.get('concurrent-b').messages[0].content[0].text, /session B/);
  assert.equal(ctx.sessionTitle.get(a.session)?.title, '0904|优化|A title');
  assert.equal(ctx.sessionTitle.get(b.session)?.title, '0904|优化|B title');
});
