# Session Store compatibility for [issue #20](https://github.com/Cerbur/clutch-dsh/issues/20)

## Supported release

The requested minimum is [DSH 0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1),
tested at `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87`. This supersedes the December 8
proposal to maintain both the older rc and split alpha graphs. The range check applies
uniformly to every synchronized DSH dependency, including the required Store peer.
No development bridge, optional peer exception or Session migration is needed.

## Reproduction and repair

The published library no longer exports `pluginRecordOf`. Calling that export during
new Session initialization reproduced the reported TypeError. The Host now resolves
both record functions from the [official Store](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.3/session-store-package/guide.md)
before maintenance. Missing exports fail before checkout entry or binding. Import failures
preserve their original errors. The [approved Forge lifecycle](2026-11-09-dsh-worktree-forge.md)
still limits writes to a fresh, unstarted Session. Directory entry precedes the official
request and created records. Flush must succeed before binding and input.

The Client uses the separate Session Status service. Tools use exact-Agent registry
selections before the native loop captures the first step. A successful first binding
replaces provisional Local choices. The provider owns wire conversion.
Native file preview uses the validated absolute target in a Session address. During Web
regression a relative address repeated the checkout prefix after a directory change,
so the native file tab could not find a file that the Dashboard correctly displayed.
On narrow displays a restored Session's automatic panel could cover the navigation
drawer. The panel now follows AppFrame's drawer state and restores the preference
after navigation closes.

## Verification

Follow [DEVELOPMENT.md](../DEVELOPMENT.md) for environment variables and commands.
Use a separate DSH Home and a disposable repository for UI checks.

- Run the package suite with both DSH source and pi-ai adapter anchors. The split
  package matrix covers missing, partial, mixed and broken modules. Real upstream
  tests exercise compressed JSONL replay, recovery and Native/PTC tool capture.
- Verify npm-copy and linked installs with `test/manual/forge-session-upstream.mjs`.
  Both layouts must use the Host Store and replay request and created in order.
- Run `test/manual/sidebar-scroll-layout.mjs` and `test/manual/entry-guide-drawer.mjs`
  with Chromium. Check native scrollbar geometry and fade, wheel handoff, focus,
  dismissal and persistence across reload. Repeat with a Session that displays the
  automatic Worktree panel to verify the two surfaces never overlap.
- On rc.1 Web, add a Workspace, create a checkout and Session, import another checkout,
  archive and unarchive it, then create a child from the first branch. Verify the
  selected Workspace, checkout label, Dashboard tabs, saved instructions, search
  and activity filters. Enable tools and run the local `/cluworktree` command.
- Add a file only in the temporary checkout. Compare the Git patch with the actual
  contents opened from the changed-file tree. Restart the Host, reload the Client,
  and verify the original binding, selection and native Forge context again.
- Disk cleanup, live model traffic, npm publication and Desktop GUI interaction are
  outside this Web run. The native Agent loop tests use controlled model responses.
