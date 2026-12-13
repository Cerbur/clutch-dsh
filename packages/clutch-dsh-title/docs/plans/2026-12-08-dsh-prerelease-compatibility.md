# DSH RC and alpha compatibility follow-up

## 2026-12-13 browser and settings review

Ran the published DSH 0.3.0-rc.1 Web CLI on loopback in a separate `DSH_HOME`.
The linked package was the clean matrix build from this worktree. Its `src`
matched the worktree byte for byte. A local adapter advertised UI Fixture in
the model picker. Playwright CLI 0.1.26 drove headless Google Chrome using the
normal Web UI. Sessions started by sending messages in the composer.

| Browser exercise                                                                     | Observed result                                                                                                                                                                                                                       | Screenshot numbers |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| First prompt, invalid JSON then successful retry                                     | Sidebar and header showed `1213\|功能\|Browser verification`. Statistics showed 2 calls, 24 input, 12 output, 36 total. The error log showed one incident, one retry, one recovery and the rejected response.                         | 01–04              |
| Read-only default, duplicate, malformed YAML, unknown field, save, edit and activate | Invalid drafts disabled Save. Saving kept default selected. Activation and page reload preserved the edited literal template. The next session displayed `UI \| VERIFIED` without a title-model call.                                 | 05–08              |
| Rename, disable templates, send another first prompt                                 | Rename survived reload. With templates off, the title became `Plain UI title` for a new session. Totals rose to 3 calls and 54 tokens.                                                                                                | 09–12              |
| Cancel and confirm both resets, retry menu, template deletion and creation           | Cancellation retained counts. Each reset cleared its own data and survived reload. Tested retry options 0–3. Re-enabling restored the selection. Deleting the active copy selected default. Activated emoji and saved a new template. | 13–15              |
| Restart with a Home override, edit settings, reload                                  | Titles and cleared counters survived restart. Home values took precedence. The profile's template remained available.                                                                                                                 | 16–17              |
| Narrow and desktop layouts, language switch                                          | Checked light and dark rendering, Chinese and English section mounting, and a 390 × 844 dark editor with no horizontal overflow. Desktop was 1440 × 980.                                                                              | 18–22              |
| Follow-up message, rename pin, plain generation and persistence                      | A renamed title survived a second message and reload. The plain executor used 64 output tokens as its cap. Re-enabling restored the saved template.                                                                                   | 23–26              |

The standard rc.1 sidebar exposed Rename and no refresh action. Explicit
refresh remains covered at the native service level. No interactive Desktop
app, physical mobile device, non-Chromium engine, or external model was tested.
The browser checks were run separately from `test:compat`.

