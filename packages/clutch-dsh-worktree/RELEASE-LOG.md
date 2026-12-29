# @cerbur/clutch-dsh-worktree Release Log

## 0.1.49 — 2026-12-29

### 中文

#### 新增

- 新增六项默认启用的自主协作 Worktree 工具（`clutch_worktree_create`、`clutch_worktree_list`、`clutch_worktree_spawn`、`clutch_worktree_models`、`clutch_worktree_sessions`、`clutch_worktree_send`），支持创建与列出 Worktree、派发 Session、发现模型、查找同 Workspace 的 Session 以及多轮双向消息协作。
- 新派发的 Worktree 会话默认获得所选工具并始终保留回信能力，可在多轮对话、人工插话与进程重启后同主会话或同伴持续协作。
- 通用设置与 Dashboard 中的 Worktree 工具开关默认开启并选中全部新能力，旧版已保存配置保持有效并保留显式关闭状态；旧版七个工具标记为弃用，已使用它们的历史会话自动继续使用旧工具。

#### 优化

- Worktree 与 Session 列表支持关键字筛选和数量限制，并可选择包含归档项或分支，默认跳过开销较大的分支枚举，需要时优先返回本地分支，以降低大仓库中的等待时间与上下文占用。
- 创建 Worktree 默认使用当前已提交的 Worktree HEAD 或 Workspace 根 HEAD（含 detached HEAD），也支持显式本地或已获取远端基线；派发会话时返回分支与绝对路径，并可在创建前校验继承或指定的模型。
- Agent 工具不再标记为实验性，相关设置与界面说明改为协作导向的文案。

#### 修复

- 修复新旧工具版本识别、子会话探测竞态与默认基线分支读取的边界问题，避免会话切换时误用工具版本或读取到不一致的基线。
- Worktree 会话的指引与工具说明明确禁止在派发或追发后调用 `wait_agent`、`list_agents` 或轮询，并要求在没有独立工作时结束当前轮次，让排队的下一轮回复自动唤醒后续协作。

### English

#### Added

- Add six default-enabled autonomous Worktree tools (`clutch_worktree_create`, `clutch_worktree_list`, `clutch_worktree_spawn`, `clutch_worktree_models`, `clutch_worktree_sessions`, `clutch_worktree_send`) for creating and listing Worktrees, spawning Sessions, discovering models, finding Sessions in the same Workspace, and bidirectional multi-turn messaging.
- Newly spawned Worktree Sessions receive the selected tools by default and always keep the ability to reply, so they can keep collaborating with the calling Session or peers across turns, direct human input, and restarts.
- The Worktree tools switches in General settings and the Dashboard default to on with all new capabilities selected, existing saved preferences remain valid and keep explicit opt-out states, and the seven legacy tools are deprecated while older Sessions that already used them automatically continue with the legacy tools.

#### Improved

- Worktree and Session listings support keyword filtering and result limits, with optional inclusion of archived entries or branches, skip expensive branch enumeration by default, and prefer local branches when requested to reduce wait time and context usage in large repositories.
- Worktree creation defaults to the calling Session's committed Worktree HEAD or Workspace root HEAD (including detached HEAD) while also accepting an explicit local or fetched remote base, and spawning a Session returns its branch and absolute path after validating an inherited or specified model before creation.
- Agent tools are no longer marked experimental, and the related settings and interface notes now use collaboration-focused wording.

#### Fixed

- Fix edge cases in legacy-versus-new tool detection, child-session probe races, and default baseline branch reads so Session switches do not select the wrong tool generation or read inconsistent baselines.
- Worktree Session guidance and tool descriptions now forbid calling `wait_agent`, `list_agents`, or polling after dispatching or following up, and require ending the current turn when no independent work remains so queued next-turn replies automatically wake the next turn of collaboration.

## 0.1.48 — 2026-12-28

### 中文

#### 新增

- Worktree 通用设置新增默认关闭的“允许同时展开多个 Workspace”选项，开启后导航与刷新保留其他已展开的 Workspace，关闭后收敛为单个展开项。

#### 修复

- 临时展开的 Workspace 关闭或切换到尚未解析的 Session 时，会重置其溢出列表展开状态。
- 适配 DSH 基于 Environment 的 Workspace 目录与新版设置接口，最低支持版本调整为 DSH 0.4.0-rc.1。
- Workspace 根目录无法解析时明确拒绝相关操作，环境目录更新完成后仅刷新受影响的 Workspace 视图。

### English

#### Added

- Worktree General settings now include “Allow multiple expanded Workspaces”, disabled by default, preserving other expanded Workspaces during navigation and refresh when enabled and returning to a single expanded item when disabled.

#### Fixed

- Reset overflow-list expansion when a temporarily revealed Workspace closes or navigation moves to an unresolved Session.
- Adapt to DSH’s Environment-backed Workspace directories and updated settings interfaces, with DSH 0.4.0-rc.1 as the minimum supported version.
- Reject operations when a Workspace root cannot be resolved and refresh only affected Workspace views after environment directory updates settle.

## 0.1.47 — 2026-12-16

### 中文

#### 优化

- Worktree 信息迁入 DSH 官方 Session 面板，由 DSH 统一管理停靠、浮层、分区折叠与排序，保留基线、变更和 Dashboard 入口，原自动打开与逐会话显隐偏好不再生效。
- 通用设置新增默认开启的“显示 Worktree 面板信息”开关，记住当前浏览器的选择，关闭后仍可使用 Dashboard。

#### 修复

- 创建中断且无法自动恢复时，可确认“保留文件与分支并取消创建”，先备份插件索引再取消该次未决请求，保留目录、分支和原生会话，解除其对后续 Workspace 操作的阻塞。
- 未决创建恢复保留最初失败的原因与诊断信息，便于排查创建中断。
- 客户端重新加载时同步更新已注入的插件样式，避免继续使用旧样式。

### English

#### Improved

- Worktree information now appears in DSH’s official Session panel, with docking, overlays, section collapse and ordering managed by DSH and baseline, changes and Dashboard actions retained; the former auto-open and per-Session visibility preferences no longer apply.
- General settings now include “Show Worktree panel information”, enabled by default and remembered in the current browser, with Dashboard still available when the section is hidden.

#### Fixed

- When an interrupted creation cannot recover automatically, confirm “Keep files and branch and cancel creation” to back up the plugin index and cancel that pending request, retaining the directory, branch and native Sessions so later Workspace operations can proceed.
- Pending-create recovery preserves the original failure cause and diagnostic details to help investigate interrupted creation.
- Client reloads update injected plugin styles so the interface no longer keeps stale styles.

## 0.1.46 — 2026-12-14

### 中文

#### 修复

- 适配 DSH 拆分后的 Session Store 与会话状态服务，最低支持版本调整为 DSH 0.3.0-rc.1。
- Worktree 工具准入与 Session 绑定及 Forge 启用保持协调，避免会话切换或首次启用时工具不可用。
- 任务派发使用宿主当前可用的模型列表，避免模型选择与宿主状态不一致。
- 修复原生文件预览的兼容性问题。

### English

#### Fixed

- Adapt to DSH’s split Session Store and session status services, with DSH 0.3.0-rc.1 as the minimum supported version.
- Coordinate Worktree tool admission with Session binding and Forge activation so tools remain available during session switches and first-time activation.
- Use the host’s current model catalog for task dispatch to keep model selection consistent with the host.
- Fix compatibility with native file previews.

## 0.1.45 — 2026-12-06

### 中文

#### 新增

- Worktree 通用设置新增 Session 面板自动打开开关，默认开启，并保留各 Session 手动打开或关闭的选择。

#### 修复

- 多窗口间同步 Session 面板偏好时保留一致的自动打开设置和手动选择，避免并发更新改变面板的预期显示状态。

### English

#### Added

- Worktree General settings now include a Session panel auto-open switch, enabled by default, while preserving each Session’s manual open or close choice.

#### Fixed

- Session panel preferences stay consistent across windows, preserving the auto-open setting and manual choices when concurrent updates arrive.

## 0.1.44 — 2026-11-26

### 中文

#### 修复

