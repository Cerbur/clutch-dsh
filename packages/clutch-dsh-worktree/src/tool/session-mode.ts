import {
  LEGACY_REPORT_TOOL_ID,
  LEGACY_WORKTREE_TOOL_IDS,
  WORKTREE_TOOL_IDS,
  type WorktreeToolId,
  toLegacyWorktreeToolIds,
  toNewWorktreeToolIds,
} from '../contract/tool-settings.js';
import type { CallingAgent } from './types.js';

export const NEW_WORKTREE_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(WORKTREE_TOOL_IDS);
export const LEGACY_WORKTREE_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  ...LEGACY_WORKTREE_TOOL_IDS,
  LEGACY_REPORT_TOOL_ID,
]);

const NEW_SYSTEM_PATTERN = /\bclutch_worktree_(?:create|list|spawn|models|sessions|send)\b/;
const LEGACY_SYSTEM_PATTERNS = [
  /\bclutch_(?:new_worktree|list_worktrees|span_worktree|list_models|list_sessions|send_message|report_result)\s*\(/,
  /prefer these enabled plugin tools:[^\n]*\bclutch_(?:new_worktree|list_worktrees|span_worktree|list_models|list_sessions|send_message)\b/,
  /call clutch_report_result\(\{ status, summary/,
];

/**
 * Inspect native Session history (native tool declarations, assistant tool-calls,
 * and system PTC SDK/guidance — never user prompts) to classify resumed Sessions.
 * Returns 'legacy' for Sessions that already used deprecated tools, 'new' for
 * Sessions already using the new tools, and undefined for fresh Sessions.
 */
interface InspectableSession {
  readonly id: string;
  readonly toolHistory?: () => {
    readonly tools?: readonly { readonly name?: unknown }[];
    readonly updates?: readonly { readonly additions?: readonly { readonly name?: unknown }[] }[];
  };
  readonly requestHeader?: () => { readonly tools?: readonly { readonly name?: unknown }[] } | undefined;
  readonly deriveMessages?: () => readonly { readonly role?: unknown; readonly content?: unknown }[];
}

export function detectSessionToolGeneration(agent: CallingAgent): 'legacy' | 'new' | undefined {
  const session = agent.session as InspectableSession;
  let sawLegacy = false;
  let sawNew = false;
  const inspectName = (name: unknown) => {
    if (typeof name !== 'string') return;
    if (NEW_WORKTREE_TOOL_NAME_SET.has(name)) sawNew = true;
    else if (LEGACY_WORKTREE_TOOL_NAME_SET.has(name)) sawLegacy = true;
  };
  try {
    const history = session.toolHistory?.();
    if (history) {
      for (const tool of history.tools ?? []) inspectName(tool?.name);
      for (const update of history.updates ?? []) {
        for (const tool of update?.additions ?? []) inspectName(tool?.name);
      }
    }
  } catch {
    /* Fall back to other session signals when stubbed or unavailable. */
  }
  try {
    const header = session.requestHeader?.();
    for (const tool of header?.tools ?? []) inspectName(tool?.name);
  } catch {
    /* Ignore stub/unavailable header reads. */
  }
  try {
    const messages = session.deriveMessages?.();
    for (const message of messages ?? []) {
      if (!message || !Array.isArray(message.content)) continue;
      if (message.role === 'assistant') {
        for (const block of message.content) {
          if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool-call') {
            inspectName((block as { name?: unknown }).name);
          }
        }
      } else if (message.role === 'system') {
        for (const block of message.content) {
          if (
            block &&
            typeof block === 'object' &&
            (block as { type?: unknown }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string'
          ) {
            const text = (block as { text: string }).text;
            if (NEW_SYSTEM_PATTERN.test(text)) sawNew = true;
            if (LEGACY_SYSTEM_PATTERNS.some((pattern) => pattern.test(text))) sawLegacy = true;
          }
        }
      }
    }
  } catch {
    /* Ignore stub/unavailable derived message reads. */
  }
  if (sawNew) return 'new';
  if (sawLegacy) return 'legacy';
  return undefined;
}

export function mapSelectionForGeneration(
  tools: readonly WorktreeToolId[],
  legacy: boolean,
): readonly string[] {
  return legacy ? toLegacyWorktreeToolIds(tools) : toNewWorktreeToolIds(tools);
}
