# 详细行为参考

从 package README 迁出的维护者行为参考。产品介绍与快速上手见 [README](../README.zh.md)。架构以 [ARCHITECTURE.md](ARCHITECTURE.md) 为准；工具契约和开发检查见 [WORKTREE-TOOLS.md](WORKTREE-TOOLS.md)、[TOOL-SCHEMA-STANDARD.md](TOOL-SCHEMA-STANDARD.md) 和 [DEVELOPMENT.md](DEVELOPMENT.md)。本次仅调整文档分工，不改变运行行为或历史实现计划。

## 使用

Worktree 视图逐个加载 Workspace，优先读取当前 Session 所属及已展开的 Workspace，
并限制后台读取并发。较慢或失败的 Workspace 不会隐藏其他已就绪内容。再次进入 Worktree
模式时立即保留上次内容。完整投影可在 30 秒内复用，超过该时限则在后台检查外部 Git
变化；仅更新 Session 不会延长此时限。尚未加载的绑定不会被当作本地
Session 显示；失败的 Workspace 可在**报错与修复**中重试。
缓存读取后才出现的 Session 会等待绑定确认，不会先归入本地分组。
原生列表尚未完整重放时刷新，已验证的本地 Session 仍保持可见。
各 Workspace 分别保留错误详情。缺少导航端点的旧 Host 沿用原读取路径；
重载更新后的 Host 才能获得减少 Git 探测的优化。

打开新建或复用的 Worktree Session 前，会先等待对应 Worktree 分组就绪，使其直接出现在
目标 Worktree 下，不再短暂出现在 Local。若分组刷新失败，当前视图保持可见，并提示错误以便重试。
创建完成与通知刷新重叠时，会复用最新读取结果，不会仅因旧读取被替换就误报绑定需要修复。
目标分组就绪后，打开会话不再等待上一会话的上下文刷新；该刷新在后台继续完成。
Worktree 状态采用有限并行读取，减少包含多个 Worktree 的工作区中的等待时间。
分组已就绪时，新建和复用只读取目标 Worktree，并在打开前合并已确认的绑定。
遇到其他变更、重连或过期结果时，回退到所属 Workspace 的权威刷新，期间保留当前视图。
Local 的 **+** 在选择可复用会话时会排除已有 Worktree 绑定的空白会话（包括 detached 绑定）。
即使没有发送消息，也能从 Worktree 空白会话切换到独立的 Local 空白会话。
Local 在复用前和打开前还会检查原生执行目录，排除绑定失败后仍留在 Worktree 目录的未绑定
Session。目录读取失败时保留当前视图。

Worktree Session 重试兼容已有历史绑定，包括子目录 Workspace 中的 Git-root Session，
但仍拒绝归属冲突或无关执行目录。创建 Session 前的临时失败可以重试。恢复并打开空白
Session 后，待该 Session 不再为空白，再次新建会创建新的 Session。
手动绑定恢复同样遵循此规则。历史子目录 Worktree 中的新 Session 也能获取共享指令；
离开绑定目录后仍会停止注入这些指令。

新 Worktree 位于 `<repository-root>/.agents/worktrees/clutch/wt_<id>/`，属于 DSH 默认 Worktree 池。如果初始化在进入 checkout 前中断，空会话留在原 Workspace。解决提示中的问题后可再次点击 **+**。如果原生 Session Store 缺少所需记录函数，初始化会在进入 checkout、写入记录或绑定前明确报告能力缺失；包加载失败保留原始原因。新 Session 仍归属原始 Workspace；接收任务输入前，由 DSH 记录执行目录和官方 Forge Worktree 事实。它们保留正常原生权限及用户的显式限制；在 Workspace Write 模式下，DSH 会让沙箱根目录随工作目录切换，Session 头部仍保留原目录。专属子池有自己的忽略文件。如果共享父池由 Clutch 首次创建，Clutch 同时写入 Forge 默认的忽略规则，使同级 checkout 不会出现在源仓库的 Git 状态中。已有父池保留原有规则。

每个 DSH profile 首次加载 Worktree 时，会将已安装的官方 Forge bundle 作为独立插件自动启用。卸载 Worktree 后，Forge 保持启用。新建的 Worktree Session 在**移出管理**或卸载本插件后仍保留原生 Worktree 记录；当前目录仍位于该 checkout 内时显示标签。官方 Forge 提供配置池内缺失 checkout 的恢复以及 **Continue in Project（回到项目继续）**。回到项目指向源 Git 根目录，并移除当前 Worktree 标签。官方 Forge 必须保持启用；它独立解释这些记录，不依赖本插件或其索引。

**已知上游限制：**在本次验证的 DSH 构建中，打开已加载的 Session 时，技能列表读取可能在 Forge 提示恢复前，将缺失 checkout 的执行目录自动回退到项目目录，标签随之消失。官方创建的 Worktree 也会出现此问题，因此不能保证卸载后的自动恢复。本插件不覆盖该原生行为。DSH 已返回项目后，不可用的旧绑定不会再阻止对话，也不会提供过期 Worktree 指令。已有 Session 不会被改写。

每个 profile 的首次加载只尝试启用一次。之后手动关闭组合包，普通重启、读取列表和使用已有 Session 都会保持关闭。从侧栏、Dashboard 或 Agent 工具显式新建 Worktree Session 时，会直接为当前 profile 启用已安装且兼容的官方组合包，无需弹窗确认。打开 **Diff** 时仍单独确认。

Worktree 不会下载 Forge，也不会覆盖单独关闭的组件。创建 Session 会等到官方 Forge 面板和 Worktree 服务都已运行。如果单独关闭了组件，请在插件页重新启用。启用失败或需要重启时不会创建 Session，请解决问题或重启 DSH 后重试。

不迁移已有 Session，旧 checkout 路径保持原位。在导入或旧 checkout 中新建的 Session 可以获得标签，但官方磁盘恢复要求路径位于 DSH 配置池内；否则请回到项目继续。恢复不能找回未提交文件。多个 Session 等待同一缺失 checkout 时，需要分别恢复每个 Session。

在 Worktree 模式下，列于**本地**的会话如果仍被 DSH 识别为 Worktree Session，会在右侧显示分支图标，包括移出管理后的会话。当前空会话在发送第一条消息前也会显示图标。悬停图标可查看分支名。图标跟随原生记录，会话离开该 checkout 后消失；没有官方记录的历史会话不会补标。

移出管理后，空白会话页和对话标题栏都会显示会话工作目录中实际检出的分支。在 Forge 中选择**回到项目继续**后，标签会切换为项目目录的分支。

历史与导入的外置 Worktree 保持原位，历史 Session 和已保存权限不会迁移。若外置 checkout 不在原 Workspace 的沙箱范围内，仍可能需要 DSH 普通审批。创建新 Worktree Session 要求原生 `workingDirectory` 服务；旧 Host 会在创建 Session 前显式失败。

### 打开 Worktree 模式

宿主提供原生 section-scroller 契约时，Worktree 使用与 Workspace 列表相同的原生滚动布局、
滚动条皮肤和稳定滚动条占位。行内容保持相同的水平边距，滚动条位于 Sidebar 右缘内 2px。
缺少该能力的宿主保留原来的悬浮滚动条。
使用滚轮或触控板时，向下滚动先移走导航再滚动 Worktree 列表；向上滚动先让列表回到顶部。Workspace 文件夹图标和展开时旋转的
三角标与 DSH 原生一致，并与原生 Workspace 列表对齐。Worktree 标题采用原生 Workspace 标题的
字体。工具栏和活跃会话筛选器与列表行采用一致的水平内边距，筛选器分隔线下方保留少量间隔。Workspace 和 Worktree 行采用紧凑的图标与名称间距及层级缩进。
默认情况下，同一时间只展开一个 Workspace，并由它承载 Local/Main、Worktree 与 Session 树，让侧栏保持聚焦。
选择其他 Workspace 会收起前一个；再次选择当前 Workspace 会收起它的树。如需同时保持多个 Workspace
展开，可在**设置 → Worktree → 通用 → 允许同时展开多个 Workspace**开启该选项（默认关闭，
随展开状态保存在当前浏览器的 `clutch-dsh-worktree.expand-state` 中，不写入 DSH 或插件 Sidecar）。

- **开启后**：手动展开某个已收起的 Workspace 会保留其他已展开的 Workspace，每个 Workspace 仍可
  独立收起（收起时仅清除该 Workspace 的临时五行溢出展开状态）。选择 Session 或跨 Workspace
  切换会话会保留已手动展开的 Workspace；导航到已收起 Workspace 中的 Session 时，会临时展开该
  Workspace 及其会话路径，不会收起其他已展开的 Workspace，也不会改写持久化的折叠记录，且手动
  收起可抑制本次会话的临时展开。若切换会话使临时展开的 Workspace 自动收起，下次打开时其中的
  分组恢复为五行。在同一 Workspace 内切换会话会保留**展开更多**状态。
  刷新页面和定向列表刷新会恢复并保留多展开偏好与已展开的 Workspace。
  **全部折叠**仍折叠无关 Workspace 与 Worktree、保留当前 Session 所在分组展开，且不会关闭该开关。
- **切回关闭（恢复单 Workspace 展开）**：侧栏立即恢复为最多展开一个 Workspace，并在 Workspace
  列表就绪后持久化单一展开选择：若当前 Session 所属 Workspace 的自动展开仍处于激活状态（未被手动
  收起），保留当前 Session 所属 Workspace；否则保留当前按列表顺序排在最前的已展开 Workspace；
  若所有 Workspace 均已收起，则保持全部收起。被本次切回收起的 Workspace 会清除其临时五行溢出
  状态。若浏览器存储不可用，该偏好回退为当前页面内存态，不报错也不改动 DSH 或 Sidecar 数据。

收起的 Workspace 行在
操作区显示一个聚合状态指示：Session 运行中时使用原生转圈，等待审批（或其他交互）时为黄色
圆点，未读完成时为绿色圆点，便于在不打开该 Workspace 的情况下提示切换。
Workspace 与 Session 标题保持常规字重，展开的 Workspace 和当前 Session 也不加粗；
背景高亮继续表示选中状态。
包含当前 Session 且已打开的 Workspace 使用原生蓝色文件夹，其他 Workspace 文件夹使用原生灰色。
悬浮在过长的 Session 标题或 Worktree 名称上时，文字以原生速度滚动到末尾；移出后恢复起点。
启用减少动态效果时会直接显示末尾。

1. 启动 DSH Web，点击原生 Workspace 标题栏中的分支按钮；如果折叠后仍有窄栏，也可使用窄栏中的按钮。
2. 在 Worktree 树中搜索或选择 Workspace。
3. 选择 Local/Main 或某个 Worktree 浏览其 Session。这个视角是附加的，DSH 原生的 Workspace
   和 Session 导航仍然可用。每组初始显示五行，可使用**展开更多**和**收起**查看其余内容。