- Agent Worktree 工具加载或注册失败时，仍可创建和打开原生 Session。
- 工具设置会显示工具启动失败的阶段和原因，并保留已保存的选择，排除故障后重新加载插件即可恢复。
- 工具状态检查失败时仍可编辑设置，后台返回的旧状态不会覆盖刚保存的选择。

### English

#### Fixed

- You can still create and open native Sessions when Agent Worktree tools fail to load or register.
- Tool settings show where startup failed and why, and keep your saved choices so you can restore the tools by reloading the plugin after fixing the issue.
- Tool settings remain editable when a status check fails, and an older background check no longer overwrites a choice you just saved.

## 0.1.43 — 2026-11-26

### 中文

#### 修复

- Workspace 根目录缺失时，Worktree 会保留目录缺失状态和诊断记录，不再弹出错误通知。
- 后台刷新、自动补绑派生 Session 或离开视图后才返回的错误会静默记入诊断，仍需用户处理的操作失败则继续提示。
- 重复错误可以合并提示，但每次失败仍单独记录，直到重试成功才将相关诊断标为已解决。
- 创建 Worktree 前会重新确认 Workspace 是否就绪，Git 操作失败时也会保留原始错误原因。

### English

#### Fixed

- When a Workspace root is missing, Worktree keeps the missing-directory state and diagnostic record without showing an error toast.
- Errors from background refreshes, automatic binding of forked sessions, or operations that finish after you leave the view are recorded silently, while failures that still need your attention continue to show a notification.
- Repeated errors can share a notification while keeping separate diagnostic entries, which are marked resolved only after a successful retry.
- Worktree rechecks Workspace readiness before creation and preserves the original cause when a Git operation fails.

## 0.1.42 — 2026-11-24

### 中文

#### 修复

- 修复 Worktree 在部分 DSH RC 和 alpha 版本中的命令 ID 导入错误，避免插件因此加载失败。

### English

#### Fixed

- Fix a command ID import error that could prevent Worktree from loading on some DSH RC and alpha builds.

## 0.1.41 — 2026-11-24

### 中文

#### 修复

- Worktree Summary 在右侧栏开始进入全屏时立即隐藏，并在退出全屏且侧栏滑出后恢复先前的显示状态。
- 调整已折叠侧栏的宽度时，已显示的 Worktree Summary 会保持可见。

### English

#### Fixed

- Worktree Summary hides as soon as the right sidebar starts entering fullscreen and returns to its previous visibility after the sidebar slides out on exit.
- A visible Worktree Summary stays open when you resize a collapsed sidebar.

## 0.1.39 — 2026-11-22

### 中文

#### 优化

- Worktree 入口移到 Workspace 工具栏的分支按钮，侧栏折叠后仍显示窄栏时也可以用分支按钮进入或退出。

#### 新增

- 分支按钮首次可操作时会显示引导，提示新用户和升级用户从哪里打开 Worktree。

### English

#### Improved

- The Worktree entry moves to the branch button in the Workspace toolbar, and the button in the collapsed rail lets you enter or exit Worktree when the rail is visible.

#### Added

- A first-use hint appears when the branch button first becomes available and shows new and upgrading users where to open Worktree.

## 0.1.38 — 2026-11-20

### 中文

#### 新增

- 新建的 Worktree Session 支持通过 DSH 原生 Forge 恢复 checkout。
- 每个 DSH profile 首次加载 Worktree 时会尝试启用已安装的 Forge，之后手动禁用的选择会保留，直到新建 Worktree Session 时按需启用。
- Local 列表中的 Session 可显示当前 checkout 的分支图标，空白 Session 或已移出管理的 checkout 也能显示分支。

#### 修复

- Forge 未及时就绪时，新建 Session 的等待会超时，之后可以安全重试。
- Session 离开已经缺失的 checkout 后，可以在新的工作目录继续对话。
- 将 Worktree 移出管理后，DSH 仍会在原 Workspace 中显示其 Session。
- 从 Dashboard 打开原生 Diff 时会校验目标 checkout。
- 登记 checkout 后会刷新其状态，Session 顶部显示的 Worktree 信息也会跟随实际工作目录。
- 创建 Worktree 时保留已有共享目录的 Git 忽略规则。

### English

#### Added

- DSH's native Forge can recover the checkout for newly created Worktree Sessions.
- Worktree tries to enable an installed Forge on its first load in each DSH profile and respects a later manual disable until Forge is needed to create a Worktree Session.
- Sessions in the Local list can show their checkout's branch icon, including blank Sessions and Sessions whose checkouts were removed from management.

#### Fixed

- Creating a Session times out if Forge takes too long to become ready, and creation can be retried safely.
- A Session can continue its conversation in a new working directory after leaving a missing checkout.
- DSH keeps Sessions in their original Workspace after a Worktree is removed from management.
- Opening the native Diff from the Dashboard verifies the target checkout.
- Registering a checkout refreshes its status, and the Worktree details in the Session header follow its actual working directory.
- Creating a Worktree preserves existing Git ignore rules in the shared worktree directory.

## 0.1.37 — 2026-11-19

### 中文

#### 修复

- 修正工作区路径依赖的版本约束，使插件在 DSH 0.2.2-rc.2 和 rc.5 上通过市场兼容性筛选。

### English

#### Fixed

- Correct the workspace path dependency range so the plugin passes marketplace compatibility checks on DSH 0.2.2-rc.2 and rc.5.

## 0.1.36 — 2026-11-18

### 中文

#### 修复

- 按活跃时间筛选时，在所选时段内创建或导入的 Worktree 及其所属 Workspace 会保持可见，即使该 Worktree 尚未绑定 Session。
- 当筛选设置允许显示所有 Worktree 时，跳过不必要的 Session 绑定扫描。

### English

#### Fixed

- Keep a Worktree and its Workspace visible when the Worktree was created or imported within the selected activity range, even if it has no bound Sessions.
- Skip unnecessary Session binding scans when the filter settings allow all Worktrees to remain visible.

## 0.1.35 — 2026-11-18

### 中文

#### 依赖

- 将 Zod 的最低版本提高至 4.6.6。

#### 修复

- 按 UTF-16 单元校验会话标题、Worktree 指令、结果摘要、证据和请求 ID 的长度，防止包含 emoji 的超长输入通过工具校验。

### English

#### Dependencies

- Raise the minimum Zod version to 4.6.6.

#### Fixed

- Enforce UTF-16 length limits on session titles, Worktree instructions, result summaries, evidence, and request IDs so tools reject oversized inputs containing emoji.

## 0.1.34 — 2026-11-16

### 中文

#### 版本说明

- 本次包含新增功能，经发布决定在 0.1.x 阶段以 patch 版本 `0.1.34` 发布。

#### 新增

- 在会话内 Worktree 浮窗、Dashboard 页脚和设置页展示统一的插件署名与版本信息，并支持打开仓库主页。

#### 修复

- 修复空白 Session 打开原生 Diff 时本地 Forge 对比基线未同步的问题。
- 修复 Forge 基线解析超过时限后仍继续应用过期结果的问题。

### English

#### Versioning note

- This release includes new functionality and intentionally uses patch version `0.1.34` during the 0.1.x stage.

#### Added

- Show consistent plugin attribution and version information in the in-Session Worktree panel, Dashboard footer and settings page, with a link to the repository homepage.

#### Fixed

- Fix local Forge comparison baseline synchronization when opening native Diff in a blank Session.
- Prevent Forge baseline resolution from applying stale results after its deadline.

## 0.1.33 — 2026-11-16

### 中文

#### 版本说明

- 本次包含新增功能，经发布决定在 0.1.x 阶段以 patch 版本 `0.1.33` 发布。

#### 新增

- 支持从 Dashboard 的 Git 与变更页打开 DSH 原生 Diff，按需确认启用官方 Forge，并在打开前核验目标 Session 的执行目录。
- Forge 已就绪时，会话内 Worktree 浮窗的已提交变更行可直接打开原生 Diff，否则回到 Git 与变更页。

#### 优化

- 打开原生 Diff 时尝试同步 Dashboard 当前选择或浮窗已保存的 Base，并使用包含未提交改动的分支范围。
- 切换 Session、目标或对比基线时取消过期的打开操作，并在 Forge 注册延迟或启用响应丢失时避免重复启用。

