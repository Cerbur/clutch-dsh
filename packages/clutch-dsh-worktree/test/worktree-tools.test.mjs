import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import { createScope } from '@deepseek-ai/dsh-scope';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import {
  PtcToolRegistry,
  jsonSchemaToTs,
  renderToolsSdk,
} from '@deepseek-ai/dsh-tool-registry-ptc';
import Tools, {
  assertSupportedJsonSchema,
  projectToolSchema,
  validateJsonSchemaValue,
} from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry, NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { registerWorktreeTools } from '../lib/tool/index.js';
import { createWorktreeManager } from '../lib/manage/index.js';
import { samePhysicalPath } from '../lib/provider/path-identity.js';
import { WorkspaceShardedSidecarRepository } from '../lib/provider/sidecar/repository.js';
import { readToolSession } from '../lib/tool/index.js';
import { WorktreeToolSettings } from '../lib/host/tool-settings.js';
import { LEGACY_WORKTREE_TOOL_IDS, WORKTREE_TOOL_IDS } from '../lib/contract/tool-settings.js';
import { providerError } from '../lib/provider/types.js';
import { agentRelayMessage, relayMessageId } from '../lib/tool/agent-relay.js';
import { assertPortableTool, discoverToolDeclarations } from './helpers/tool-contract.mjs';

test('delegation catalog avoids transcript polling and schema dialect noise', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const schemas = f.ctx.tools.schemas(f.agent);
  assert.equal(
    schemas.some((tool) => /clutch_(read_session|wait_sessions)/.test(tool.name)),
    false,
  );
  assert.equal(JSON.stringify(schemas).includes('$schema'), false);
});

test('issue #8: registered dispatch has an object root and rejects invalid targets before effects', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const tool = f.ctx.tools.get('clutch_span_worktree', f.agent);
  assert.equal(tool.parameters.type, 'object');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.required, ['prompt']);
  assert.equal(tool.parameters.oneOf, undefined);
  assert.equal(tool.parameters.anyOf, undefined);
  for (const args of [
    {}, { prompt: 'Task' },
    { worktreeId: 'wt', name: 'branch', prompt: 'Task' },
    { worktreeId: '', prompt: 'Task' },
    { name: '   ', prompt: 'Task' },
    { worktreeId: null, prompt: 'Task' },
    { name: null, prompt: 'Task' },
    { worktreeId: undefined, name: undefined, prompt: 'Task' },
    { worktreeId: 'wt', prompt: '' },
    { name: 'branch', prompt: '   ' },
    { worktreeId: 'wt', prompt: 'Task', extra: true },
  ]) {
    await assert.rejects(tool.execute(args, { agent: f.agent, signal: f.signal }), /INVALID_ARGUMENTS/);
    assert.deepEqual(f.calls, [], JSON.stringify(args));
  }
});

test('dispatch optional undefined keys do not change target selection or exact prompt', async (t) => {
  for (const target of [{ worktreeId: 'wt', name: undefined }, { worktreeId: undefined, name: 'feature/target' }]) {
    const f = await fixture(t);
    await f.enable();
    await f.run('clutch_new_worktree', { name: 'feature/target' });
    const result = await f.ctx.tools.get('clutch_span_worktree', f.agent).execute(
      { ...target, prompt: '  Exact task\n', model: undefined, title: undefined },
      { agent: f.agent, signal: f.signal },
    );
    assert.equal(result.status, 'dispatched');
    assert.equal(f.calls.find(([kind]) => kind === 'prompt')[1].content[0].text, '  Exact task\n');
  }
});

test('native transport rejects explicit undefined before calling the plugin', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const result = await f.ctx.tools.execute({ name: 'clutch_span_worktree', arguments: { worktreeId: 'wt', name: undefined, prompt: 'Task' }, agent: f.agent, callId: 'undefined-input', signal: f.signal });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /losslessly JSON-serializable/);
  assert.deepEqual(f.calls, []);
});

test('approved strict optional nulls mean omission, not null business values', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const created = await f.run('clutch_new_worktree', { name: 'feature/nulls', baseBranch: null, instructions: null });
  const dispatched = await f.run('clutch_span_worktree', {
    worktreeId: created.worktreeId, name: null, prompt: 'Task', title: null,
    model: { provider: 'provider', model: 'model', reasoningEffort: null },
  });
  assert.equal(dispatched.status, 'dispatched');
  assert.deepEqual(dispatched.model, { provider: 'provider', model: 'model' });
  assert.equal(f.calls.some(([kind]) => kind === 'rename'), false);
  const sent = await f.run('clutch_send_message', { sessionId: dispatched.sessionId, prompt: 'Next', mode: null, requestId: null });
  assert.equal(sent.mode, 'queue');
  const child = f.childAgents.get(dispatched.sessionId);
  const report = await f.run('clutch_report_result', { status: 'completed', summary: 'Done', evidence: null, requestId: null }, child);
  assert.equal(report.status, 'admitted');
});

test('multi-model placeholder failures remain rejected and expose omission recovery', async (t) => {
  const f = await delegatedFixture(t);
  const cases = [
    ['clutch_list_worktrees', { workspaceId: '' }],
    ['clutch_list_worktrees', { workspaceId: 'null' }],
    ['clutch_list_models', { provider: '' }],
    ['clutch_list_models', { provider: 'null' }],
    ['clutch_list_sessions', { workspaceId: '', worktreeId: '' }],
    ['clutch_span_worktree', { worktreeId: 'wt', prompt: 'Task', name: '', model: { provider: '', model: '', reasoningEffort: '' } }],
    ['clutch_send_message', { sessionId: 'child', prompt: 'QUEUE', mode: 'queue', requestId: '' }],
    ['clutch_send_message', { sessionId: 'child', prompt: 'STEER', mode: 'steer', requestId: '' }],
  ];
  for (const [name, args] of cases) {
    const before = f.calls.length;
    const result = await f.ctx.tools.execute({ name, arguments: args, agent: f.agent, callId: name, signal: f.signal });
    assert.equal(result.isError, true, JSON.stringify(args));
    const message = JSON.stringify(result.content);
    assert.match(message, /[Oo]mit optional fields/);
    assert.match(message, /JSON null/);
    assert.equal(f.calls.length, before, 'rejected input must not create or deliver');
  }
  for (const tool of f.ctx.tools.schemas(f.agent)) {
    assert.match(tool.parameters.description, /[Oo]mit optional fields/);
    assert.match(tool.parameters.description, /JSON null/);
  }
  assert.equal((await f.run('clutch_list_worktrees', {})).worktrees.length, 1);
  await f.run('clutch_list_models', {});
  await f.run('clutch_list_sessions', {});
  const span = await f.run('clutch_span_worktree', { worktreeId: 'wt', prompt: 'Task', model: null, name: null });
  assert.equal(span.status, 'dispatched');
  for (const mode of ['queue', 'steer']) {
    const sent = await f.run('clutch_send_message', { sessionId: 'child', prompt: mode, mode, requestId: null });
    assert.equal(sent.status, 'admitted');
    assert.equal(sent.mode, mode);
  }
});

test('first report with invented retry id explains omission and preserves its report budget', async (t) => {
  const f = await delegatedFixture(t);
  const args = { status: 'completed', summary: 'QA019-LUNA6-CROSS-OK', evidence: 'Completed as requested.' };
  const before = f.calls.length;
  await assert.rejects(f.reportTool.execute(
    { ...args, requestId: 'QA019-LUNA6-CROSS' },
    { agent: f.child, signal: f.signal },
  ), (error) => {
    assert.match(error.message, /REPORT_RETRY_REQUIRED/);
    assert.match(error.message, /Correction:.*[Oo]mit requestId/);
    assert.match(error.message, /before.*admission/);
    return true;
  });
  assert.equal(f.calls.length, before, 'invalid first report must not deliver');
  assert.equal((await f.run('clutch_report_result', args, f.child)).status, 'admitted');
  assert.equal(f.calls.length, before + 1, 'corrected first report delivers exactly once');
  await assert.rejects(f.reportTool.execute(args, { agent: f.child, signal: f.signal }), /REPORT_TASK_CLOSED/);
});

test('native PTC SDK exposes concrete arguments for all thirteen Worktree tools', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const created = await f.run('clutch_new_worktree', { name: 'feature/sdk' });
  const dispatched = await f.run('clutch_span_worktree', {
    worktreeId: created.worktreeId,
    prompt: 'Task',
  });
  const child = f.childAgents.get(dispatched.sessionId);
  assert.deepEqual(f.ctx.tools.schemas(child).map((tool) => tool.name), ['clutch_report_result']);
  await f.enable('', child);
  const legacySchemas = f.ctx.tools.schemas(child).map((schema) => ({
    ...schema,
    output: f.ctx.tools.get(schema.name, child).output.schema,
  }));
  const fresh = await fixture(t, { legacy: false });
  await fresh.enable();
  const newSchemas = fresh.ctx.tools.schemas(fresh.agent).map((schema) => ({
    ...schema,
    output: fresh.ctx.tools.get(schema.name, fresh.agent).output.schema,
  }));
  const schemas = [...newSchemas, ...legacySchemas];
  const declarations = await discoverToolDeclarations();
  assert.deepEqual(schemas.map((tool) => tool.name).sort(), declarations.map((tool) => tool.name).sort(), 'every discovered tool, including new tools and conditional reporting, must be registered and checked');
  for (const schema of schemas) {
    assertPortableTool(schema);
    assert.deepEqual(schema.parameters, declarations.find((tool) => tool.name === schema.name).parameters);
    assertSupportedJsonSchema(schema.parameters);
    assertSupportedJsonSchema(schema.output);
    assert.doesNotMatch(jsonSchemaToTs(schema.parameters), /\bunknown\b/);
  }
  const sdk = renderToolsSdk(schemas);
  assert.doesNotMatch(sdk, /clutch_\w+: unknown;/);
  const newSpawn = jsonSchemaToTs(
    schemas.find((schema) => schema.name === 'clutch_worktree_spawn').parameters,
  );
  assert.match(newSpawn, /worktreeId: string;/);
  assert.match(newSpawn, /prompt: string;/);
  assert.match(newSpawn, /model\?: \{/);
  const newSend = jsonSchemaToTs(
    schemas.find((schema) => schema.name === 'clutch_worktree_send').parameters,
  );
  assert.match(newSend, /sessionId: string;/);
  assert.match(newSend, /prompt: string;/);
  assert.match(newSend, /mode\?: "queue" \| "steer";/);
  const report = schemas.find((schema) => schema.name === 'clutch_report_result');
  const args = jsonSchemaToTs(report.parameters);
  assert.match(args, /status: "completed" \| "blocked" \| "failed";/);
  assert.match(args, /summary: string;/);
  assert.match(args, /evidence\?: string;/);
  assert.match(args, /requestId\?: string;/);
  const send = jsonSchemaToTs(
    schemas.find((schema) => schema.name === 'clutch_send_message').parameters,
  );
  assert.match(send, /sessionId: string;/);
  assert.match(send, /prompt: string;/);
  assert.match(send, /mode\?: "queue" \| "steer";/);
  const span = jsonSchemaToTs(
    schemas.find((schema) => schema.name === 'clutch_span_worktree').parameters,
  );
  assert.match(span, /worktreeId\?: string;/);
  assert.match(span, /name\?: string;/);
  assert.match(span, /prompt: string;/);
  assert.match(span, /model\?: \{/);
  assert.match(args, /2,?000/);
  const omittedStatus = { summary: 'Implemented', evidence: 'node verification passed' };
  assert.notEqual(validateJsonSchemaValue(report.parameters, omittedStatus).length, 0);
  const before = f.calls.length;
  await assert.rejects(
    f.ctx.tools
      .get('clutch_report_result', child)
      .execute(omittedStatus, { agent: child, signal: f.signal }),
    /INVALID_ARGUMENTS.*status/,
  );
  assert.equal(f.calls.length, before);
});

test('dispatch, continuation and reports derive relay sender from the actual calling Agent', async (t) => {
  const f = await delegatedFixture(t);
  const dispatched = f.relayInputs.get(f.span.requestId);
  assert.equal(dispatched.sender, f.agent);
  const continued = await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Follow-up', mode: 'steer' });
  assert.equal(f.relayInputs.get(continued.requestId).sender, f.agent);
  assert.equal(f.relayInputs.get(continued.requestId).mode, 'steer');
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.agent).execute(
    { sessionId: 'child', prompt: 'Follow-up', senderSessionId: 'forged' }, { agent: f.agent, signal: f.signal }), /INVALID_ARGUMENTS/);
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.agent).execute(
    { sessionId: 'child', prompt: 'Follow-up', requestId: continued.requestId, mode: 'queue' }, { agent: f.agent, signal: f.signal }), /DELEGATION_RETRY_MISMATCH/);
  const report = await f.run('clutch_report_result', { status: 'completed', summary: 'Verified' }, f.child);
  assert.equal(f.relayInputs.get(report.requestId).sender, f.child);
  assert.equal(f.relayInputs.get(report.requestId).sessionId, f.agent.session.id);
  assert.equal(f.relayInputs.get(report.requestId).mode, 'queue');
});

test('all registered validators reject unknown, mistyped and missing required inputs without effects', async (t) => {
  const f = await delegatedFixture(t);
  await f.enable('', f.child);
  const fresh = await fixture(t, { legacy: false });
  await fresh.enable();
  const examples = {
    clutch_worktree_create: { name: 'feature/valid' },
    clutch_worktree_list: {},
    clutch_worktree_spawn: { worktreeId: 'wt', prompt: 'Task' },
    clutch_worktree_models: {},
    clutch_worktree_sessions: {},
    clutch_worktree_send: { sessionId: 'other', prompt: 'Follow-up' },
    clutch_new_worktree: { name: 'feature/valid' },
    clutch_list_worktrees: {},
    clutch_span_worktree: { worktreeId: 'wt', prompt: 'Task' },
    clutch_list_models: {},
    clutch_list_sessions: {},
    clutch_send_message: { sessionId: 'caller', prompt: 'Follow-up' },
    clutch_report_result: { status: 'completed', summary: 'Verified outcome' },
  };
  for (const [host, owner] of [[fresh, fresh.agent], [f, f.child]]) {
    for (const schema of host.ctx.tools.schemas(owner)) {
      assert.ok(Object.hasOwn(examples, schema.name), schema.name + ': add validator examples for a new tool');
      const definition = host.ctx.tools.get(schema.name, owner);
      const valid = examples[schema.name];
      const invalid = [null, [], { ...valid, unknownField: null }, { ...valid, ...JSON.parse('{"__proto__":null}') }];
      for (const key of schema.parameters.required ?? []) {
        const missing = { ...valid };
        delete missing[key];
        invalid.push(missing, { ...valid, [key]: null });
      }
      for (const [key, field] of Object.entries(schema.parameters.properties))
        invalid.push({ ...valid, [key]: field.type === 'array' ? {} : [] });
      for (const args of invalid) {
        const before = host.calls.length;
        await assert.rejects(definition.execute(args, { agent: owner, signal: host.signal }), /INVALID_ARGUMENTS/, schema.name + ': ' + JSON.stringify(args));
        assert.equal(host.calls.length, before, schema.name + ': invalid input must not have effects');
      }
    }
  }
});

