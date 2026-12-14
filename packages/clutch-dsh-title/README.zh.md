[English](README.md) | [简体中文](README.zh.md)

# @cerbur/clutch-dsh-title

@cerbur/clutch-dsh-title 为新的 DSH Session 提供可配置、易浏览的标题。在 DSH Web 中打开
设置 → 会话标题，可以选择内置或已保存的模板，也可以创建自己的模板。

标题可以组合会话日期、固定文字、受控分类和首条 prompt 的简短描述，例如
0912 | 🚀 | add token statistics。生成结果仍显示在 DSH 原生 Session 列表中；本 package
增加标题 provider 和设置管理器，不会替换原生列表。

## 安装

### 从 npm 安装

在已安装 DSH CLI 的环境中，将 package 加入 Web profile 并启动 DSH Web：

```bash
dsh plugin --profile web add @cerbur/clutch-dsh-title
dsh web
```

如果使用 DeepSeek Harness 源码 checkout 且没有独立的 dsh 命令，可使用等价的 pnpm dsh
形式。

如果安装时 DSH 已在运行，请在安装后重启 DSH Desktop，或重启 DSH Web 服务后刷新浏览器页面。
仅刷新页面无法应用 host 变更。插件客户端已加载但 host 服务尚不可用时，会通过原生 toast
提醒重启，每次客户端加载只提示一次；host 正常时不会提示。

### 从本地 checkout 安装

package 的 lib/ 目录由构建生成，不会提交到仓库。先构建 workspace package 和 DSH 源码
checkout，再通过绝对路径添加 package：

```bash
cd /absolute/path/to/clutch-dsh
pnpm install
pnpm --filter @cerbur/clutch-dsh-title build

cd /absolute/path/to/deepseek-harness
pnpm install
pnpm run build
pnpm dsh plugin --profile web add /absolute/path/to/clutch-dsh/packages/clutch-dsh-title
pnpm dsh web
```

修改源码、package 元数据或 cordis.patch.yml 后，需要重新构建 package，并再次执行绝对路径
添加命令。

## 功能

| 功能               | 预览                                                                                                        | 作用                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 原生 Session 标题  | <img src="assets/screenshots/session-title-list.png" width="420" alt="DSH 原生 Session 列表中的自定义标题"> | 选中的模板会自动组合日期、分类、固定文字和首条 prompt 摘要，生成紧凑标题。标题仍位于 DSH 原生 Session 列表中；plugin 不会接管该列表。    |
| 模板管理器         | <img src="assets/screenshots/title-settings.png" width="420" alt="DSH 设置中的会话标题模板管理器">          | 设置 → 会话标题支持预览、复制、编辑、保存、激活和删除，也可以在同一页面启用或关闭自定义标题生成。                                        |
| 灵活的模板字段     | —                                                                                                           | datetime 和 literal 字段以确定性方式解析，不使用模型。llm-enum 和 llm-text 是模型字段；当前模板引用的 LLM 字段会在一次结构化请求中提取。 |
| 生成统计           | —                                                                                                           | 累计成功调用与有消耗的失败调用次数，查看累计输入/输出/总 Token，以及可用时的最近一次模型调用明细。确认后可以重置已保存的统计。           |
| 输出修复与错误日志 | —                                                                                                           | 展开 Token 统计中的「重试设置」，选择 0–3 次额外调用并查看计数、最后一次修复时间和最近 10 条异常，并在确认后重置。                       |

## 使用

### 选择标题模板

1. 使用 dsh web 启动 DSH Web。
2. 打开设置 → 会话标题。
3. 保持使用标题模板开启，选择一行并点击激活。
4. 创建新的 Session 并发送首条消息，生成标题。

新设置文件默认选中只读的 default 模板。新选择的格式不会改写已有标题，除非 DSH 显式
生成或刷新标题。

### 管理模板

全新的设置包含可编辑的 emoji 模板，其描述最多 64 个 Unicode 字符，同时保持内置 default
模板处于选中状态。emoji 模板可以编辑或删除；删除后，在之后重新注册设置时不会自动重新出现。

- 可以复制任意一行（包括 default），打开可编辑副本。
- 为副本填写唯一名称，编辑 YAML 并点击保存。保存不会自动激活。
- 需要让已保存模板生效时，点击激活。
- 可以查看或选择 default，但不能编辑或删除。
- 删除当前激活的自定义模板后，会选择 default。
- 每一行在编辑时都会展示示例标题。示例不调用模型。