### English

#### Versioning note

- This release includes new functionality and intentionally uses patch version `0.1.33` during the 0.1.x stage.

#### Added

- Open DSH's native Diff from the Dashboard's Git & Changes tab, with confirmation to enable the official Forge bundle when needed and verification of the target Session's execution directory before opening.
- Open native Diff directly from the in-Session Worktree panel's committed-change row when Forge is ready, otherwise return to Git & Changes.

#### Improved

- Attempt to apply the Dashboard's selected Base or the panel's saved Base when opening native Diff, using branch scope that includes uncommitted changes.
- Cancel stale opens when the Session, target, or comparison baseline changes, and avoid duplicate enablement when Forge registration is delayed or the enable response is lost.

## 0.1.32 — 2026-11-15

### 中文

#### 版本说明

- 本次包含新增功能，经发布决定在 0.1.x 阶段以 patch 版本 `0.1.32` 发布。

#### 新增

- 新增会话内 Worktree 玻璃浮窗，展示未提交变更、基线领先/落后与已提交变更，并记住各会话的关闭偏好。
- 支持在浮窗中编辑对比基线、打开 Git 与变更视图，并从领先/落后行发起 Rebase 或 Merge 基线同步。
- 浮窗随本地文件和 Git 元数据变化自动刷新，并通过定时轮询与监听启动校准覆盖遗漏变化。

#### 优化

- 浮窗采用紧凑布局、长名称提示与滑入滑出动画，刷新时保留已有内容，切换 Dashboard 后恢复当前会话的显示偏好。

#### 修复

- 关闭浮窗或进入 Dashboard 时及时停止读取与监听，合并重复刷新，并阻止过期响应或已取消的监听初始化继续工作。

### English

#### Versioning note

- This release includes new functionality and intentionally uses patch version `0.1.32` during the 0.1.x stage.

#### Added

- Add a glass Worktree panel within each Session showing uncommitted changes, baseline ahead/behind counts and committed changes, with a remembered closed preference per Session.
- Edit the comparison baseline, open Git & Changes, and start Rebase or Merge baseline synchronization from the panel’s ahead/behind row.
- Refresh the panel automatically on local file and Git metadata changes, with polling and watcher startup reconciliation to cover missed changes.

#### Improved

- Give the panel a compact layout, long-name tooltips and slide animations, preserving content during refresh and restoring the current Session’s visibility preference after leaving Dashboard.

#### Fixed

- Stop reads and listeners promptly when closing the panel or entering Dashboard, coalesce duplicate refreshes, and prevent stale responses or cancelled watcher initialization from continuing work.

## 0.1.31 — 2026-11-14

### 中文

#### 修复

- 修复 Desktop 升级与关闭时 Worktree 通知长轮询和锁等待导致的超时。
- 修复 Worktree 侧栏滚动布局，使其遵循原生 Workspace 侧栏契约。
- 修复侧栏工具栏与活跃时间筛选的间距，使其与原生侧栏保持一致。

### English

#### Fixed

- Fix Desktop upgrade and shutdown timeouts caused by Worktree notification long polling and lock waits.
- Fix the Worktree sidebar scrolling layout to follow the native Workspace sidebar contract.
- Fix sidebar toolbar and activity filter spacing to match the native sidebar.

## 0.1.30 — 2026-11-13

### 中文

#### 版本说明

- 本次包含新增功能，经发布决定在 0.1.x 阶段以 patch 版本 `0.1.30` 发布。

#### 新增

- 外部切换 Workspace checkout 的分支时，Local 行自动跟随更新，无需刷新页面。

#### 优化

- 重新进入 Worktree 视图时复用近期的 Workspace 数据，并在需要时于后台刷新，减少等待。

#### 修复

- 新建 Workspace 在首次创建 Session 前保持在所选活跃时间范围内，默认 Workspace 可通过浏览器本地偏好保持显示。

### English

#### Versioning note

- This release includes new functionality and intentionally uses patch version `0.1.30` during the 0.1.x stage.

#### Added

- Automatically update the Local row when the Workspace checkout branch changes externally, without a page refresh.

#### Improved

- Reuse recent Workspace data when returning to Worktree view and refresh it in the background when needed, reducing wait time.

#### Fixed

- Keep newly created Workspaces visible in the selected activity range before their first Session, and allow the default Workspace to remain visible through a browser-local preference.

## 0.1.29 — 2026-11-13

### 中文

#### 版本说明

- 本次最低 DSH 版本提高属于兼容性破坏；根据本次发布决定，在 0.1.x 阶段以 patch 版本 `0.1.29` 发布。

#### 兼容性

- 最低支持的 DSH 版本提高至 `0.2.2-rc.2`。

#### 修复

- 适配 DSH `0.2.2-rc.2`，修复活动铃铛的定位与打开问题，并兼容侧栏滚动契约。
- 修复浏览器中添加 Workspace 时目录选择器不可用的问题。
- 原生归档清理完成后刷新匹配的 Worktree 状态，无需手动刷新页面。

### English

#### Versioning note

- Raising the minimum DSH version is a breaking change; this release intentionally uses patch version `0.1.29` during the 0.1.x stage.

#### Compatibility

- Raise the minimum supported DSH version to `0.2.2-rc.2`.

#### Fixed

- Adapt to DSH `0.2.2-rc.2`, fixing Activity Bell positioning and opening while supporting the sidebar scrolling contract.
- Fix the unavailable directory picker when adding a Workspace in the browser.
- Refresh the matching Worktree status after native archive cleanup settles without requiring a page refresh.

## 0.1.28 — 2026-11-08

### 中文

#### 修复

- 切换到插件、自动化任务、Office 等原生主页面时自动关闭 Dashboard 并取消等待中的导航，返回对话后不再自动重新打开。

### English

#### Fixed

- Automatically close Dashboard and cancel pending navigation when switching to native main pages such as Plugins, Scheduled Tasks, or Office, without reopening it when returning to the conversation.

## 0.1.27 — 2026-11-07

### 中文

#### 新增/优化/修复

- 集成归档死锁恢复逻辑。
- 修复在 Git 错误下保持清理取消可用性的问题。
- 修复工作区被待处理清理任务阻塞的问题。

### English

#### Added/Improved/Fixed

- Integrate archive deadlock recovery.
- Keep cleanup cancellation available on Git errors.
- Recover workspace blocked by pending cleanup.




## 0.1.26 — 2026-11-06

### 中文

#### 修复

- 修复当前 DSH 工具准入机制下自动注入工具在首轮原生调用或 PTC 执行中缺失的问题，并保持手动启用幂等。
- 修复委派 Session 的模型与推理配置在首次请求中未生效的问题，支持继承已有选择或显式指定配置。
- 修复自动工具探测读取失败阻断普通 Agent 请求的问题，同时保留身份、执行目录校验与消息回报授权。

#### 兼容性

- 最低支持版本提升至 DSH `0.2.2-rc.1` 与 Node.js `>=24.9.0`，并同步更新依赖与双语兼容说明。

### English

#### Fixed

- Fix missing automatically injected tools on the first native call or PTC execution under current DSH tool admission, while keeping manual activation idempotent.
- Fix delegated Session model and reasoning settings not taking effect on the first request, supporting inherited selections and explicit configuration.
- Prevent unavailable automatic tool probe data from blocking ordinary Agent requests while preserving identity, working directory, and report authorization checks.

#### Compatibility

- Raise the minimum supported versions to DSH `0.2.2-rc.1` and Node.js `>=24.9.0`, and align dependencies and bilingual compatibility guidance.

## 0.1.25 — 2026-11-05

### 中文

#### 新增

- 新增今日、最近 24 小时、最近 7 天和全部会话的活跃时间筛选，支持自选可见范围标签并记住浏览器本地偏好，运行中、等待交互与当前会话始终保留。
- 新增“显示无活跃 Workspace”选项，默认保留 Workspace、Worktree 与已归档 Worktree 结构及管理入口，也可关闭以隐藏范围内没有活跃会话的结构。

#### 优化