test('every discovered tool accepts a valid call with omitted and null optional fields', async (t) => {
  const examples = {
    clutch_worktree_create: { name: 'feature/positive' },
    clutch_worktree_list: {},
    clutch_worktree_spawn: { worktreeId: 'wt', prompt: 'Task' },
    clutch_worktree_models: {},
    clutch_worktree_sessions: {},
    clutch_worktree_send: { sessionId: 'child', prompt: 'Next task' },
    clutch_new_worktree: { name: 'feature/positive' },
    clutch_list_worktrees: {},
    clutch_span_worktree: { worktreeId: 'wt', prompt: 'Task' },
    clutch_list_models: {},
    clutch_list_sessions: {},
    clutch_send_message: { sessionId: 'child', prompt: 'Next task' },
    clutch_report_result: { status: 'completed', summary: 'Verified outcome' },
  };
  for (const declared of await discoverToolDeclarations()) {
    assert.ok(Object.hasOwn(examples, declared.name), declared.name + ': add positive cases');
    const isNew = WORKTREE_TOOL_IDS.includes(declared.name);
    for (const nulls of [false, true]) {
      let host;
      let owner;
      if (isNew) {
        host = await fixture(t, { legacy: false });
        await host.enable();
        await host.run('clutch_worktree_create', { name: 'feature/base' });
        await host.run('clutch_worktree_spawn', { worktreeId: 'wt', prompt: 'Start' });
        owner = host.agent;
      } else {
        host = await delegatedFixture(t);
        owner = declared.name === 'clutch_report_result' ? host.child : host.agent;
      }
      const args = { ...examples[declared.name] };
      if (nulls) for (const key of Object.keys(declared.parameters.properties)) {
        if (!Object.hasOwn(args, key) && !(declared.parameters.required ?? []).includes(key)) args[key] = null;
      }
      await host.run(declared.name, args, owner);
    }
  }
});

test('registered input boundaries preserve lengths, defaults, nested closure and target errors', async (t) => {
  const f = await delegatedFixture(t);
  const span = f.ctx.tools.get('clutch_span_worktree', f.agent);
  const before = f.calls.length;
  for (const args of [
    { worktreeId: 'wt', prompt: 'Task', title: 'x'.repeat(201) },
    { worktreeId: 'wt', prompt: 'Task', title: '😀'.repeat(100) + 'a' },
    { worktreeId: 'wt', prompt: 'Task', model: { provider: 'provider', model: 'model', extra: null } },
    { worktreeId: 'wt', prompt: 'Task', model: { provider: null, model: 'model' } },
    { worktreeId: 'wt', prompt: 'Task', model: { provider: 'provider', model: 'model', reasoningEffort: '' } },
    { worktreeId: null, name: null, prompt: 'Task' },
    { worktreeId: ' ', name: 'feature/valid', prompt: 'Task' },
  ]) await assert.rejects(span.execute(args, { agent: f.agent, signal: f.signal }), /INVALID_ARGUMENTS/);
  for (const [name, args] of [
    ['clutch_new_worktree', { name: 'feature/valid', instructions: 'x'.repeat(32001) }],
    ['clutch_new_worktree', { name: 'feature/valid', instructions: '😀'.repeat(16000) + 'a' }],
    ['clutch_send_message', { sessionId: 'child', prompt: 'Task', mode: 'interrupt' }],
    ['clutch_send_message', { sessionId: 'child', prompt: 'Task', requestId: 'x'.repeat(201) }],
    ['clutch_send_message', { sessionId: 'child', prompt: 'Task', requestId: '😀'.repeat(100) + 'a' }],
    ['clutch_report_result', { status: 'done', summary: 'Outcome' }],
    ['clutch_report_result', { status: 'completed', summary: ' ' }],
    ['clutch_report_result', { status: 'completed', summary: 'x'.repeat(2001) }],
    ['clutch_report_result', { status: 'completed', summary: '😀'.repeat(1000) + 'a' }],
    ['clutch_report_result', { status: 'completed', summary: 'Outcome', evidence: '' }],
    ['clutch_report_result', { status: 'completed', summary: 'Outcome', evidence: 'x'.repeat(2001) }],
    ['clutch_report_result', { status: 'completed', summary: 'Outcome', evidence: '😀'.repeat(1000) + 'a' }],
    ['clutch_report_result', { status: 'completed', summary: 'Outcome', requestId: 'x'.repeat(201) }],
    ['clutch_report_result', { status: 'completed', summary: 'Outcome', requestId: '😀'.repeat(100) + 'a' }],
  ]) {
    const owner = name === 'clutch_report_result' ? f.child : f.agent;
    await assert.rejects(f.ctx.tools.get(name, owner).execute(args, { agent: owner, signal: f.signal }), /INVALID_ARGUMENTS/);
  }
  assert.equal(f.calls.length, before);
  const created = await f.run('clutch_new_worktree', { name: 'feature/boundary', instructions: 'x'.repeat(32000) });
  assert.equal(created.instructionsSaved, true);
  const dispatched = await f.run('clutch_span_worktree', { name: 'feature/boundary', worktreeId: null, prompt: 'Task', title: 'x'.repeat(200), model: null });
  assert.equal(dispatched.status, 'dispatched');
  const child = f.childAgents.get(dispatched.sessionId);
  assert.equal((await f.run('clutch_report_result', { status: 'completed', summary: 'x'.repeat(2000), evidence: 'x'.repeat(2000) }, child)).status, 'admitted');
});

test('actual DSH pi-ai strict adaptation preserves every registered tool and executes nullable omission', async (t) => {
  const anchor = process.env.DSH_SCHEMA_ADAPTER_ANCHOR;
  if (!anchor) return t.skip('External DSH pi-ai is not a package dependency; set DSH_SCHEMA_ADAPTER_ANCHOR to its package.json to exercise the real adapter.');
  // pi-ai exports only an import condition; createRequire.resolve cannot select it.
  // Resolve the actual dependency from the supplied DSH package, not a copied converter.
  const api = path.join(path.dirname(path.resolve(anchor)), 'node_modules/@earendil-works/pi-ai/dist/api');
  const { makeStrictJsonSchema } = await import(pathToFileURL(path.join(api, 'constrained-sampling.js')).href);
  const { convertResponsesTools } = await import(pathToFileURL(path.join(api, 'openai-responses-shared.js')).href);
  const f = await delegatedFixture(t);
  await f.enable('', f.child);
  const fresh = await fixture(t, { legacy: false });
  await fresh.enable();
  const schemas = [...fresh.ctx.tools.schemas(fresh.agent), ...f.ctx.tools.schemas(f.child)];
  const original = globalThis.structuredClone(schemas);
  const wire = convertResponsesTools(schemas, { strict: true, supportsStrictMode: true });
  assert.equal(wire.length, schemas.length);
  function checkStrict(source, adapted) {
    if (source.type === 'object') {
      assert.equal(adapted.additionalProperties, false);
      assert.deepEqual(adapted.required, Object.keys(source.properties));
      for (const [key, child] of Object.entries(source.properties)) {
        const field = adapted.properties[key];
        if (!(source.required ?? []).includes(key)) {
          assert.equal(field.anyOf.length, 2);
          assert.deepEqual(field.anyOf[1], { type: 'null' });
          checkStrict(child, field.anyOf[0]);
        } else checkStrict(child, field);
      }
    } else if (source.type === 'array') checkStrict(source.items, adapted.items);
    else assert.equal(adapted.type, source.type);
  }
  for (const schema of schemas) {
    const projected = wire.find((tool) => tool.name === schema.name);
    assert.equal(projected.strict, true);
    assert.deepEqual(projected.parameters, makeStrictJsonSchema(schema.parameters));
    checkStrict(schema.parameters, projected.parameters);
  }
  assert.deepEqual(schemas, original, 'strict conversion must not mutate native schemas or SDK semantics');
  const span = schemas.find((tool) => tool.name === 'clutch_span_worktree');
  assert.throws(() => makeStrictJsonSchema({ oneOf: [span.parameters, span.parameters] }), /oneOf/);
  assert.throws(() => makeStrictJsonSchema({ type: 'object', properties: { nested: { oneOf: [span.parameters] } } }), /oneOf/);
  const args = { prompt: 'Strict task', worktreeId: 'wt' };
  for (const key of Object.keys(span.parameters.properties)) if (!(key in args)) args[key] = null;
  assert.equal((await f.run(span.name, args)).status, 'dispatched');
  assert.deepEqual(convertResponsesTools(schemas, { strict: false }).map((tool) => tool.parameters), schemas.map((tool) => tool.parameters));
  const explicitNonStrict = convertResponsesTools(schemas, { supportsStrictMode: true });
  assert.ok(explicitNonStrict.every((tool) => tool.strict === false));
  assert.deepEqual(explicitNonStrict.map((tool) => tool.parameters), schemas.map((tool) => tool.parameters));
  const report = explicitNonStrict.find((tool) => tool.name === 'clutch_report_result');
  assert.ok(!report.parameters.required.includes('requestId'), 'native Responses compat preserves first-report omission');
  const omittedStrict = convertResponsesTools(schemas, { supportsStrictMode: false });
  assert.ok(omittedStrict.every((tool) => !Object.hasOwn(tool, 'strict')), 'unsupported endpoints receive no strict flag');
});

test('a legacy history observation failure does not hide healthy Sessions', async (t) => {
  const f = await fixture(t, {
    sessions: {
      snapshot: async (id) => {
        if (id === 'legacy')
          throw new Error('format v0 contains unknown historical event type discuss/mode');
        return { events: [], running: false, values: { title: 'Healthy' } };
      },
    },
  });
  f.headers.set('legacy', { sessionId: 'legacy', workspaceId: 'ws', cwd: '/project' });
  await f.enable();
  const result = await f.run('clutch_list_sessions', {});
  assert.equal(result.sessions.find((item) => item.sessionId === 'caller').title, 'Healthy');
  const broken = result.sessions.find((item) => item.sessionId === 'legacy');
  assert.equal(broken.status, 'unavailable');
  assert.match(broken.diagnostic, /discuss\/mode/);
});

test('malformed calls explain the mistake and show a correct invocation', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const result = await f.ctx.tools.execute({
    name: 'clutch_span_worktree',
    arguments: {},
    agent: f.agent,
    callId: 'bad',
    signal: f.signal,
  });
  assert.equal(result.isError, true);
  const text = JSON.stringify(result.content);
  assert.match(text, /INVALID_ARGUMENTS/);
  assert.match(text, /worktreeId/);
  assert.match(text, /prompt/);
  assert.match(text, /Example/);
  assert.deepEqual(f.calls, []);
});