4. 使用 header 中的 **Collapse All** 折叠其他无关的 Workspace 和 Worktree，当前 Session 所在的
   Workspace 与 Worktree 保持展开。

收起原生 Sidebar 时，Worktree 面板会同步隐藏。如果仍有窄栏，可用窄栏中的分支按钮进入或退出
Worktree。在窄屏 Web、macOS 桌面端和使用原生标题栏的 Windows 桌面端，先用 DSH 的侧栏开关
重新展开，再使用标题栏中的按钮。行动画遵循减少动态效果偏好，并在搜索、拖拽和首次加载时直接完成布局。
Worktree 通过 DSH 的 `sidebar.workspaces` 插槽，仅替换 Workspace 浏览区域。
品牌、新会话按钮、插件菜单、底栏和当前对话保持原位。
使用面板标题栏的退出按钮或可见窄栏中的退出按钮，即可恢复原生 Workspace 浏览器。
模式入口只挂载在 DSH 公开的 `data-sidebar-workspace-header` 与 `data-sidebar-list-area`
标记内，不插入原生行，也不占用底栏。侧栏挂载和折叠遵循 DSH 插槽契约，不通过文字、
DOM 顺序或坐标定位原生行。工具栏加载中或侧栏隐藏时，引导会等待，点击页面或按 Esc 都会保留首次提示。
入口进入侧栏可视范围且可操作后显示引导。设置关闭后会再次检查入口；如果还有其他面板挡住按钮，引导会继续等待。
在打开的抽屉中，Tab 可访问引导操作。Esc 会先关闭已打开的 Workspace 菜单或署名卡片，
再按 Esc 依次关闭引导和抽屉。
引导显示期间会随侧栏行的移动调整位置；右栏全屏遮住入口后，引导会收起。
当前页面会记住首次实际展示；浏览器存储可写时，刷新后也会记住。
悬停、聚焦或点击「知道了」右侧的 `from @cerbur/clutch-dsh-worktree`，可打开与会话面板 Worktree 标题行、Dashboard 底部及设置相同的插件说明卡片。
导航继承原生 Sidebar 材质和透明度偏好。Dashboard 继续作为独立浮层，由已有操作显式打开。

标题栏的**添加 Workspace** 使用 DSH 配置的目录选择器，包括 Web 的应用内目录浏览器及
已组合的原生选择器。只有选定目录后才创建 Workspace；取消时列表保持不变。没有可用目录
选择器时隐藏此操作，选择或创建失败后可重试。

### 按活跃时间筛选会话

Worktree 标题栏下方的范围选择器把树收窄到**今日**、**最近 24 小时**、**最近 7 天**或**全部**。
筛选使用现有的会话、Workspace 创建时间和 Worktree 创建或导入时间，不追加 Git 读取，也不发起新的 DSH 请求。

- Session 处于**运行中**、**等待交互**，或**最近更新时间落在范围内**时视为活跃。运行中与等待
  交互的 Session 即使更新时间较早也会保留。
- **今日**从本地时间零点开始；**24 小时**与**7 天**是从当前时间向前滚动的窗口。
- 当前正在查看的 Session 在所有范围内都保持可见，导航不会把它藏起来。
- 默认情况下，有界范围只过滤 Session 行，保留 Workspace 与 Worktree 结构。
  **全部**恢复所有 Session 行，搜索行为不变。记录、目录与绑定不受影响。
- 范围菜单中的**显示无活跃 Workspace** 选项默认勾选，保留 Workspace、Worktree 与已归档 Worktree
  结构（包括空分组和管理操作），即使范围内没有它们的 Session。该选项是浏览器本地偏好，
  取消勾选后也会筛选不活跃结构；已保存的选择会保留。
- 在所选范围内创建的 Workspace 即使还没有第一个 Session 也会保持可见，因此在有界范围下新建
  Workspace 不会把刚创建的行藏起来。
- 在所选范围内创建或导入的 Worktree 即使还没有会话，也会连同所属 Workspace 一起显示。已归档 Worktree 遵循相同规则。
- 范围菜单中的**默认工作区一直可见**选项默认勾选，让 DSH 自动创建的 `default-workspace` 在
  所有范围内都显示，即使它的 Session 都不在范围内。取消勾选后它与其他 Workspace 一样按范围
  筛选；重命名后也会失效，与 DSH 识别自动工作区的规则一致。
- 每个范围统计非空白、未归档的 Session；当前可见的空白 Session 不计入数量。
  所选范围是浏览器本地偏好：重新打开面板或刷新页面后保留，
  绝不写入插件索引或 DSH。
- 范围栏右侧的按钮会打开四个范围的勾选菜单。只有勾选的范围会显示为上方标签，且至少保留一个；
  取消勾选当前范围时，选择会移到下一个可见标签。可见范围与所选范围一样是浏览器本地偏好。
- 范围内没有 Session 且隐藏不活跃结构时，树会说明该范围为空，并提示切回**全部**；若**全部**
  已被隐藏，则提示从范围菜单重新显示它。

### 活跃会话

搜索与全部折叠之间的铃铛可展开跨 Workspace 的活跃列表，包含运行中、等待交互以及完成未读的
Session。列表非空时显示蓝色提醒圆点；空列表显示**无活跃会话**。搜索、分组折叠和树中五行
展示限制不会过滤此列表。空白和已归档 Session 不列入。

每项依次展示 Session 名称、Workspace、Worktree（或本地），右侧显示原生 Session 状态指示器
和时间。点击条目打开会话，由 DSH 的正常导航清除完成未读；仅打开铃铛不会标记已读。
浮窗通过 CSS anchor 定位跟随触发按钮，Sidebar 滚动或浏览器缩放后仍保持定位；
与 DSH 原生菜单一样，需要使用支持 CSS Anchor Positioning 的浏览器。
点击外部或按 Escape 关闭。Sidebar 收起或布局不可用时也会关闭浮窗；Sidebar 恢复后需再次点击铃铛打开。
浮窗打开时更新运行时长；观察到停止后显示完成于多久前。
当前 Client 尚未观察到状态切换时，沿用 Session 行使用的原生活动时间作为基线，因为 DSH
没有暴露开始/停止时间戳。显示计时仅临时保留，重新加载 Client 后重置。

### 创建 Worktree

也可以通过 `/cluworktree` 启用 Agent 工具，见下一节。

新建 Worktree 操作使用与 Worktree 行相同的分支图标。Workspace 行按钮在 hover、键盘聚焦
或选项菜单打开时显示，与菜单按钮保持一致。

1. 打开 Local/Main 或 active Worktree 的选项菜单，选择 **Create Worktree**。
2. 选择本地或已获取的远端 base branch，并填写新的本地 branch 名称。弹窗会推荐一个可用名称。
3. 确认弹窗。插件会创建 Git Worktree，记录获取事实；从该 Worktree 打开 Session 时继续执行
   正常的 Session 和 binding 流程。

创建和导入页签使用左右对齐、占满内容宽度的控件，并保持一致的字段间距。

创建、保存基线和 Git 对比共用同一个可搜索选择器，按**本地分支**和**远端分支**分组，
并标注当前与已检出状态，支持全部、本地、远端分支过滤。
下拉框在亮色与暗色主题下均使用 DSH 原生菜单材质。搜索不区分大小写；方向键移动、Enter 选择、Escape 关闭。
点击浮窗内的标题、空白、搜索、筛选或获取区域会保持打开；选中选项或点击外部区域才收起浮窗。
分支与导入选择器在候选数据加载期间也能立即打开，浮窗内显示加载状态，数据返回后原位更新。
搜索和筛选条件保持不变，刷新时保留已有候选列表。
关闭并重新打开基线编辑器后，旧弹窗的待完成结果会被忽略。
只有最新的分支读取或 Fetch 可以更新候选与加载状态。
下拉列表采用紧凑高度，优先在字段下方展开，空间不足时缩短列表并在内部滚动；仅下方可用空间过小时向上展开。
即使候选数据已经缓存，也先绘制紧凑的加载浮窗，再准备列表。
首次浮窗与加载阶段保持同一高度，数据就绪后按内容调整高度，并受滚动上限约束。大量候选只渲染可视区域附近的选项；
搜索、筛选和键盘选择仍覆盖全部候选。
切换**创建**和**导入**时，在同一弹窗内替换表单内容，不重新播放弹窗的打开动画。
每次打开分支选择器都会重新读取本地 Git 引用，包含 terminal 中的变更；切回浏览器不重新加载候选。
Fetch 完成后读取一次更新后的分支列表，并直接提供给选择器。
打开新建 Worktree 弹窗不预加载分支，默认基线来自当前分支或 HEAD。
完整分支列表仅在打开选择器或 Fetch 完成后读取。工作区导航单独读取 Git 就绪状态和根 checkout 当前分支；
进入 Git 与变更只加载历史，不预加载分支列表。
默认优先选择当前本地分支。远端列表来自本地仓库已有的引用；点击**远端分支**标题旁的
下载箭头可获取全部已配置远端的分支，即使远端列表为空也能使用。Fetch 更新远端分支引用并刷新
当前 Workspace，保留已选值、本地分支、tag 和工作区文件，不清理已删除的引用。
获取期间按钮显示加载图标并禁止重复点击；成功后原位显示**远端分支已更新**，2 秒后恢复下载图标。
失败保留列表，在同一按钮上显示重试入口；按钮详情保留错误码、message 与诊断信息，
并可在**报错与修复**中查看，列表底部不额外添加提示行。
分支列表读取不会自动连接远端。基于远端创建 Worktree 必须使用新的本地分支；
若该本地分支不存在，其短名可以与远端基线同名。远端 HEAD 条目不会列出。

Git repository 和 initial commit 必须可用。可选择本地 branch，或选择 **HEAD**，从 Main 当前
checkout（包括精确 Tag 或游离 Commit）创建新分支。Main 会显示当前 branch、精确 Tag 或短 Commit，
游离时仍保留创建入口。
本地化的 HEAD 选项会包含当前引用名称，例如**当前 HEAD (v1.0.0)**。
创建使用选择时显示的 commit；提交前 HEAD 已变化时，以 `WORKTREE_STATE_CONFLICT` 拒绝创建，
请刷新弹窗并重新选择来源。
每次打开**新建 Worktree**，弹窗都会先检查所选 Workspace，再启用创建。目录已移走时显示目录缺失提示，恢复目录并重新打开即可继续。
Git 配置无效等读取故障会显示错误并提供重试入口，原始 Git 诊断可在**报错与修复**中查看。只有 Git 确认仓库尚未完成初始化时，弹窗才提供相应的初始化命令。

