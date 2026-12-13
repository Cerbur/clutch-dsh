import type { SessionBinding } from '../contract/index.js';

// Keep native creation and Remote fork binding independent of optional Agent tools.
type Target = Pick<SessionBinding, 'workspaceId' | 'worktreeId'>;
type Refresh = (signal: AbortSignal, target?: Target) => Promise<void>;
interface Selection {
  refresh: Refresh;
  pending(): Promise<unknown> | undefined;
}
const selections = new WeakMap<object, Selection>();

export function onSessionBound(agent: object, refresh: Refresh, pending: Selection['pending']): () => void {
  const selection = { refresh, pending };
  selections.set(agent, selection);
  return () => {
    if (selections.get(agent) === selection) selections.delete(agent);
  };
}

export async function sessionBound(agent: object, signal: AbortSignal, target?: Target): Promise<void> {
  await selections.get(agent)?.refresh(signal, target);
}

/** A plugin sender can wait before insertion without taking Forge's maintenance slot. */
export function pendingSessionTools(agent: object): Promise<unknown> | undefined {
  return selections.get(agent)?.pending();
}
