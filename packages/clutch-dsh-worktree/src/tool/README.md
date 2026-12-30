# Worktree tools

Internal Node-only module loaded by the Host; not a separate workspace package.

## Default tools (new Sessions)

Each new tool file owns its input schema, output schema, description and handler:

- `worktree-create.ts` (`clutch_worktree_create`)
- `worktree-list.ts` (`clutch_worktree_list`)
- `worktree-spawn.ts` (`clutch_worktree_spawn`)
- `worktree-models.ts` (`clutch_worktree_models`)
- `worktree-sessions.ts` (`clutch_worktree_sessions`)
- `worktree-send.ts` (`clutch_worktree_send`)

New tools are enabled by default for new Sessions (including spawned Worktree Sessions) and
support open bidirectional multi-turn collaboration over DSH native `agent-message`/`relay`
without one-shot report tokens, callback dispatch blocks, or ancestry-reply bans. Hard
Workspace isolation, physical cwd/binding authorization, self-send rejection, model
validation and partial-failure preservation remain enforced.

## Deprecated legacy tools (existing Sessions)

Retained and marked `@deprecated` so resumed Sessions that already used them continue working:

- `new-worktree.ts` (`clutch_new_worktree`)
- `list-worktrees.ts` (`clutch_list_worktrees`)
- `span-worktree.ts` (`clutch_span_worktree`)
- `list-models.ts` (`clutch_list_models`)
- `list-sessions.ts` (`clutch_list_sessions`)
- `send-message.ts` (`clutch_send_message`)
- `report-result.ts` (`clutch_report_result`, legacy delegated Sessions only)

## Shared infrastructure

- `index.ts` owns activation, automatic setup, new-vs-legacy routing and scoped lifetimes.
- `session-mode.ts` inspects native Session tool history, assistant tool-calls and system
  SDK/guidance (never user messages) to route older Sessions to legacy tools and fresh
  Sessions to the new tools.
- `delegation.ts` owns the legacy in-memory report token, retry provenance and callback
  guards used solely by deprecated legacy tools.
- `guidance.ts` supplies model-visible workflow guidance through native system prompt sections.
- `errors.ts` explains failures and recovery with correct invocation examples.
- `schema.ts` projects Zod inputs into DSH's native/PTC schema subset; the original parser
  retains strict execution validation.
- `context.ts`, `inputs.ts`, `outputs.ts`, `agent-relay.ts`, `native-session.ts`, `history.ts`,
  `wire-schema.ts` and `types.ts` provide shared ownership validation, native relay delivery,
  read-only status projection and schema fragments.

The Host supplies physical path identity checks and native ports. Tool execution never modifies
DSH data directly, and Provider code never imports this module.