- 同一时间只展开一个 Workspace，收起的 Workspace 显示运行、等待交互或未读完成状态，并对齐原生侧栏的展开控件与交互节奏。

#### 修复

- 修复过长标题滚动与行内操作控件的对齐问题。

### English

#### Added

- Add activity filtering for today, the last 24 hours, the last 7 days, or all Sessions, with customizable visible range tabs and browser-local preferences, while keeping running, waiting, and current Sessions visible.
- Add a “Show inactive Workspaces” option that preserves Workspace, Worktree, and archived Worktree structure and management actions by default, with the option to hide structure without active Sessions in the selected range.

#### Improved

- Keep only one Workspace expanded at a time, show running, waiting, or unread completion status on collapsed Workspaces, and align disclosure controls and interaction timing with the native sidebar.

#### Fixed

- Fix alignment between scrolling long titles and inline action controls.

## 0.1.24 — 2026-11-04

### 中文

#### 优化

- Worktree 导航接入原生 Workspace 侧栏区域，保留新建会话、插件菜单与当前对话，并沿用原生侧栏材质和透明度设置。
- 对齐原生侧栏字体并收紧导航间距，让 Workspace、Worktree 与 Session 列表更紧凑。
- 更新中英文使用文档中的界面截图，展示当前导航、Dashboard 与 Git 变更视图。

### English

#### Improved

- Integrate Worktree navigation into the native Workspace sidebar region, preserving New Session, plugin menus, and the current conversation while inheriting native sidebar material and transparency preferences.
- Align typography with the native sidebar and tighten navigation spacing for more compact Workspace, Worktree, and Session lists.
- Refresh UI screenshots in the English and Chinese guides to show the current navigation, Dashboard, and Git changes views.

## 0.1.23 — 2026-11-04

### 中文

#### 优化

- 共享导航读取并保留渐进式加载，改善 Worktree 导航体验。

#### 修复

- 修复列表投影重放时 Local 会话可能丢失的问题。

### English

#### Improved

- Share navigation reads while preserving progressive loading to improve Worktree navigation.

#### Fixed

- Preserve Local sessions when list projections are replayed.

## 0.1.22 — 2026-11-02

### 中文

#### 新增

- 新 Worktree 默认存放在 Workspace 内的专属目录池（`.agents/clutch-worktrees/`），新 Session 保留原始 Workspace 归属与原生执行目录切换，直接沿用 DSH 原生权限，不再依赖专属 Full Access 预设。

#### 优化

- 打开新建或复用 Session 前先等待目标 Worktree 分组投影就绪，避免新空白会话短暂显示在 Local，并在就绪后于后台完成上下文刷新。
- 隔离 Local 会话复用逻辑，Local 的新建按钮自动排除已绑定 Worktree 的空白会话和未绑定残留会话，支持在未发送消息时直接切换至独立的 Local 空白会话。

#### 修复

- 加固原生会话流的重试与恢复逻辑，兼容子目录 Workspace 的历史绑定和共享指令注入，并在生命周期变更或并发刷新时复用最新读取，防止误报绑定需要修复。
- 修复发布构建时 pnpm 提升目录混入其他 DSH 版本类型导致的编译失败，保持 Session 类型检查与原生 UI 类型扩展一致。

### English

#### Added

- Place new Worktrees in a dedicated in-workspace pool (`.agents/clutch-worktrees/`), preserve original Workspace ownership and native working directory switching for new Sessions, and rely directly on DSH native permissions without a dedicated Full Access preset.

#### Improved

- Await target Worktree grouping projection before opening a new or reused Session to prevent blank sessions from briefly appearing in Local, and complete context refreshes in the background once ready.
- Isolate Local session reuse so the Local new session button excludes blanks bound to Worktrees or lingering unbound directories, allowing switching directly to an independent Local blank session without sending a message first.

#### Fixed

- Harden retry and recovery in native session flows, preserve compatibility for legacy bindings and shared instructions in subdirectory Workspaces, and reuse the latest read during concurrent notifications or lifecycle transitions to prevent spurious binding-repair alerts.
- Fix release compilation failures caused by pnpm hoisting types from another DSH version, keeping Session type checks and native UI augmentations consistent.

## 0.1.21 — 2026-10-31

### 中文

#### 新增

- 在 Local/Main Dashboard 新增**管理 worktree**，可逐项选择或全选当前 Workspace 的 Worktree（含已归档与已清理记录），批量归档、清理磁盘或移出管理；确认弹窗列出选中路径，结果逐项显示，失败项保留选择以便重试，Main 本身不参与批量操作。

#### 优化

- 管理列表沿用派生 Worktree 的分支图标、路径与可用状态徽标，已归档记录单独标注，标题显示总数，各操作按钮显示可适用的目标数量。

#### 修复

- 加固批量操作的生命周期归属：已提交的批量请求返回后重新校验 Surface 与 reader 状态，避免已退役视图重放已提交的变更，或旧操作的收尾清除新操作状态。
- 将磁盘清理后的权限恢复失败按 Workspace/Worktree 分别保留在**设置 → Worktree → 报错与修复**中，支持独立重试，重试只恢复权限而不会重复清理磁盘。

### English

#### Added

- Add **Manage Worktrees** to the Local/Main Dashboard: select individual records or all Worktrees in the current Workspace, including archived and cleaned records, then batch archive, clean up disk, or remove them from management. Confirmation lists the selected paths, results appear per Worktree, failures stay selected for explicit retry, and Main itself is never a batch target.

#### Improved

- Align the management list with Derived Worktrees using the same branch icons, paths, and availability badges, mark archived records separately, show the total in the heading, and show eligible target counts on each action.

#### Fixed

- Harden batch lifecycle ownership: revalidate Surface and reader state after committed batch requests so retired views do not replay committed mutations and an old operation's cleanup cannot clear a newer operation.
- Keep cleanup permission recovery failures separate per Workspace/Worktree under **Settings → Worktree → Errors & recovery** with independent Retry that restores permissions only and never repeats disk cleanup.

## 0.1.20 — 2026-10-30

### 中文

#### 新增

- 在 Worktree 视图顶部新增活动铃铛通知按钮，聚合跨 Workspace 的运行中、等待交互与未读完成会话，支持快速跳转与实时状态指示。

### English

#### Added

- Add an activity notification bell button to the Worktree view header that aggregates running, interaction-waiting, and unread completed sessions across workspaces with quick jump navigation and real-time status badges.

## 0.1.19 — 2026-10-30

### 中文

#### 新增

- 在接收方输入框上方展示 Agent steer 的待处理与接收记录，并保留发送方和内容以便核对。
- 新增派发任务看板、基线导航与基线同步会话，支持从看板发起同步并查看任务状态。

#### 优化

- 合并等价的基线刷新请求，串行处理基线保存与任务准入，并在重连后恢复通知去重状态。
- 精简工具与参数说明，统一跨模型的可选参数、JSON null 与封闭对象契约，并按 Provider 配置适配工具 schema。

#### 修复

- 修复基线同步的部分派发诊断、恢复流程及同步弹窗的 Escape 键归属。
- 修复具名完全访问预设不可用时的会话权限注入，避免 Worktree 加载受阻。
- 使用原生 Agent 消息传递委派任务与报告，保留发送方身份，并在输入已被领取或投递结果不确定时阻止相同请求重复执行。
- 修复首次报告自造请求标识后的纠正流程，明确拒绝原因并允许省略标识后重新报告。

### English

#### Added

- Show pending Agent steer messages and receipt records above the recipient's input box, preserving sender and content for inspection.
- Add a delegation Dashboard, baseline navigation, and baseline synchronization sessions with task status and synchronization actions.

#### Improved

- Share equivalent baseline refresh requests, serialize baseline saves with task admission, and restore notification deduplication after reconnecting.
- Simplify tool and parameter descriptions, align optional parameters, JSON null, and closed object contracts across models, and adapt tool schemas by Provider configuration.

#### Fixed

- Fix partial baseline synchronization dispatch diagnostics, recovery, and Escape key ownership in the synchronization modal.
- Fix session permission injection when the named full access preset is unavailable so Worktree loading can proceed.
- Relay delegated tasks and reports through native Agent messages with sender identity, preventing duplicate execution when input has been claimed or admission is uncertain.
- Fix recovery after an invented first-report request identifier by explaining the rejection and allowing a corrected report without the identifier.