async function fixture(t, overrides = {}) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('sessionProjections', { register: () => ({ stateOf: () => ({}), dispose: () => {} }) });
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(Tools, {});
  let ptc;
  if (overrides.toolMode === 'ptc') {
    ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'script' });
    ptc = new PtcToolRegistry(ctx, { name: 'run_code', config: {}, host: 'bound' });
    ptc.mountRoot();
  } else {
    ctx.tools.setRoot(new NativeToolRegistry());
  }
  await ctx.plugin(Commands);
  const liveAgents = new Map();
  ctx.provide('agents', {
    list: () => [...liveAgents.values()],
    get: (id) => liveAgents.get(id),
  });
  const nativeExecute = ctx.tools.execute.bind(ctx.tools);
  ctx.tools.execute = async (input) => {
    if (Array.isArray(input?.calls)) return nativeExecute(input);
    const batch = await nativeExecute({
      calls: [{
        type: 'tool-call',
        id: input.callId ?? 'tool-1',
        name: input.name,
        arguments: input.arguments,
      }],
      agent: input.agent,
      signal: input.signal,
    });
    return batch.results[0].result;
  };
  ctx.tools.schemas = (scope) => {
    if (!ptc) {
      return ctx.tools.getAll(scope).map((definition) => projectToolSchema(definition, false));
    }
    const toolStep = ToolStep.capture(ctx.tools, scope);
    return [...toolStep.declarations, ...ptc.bindings(scope, toolStep)]
      .map((definition) => projectToolSchema(definition, false));
  };
  const nativeAssemble = ctx.systemPrompt.assemble.bind(ctx.systemPrompt);
  ctx.systemPrompt.assemble = async (context) => {
    const owner = context?.agent ?? context?.scope;
    const isAgent = owner !== null && typeof owner === 'object' && 'session' in owner;
    const result = isAgent && context?.toolStep === undefined
      ? await nativeAssemble({ ...context, toolStep: ToolStep.capture(ctx.tools, owner) })
      : await nativeAssemble(context);
    const { systemUpdates: _systemUpdates, ...presentation } = result;
    void _systemUpdates;
    return presentation;
  };
  const calls = [];
  const records = [];
  const bindings = [];
  const snapshots = new Map();
  const subscriptions = new Set();
  const selectedModel = { provider: 'provider', model: 'model', reasoningEffort: 'high' };
  const headers = new Map([
    ['caller', { sessionId: 'caller', workspaceId: 'ws', cwd: '/project' }],
  ]);
  const dsh = {
    getSession: async (id) => headers.get(id),
    getWorkspace: async (id) =>
      id === 'ws' ? { workspaceId: 'ws', rootPath: '/project' } : undefined,
    listSessions: async () => [...headers.values()],
    listWorkspaces: async () => [{ workspaceId: 'ws', rootPath: '/project' }],
    ...overrides.dsh,
  };
  const manager = {
    listBindings: async () => bindings,
    resolveRuntimeCwd: async ({ sessionId }) => {
      const binding = bindings.find((item) => item.sessionId === sessionId);
      return (
        records.find((record) => record.worktreeId === binding?.worktreeId)?.absolutePath ??
        '/project'
      );
    },
    listBranches: async () => [{ name: 'main', isCurrent: true, checkedOut: true }],
    listWorktrees: async () => records,
    readSessionHead: async () => 'a'.repeat(40),
    async createWorktreeAtCommit(input) {
      const record = await this.createWorktree({
        workspaceId: input.workspaceId,
        branch: input.baseBranch ?? `${input.baseCommit}^{commit}`,
        baseCommit: input.baseCommit,
        newBranch: input.newBranch,
      });
      if (input.baseBranch === undefined) delete record.baseBranch;
      return record;
    },
    async createWorktree(input) {
      calls.push(['create-worktree', input]);
      const record = {
        workspaceId: 'ws',
        worktreeId: 'wt',
        branch: input.newBranch,
        absolutePath: '/worktree',
        status: 'active',
        health: 'ready',
        baseBranch: input.branch,
        baseCommit: 'a'.repeat(40),
      };
      records.push(record);
      return record;
    },
    async updateWorktreeInstructions(input) {
      calls.push(['instructions', input]);
      return input.instructions;
    },
    async bindSession(input) {
      calls.push(['bind', input]);
      if (!bindings.some((item) => item.sessionId === input.sessionId))
        bindings.push({ ...input, status: 'active' });
      return { ...input, status: 'active' };
    },
    ...overrides.manager,
  };
  const childAgents = new Map();
  const sessions = {
    async resolveAgent(id) {
      if (id === agent.session.id) return agent;
      if (id === other.session.id) return other;
      if (!childAgents.has(id)) {
        const child = { id, session: { id } };
        child.ctx = createScope(ctx, child).ctx;
        childAgents.set(id, child);
        liveAgents.set(id, child);
        await ctx.parallel('agent/created', { agent: child, signal });
      }
      return childAgents.get(id);
    },
    currentModel: async () => selectedModel,
    validateModel: async (value) => value,
    modelCatalog: async () => ({
      default: { provider: 'provider', model: 'default' },
      groups: [
        {
          id: 'provider',
          name: 'Provider',
          models: [
            { id: 'model', name: 'Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
          ],
        },
      ],
      failures: [],
    }),
    async configureModel(sessionId, model) {
      calls.push(['model', sessionId, model]);
    },
    async rename(input) {
      calls.push(['rename', input]);
    },
    snapshot: async (id) => snapshots.get(id) ?? { events: [], running: false, values: {} },
    subscribe(ids, changed) {
      const subscription = { ids, changed };
      subscriptions.add(subscription);
      return () => subscriptions.delete(subscription);
    },
    async create(input) {
      calls.push(['create-session', input]);
      headers.set('child', { sessionId: 'child', cwd: input.cwd });
      return { sessionId: 'child' };
    },
    async prompt(input, signal) {
      calls.push(['prompt', input, signal]);
      return { accepted: true };
    },
    ...overrides.sessions,
  };
  const nativePrompt = sessions.prompt.bind(sessions);
  const relayInputs = new Map();
  const admit = async (input, signal, sender) => {
    const result = await nativePrompt(input, signal);
    if (!overrides.deferConsumption) {
      ctx.emit('session/event', { id: input.sessionId }, { type: 'turn/start', data: { turn: 1 } });
      ctx.emit('session/event', { id: input.sessionId }, {
        type: 'user/message', surfaceOp: 'append',
        data: sender ? agentRelayMessage({ ...input, sender }) : { source: { kind: 'user', rpcId: input.requestId }, content: input.content },
      });
    }
    return result;
  };
  sessions.prompt = (input, signal) => admit(input, signal);
  sessions.sendAgentMessage = ({ sender, ...input }, signal) => {
    relayInputs.set(input.requestId, { ...input, sender });
    return admit(input, signal, sender);
  };
  const fiber = await ctx.inject(['commands', 'tools'], (inner) => {
    return registerWorktreeTools(inner, {
      manager,
      samePhysicalPath,
      sessions,
      dsh,
      changed: (...ids) => calls.push(['changed', ...ids]),
      isDisposed: () => false,
      settings: overrides.settings,
    });
  });
  const legacyHistory = overrides.legacy !== false
    ? { toolHistory: () => ({ tools: [{ name: 'clutch_new_worktree' }], updates: [] }) }
    : {};
  const agent = { id: 'caller', session: { id: 'caller', ...legacyHistory } };
  const other = { id: 'other', session: { id: 'other', ...legacyHistory } };
  await ctx.inject(['tools'], (inner) => {
    agent.ctx = createScope(inner, agent).ctx;
    other.ctx = createScope(inner, other).ctx;
  });
  liveAgents.set(agent.id, agent);
  liveAgents.set(other.id, other);
  const signal = new globalThis.AbortController().signal;
  const prepare = async (owner = agent, prepSignal = signal) => {
    try {
      await ctx.parallel('agent/created', { agent: owner, signal: prepSignal });
    } catch (error) {
      if (error instanceof AggregateError && error.errors.length === 1) throw error.errors[0];
      throw error;
    }
  };
  if (!overrides.deferAgents) {
    await prepare(agent);
    await prepare(other);
  }
  const enable = (rawInput = '', owner = agent) =>
    ctx.commands.find(owner, 'cluworktree').handler({
      agent: owner,
      rawInput,
      signal,
      attachments: [],
    });
  const run = async (name, args, owner = agent, runSignal = signal) => {
    const result = await ctx.tools.execute({
      name,
      arguments: args,
      agent: owner,
      callId: 'tool-1',
      signal: runSignal,
    });
    assert.equal(result.isError, false, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
  };
  return {
    ctx,
    agent,
    other,
    fiber,
    calls,
    records,
    bindings,
    snapshots,
    subscriptions,
    selectedModel,
    childAgents,
    relayInputs,
    headers,
    enable,
    prepare,
    run,
    signal,
    step: async (owner = agent, decision = { kind: 'enter', messages: [] }) => {
      // Keep the native ordering: assemble first, then run the admission middleware.
      await ctx.systemPrompt.assemble({ agent: owner, scope: owner, signal });
      return ctx.waterfall(owner, 'agent/pre-step', { agent: owner, signal }, async () => decision);
    },
  };
}

test('automatic tools and delegation guidance are present in the first native prompt assembly', async (t) => {
  const f = await fixture(t, {
    settings: {
      read: async (scope) => ({ enabled: scope.kind === 'local', tools: LEGACY_WORKTREE_TOOL_IDS }),
      subscribe: () => () => {},
    },
  });
  // The native loop assembles before agent/pre-step; f.step() cannot establish the first request.
  const first = await f.ctx.systemPrompt.assemble({ agent: f.agent, scope: f.agent, signal: f.signal });
  assert.deepEqual(first.tools.map((tool) => tool.name).sort(), [...LEGACY_WORKTREE_TOOL_IDS].sort());
  assert.ok(first.sections.some((section) => section.name === 'clutch-worktree:delegation'));
  await f.step();
  const second = await f.ctx.systemPrompt.assemble({ agent: f.agent, scope: f.agent, signal: f.signal });
  assert.deepEqual(second, first, 'Automatic injection must not change the second request prefix');
  assert.equal(renderToolsSdk(second.tools), renderToolsSdk(first.tools));
});

test('simultaneous initial assemblies refresh the same catalog once per request without a late edit', async (t) => {
  const f = await fixture(t, {
    settings: {
      read: async (scope) => ({ enabled: scope.kind === 'local', tools: LEGACY_WORKTREE_TOOL_IDS }),
      subscribe: () => () => {},
    },
  });
  const context = { agent: f.agent, scope: f.agent, signal: f.signal };
  const [first, other] = await Promise.all([
    f.ctx.systemPrompt.assemble(context), f.ctx.systemPrompt.assemble(context),
  ]);
  assert.deepEqual(first.tools.map((tool) => tool.name).sort(), [...LEGACY_WORKTREE_TOOL_IDS].sort());
  assert.deepEqual(other, first);
  assert.equal(f.ctx.tools.schemas(f.agent).length, 6);
  const global = await f.ctx.systemPrompt.assemble();
  assert.equal(global.tools.length, 0);
  const unowned = await f.ctx.systemPrompt.assemble({ agent: f.other, scope: f.other });
  assert.equal(unowned.tools.length, 0);
});

test('PTC request 1 contains the enabled Worktree SDK and has no request-2 prefix change', async (t) => {
  const f = await fixture(t, {
    toolMode: 'ptc',
    settings: {
      read: async (scope) => ({ enabled: scope.kind === 'local', tools: LEGACY_WORKTREE_TOOL_IDS }),
      subscribe: () => () => {},
    },
  });
  const context = { agent: f.agent, scope: f.agent, signal: f.signal };
  const first = await f.ctx.systemPrompt.assemble(context);
  assert.deepEqual(first.tools.map((tool) => tool.name), ['run_code']);
  const sdk = first.sections.find((section) => section.name === 'tools:sdk').text;
  for (const name of LEGACY_WORKTREE_TOOL_IDS) assert.ok(sdk.includes(name), name);
  const guidance = first.sections.find((section) => section.name === 'clutch-worktree:delegation').text;
  assert.match(guidance, /create AND delegate/);
  await f.step();
  const second = await f.ctx.systemPrompt.assemble(context);
  assert.deepEqual(second, first);
});

test('assembly refresh runs downstream transformations once and honors invocation cancellation', async (t) => {
  const f = await fixture(t, {
    settings: {
      read: async (scope) => ({ enabled: scope.kind === 'local', tools: WORKTREE_TOOL_IDS }),
      subscribe: () => () => {},
    },
  });
  let transformed = 0;
  f.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next();
    transformed++;
    return { ...result, variables: { ...result.variables, check: 'retained' } };
  });
  const first = await f.ctx.systemPrompt.assemble({ agent: f.agent, scope: f.agent, signal: f.signal });
  assert.equal(transformed, 1);
  assert.equal(first.variables.check, 'retained');
  const controller = new globalThis.AbortController();
  controller.abort(new Error('Cancelled initial assembly'));
  await assert.rejects(
    f.prepare(f.agent, controller.signal),
    /Cancelled initial assembly/,
  );
  assert.equal(transformed, 1);
});

for (const toolMode of ['native', 'ptc'])
test(`${toolMode} admission isolates automatic data probes and preserves cancellation`, async (t) => {
  let failure;
  let active = false;
  let cancel;
  const fail = (stage) => {
    if (failure !== stage) return;
    cancel?.abort(new Error('Cancelled degraded assembly'));
    throw new Error('WORKTREE_STORE_CORRUPT at ' + stage);
  };
  const f = await fixture(t, {
    toolMode,
    deferAgents: true,
    settings: {
      read: async () => { fail('settings'); return { enabled: active, tools: WORKTREE_TOOL_IDS }; },
      subscribe: () => () => {},
    },
    manager: {
      listBindings: async () => { fail('listBindings'); return [{ workspaceId: 'ws', worktreeId: 'wt', sessionId: 'caller', status: 'active' }]; },
      listWorktrees: async () => { fail('listWorktrees'); return [{ workspaceId: 'ws', worktreeId: 'wt', absolutePath: '/worktree', status: 'active' }]; },
      resolveRuntimeCwd: async () => { fail('authorize'); return '/worktree'; },
    },
  });
  f.headers.set('caller', { sessionId: 'caller', workspaceId: 'ws', cwd: '/worktree' });
  f.ctx.tools.register({
    name: 'ordinary_native_tool', description: 'Ordinary tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => ({ ok: true }),
  });
  for (active of [false, true]) for (failure of ['listBindings', 'settings', 'listWorktrees', 'authorize']) {
    await f.prepare(f.agent);
    const assembled = await f.ctx.systemPrompt.assemble({ agent: f.agent, scope: f.agent, signal: f.signal });
    assert.deepEqual(f.ctx.tools.schemas(f.agent).map((tool) => tool.name).sort(),
      toolMode === 'native' ? ['ordinary_native_tool'] : ['ordinary_native_tool', 'run_code']);
    if (toolMode === 'native') assert.deepEqual(assembled.tools.map((tool) => tool.name), ['ordinary_native_tool']);
    else {
      assert.deepEqual(assembled.tools.map((tool) => tool.name), ['run_code']);
      const sdk = assembled.sections.find((section) => section.name === 'tools:sdk').text;
      assert.match(sdk, /ordinary_native_tool/);
      assert.doesNotMatch(sdk, /clutch_/);
    }
  }
  for (failure of ['listBindings', 'settings', 'listWorktrees', 'authorize']) {
    cancel = new globalThis.AbortController();
    await assert.rejects(f.prepare(f.agent, cancel.signal), /Cancelled degraded assembly/);
  }
});

for (const toolMode of ['native', 'ptc'])
test(`${toolMode} admission preserves native Manager identity denials`, async (t) => {
  const denial = providerError('SESSION_CWD_MISMATCH', 'Native directory identity rejected');
  const f = await fixture(t, {
    toolMode,
    deferAgents: true,
    settings: { read: async () => ({ enabled: true, tools: WORKTREE_TOOL_IDS }), subscribe: () => () => {} },
    manager: { resolveRuntimeCwd: async () => { throw denial; } },
  });
  const warnings = [];
  t.mock.method(f.ctx.logger, 'warn', (...args) => warnings.push(args));
  await f.prepare(f.agent);
  assert.equal(f.ctx.tools.schemas(f.agent).some((tool) => tool.name.startsWith('clutch_')), false);
  assert.equal(warnings.some((args) => args.includes(denial)), true);
});

