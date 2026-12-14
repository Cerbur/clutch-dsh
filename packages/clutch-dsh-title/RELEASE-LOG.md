# @cerbur/clutch-dsh-title Release Log

## 0.1.9 — 2026-12-14

### 中文

#### 修复

- 修复包含多个 DSH 版本的 pnpm workspace 中的客户端类型解析失败，恢复默认构建与发布前构建。

#### 优化

- 将最低支持宿主提高至 DSH `0.3.0-rc.1`，同步 DSH peer 依赖范围为 `>=0.3.0-rc.1`、Cordis 为 `^4.2.0`，更早的宿主需使用旧版插件。
- 完善 RC/alpha 版本选择与原生 Session Store、SessionData 持久化及设置覆盖回归验证，本轮实测 DSH `0.3.0-rc.1`。

### English

#### Fixed

- Fix client type resolution in pnpm workspaces containing multiple DSH versions, restoring package builds and the prepublish build hook.

#### Improved

- Raise the minimum supported host to DSH `0.3.0-rc.1`, align DSH peer dependencies to `>=0.3.0-rc.1` and Cordis to `^4.2.0`, and require an older plugin release for earlier hosts.
- Improve RC/alpha version selection and regression coverage for native Session Store, SessionData persistence, and settings overrides, with DSH `0.3.0-rc.1` tested in this release cycle.

## 0.1.8 — 2026-11-18

### 中文

#### 修复

- 升级 Zod 至 4.6.6，继续兼容受支持 DSH 宿主中的既有 Token 统计和诊断记录。

### English

#### Fixed

- Upgrade Zod to 4.6.6 and preserve compatibility with existing token usage statistics and diagnostics on supported DSH hosts.

## 0.1.7 — 2026-10-18

### 中文

#### 修复

- 适配 DSH 0.2.1 架构与生命周期变更，完善 Provider 独立策略与 Remote 挂载，并修复官方 RC 下会话持久化与结构化提取修复问题。

#### 优化

- 将支持的最低 DSH 版本基线提高至 `dsh-v0.2.1-rc.1`，更新 peerDependencies 至 `>=0.2.1-rc.1` 并对齐 Cordis 依赖至 `^4.0.5`。

### English

#### Fixed

- Align provider, Remote mounting, and lifecycle integration with DSH 0.2.1, resolving session persistence and structured extraction repair issues across official RCs.

#### Improved

- Raise the minimum DSH compatibility floor to `dsh-v0.2.1-rc.1`, update peerDependencies to `>=0.2.1-rc.1`, and align Cordis peer dependency to `^4.0.5`.

## 0.1.6 — 2026-10-02

### 中文

#### 新增

- 新增模型输出不可用时的自动修复机制与重试次数配置（0–3 次），并在 Token 统计中包含实际消耗的重试调用。
- 新增设置中心异常诊断与错误日志面板，支持查看累计异常、重试与修复成功次数、最近 10 条异常详情及独立重置。
- 新增插件客户端已加载但 host 服务不可用时的原生重启提示 Toast，提醒及时重启 DSH 服务。

#### 优化

- 将支持的最低 DSH 版本基线提高至 `dsh-v0.2.0-rc.1`，并将 peerDependencies 更新为 `>=0.2.0-rc.1`。

### English

#### Added

- Add automatic output repair with configurable retry attempts (0–3) for unusable model responses, including consumed retry calls in token statistics.
- Add diagnostics and error log panel in Settings, supporting cumulative counts, recent 10 incident details, and independent error log reset.
- Add native restart reminder toast when plugin client is loaded but host service is unavailable.

#### Improved

- Raise the minimum DSH compatibility floor to `dsh-v0.2.0-rc.1` and update peerDependencies to `>=0.2.0-rc.1`.

## 0.1.5 — 2026-09-27

### 中文

#### 修复