## 0.1.18 — 2026-10-14

### 中文

#### 新增

- 支持以远端跟踪分支和本地分支作为 Worktree 创建基线与看板比对基线，并提供一键获取远端分支（Fetch Remote）能力。
- 提取并统一带虚拟化列表与延迟过滤的单选搜索选择器（SearchableSingleSelect），用于分支选择、导入绑定与看板基线切换。
- 看板新增本地基线比对与分页 Git 提交历史查看能力。
- `clutch_list_worktrees` 工具契约扩展返回当前仓库的本地与远端分支列表。

#### 优化

- 优化分支选择器的候选分支缓存、后台预取与按需延迟读取机制，提升新建与导入弹窗的响应速度与交互稳定性。
- 统一创建与导入弹窗的输入框高度与布局，并消除下拉菜单展开时的容器高度抖动。
- 在桌面端插件打包产物中内联捆绑 `zustand` 与 `immer`，避免桌面环境外部模块解析失败。

#### 修复

- 修复主工作区（main checkout）识别、非主 Worktree 投影与 HEAD 授权边界，避免分离 HEAD 或非常规分支下的工作树状态异常。
- 修复改动文件列表中点击打开原生侧栏 Git Diff 的文件路径投影，确保子目录 Workspace 与仓库根目录对齐。

### English

#### Added

- Support remote tracking branches and local branches as baselines for Worktree creation and Dashboard comparisons, along with a one-click fetch remote branches capability.
- Extract a unified searchable single selector (`SearchableSingleSelect`) with list virtualization and deferred candidate matching for branch selection, worktree import, and baseline switching.
- Add local baseline comparisons and paged Git commit history browsing to the Worktree Dashboard.
- Extend the `clutch_list_worktrees` tool schema to return repository local and remote tracking branches.

#### Improved

- Optimize branch selector caching, background prefetching, and on-demand branch loading to improve dialog responsiveness and interaction stability.
- Align dialog layouts and input field sizing across create and import modals, eliminating dropdown height jumps.
- Bundle `zustand` and `immer` directly into the desktop client distribution to prevent external dependency resolution errors in desktop environments.

#### Fixed

- Fix main checkout recognition, non-main worktree projections, and HEAD authorization guards under detached HEAD or alternative checkout states.
- Fix file path resolution when opening Git diffs in the native sidebar file viewer, ensuring subdirectory workspaces correctly align with the repository root.

## 0.1.17 — 2026-10-11

### 中文

#### 新增

- 提供 Agent 原生 Worktree 工具集（`clutch_new_worktree`、`clutch_list_worktrees`、`clutch_span_worktree`、`clutch_list_models`、`clutch_list_sessions`、`clutch_send_message`）与斜杠命令，支持多 Worktree 任务派发、主动结果报告与会话状态联动。
- 支持位于 Git 仓库子目录中的 Workspace 根目录，引入 v7 Sidecar schema 准确识别 Git 根路径与子目录相对层级。
- 新增设置页错误恢复面板与诊断历史记录，并通过 Toast 通知呈现界面异常与可操作的恢复指引。
- 通过配置钩子和生命周期事件动态管理权限预设，并在预设未就绪时提供主动的 Host 重启指引。
- 侧栏导航新增平滑浮动滚动条（Overlay Scrollbar）与长标题 hover 跑马灯动效。

#### 优化

- 基于原生 DSH turn 记录精准解析并展示会话完成与运行状态指示点。
- 对齐侧栏行操作图标、高亮选中的工作区文件夹图标，并统一设置面板与原生控件的排版和字号缩放。
- 将委托任务结果通知由轮询转为主动推送机制，并严格约束派发控制与令牌生命周期。

#### 修复

- 基于通用 AppFrame 语义锚点和拓扑回溯统一侧栏与 Dashboard 布局定位，修复额外标题栏或非紧邻壳层节点导致的导航零高度和看板无法打开，加固桌面外壳（Desktop shell）底栏锚点与布局恢复。
- 修复子目录 Workspace 下 Session 真实 cwd 别名解析与历史 Session 预览丢失问题。

### English

#### Added

- Provide native Agent Worktree tools (`clutch_new_worktree`, `clutch_list_worktrees`, `clutch_span_worktree`, `clutch_list_models`, `clutch_list_sessions`, `clutch_send_message`) and slash commands, enabling multi-worktree task delegation, pushed result reports, and session state coordination.
- Support Workspace roots located in Git repository subdirectories, introducing a v7 Sidecar schema to accurately resolve Git roots and relative subdirectory paths.
- Add an error recovery panel and diagnostics history in Settings, and surface interface errors with actionable recovery guidance via toast notifications.
- Manage permission presets dynamically via configuration hooks and lifecycle events, offering proactive Host restart guidance when presets require activation.
- Add an overlay scrollbar and hover title marquee animation to the sidebar navigation.

#### Improved

- Resolve session completion and running status indicators directly from native DSH turn records.
- Align sidebar row action icons, active workspace folder icon highlights, and settings panel styling and font-size scaling with native controls.
- Transition delegated task result reporting from transcript polling to a pushed reporting model with strict delegation control and token lifecycle guards.

#### Fixed

- Unify Sidebar and Dashboard layout resolution around public AppFrame anchors and topological ancestry, fixing zero-height navigation and Dashboards failing to open with extra titlebars or nonadjacent shell nodes, while hardening desktop shell footer anchoring and layout recovery.
- Fix session cwd alias validation and preserve legacy session previews for subdirectory workspace roots.

## 0.1.16 — 2026-10-02

### 中文

#### 新增

- 当插件组合层不可用或断开连接时，在界面提示用户重启 Host。

#### 优化

- 侧栏采用磨砂玻璃质感与平滑折叠动效展示 Worktree 与 Session 树形结构，并排除窗口顶部拖拽区域对侧栏 overlay 锚点的影响。
- 优化 Dashboard 顶部栏布局与粘性吸顶交互，保持滚动时基线与关键操作常驻可见。

#### 修复

- 完善 Workspace 根目录缺失时的状态分类，仅在确认物理缺失时保留 Sidecar 列表与指令读取，Git 相关读取呈现明确的缺失状态并拦截破坏性操作。
- 修复 Main Dashboard 中查看已提交改动时未能正确从 Git root 读取文件的问题。

#### 兼容性

- 最低 DSH 兼容版本升级至 `dsh-v0.2.0-rc.1`（peerDependencies `>=0.2.0-rc.1`），并隔离 Client UI remote 类型图以保证 Host 构建稳定。

### English

#### Added

- Prompt users with a toast notice to restart Host when the plugin composition layer is unavailable or disconnected.

#### Improved

- Present the sidebar with a frosted glass surface and smooth expansion animations, excluding window drag chrome from overlay anchoring.
- Optimize the Dashboard top bar layout with sticky headers so baselines and primary controls remain visible while scrolling.

#### Fixed

- Classify Workspace root stat errors precisely, keeping sidecar-backed list and instruction reads visible while presenting a dedicated missing state for Git operations and guarding destructive actions when the root is missing.
- Fix Main Dashboard committed file reads by resolving paths against the Git repository root.

#### Compatibility

- Bump the minimum DSH compatibility floor to `dsh-v0.2.0-rc.1` (peerDependencies `>=0.2.0-rc.1`) and isolate Client UI remote types during Host builds.

## 0.1.15 — 2026-09-27

### 中文

#### 优化

- 全面适配 DSH 0.1.7 系列版本（支持 `>=0.1.7-rc.1` 及已验证的 `0.1.7-rc.2`），更新 Session 导航、重命名与选中适配层，兼容 DSH 1.7 移除 `current` 字段后的 `mainView` 归属与 `using()` 生命周期。
- 采用 producer-owned 指令来源 `plugin:@cerbur/clutch-dsh-worktree` 注入 Worktree 与 Main 指令，并向前兼容读取 DSH 历史指令来源。
- 桥接 TypertLookup 生成元数据，提升在新版 DSH typert 协议下的类型与 RPC 生成稳定性。

### English

#### Improved

