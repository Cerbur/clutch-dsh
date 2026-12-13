import AgentRegistry from '@deepseek-ai/dsh-agent';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { loadSessionStore } from './session-store.mjs';

const { SessionStore, sessionStorePackage } = await loadSessionStore();
export const sessionPlugins = new Map([
  [sessionStorePackage, SessionStore],
  ['@deepseek-ai/dsh-session-data-persisted', PersistedSessionDataService],
  ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
  ['@deepseek-ai/dsh-agent', AgentRegistry],
]);

export async function installSessionSupport(ctx) {
  for (const plugin of sessionPlugins.values()) await ctx.plugin(plugin);
}

async function enterSession(ctx, data, mode) {
  ctx.effect(() => () => data.close());
  const session = ctx.sessions.prepare(data, { mode });
  // Flush the seed or resume marker before entry. The persistence listener writes live events.
  await data.flush();
  const detach = ctx.sessions.enter(session);
  ctx.effect(() => detach);
  ctx.sessions.announce(session);
  return session;
}

export async function createSession(ctx, id, { meta } = {}) {
  return enterSession(ctx, await ctx.sessionData.create(id, meta), 'create');
}

export async function restoreSession(ctx, id) {
  return enterSession(ctx, await ctx.sessionData.open(id, { mode: 'write' }), 'restore');
}

export async function forkSession(ctx, parent, id) {
  const data = await parent.readonlyView().fork(id, { at: SessionSeq(parent.seq - 1) });
  return enterSession(ctx, data, 'create');
}
