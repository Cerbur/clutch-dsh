# clutch-dsh-worktree 协作说明

## 适用范围与职责定位

本文件适用于 `packages/clutch-dsh-worktree/` 及其子目录，是面向 coding agent 的 package-level 工作指引与硬约束索引。
仓库根目录 [`../../AGENTS.md`](../../AGENTS.md) 的 workspace 规则同样适用。

- **术语规范**：DSH 当前 UI 将 Project 称为 Workspace。在描述领域关系模型时使用 Project，在描述 DSH API 或 UI 结构时沿用 Workspace。
- **Package 性质**：`@cerbur/clutch-dsh-worktree` 是单一插件 package，包含 contract、provider、manage、host 与 browser client 内部源码模块，不是需独立发布的 workspace package。
- **权威设计文档索引**：完整的领域模型、Worktree 四大生命周期、事务控制、分支漂移与恢复算法已收拢至权威架构文档，修改前先阅读：
  - 架构与设计：[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
  - 本地开发与联调：[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)
  - 浏览器客户端接缝：[`src/client/README.md`](src/client/README.md)
  - Agent 指令与工具接缝：[`docs/WORKTREE-TOOLS.md`](docs/WORKTREE-TOOLS.md)
  - 发布与版本参数：[`docs/RELEASING.md`](docs/RELEASING.md)（通用发布流程见根目录 [`../../docs/RELEASING.md`](../../docs/RELEASING.md)）

---

## 关键硬约束与架构不变量 (Hard Invariants)

在修改本 package 任何代码或配置时，必须严格遵守以下硬约束：

### 1. 数据所有权边界 (Data Ownership Boundary)

- **DSH 是唯一原始数据源**：插件绝不写入、复制或篡改 Project 原始目录、Session 身份与元数据、原始列表、消息、提示词与会话历史。2026-11-09 人类批准的唯一扩展：仅对本次新建、尚未启动的 Session，通过 DSH 导出的 appendPluginRecord 追加官方 Forge Worktree request/created 事实；不得补写旧 Session、直接写日志文件或改写 header。
- **Sidecar 存储范围**：插件仅在 host 数据目录维护外部关系索引（`projectId`、`worktreeId`、`sessionId`、Worktree 路径、branch、source、生命周期状态、指令，以及获取事实 `createdAt`/`importedAt`、不可变获取 commit `baseCommit` 和用户可改写的 Dashboard 基线 `baseBranch`）。Git ahead/behind、changed-file 行数与 working-tree 快照属于运行时 projection，只读且绝不写入 Sidecar。
- **独立 Forge 启用**：通过 DSH pluginManager 独立启用已安装且兼容的官方 Forge bundle，不下载、不挂为 Worktree 子插件，卸载 Worktree 时保留 Forge。Home 中的 forge-activation 偏好只记录每个 profile 的一次性首次加载尝试，独立于关系 Sidecar。之后手动禁用在普通重启、读取列表及使用已有 Session 时保留。侧栏、Dashboard、Agent 显式新建 Worktree Session 时直接按需启用，无需弹窗；保留单独禁用的组件，等面板与服务实际就绪后才新建 Session，失败或需要重启时不建。Dashboard 打开 Diff 仍须单独确认启用。
- **禁止污染业务目录**：严禁向业务工作区或项目根目录写入 `AGENTS.md`、临时索引或凭据。新 checkout 放在源 Git 根的 `.agents/worktrees/clutch/` 专属池以兼容官方恢复；旧 Workspace 的 `.agents/clutch-worktrees/` 与旧 Home 池保持原位。Clutch 首次创建共享父池 `.agents/worktrees/` 时写入官方默认的 `.gitignore`（`*`）。已有父池的规则由其所有者管理。专属子池保留自己的忽略文件。Sidecar、锁与偏好仍在 DSH Home。
- **降级容灾**：Sidecar 损坏或不可用时，原生 Project/Session 视图必须完全可读；插件进入降级只读状态，严禁使用空索引覆盖 DSH 原始数据。
- **根目录缺失降级**：仅当 `stat` 明确返回 `ENOENT` 确认 Workspace 根目录确实缺失时，Sidecar 支撑的读取（Worktree 列表、Session 绑定、已记录指令）才允许继续投影，Git 相关读取以专用 `WORKSPACE_ROOT_MISSING` 失败并由 Client 显示本地化的目录缺失状态（`workspaceMissing`）；未知 Workspace、非绝对 root、存在但不是目录或无法解析的 root 必须保留 `WORKSPACE_NOT_FOUND` 语义，严禁误报为目录缺失。降级读取不得放宽身份校验、写入门禁与破坏性操作确认。

### 2. Session 与运行时 cwd 契约

- 一个 Session 最多绑定一个 active Worktree；一个 Worktree 可绑定多个 Session。
- 原生 Session 通过原 Workspace 创建，当前 cwd 由 DSH `workingDirectory` 服务和 projection 拥有；插件不得改写 header、权限配置或追加 §1 例外之外的事件。新 Session 在 Agent maintenance 内先切换目录，再同步追加官方 request/created，经 sessions.flush 确认持久化后才绑定并接收输入。Active binding 必须匹配当前 cwd，解绑或清理不得重定向运行任务。旧注入 adapter 仍可按无绑定/main/detached 使用 Project 根、active 使用 Worktree 的兼容规则派生；**严禁将 cwd 持久化写回 DSH Session 元数据**。
- 绑定操作必须幂等；绑定冲突必须显式报错。删除 Worktree 时关系转为 detached，绝不删除 DSH Session。
- **平台路径身份**：Provider 通过 `stat`/`realpath` 比较物理身份；只有明确的 `ENOENT` 才允许回退词法比较，权限或其他 I/O 不确定性必须 fail closed。Client 快照路径仅用于候选筛选，最终 Session cwd 关系由 Host 重新校验。
- **Sidecar durability**：临时文件必须通过可写句柄同步后才能发布；临时文件同步失败不得吞掉，只有目录同步保持 best effort。

### 3. 刷新作用域最小化 (Minimum-Scope Refresh Invariant)

Refresh scope is determined by the smallest affected identity.

- A Worktree mutation or binding change updates only the affected Worktree
  projection and refreshes at most its owning Workspace.
- A Workspace-scoped change refreshes only the affected Workspace.
- Context projection is invalidated only when the current Session/Workspace is affected.
- Global refresh is reserved for initial Worktree entry, reconnect/baseline recovery,
  explicit global retry, or a deliberately diagnosed unknown scope.
- Targeted refreshes merge into the existing ready projection and never clear unrelated
  Workspaces.
- Stale-result guards are not request deduplication; equivalent in-flight targeted reads
  must be shared.
- The `listBindings` interface is Workspace-scoped; Worktree-level updates use a targeted
  Workspace read plus a local Worktree merge.

### 4. 保持 Ready 内容与防白屏 (Ready Content Preservation)

任意 Client refresh、native list 投影重放或错误切换，**严禁先清空当前 ready 内容触发白屏**。已有视图必须保持可见直到新数据加载完成或产生显式目标错误。

### 5. 模块依赖单向流动

严格遵循依赖拓扑：`contract` ← `provider`，`contract` ← `manage` ← `host`，`contract` ← `client`。

- `src/client/` 保持 browser-safe，严禁引入 Node API、Git 模块或 Sidecar 文件操作；
- `src/provider/` 严禁反向引入 Manage、Host 或 Client。

### 6. Git 执行安全性

- 所有 Git 操作必须通过结构化 argv 数组执行，指定显式 cwd 并限制输出大小（bounded output）；
- **严禁通过 bash、cmd、powershell 等 shell 解释器执行 Git**；
- 必须具备命令超时与进程清理超时（cleanup deadline），防止子进程树挂起；
- Git 操作仅限管理 worktree 与元数据，**严禁修改工作树中的业务文件**。

### 7. 生命周期与破坏性操作安全

- Host 关闭取消尚未取得的 shard、repository 与 candidate 锁等待；已持锁的写入保留所有权直到完成并释放。通知长轮询必须短于 Desktop 升级 API drain 的控制期限，不能依赖尚未开始的 Host disposal 唤醒它。
- 磁盘清理（`git worktree remove`）必须经过二次确认，明确告知不校验运行状态，由用户确认任务已停止；
- 移出管理仅清理插件索引，保留磁盘文件与 DSH 原生 Session；
- 未知路径或存疑状态严禁执行非幂等或破坏性清理。

### 8. Client 错误提示必须由事件驱动

- 在操作的 `catch` 或失败回调中调用 `worktreeNotifications.reportError(...)` 或 `report(...)`，每次失败只上报一次。事件携带结构化错误码、原始消息、必要的上下文和来源；跨 Host/Client 边界包装错误时保留底层 `causeCode`。不要先把错误存进 React state，再通过 render 或 effect 观察状态来上报。仅需组件内处理的字段校验（如 Workspace 重名）可就地提示。
- `notification-center` 按上报顺序串行处理事件，每次分配独立的 `reportId` 并写入历史。是否弹 toast 由统一层根据错误码、根因和操作来源（如主动重试、后台刷新、批量子项）决定；业务组件不得自行弹错误 toast，也不得匹配本地化文案。相同原因可合并待展示的 toast，每次失败仍有独立记录。
- 已发出的操作在视图卸载或目标切换后失败，仍按原上下文以 `retired` 来源静默上报。组件存活检查只约束界面更新和恢复回调。React 提交后可按既有 `reportId` 登记或撤销恢复按钮；只有确认恢复成功才调用 `resolve(reportId)`。开始重试、关闭视图或撤下按钮都不代表已解决。100 条历史上限须保留活动恢复项和待展示 toast，包括恢复按钮延迟登记的情形。
- 修改这条链路时，用回归覆盖受影响的边界：同一组件在下一次渲染前连续报 A、B（含重复码）仍按序入历史；卸载后失败可查；重试成功才解决；超过 100 条时仍可登记恢复。调整 toast 策略时，对照验证 `WORKSPACE_ROOT_MISSING` 静默且保留 `workspaceMissing`，以及根目录存在、仅单个 checkout 缺失时主动刷新仍提示修复。

机制见[架构文档的错误通知与恢复入口](docs/ARCHITECTURE.md#错误通知与恢复入口)，各场景的提示策略见[行为参考的处理错误](docs/BEHAVIOR-REFERENCE.zh.md#处理错误)。

---

## 重要禁止事项 (Prohibitions)

- ❌ 严禁修改 DSH 核心源码、Session/Project 元数据或消息记录；
- ❌ 严禁往用户项目目录写入 `AGENTS.md`、配置文件或临时数据；§1 已批准的专属 Worktree 池及首次创建共享父池时的默认忽略文件除外；
- ❌ 严禁通过 shell 执行任何 Git 命令；
- ❌ 严禁从 feature worktree 执行 `npm publish`（发布必须在 release worktree 进行）；
- ❌ 严禁在未经确信或未经用户二次确认时执行破坏性清理；
- ❌ 严禁把运行时 Git projection（ahead/behind、行数、working-tree 快照）写入 Sidecar，或让 Git Dashboard 成为第二数据源；Sidecar 只允许 §1 列出的持久事实，其中 Git 相关项仅为用户显式保存的 Dashboard `baseBranch` 与不可变获取事实 `baseCommit`；
- ❌ 严禁破坏双语 README 的结构同步性（中英文 README 标题级别序列必须完全一致）。

---

## Tool 定义的人类决策门禁

全部 agent tool（含条件注册）须遵循 [docs/TOOL-SCHEMA-STANDARD.md](docs/TOOL-SCHEMA-STANDARD.md)，
通过默认 test 中的真实注册、递归跨 provider profile、输入校验与安全事实测试。
失败时先修 tool；若怀疑测试/规则错误，停止有争议的调整，提供失败输入输出、实现与官方规范对照，
由人类决定是测试还是 tool 的问题。不得为过关先删/跳过/改弱断言、更新快照或放宽契约；
父 Session 不能代替人类批准。新增覆盖和不减弱约束的测试组织重构允许进行。

## 文档同步要求 (Documentation Synchronization)

- **README 面向插件用户**：DSH 会展示 npm 中的 README；两种语言只保留功能介绍、安装、截图、常用操作、兼容要求与必要的使用限制。不要加入代码结构、API/schema 参数、实现算法、刷新时序或测试门禁。代码与架构说明放入 `docs/ARCHITECTURE.md`，开发与检查命令放入 `docs/DEVELOPMENT.md`，工具契约放入 `docs/WORKTREE-TOOLS.md` 和 `docs/TOOL-SCHEMA-STANDARD.md`。需要 agent 关注的新文档必须加入本文件的文档地图。
- **已有功能的行为变更**：显示与隐藏、焦点、快捷键、会话偏好和读取生命周期等交互规则，统一在 [docs/BEHAVIOR-REFERENCE.md](docs/BEHAVIOR-REFERENCE.md) 和 [中文版](docs/BEHAVIOR-REFERENCE.zh.md) 的对应功能段落单独记录。写清触发条件、可观察结果和恢复条件，并用回归测试验证。此类变更（含缺陷修复）不向 README 追加行为约束，也不要求为了双语校验而修改 README。
- **npm 展示链接**：README 中的文档链接使用完整 GitHub URL，截图使用完整 raw URL，避免依赖 npm/DSH 的相对路径解析。双语链接指向对应语言，截图保持在安装后的 Features 表中。
- **公开使用指南变动**：新增或移除公开能力、更名操作入口、更改安装命令、兼容要求或用户必须执行的步骤时，同步更新 `README.md` 与 `README.zh.md` 中对应的使用说明，保持标题级别序列和语义对齐。
- **架构与模型变动**：调整领域模型、数据边界、生命周期状态、并发锁或依赖拓扑时，必须更新 `docs/ARCHITECTURE.md`；
- **开发与构建变动**：修改开发依赖、upstream DSH 基线、测试命令、本地联调步骤时，必须更新 `docs/DEVELOPMENT.md`；
- **版本发布前**：在 `RELEASE-LOG.md` 追加中英文双语变更日志；`package.json` 的 `version` 是版本唯一事实来源，禁止在 README 中硬编码当前版本号。

---

## 验证命令 (Verification Commands)

修改本 package 后，必须在 monorepo 根目录下运行并通过以下全部检查：

```bash
# 1. Workspace 结构检查
pnpm run check:workspace

# 2. Cordis patch 检查
pnpm run check:patches

# 3. 本包 ESLint 检查（包含 src 与 test）
pnpm --filter @cerbur/clutch-dsh-worktree lint

# 4. 本包 TypeScript 类型检查
pnpm --filter @cerbur/clutch-dsh-worktree typecheck

# 5. 本包构建
pnpm --filter @cerbur/clutch-dsh-worktree build

# 6. 本包全量单元/集成测试
pnpm --filter @cerbur/clutch-dsh-worktree test

# 7. README 双语结构校验
cd packages/clutch-dsh-worktree
node --test test/readme-parity.test.mjs
```

ESLint 是提交前独立必过的门禁，覆盖源码和测试文件；测试、构建或 typecheck 通过不能替代 lint。
所有 ESLint error 必须在提交前修复。Node 测试中使用 `URL` 时须显式从 `node:url` 导入，
避免运行时测试通过却仍触发 ESLint 的 `no-undef` 报错。

---

## 文档索引与开始工作前的读取顺序

### 文档地图

- **使用指南**：[`README.md`](README.md)（英文用户手册）、[`README.zh.md`](README.zh.md)（中文用户手册）
- **未决创建恢复方案**：[`docs/PENDING-CREATE-RECOVERY.md`](docs/PENDING-CREATE-RECOVERY.md)（显式取消创建意图、备份与安全验证）
- **架构设计**：[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)（核心领域模型、生命周期、事务控制、持久化设计）
- **开发指引**：[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)（环境准备、本地安装、联调、调试与贡献者门禁）
- **详细行为与接缝参考**：[`docs/BEHAVIOR-REFERENCE.md`](docs/BEHAVIOR-REFERENCE.md)、[`docs/BEHAVIOR-REFERENCE.zh.md`](docs/BEHAVIOR-REFERENCE.zh.md)（导航、Dashboard、Git、恢复与工具行为；修改对应功能前阅读）
- **Agent 工具契约**：[`docs/WORKTREE-TOOLS.md`](docs/WORKTREE-TOOLS.md)、[`docs/TOOL-SCHEMA-STANDARD.md`](docs/TOOL-SCHEMA-STANDARD.md)（工具实现接缝、schema 与人类决策门禁；修改工具前阅读）
- **发布指南**：[`docs/RELEASING.md`](docs/RELEASING.md)（包版本参数与发布前提）
- **客户端规范**：[`src/client/README.md`](src/client/README.md)（Browser Consumer、Overlay 与 Connection 契约）
- **截图标注规范**：[`docs/SCREENSHOT-ANNOTATION-SOP.md`](docs/SCREENSHOT-ANNOTATION-SOP.md)（框线、直接标签、对比图布局与制图流程）
- **更新历史**：[`RELEASE-LOG.md`](RELEASE-LOG.md)（面向用户的双语版本更新日志）
- **历史记录**：[`docs/superpowers/`](docs/superpowers/)、[`docs/issue-*`](docs/)（历史设计方案、实现计划与问题追踪，只读）

### 开始工作前的读取顺序

1. 仓库根目录 [`../../AGENTS.md`](../../AGENTS.md)
2. 本文件 [`AGENTS.md`](AGENTS.md)
3. 涉及核心逻辑时阅读 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
4. 涉及开发调试时阅读 [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)
5. 涉及客户端 UI 时阅读 [`src/client/README.md`](src/client/README.md)