- Add full compatibility for DSH 0.1.7 releases (supporting `>=0.1.7-rc.1` and the verified `0.1.7-rc.2` release graph), adapting Session navigation, rename, and selection to handle DSH 1.7's `mainView` retention and `using()` lifecycle without the deprecated `current` field.
- Use producer-owned instruction source `plugin:@cerbur/clutch-dsh-worktree` when injecting Worktree and Main instructions, while retaining backward-compatible recognition of historical sources.
- Bridge TypertLookup in typert protocol metadata for resilient type and RPC descriptor generation under newer DSH runtimes.

## 0.1.14 — 2026-09-22

### 中文

#### 新增

- Main Dashboard 的 Git 与变更直接展示 Workspace 根目录 HEAD 的 commit history，最多可见 200 个已提交 commit（第 201 个记录使 projection 标记为 truncated），并在根目录有 tracked/staged/unstaged/untracked 改动时展示**未提交的改动**目标；Main 不提供基线或比较型汇总，但支持已提交多选、changed files、独立 Diff segments 与工作区目标。
- Main 指令与 Worktree 指令均可在 Dashboard 编辑；Main 指令存储在 v6 Sidecar 的 Workspace-shard `mainInstructions` 中，并注入已知 Workspace 内没有 active Worktree binding 的 Session。

#### 优化

- Sidecar schema 升级至 v6，严格保留可选 `baseCommit` 与 Workspace-shard `mainInstructions`，同时兼容读取 v1–v5 历史记录。
- 将 Dashboard 的在应用中打开入口改为只调用 DSH 官方相对 Host 路由；应用选择只在当前页面内记忆，刷新后使用第一个可用应用，并保留无可用应用或 Host 失败时的 VS Code fallback。
- 让 Main Git 多选提交复用正常的 committed aggregate projection：按可见 Main history 授权 SHA，返回 changed-file 并集与每个 commit 的独立 Diff segment；实时工作区目标仍保持单选。
- Main 的 Git 与变更视图跳过 baseline/Overview 读取，按需读取有界的 HEAD history。

#### 兼容性

- 修复 Windows 下 Sidecar 原子写入：临时文件通过可写句柄同步，文件同步失败显式报错而目录同步保持 best effort 容错；VS Code 链接仅剥离 drive/UNC 扩展前缀并统一使用 / 分隔符，未知 namespace 保持不变。
- 兼容 Windows Git 的 `NUL` 设备路径和 CRLF Worktree porcelain 输出，并避免旧版 Node 的 Windows signal-0 行为误杀存活锁进程。
- 使用物理路径比较 Session cwd 绑定与权限边界，全面兼容 Windows 盘符大小写、正反斜杠分隔符、长路径扩展前缀（`\\?\\`）、UNC 路径与符号链接；浏览器端将物理身份校验交由 Host。

### English

#### Added

- Give the Main Dashboard direct Workspace-root HEAD history, capped at 200 committed entries with `truncated` on a 201st record, plus a live **Uncommitted changes** target when the root is dirty; Main omits baseline and comparison-summary targets while supporting committed multi-selection, per-commit diff segments, and working-tree files and diffs.
- Let the Dashboard edit both Worktree and Main instructions; Main text is stored in the v6 Workspace-shard `mainInstructions` field and injected into known-Workspace Sessions without an active Worktree binding.

#### Improved

- Upgrade the sidecar schema to v6 with strict Workspace-shard `mainInstructions` support and optional `baseCommit`, while continuing to read v1–v5 historical records.
- Make the Dashboard Open In action use only DSH's official relative Host routes; keep application selection in current-page memory, use the first available application after refresh, and retain the VS Code fallback when no application is available or the Host fails.
- Make Main Git commit multi-select use the normal committed aggregate projection: authorize SHAs against visible Main history and return a changed-file union with one diff segment per commit; the live working-tree target remains single-select.
- Let Main skip baseline/Overview reads while lazily loading bounded HEAD history in Git & Changes.

#### Compatibility

- Fix Windows Sidecar atomic writes by syncing temporary files through writable handles and surfacing file-sync failures while keeping directory sync best effort; normalize VS Code links by stripping only drive/UNC extended prefixes and using / separators, leaving unknown namespaces unchanged.
- Support Git for Windows's `NUL` device path and CRLF Worktree porcelain output, and avoid legacy Node Windows signal-0 behavior killing live lock owners.
- Compare Session cwd bindings and permission boundaries by physical path so Windows drive casing, path separators, extended prefixes (`\\?\\`), UNC paths, and symlinks remain compatible; the browser delegates physical identity validation to Host.

## 0.1.13 — 2026-09-17

### 中文

#### 新增

- 为已管理 Worktree 增加只读“Git 与变更”Dashboard：用户可选择并修改本地 branch 基线，查看 commit 历史、changed files 和 unified diff。
- Dashboard facts 支持选择除当前 Worktree branch 之外的本地 branch 并保存，替换 Sidecar 中原先的 `baseBranch`；保存后的有效基线会成为 Git Tab 选择器的默认值，若基线缺失或等于当前 branch，Git Tab 会提示用户选择，同时保持 Dashboard 工作区信息正常展示。
- 增加 commit/path 归属校验、首个 Git Tab lazy load、刷新 ready 内容保留、binary/超大 diff 降级以及旧请求结果隔离。
- Git 与变更 Tab 在有效基线加载后默认选择“基线汇总”，不再自动选中第一个 commit；切换基线 branch 也会回到该汇总。
- 基线汇总支持 **包含工作区改动**：以基线到当前工作区的真实净 projection 展示 committed、staged、unstaged、untracked、删除和重命名改动，并保持按需刷新。
- 当已保存有效基线时，Overview 按需分别展示 ahead/behind、已提交变更和未提交工作区变更的行数；Git 与变更的 changed-file 栏标题同步展示当前目标的 +/- 总行数，文件行统计使用与文件名对齐的字号，并使用绿色 `+N` 和红色 `-N`；这些 Git 数值保持为临时 projection，不写入 Sidecar。

#### 优化

- Sidecar schema 升级至 v5，严格保留可选 `baseCommit`，同时兼容读取 v1–v4 历史记录。
- Git Dashboard 复用现有 `/api` Worktree Manager transport，并沿用 Provider 的 argv、超时、取消和输出边界。
- 将 Overview 中的基线编辑改为铅笔图标入口和固定尺寸的 DSH 弹窗：搜索框常驻顶部，下方是有固定高度、可滚动的 branch 列表（默认展示约七条），过滤 branch 只替换列表内容而不改变弹窗尺寸。
- 收窄 Git 读取成本：working-tree 的存在性与路径授权改用仅路径 projection，未跟踪文件的行数统计限定为前 50 个（其余显示“未知”），多选 commit 的归属校验改为基于一次固定的 history projection，二进制基线不再经过文本临时文件比较（文本基线仍使用临时文件执行 `--no-index` 比较）。
- changed-file 行改用文件名的颜色区分增删改，并在行标题与无障碍标签中给出本地化状态；超过 2000 行的 Diff 会先折叠并可手动展开；Main 的“Git 与变更”视图不再发起任何 Git 读取。
- 在提交栏标题增加默认关闭的**多选提交**开关：关闭时点击 commit 直接查看该 commit 自己的 Diff，打开后才启用多选提交；关闭开关时会把多选收敛回当前聚焦的 commit。
- 移除变更文件中每行的“在侧栏打开”入口，打开文件统一由汇总 Diff 工具栏的**在侧栏打开**提供；该按钮改用方形右上箭头图标，修正原先 icon 被压缩、与文字基线不对齐的问题。
- 可拖动分割线补齐两侧边线：上下分割线同时绘制上边和下边，左右分割线同时绘制左边和右边，两侧面板的边界更清晰。

#### 修复

