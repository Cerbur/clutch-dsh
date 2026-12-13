import * as session from '@deepseek-ai/dsh-session';

// Only test compositions construct a store; title itself consumes ctx.sessions.
export async function loadSessionStore({
  sessionModule = session,
  resolve = (name) => import.meta.resolve(name),
  load = (url) => import(url),
} = {}) {
  if (typeof sessionModule.default === 'function') {
    return { SessionStore: sessionModule.default, sessionStorePackage: '@deepseek-ai/dsh-session' };
  }
  const sessionStorePackage = '@deepseek-ai/dsh-session-store';
  let url;
  try {
    url = resolve(sessionStorePackage);
  } catch (cause) {
    if (cause.code !== 'ERR_MODULE_NOT_FOUND') throw cause;
    throw new Error(
      'This host has no dsh-session plugin. Declare and install @deepseek-ai/dsh-session-store at the same DSH version for this test composition.',
      { cause },
    );
  }
  // Do not catch import failures: missing transitive dependencies are real errors.
  const store = await load(url);
  if (typeof store.default !== 'function') {
    throw new Error(
      '@deepseek-ai/dsh-session-store must default-export the SessionStore service class',
    );
  }
  return { SessionStore: store.default, sessionStorePackage };
}
