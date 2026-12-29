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

// Match only real DSH PTC SDK declarations (`Available \`run_code\` tool \`...\`:` or line-start
// `tools.<name>:` / `  <name>:` property declarations) and exact plugin guidance prefixes.
// Never match bare words so `Deprecated: use clutch_worktree_*` JSDoc comments or workspace rules
// cannot misclassify an existing legacy Session.
const NEW_TOOL_RE = 'clutch_worktree_(?:create|list|spawn|models|sessions|send)';
const LEGACY_TOOL_RE =
  'clutch_(?:new_worktree|list_worktrees|span_worktree|list_models|list_sessions|send_message|report_result)';

const NEW_SYSTEM_PATTERNS = [
  new RegExp('^Available `run_code` tool `' + NEW_TOOL_RE + '`:$', 'm'),
  new RegExp('^\\s*(?:tools\\.)?' + NEW_TOOL_RE + '\\s*:', 'm'),
  new RegExp(
    '^For Worktree management and Session collaboration in this Workspace, prefer these enabled plugin tools:[^\\n]*\\b' +
      NEW_TOOL_RE +
      '\\b',
    'm',
  ),
];
const LEGACY_SYSTEM_PATTERNS = [
  new RegExp('^Available `run_code` tool `' + LEGACY_TOOL_RE + '`:$', 'm'),
  new RegExp('^\\s*(?:tools\\.)?' + LEGACY_TOOL_RE + '\\s*:', 'm'),
  new RegExp(
    '^For Worktree operations in this Workspace, prefer these enabled plugin tools:[^\\n]*\\b' +
      LEGACY_TOOL_RE +
      '\\b',
    'm',
  ),
  /^This Session was delegated by [^\n]+\. The Host grants one in-memory report token per active delegated task\.[^\n]*clutch_report_result/m,
];

interface InspectableSession {
  readonly id: string;
  readonly toolHistory?: () => {
    readonly tools?: readonly { readonly name?: unknown }[];
    readonly updates?: readonly { readonly additions?: readonly { readonly name?: unknown }[] }[];
  };
  readonly requestHeader?: () => { readonly tools?: readonly { readonly name?: unknown }[] } | undefined;
  readonly deriveMessages?: () => readonly { readonly role?: unknown; readonly content?: unknown }[];
}

/**
 * Classify resumed Sessions in two layers:
 * 1. Authoritative structured signals (`toolHistory()`, `requestHeader().tools`, assistant
 *    `tool-call` blocks) take strict precedence and are never overridden by system prose.
 * 2. Structured PTC SDK declarations and exact plugin guidance in `system` messages (for PTC
 *    Sessions whose native tool list contains only `run_code`), never matching user messages,
 *    JSDoc deprecation comments, or arbitrary workspace documentation text.
 */
export function detectSessionToolGeneration(agent: CallingAgent): 'legacy' | 'new' | undefined {
  const session = agent.session as InspectableSession;
  let structuredLegacy = false;
  let structuredNew = false;
  const inspectStructured = (name: unknown) => {
    if (typeof name !== 'string') return;
    if (NEW_WORKTREE_TOOL_NAME_SET.has(name)) structuredNew = true;
    else if (LEGACY_WORKTREE_TOOL_NAME_SET.has(name)) structuredLegacy = true;
  };
  try {
    const history = session.toolHistory?.();
    if (history) {
      for (const tool of history.tools ?? []) inspectStructured(tool?.name);
      for (const update of history.updates ?? []) {
        for (const tool of update?.additions ?? []) inspectStructured(tool?.name);
      }
    }
  } catch {
    /* Fall back to other session signals when stubbed or unavailable. */
  }
  try {
    const header = session.requestHeader?.();
    for (const tool of header?.tools ?? []) inspectStructured(tool?.name);
  } catch {
    /* Ignore stub/unavailable header reads. */
  }
  let messages: readonly { readonly role?: unknown; readonly content?: unknown }[] | undefined;
  try {
    messages = session.deriveMessages?.();
  } catch {
    /* Ignore stub/unavailable derived message reads. */
  }
  for (const message of messages ?? []) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool-call') {
        inspectStructured((block as { name?: unknown }).name);
      }
    }
  }
  if (structuredNew) return 'new';
  if (structuredLegacy) return 'legacy';

  let systemLegacy = false;
  let systemNew = false;
  for (const message of messages ?? []) {
    if (message?.role !== 'system' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        const text = (block as { text: string }).text;
        if (NEW_SYSTEM_PATTERNS.some((pattern) => pattern.test(text))) systemNew = true;
        if (LEGACY_SYSTEM_PATTERNS.some((pattern) => pattern.test(text))) systemLegacy = true;
      }
    }
  }
  if (systemNew) return 'new';
  if (systemLegacy) return 'legacy';
  return undefined;
}

export function mapSelectionForGeneration(
  tools: readonly WorktreeToolId[],
  legacy: boolean,
): readonly string[] {
  return legacy ? toLegacyWorktreeToolIds(tools) : toNewWorktreeToolIds(tools);
}