- 修复创建恢复可能用 Worktree 实时 HEAD 覆盖不可变获取 commit `baseCommit` 的问题：创建后校验与崩溃恢复只在适配器无法捕获时补齐该值，被中断创建后已继续提交的 Worktree 不再把自己记录为基线。
- 修复未保存基线（或基线等于当前 branch）时 Git 与变更 Tab 无法读取的问题：Git Tab 与 Overview 现在以不可变 `baseCommit` 作为隐式基线读取，并在 Base fact 展示解析出的 commit；仅当记录既无可用基线也无捕获值时才保持未选择并提示选择分支。
- 已保存的基线 branch 被删除后，history 与 Overview 返回 `baseline-unknown` 的显式不可用状态，而不是通用 Git 失败；完整 ref 路径（如 `refs/heads/...`）、tag、远端引用与 revision 表达式仍被直接拒绝。
- 超过 Provider 输出上限的 changed-file 列表改为返回显式截断 projection 并在浏览器给出本地化提示，不再表现为通用 Git 错误。
- 移除没有调用方的 `isCommitAncestor` 与 `isExactCreatedWorktree`，并修正本分支新增测试文件中的 lint 错误，使 `pnpm run lint` 通过。

### English

#### Added

- Add a read-only Git & Changes Dashboard for managed Worktrees where users can select and change a local branch baseline for commit history, changed files, and unified diffs.
- Let Dashboard facts save any local branch except the current Worktree branch, replacing the Sidecar's previous `baseBranch`; use a saved baseline as the Git-tab selector default only when it differs from the current branch, and prompt for a baseline when no valid fact exists while keeping Dashboard Workspace information visible.
- Add commit/path membership checks, first-Git-tab lazy loading, ready-content-preserving refreshes, binary/oversized-diff degradation, and stale-result isolation.
- Make the Git & Changes tab select **Baseline summary** by default after loading a valid baseline instead of the first commit; changing the baseline branch returns to that summary.
- Add an **Include working tree** option to the Baseline summary: show a true net baseline-to-live-tree projection with committed, staged, unstaged, untracked, deleted, and renamed changes, refreshed on demand.
- When a valid persisted baseline exists, let Overview read and show ahead/behind plus separate committed and uncommitted line totals on demand; the Git & Changes changed-file header also shows +/- totals for the current target, file statistics use the filename-aligned size, and changed files use green `+N` additions and red `-N` deletions, with Git metrics kept ephemeral rather than persisted in the Sidecar.

#### Improved

- Upgrade the sidecar schema to v5 with strict optional `baseCommit` support while continuing to read v1–v4 historical records.
- Reuse the existing `/api` Worktree Manager transport and the Provider's argv, timeout, cancellation, and output bounds.
- Replace the Overview baseline editor with a pencil-icon trigger and a fixed-size DSH dialog whose search field stays above a fixed-height, scrollable branch list (about seven rows by default); filtering local branches swaps the rows without resizing the dialog.
- Tighten Git read cost: working-tree presence and path authorization use a paths-only projection, untracked line statistics are bounded to the first 50 files (the rest report Unknown), multi-commit membership is authorized against one pinned history projection, and binary baselines are no longer compared through a text temporary file (text baselines still use one for the `--no-index` comparison).
- Mark changed-file rows with the filename color while keeping a localized status in the row title and accessible label; fold diffs past 2000 rendered lines behind a reveal action; and issue no Git read at all for the Main Git & Changes view.
- Add an off-by-default **Multi-select commits** switch to the commits header: clicking a commit shows that commit's own diff, the switch enables additive multi-selection, and turning it off collapses the selection back to the focused commit.
- Remove the per-row open-in-sidebar action from changed files so the summary diff toolbar's **Open in Sidebar** is the only file reveal action, and swap its icon for the square right-up arrow so it keeps its aspect ratio and centers with the label.
- Draw both edges of each draggable divider: the row divider now draws its top and bottom lines and the column divider draws its left and right lines, so the panes on either side each get their own edge.

#### Fixed

- Stop creation recovery from overwriting the immutable acquisition commit `baseCommit` with the live Worktree HEAD: post-create inspection and crash recovery now only fill that value when the adapter could not capture it, so a Worktree that kept committing after an interrupted create is no longer recorded as its own baseline.
- Let the Git & Changes tab read a Worktree whose saved baseline is absent or equal to the current branch: the Git tab and the Overview now read against the immutable `baseCommit` as the implicit baseline and show the resolved commit in the Base fact; only a record with neither a usable baseline nor a captured value stays unselected and prompts for a branch.
- Report an explicit `baseline-unknown` unavailable state for history and Overview when a saved baseline branch no longer exists, instead of a generic Git failure; full ref paths such as `refs/heads/...`, tags, remote-tracking refs, and revision expressions are still rejected outright.
- Return an explicit truncated changed-file projection with a localized browser notice when a list exceeds the Provider output bound, instead of a generic Git error.
- Remove the unused `isCommitAncestor` and `isExactCreatedWorktree` surfaces, and fix lint errors in the branch's new test files so `pnpm run lint` passes.

## 0.1.12 — 2026-09-14

### 中文

#### 优化

- 将支持的最低 DSH 版本基线提高至 `dsh-v0.1.5-rc.1`，并更新所有 `@deepseek-ai/dsh-*` peerDependencies 范围为 `>=0.1.5-rc.1`，解决新版 DSH 环境下的安装依赖匹配问题。

### English

#### Improved

- Raise the minimum DSH compatibility floor to `dsh-v0.1.5-rc.1` and update all `@deepseek-ai/dsh-*` peerDependencies to `>=0.1.5-rc.1` to resolve prerelease dependency resolution in modern DSH environments.

## 0.1.11 — 2026-09-14

### 中文

#### 新增

- 增加仅插件的 Worktree Dashboard 预览版，提供概览、会话、Worktree 指令、创建/归档和在应用中打开入口。
- 支持从 Worktree、Local/Main 行和 Session 标题快捷入口打开 Dashboard，并保持原生 Session 页面与 DSH 数据不变。

#### 优化

- 优化 Dashboard 的会话导航、获取事实展示和 Worktree 行内操作栏，悬浮时为过长名称提供横向滚动。

#### 修复

- 修复 Local 行 Dashboard 入口和预览状态文案，明确标识尚未接入的操作。
- 修复折叠且有 Session 运行时的 Worktree 指示器与名称重叠，并让运行状态与悬浮名称滚动共用同一套协调逻辑。
- 修复并兼容 DSH 会话持久化快照格式，并在 Sidecar 存储中保留 Worktree 指令、创建与导入时间等获取元数据。

### English

#### Added

- Add a plugin-only Worktree Dashboard preview with overview, Sessions, Worktree instructions, creation/archive, and an open-in-app launch entry point.
- Open the Dashboard from Worktree, Local/Main, and Session-header shortcuts while leaving the native Session page and DSH-owned data unchanged.

#### Improved

- Improve Dashboard Session navigation, acquisition-fact presentation, and the Worktree inline action rail with hover scrolling for long labels.

#### Fixed

- Fix the Local-row Dashboard entry and preview status copy so unavailable actions are clearly marked.
- Fix collapsed running Worktree rows whose activity indicator overlapped the label, and coordinate activity scrolling with hover scrolling through one shared loop.
- Support DSH session persistence snapshot reloading and preserve acquisition metadata in sidecar storage.

## 0.1.10 — 2026-09-08

### 中文

#### 新增

- 将 Worktree 生命周期拆分为保留目录和绑定的归档、磁盘清理与移出插件管理，并增加默认折叠的归档分组。
- 支持对仅元数据标记归档且磁盘未清理的 Worktree 进行取消归档（Unarchive），直接恢复至活跃状态。
- 在 Worktree Header 搜索与添加工作区之间新增「全部折叠」按钮，支持一键折叠所有工作区与 Worktree 节点。
- 支持 Worktree 分支漂移的只读投影与显式采用（adopt），并在创建同级 Worktree 时基于当前实际分支。
- 支持在统一 Provider 运行时状态映射下过滤外部 Worktree 导入候选，排除缺失、可修剪与 detached 状态。
- 将新建 Worktree 目录名简化为短随机字符（`wt_` + 12 位十六进制），并增加名称碰撞预检与自动重试退避。

#### 优化

- 将活跃 Worktree 菜单操作文案与图标调整为「归档 Worktree」，并将 Worktree Header 搜索优化为与 DSH 原生一致的单图标折叠展开输入框。
- 优化活跃 Worktree 状态的原生 HoverCard 指引、通知队列与双语提示文案。