如果 Workspace 位于仓库子目录，其 Worktree 会保留相同的相对目录。例如，位于
`/repo/packages/app` 的 Workspace 使用 `<worktree-root>/packages/app` 作为新 Session 的
运行目录、Dashboard 路径、复制地址和打开应用的目标；Git 操作仍针对整个 checkout。
如果该目录缺失或解析到了 checkout 外部，Worktree 会显示需要修复，不会回退到 Git 根目录，
也不会自动创建缺失目录。

子目录机制升级后，已绑定且仍使用旧 Git 根目录 cwd 的 Session 可以继续使用，包括自动工具注入、
会话发现、继续投递、结果回报，以及默认从自身 checkout 的 HEAD 创建 Worktree。原始 cwd 和历史保持不变；
新的 Session 绑定仍必须匹配 checkout 内的 Workspace 工作目录。Git 文件预览会固定到目标 Session 工作目录内选中的文件，切换工作目录后仍指向同一文件。cwd 外的文件会提示使用 IDE 或仓库根目录的 Session；已绑定的旧
Git-root Session 保留原有预览范围。

### 启用 Agent Worktree 工具

如果 Agent 模块导入失败、命令注册失败，或在新建及恢复 Agent 时注册工具失败，工具设置会在已保存的开关旁显示失败阶段和原因。原生 Session 可以继续创建和打开。排除故障后重新加载 Worktree 插件，即可按保存的偏好恢复工具。

打开设置期间，运行状态检查仅读取 Host 内存。保存选择后，较早发出的检查无法覆盖新值。后台读取失败时开关仍可编辑，即使已经离开页面，也能在「报错与修复」查看原始作用域和失败原因。
重试运行状态检查只会重新读取运行状态。在同一设置视图中，后续状态查询成功后，对应的查询错误会标记为已解决。保存失败的记录则需要在该视图中成功保存相同选择后才会标记为已解决。

使用 Node 默认的同步 ESM 支持时，已有 Agent 在插件启用后的首轮对话即可使用已选工具。采用异步模块加载时，工具在注册完成后可用。重载期间关闭 Session 会释放该 Agent 的工具，其他活跃 Agent 的工具仍可用。

打开 **设置 → Worktree → 通用**可调整 **Worktree 工具**（控制 `/cluworktree`），或打开 Local/Main
及受管 Worktree 的 **Dashboard → 设置**调整**自动注入 Worktree 工具**。未保存过配置文件时，两处
开关现在均**默认开启**并选中全部六项新版能力；手动关闭开关或取消全部能力会关闭对应作用域后续
会话的自动注入（关闭通用开关同时移除 `/cluworktree`）。既有保存过旧工具 ID 的配置文件保持兼容，
并保留显式的关闭状态。

新建会话默认使用六项新版自主协作工具：

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `clutch_worktree_create` | `name`、可选 `baseBranch`、`instructions` | 从调用 Session 的已提交 Worktree HEAD（或 Workspace 根 HEAD，含 detached HEAD）或显式本地/已获取远端基线创建受管 Worktree 与分支。 |
| `clutch_worktree_list` | 可选 `includeBranches`、`includeArchived`、`query`、`limit` | 列出当前 Workspace 的活跃受管 Worktree（默认跳过分支枚举，避免大仓库耗时与上下文爆炸；按需开启 `includeBranches: true` 时优先返回本地分支并受 `query` / `limit` 截断，默认 `limit` 50、上限 200，不自动 fetch）。 |
| `clutch_worktree_spawn` | `worktreeId`、`prompt`、可选 `model`、`title` | 在健康 active Worktree 中创建并绑定原生 Session、校验并配置模型、按该 Worktree 配置准备新版工具，并以 Agent relay 投递初始任务，同时返回 `branch`、`absolutePath` 与 `sessionId`。 |
| `clutch_worktree_models` | 可选 `provider` | 列出原生 provider/model、推理强度与 provider 故障，同时返回当前与部署默认模型。 |
| `clutch_worktree_sessions` | 可选 `worktreeId`、`query`、`limit` | 单次读取绑定与 Worktree 数据（避免 N+1 Git 重跑）并以有限并发批次查询快照，返回有界 Session 列表（默认 `limit` 30、上限 100）、`callerSessionId`、对应 `branch`、`total` 与 `truncated`。 |
| `clutch_worktree_send` | `sessionId`、`prompt`、可选 `mode` | 向同 Workspace 内任意其他已授权 Session 发送 Agent relay（默认 `queue`，可选 `steer`）；无一次性次数限制、无回调封禁、允许父子双向多轮协作，仅拒绝发给自己（`SELF_MESSAGE_FORBIDDEN`）。 |

新派发的 Worktree 会话始终会显式获得 `clutch_worktree_send`（即使该 Worktree 裁剪或关闭了自动注入，也不会丢失回信能力），同时按该 Worktree 配置获得其余新版工具（默认全选），可跨多轮回复、
人类插话与进程重启自由双向沟通。Worktree 会话属于普通 DSH Session 而非原生 subagent：系统指导与
`clutch_worktree_spawn` / `clutch_worktree_send` / `clutch_worktree_sessions` 的工具描述（兼容 `minimal`
等完整 persona）均明确禁止调用 `wait_agent` / `list_agents` 或轮询等待，要求派发或追发后若无独立工作即立即结束当前轮次，让进入 `next-turn` 队列的回复自动唤醒下一轮继续自主迭代。若历史会话的原生工具历史、assistant tool-call 或系统 SDK
中已使用七个已遗弃的旧工具（`clutch_new_worktree`、`clutch_list_worktrees`、`clutch_span_worktree`、
`clutch_list_models`、`clutch_list_sessions`、`clutch_send_message`、`clutch_report_result`），
插件会自动继续为该历史会话保留旧工具及原有行为，避免中断旧会话。

以下为旧版工具在历史会话中保留的原有说明：

早期版本中两处工具开关曾默认关闭，现已在上述共享配置中改为默认开启。打开 **设置 → Worktree → 通用**
可调整 **Worktree 工具**，并在属于 Workspace 或已绑定受管 Worktree 的 Session 中执行 `/cluworktree`
启用所选能力。关闭通用开关后不再提供该指令；取消全部能力时会自动关闭总开关。

若需自动注入，打开 Local/Main 或受管 Worktree 的 **Dashboard → 设置**，
开启 **自动注入 Worktree 工具**并选择能力。Local/Main 配置仅适用于此 Workspace 根目录中
未绑定 Worktree 的会话；Worktree 配置仅适用于绑定到该 Worktree 的会话，各自独立保存。
所选工具在首个模型请求组装前启用，Agent 重启后也按对应配置恢复；普通提示词 preset 同时包含委派指导，PTC 模式下也包含 SDK。
Agent 启动或插件加载时会读取自动选择。若 Workspace 归属稍后才确定，首个排队的对话轮次会等待归属校验。
通知和插入当前步骤的消息不会跳过下一轮的创建或恢复检查。
若 Forge 需要创建或恢复 checkout，消息会留在队列中等待 Forge 放行，即使已关闭自动工具或已将 Worktree 移出管理。
Worktree 会等待补绑完成再打开 fork 会话或投递 Agent 消息。若其他客户端在补绑完成前独立发送输入，
且 Forge 先结束检查，当前步骤只能使用已获授权的工具。补绑完成后新增的工具从下一步生效。
新建或 fork 的会话绑定后，Worktree 选择会替换临时 Local 自动工具，保留指令启用的工具和结果回报能力。
重试同一绑定会保留已启用的工具。保存新增工具时会更新对应范围内的 Agent。
关闭自动选择时，不触发 Git 可用性探测。
此选择与通用设置独立：通用选择 1、2、3，自动注入选择 2、3、4 时，输入 `/cluworktree`
只补齐能力 1。已经启用的工具保留到当前 Agent 结束；配置修改影响后续注入。

自动探测若无法读取插件数据或检查可用性，不增加工具，普通 native/PTC 请求仍可继续。
已有工具（含结果回报）保留到 Agent 结束；实际调用仍执行全部数据、身份、目录和回报授权校验。
自动启用时若确认身份或目录不匹配，仅拒绝为该会话新增工具，其他会话的工具和指令仍可用。
显式操作遇到身份或目录不匹配、取消时仍会报错。

设置中的 Worktree 入口与侧边栏使用相同的分支图标。
两处设置均使用分组卡片，总开关位于顶部。开启后在分割线下展开工具选择与说明；
关闭后收起工具选项并保留选择。设置用功能名称与说明介绍每一项能力；
注入与协作提示集中在工具选择说明下方。
指令沿用 DSH 原生展示，简短提示新增与当前可用数量。
新建会话中执行 `/cluworktree` 后立即进入对话页面并显示指令结果，无需先向模型发送消息。

开启委派能力后，“新建 feature Worktree 并实现或修复问题”默认先创建 Worktree，
再将任务交给其中的独立 Session，由它修改代码、安装依赖和完成验证；仅创建目录不代表任务已开始。
指导优先使用本插件已启用的工具，并尊重用户“仅创建”、在当前会话执行或使用其他工具的明确要求。

六项可选能力对应以下工具：