for (const toolMode of ['native', 'ptc'])
test(`${toolMode} degraded probes retain reporting but do not bypass actual authorization or consume tokens`, async (t) => {
  let degraded = false;
  const f = await delegatedFixture(t, {
    toolMode,
    settings: {
      read: async (scope) => ({ enabled: scope.kind === 'general' || degraded, tools: WORKTREE_TOOL_IDS }),
      subscribe: () => () => {},
    },
    manager: {
      resolveRuntimeCwd: async () => {
        if (degraded) throw new Error('WORKTREE_STORE_CORRUPT');
        return '/worktree';
      },
    },
  });
  degraded = true;
  const before = f.calls.length;
  await f.prepare(f.child);
  const assembled = await f.ctx.systemPrompt.assemble({ agent: f.child, scope: f.child, signal: f.signal });
  assert.deepEqual(f.ctx.tools.schemas(f.child).map((tool) => tool.name).sort(),
    toolMode === 'native' ? ['clutch_report_result'] : ['clutch_report_result', 'run_code']);
  assert.match(JSON.stringify(assembled), /clutch_report_result/);
  const report = { status: 'completed', summary: 'Recovery verified' };
  await assert.rejects(f.reportTool.execute(report, { agent: f.child, signal: f.signal }), /WORKTREE_STORE_CORRUPT/);
  const sendTool = toolMode === 'ptc'
    ? f.ctx.tools.getRegistration('clutch_send_message', f.agent)
    : f.ctx.tools.get('clutch_send_message', f.agent);
  await assert.rejects(sendTool.execute(
    { sessionId: 'child', prompt: 'Blocked follow-up', mode: 'queue' }, { agent: f.agent, signal: f.signal },
  ), /WORKTREE_STORE_CORRUPT/);
  assert.equal(f.calls.length, before, 'no report or follow-up can be delivered while authorization is unavailable');
  degraded = false;
  assert.equal((await f.run('clutch_report_result', report, f.child)).status, 'admitted', 'failed probe/operation preserves the original token');
  await assert.rejects(f.reportTool.execute(report, { agent: f.child, signal: f.signal }), /REPORT_TASK_CLOSED/);
});

test('create-and-fix guidance delegates implementation and prefers enabled plugin tools', async (t) => {
  const f = await fixture(t);
  f.agent.ctx.get('tools').register({
    name: 'other_create_worktree',
    description: 'Another plugin can create worktrees.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: {} }, render: () => [] },
    execute: async () => ({ content: [] }),
  });
  await f.enable();
  const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  const guidance = assembly.sections.find((section) => section.name === 'clutch-worktree:delegation').text;
  assert.match(guidance, /create AND delegate/);
  assert.match(guidance, /clutch_new_worktree.*clutch_span_worktree/s);
  assert.match(guidance, /delegate code edits, dependency setup, builds and tests/);
  assert.match(guidance, /another plugin's similarly named Worktree\/Session tools/);
  assert.match(guidance, /only create a Worktree.*take precedence/);
  assert.match(guidance, /explicit user choice of a different tool/);
  assert.doesNotMatch(guidance, /prefer[^\n]*other_create_worktree/);
});

test('delegation handoff rules survive a complete minimal persona in native tool descriptions', async (t) => {
  const f = await fixture(t);
  f.ctx.systemPrompt.section({ name: 'preset:minimal', order: 0, complete: true,
    text: 'You are a helpful software engineer assistant.' });
  await f.enable();
  const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  assert.deepEqual(assembly.sections.map((section) => section.name), ['preset:minimal']);
  for (const name of ['clutch_span_worktree', 'clutch_send_message']) {
    const description = assembly.tools.find((tool) => tool.name === name).description;
    assert.match(description, /end the turn/);
    assert.match(description, /list_agents.*wait_agent.*bash.*run_code/);
    assert.match(description, /Git\/file checks.*tests.*commit/);
    assert.match(description, /pushed report/);
    assert.match(description, /explicit human request/);
  }
  const span = assembly.tools.find((tool) => tool.name === 'clutch_span_worktree');
  assert.match(span.description, /provider, model and reasoning effort/);
  assert.match(span.description, /clutch_list_models.*enabled/);
  assert.match(renderToolsSdk(assembly.tools), /end the turn/);
});

test('scoped guidance stops delegated-task checks and explains model selection without requiring discovery', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  const text = assembly.sections.find((section) => section.name === 'clutch-worktree:delegation').text;
  assert.match(text, /end the turn/);
  assert.match(text, /list_agents.*wait_agent.*bash.*run_code/);
  assert.match(text, /do not automatically rerun/);
  assert.match(text, /clutch_list_models.*enabled/);
  assert.match(text, /Do not invent model ids/);
  assert.match(text, /do not query the catalog merely/);
});

test('creation-only selection explains that it cannot start or delegate implementation', async (t) => {
  const f = await fixture(t, {
    settings: {
      read: async () => ({ enabled: true, tools: ['clutch_new_worktree'] }),
      subscribe: () => () => {},
    },
  });
  await f.enable();
  const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  const guidance = assembly.sections.find((section) => section.name === 'clutch-worktree:delegation').text;
  assert.match(guidance, /does not create a Session or execute work/);
  assert.match(guidance, /Delegation is not enabled/);
  assert.doesNotMatch(guidance, /create AND delegate|then dispatch with clutch_span_worktree/);
  assert.deepEqual(assembly.tools.map((tool) => tool.name), ['clutch_new_worktree']);
});

test('General switch controls command discovery and disabling every tool removes the command', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-tool-general-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new WorktreeToolSettings(root);
  await settings.update(
    { kind: 'local', workspaceId: 'ws' },
    { enabled: false, tools: [] },
    await settings.read({ kind: 'local', workspaceId: 'ws' }),
  );
  const defaultGeneral = await settings.read({ kind: 'general' });
  assert.equal(defaultGeneral.enabled, true);
  await settings.update({ kind: 'general' }, { enabled: false, tools: [] }, defaultGeneral);
  const f = await fixture(t, { settings });
  assert.equal(f.ctx.commands.find(f.agent, 'worktree'), undefined);
  assert.equal(f.ctx.commands.find(f.agent, 'cluworktree'), undefined);
  const initial = await settings.read({ kind: 'general' });
  const selection = { enabled: true, tools: WORKTREE_TOOL_IDS.slice(0, 3) };
  await settings.update({ kind: 'general' }, selection, initial);
  assert.ok(f.ctx.commands.find(f.agent, 'cluworktree'));
  assert.match((await f.enable()).text, /3 added, 3 available/);
  await settings.update({ kind: 'general' }, { enabled: true, tools: [] }, selection);
  assert.equal(f.ctx.commands.find(f.agent, 'cluworktree'), undefined);
  assert.equal(f.ctx.tools.schemas(f.agent).length, 3);
});

test('automatic selection 2/3/4 and command selection 1/2/3 form a deduplicated union', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-tool-union-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new WorktreeToolSettings(root);
  await settings.update(
    { kind: 'local', workspaceId: 'ws' },
    { enabled: false, tools: [] },
    await settings.read({ kind: 'local', workspaceId: 'ws' }),
  );
  await settings.update({ kind: 'general' }, { enabled: true, tools: LEGACY_WORKTREE_TOOL_IDS.slice(0, 3) },
    await settings.read({ kind: 'general' }));
  const scope = { kind: 'worktree', workspaceId: 'ws', worktreeId: 'wt' };
  await settings.update(scope, { enabled: true, tools: LEGACY_WORKTREE_TOOL_IDS.slice(1, 4) }, await settings.read(scope));
  const f = await fixture(t, { settings, deferAgents: true });
  f.records.push({ workspaceId: 'ws', worktreeId: 'wt', branch: 'feature/demo',
    status: 'active', health: 'ready', absolutePath: '/worktree' });
  f.bindings.push({ workspaceId: 'ws', worktreeId: 'wt', sessionId: 'caller', status: 'active' });
  f.headers.set('caller', { sessionId: 'caller', workspaceId: 'ws', cwd: '/worktree' });
  await f.prepare(f.agent);
  await f.prepare(f.other);
  await f.step();
  assert.deepEqual(f.ctx.tools.schemas(f.agent).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS.slice(1, 4)].sort());
  assert.match((await f.enable()).text, /1 added, 4 available/);
  await Promise.all([f.enable(), f.enable(), f.step()]);
  assert.deepEqual(f.ctx.tools.schemas(f.agent).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS.slice(0, 4)].sort());
  assert.deepEqual(f.ctx.tools.schemas(f.other), []);
  await f.step(f.other, { kind: 'reject' });
  assert.deepEqual(f.ctx.tools.schemas(f.other), []);
});

test('partial tool selections do not guide the Agent toward disabled creation or follow-ups', async (t) => {
  const f = await fixture(t, {
    settings: {
      read: async () => ({ enabled: true, tools: ['clutch_span_worktree'] }),
      subscribe: () => () => {},
    },
  });
  await f.enable();
  const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  const guidance = assembly.sections.find((section) => section.name === 'clutch-worktree:delegation').text;
  assert.match(guidance, /existing managed Worktree/);
  assert.doesNotMatch(guidance, /create one Worktree|send a message asking/);
  assert.deepEqual(assembly.tools.map((tool) => tool.name), ['clutch_span_worktree']);
});

test('Local injection follows native Workspace membership and remains isolated from Worktree preferences', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-tool-local-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new WorktreeToolSettings(root);
  const local = { kind: 'local', workspaceId: 'ws' };
  const worktree = { kind: 'worktree', workspaceId: 'ws', worktreeId: 'wt' };
  const general = { kind: 'general' };
  for (const [scope, tools] of [
    [local, LEGACY_WORKTREE_TOOL_IDS.slice(1, 4)],
    [worktree, [LEGACY_WORKTREE_TOOL_IDS[5]]],
    [general, LEGACY_WORKTREE_TOOL_IDS.slice(0, 3)],
  ]) await settings.update(scope, { enabled: true, tools }, await settings.read(scope));
  const f = await fixture(t, { settings: new WorktreeToolSettings(root), deferAgents: true });
  f.records.push({ workspaceId: 'ws', worktreeId: 'wt', branch: 'feature/demo',
    status: 'active', health: 'ready', absolutePath: '/worktree' });
  f.headers.set('other', { sessionId: 'other', workspaceId: 'ws', cwd: '/worktree' });
  f.bindings.push({ workspaceId: 'ws', worktreeId: 'wt', sessionId: 'other', status: 'active' });
  await f.prepare(f.agent);
  await f.prepare(f.other);
  await f.step();
  await f.step(f.other);
  assert.deepEqual(f.ctx.tools.schemas(f.agent).map((tool) => tool.name).sort(),
    [...LEGACY_WORKTREE_TOOL_IDS.slice(1, 4)].sort());
  assert.deepEqual(f.ctx.tools.schemas(f.other).map((tool) => tool.name), [LEGACY_WORKTREE_TOOL_IDS[5]]);
  assert.match((await f.enable()).text, /1 added, 4 available/);
  await f.step();
  assert.equal(f.ctx.tools.schemas(f.agent).length, 4);
});

test('Local automatic injection skips detached bindings and rejects a mismatched runtime cwd', async (t) => {
  const settings = {
    read: async (scope) => ({ enabled: scope.kind === 'local', tools: [WORKTREE_TOOL_IDS[0]] }),
    subscribe: () => () => {},
  };
  const f = await fixture(t, { settings, deferAgents: true });
  f.bindings.push({ workspaceId: 'ws', worktreeId: 'wt', sessionId: 'caller', status: 'detached' });
  await f.prepare(f.agent);
  await f.step();
  assert.deepEqual(f.ctx.tools.schemas(f.agent), []);
  f.bindings.length = 0;
  f.headers.set('caller', { sessionId: 'caller', workspaceId: 'ws', cwd: '/elsewhere' });
  const warnings = [];
  t.mock.method(f.ctx.logger, 'warn', (...args) => warnings.push(args));
  await f.prepare(f.agent);
  assert.deepEqual(f.ctx.tools.schemas(f.agent), []);
  assert.match(String(warnings[0]?.at(-1) ?? ''), /cwd does not match/);
});

test('delegates get only reporting by default, then explicit Worktree automatic selection', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'clutch-tool-child-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new WorktreeToolSettings(root);
  const scope = { kind: 'worktree', workspaceId: 'ws', worktreeId: 'wt' };
  await settings.update(scope, { enabled: true, tools: [WORKTREE_TOOL_IDS[3]] }, await settings.read(scope));
  const general = { kind: 'general' };
  await settings.update(general, { enabled: true, tools: WORKTREE_TOOL_IDS }, await settings.read(general));
  const f = await fixture(t, { settings });
  await f.enable();
  const wt = await f.run('clutch_new_worktree', { name: 'feature/selected' });
  const span = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Task' });
  const child = f.childAgents.get(span.sessionId);
  assert.deepEqual(f.ctx.tools.schemas(child).map((tool) => tool.name).sort(),
    ['clutch_list_models', 'clutch_report_result']);
  const assembly = await f.ctx.systemPrompt.assemble({ scope: child });
  assert.match(JSON.stringify(assembly), /This Session was delegated by caller/);
  assert.doesNotMatch(JSON.stringify(assembly), /dispatch with clutch_span_worktree/);
});

test('/cluworktree registers six tools only for the receiving Session and cleans up on unload', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.ctx.tools.schemas(f.agent), []);
  assert.equal((await f.enable('unexpected')).kind, 'error');
  assert.deepEqual(f.ctx.tools.schemas(f.agent), []);
  assert.equal((await f.enable()).kind, 'success');
  assert.deepEqual(
    f.ctx.tools
      .schemas(f.agent)
      .map((tool) => tool.name)
      .sort(),
    [
      'clutch_list_models',
      'clutch_list_sessions',
      'clutch_list_worktrees',
      'clutch_new_worktree',
      'clutch_send_message',
      'clutch_span_worktree',
    ],
  );
  assert.deepEqual(f.ctx.tools.schemas(f.other), []);
  assert.deepEqual(f.ctx.tools.schemas(), []);
  assert.equal((await f.enable()).kind, 'success');
  assert.equal(f.ctx.tools.schemas(f.agent).length, 6);
  await f.fiber.dispose();
  assert.deepEqual(f.ctx.tools.schemas(f.agent), []);
});