### 创建自定义模板

编辑器接受 template 和可选的 fields。模板中的
${daytime} 会从 fields.daytime 解析，${desc} 会从 fields.desc 解析：

每个 ${fieldName} 引用都会由 fields.<fieldName> 解析；它只是字段替换，不是指令或表达式。

```yaml
template: '${daytime} | ${desc}'
fields:
  daytime:
    kind: datetime
    source: session.createdAt
    format: MMDD
    timezone: Asia/Shanghai
  desc:
    kind: llm-text
    instruction: Summarize the first prompt in a few words
    maxCharacters: 32
```

确定性值使用 datetime 或 literal；受控的模型分类使用 llm-enum；简短的模型生成文本使用
llm-text。保存时会先校验 YAML 和字段定义，校验通过后模板才可以被激活。

### 刷新 / 重新生成标题

在侧边栏打开会话菜单，选择「重命名」即可手动指定并固定标题。如果宿主提供标题刷新操作，
刷新时会再次运行当前 provider，并使用 Session 原始的 createdAt。
DSH `dsh-v0.3.0-rc.1` 的标准 Web 侧边栏提供「重命名」，没有标题刷新操作。

### 关闭自定义标题

在设置 → 会话标题中关闭使用标题模板。已保存的模板和选择会保留，本插件通过 DSH 共享的
标题模型执行器生成首条 prompt 的纯文本标题。

### 查看生成统计

打开设置 → 会话标题，可以查看纳入统计的标题模型调用次数、输入 Token、输出 Token、总 Token，
以及模型提供时的最近一次模型调用明细。每次成功的模型调用计一次，即使用量为零或未上报用量。
失败调用只要报告了实际 Token 消耗也计一次；仅排除失败且消耗为零或未上报消耗的调用。
重试调用遵循相同规则，因此一次有消耗的失败尝试加一次成功修复计两次。成功且有消耗的同一次
调用不会重复计数。Token 包含所有调用报告的实际消耗。只包含确定性字段的模板不增加生成统计。
重置需要确认。

成功读取当前主机的统计后即可重置，包括本地安装的插件。Token 统计块和计数格在浅色与深色
主题中都继承设置面板的背景。

旧统计缺少重建每次调用结果与消耗所需的完整明细，因此保留历史计数。重置统计后可从零开始
按新规则累计。

### 设置修复次数并查看错误日志

在 Token 消耗统计块中，展开计数下方默认折叠的「重试设置」，即可访问输出修复设置和错误日志。
使用其中的下拉菜单选择模型输出不可用时额外调用的次数，范围为 0–3，0 表示关闭修复。
计数、重试设置区域和错误日志之间使用分割线分隔。
下拉框使用 DSH 设置选择器的底色，在悬停或展开时高亮。
选择会立即通过 DSH 设置保存，用于后续生成或刷新。所有调用共用标题超时预算；传输错误、
取消或超时不重试。

展开「重试设置」后直接显示错误日志，展示累计异常次数、重试次数、修复成功次数、最后一次
成功修复时间，以及最近 10 条异常的表格，最新记录在前。展开一行的响应详情可以查看消息序号、
拒绝原因和有界的原始响应。重新加载会刷新诊断数据。「重置异常统计」需要确认，并重置整个
错误日志域，包括异常次数、重试次数、修复成功次数、最后一次修复时间和全部异常记录。
Token 统计和模板各自独立。

clutch_title_diagnostics storage domain 仅持久化最近 10 条异常，新增记录时淘汰最旧记录，
不会减少累计计数。旧的 lastIncident 在读取时导入，下次写入时替换为 recentIncidents。
titleStats remote namespace 提供 getDiagnostics 和 resetDiagnostics；每条异常还会输出一条
warning。诊断读取失败时，面板会显示错误，并禁用重置操作，直到读取成功。
即使后续设置刷新挂起，重置结果与错误也会及时返回。
诊断独立刷新，错误日志缓慢或不可用不会延迟模板加载或修复次数保存。
诊断写入在超时后成功时只累计一次；后续到达的记录和重置操作仍保持独立。
更换存储连接时，也会保留这些已完成的写入及后续记录。

## 模板参考

模板使用简单的字段替换：