| 工具                    | 参数                                                          | 行为                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clutch_new_worktree`   | `name`、可选 `baseBranch`、`instructions`                     | 默认从调用 Session 的 Worktree 已提交 HEAD 创建新分支；Local/Main 捕获根 HEAD，包括 detached HEAD。显式本地或已获取的远端 `baseBranch` 覆盖默认值。返回获取事实 `baseBranch` 与 `baseCommit`。 |
| `clutch_list_worktrees` | 可选 `workspaceId`                                            | 列出受管 Worktree 的 id、分支、路径、生命周期和健康状态，以及可用的本地和已获取的远端基线分支。默认查询调用方 Workspace。                                                               |
| `clutch_span_worktree`  | `worktreeId` 或旧参数 `name`、`prompt`、可选 `model`、`title` | 创建新的原生 Session、建立绑定、配置初始模型并提交 prompt。返回 `sessionId` 和投递阶段状态。                                                                              |
| `clutch_list_models`    | 可选 `provider`                                               | 列出原生 provider/model、推理强度和 provider 错误，同时返回当前 Session 模型及部署默认模型。                                                                              |
| `clutch_list_sessions`  | 可选 `workspaceId`、`worktreeId`                              | 查找已有 Session、绑定状态、运行状态和标题。不可用关系仅返回诊断，不读取其历史。                                                                                          |
| `clutch_send_message`   | `sessionId`、`prompt`、可选 `mode`、`requestId`               | 继续已有 Session。默认 `queue`；`steer` 在原生 step 边界加入纠正指令。返回接收结果，不返回回复。                                                                          |

例如，让 Agent 调用 `clutch_new_worktree({ name: "feature/demo", instructions: "Run tests before finishing." })`，
再使用返回的 Worktree id 调用 `clutch_span_worktree({ worktreeId: created.worktreeId, prompt: "Implement the feature and report the result." })`。
工具名按约定保留为 `clutch_span_worktree`。Worktree 名称是调用方 Workspace 内准确的
Git 分支名；指派时优先使用稳定的 `worktreeId`。单独创建 Worktree 不会创建 Session。
仅继承已提交状态；不会复制 staged、unstaged 或 untracked 文件。
绑定不健康时不会悄悄退回 Main。默认固定调用 checkout 的已提交 HEAD，包括根目录的
detached HEAD。Detached 来源返回 `baseCommit`，不虚构 `baseBranch`；
仍可显式指定本地或已获取的远端 `baseBranch` 覆盖默认值。

新委派的 Session 默认仅自动获得
`clutch_report_result({ status, summary, evidence?, requestId? })`。Host 将回报目标固定为
发起委派的 Session。`status` 为 `completed`、`blocked` 或 `failed`；`summary` 与
`evidence` 各限 2,000 字符。其余六项能力需通过 `/cluworktree` 或此 Worktree 显式配置的自动注入开启。
报告作为原生 Agent relay 排队投递，而不是人类消息；应核验其声明和证据再接受完成。
回报由模型主动调用；进程崩溃、Agent 停止或等待用户审批时可能无法回报。`idle` 不代表成功。

Agent 发出的任务派发、继续消息和回报会记录原生 `agent-message` / `relay` 来源及实际发送方 Session。
身份由 Host 从调用 Agent 取得，工具参数不能冒充发送者。模型可见内容带 Agent 来源外壳，保留所传 prompt 正文。
支持该能力的原生 Chat 使用带发送 Session 的 relay/context 展示；唤醒接收方时显示 Agent 触发项，而非人类气泡。
协议层的 `user` role 不等于人类输入，也不会提升指令权限。
人类输入和用户发起的 Dashboard 同步任务仍走原有原生用户通道；不改写旧历史，也不根据正文猜测来源。

本插件发送的 Agent steer 消息还会显示在接收方输入框上方的 **Agent steer** 提示区，
展开可查看发送方与内容。提示区分等待、准备接收、已进入会话上下文、取消和状态待确认；
接收不代表任务完成。当前轮结束后保留最近最多八条接收/取消记录，新一轮开始时清除；
待处理项继续显示。普通排队消息仍由原生队列展示。加载窗口之外的历史可能不足以重建 steer 接收记录。

回报权限仅属于当前委派任务。`completed`、`blocked` 或 `failed` 报告成功接收一次后，
即消耗并清空内存令牌。回报工具、SDK 与指导保持稳定，无令牌时调用会被拒绝。
后续用户输入会清空残留令牌，不再向旧父 Session 回报。
只有父方通过 `clutch_send_message` 明确派发新任务，且其 prompt 被消费后，才重新开启回报。
回报接收状态不确定时，仅允许使用返回的 `requestId` 重试完全相同的报告。
令牌不会持久化，Agent／插件重启后丢失。派发重试身份仅保留在有上限的内存缓存中，
已过期的重试会明确失败，不会重新开启回报。
插件拒绝向自身或祖先 Session 发送消息，并阻止仅由报告或普通插件消息触发的轮次继续
发送消息或派发任务；新用户输入后才恢复派发。这些代码门禁适用于本插件的原生工具与 PTC 调用。

模型工具列表已移除 `clutch_read_session` 和 `clutch_wait_sessions`。派发或后续投递成功后，
简短说明已委派并结束当前轮，等待执行 Session 主动回报；仅继续用户已经要求的其他独立工作。
不通过 agent 列表、终端、Git、文件或测试检查委派任务，也不自行修改或提交它。
仅用户明确要求进度或调查、或存在具体投递失败时，才进行针对性操作。
收到报告后评估其提供的证据，不自动重复运行检查；仅按用户要求或具体证据缺口、矛盾进一步核验。
**minimal** 等完整提示词 preset 会省略额外 section；关键交接与模型选择规则同时包含在原生工具描述中，保留 preset 的完整提示词。
启用时加入当前 Agent 的提示词指导，根据普通任务描述选择委派，无需用户点名工具。
Schema 说明准确身份、默认值和目标互斥约束，不携带 `$schema`；报错包含原因、纠正办法和正确示例。
单个 Session 历史损坏时仅返回该项 `unavailable` 诊断，其余列表结果仍可用。

PTC 模式生成的 SDK 提供明确参数类型，包括回报必填的 `status` 与 `summary`。
长度限制保留在字段描述中，并在执行时严格校验；所有工具输入均采用无 union 的封闭对象根节点，嵌套 model 对象也封闭。
派发保留旧参数的准确分支名称，但运行时要求恰好一个非空目标；非法目标或未知字段在创建 Session 前失败。
可选字段省略或传 `null` 均表示省略，包括 model.reasoningEffort 和 mode（默认 queue）；必填字段仍拒绝 null。
身份、title、evidence 的空白值不是默认值；instructions 空串表示不保存指令。
使用默认值时省略可选字段或传 JSON `null`；`""`、`"null"` 和 provider/model 为空的 model 对象均不表示继承。
新消息与首次回报必须省略 `requestId` 或传 JSON `null`，由 Host 生成身份。
首次回报若自造 id 而被拒绝，错误会说明如何纠正，且不消耗回报 token。
投递结果不确定时，重试必须保留返回的 id 和完全相同的内容。

原生 schema 保留真正可选字段。当前 DSH 拥有工具声明及 provider wire 转换，插件不会改写冻结的模型请求。
仅在旧版 DSH Host 上，若路由会生成可选字段空值，可按准确 provider id 启用：

```yaml
- id: clutch-dsh-worktree-host
  config:
    dshHome: !!js dshHomePath()
    nullableToolProviders: [ocx]