test('native /cluworktree execution acknowledges activation and adds them to model prompt assembly', async (t) => {
  const f = await fixture(t);
  const events = [];
  f.agent.session.append = (type, data) => {
    const event = { seq: events.length, time: 1, type, data };
    events.push(event);
    return event;
  };
  const before = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  assert.deepEqual(before.tools, []);
  const executed = await f.ctx.commands.execute(f.agent, '/cluworktree', [], f.signal);
  assert.equal(executed.result.kind, 'success');
  const expected = [
    'clutch_new_worktree',
    'clutch_list_worktrees',
    'clutch_span_worktree',
    'clutch_list_models',
    'clutch_list_sessions',
    'clutch_send_message',
  ].sort();
  assert.match(executed.result.text, /6 added, 6 available/);
  const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  assert.deepEqual(assembly.tools.map((tool) => tool.name).sort(), expected);
  assert.deepEqual((await f.ctx.systemPrompt.assemble({ scope: f.other })).tools, []);
  assert.deepEqual(
    events.map((event) => event.type),
    ['command/run', 'command/done'],
  );
});

test('/cluworktree reports registration failure and rolls back partial tools before allowing a retry', async (t) => {
  const f = await fixture(t, { deferAgents: true });
  const prototype = AgentToolRegistry.prototype;
  const register = prototype.register;
  let fail = true;
  prototype.register = function (definition) {
    if (fail && definition.name === 'clutch_list_models')
      throw new Error('Tool registration failed');
    return register.call(this, definition);
  };
  t.after(() => {
    prototype.register = register;
  });
  await assert.rejects(f.enable(), /Tool registration failed/);
  assert.deepEqual(f.ctx.tools.schemas(f.agent), []);
  fail = false;
  assert.equal((await f.enable()).kind, 'success');
  assert.equal(f.ctx.tools.schemas(f.agent).length, 6);
});

test('creates a managed branch, saves optional instructions, and publishes only its owning identities', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const result = await f.run('clutch_new_worktree', {
    name: 'feature/demo',
    instructions: 'Run the tests.',
  });
  assert.deepEqual(result, {
    workspaceId: 'ws',
    worktreeId: 'wt',
    name: 'feature/demo',
    absolutePath: '/worktree',
    baseBranch: 'main',
    baseCommit: 'a'.repeat(40),
    instructionsSaved: true,
  });
  assert.deepEqual(f.calls, [
    [
      'create-worktree',
      { workspaceId: 'ws', branch: 'main', baseCommit: 'a'.repeat(40), newBranch: 'feature/demo' },
    ],
    [
      'instructions',
      {
        workspaceId: 'ws',
        worktreeId: 'wt',
        instructions: 'Run the tests.',
        expectedInstructions: '',
      },
    ],
    ['changed', 'ws', 'wt'],
  ]);
  assert.deepEqual(f.headers.get('caller'), {
    sessionId: 'caller',
    workspaceId: 'ws',
    cwd: '/project',
  });
});

test('empty instructions do not write; instruction-save failure retains the created Worktree identity', async (t) => {
  const f = await fixture(t, {
    manager: {
      updateWorktreeInstructions: async () => {
        throw new Error('sidecar unavailable');
      },
    },
  });
  await f.enable();
  assert.equal((await f.run('clutch_new_worktree', { name: 'empty' })).instructionsSaved, true);
  const result = await f.run('clutch_new_worktree', {
    name: 'with-instructions',
    instructions: 'shared',
  });
  assert.equal(result.instructionsSaved, false);
  assert.equal(result.worktreeId, 'wt');
  assert.match(result.error, /sidecar unavailable/);
  assert.equal(f.records.length, 2);
});

test('dispatch creates a fresh native Session, binds before prompt admission, and preserves the exact prompt', async (t) => {
  const f = await fixture(t);
  await f.enable();
  f.records.push({
    workspaceId: 'ws',
    worktreeId: 'wt',
    branch: 'demo',
    absolutePath: '/worktree',
    status: 'active',
  });
  const result = await f.run('clutch_span_worktree', {
    name: 'demo',
    prompt: '  Implement the task.\n',
  });
  assert.deepEqual(result, {
    workspaceId: 'ws',
    worktreeId: 'wt',
    sessionId: 'child',
    status: 'dispatched',
    model: f.selectedModel,
    requestId: result.requestId,
  });
  assert.deepEqual(
    f.calls.map(([kind]) => kind),
    ['create-session', 'bind', 'model', 'prompt', 'changed'],
  );
  assert.deepEqual(f.calls[0], ['create-session', { cwd: '/worktree' }]);
  assert.deepEqual(f.calls[1], [
    'bind',
    { workspaceId: 'ws', worktreeId: 'wt', sessionId: 'child' },
  ]);
  assert.deepEqual(f.calls[3][1], {
    sessionId: 'child',
    requestId: result.requestId,
    mode: 'queue',
    content: [{ type: 'text', text: '  Implement the task.\n' }],
  });
  assert.equal(f.calls[3][2].aborted, false);
  assert.deepEqual(f.headers.get('caller'), {
    sessionId: 'caller',
    workspaceId: 'ws',
    cwd: '/project',
  });
});

for (const stage of ['binding', 'model', 'title', 'reporting', 'prompt']) {
  test(`${stage} failure retains the native Session and returns a repairable partial result`, async (t) => {
    const fail = async () => {
      throw new Error(`${stage} failed`);
    };
    const f = await fixture(
      t,
      stage === 'binding'
        ? { manager: { bindSession: fail } }
        : {
            sessions: {
              [stage === 'model'
                ? 'configureModel'
                : stage === 'title'
                  ? 'rename'
                  : stage === 'reporting'
                    ? 'resolveAgent'
                    : 'prompt']: fail,
            },
          },
    );
    await f.enable();
    f.records.push({
      workspaceId: 'ws',
      worktreeId: 'wt',
      branch: 'demo',
      absolutePath: '/worktree',
      status: 'active',
    });
    const result = await f.run('clutch_span_worktree', {
      name: 'demo',
      prompt: 'task',
      ...(stage === 'title' ? { title: 'Task' } : {}),
    });
    assert.equal(result.status, `${stage}-failed`);
    assert.equal(result.sessionId, 'child');
    assert.ok(f.headers.has('child'));
    assert.equal(
      f.calls.some(([kind]) => kind === 'prompt'),
      false,
    );
    assert.deepEqual(f.calls.at(-1), ['changed', 'ws', 'wt']);
  });
}

test('invalid arguments, unavailable or ambiguous names, cross-Session calls and cancellation produce no mutation', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const newTool = f.ctx.tools.get('clutch_new_worktree', f.agent);
  const spanTool = f.ctx.tools.get('clutch_span_worktree', f.agent);
  const exec = { agent: f.agent, signal: f.signal };
  for (const args of [
    { name: '' },
    { name: 3 },
    { name: 'demo', instructions: 'x'.repeat(32001) },
  ]) {
    await assert.rejects(newTool.execute(args, exec));
  }
  await assert.rejects(
    newTool.execute({ name: 'demo' }, { ...exec, agent: f.other }),
    /Use \/cluworktree/,
  );
  await assert.rejects(
    newTool.execute({ name: 'demo' }, { ...exec, signal: globalThis.AbortSignal.abort() }),
  );
  await assert.rejects(spanTool.execute({ name: 'demo', prompt: '  ' }, exec), /must not be empty/);
  for (const records of [
    [],
    [{ branch: 'demo', status: 'removed' }],
    [{ branch: 'demo', status: 'active', health: 'branch-drift' }],
    [
      { branch: 'demo', status: 'active' },
      { branch: 'demo', status: 'active' },
    ],
  ]) {
    f.records.splice(0, f.records.length, ...records);
    await assert.rejects(
      spanTool.execute({ name: 'demo', prompt: 'task' }, exec),
      /exactly one active/,
    );
  }
  assert.deepEqual(f.calls, []);
});

test('default base follows the calling Worktree and an explicit base overrides it', async (t) => {
  const f = await fixture(t);
  f.records.push({
    workspaceId: 'ws',
    worktreeId: 'parent',
    branch: 'release/next',
    absolutePath: '/parent',
    status: 'active',
    health: 'ready',
  });
  f.bindings.push({
    workspaceId: 'ws',
    worktreeId: 'parent',
    sessionId: 'caller',
    status: 'active',
  });
  f.headers.set('caller', { sessionId: 'caller', cwd: '/parent' });
  await f.enable();
  assert.equal(
    (await f.run('clutch_new_worktree', { name: 'feature/child' })).baseBranch,
    'release/next',
  );
  assert.equal(
    (await f.run('clutch_new_worktree', { name: 'feature/other', baseBranch: 'main' })).baseBranch,
    'main',
  );
  f.records[0].health = 'branch-drift';
  await assert.rejects(
    f.ctx.tools
      .get('clutch_new_worktree', f.agent)
      .execute({ name: 'broken' }, { agent: f.agent, signal: f.signal }),
    /needs repair/,
  );
  assert.equal(f.calls.filter(([kind]) => kind === 'create-worktree').length, 2);
});

test('branch discovery output passes native DSH validation for local, remote and legacy adapters', async (t) => {
  for (const branches of [
    [{ name: 'main', ref: 'refs/heads/main', kind: 'local', isCurrent: true, checkedOut: true }],
    [{ name: 'origin/main', ref: 'refs/remotes/origin/main', kind: 'remote', remote: 'origin', isCurrent: false, checkedOut: false }],
    [{ name: 'main', isCurrent: true, checkedOut: true }],
  ]) {
    const f = await fixture(t, { manager: { listBranches: async () => branches } });
    await f.enable();
    const schema = f.ctx.tools.get('clutch_list_worktrees', f.agent);
    assertSupportedJsonSchema(schema.output.schema);
    const listed = await f.run('clutch_list_worktrees', {});
    assert.deepEqual(listed.branches, branches);
    assert.deepEqual(validateJsonSchemaValue(schema.output.schema, listed), []);
  }
});

test('discovery, stable-id dispatch, model override and follow-ups form a delegation round trip', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const created = await f.run('clutch_new_worktree', { name: 'feature/roundtrip' });
  const listed = await f.run('clutch_list_worktrees', { workspaceId: 'ws' });
  assert.equal(listed.worktrees[0].worktreeId, created.worktreeId);
  const models = await f.run('clutch_list_models', { provider: 'provider' });
  assert.deepEqual(models.current, f.selectedModel);
  assert.equal(models.groups[0].models[0].reasoning.efforts[0].id, 'high');
  const selected = { provider: 'provider', model: 'other' };
  const child = await f.run('clutch_span_worktree', {
    worktreeId: created.worktreeId,
    prompt: 'Implement it',
    model: selected,
    title: 'Implementation',
  });
  assert.deepEqual(child.model, selected);
  assert.deepEqual(f.calls.find(([kind]) => kind === 'rename')[1], {
    sessionId: 'child',
    title: 'Implementation',
  });
  assert.equal(
    (await f.run('clutch_list_sessions', { worktreeId: created.worktreeId })).sessions[0].sessionId,
    child.sessionId,
  );
  assert.equal(
    (await f.run('clutch_list_sessions', { worktreeId: created.worktreeId })).sessions[0].status,
    'idle',
  );
  const follow = await f.run('clutch_send_message', {
    sessionId: child.sessionId,
    prompt: '  Add tests\n',
  });
  assert.equal(follow.mode, 'queue');
  const correction = await f.run('clutch_send_message', {
    sessionId: child.sessionId,
    prompt: 'Use the agreed API',
    mode: 'steer',
  });
  assert.notEqual(follow.requestId, correction.requestId);
  assert.notEqual(follow.requestId, child.requestId);
  const retry = await f.run('clutch_send_message', {
    sessionId: child.sessionId,
    prompt: '  Add tests\n',
    requestId: follow.requestId,
  });
  assert.equal(retry.requestId, follow.requestId);
  assert.equal(
    f.calls.filter(([kind]) => kind === 'prompt').at(-1)[1].content[0].text,
    '  Add tests\n',
  );
});

test('cross-Workspace ids, corrupted bindings and mismatched cwd are rejected before native reads or writes', async (t) => {
  let reads = 0;
  const f = await fixture(t, {
    sessions: {
      snapshot: async () => {
        reads++;
        return { events: [], running: false, values: {} };
      },
    },
  });
  await f.enable();
  f.headers.set('foreign', { sessionId: 'foreign', workspaceId: 'other', cwd: '/foreign' });
  f.headers.set('unowned', { sessionId: 'unowned', cwd: '/unowned' });
  f.headers.set('wrong-cwd', { sessionId: 'wrong-cwd', workspaceId: 'ws', cwd: '/wrong' });
  f.records.push({
    workspaceId: 'ws',
    worktreeId: 'wt',
    branch: 'demo',
    absolutePath: '/worktree',
    status: 'active',
  });
  f.bindings.push({ sessionId: 'foreign', worktreeId: 'wt', status: 'active' });
  for (const id of ['foreign', 'unowned', 'wrong-cwd']) {
    for (const [tool, args] of [['clutch_send_message', { sessionId: id, prompt: 'task' }]])
      await assert.rejects(
        f.ctx.tools.get(tool, f.agent).execute(args, { agent: f.agent, signal: f.signal }),
      );
  }
  for (const tool of ['clutch_list_worktrees', 'clutch_list_sessions']) {
    await assert.rejects(
      f.ctx.tools
        .get(tool, f.agent)
        .execute({ workspaceId: 'other' }, { agent: f.agent, signal: f.signal }),
      /outside/,
    );
  }
  assert.equal(reads, 0);
  assert.deepEqual(f.calls, []);
});

test('unavailable models fail before Session creation', async (t) => {
  const f = await fixture(t, {
    sessions: {
      validateModel: async () => {
        throw new Error('Model unavailable');
      },
    },
  });
  await f.enable();
  f.records.push({ worktreeId: 'wt', branch: 'demo', status: 'active' });
  await assert.rejects(
    f.ctx.tools
      .get('clutch_span_worktree', f.agent)
      .execute(
        { worktreeId: 'wt', prompt: 'task', model: { provider: 'p', model: 'missing' } },
        { agent: f.agent, signal: f.signal },
      ),
    /unavailable/,
  );
  assert.deepEqual(f.calls, []);
});