| 字段类型 | 用途                                         | 是否使用模型 |
| -------- | -------------------------------------------- | ------------ |
| datetime | 使用 session.createdAt 格式化 Session 时间戳 | 否           |
| literal  | 插入固定文字                                 | 否           |
| llm-enum | 从声明的受控值中选择一个                     | 是           |
| llm-text | 生成一段简短文本                             | 是           |

使用 ${identifier} 形式的占位符。identifier 必须对应已声明的字段。占位符不支持函数、
表达式、条件、循环或任意代码。未知字段、格式错误的 YAML 和非法字段定义会在校验时被
拒绝。

## 配置

DSH 根据活动 profile 和覆盖配置确定 `clutch-dsh-title` 条目的生效值。
在标准 Web profile 中，设置页将启用状态、当前模板、模板定义和重试次数写入
`$DSH_HOME/profiles/web/cordis.patch.yml`。如果 `$DSH_HOME/cordis.patch.yml`
已经覆盖了该条目的配置，DSH 会更新这份共享的 Home patch，保留 profile patch 不变。

DSH 的一次性导入器会迁移
`$DSH_HOME/settings.yaml` 中的旧设置，并将旧文件重命名为 `settings.yaml.imported`。
DSH 通常将 `~/.dsh` 用作 `$DSH_HOME`。插件不使用浏览器存储或 `clutch.yaml`。
从外部编辑 patch 文件后，DSH 会在重新加载时读取修改。无效模板会保留在设置页，便于修复。

profile 配置和设置 → 会话标题可以设置：

- repairAttempts：当模型返回不可用输出时，一次标题生成最多额外发起的模型调用次数。默认 1，
  可接受 0 到 3，更大的值会被拒绝。这些调用与 timeoutMs 共用同一个预算，并且绝不会用于
  传输错误、取消或超时。

## 行为与限制

- 自动标题只使用首条符合条件的用户 prompt，后续消息不会自动替换标题。
- 首条 prompt 过长时，会在配置的输入字节预算内裁剪，并尽量保留开头和结尾。原始
  Session 消息不会被修改。
- 修改模板只影响后续生成或显式刷新，不会批量重写已有标题。
- 当前激活模板缺失或非法时，设置管理器会使用内置 default 模板。
- 如果字段提取、渲染或自定义标题生成失败，DSH 会使用正常的首条 prompt 标题生成器。该
  fallback 是 DSH 自己对首条 prompt 的截断结果，因此不遵循模板。
- 模型会被要求只输出一个 JSON 对象：键集合必须精确等于模板引用的 LLM 字段，枚举字段必须使用声明的
  字面值之一，并给出字面形状示例。当响应仍不可用时，修复请求保留原始用户输入，在 system
  指令中加入有界的被拒绝响应和拒绝原因，最多 repairAttempts 次额外调用，确保经历修复的标题
  仍符合 DSH 原生 Session 格式并可重新读取。
- 不可用的输出（包括 max-tokens 截断和意外的 tool-calls）会在配置的预算内修复。
  传输错误、取消或超时耗尽会保留自身错误并立即 fallback；所有
  尝试共用同一个 timeoutMs 预算。
- 每个 incident 会记录一次日志（provider、model、消息 seq、拒绝原因，以及截断到 2000 字符的
  原始响应），并持久化到 clutch_title_diagnostics storage domain（每个 incident 最多 4 条
  被拒绝的响应，仅保留最近 10 条 incident；storage 不可用时，包括打开或写入挂起，内存最多缓存
  64 条 incident，缓存满后淘汰最旧的缓存记录）。持久化是 best effort，绝不会延迟或
  让标题生成失败。
- 标题长度限制、标题持久化、手动重命名后的 pin、刷新和取消 pin、fork 的标题事件继承、
  取消以及过期结果保护，仍由 DSH 负责。
- bundle patch 会先禁用 DSH 默认的 session-title-first-prompt-llm provider，再插入本
  provider。DSH 只允许一个 session-title provider：不要重新启用默认 provider，也不要在
  同一 profile 中安装另一个 title provider。第二次注册会被 DSH 的单 provider 约束拒绝。

## 要求

- DSH peer 包括 @deepseek-ai/dsh-settings、@deepseek-ai/dsh-storage-domain、
  @deepseek-ai/dsh-typert-protocol、@deepseek-ai/dsh-api-remotes、@deepseek-ai/dsh-client-connection、
  @deepseek-ai/dsh-client-locale、@deepseek-ai/dsh-client-ui-settings、
  @deepseek-ai/dsh-client-ui-slots、@deepseek-ai/dsh-client-ui-primitives、
  @deepseek-ai/dsh-llm、@deepseek-ai/dsh-session、@deepseek-ai/dsh-session-title、
  @deepseek-ai/dsh-session-title-llm、@deepseek-ai/dsh-timeout 和
  @deepseek-ai/dsh-util-values。DSH peer 范围以 `package.json` 中的 `>=0.3.0-rc.1` 为准。