```

默认列表为空；在具有逐步工具准入能力的当前 Host 上，此选项不生效。
在旧 Host 上，对于这些 provider，原生模型请求中的插件工具将属性全部设为必填，
用可空值表达原本可选的字段，封闭嵌套对象并保留长度限制。
首次回报的 wire requestId 只允许 null；存在不确定投递时恢复重试 id 字段。
原生目录、PTC SDK、其他插件和执行校验保留既有契约。
这不会启用 provider 的 strict 模式，也不承诺各网关通用支持。已检查本地 DSH pi-ai
适配和真实 ocx/Luna 路由；其他路由需单独验证。
官方来源、验证分层与限制见[工具 Schema 规范](TOOL-SCHEMA-STANDARD.md)。

对于当前 DSH pi-ai 的 `openai-responses` 路由，若端点接受 `strict` 字段，
在该原生 provider 路由设置 `compat: { supportsStrictMode: true }`。
这样适配器会为普通工具明确发送 `strict: false`，保留可选字段，
避免端点自动将它们规范化为必填字符串。已在 Magpie Responses / GPT-6.1-Sol 验证；
这不会启用严格采样。不接受该字段的端点需单独配置适配器兼容行为。

`model` 的结构是 `{ provider, model, reasoningEffort? }`。省略时继承调用 Session 的
有效模型与推理强度，调用方无需先单独执行 `clutch_list_models`。
用户指定其他模型或要求按任务选模型时，若已启用 `clutch_list_models`，先发现可用路由再显式传入所选对象。
未知路由需查询或向用户确认，不猜测模型 id，也不回退到部署默认模型。
Host 根据实时模型目录与 LLM 配置校验继承和显式指定的选择。
Dashboard 合并与变基任务使用部署默认模型，执行相同校验。
目录、所选提供商、模型或推理强度不可用时，任务在创建 Session 前停止，恢复可用性或修正选择后可重试。
如果后续步骤失败且已返回 Session ID，应修复该 Session，避免重复派发。
初始模型路由不改变部署默认模型。当前 DSH 在首步前通过新 Session 的原生模型 owner 记录选择，
即使首个请求前重启也能恢复。旧 Host 在首个 request header 前仍使用运行时覆盖，
这些旧 Host 若在首个请求前重启会丢失覆盖。原生 Session 模型切换优先。

工具变更只刷新所属 Workspace 的 Worktree 列表与绑定，并保持已有 ready 内容可见。
外部切换 Local checkout 的 branch 时，只原位刷新该 Workspace 的 Local 行，其余 ready 内容保持不变。
即使文件系统通知丢失，也会通过每秒一次的 HEAD 检查兜底更新。
导航加载期间（包括首次加载）发生的 HEAD 变化也会核对并刷新。
派发保留当前对话，使用 DSH 新 Session 的默认 preset 和权限；
权限由 DSH 原生设置管理。
Agent 或插件重启后，未配置自动注入的能力需要重新执行 `/cluworktree`。
`/cluworktree create <name> [baseBranch]` 从当前 Session 的健康 Worktree HEAD 或 Workspace 根 HEAD 创建受管 Worktree 和分支；名称必填，不创建 Session。
生命周期子命令只作用于当前 Session 绑定的 Worktree：`list`、`archive`、`clean --yes`、`forget`、`unarchive`；不接受 Worktree id，主工作区没有绑定，会被拒绝。
所有发现、回报和补充投递仅限调用方 Workspace；传入其他 `workspaceId` 不会获得额外访问权。
这些 Session 是普通原生 Session，不是原生 subagent 子会话，也没有持久化的委派任务目录。
Detached 绑定需要先修复，再通过这些工具发送消息或回报。
健康的已归档 Worktree 保留 active binding，允许继续其 Session；
Workspace 根目录缺失时仍拒绝消息投递。

若创建后保存指令、绑定或提交 prompt 失败，工具会返回已创建的身份和错误
（`instructionsSaved: false`、`binding-failed`、`model-failed`、`title-failed`、`reporting-failed` 或
`prompt-failed`），保留 Worktree 和原生 Session。重试前先修复或打开返回的 Session；
再次派发会创建另一个 Session。绑定与模型配置成功后，prompt 失败可使用
`clutch_send_message` 和返回的 `requestId` 重试。仅同一消息的重试复用 request id；
新补充消息使用新 id。原生 admission 抛错时，`clutch_send_message` 也返回
`prompt-failed` 并保留该 id，包括无法确定是否已接收的情况。
回报目标和启用状态只存在于运行时，重启会丢失目标；恢复后的 Session 可以启用
`/cluworktree`，再用 `clutch_send_message` 向已知的委派方 id 手动回报。
没有自动合并、发布或磁盘清理工具。

### 导入已有 Worktree

1. 选择 Workspace，打开分支图标的 **新建 Worktree** 操作，然后切换到 **Import**。
2. 打开可搜索的 Worktree 选择器，按分支名或路径过滤。每项展示分支和目录，选择要导入的 Worktree。
3. 选择 **Import Worktree**。插件会原地登记已有目录，不移动、复制或修改其中的文件，随后
   使用与新建 Worktree 相同的 Session 流程。

第一版只列出尚未被插件管理、状态 ready、绑定 branch 且不是 repository root 的 Git Worktree。
Detached、bare、prunable、缺失或无效条目会被省略。导入的 Worktree 仍可在选择本地或已获取的远端基线 branch 后
使用 Git 与变更。

导入遵循同样的 Workspace 相对目录规则，只提供该目录可用的候选项。原 Workspace 可用时，
已有记录会投影为修正后的地址。已有 DSH Session 保留原始元数据；要从修正后的目录运行，
请创建新的 Session。

### 创建并打开 Session

Local/Main 和 Worktree 行的新建 Session 按钮使用 DSH 原生的气泡加号图标。

- 在 Local/Main 上使用 **+**，创建运行目录为 Workspace root 的普通 DSH Session。
- 在 Worktree 上使用 **+**，创建运行目录为该 Worktree 的 Session。
- 如果存在完全匹配目标目录的未归档空白 Session，插件会尽量复用它。
- 可以使用 Session list、Worktree Session 菜单或 conversation 中的 DSH 原生 fork 操作。
  Worktree-bound Session 的 child 会绑定到同一个 Worktree，并在该视角打开。

如果 DSH 已创建 Session 但 binding 失败，Session 会被保留。Worktree 视图会提供重试或直接打开
的恢复操作；插件不会删除或改写 DSH Session。

打开或刷新 Worktree 视图时，后台可能发现已有 fork 会话绑定失败。可以在**设置 → Worktree →
报错与修复**中查看原始错误并使用恢复操作，这次后台检查不弹出 toast。新 fork 的会话绑定失败、
或手动重试绑定失败时仍会弹出提示。绑定成功后，该项退出待处理列表。

### 当前 Session 的 Worktree 面板

从 Session 标题栏打开 DSH 官方**会话面板**。**Worktree** 是工作区上下文自定义分栏，
默认位于 Change requests 之后；拖动原生手柄排序，点击原生标题折叠。
开关、停靠/浮层、布局、滚动、焦点、Escape、点击外部和动画均由 DSH 管理，
是否在 Chat 视图显示遵循官方容器规则。不再提供独立卡片外壳、固定尺寸或自动展开设置。
原有 Session 标题栏 Dashboard 快捷入口保留。

**设置 → Worktree → 通用 → 显示 Worktree 面板信息**默认开启，并在当前浏览器中记忆。
关闭后，所有 Chat 视图隐藏整个 Worktree 分栏，包括标题、刷新和署名，同时停止该分栏的读取、
兜底轮询及 Git 监听租约；迟到结果不能发起后续读取。重新开启后，官方面板可见且分栏展开时，
只重新校验所属 Workspace。DSH 的面板显示、停靠、折叠和排序偏好保持不变。
Dashboard 及其会话标题栏快捷入口继续可用。

由于 DSH 原生**环境**分栏已展示当前目录与 Worktree 身份，**Worktree** 分栏不再重复展示单独的
Worktree 名称行。手动**刷新**按钮放在 **Worktree** 标题旁（展开且存在所属 Workspace 时可见，
受管 Worktree、Local/Main 及降级状态共用，且在多可拖动分栏悬停显示右侧拖拽手柄时仍保持可见可点）。
受管 Worktree 按顺序展示四行带图标的条目：`worktree → baseline`（点击打开
Dashboard Overview，右侧常显基线编辑铅笔按钮）、**领先 / 落后**、**已提交变更**与**未提交变更**。
名称按官方行宽截断，截断名称提供完整提示。铅笔打开现有基线选择器，保留分支读取、Fetch 和冲突校验保存。
**领先 / 落后**打开**同步基线**，经 Rebase/Merge 确认后创建 Agent 任务，并不代表 Git 工作已完成。
此操作要求健康 active 的 Worktree、已保存的具名基线和新鲜可读的比较；刷新中或比较不可用时禁用。
两个弹窗由根覆盖层托管：窄屏浮层下通过 DSH owner 回调关闭浮层而不会在点击弹窗时卸载对话框，宽屏停靠时面板保持可见。
**已提交变更**与**未提交变更**均在当前 Session 目录核验通过且 Forge 就绪时直接拉起右侧栏原生 Diff，
否则（含次级 Chat 视图）回退打开**Git 与变更**，不会启用 Forge 或切换 Session。
兼容 Forge 中，**已提交变更**同步已保存 Base 并切到包含未提交改动的 `branch` 范围；
**未提交变更**（受管 Worktree 与 Local/Main 均支持）会将其他分支 head 重置为当前会话自身 checkout
并切到 `uncommitted` 范围（与最新提交 `HEAD` 比较，含未跟踪文件）；不兼容时保留原生选择。
打开其他界面时仅通过 DSH owner 回调关闭浮层，不改停靠偏好。Local/Main 会话仅展示带图标的**未提交变更**行（通过标题旁按钮刷新），不附加冗余状态提示。

身份取自分栏所属 Session 及其 Workspace 成员关系，包括同一 Session 的多个 Chat 视图，
不依赖全局选中的 Session。未绑定、detached、目录缺失和读取失败均不借用其他 checkout。
首次加载（含 Workspace 列表 pending 阶段）使用行内占位；刷新保留 ready 事实直到新事实或显式目标错误到达。
健康的 Local 仅读取实时文件，不附加冗余状态提示。

在 DSH `0.4.0-rc.1` 上，当已就绪（`ready`）列表快照中的 Workspace 默认环境目录发生变化时，
仅刷新该 Workspace 的 Worktree 侧栏列表、Session 标题栏上下文及活跃的当前 Session Worktree 面板
（共享一次读取，并重启该 Workspace 活跃的 Local/Main Git 监听），其他已就绪的 Workspace
保持可见且不受影响。`pending` 或 `loading` 列表重放会保留现有视图，并将刷新推迟到列表就绪后再执行。

已核对版本中，折叠分栏仍挂载正文，仅通过 `hidden` 隐藏。
插件在折叠、官方面板开始退出或 Dashboard 覆盖原生主区域时暂停 Workspace 读取、Git 监听与 60 秒兜底轮询，卸载时释放。
重新展开只重新校验所属 Workspace；连接重置后立即重启退避中的监听并重验活跃 Workspace。消费者退役后的迟到响应不能发起后续读取。
多个 Chat 视图共享 Workspace generation、等价在途 Git 读取和每个 checkout 的监听租约；
关闭一个视图不影响另一个可见消费者。读取期间的变化合并为一次追读，工具通知复用中央失效，
轮询 tick 跳过忙碌消费者。原生监听启动校准和 60 秒兜底覆盖遗漏事件。
失败按原身份通过结构化通知事件上报；本地追读取消不记录虚假错误，真实退役失败静默保留历史。

遗留 `clutch-dsh-worktree.popover-preference`、`clutch-dsh-worktree.popover-auto-open`、
`clutch-dsh-worktree.popover-closed-sessions` 和 `clutch-dsh-worktree.popover-open`
值保留原样且不再使用，不迁入官方偏好。官方面板偏好只由 DSH 读写。
分栏标题尾部展示 `from @cerbur/clutch-dsh-worktree` 署名小标（悬停、聚焦或点击打开共用插件说明卡片；
存在多个可拖动分栏时悬停标题行仍让位于 DSH 原生拖拽手柄）。创建会话继续使用完整 Dashboard。

### 打开 Worktree Dashboard

可以从 Local/Main 或 Worktree 行菜单、悬浮操作，或 Session 标题行原生操作旁边的 Dashboard
图标打开。Sidebar 收起时，标题行图标也可单击打开 Dashboard，不需要展开 Sidebar。
如果目标仍在加载，请求会保持，并在主区域显示加载状态；失败信息通过 toast 提示，重试在 Worktree 设置中提供。
Dashboard 是与原生 Session 内容平级的页面，显示在 Sidebar 旁边的主区域；对于绑定 Session
的目标，会保留已经打开的右侧栏。初始 Session list 处于 pending 时，Dashboard 会等待它变为 ready；如果
当前 Session 已属于目标 Worktree，就保持当前 Session；否则切换到目标 Worktree 保留顺序中排在最前的
Session，让两侧视图保持一致。ready 的空 Session list 会打开不绑定当前 Session 的 page-level Dashboard；因为没有目标 Session，
它会收起当前打开的原生右侧栏，也不会自动创建 Session。只要当前 Session 可以承载右侧栏且右侧栏处于收起状态，
Dashboard 右上角会保留原生的右侧栏按钮；右侧栏打开后，该按钮按原生行为自动隐藏。

顶部栏显示 **{workspace}/{worktreeName}**，集中放置 **Open in ...**、**Back to session**
（或 **New Session**）和右侧工具栏按钮，页面滚动时保持可见。
macOS desktop 下可拖动顶部栏空白区域移动窗口；左侧 Sidebar 收起时，
红绿灯旁显示 DSH 原生展开按钮。Windows 保留原生窗口标题栏。

选择插件、自动化任务、Office 或其他原生主页面时，会自动关闭 Dashboard，并取消等待中的
Dashboard 导航。返回对话不会自动重新打开它；需要再次点击 Dashboard 入口。
Dashboard 继续使用覆盖层和原生右侧栏。

使用 **Back to session**、Escape、Sidebar 中的 Session 或退出 Worktree 模式关闭它。没有 Session 的
Worktree 中，右上角操作会变为 **New Session**，直接在该 Worktree 中新建会话。当前 MVP 已连接的操作
包括查看 Overview 和 Sessions、新建 Session 或 Worktree、归档 Worktree、编辑指令、复制路径、在 VS Code
中打开记录的目录以及查看 Git 与变更。快捷操作提供同步基线与归档。VS Code
必须安装在浏览器所在机器上且能够访问记录的路径；链接不会验证应用是否成功启动。

Local/Main Dashboard 在**设置**后提供**管理 worktree**页签。列表沿用派生 Worktree 的分支图标、
路径和可用状态徽标，已归档记录另有归档徽标，标题旁显示总数。可以逐项选择或全选当前 Workspace 的
Worktree（含已归档和已清理记录），批量归档、清理磁盘或移出管理。确认弹窗列出选中路径；清理磁盘还需
确认所有使用这些目录的任务均已停止。按钮显示可操作数量，确认弹窗仅包含适用目标，不适用项保留选择。
清理或移出管理前需先归档。结果逐项显示，成功项
取消选择，失败项保留选择供显式重试。Main 本身不会成为批量操作目标。


**派生 Worktree** 显示同一 Workspace 中，已保存基线匹配当前 checkout 本地分支的受管理 Worktree。
概览预览前五项，页签显示全部匹配项，包括带有可用状态和路径的已归档条目；点击条目可打开其 Dashboard。
修改已保存基线会更新关系；此视图表示直接基线匹配，不代表 Git 祖先关系或委派 Session 历史。
本地分支名和 `refs/heads/` ref 可匹配，显式远端 ref 不匹配。Detached HEAD 或 Main 分支未知时
没有匹配项；受管理 checkout 无法获取当前分支时，使用其记录分支。
派生 Worktree 的 Dashboard 顶部可点击**基线**分支，打开对应 Worktree 或 Local/Main 的 Dashboard，
编辑按钮独立保留。仅当同一 Workspace 中恰好一个 checkout 匹配时显示跳转入口；远端基线、
未匹配或有歧义的基线保持普通文本。修改已保存基线后，入口随之更新。

**同步基线**打开 **Rebase** / **Merge baseline** 选择弹窗。确认后在当前受管理 Worktree 中创建并打开
新的原生任务会话。Escape 仅关闭该弹窗；任务接收等待期间，Escape 不会关闭弹窗或 Dashboard。
会话使用配置的默认模型和原生权限策略。任务使用已保存的本地或已获取的远端基线；
Host 在创建会话前拒绝过期、缺失、歧义或不健康的目标。分支枚举等待期间保存新基线会使旧请求
返回 `WORKTREE_STATE_CONFLICT`；重新打开弹窗后可使用新基线。若该 Worktree 已进入最终任务接收阶段，
基线保存会等待接收结束。Local/Main 不提供同步任务。
Agent 检查工作区是否干净，遇到冲突时停止；Rebase 会改写当前分支的提交。任务接收仅代表开始，
不代表 Git 已完成，请查看会话结果后再继续工作。部分创建失败会保留会话并提供**打开已创建会话**；
传输失败后重试在当前 Host 生命周期内复用同一请求身份。绑定、模型、标题、报告准备及任务提交失败
也会显示 Toast，并在**报错与修复**中记录本地化问题、恢复说明与已创建会话身份。
恢复操作仅打开该会话，不重复创建会话或派发任务。关闭 Dashboard 后保留诊断历史并撤销其恢复回调。
关闭 Dashboard 或更换目标、基线后才到达的部分失败，也会在非活动历史记录中保留已创建会话身份，
不会跳转离开当前视图。任务创建同时支持局域网普通 HTTP、localhost 与 HTTPS 浏览器访问。
插件重启会清除接收记录。
不会自动 push 或 publish。终端、Git Diff、Pull Request 和运行测试四个占位按钮已移除。
重连后，重放的同步通知会刷新受影响的 Workspace 与当前上下文；读取期间保留 ready 内容，
其他 Workspace 保持原有视图。

### 在应用中打开记录的目录

Dashboard 的 **Open in ...** 分割按钮保留插件自己的按钮 UI，但只调用 DSH 官方 Host 路由：

- `GET /open-in-app/apps` 探测可用应用；
- `GET /open-in-app/icon/<appId>` 获取应用图标；
- `POST /open-in-app/open` 使用 `{ "app": string, "path": absoluteDirectoryPath }` 启动应用。

按钮使用指向当前 DSH Host 的相对 URL，并传入 Dashboard record 的 `absolutePath`；不会探测操作系统，
也不会持久化应用选择。应用选择只在当前页面内记忆，刷新后使用第一个可用应用。如果没有可用应用
或 Host 请求失败，按钮仍保留现有的 VS Code 协议链接 fallback。

### 使用 Git 与变更

点击 Git 与变更标题栏的**打开原生本地变更**箭头图标，在 DSH 右侧栏打开所选 Worktree（或 Local/Main）的
**本地变更**视图。优先复用原生运行目录匹配的当前 Session，包括空白新会话，无需先发送消息。
没有匹配的可用 Session 时，请从此 Worktree 的 Dashboard 新建会话后重试；若需要打开已有的匹配
Session，入口会先切换会话，并提示加载完成后再次点击；切换期间保留 Dashboard 和当前 Git 页签。
目录核验失败、Session 切换尚未完成或原生
能力缺失时会显示反馈，不会打开其他目录的 Diff。此入口要求启用 DSH 原生右侧栏插件，
并加载更新后的 Worktree Host；重新构建此插件后请重载 Host。

Host 核实目标目录后，Dashboard 才会提示**启用并打开 Diff**。核验失败不会更改 profile。
如果只有另一会话匹配，第一次点击只切换会话，不启用 Forge；待加载后再点一次。
通知和错误列表会给出对应的下一步操作；刷新 Workspace 数据不会重试打开 Diff。
确认框会说明 Forge 也包含原生 Worktree 与 GitHub 集成，且启用会影响当前配置下的所有会话。
确认后通过 DSH 插件管理器启用 Forge，等待原生 Diff 注册完成，再核验目标目录并自动打开，
无需再次点击；取消不会更改开关。需要重启、配置被覆盖或面板加载失败时，会给出重试提示。
已经选中的组合包不会被再次强制启用；Diff 仍不可用时，请在 DSH 插件页检查面板开关。
关闭 Dashboard 或切换目标会取消待执行的打开操作。已经完成的 Forge 启用设置会保留。
启用响应丢失或超时时，入口会短暂等待原生注册，并只读核对已保存的 Forge 开关，不重复发送启用请求。
同一 Session 的侧栏尚未挂载时会等待就绪，再重新核验目录后打开；Session 或运行目录变化会取消后续打开。
状态读取、启用和侧栏就绪超时分别提供提示；启用超时不代表已保存的开关被撤销。
目录核验也有超时限制，关闭 Dashboard 会取消尚未完成的读取。
卸载本插件也不会关闭 Forge。Dashboard 不在后台启用 Forge；Host 独立的首次启用尝试不会在手动关闭后重复。关闭入口是 **插件 → 实验性插件**，
关闭 **变更请求与工作树** 开关即可。这会关闭当前配置中的整个官方 Forge 组合包，
包括其原生 Worktree 和 GitHub 集成；收起 Diff 侧栏只会隐藏面板。

标题栏使用紧凑的打开和刷新图标，悬停显示名称，操作进行中显示加载图标。
打开图标的悬停提示说明 Base 同步及降级行为；Diff 工具栏的**在侧栏打开**也改为纯图标按钮。

**打开时尝试同步 Git 与变更页当前选择的 Base。**兼容桥接复用 Forge 的 Session store handle，
每次点击仅应用一次当前选择的完整分支 ref，切到分支范围并清除旧的提交选择。
不会持续同步或写入原生 Session 元数据。新建 Worktree 的 `main` 等短分支名会先由 Host
解析再同步，即使从空白会话首次启用 Forge 也保留本地与远端分支的区别。API 缺失、状态不兼容、解析或初始化超时，
或 Base 仅为 commit / 存在歧义时保留原生行为，请在 Forge 中手动选择分支。
分支解析结果达到或超过 1.5 秒截止时间后会被忽略，浏览器繁忙时也不会应用迟到结果。
Local/Main 选择分支时也支持同步；选择无或仅有 commit 基线时保留原生行为。
等待期间切换 Base 或离开 Git 页签会取消打开。会话面板的 Worktree 分栏仍使用已保存的 Worktree Base。Forge 分支范围包含未提交改动，
因此其统计可能与已提交变更行不同。Workspace 位于仓库子目录时，
原生视图比较该目录所在的整个 checkout。Dashboard 自身的 Git 视图仍为只读；原生视图中的操作
遵循 DSH 自身的行为和权限。

从受管理 Worktree 或 Main Dashboard 打开 **Git 与变更** Tab。Main 直接读取当前 Workspace 根目录 HEAD 的
commit history；当根目录存在 tracked、staged、unstaged 或 untracked 改动时，顶部会加入**未提交的改动** entry。
基线选择器默认**无**，展示 HEAD history，不显示总提交数。选择本地或已获取的远端对比分支后，
展示基线汇总、完整对比提交总数和 ahead/behind 事实；选择**无**会返回直接历史。这些选择只保留在页面内存。
直接历史选中第一个可见目标，并对工作区目标和已提交 history 使用相同的变更文件与 Diff 面板。对于持久化 `baseBranch` 存在且不同于当前
branch，或带有作为隐式基线的获取 commit 的 managed Worktree，Overview 会通过现有 `/api` Connection
做一次轻量、按需的 Git 状态读取，分别展示 ahead/behind commit 数量、已提交（基线到 HEAD）和未提交
（当前工作区）的文件行数。这是临时 projection，不是 watcher，也不会写入 Worktree 记录。Local/Main 对比只是 Git Tab 的临时选择，
因此 Overview 对 ahead/behind 事实仍显示 **待接入**，但 Git Tab 可以展示 Main history。不可用或未选择基线的
managed 视图会诚实显示 **待接入**。打开 Overview 不会加载 branch 列表；
Git Tab 挂载时直接按已保存分支或获取 commit 读取 history。只有打开选择器才加载分支候选，
Fetch 直接消费返回的候选列表。要替换基线，可以点击
Base fact 旁的铅笔图标打开 branch 选择器：搜索框固定在选择器顶部，下方是有固定高度的 branch 列表
（默认展示约七条），超出部分在列表内滚动，因此过滤 branch 时整个弹窗尺寸保持不变。选择除当前
Worktree branch 之外的任一本地或已获取的远端 branch，再保存。
保存会替换 plugin sidecar 中持久化的 `baseBranch`；下次打开 Git Tab 时，选择器会以保存后的值作为默认值。
Git Tab 打开后，直接修改其中的选择器仍只是临时查看选择，会重新加载 history、changed files 和 Diff，
不会再次写入 Worktree 记录。如果不存在可用的已保存基线（缺失或等于当前 Worktree branch），Git Tab
和 Overview 会改用 Worktree 不可变的获取 commit 读取，并将该解析出的 commit 显示为 Base fact；只有
既无可用已保存基线、也无获取 commit 的 Worktree 才会保持未选择状态并提示用户选择。当所选 branch
已分叉时，Git 会解析两个 branch head 的共同先祖；
Worktree 在共同先祖之后的 commit 计为 `↑ N` 领先，base branch 在共同先祖之后的 commit 计为 `↓ N` 落后，
history 和文件读取仍然可用。如果两个 head 没有共同先祖，则基线汇总退化为 base branch head 与
Worktree `HEAD` 之间的完整 tree diff，history 展示 Worktree 相对 base head 独有的 commit。
在有效的 managed Worktree 基线加载后，Git 与变更 Tab 初始会选择**基线汇总**，而不是第一个 commit；切换基线 branch
也会回到该汇总。需要更窄的查看范围时，再选择 commit 或**未提交的改动**。Local/Main 选择**无**时跳过这个仅用于比较的汇总，但使用相同的已提交 history 与多选行为；Workspace 根目录有改动时也展示实时工作区目标。
选择**未提交的改动**会比较当前 Workspace 根目录与 `HEAD`，不会创建基线或写入 Git 状态。

所选 branch 每次读取都会重新解析。选择器展示短名，以枚举出的 `refs/heads/...` 或
`refs/remotes/...` 作为稳定身份。新保存的远端基线保留精确远端 ref，新增或删除同名本地分支不会改变基线。
旧短名仅在无歧义时兼容；有歧义的已保存值返回 `WORKTREE_STATE_CONFLICT`，需要重新选择目标分支。
commit SHA、tag 和任意 revision expression 仍被拒绝。已选精确分支不复存在时会显示
诚实的不可用状态，而不是泛化的 Git 失败。`baseCommit` 是不可变的获取元数据，永远不能由用户直接选择，
并在没有可用已保存 branch 基线时作为隐式基线；创建恢复也绝不会改写它。当 managed Worktree 或 Main Workspace 根目录存在 staged、unstaged 或 untracked 文件时，列表顶部会加入**未提交的改动**；
选择它会将对应的当前工作区与 `HEAD` 比较，并使用相同的变更文件和 Diff 视图。

**基线汇总**是一个独立的目标，默认展示从所选 branch 与 Worktree `HEAD` 的共同先祖到本次请求
捕获的 `HEAD` 的净已提交树差异（无共同先祖时改用两个 branch head）；不包含工作区未提交改动。
打开 **包含工作区改动** 后，该目标会改为展示从同一比较边界到当前工作区的一次净差异，其中包含已提交、
staged、unstaged、untracked、删除和重命名改动。这是按需读取的新鲜 projection，而不是简单拼接两段
Diff。点击 commit 会展示该 commit 自己的 Diff；对于 managed Worktree 和 Main，打开提交栏标题中的**多选提交**开关后，可以同时选择
多个已提交行，查看这些 commit 各自 first-parent delta 的精确并集。Local/Main 选择**无**时不提供基线汇总或工作区包含开关；多选开关默认关闭，关闭时会把已选
集合收敛回当前聚焦的 commit。变更文件会记录贡献它的
commit；每个所选 commit 会作为独立 Diff segment 展示，不会隐式扩展成范围，也不会包含未选择的
commit。变更文件栏标题会展示当前目标（基线汇总、所选 commit 或未提交改动）对应的绿色 `+N` 和红色
`-N` 总行数；仅包含 binary 时显示未知。未提交改动 entry 与已提交的多选互斥。Diff 工具栏和仍存在的
变更文件行均提供 **在侧栏打开**。当前 Session 属于 Dashboard 分组时优先使用，否则回退到该分组
首个可见 Session，并显式展开原生右侧栏。没有目标 Session 时提示先创建会话，概览的空会话卡片
也提供 **新建会话**。Main 和托管 Worktree 的文件树路径、Diff 标题和文件请求均相对 Workspace
工作目录。在 `/repo/packages/app` 中，`src/index.ts` 指向 `/repo/packages/app/src/index.ts`；
仓库根目录的 `README.md` 显示为 `../../README.md`。视图保留整个 checkout 范围的变更。
目标 Session cwd 外的文件会显示提示，不会生成无效资源地址。

Main 显示本地 checkout 状态，省略派生 Worktree 的创建时间与基线事实。
Ahead/Behind 使用中性的提交计数（`↑ N` / `↓ N`），代码增删行数保留绿色/红色计数。
粘性顶栏将长引用名称截断为单行，只有引用文本本身触发复制。

managed Worktree 和 Local/Main history 首次加载最近 50 个 commit，滚动到底部继续追加后续 50 个，
保留当前选择和 Diff；也可以用键盘操作加载更多按钮。对比视图使用 ahead 数量展示完整已提交总数，
与已加载页数无关。HEAD 或基线在分页间移动时，需要刷新后继续，已有行保持可见。
发生该冲突后，加载后续提交按钮改为**刷新**。提交文件和 Diff 读取也要求 HEAD 在授权及读取期间保持一致。
多选最多支持 200 个所选 commit。超过 Git adapter 输出上限的变更文件列表
也会显式标记为 truncated，而不是报泛化错误。commit 详情使用 first-parent 比较，root
commit 与空 tree 比较，rename/copy 行保留两个路径；binary 或过大的 diff 会显示明确的安全状态。变更
文件行会用绿色 `+N` 表示新增、红色 `-N` 表示删除；binary 文件不显示这些数量。文件名会用绿色表示新增、红色表示删除、蓝色表示其他变更，每一行的标题与无障碍标签也会写出对应状态。文件夹 icon 会直接表示文件夹当前是展开还是折叠。
**未提交的改动**是按需读取的临时快照，不会持久化，也不会持续监视 Git；刷新后才能看到后续编辑。

Git 与变更使用受页面 viewport 限制的固定尺寸布局。宽度足够时是两列：提交与变更文件上下排列在较窄
的左列，中间是可拖动的分割线，Diff 占满右列高度。宽度不足时保持两行：第一行左右排布提交和变更
文件，第二行展示汇总 Diff。两种布局下两条分割线都可以拖动：左右分割线调整两列的宽度，或在第一行
内调整提交与变更文件的宽度；上下分割线调整提交与变更文件面板的高度，或调整第一行与 Diff 的高度。
拖动分割线，或聚焦后按方向键即可移动，双击恢复默认比例。较长的 commit list 和变更文件 list 会在
各自栏内滚动，不会继续撑大 Dashboard。变更文件栏在路径宽于栏位时也允许横向滚动，文件和文件夹
名称不会被省略。变更文件按文件夹分组，文件夹默认展开，并且可以独立展开或折叠。Diff 内容也会在
固定尺寸的 Diff 栏内滚动；只读选择和刷新行为保持不变。

视图是只读的，不提供 commit 或 staging 控件。managed Worktree 会依据所选 branch 到 `HEAD` 的 projection 验证
commit；Local/Main 根据 HEAD 可达性验证 commit，对比时排除基线先祖。插件随后依据最新状态重新读取和授权工作区 path，因此这些 endpoint 不是通用 Git object 或文件读取器。
刷新会在替换数据加载期间保留 ready 内容；旧 commit 或文件选择的迟到响应会被忽略。

### 添加 Worktree 或 Main 指令

在 Dashboard 的指令卡片上使用 **Edit** 为选中的 Worktree 或 Main Workspace 保存或清空共享指引，长度上限为 32,000 个
UTF-16 代码单元。下一次模型请求会通过 DSH pre-step hook 收到独立的 `<system-reminder>` 上下文条目，
包括在 Main 中运行的未绑定 Session。

指令保存在 plugin 自己的数据中，不会写入项目目录或 `AGENTS.md`。清空、解绑、清理或移出管理后，后续请求不再注入；
归档会保留 active binding，因此 Worktree 指令仍然生效。指令消息仍可见时，不变的指令不会重复追加。

### 处理错误

主动操作失败或首次读取失败且没有可用内容时，通常弹一次 toast。后台刷新 Workspace 或 Git 数据失败时，
若有可用的旧结果，界面保留旧内容并标明刷新失败，详情记入**报错与修复**。下次读取成功后提示消失。
主动刷新或重试仍可提示同一错误。首次打开、刷新或主动操作遇到已确认的 Workspace 根目录缺失（`WORKSPACE_ROOT_MISSING`）时，均只记入**报错与修复**；Session 失败的底层错误码为该值时也一样。
打开创建 Worktree 窗口后若根目录消失，提交会重新读取该 Workspace，在窗口中显示目录缺失状态。恢复目录后可重试。
若 Workspace 仍在、仅单个 checkout 缺失，主动刷新仍弹出修复指引。

Workspace 重名在输入框旁提示，改名后消失，不生成诊断记录。创建 Worktree 时分支名冲突，弹窗保留输入并就地提示。
分支列表、远端 Fetch 和导入候选读取失败时，可在原处重试，诊断中保留详情。
批量操作结束后，只要有一项因其他原因失败，就用一条 toast 汇总失败数量。如果失败项全因 Workspace 根目录缺失，汇总只记入历史。各项结果保留在列表中，每项失败均可查诊断。
Session 已创建但绑定失败时，即便错误只记入历史，仍保留恢复入口。每次失败发生时就记入历史。同一操作视图在界面更新前连续报错，包括同一错误码重复出现时，每次都有独立记录，按发生顺序排列。
新建 Session 或同步基线时，若 Session 创建后、绑定前根目录消失，记录保留根因码和该 Session 的恢复入口。
保存、同步或 Fetch 在操作视图关闭后失败时，会静默进入历史，关闭视图的按钮随之失效。
开始重试或撤下按钮时，故障仍待确认；重试成功后才将对应记录标为已解决。
同一轮界面更新前即使收到超过 100 条错误，所有活动恢复项也能使用。100 条上限仅适用于活动恢复项和待显示 toast 之外的历史记录。
多个相同原因的失败可共用一条待显示的 toast。不同视图共用提示队列，当前 toast 关闭后才显示下一条。

点击 toast 的**报错与修复**，或打开 **设置 → Worktree → 报错与修复**，可查看每次失败的问题说明，并展开原始诊断详情（包括
Git stderr）。读取重试、恢复中断操作、重试 Session 绑定和打开已保留 Session 的操作集中在同一个
Tab。toast 消失后记录仍然保留。原操作视图关闭后，
对应恢复按钮会停用；重新打开该视图可加载当前状态。记录仅保留在页面内存中，刷新后清空；
**清除历史记录**保留仍待处理的操作。弹窗保留输入，指令和基线保存失败时保留草稿。
Git 初始化指引仍在创建弹窗中显示。同一 Git 故障只弹一次 toast，各受影响操作仍分别保留记录。

Worktree 设置采用 DSH 原生 Tab、状态标签和紧凑按钮。说明文字、操作按钮和诊断详情跟随
**设置 → 通用**中的字体大小设置。

未决磁盘清理可能使整个 Workspace 的归档、批量管理和新建被
`WORKTREE_RECOVERY_REQUIRED` 阻断。先选择**重试恢复**（受影响 Worktree 的菜单也有此入口）。
如果仍无法确认清理结果，例如目录仍在但 Git 已无登记，恢复错误会在**报错与修复**中提供
**保留文件并取消未决清理**。此操作先将完整插件索引备份至
`$dshHome/clutch-dsh-worktree/cleanup-quarantine/`，再显式取消这一条清理请求。
所有 Worktree 记录、binding、文件和原生 Session 均保留，也不会标记磁盘清理完成。
重复取消同一请求是安全的；Host 提供取消能力时，Git 错误不会隐藏此操作。
其他未决操作或仓库身份冲突仍保持阻断。

取消后可重试其他选中项。对于受影响 checkout，可自行修复 Git 登记，或选择**移出管理**以保留
文件并停止管理。之后再次清理磁盘仍须经过正常确认与身份校验。备份写入失败时取消操作失败，
原始 journal 保持完整。

未决创建同样可能阻塞整个 Workspace。先选择**重试恢复**；Git 登记完整的 checkout 仍按正常
规则恢复。无法收敛时，**保留文件与分支并取消创建**会打开确认弹窗，显示精确操作、目录和分支。
取消或 Esc 不发送请求；切换模式或 Host 会撤下确认。确认后先将完整插件索引备份至
`$dshHome/clutch-dsh-worktree/create-quarantine/`，再仅撤销这次创建意图。文件、分支、原生 Session
及无关管理事实均保留，不虚构 active 或 cleaned Worktree 记录。陈旧 ID、其他 Workspace、不同阶段
或已有管理记录冲突均拒绝；备份或文件同步失败时继续阻断。目录同步沿用 Sidecar 对不支持平台的既有兼容回退，
其他目录 I/O 失败仍阻断取消。相同已确认请求支持重启后
幂等重试。成功才解决原错误，并仅刷新所属 Workspace，保留已有 ready 内容；失败只记一次，视图关闭后
到达的失败仍可查。之后请使用不同名称重试创建，另行检查或修复保留的 checkout 和分支。自动恢复不会
仅凭 Git 登记缺失就推定成功或取消意图。

创建失败诊断保留有界的原始 cause/causeCode、执行阶段、协调阶段与已有 Git 进程事实。后续检查若也失败，
其原因单独保留；不能从 recovery-required 错误推断现场最初的 Git 失败原因。原始运行时错误详情不复制进
关系 journal，错误历史仍在刷新页面后清空。

### 归档或移除 Worktree

- **Archive Worktree** 是非破坏性操作，会保留目录、binding、指令和运行时 Worktree 上下文。
  Git 登记仍完整时，可以取消归档。
- **Clean Up Disk** 是单独的操作，需要二次确认，并执行普通的非强制 `git worktree remove`。
  插件不会检查 Session 或子代理是否仍在使用该目录；确认前请先停止这些任务。清理成功后
  binding 会 detached，记录会保留到之后显式移出管理。
- **Remove from Management** 只删除 plugin 的 Worktree 和 binding 记录，会保留磁盘文件和原生
  DSH Session，也不要求检查 Session 活动状态。
  已有原生 Workspace 归属的 Session 会立即保留在原 Workspace 中，无需刷新页面。

导入由 DSH 创建的 Worktree 时，原生所有权及归档保留设置仍由 DSH 管理。导入不会禁止原生清理。
所有引用 Session 归档后，DSH 可能回收该目录；仍有未归档 Session 使用该目录，或启用 DSH 的
归档时保留选项时，可以保留目录。原生清理结束后，Clutch 只刷新匹配的 Worktree 和 Workspace。
目录被移除时显示需要修复，原记录和绑定继续保留，不会被标记为 Clutch 已完成磁盘清理。
这项集成不会使 Clutch 自建目录变成原生自有目录。

## 要求

| 组件            | 要求                                                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| DSH Client      | `>=0.4.0-rc.1`，需要 Session/Workspace Controller 和 Client Store                                                                           |
| DSH Host        | `>=0.4.0-rc.1`，需要 Typert Gateway `/api` connection 和 subprocess capability                                                              |
| Git             | `>=2.20.0`，必须已安装且可在 `PATH` 中使用                                                                                                  |
| Node.js         | `^24.22.3 \|\| >=26.13.1`，与最低支持的 DSH 版本一致 |
| Host filesystem | 支持使用普通 Windows 和 macOS 本地路径保存 sidecar 与 Git Worktree 数据；网络、特殊或别名路径较多的文件系统可能不支持持久化同步或身份校验。 |

## 行为与限制

- Desktop 升级准备期间，插件的空闲通知读取会在五秒内结束。Host 关闭时取消尚未取得的插件锁
  与 Git 任务，已接收的 sidecar 写入仍完成并释放锁。重启或升级不会清理 Worktree 目录、
  解绑关系或删除原生 Session。
- DSH 拥有 Workspace 身份与根目录、Session 身份与元数据、原生列表、消息、prompt、transcript
  和历史。插件不会复制或改写这些数据。
- 插件外部索引保存 Worktree 路径、branch、来源、生命周期状态、binding、排序、指令、获取事实
  及相关元数据。对于受管理 Worktree，Dashboard Base fact 是持久化的 `baseBranch`；用户可以将其
  替换为除当前 Worktree branch 之外的本地或已获取的远端 branch，保存后的值会成为 Git Tab 选择器的默认值。
  不可变的获取 `baseCommit` 与它分开保存，不会因该编辑被重写。索引位于 DSH host 的 plugin data
  directory，不写入项目目录或 DSH raw data，也不保存 Session 内容或 Workspace 根目录副本。
- 新 Session 保留原 Workspace 与不可变的 header 目录。当前执行目录 projection 及其变更事件由
  DSH 拥有；插件不改写 Session metadata。Active binding 必须匹配当前执行目录。离开、解绑或
  清理 Worktree 不会将运行中的 Session 重定向到 Main；目录缺失时 DSH 可能在下一次原生操作中恢复。
  缺少原生目录事实的旧注入 adapter 保留原有 cwd 派生兼容行为。
- 一个 Session 最多有一个 active Worktree binding，一个 Worktree 可以有多个 Session。移除或
  清理 Worktree 不会删除 DSH Session。失效的 active binding 会显示 repair 状态，不会静默切换到
  另一个 Worktree。
- Host 会监视每个 Workspace checkout 的 `.git/HEAD`，因此外部切换 branch 后 Local 行的 branch
  名称会跟随更新，无需刷新页面。工作树、index 与受管 Worktree 的 checkout 不会被监视；除此之外，
  Git 仍在相关刷新、相关菜单打开和进入 Git Dashboard 时读取。受管 Worktree 内外部切换 branch
  仍会显示 branch drift；清理磁盘前必须显式执行 **Adopt current branch**。Detached HEAD 和
  recovery-needed 状态会保持可见并支持重试。
- Worktree 健康状态通过 branch icon 的颜色显示：ready 使用 success（绿色）状态色，branch drift 使用警告色，repair/recovery-needed 使用错误色。即使 hover 时 icon 被 disclosure control 替换，本地化健康状态标签仍可供辅助技术读取。
- 新创建或新导入的 Worktree 会插入所属 Workspace 的 Worktree 列表队头；已有 Worktree 顺序保持不变，Main 固定在第一位。
- 将当前打开的 Workspace 以及 Main 和 Worktree 的展开选择保存到浏览器本地存储；Session 五行溢出展开保持临时状态，并在刷新或父级折叠后重置。开启**设置 → Worktree → 通用 → 允许同时展开多个 Workspace**后，该偏好随展开状态保存在同一浏览器本地存储中，在手动展开、会话导航与刷新期间保留多个已展开 Workspace，直至关闭开关恢复单展开。**Collapse All** 会折叠其他无关节点并保留当前 Session 所在的 Workspace 与 Worktree 展开。
- 活跃范围是对原生 Session 事实的展示层过滤，只隐藏行：不归档、不解绑、不删除，也不追加 Git 或 Host 读取。被隐藏的 Workspace 或 Worktree 仍留在插件索引中，Session 与绑定保持不变。
- 面板打开时，范围计数与范围边界最多每分钟重算一次，因此 Session 离开滚动窗口后最多还会显示一分钟。
- 当前 Session 不在可见树中时，会高亮匹配行并临时展开定位；如果行已在可见区域内，不会移动导航滚动位置，否则只移动足够显示它的位置。且不改变已保存的展开选择。
- Git Dashboard 的读取由 Host 通过 DSH 现有 `/api` transport 执行。浏览器不会执行 Git、读取
  sidecar 文件或 `.git`，也不会暴露修改 working tree 的控制项。文件 diff 会禁用外部 diff 与
  文本转换，并限制显示范围以保障安全。
- Dashboard 的在应用中打开入口只通过 DSH 官方相对 Host 路由完成应用探测、图标加载和启动；应用选择只保存在当前页面内，刷新后使用第一个可用应用，Host 返回空结果或失败时回退到编码后的 VS Code 协议链接。
- Git Dashboard 只实现 commit history、只读的**基线汇总**（可选包含一次从基线到工作区的
  新鲜 projection）、顶部的只读**未提交的改动**快照、changed files 和一次一个 unified diff。
  按请求启用时，这些 projection 会合并 staged、unstaged 和 untracked 文件，但不会写回 Git。
  Dashboard 不提供 commit、staging、reset、revert、cherry-pick、push、pull、pull request、
  graph lanes 或 syntax highlighting。
- Session 行和 Dashboard 卡片使用 DSH 原生的状态和相对时间展示。绿色完成 dot 是 DSH 对非当前
  主视图中停止的 Session 的未读提醒；打开该 Session 或再次运行时清除。冷启动时的 idle Session
  不视为已完成。提醒仍由 DSH 拥有，插件不会持久化该状态。收起的 Workspace 行保持原生状态
  指示：运行中使用转圈，等待审批（以及其他 pending interaction warning）使用黄色 dot，未读
  完成使用绿色 dot，因此该行本身就能提示需要切换。收起的
  Main 与 Worktree 分组继续使用原生聚合 `StateDot`：等待审批（以及其他 pending interaction warning）
  优先于运行中，运行中优先于已完成。Idle Session 不会贡献分组 dot；Worktree 健康状态仍
  使用独立的前置指示器。视觉上的 Session 排序初始按最新的 `updatedAt` 值排列并只保存在浏览器本地；Main 固定为首行，Worktree 拖拽只
  更新这个本地排序投影，Main 拖拽只有在 DSH 接受后才更新原生 Workspace 顺序。
- 创建、复用、归档、清理和移出管理均保留 DSH 原生权限。插件不提供专属访问预设、确认框或权限恢复。历史 Session 已保存的权限保持不变；需要普通审批时使用 DSH 原生设置。
- Session 与 Worktree 绑定在 Host 端基于物理文件系统身份（`stat`/`realpath`）进行比较，而非单纯依赖词法路径字符串。这确保了在 Windows 与 macOS 各种路径形态下的稳健兼容（包括盘符大小写、正反斜杠、UNC 路径以及 `\\?\\` 等长路径前缀）。在 Windows 平台上，sidecar 原子持久化采用可写文件句柄同步并对目录同步保持容错（best-effort），Git CLI 集成兼容 `NUL` 空设备路径与 CRLF 换行符。
- Git 必须已安装且可在 PATH 中使用。Git 可执行文件缺失时显示安装提示且不显示命令块；插件
  不会执行 setup 或安装命令。
- Workspace 根目录缺失时，Worktree 视图仍会渲染索引中的 Worktree、Session 绑定和指令，并显示
  本地化的目录缺失状态。首次打开和再次刷新时，已确认的根目录缺失只在**设置 → Worktree →
  报错与修复**中记录 `WORKSPACE_ROOT_MISSING` 和根目录路径，不弹出 toast。恢复目录并刷新后，
  缺失状态解除。如果仅某个 Worktree 的目录缺失，读取其 Git 数据时仍会弹出原有的修复提示。该 Workspace 的 Git 读取、Worktree 创建与
  导入以及清理操作仍会被拒绝，直到目录恢复。
- 如果插件的外部索引不可用或损坏，原生 DSH Workspace 和 Session 视图保持完全可读，插件
  进入降级只读状态，绝不会使用空索引覆盖原生数据。