test('continuation preserves archived active bindings but retains the Workspace-root write gate', async (t) => {
  const f = await fixture(t);
  await f.enable();
  f.records.push({
    worktreeId: 'archived',
    branch: 'archived',
    absolutePath: '/worktree',
    status: 'removed',
    health: 'ready',
  });
  f.bindings.push({ sessionId: 'child', worktreeId: 'archived', status: 'active' });
  f.headers.set('child', { sessionId: 'child', cwd: '/worktree' });
  assert.equal(
    (await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Continue' })).accepted,
    true,
  );
  const blocked = await fixture(t, {
    manager: {
      resolveRuntimeCwd: async () => {
        throw new Error('WORKSPACE_ROOT_MISSING');
      },
    },
  });
  await blocked.enable();
  await assert.rejects(
    blocked.ctx.tools
      .get('clutch_send_message', blocked.agent)
      .execute(
        { sessionId: 'caller', prompt: 'Continue' },
        { agent: blocked.agent, signal: blocked.signal },
      ),
    /WORKSPACE_ROOT_MISSING/,
  );
  assert.deepEqual(blocked.calls, []);
});

test('incremental read splits oversized messages without loss or repeating earlier events', () => {
  const content = '任务🙂'.repeat(18000);
  const snapshot = {
    events: [
      {
        seq: 0,
        time: 1,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: content }] } },
      },
      { seq: 1, time: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ],
    running: false,
    values: {},
  };
  let value = readToolSession('session', snapshot);
  const parts = [];
  for (;;) {
    parts.push(
      ...value.entries.filter((item) => item.type === 'assistant/message').map((item) => item.text),
    );
    assert.ok(value.entries.reduce((sum, item) => sum + (item.text?.length ?? 0), 0) <= 32000);
    if (!value.hasMore) break;
    value = readToolSession('session', snapshot, value.cursor);
  }
  assert.equal(parts.join(''), content);
  assert.deepEqual(readToolSession('session', snapshot, value.cursor).entries, []);
  assert.throws(() => readToolSession('another', snapshot, value.cursor), /Invalid Session cursor/);
});

test('long runtime errors keep internal status cursors bounded', () => {
  const snapshot = { events: [], running: false, values: {}, error: 'E'.repeat(100000) };
  const first = readToolSession('target', snapshot);
  assert.ok(first.cursor.length < 2048);
  assert.equal(first.error.length, 8000);
  const next = readToolSession('target', snapshot, first.cursor);
  assert.equal(next.statusChanged, false);
  snapshot.error += 'changed';
  assert.equal(readToolSession('target', snapshot, next.cursor).statusChanged, true);
});

test('message admission failure retains its generated identity for a deduplicated retry', async (t) => {
  const admitted = new Set();
  let attempts = 0;
  const f = await fixture(t, {
    sessions: {
      async prompt(input) {
        attempts++;
        admitted.add(input.requestId);
        if (attempts === 1) throw new Error('Transport failed after admission');
        return { accepted: true };
      },
    },
  });
  f.headers.set('target', { sessionId: 'target', workspaceId: 'ws', cwd: '/project' });
  await f.enable();
  const failed = await f.run('clutch_send_message', { sessionId: 'target', prompt: 'Continue' });
  assert.equal(failed.status, 'prompt-failed');
  assert.match(failed.error, /Transport failed/);
  assert.ok(failed.requestId);
  const retry = await f.run('clutch_send_message', {
    sessionId: 'target',
    prompt: 'Continue',
    requestId: failed.requestId,
  });
  assert.equal(retry.status, 'admitted');
  assert.equal(retry.accepted, true);
  assert.equal(retry.requestId, failed.requestId);
  assert.equal(admitted.size, 1);
});

test('status separates errors, interruption, queued input and unresolved human approval', () => {
  const value = (events, running = false, values = {}) =>
    readToolSession('session', {
      events: events.map((event, seq) => ({ seq, time: seq, ...event })),
      running,
      values,
    });
  assert.equal(
    value([{ type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'Failed' } } } }])
      .error,
    'Failed',
  );
  assert.equal(
    value([{ type: 'turn/end', data: { reason: { kind: 'interrupted' } } }]).status,
    'interrupted',
  );
  assert.equal(value([], false, { inbox: { 'next-turn': [{ content: [] }] } }).status, 'queued');
  assert.equal(
    value([{ type: 'approval/asked', data: { id: 'approval' } }], true).status,
    'waiting-for-user',
  );
  assert.equal(value([], true, { worktreeToolWaitingForUser: true }).status, 'waiting-for-user');
});

test('Workspace resolution uses an active binding for native Worktree Sessions and rejects missing ownership', async (t) => {
  const f = await fixture(t, {
    dsh: {
      getSession: async () => ({ sessionId: 'caller', cwd: '/worktree' }),
    },
    manager: {
      listBindings: async () => [{ sessionId: 'caller', status: 'active', worktreeId: 'wt' }],
    },
  });
  assert.equal((await f.enable()).kind, 'success');
  const unowned = await fixture(t, {
    dsh: { getSession: async () => ({ sessionId: 'caller', cwd: '/project' }) },
  });
  await assert.rejects(unowned.enable(), /must belong to one Workspace/);
  assert.deepEqual(unowned.ctx.tools.schemas(unowned.agent), []);
});

test('real Git and Sidecar create, instruction resolution and dispatch preserve the original Project', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'clutch-worktree-tools-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project');
  const dshHome = path.join(temp, 'home');
  await mkdir(root);
  await mkdir(dshHome);
  const git = async (...args) =>
    (
      await promisify(execFile)('git', args, {
        cwd: root,
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      })
    ).stdout.trim();
  await git('init', '--initial-branch=main');
  await writeFile(path.join(root, 'README.md'), 'original project\n');
  await git('add', 'README.md');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
  const originalHead = await git('rev-parse', 'HEAD');
  let f;
  const dsh = {
    getWorkspace: async (id) => (id === 'ws' ? { workspaceId: 'ws', rootPath: root } : undefined),
    listWorkspaces: async () => [{ workspaceId: 'ws', rootPath: root }],
    getSession: async (id) => f.headers.get(id),
    listSessions: async () => [...f.headers.values()],
  };
  const real = createWorktreeManager({ dsh, dshHome });
  t.after(() => real.close());
  f = await fixture(t, {
    dsh,
    manager: Object.fromEntries(
      [
        'listBindings',
        'listBranches',
        'listWorktrees',
        'createWorktree',
        'createWorktreeAtCommit',
        'readSessionHead',
        'updateWorktreeInstructions',
        'bindSession',
        'resolveRuntimeCwd',
      ].map((name) => [name, real[name].bind(real)]),
    ),
  });
  f.headers.set('caller', {
    sessionId: 'caller',
    workspaceId: 'ws',
    cwd: root,
  });
  await f.enable();
  const created = await f.run('clutch_new_worktree', {
    name: 'feature/task',
    instructions: 'Shared test guidance.',
  });
  assert.equal(created.name, 'feature/task');
  assert.equal(created.instructionsSaved, true);
  const records = await real.listWorktrees({ workspaceId: 'ws' });
  assert.equal(records.length, 1);
  assert.equal(records[0].worktreeId, created.worktreeId);
  assert.equal(records[0].instructions, 'Shared test guidance.');
  const dispatched = await f.run('clutch_span_worktree', {
    name: 'feature/task',
    prompt: 'Private task prompt.',
  });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(await real.resolveSessionInstructions('child'), 'Shared test guidance.');
  assert.equal(
    await real.resolveRuntimeCwd({ workspaceId: 'ws', sessionId: 'child' }),
    created.absolutePath,
  );
  assert.equal((await real.listBindings({ workspaceId: 'ws' }))[0].sessionId, 'child');
  assert.equal(await real.readSessionHead({ workspaceId: 'ws', sessionId: 'child' }), originalHead);
  // A matching root cwd alone never supplies Workspace ownership after native membership is removed.
  f.headers.set('caller', { sessionId: 'caller', cwd: root });
  await assert.rejects(real.readSessionHead({ workspaceId: 'ws', sessionId: 'caller' }), {
    code: 'SESSION_CWD_MISMATCH',
  });
  f.headers.set('caller', { sessionId: 'caller', workspaceId: 'foreign', cwd: root });
  await assert.rejects(real.readSessionHead({ workspaceId: 'ws', sessionId: 'caller' }), {
    code: 'SESSION_CWD_MISMATCH',
  });
  f.headers.set('caller', { sessionId: 'caller', workspaceId: 'ws', cwd: root });
  assert.equal(await git('rev-parse', 'HEAD'), originalHead);
  assert.equal(await git('status', '--porcelain'), '');
  assert.equal(await readFile(path.join(root, 'README.md'), 'utf8'), 'original project\n');
  assert.equal((await readdir(root)).includes('AGENTS.md'), false);
  const shard = await readFile(
    path.join(dshHome, 'clutch-dsh-worktree', 'workspaces', 'ws.json'),
    'utf8',
  );
  assert.doesNotMatch(shard, /Private task prompt|caller/);

  // An unbound native Session at a detached root still has an exact source HEAD.
  await git('switch', '--detach', originalHead);
  const detached = await f.run('clutch_new_worktree', { name: 'feature/from-detached' });
  assert.equal(detached.baseCommit, originalHead);
  assert.equal(detached.baseBranch, undefined);
  assert.equal(
    (await real.listWorktrees({ workspaceId: 'ws' })).find(
      (record) => record.worktreeId === detached.worktreeId,
    ).baseBranch,
    undefined,
  );
  // Restart recovery must not reinterpret a commit-only source as a Dashboard branch.
  const sidecar = new WorkspaceShardedSidecarRepository({ dshHome });
  await sidecar.mutate('ws', (snapshot) => ({
    result: undefined,
    snapshot: {
      ...snapshot,
      worktrees: snapshot.worktrees.filter((record) => record.worktreeId !== detached.worktreeId),
      pendingOperation: {
        id: 'interrupted-detached-create',
        type: 'create-worktree',
        phase: 'executing',
        workspaceId: 'ws',
        worktreeId: detached.worktreeId,
        targetPath: detached.absolutePath,
        branch: detached.name,
        baseRef: `${originalHead}^{commit}`,
        baseCommit: originalHead,
        repositoryFingerprint: snapshot.repositoryFingerprint,
        startedAt: new Date().toISOString(),
      },
    },
  }));
  await real.recoverWorktrees({ workspaceId: 'ws' });
  const recovered = (await real.listWorktrees({ workspaceId: 'ws' })).find(
    (record) => record.worktreeId === detached.worktreeId,
  );
  assert.equal(recovered.baseCommit, originalHead);
  assert.equal(recovered.baseBranch, undefined);
  await git('switch', 'main');

  // The caller now works in a branch ahead of Main. Its derived Worktree
  // must inherit that commit, while leaving its uncommitted files behind.
  const parentRoot = records[0].gitRootPath ?? created.absolutePath;
  const parentGit = async (...args) =>
    (
      await promisify(execFile)('git', args, {
        cwd: parentRoot,
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      })
    ).stdout.trim();
  await writeFile(path.join(parentRoot, 'task.txt'), 'committed task\n');
  await parentGit('add', 'task.txt');
  await parentGit(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'task baseline',
  );
  const parentHead = await parentGit('rev-parse', 'HEAD');
  await writeFile(path.join(parentRoot, 'uncommitted.txt'), 'do not copy\n');
  f.headers.set('caller', { sessionId: 'caller', workspaceId: 'ws', cwd: created.absolutePath });
  await real.bindSession({
    workspaceId: 'ws',
    worktreeId: created.worktreeId,
    sessionId: 'caller',
  });
  const derived = await f.run('clutch_new_worktree', { name: 'feature/derived' });
  assert.equal(derived.baseBranch, 'feature/task');
  assert.equal(derived.baseCommit, parentHead);
  assert.equal(
    await readFile(path.join(derived.absolutePath, 'task.txt'), 'utf8'),
    'committed task\n',
  );
  await assert.rejects(readFile(path.join(derived.absolutePath, 'uncommitted.txt')), {
    code: 'ENOENT',
  });
  assert.equal(await git('rev-parse', 'HEAD'), originalHead);
});