- 优化标题提取包装消息来源为 DSH 原生 `dsh-session-title-llm` 类型，解决 DSH 0.1.7 会话重新加载时的 format v4 关系校验失败问题，并保留 `clutch-dsh-title` 标题提供者标识。

### English

#### Fixed

- Set the title extraction wrapper message source to DSH native `dsh-session-title-llm` to resolve format v4 validation errors during session reload, while retaining `clutch-dsh-title` as the title provider identity.

## 0.1.4 — 2026-09-26

### 中文

#### 优化

- 适配 DSH 0.1.7 架构与 API 变更，支持可合并扩展的消息来源类型与 profile 驱动的 volatile 设置表单。
- 将 DSH 依赖基线更新为 `>=0.1.7-rc.1`，并将 Cordis 依赖范围调整为 `^4.0.1`。
- 将预设 emoji 模板描述长度上限规范为 64 字符，并使用插件内置 SVG 图标替换已废弃的 UI Primitives 图标。

### English

#### Improved

- Support DSH 0.1.7 architecture and API updates, including merge-extensible LLM message sources and profile-backed volatile settings forms.
- Update DSH peer dependency baseline to `>=0.1.7-rc.1` and broaden Cordis peer range to `^4.0.1`.
- Standardize description length limit for the preset emoji template to 64 characters and replace retired UI Primitives icon with a title-owned SVG.

## 0.1.3 — 2026-09-12

### 中文

#### 新增

- 新增设置中心 Token 消耗统计看板与重置能力，支持展示累计用量与最近一次生成明细。
- 优化标题生成思考强度（reasoningEffort），自适应所选模型支持的最低思考档位并支持自定义配置，以降低生成延迟与 Token 消耗。

#### 说明

- 后续将进一步优化生成提示词与首条消息（first-prompt）截断逻辑，以更加节约生成标题时的 Token 消耗。

### English

#### Added

- Add token consumption statistics display and reset capability in Settings, showing cumulative metrics and recent generation breakdown.
- Optimize title generation reasoning effort by dynamically selecting the lowest supported tier and supporting custom configuration to reduce latency and token usage.

#### Note

- Upcoming updates will further optimize generation prompts and first-prompt truncation logic to reduce token consumption when generating titles.

## 0.1.2 — 2026-09-08

### 中文

#### 新增

- 新增设置中心模板实时样例展示与预设模板复制能力。

#### 优化

- 优化长首条消息输入截断与边界保护，同时保留消息头部与尾部上下文。
- 优化字段提取逻辑，仅向 LLM 提取当前激活模板实际引用的字段。

### English

#### Added

- Add live template title examples and template duplication in Settings.

#### Improved

- Bound long first prompt inputs with head-and-tail preservation within byte limits.
- Extract only fields referenced by the active template during LLM structured extraction.

## 0.1.1 — 2026-09-06

### 中文

#### 新增

- 新增设置中心会话标题模板管理器与实时配置存储。
- 新增插件市场展示截图元数据。

#### 优化

- 优化模板管理器交互与枚举字段默认配置。

### English

#### Added

- Add Settings session title template manager and live settings storage.
- Add storefront screenshot metadata for plugin marketplace.

#### Improved

- Refine template manager interactions and enum field defaults.

## 0.1.0 — 2026-09-04

### 中文

#### 新增

- 新增基于 DSH 原生 `ctx.sessionTitle` seam 的可配置 session title provider。
- 新增 `default` preset、`${identifier}` template DSL，以及 datetime、literal、llm-enum 和 llm-text 字段。
- 新增单次 structured JSON extraction，并保留 native fallback、persistence、rename、refresh、fork 和 concurrency 语义。

### English

#### Added

- Add a configurable session-title provider on DSH's native `ctx.sessionTitle` seam.
- Add the `default` preset, the `${identifier}` template DSL, and datetime, literal, llm-enum, and llm-text fields.
- Add one structured JSON extraction request while preserving native fallback, persistence, rename, refresh, fork, and concurrency semantics.