#### 修复

- 修复归档 Session 的定位和上下文、forget 后的异步恢复、清理后的权限重试，以及缺失目录和注册信息引发的错误恢复状态。

### English

#### Added

- Separate the Worktree lifecycle into archive with directory and binding retention, disk cleanup, and removal from management, with a collapsed archive group.
- Support unarchiving metadata-archived worktrees whose disk directories are intact, restoring them directly back to active status.
- Add a "Collapse All" button between the search slot and add workspace button in the Worktree Header to collapse all workspaces and worktrees in one click.
- Project runtime branch drift, support explicit branch adoption, and base sibling Worktree creation on the observed branch.
- Filter external Worktree import candidates using a shared Provider runtime status mapping that excludes missing, prunable, or detached entries.
- Shorten newly generated Worktree directory names to a 12-character random hex suffix with preflight collision retries.

#### Improved

- Update active Worktree menu action copy and icon to "Archive Worktree", and optimize Worktree header search into a DSH-native collapsible search input.
- Optimize active Worktree native HoverCard guidance, notification queue toasts, and bilingual tips.

#### Fixed

- Correct archived Session navigation and context, asynchronous recovery after forget, permission retry after cleanup, and false recovery from missing directories or registrations.

## 0.1.9 — 2026-09-04

### 中文

#### 版本说明

- 尽管本次废弃旧 DSH runtime 支持并提高最低兼容 graph 属于兼容性破坏，但 package 仍处于 0.1.x 预发布/初始阶段，因此有意以 patch 版本 `0.1.9` 承接该升级以保持预发布验证序列连续；这只是本阶段的明确例外，稳定版本仍遵循兼容性破坏使用 major 的规则。

#### 新增

- 适配 DSH `dsh-v0.1.2-rc.1` 的 Session/Workspace Controller、共享 Store 和 Client UI contract。
- 通过浏览器本地 Workspace membership projection 在原生 Workspace 刷新后保留 Worktree Session 归属。

#### 优化

- 使用 Session activity 和 Workspace creation metadata 派生最近 Workspace，并保持相同时间戳下的原生顺序。
- 将 Main Session 创建和 Workspace 目录选择委托给 DSH 原生 UI Workspace service。
- 优化 binding reconciliation 与定向刷新，减少无关 Workspace 的重复读取。
- 新建 Worktree 插入所属 Workspace 的 Worktree 列表头部并保留既有顺序。

#### 修复

- 修复 Host 权限适配器在真实 DSH Session 实例下因事件属性不匹配直接判定为未验证的问题，使 Worktree Session 能够正常触发确认并应用 Full Access。
- 修复在取消或关闭恢复期间因未捕获的中断 Promise 导致 unhandled rejection 掩盖真实加载错误的问题。

#### 删除

- 删除对 `dsh-v0.1.1-rc.2` 及更早 Client runtime graph、可写 Workspace list 和 `recentWorkspaceId` 的兼容支持。

### English

#### Versioning note

- Although removing the legacy DSH runtime support and raising the minimum compatibility graph is a breaking change, the package is still in the 0.1.x prerelease/initial phase, so `0.1.9` intentionally carries the upgrade as a patch to keep the prerelease validation line continuous; this is an explicit phase-limited exception, and stable releases still use major for breaking compatibility.

#### Added

- Adapt to the DSH `dsh-v0.1.2-rc.1` Session/Workspace Controllers, shared Store, and Client UI contracts.
- Preserve Worktree Session membership across native Workspace refreshes through a browser-local projection.

#### Improved

- Derive the recent Workspace from Session activity and Workspace creation metadata while retaining native order for tied timestamps.
- Delegate Main Session creation and Workspace directory picking to DSH's native UI Workspace service.
- Optimize binding reconciliation and targeted refreshes to avoid unrelated Workspace reads.
- Insert new Worktrees at the head of their Workspace list while preserving existing order.

#### Fixed

- Fix host permission adapter mismatch against genuine DSH Session instances, allowing Worktree Sessions to trigger confirmation and enter Full Access.
- Prevent unhandled rejections during abort and shutdown recovery from masking fatal loader errors.

#### Removed

- Remove compatibility with the `dsh-v0.1.1-rc.2` and earlier Client runtime graph, writable Workspace lists, and `recentWorkspaceId`.

## 0.1.8 — 2026-09-01

### 中文

#### 新增

- 增加事务化 Git mutation kernel，统一 repository lock、sidecar journal 和失败恢复。
- 通过 DSH subprocess runtime 执行 Git 操作，并限制进程生命周期和诊断输出。
- 支持从 Session 菜单复制非空 Worktree Session 的 ID。

#### 优化

- 合并 repository identity 与 branch checkout facts 的 Git 查询，同时兼容不支持相关 ref-format atom 的旧版 Git。

#### 修复

- 强制 Worktree 删除使用最新 mutation token，并修复子目录 Workspace health、sidecar repository 归一化和 Git subprocess cleanup 的错误分类。

### English

#### Added

- Add a transactional Git mutation kernel with repository locking, sidecar journaling, and failure recovery.
- Run Git operations through the DSH subprocess runtime with bounded process lifetime and diagnostics.
- Add a menu action to copy the ID of any non-blank Worktree Session.

#### Improved

- Consolidate repository identity and branch checkout fact reads while retaining compatibility with Git versions that lack the related ref-format atom.

#### Fixed

- Require a fresh mutation token for Worktree removal and correct subdirectory Workspace health, sidecar repository normalization, and Git subprocess cleanup classification.

## 0.1.7 — 2026-08-28

### 中文

#### 新增

- 为绑定 Worktree 的 Session 提供经原生确认的完整访问权限流程，并继续保留审批提示。
- 使用原生 Workspace 添加图标作为 Worktree 入口。
- 支持从 Worktree 菜单复制路径。
- 支持显示 Session 的原生工作状态。
- 在 Worktree 菜单中提供 active Worktree 创建入口，并支持 Local Worktree 创建。
- 支持将 fork 出的 Session 绑定到 Worktree。

#### 优化

- 优化 Session 状态点、尾部布局和可见位置，并恢复 Session header hover card 与原生 hover 详情。
- 保留手动 Session overflow 展开状态。
- 延迟 fork Session 的 Worktree membership 投影，避免过早显示不完整关系。

### English

#### Added

- Add a native-confirmed Full Access flow for Sessions bound to a Worktree while keeping approval prompts enabled.
- Use the native Workspace add icon as the Worktree entry point.
- Add a copy-path action to the Worktree menu.
- Show the native working state for Sessions.
- Add an active Worktree creation entry to the Worktree menu and support Local Worktree creation.
- Bind forked Sessions to their Worktree.

#### Improved

- Improve Session status dots, trailing layout, and visible placement, and restore the Session header hover card and native hover details.
- Preserve manual Session overflow expansion.
- Delay forked Session Worktree membership projection to avoid showing an incomplete relationship too early.

## 0.1.6 — 2026-08-26

### 中文

#### 新增

- 支持在不移动或修改目录的情况下导入已有的外部 Git Worktree。
- 支持在浏览器本地保存 Workspace 的展开状态，并在刷新后保留有效状态。
- 支持定位、临时展示、突出显示当前 Session，并将其放置在可见树中。

#### 优化

- 适配当前 upstream DSH 的约束。
- 刷新 Workspace 时避免使用过期数据创建 Worktree。
- 优化位于 Git 仓库子目录中的 Workspace 的仓库根目录解析。
- 优化当前 Session 展示的间距和定位表现。

#### 删除

- 删除当前 Session 展示中不必要的引导框。

### English

#### Added

- Import existing external Git Worktrees without moving or editing their directories.
- Persist Workspace expansion state in the browser and retain valid state across refreshes.
- Locate, temporarily reveal, highlight, and position the current Session in the visible tree.

#### Improved

- Align with the current upstream DSH constraints.
- Avoid creating Worktrees from stale data while the Workspace is refreshing.
- Improve repository-root resolution for Workspaces inside a Git repository subdirectory.
- Improve the spacing and positioning of the current Session presentation.

#### Removed

- Remove the unnecessary guide frame from the current Session presentation.