async function legacyCwdFixture(t, projected = false, toolMode = 'native') {
  const temp = await mkdtemp(path.join(tmpdir(), 'clutch-legacy-cwd-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project');
  const nested = path.join(root, 'packages', 'app');
  const dshHome = path.join(temp, 'home');
  await mkdir(nested, { recursive: true });
  const git = async (cwd, ...args) => (await promisify(execFile)('git', args, {
    cwd, timeout: 10000, maxBuffer: 1024 * 1024,
  })).stdout.trim();
  await git(root, 'init', '--initial-branch=main');
  await writeFile(path.join(nested, 'source.txt'), 'original\n');
  await git(root, 'add', '.');
  await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit', '-m', 'fixture');
  let workspaceRoot = root;
  let f;
  const dsh = {
    getWorkspace: async (id) => id === 'ws' ? { workspaceId: id, rootPath: workspaceRoot } : undefined,
    listWorkspaces: async () => [{ workspaceId: 'ws', rootPath: workspaceRoot }],
    getSession: async (id) => f?.headers.get(id),
    listSessions: async () => [...f.headers.values()],
  };
  const sidecar = new WorkspaceShardedSidecarRepository({ dshHome });
  const real = createWorktreeManager({ dsh, dshHome, sidecar });
  t.after(() => real.close());
  const record = await real.createWorktree({ workspaceId: 'ws', branch: 'main', newBranch: 'feature/legacy' });
  f = await fixture(t, {
    dsh,
    toolMode,
    deferAgents: true,
    manager: Object.fromEntries([
      'listBindings', 'listBranches', 'listWorktrees', 'createWorktree', 'createWorktreeAtCommit',
      'readSessionHead', 'updateWorktreeInstructions', 'bindSession', 'resolveRuntimeCwd',
    ].map((name) => [name, real[name].bind(real)])),
    settings: {
      read: async (scope) => ({ enabled: scope.kind !== 'local', tools: WORKTREE_TOOL_IDS }),
      subscribe: () => () => {},
    },
  });
  const header = Object.freeze({ sessionId: 'caller', cwd: record.absolutePath });
  f.headers.set('caller', header);
  await real.bindSession({ workspaceId: 'ws', worktreeId: record.worktreeId, sessionId: 'caller' });
  await writeFile(path.join(record.absolutePath, 'packages', 'app', 'source.txt'), 'legacy commit\n');
  await git(record.absolutePath, 'add', '.');
  await git(record.absolutePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit', '-m', 'legacy checkout ahead of Main');
  workspaceRoot = nested;
  f.headers.set('other', { sessionId: 'other', workspaceId: 'ws', cwd: nested });
  const worktree = (await real.listWorktrees({ workspaceId: 'ws' }))[0];
  assert.equal(worktree.gitRootPath, record.absolutePath);
  assert.equal(worktree.absolutePath, path.join(record.absolutePath, 'packages', 'app'));
  assert.equal(worktree.health, 'ready');
  if (projected) {
    await sidecar.mutate('ws', (snapshot) => ({ result: undefined, snapshot: {
      ...snapshot, worktrees: snapshot.worktrees.map((item) => ({ ...item,
        absolutePath: worktree.absolutePath, gitRootPath: worktree.gitRootPath })),
    } }));
  }
  const shardPath = sidecar.getShardPath('ws');
  const originalShard = await readFile(shardPath, 'utf8');
  await f.prepare(f.agent);
  await f.prepare(f.other);
  return { ...f, real, sidecar, root, nested, git, record, worktree, header,
    shardPath, originalShard };
}

test('legacy Git-root Sessions assemble automatic tools after a subdirectory upgrade', async (t) => {
  for (const projected of [false, true]) {
    for (const toolMode of ['native', 'ptc']) {
      await t.test(`${projected ? 'explicit' : 'projected'} paths / ${toolMode}`, async (t) => {
        const f = await legacyCwdFixture(t, projected, toolMode);
        const assemble = () => f.ctx.systemPrompt.assemble({ agent: f.agent, scope: f.agent, signal: f.signal });
        const first = await assemble();
        if (toolMode === 'ptc') {
          assert.deepEqual(first.tools.map((tool) => tool.name), ['run_code']);
          const sdk = first.sections.find((section) => section.name === 'tools:sdk').text;
          for (const name of LEGACY_WORKTREE_TOOL_IDS) assert.ok(sdk.includes(name), name);
        } else {
          assert.deepEqual(first.tools.map((tool) => tool.name).sort(), [...LEGACY_WORKTREE_TOOL_IDS].sort());
        }
        assert.deepEqual(await assemble(), first);
        assert.deepEqual(f.headers.get('caller'), f.header);
        assert.equal(await readFile(f.shardPath, 'utf8'), f.originalShard);
      });
    }
  }
});

test('legacy Git-root Sessions remain discoverable, receive follow-ups and delegated reports', async (t) => {
  const f = await legacyCwdFixture(t);
  await f.enable();
  const listed = await f.run('clutch_list_sessions', { worktreeId: f.record.worktreeId });
  assert.equal(listed.sessions.find((item) => item.sessionId === 'caller').status, 'idle');
  await f.enable('', f.other);
  assert.equal((await f.run('clutch_send_message', { sessionId: 'caller', prompt: 'Continue' }, f.other)).accepted, true);
  consume(f, f.agent, 'human-delegation');
  const dispatched = await f.run('clutch_span_worktree', { worktreeId: f.record.worktreeId, prompt: 'Task' });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(f.headers.get(dispatched.sessionId).cwd, f.worktree.absolutePath);
  const child = f.childAgents.get(dispatched.sessionId);
  const report = await f.run('clutch_report_result', { status: 'completed', summary: 'Done' }, child);
  assert.equal(report.status, 'admitted');
  assert.equal(f.calls.filter(([kind]) => kind === 'prompt').at(-1)[1].sessionId, 'caller');
  assert.deepEqual(f.headers.get('caller'), f.header);
});

test('legacy Git-root Session HEAD capture and default creation preserve the caller checkout', async (t) => {
  const f = await legacyCwdFixture(t);
  const expectedHead = await f.git(f.record.absolutePath, 'rev-parse', 'HEAD');
  assert.notEqual(expectedHead, await f.git(f.root, 'rev-parse', 'HEAD'));
  assert.equal(await f.real.readSessionHead({ workspaceId: 'ws', sessionId: 'caller' }), expectedHead);
  assert.equal(await readFile(f.shardPath, 'utf8'), f.originalShard);
  await f.enable();
  const derived = await f.run('clutch_new_worktree', { name: 'feature/from-legacy' });
  assert.equal(derived.baseCommit, expectedHead);
  assert.equal(derived.baseBranch, 'feature/legacy');
  assert.equal(await f.git(derived.absolutePath, 'rev-parse', 'HEAD'), expectedHead);
  assert.deepEqual(f.headers.get('caller'), f.header);
});

test('legacy compatibility accepts a physical Git-root alias but does not admit a new root binding', async (t) => {
  const f = await legacyCwdFixture(t, true);
  const alias = path.join(path.dirname(f.root), 'legacy-alias');
  await symlink(f.record.absolutePath, alias, 'junction');
  f.headers.set('caller', Object.freeze({ ...f.header, cwd: alias }));
  await f.enable();
  assert.equal(await f.real.readSessionHead({ workspaceId: 'ws', sessionId: 'caller' }),
    await f.git(f.record.absolutePath, 'rev-parse', 'HEAD'));
  await f.enable('', f.other);
  assert.equal((await f.run('clutch_send_message', { sessionId: 'caller', prompt: 'Continue' }, f.other)).accepted, true);
  f.headers.set('fresh', { sessionId: 'fresh', cwd: alias });
  await assert.rejects(f.real.bindSession({
    workspaceId: 'ws', worktreeId: f.record.worktreeId, sessionId: 'fresh',
  }), { code: 'SESSION_CWD_MISMATCH' });
  assert.equal(await readFile(f.shardPath, 'utf8'), f.originalShard);
});

test('legacy compatibility retains ownership, exact paths, binding and Workspace write gates', async (t) => {
  for (const scenario of ['foreign', 'sibling', 'unbound', 'detached', 'cleaned', 'workspace-missing', 'escaping']) {
    await t.test(scenario, async (t) => {
      const f = await legacyCwdFixture(t);
      await f.enable();
      if (scenario === 'foreign') f.headers.set('caller', { ...f.header, workspaceId: 'foreign' });
      if (scenario === 'sibling') f.headers.set('caller', { ...f.header, cwd: path.dirname(f.worktree.absolutePath) });
      if (scenario === 'unbound' || scenario === 'detached' || scenario === 'cleaned') {
        await f.sidecar.mutate('ws', (snapshot) => ({ result: undefined, snapshot: {
          ...snapshot,
          bindings: scenario === 'unbound' ? [] : snapshot.bindings.map((binding) => ({ ...binding, status: 'detached' })),
          worktrees: scenario === 'cleaned' ? snapshot.worktrees.map((record) => ({
            ...record, status: 'removed', diskCleanup: 'completed',
          })) : snapshot.worktrees,
        } }));
      }
      if (scenario === 'workspace-missing') await rm(f.nested, { recursive: true });
      if (scenario === 'escaping') {
        await rm(f.worktree.absolutePath, { recursive: true });
        await symlink(f.nested, f.worktree.absolutePath, 'junction');
      }
      const shard = await readFile(f.shardPath, 'utf8');
      const calls = f.calls.length;
      await assert.rejects(f.ctx.tools.get('clutch_send_message', f.agent).execute(
        { sessionId: 'caller', prompt: 'Must be rejected' }, { agent: f.agent, signal: f.signal },
      ));
      await assert.rejects(f.real.readSessionHead({ workspaceId: 'ws', sessionId: 'caller' }));
      assert.equal(f.calls.length, calls, 'No native message admission');
      assert.equal(await readFile(f.shardPath, 'utf8'), shard);
    });
  }
});

test('legacy Git-root Sessions on a healthy archived Worktree still receive follow-ups', async (t) => {
  const f = await legacyCwdFixture(t);
  await f.enable();
  await f.sidecar.mutate('ws', (snapshot) => ({ result: undefined, snapshot: {
    ...snapshot, worktrees: snapshot.worktrees.map((record) => ({ ...record, status: 'removed' })),
  } }));
  await f.enable('', f.other);
  assert.equal((await f.run('clutch_send_message', { sessionId: 'caller', prompt: 'Continue' }, f.other)).accepted, true);
});

test('delegated Session pushes one bounded result through native admission without monitoring', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const created = await f.run('clutch_new_worktree', { name: 'feature/report' });
  const dispatched = await f.run('clutch_span_worktree', {
    worktreeId: created.worktreeId,
    prompt: 'Implement and test',
  });
  assert.equal(dispatched.status, 'dispatched');
  const child = f.childAgents.get(dispatched.sessionId);
  const reportTool = f.ctx.tools.get('clutch_report_result', child);
  assert.ok(f.ctx.tools.get('clutch_report_result', child));
  assert.deepEqual(f.ctx.tools.schemas(child).map((tool) => tool.name), ['clutch_report_result']);
  assert.match((await f.enable('', child)).text, /6 added, 6 available/);
  assert.equal(f.ctx.tools.get('clutch_report_result', f.agent), undefined);
  const childPrompt = await f.ctx.systemPrompt.assemble({ scope: child });
  assert.match(JSON.stringify(childPrompt), /clutch_report_result/);
  assert.match(JSON.stringify(childPrompt), /caller/);
  const parentPrompt = await f.ctx.systemPrompt.assemble({ scope: f.agent });
  assert.match(JSON.stringify(parentPrompt), /user need not name a tool/);
  assert.match(JSON.stringify(parentPrompt), /Do not poll/);
  assert.equal(
    (await f.ctx.systemPrompt.assemble({ scope: f.other }))
      .sections.find((section) => section.name === 'clutch-worktree:delegation')?.text ?? '',
    '',
  );
  const before = f.calls.filter(([kind]) => kind === 'prompt').length;
  const report = { status: 'completed', summary: 'Implemented', evidence: 'node --test: 4 passed' };
  f.headers.get('caller').workspaceId = 'foreign';
  await assert.rejects(reportTool.execute(report, { agent: child, signal: f.signal }), /outside/);
  f.headers.get('caller').workspaceId = 'ws';
  const delivered = await f.run('clutch_report_result', report, child);
  assert.equal(delivered.status, 'admitted');
  const message = f.calls.filter(([kind]) => kind === 'prompt').at(-1)[1];
  assert.equal(message.sessionId, 'caller');
  assert.equal(message.mode, 'queue');
  assert.match(message.content[0].text, /"fromSessionId":"child"/);
  assert.match(message.content[0].text, /4 passed/);
  assert.ok(message.content[0].text.length < 4500);
  assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, before + 1);
  assert.equal(f.subscriptions.size, 0);
  for (const args of [
    { ...report, summary: 'x'.repeat(2001) },
    { ...report, summary: '😀'.repeat(1000) + 'a' },
    { ...report, parentSessionId: 'foreign' },
    { ...report, status: 'idle' },
  ]) {
    await assert.rejects(
      reportTool.execute(args, { agent: child, signal: f.signal }),
      /INVALID_ARGUMENTS/,
    );
  }
  const after = f.calls.filter(([kind]) => kind === 'prompt').length;
  f.headers.get('caller').workspaceId = 'foreign';
  await assert.rejects(
    reportTool.execute(report, { agent: child, signal: f.signal }),
    /REPORT_TASK_CLOSED/,
  );
  assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, after);
  await f.fiber.dispose();
  assert.deepEqual(f.ctx.tools.schemas(child), []);
  assert.equal(
    JSON.stringify(await f.ctx.systemPrompt.assemble({ scope: child })).includes(
      'This Session was delegated by',
    ),
    false,
  );
});

test('delegated reporting closes after an outcome and cannot leak into later user turns', async (t) => {
  for (const status of ['completed', 'blocked', 'failed']) {
    await t.test(status, async (t) => {
      const f = await fixture(t);
      await f.enable();
      const wt = await f.run('clutch_new_worktree', { name: 'feature/report-once' });
      const span = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Task' });
      const child = f.childAgents.get(span.sessionId);
      const reportTool = f.ctx.tools.get('clutch_report_result', child);
      await f.run('clutch_report_result', { status, summary: 'Outcome' }, child);
      const before = f.calls.filter(([kind]) => kind === 'prompt').length;
      await assert.rejects(reportTool.execute(
        { status: 'completed', summary: 'Unrelated later user task' },
        { agent: child, signal: f.signal },
      ), /REPORT_TASK_CLOSED/);
      assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, before);
      assert.equal(f.ctx.tools.get('clutch_report_result', child), reportTool);
      assert.match(JSON.stringify(await f.ctx.systemPrompt.assemble({ scope: child })), /in-memory report token/);
    });
  }
});

test('report admission failure preserves a deduplicated retry and reports blockers explicitly', async (t) => {
  let fail = false;
  const seen = new Set();
  const f = await fixture(t, {
    sessions: {
      async prompt(input) {
        if (fail && !seen.has(input.requestId)) {
          seen.add(input.requestId);
          throw new Error('transport failed after acceptance');
        }
        return { accepted: true };
      },
    },
  });
  await f.enable();
  const wt = await f.run('clutch_new_worktree', { name: 'feature/report-retry' });
  const span = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Task' });
  const child = f.childAgents.get(span.sessionId);
  fail = true;
  const args = {
    status: 'blocked',
    summary: 'Need human approval',
    evidence: 'No approval was granted automatically.',
  };
  const failed = await f.run('clutch_report_result', args, child);
  assert.equal(failed.status, 'prompt-failed');
  assert.match(failed.correction, /identical report/);
  assert.equal(
    (await f.run('clutch_report_result', { ...args, requestId: failed.requestId }, child)).status,
    'admitted',
  );
});

async function delegatedFixture(t, overrides = {}) {
  const f = await fixture(t, overrides);
  // PTC's callable surface is run_code; use its registered SDK handlers here
  // to exercise the same implementation while inspecting the assembled SDK.
  if (overrides.toolMode === 'ptc')
    f.run = (name, args, owner = f.agent) => f.ctx.tools.getRegistration(name, owner).execute(args, { agent: owner, signal: f.signal });
  await f.enable();
  const wt = await f.run('clutch_new_worktree', { name: 'feature/lifecycle' });
  const span = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Task' });
  const child = f.childAgents.get(span.sessionId);
  return {
    ...f,
    child,
    wt,
    span,
    reportTool: overrides.toolMode === 'ptc'
      ? f.ctx.tools.getRegistration('clutch_report_result', child)
      : f.ctx.tools.get('clutch_report_result', child),
  };
}