Settings writes went to `$DSH_HOME/profiles/web/cordis.patch.yml` and the root
entry list in the Web profile's `cordis.yml` stayed empty. With an existing
`clutch-dsh-title` config override in `$DSH_HOME/cordis.patch.yml`, changing
the retry count from 2 to 0 updated Home while the profile patch stayed
byte-identical. This comparison was taken after the separate language change,
which writes its own locale entry. Both README files now describe these layers.
The [upstream config editor](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/boot/config-editor/src/index.ts#L117-L130)
selects the write target for the composed entry.

Re-ran `pnpm test:compat --versions 0.3.0-rc.1` in the package. Build,
typecheck, all 192 tests and 13 Web checks passed, including a new assertion
for profile writes and a Home override across restart. README parity checks
both file paths. The scoped ESLint, Prettier and Git whitespace checks passed.

Local evidence is separate from the repository. The browser report is
`/tmp/title-f94a-ui-rc1/evidence/results.json`. The adjacent screenshots,
Playwright stages, console summaries, model call log and patch comparisons
are archived in `/tmp/title-f94a-ui-rc1/title-ui-rc1.zip`. The automated
matrix report is `/tmp/title-f94a-rc1-ui-review/results.json`.

## 2026-12-12 update for DSH 0.3.0-rc.1

The current minimum is `0.3.0-rc.1`. The December 8 results below are historical.
Both explicit matrix inputs and local tag discovery now enforce the new floor.
The DSH peer range is `>=0.3.0-rc.1`. The previous range rejected this prerelease.
The development pins match the new baseline, except for the isolated legacy
SettingsProvider adapter used by settings tests. The plugin version is unchanged.

Checked [the release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1)
at `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87` and the published CLI.
Issue #20 concerns worktree's record helpers. Title does not call them or replace
the host's session store. The production provider and patch require no changes.

On the first rc.1 run, 37 of 192 tests failed. Running
`node --test --test-name-pattern "apply registers" test/composition.test.mjs`
showed that `ctx.sessionTitle` was undefined. The
[projection registry](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/session/session-projection/src/index.ts#L316)
requires `sessionData`. Without it, the projection registry, agent registry,
and title service never activate. The standard Web profile already supplies it.

Direct and Loader test compositions now share the same native store, persisted
SessionData, projection, and agent services. The fixtures use the service to
create and fork sessions, flush the initial data before entry, and let the host
persist live events. The restart check opens the stored session for writing,
enters it in restore mode, and checks the projected title and model call count.
These services are development dependencies only.

Run with Node.js 26.14.0 and pnpm 10.32.1 from the workspace root.

```bash
pnpm --filter @cerbur/clutch-dsh-title test:compat --versions 0.3.0-rc.1
```

On December 12 the clean build, 192 package tests, typecheck, and 12 Web checks
passed. After restarting Web, the restored session was live in the store and its
projected title was `Refreshed title`. The deterministic adapter received zero
requests during re-entry. No external model or interactive browser was used.

## December 8 baseline

This extended the host inventory and fixture assumptions in
[the 0.2.1 RC matrix](2026-10-17-dsh-021-rc-matrix.md). At that point the provider
policy, repair protocol, persisted formats, and minimum host remained unchanged.

## Reproduction and findings

On 2026-12-08, npm reported `latest/next=0.2.2-rc.5` and
`alpha=0.2.3-alpha.4`. The original command
`node scripts/test-dsh-compat.mjs --versions 0.2.2-rc.5,0.2.3-alpha.4`
failed before installing a host because discovery and validation only accepted
`0.2.1-rc.N`.

Opening that version gate exposed test-fixture incompatibilities:

- Alpha no longer default-exports a SessionStore from dsh-session. Native test
  compositions must mount the declared dsh-session-store package instead.
- Newer native title services require the real agent registry. Alpha creates
  sessions through SessionData, prepare, enter, and announce rather than the
  removed store create/fork helpers. Fixtures use native array data and native
  fork construction, retaining all title and inherited-event assertions.
- Include now exposes parseEntryYaml and returns a patch result containing data.
  Tests select those public capabilities while retaining the old RC path.
- Combining alpha services with development-pinned Cordis produced undefined
  service names. The matrix now selects Cordis/Loader/Include from the exact CLI
  package metadata. Other direct dependencies retain their lockfile versions,
  including title's production schemastery dependency.
- macOS can report EPERM for the process-group signal-0 existence probe while
  stopping the temporary server. EPERM means the group still exists; cleanup
  keeps waiting and retains its bounded termination/escalation behavior.

Title's production sources do not import pluginRecordOf, appendPluginRecord,
or the removed dsh-session default, and its patch does not mount the old session
package. Issue #20's removed-record-helper failure was not reproduced in title.
No production runtime shim or store dependency is introduced.

A separate installation issue was confirmed with semver: `>=0.2.1-rc.1`
rejects both `0.2.2-rc.5` and `0.2.3-alpha.4`. DSH peer ranges now explicitly
include those release lines; the Cordis peer also accepts the host's alpha.
Development DSH pins stay at 0.2.1-rc.2. The only lockfile addition is title's
direct semver test dependency, using an already locked package/snapshot.

The matrix declares same-version store/data/agent development dependencies in
the temporary package only when host capabilities require them. It does not add
an optional production store peer that could resolve alpha into an old RC host.
Missing split-package resolution has an actionable error; actual import,
transitive dependency, and invalid-export errors propagate unchanged.

## Verification procedure

Use Node.js supported by the selected host; this run uses 26.14.0, satisfying
alpha's `^24.22.3 || >=26.13.1` requirement. Use pnpm 10.32.1 for the repository
lockfile and package checks.

```bash
pnpm --filter @cerbur/clutch-dsh-title test:compat \
  --versions 0.2.1-rc.2,0.2.2-rc.5,0.2.3-alpha.4
```

The runner checks exact CLI/direct DSH package identities, clean build, the full
title test suite, typecheck, real Loader activation, automatic generation,
refresh, repair, deterministic and plain titles, settings ownership, statistics
and diagnostics, native persistence validation, authenticated HTTP RPC, browser
resource delivery, and restart recovery. Custom LLM templates, fork inheritance,
client registration/Remote mounting, cancellation, and failure isolation remain
covered by the complete native-composition/package suite.

The model adapter is deterministic; no external model calls are made. Existing
Desktop/Web instances, DSH source checkout, and user profiles are not touched.
This is not an interactive browser UI or external-model quality test. Both the
original minimum 0.2.1-rc.1 and the development baseline 0.2.1-rc.2 were rerun.

## Results

All commands below exited 0 on 2026-12-08. The matrix ran with Node.js 26.14.0.

| DSH version   | Clean build and full suite | Typecheck | Web/persistence/RPC/restart |
| ------------- | -------------------------- | --------- | --------------------------- |
| 0.2.1-rc.1    | 192/192                    | pass      | 11/11                       |
| 0.2.1-rc.2    | 192/192                    | pass      | 11/11                       |
| 0.2.2-rc.5    | 192/192                    | pass      | 11/11                       |
| 0.2.3-alpha.4 | 192/192                    | pass      | 11/11                       |

Exact final matrix invocations (the first is from the title package; the second
is from the workspace root):

```bash
PATH=/tmp/node-v26.14.0-darwin-arm64/bin:$PATH node scripts/test-dsh-compat.mjs --versions 0.2.3-alpha.4,0.2.2-rc.5,0.2.1-rc.2 --output /tmp/title-dsh-matrix-f94ae482-final
PATH=/tmp/node-v26.14.0-darwin-arm64/bin:$PATH npx --yes pnpm@10.32.1 --filter @cerbur/clutch-dsh-title test:compat --versions 0.2.1-rc.1 --output /tmp/title-dsh-minimum-f94ae482-final
```

Each output directory contains results.json and per-version install/build/test,
typecheck, Web and restart logs. The reports confirm that both 0.2.1 RCs retain
legacy store/create with no agent requirement; rc.5 needs the agent registry;
alpha needs the split store, data lifecycle, and agent registry.

Local verification used `npx --yes pnpm@10.32.1` as the pnpm command:

- `CI=true npx --yes pnpm@10.32.1 install --filter @cerbur/clutch-dsh-title --ignore-scripts --frozen-lockfile`: pass.
- `--filter @cerbur/clutch-dsh-title test`: pass, build and 192/192 tests.
- `--filter @cerbur/clutch-dsh-title typecheck` and `lint`: pass.
- `run check:workspace` and `run check:patches`: pass. Patch validation still emits
  its existing unresolved `!!js` YAML warning.
- `exec eslint packages/clutch-dsh-title/src packages/clutch-dsh-title/scripts packages/clutch-dsh-title/test`: pass.
- Scoped Prettier checks and `git diff --check`: pass.

Production source files and the bundle patch have no diff. There are no package
version/release-log changes, commits, pushes, publication, or changes to the
existing DSH source/profile. Temporary runtime processes have been collected.

## Upstream references

- [Session Store package migration](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/dsh-v0.2.3-alpha.4/docs/upgrade-guide/v0.2.3-alpha.3/session-store-package/guide.md)
- [Issue #20](https://github.com/Cerbur/clutch-dsh/issues/20)
