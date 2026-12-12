// A new Agent exists in Local before its first Worktree binding. Keep the
// browser creation path independent of the optional Agent tool module.
const refreshers = new WeakMap<object, (signal: AbortSignal) => Promise<void>>();

export function onSessionBound(agent: object, refresh: (signal: AbortSignal) => Promise<void>): () => void {
  refreshers.set(agent, refresh);
  return () => {
    if (refreshers.get(agent) === refresh) refreshers.delete(agent);
  };
}

export async function sessionBound(agent: object, signal: AbortSignal): Promise<void> {
  await refreshers.get(agent)?.(signal);
}