function consume(f, owner, requestId) {
  f.ctx.emit('session/event', { id: owner.session.id }, { type: 'turn/start', data: { turn: 2 } });
  f.ctx.emit('session/event', { id: owner.session.id }, {
    type: 'user/message', surfaceOp: 'append',
    data: requestId.startsWith('clutch-worktree:') || requestId.startsWith('clutch-worktree-report:')
      ? { id: relayMessageId(requestId), source: { kind: 'agent-message', form: 'relay', senderSessionId: f.relayInputs.get(requestId)?.sender.session.id ?? f.agent.session.id } }
      : { source: { kind: 'user', rpcId: requestId } },
  });
}

test('direct human input closes an unreported task and only parent dispatch reopens it', async (t) => {
  const f = await delegatedFixture(t);
  consume(f, f.child, 'human-question');
  await assert.rejects(f.reportTool.execute({ status: 'completed', summary: 'User work' },
    { agent: f.child, signal: f.signal }), /REPORT_TASK_CLOSED/);
  assert.equal(f.ctx.tools.get('clutch_report_result', f.child), f.reportTool);
  await f.enable('', f.child);
  assert.equal(f.ctx.tools.get('clutch_report_result', f.child), f.reportTool);
  await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Explicit follow-up' });
  assert.ok(f.ctx.tools.get('clutch_report_result', f.child));
  assert.equal((await f.run('clutch_report_result', { status: 'completed', summary: 'Follow-up done' }, f.child)).status, 'admitted');
  // The stable handler reads current authority; exhausted tokens still reject.
  await assert.rejects(f.reportTool.execute({ status: 'completed', summary: 'Stale handler' },
    { agent: f.child, signal: f.signal }), /REPORT_TASK_CLOSED/);
});

test('report-triggered turns block callback dispatch until fresh human input', async (t) => {
  const f = await delegatedFixture(t);
  await f.enable('', f.child);
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.child).execute(
    { sessionId: 'caller', prompt: 'Bypass reporting' }, { agent: f.child, signal: f.signal }), /DELEGATION_CYCLE/);
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.agent).execute(
    { sessionId: 'caller', prompt: 'Self callback' }, { agent: f.agent, signal: f.signal }), /DELEGATION_CYCLE/);
  await f.run('clutch_report_result', { status: 'completed', summary: 'Done' }, f.child);
  const before = f.calls.length;
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.agent).execute(
    { sessionId: 'child', prompt: 'Automatic acknowledgement' }, { agent: f.agent, signal: f.signal }), /DELEGATION_CALLBACK_BLOCKED/);
  await assert.rejects(f.ctx.tools.get('clutch_span_worktree', f.agent).execute(
    { worktreeId: f.wt.worktreeId, prompt: 'Automatic redispatch' }, { agent: f.agent, signal: f.signal }), /DELEGATION_CALLBACK_BLOCKED/);
  assert.equal(f.calls.length, before);
  consume(f, f.agent, 'human-follow-up');
  await f.run('clutch_send_message', { sessionId: 'child', prompt: 'New requested task' });
  assert.equal((await f.run('clutch_report_result', { status: 'completed', summary: 'New task done' }, f.child)).status, 'admitted');
});

test('queued tasks cannot report before consumption and old dispatch retries cannot reopen them', async (t) => {
  const f = await delegatedFixture(t, { deferConsumption: true });
  const args = { status: 'completed', summary: 'Done' };
  await assert.rejects(f.reportTool.execute(args, { agent: f.child, signal: f.signal }), /REPORT_TASK_NOT_STARTED/);
  consume(f, f.child, f.span.requestId);
  await f.run('clutch_report_result', args, f.child);
  await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Task', requestId: f.span.requestId });
  assert.equal(f.ctx.tools.get('clutch_report_result', f.child), f.reportTool);
  consume(f, f.child, f.span.requestId);
  await assert.rejects(f.reportTool.execute(args, { agent: f.child, signal: f.signal }), /REPORT_TASK_CLOSED/);
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.agent).execute(
    { sessionId: 'child', prompt: 'Different', requestId: f.span.requestId },
    { agent: f.agent, signal: f.signal }), /DELEGATION_RETRY_MISMATCH/);
});

test('uncertain report admission locks content and rejects duplicate concurrent reports', async (t) => {
  let release;
  let started;
  let reportRequestId;
  const entered = new Promise((resolve) => { started = resolve; });
  let fail = true;
  const f = await delegatedFixture(t, { sessions: { async prompt(input) {
    if (input.requestId.startsWith('clutch-worktree-report:') && fail) {
      reportRequestId = input.requestId;
      started();
      await new Promise((resolve) => { release = resolve; });
      throw new Error('uncertain admission');
    }
    return { accepted: true };
  } } });
  const args = { status: 'blocked', summary: 'Need help' };
  const first = f.run('clutch_report_result', args, f.child);
  await entered;
  await assert.rejects(f.reportTool.execute(args, { agent: f.child, signal: f.signal }), (error) => {
    assert.match(error.message, /REPORT_RETRY_REQUIRED/);
    assert.match(error.message, /Correction: Retry the identical report with its original requestId/);
    assert.doesNotMatch(error.message, /[Oo]mit requestId/);
    return true;
  });
  await assert.rejects(f.reportTool.execute({ ...args, requestId: reportRequestId },
    { agent: f.child, signal: f.signal }), /REPORT_IN_PROGRESS/);
  release();
  const failed = await first;
  await assert.rejects(f.reportTool.execute({ ...args, summary: 'Changed', requestId: failed.requestId },
    { agent: f.child, signal: f.signal }), /REPORT_RETRY_REQUIRED/);
  fail = false;
  assert.equal((await f.run('clutch_report_result', { ...args, requestId: failed.requestId }, f.child)).status, 'admitted');
});

test('ordinary plugin messages cannot authorize callback chains or preserve old reporting', async (t) => {
  const f = await delegatedFixture(t);
  f.headers.set('other', { sessionId: 'other', workspaceId: 'ws', cwd: '/project' });
  await f.enable('', f.other);
  await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Unrelated message' }, f.other);
  await assert.rejects(f.reportTool.execute({ status: 'completed', summary: 'Unrelated' },
    { agent: f.child, signal: f.signal }), /REPORT_TASK_CLOSED/);
  await f.enable('', f.child);
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.child).execute(
    { sessionId: 'other', prompt: 'Callback' }, { agent: f.child, signal: f.signal }), /DELEGATION_CALLBACK_BLOCKED/);
  consume(f, f.child, 'clutch-worktree-report:lost-on-restart');
  await assert.rejects(f.ctx.tools.get('clutch_span_worktree', f.child).execute(
    { worktreeId: f.wt.worktreeId, prompt: 'Callback' }, { agent: f.child, signal: f.signal }), /DELEGATION_CALLBACK_BLOCKED/);
});

test('nested delegates cannot message ancestors even after the intermediate Agent is disposed', async (t) => {
  let f;
  let counter = 0;
  f = await fixture(t, { sessions: { async create(input) {
    const sessionId = `child-${++counter}`;
    f.headers.set(sessionId, { sessionId, cwd: input.cwd });
    return { sessionId };
  } } });
  await f.enable();
  const wt = await f.run('clutch_new_worktree', { name: 'feature/nested' });
  const span = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Task' });
  const child = f.childAgents.get(span.sessionId);
  await f.enable('', child);
  const nested = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Nested task' }, child);
  const grandchild = f.childAgents.get(nested.sessionId);
  await f.enable('', grandchild);
  f.ctx.emit('agent/disposed', { agent: child });
  const before = f.calls.length;
  await assert.rejects(f.ctx.tools.get('clutch_send_message', grandchild).execute(
    { sessionId: 'caller', prompt: 'Ancestor callback' }, { agent: grandchild, signal: f.signal }), /DELEGATION_CYCLE/);
  assert.equal(f.calls.length, before);
});

test('consuming report tokens preserves native and PTC prompt assemblies across follow-ups', async (t) => {
  for (const toolMode of ['native', 'ptc']) await t.test(toolMode, async (t) => {
    const f = await delegatedFixture(t, { toolMode });
    const assemble = () => f.ctx.systemPrompt.assemble({ scope: f.child });
    const before = await assemble();
    const tool = f.reportTool;
    await f.run('clutch_report_result', { status: 'completed', summary: 'Done' }, f.child);
    assert.deepEqual(await assemble(), before);
    const currentReport = toolMode === 'ptc'
      ? f.ctx.tools.getRegistration('clutch_report_result', f.child)
      : f.ctx.tools.get('clutch_report_result', f.child);
    assert.equal(currentReport, tool);
    consume(f, f.child, 'human-input');
    assert.deepEqual(await assemble(), before);
    consume(f, f.agent, 'human-follow-up');
    await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Next task' });
    assert.deepEqual(await assemble(), before);
    assert.equal((await f.run('clutch_report_result', { status: 'completed', summary: 'Next done' }, f.child)).status, 'admitted');
    assert.deepEqual(await assemble(), before);
  });
});

test('historical replacements and context do not close tasks; mixed input favors the human', async (t) => {
  const f = await delegatedFixture(t, { deferConsumption: true });
  consume(f, f.child, f.span.requestId);
  for (const event of [
    { type: 'user/message', surfaceOp: 'replace', data: { source: { kind: 'user', rpcId: 'old-human' } } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'plugin', plugin: 'context' } } },
    { type: 'turn/end', data: { turn: 2 } },
  ]) f.ctx.emit('session/event', { id: 'child' }, event);
  assert.ok(f.ctx.tools.get('clutch_report_result', f.child));
  const result = await f.run('clutch_report_result', { status: 'completed', summary: 'Done' }, f.child);
  for (const ids of [[result.requestId, 'human'], ['human', result.requestId]]) {
    f.ctx.emit('session/event', { id: 'caller' }, { type: 'turn/start', data: { turn: 3 } });
    for (const rpcId of ids) f.ctx.emit('session/event', { id: 'caller' }, {
      type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId } },
    });
    assert.equal((await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Human follow-up' })).status, 'admitted');
  }
  consume(f, f.agent, result.requestId);
  f.ctx.emit('session/event', { id: 'caller' }, { type: 'turn/start', data: { turn: 4 } });
  await assert.rejects(f.ctx.tools.get('clutch_send_message', f.agent).execute(
    { sessionId: 'child', prompt: 'Empty-turn callback' }, { agent: f.agent, signal: f.signal }), /DELEGATION_CALLBACK_BLOCKED/);
});

test('human input during asynchronous reporting setup leaves the stable tool without a token', async (t) => {
  let f;
  let childReads = 0;
  f = await fixture(t, { dsh: { async getSession(id) {
    if (id === 'child' && ++childReads === 2) consume(f, f.childAgents.get(id), 'human-interruption');
    return f.headers.get(id);
  } } });
  await f.enable();
  const wt = await f.run('clutch_new_worktree', { name: 'feature/setup-race' });
  const span = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Task' });
  assert.equal(span.status, 'dispatched');
  const child = f.childAgents.get(span.sessionId);
  const tool = f.ctx.tools.get('clutch_report_result', child);
  assert.ok(tool);
  await assert.rejects(tool.execute({ status: 'completed', summary: 'Stale task' },
    { agent: child, signal: f.signal }), /REPORT_TASK_CLOSED/);
});

test('a delayed report settlement cannot spend a newly dispatched token', async (t) => {
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const f = await delegatedFixture(t, { sessions: { async prompt(input) {
    if (input.requestId.startsWith('clutch-worktree-report:')) {
      entered();
      await new Promise((resolve) => { release = resolve; });
    }
    return { accepted: true };
  } } });
  const old = f.run('clutch_report_result', { status: 'completed', summary: 'Old task' }, f.child);
  await started;
  consume(f, f.child, 'human-interruption');
  await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Replacement task' });
  release();
  assert.equal((await old).status, 'admitted');
  const secondStarted = new Promise((resolve) => { entered = resolve; });
  const next = f.run('clutch_report_result', { status: 'completed', summary: 'Replacement task' }, f.child);
  await secondStarted;
  release();
  assert.equal((await next).status, 'admitted');
});

test('report authorization awaits cannot switch an old invocation onto a new token', async (t) => {
  let f;
  let freeze = false;
  let resume;
  let entered;
  const frozen = new Promise((resolve) => { entered = resolve; });
  f = await fixture(t, { dsh: { async getSession(id) {
    if (id === 'child' && freeze) {
      freeze = false;
      entered();
      await new Promise((resolve) => { resume = resolve; });
    }
    return f.headers.get(id);
  } } });
  await f.enable();
  const wt = await f.run('clutch_new_worktree', { name: 'feature/report-authorization-race' });
  const span = await f.run('clutch_span_worktree', { worktreeId: wt.worktreeId, prompt: 'Task' });
  f.child = f.childAgents.get(span.sessionId);
  f.reportTool = f.ctx.tools.get('clutch_report_result', f.child);
  freeze = true;
  const old = f.reportTool.execute({ status: 'completed', summary: 'Old invocation' },
    { agent: f.child, signal: f.signal });
  await frozen;
  consume(f, f.child, 'human-interruption');
  await f.run('clutch_send_message', { sessionId: 'child', prompt: 'Replacement task' });
  const rejected = assert.rejects(old, /REPORT_TASK_CLOSED/);
  resume();
  await rejected;
  assert.equal((await f.run('clutch_report_result', { status: 'completed', summary: 'New task' }, f.child)).status, 'admitted');
});

test('schema exposes flat targets and fields without a JSON Schema dialect', async (t) => {
  const f = await fixture(t);
  await f.enable();
  const span = f.ctx.tools.get('clutch_span_worktree', f.agent);
  assert.equal(span.parameters.type, 'object');
  assert.equal(span.parameters.oneOf, undefined);
  assert.deepEqual(span.parameters.required, ['prompt']);
  assert.ok(span.parameters.properties.worktreeId);
  assert.ok(span.parameters.properties.name);
  // Deliberately permissive wire shape; exact-one is enforced before business effects.
  assert.deepEqual(validateJsonSchemaValue(span.parameters, { prompt: 'Task' }), []);
  assert.deepEqual(validateJsonSchemaValue(span.parameters, { prompt: 'Task', worktreeId: 'wt', name: 'demo' }), []);
  assert.match(JSON.stringify(span.parameters), /never a string/);
  await assert.rejects(
    span.execute(
      { worktreeId: 'wt', name: 'demo', prompt: 'Task' },
      { agent: f.agent, signal: f.signal },
    ),
    /exactly one/,
  );
  assert.deepEqual(f.calls, []);
});