- Cordis：@deepseek-ai/cordis `^4.2.0`。
- 使用所选 DSH 宿主支持的 Node.js 版本。DSH `dsh-v0.3.0-rc.1` 要求 `^24.22.3 || >=26.13.1`。
- Profile：提供 package 所声明的 session、session-title、LLM、settings、storage、remote
  和 browser settings service 的 DSH Web profile。

### 兼容性

最低支持 DSH `dsh-v0.3.0-rc.1`。更早的宿主需要使用旧版插件。
请使用包含 Session Store 和持久化 SessionData 服务的标准 Web profile。
DSH 将标题执行与 provider 各自的提示词和输出策略分开。模型路由无效、reasoning effort
不受支持或模型元数据解析失败时，会在记录或发起标题模型请求之前 fallback。自定义字段提取和
修复会记录实际发给模型的 reasoning effort。关闭模板后，使用首条 prompt 的纯文本策略，
输出上限为 64 token，并选择模型支持的最低 reasoning effort；请求仍归属于实际注册的
`clutch-dsh-title` provider。

通过 Cordis 配置提供的 template 和 fields 仍然兼容。当这些值来自 profile 配置时，设置页面
会将它们显示为可编辑的 legacy 行。当前设置模板管理器和 legacy 配置使用相同的校验规则。

本插件的字段提取包装消息使用 DSH 原生的 `dsh-session-title-llm` 消息来源类型，以便 DSH 在会话重新加载时
校验请求。记录的标题提供者为 `clutch-dsh-title`。

模型路由和可选的 reasoning 设置属于 profile 级配置，不属于模板字段设置。请保持 DSH 默认
title provider 关闭，也不要将第二个 title provider 与本 package 组合。

## 开发

使用 `package.json` 声明的 pnpm 版本，以及 DSH 宿主支持的 Node.js 版本。
客户端编译器保留 pnpm 依赖链接，确保包含多个宿主版本的 workspace 使用本包 DSH 基线对应的浏览器类型声明。

在 workspace 根目录构建、类型检查和测试：

```bash
pnpm --filter @cerbur/clutch-dsh-title typecheck
pnpm --filter @cerbur/clutch-dsh-title build
pnpm --filter @cerbur/clutch-dsh-title test
```

针对本地不低于最低支持版本的 `dsh-v*` RC 和 alpha 标签运行隔离的预发布回归矩阵：

```bash
pnpm --filter @cerbur/clutch-dsh-title test:compat --dsh-source /absolute/path/to/deepseek-harness
```

矩阵会在临时 workspace 中安装各版本已发布的 CLI 和 DSH 开发依赖。Cordis 及其 Loader/Include
使用所选 CLI 声明的框架依赖，其他非 DSH 直接依赖按仓库锁文件固定，并使用确定性模型 adapter
执行干净构建、完整 package 测试、typecheck 及真实 Web、Session
持久化和 RPC 检查。命令会输出保存各版本日志和 `results.json` 的目录。
也可以显式选择精确的 RC 和 alpha 版本：

```bash
pnpm --filter @cerbur/clutch-dsh-title test:compat --versions 0.3.0-rc.1
```

测试会挂载宿主的 `dsh-session-store`、`dsh-session-data-persisted`、会话投影和 agent 服务。
插件使用宿主已有的服务。矩阵保留现有 checkout、开发依赖固定版本和 DSH profile。
矩阵自动检查 bundle 交付和客户端注册，不执行交互式浏览器 UI 测试。

package 特有的发布参数和源码安装限制见
[docs/RELEASING.md](docs/RELEASING.md)。面向用户的发布历史见
[RELEASE-LOG.md](RELEASE-LOG.md)。

## 卸载

使用 DSH CLI：

```bash
dsh plugin --profile web remove @cerbur/clutch-dsh-title
```

如果使用 DeepSeek Harness 源码 checkout，可对同一个 package name 使用 pnpm dsh plugin
--profile web remove。

## 友情链接

- [LINUX DO](https://linux.do/) — 新的理想型社区。
