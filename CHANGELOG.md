# Changelog

本项目所有重要变更都记录在此文件。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

> 发布流程：改动记录在 `## [Unreleased]`；打 `v*` 标签发布时，把对应内容移到新的 `## [x.y.z] - <日期>` 小节。
> GitHub Actions 发布 Release 时会自动取 `## [<版本号>]` 这一节作为 Release 说明。

## [Unreleased]

## [1.11.0] - 2026-12-24

### 新增

- **把 `dsh` 命令加入用户 PATH（默认开启，可在「设置 → 桌面版」关闭）**：此前桌面端自己托管 DSH 核心（`<userData>/dsh` 的私有 npm 树）并用内置 Node 直跑，终端里根本没有 `dsh` 可用，而核心自己的 CLI（`dsh plugin --profile <name> …`）是官方推荐的操作入口。现在壳发布**一个 shim**（`<userData>/bin` 下的 `dsh`，Windows 另有 `dsh.cmd`），并把那个目录前置进用户 PATH——shim 与桌面端**同一份核心、同一个 Node**，核心更新后自动指向新版本。
  - **三端做法**：Windows 改用户级 `HKCU\Environment\Path`（读写都走 `reg.exe`，原样保留 REG_EXPAND_SZ 类型、不展开 `%VAR%`、不改系统级 PATH，写完广播 `WM_SETTINGCHANGE`）；macOS 往 `~/.zshrc`（不存在则新建）与已存在的 `~/.bash_profile` / `~/.bashrc` 追加幂等标记块；Linux 往**已存在的** `~/.profile` / `~/.bashrc` / `~/.zshrc` 追加标记块，并在 `~/.local/bin` 建符号链接兜底。
  - **只发布 `dsh` 这一个名字**：内置 Node / pnpm 绝不进 PATH（用户的 `node` 仍是用户自己的）。
  - **开关默认开**（`update-settings.json` 的 `cliOnPath`，`!== false`）；关闭即完整回滚（移除 PATH 条目 / 剥离标记块 / 删符号链接 / 删 shim），并且**只有全部成功**才删 shim 与备份文件，任一步失败就全部保留供恢复。
  - **验证状态**：Windows 真机已验证（`npm run test:e2e:cli-path`，覆盖 **写入 / 关闭回滚 / 幂等 / 三档门禁** 四条链路）；Linux 只在 WSL 里用临时 HOME 验证过；**macOS 分支未在真机验证**，只有单元测试覆盖。
  - **卸载清理（仅 Windows NSIS 安装版）**：卸载桌面端时，NSIS 卸载钩子（`build/installer.nsh` 的 `customUnInstall` + 自包含的 `build/dsh-cli-path-uninstall.ps1`）会自动清掉用户 PATH 里的 shim 条目、`<userData>/bin` 下的启动器，以及备份 / state 文件。
    - **升级一律跳过**：覆盖安装时 electron-builder 会用带 `--updated` 的旧卸载器，钩子此时只打印一行、什么都不动——不会把用户的 `dsh` 撤掉。
    - **读不到就不改**：PATH 读失败、注册表类型异常、或写回后回读不一致时，脚本什么都不改并退出（宁可留下残留，也不损坏用户的 PATH）。只有能证明 PATH 条目已消失，才会去删 shim 与备份 / state。
    - **portable / macOS / Linux 没有卸载器**，那三处的残留仍需手动清理（关掉设置里的开关，或按文档手工删除）。
    - **不删用户数据**：`<userData>\dsh`（托管核心）等仍由卸载器的 `--delete-app-data` 决定。
    - **验证状态**：Windows 真机 `npm run test:e2e:uninstall-cli-path` 63 条断言全过——用同一份 `build/installer.nsh` 编出的最小安装器**真装真卸**（写入 / 幂等 / 升级跳过 / 应用数据已删），再直接调脚本验全部拒绝分支；真实 `dist:win` 在 `-WX` 下两遍 makensis 编译通过，卸载器内嵌脚本与仓库文件 SHA-256 一致。未在装有真实应用的机器上跑过真实安装包的卸载。
  - **对 DSH 自身的影响**：核心子进程的 PATH 也会前置 shim 目录，DSH 里的 agent / MCP 子进程立即可用 `dsh`；核心保持 100% 原始，未打任何补丁。
  - **实现过程中修掉的五个坑**：
    - **开发模式（`npm start`）连 shim 都不写**：dev 与打包版**共用同一个 `<userData>`**（Electron 两者都由 `productName` 推出），用 dev 路径覆盖已安装应用发布的启动器，会把用户的 `dsh` 悄悄指到源码检出里的 `build/node`。
    - **门禁拦下"移除"时什么都不动**：原先还会删掉 shim，于是 PATH 里留下一条指向空目录的**悬空条目**（PATH / rc / shim / 备份现在一律保持原样）。
    - **读 Windows PATH 改为列整个 `HKCU\Environment` 键**：原来的 `reg query … /v Path` 对"值不存在"和"读取失败"都退出 1，分不清二者；一旦把读取失败当成"用户没有 PATH"，就会把用户的 PATH 整个替换成只剩 shim 目录。现在读取失败或类型异常一律**拒绝写入 / 拒绝移除**。
    - **rc 里的未闭合标记块原样保留**：`RC_BEGIN` 之后没有 `RC_END` 的文件（误粘贴 / 写了一半）不再被整段清空，跳过并保留记录以便重试。
    - **回滚只成功一半时不删 shim**：注册表写回失败或某个 rc 文件剥离失败时，PATH / rc 仍然指着 shim 目录——此时删掉 shim 会让 `dsh` 失效却还留着条目。现在 shim、备份、state 一律保留到下次重试。

## [1.10.11] - 2026-11-04

### 修复

- **适配 DSH 0.2.2-rc.1 设置导航图标，去掉「核心 / 桌面版」菜单行上重复的核心齿轮**：新版核心把导航图标包进 `span.navIcon`，旧的 `button > svg:first-child` 隐藏规则不再命中；同时核心正式提供 `settings.section.icon` 扩展槽。桌面插件改为按 `dsh-desktop-core` / `dsh-desktop-shell` 注册原生 React 图标，直接替换核心回退齿轮，并沿用核心下发的 16px 尺寸与 `currentColor` 颜色。旧核心继续使用 MutationObserver + CSS mask 回退；新槽接管前先停用并清理回退观察器，避免两套图标实现叠加。新增 `scripts/test-settings-nav-icons.js` 并并入 `npm test`，锁定 id 配对、尺寸/颜色、旧核心回退与新槽交接顺序。

## [1.10.10] - 2026-10-29

### 变更

- **内置 Node 运行时升级 v24.19.0 → v24.22.1（当前官方最新 LTS）**：`scripts/fetch-node.js`
  默认版本更新，AGENTS.md / docs/agents/install-and-update.md §1b 文档同步。fetch-node 的
  `.version` 标记校验保证旧缓存（24.19.0）会被自动清掉重下，不会混进新安装包。

## [1.10.9] - 2026-10-27

### 修复

- **v1.10.8 修复后仍残余的两条错误状态源（切换会话后当前会话的右侧栏展开按钮消失 / 插件 client 重建后窗口控件模式冻结在首帧）**。真实现场取证（保留现场、未刷新，Electron 临时 inspector + 全 DPI 原生捕获）确认 1.10.8 的 108px 常量与标记同源方案本身几何正常（右栏收起按钮右缘 1398、金刚键左缘 1412，间隙 14px），错乱来自另外两条独立缺陷：
  - **① 版本信号通知死路**：`placementStore.setVersion()` 先写 `versionModern` 再调 DOM 兜底通知，而该通知一见版本已到位就早退——权威版本到达后**从不通知订阅者**。首帧若按 DOM 兜底判定（如干净首帧 = LEGACY），之后即使桥报来 0.1.5+ 版本，placement 也永久冻结，控件模式与避让规则全部错误。修法：拆出独立 `publish()`；`setVersion()` 直接发布版本结果（MODERN→LEGACY 方向同样生效），DOM 兜底通知保留原早退（省掉版本落定后的无效全文档扫描）。
  - **② 右栏状态标记被隐藏会话钉死**：`<html data-dsh-desktop-rightbar-open>` 原由文档级 `querySelector("[data-sidebar-right-open]")` 推导，而核心会**保留其他会话的右栏子树**（`hidden` 但仍带 open 属性）——现场实测文档中同时存在两个 open 面板、其一属于隐藏会话。切到右栏收起的会话后，隐藏面板让标记恒为真，当前会话的头部展开按钮被 `display:none` 持续隐藏（2 秒轮询只是反复算出同一个错误结果）。修法：只统计**可见**的 open 面板（`closest('[hidden], [aria-hidden="true"]') === null`，与核心 `visibleSidebarPane` 同口径）；观察器同时监听 `data-sidebar-right-open` / `hidden` / `aria-hidden`，会话切换立即生效，2s 轮询仅兜底插入前赋值。
  - 两条修复均不触碰 1.10.8 的 108px CSS 常量、80px 头部避让与标记清理逻辑。

### 内部

- **新增 `scripts/test-placement-rightbar.js` 行为守卫（已并入 `npm test`）**：从 `client.js` 逐字抽取生产函数（`PLACEMENT` / `isModernVersion` / `createPlacementStore` / `hasVisibleRightbarOpen`）配微型 DOM double 真执行——实现缺失或仍是旧语义都会明确 FAIL，不是拿副本测副本。54 条断言覆盖：版本到达必须切换且恰好通知一次、重复/无效版本不重复通知也不撤销已生效值、DOM 兜底不污染权威值（双向）、可见性语义（仅隐藏 / 仅 aria-hidden / 混合 / 隐藏祖先 / `aria-hidden="false"` / closest 抛错上抛）、观察器过滤器三属性齐全。变异验证：把三组旧实现改回去分别 15 / 2 / 6 条断言翻红，门禁非绿摆设。
- **隔离真机动态几何验证**：临时 DSH_HOME + 独立端口起真实核心（0.2.1-rc.3），加载本仓库插件产物，无头 Edge + CDP 驱动完整动态链——隐藏 open 面板不置标记（座位保持 28×28 / margin-right 80px）、取消隐藏立即置标记并 `display:none`（矩形归零）、再次隐藏后座位与 80px 几何恢复、金刚键组全程唯一。
- **`eslint.config.js` 补齐 Node `.mjs` 脚本的全局声明**：`scripts/**/*.mjs` 此前落在 node globals 之外（`WebSocket` 也缺失），全量 `npm run lint` 恢复零报错。

## [1.10.8] - 2026-10-24

### 修复

- **金刚键导致部分 UI 错乱（电脑息屏恢复后 / 插件 client 刷新后发作，按 Ctrl+R 刷新才恢复）**：金刚键小组件本身一直画得对（固定 `top:10px; right:8px`，组宽 92px），错乱来自它**宣称「右上角被占」的方式**——这件事被拆成了三份互不相干的状态：① 小组件 DOM（React 渲染）；② `<html data-dsh-desktop-corner>` 在场标记（effect 设置，**从不清理**）；③ `--dsh-desktop-controls-clear` 占位宽度（`sync()` **JS 实测**小组件宽度后写进 `<html>` 的**内联 style**，而插件的 `apply()` cleanup 会 `removeProperty` 掉它）。②③ 因此能互相打架，且坏状态**只有整页刷新（Ctrl+R）才能复位**——正是本次报障的现象。两种坏法各有一种典型症状：
  - **占位宽度一丢失** → 核心侧避让规则退化成 `calc(var(--dsh-desktop-controls-clear, 0px) - var(--detail-gutter, 0px))` = `calc(0px − 24px)` = **负外边距**，把核心自己的按钮**往右推进**金刚键带。实测量到：右栏打开时，「收起」按钮的 `margin-right` 从 108px 掉到 0px，位置 x=1504→1612，与金刚键组（x∈[1546,1638]）**重叠 26px**——按钮被浮层盖住、点击被吃掉（与 v1.10.7 修的那处重叠同源，但触发条件不同：那次是核心自己的留白算错，这次是壳的占位变量丢了）。
  - **标记一泄漏** → 核心为一个**已经不在屏幕上**的小组件继续让路：会话头部 corner 座位永久留着 80px 空洞（那条 80px 常量规则原本没带标记限定），详情操作组被无谓地推走 84px。
  - 修法（把状态收敛到**一个真源**，让坏状态结构上不可能）：占位宽度改为**样式表常量** `[data-dsh-desktop][data-dsh-desktop-corner]{--dsh-desktop-controls-clear:108px}`——它与「金刚键在场」标记**同源**，二者不可能再不一致，也没有 JS 变量会丢；标记**随小组件一起摘除**（`WindowControls` 的 effect cleanup + `apply()` 的 cleanup 各一次，fiber 死在 React 卸载之前也覆盖到）；避让公式再包一层 `max(0px, …)`——万一变量缺失或为 0，**退化成「不避让」**（按钮组回到核心自己的位置）而不是「往右撞进金刚键」；头部 corner 座位的 80px 规则补上 `[data-dsh-desktop-corner]` 限定，没有金刚键时**不留空洞**。
  - 实测对照（Edge 无头 + CDP 复现台，右栏打开态量几何）：修复前 cleanup 后重叠 **26px**；修复后同一步骤重叠 **0px**、按钮位置不变（x=1504..1532，`margin-right:108px`）。标记撤掉后头部座位外边距从 80px 回到核心自己的 -16px（停止让路）。

### 内部

- **新增 `scripts/repro-corner-hmr.mjs` 真机复现台（`npm run repro:corner`）**：Edge 无头 + CDP，注入一个**仿真 preload 桥**（`window.dshDesktop`，字段与 `preload.js` 对齐）让桌面壳的客户端插件在普通浏览器里真渲染出金刚键，然后量几何 / 截图。场景：`stale`（模拟插件 cleanup 后的半死状态，直接量出与金刚键组的**重叠像素**）、`rebuild`（touch 插件 `client.js` → 核心的 HMR watch stat 到 mtime 变化 → 广播 `rebuilt` 帧 → 浏览器端拆掉重建该 client 模块）、`offline`（CDP 断网再恢复 = 息屏后 SSE 重连）、`openbar`（右栏开关）。配套 `scripts/repro-plugin-lifecycle.mjs`（`npm run repro:plugin-lifecycle`）给 profile 里的插件副本插桩，把 `apply()` 的进入/退出、`WindowControls` 挂载、占位测量值打到 `window.console`——核心的 `ctx.logger` 在渲染进程里**不可见**，只能这样取证。

- **`scripts/test-corner-avoidance.js` 补四条新不变量**（已并入 `npm test`）：① 占位宽度**不得**由 JS `setProperty` 发布（可丢失的值不能进避让公式）；② 标记必须带 cleanup（与小组件同生共死）；③ 避让规则**永不为负**（`max(0px, …)`，变量缺失时退化为 0 而非负外边距）；④ 头部 80px 规则必须带 `[data-dsh-desktop-corner]` 限定。AGENTS.md §4 与 [docs/agents/desktop-ui.md](docs/agents/desktop-ui.md) §4 同步补上这条红线与完整推导。

## [1.10.7] - 2026-10-20

### 修复

- **金刚键与「自动化任务」详情页右上角按钮重叠（按钮被盖住、点不到）**：DSH 的「自动化任务」管理插件（`@deepseek-ai/dsh-client-ui-schedule`）把任务管理整页注册在核心 `main` 槽，**右半边的详情面板就是那个编辑页**（面板里的「运行时间 / 重复 / 日期 / 时间 / 时区」几行即是改时间的地方），它顶栏右上角那排操作按钮（关联会话 / 更多 / 关闭）落在 x∈[W−100, W−16]、y∈[8,36] —— 与桌面壳的金刚键固定浮层（x∈[W−100, W−8]、y∈[10,38]，z-index 顶格）**完全重叠**：按钮被浮层盖住，点击也被浮层吃掉（看上去像两个「更多/关闭」叠在一起）。修法沿用右栏 chrome 那把尺子：把操作组整体左移 `margin-right: calc(var(--dsh-desktop-controls-clear) - var(--detail-gutter))`，`--dsh-desktop-controls-clear` 是壳实测发布的值（金刚键组 92 + 窗口内缩 8 + 间隙 8 = 108px），减掉核心自己的详情留白后**两端相消**，按钮组右缘恒为 W−108（金刚键左缘再往左 8px），核心改留白（24→20→16）只会让间隙变宽、永不相撞。选择器只认插件的**稳定 data 属性** `data-detail-tab`（`:has(> [data-detail-tab]) + :last-child`，核心的哈希类名 `t-XoWW_*` 变了也不受影响），并三重限定作用域：`[data-slot="main"]`（右栏抽屉里是同一个组件，但它排在 38px 高的 dock 条之下，与金刚键本就不重叠，**不该被推**）、`[data-rightbar-collapsed]`（右栏文件浏览器开着时中心列右缘不到窗口右缘，本来就不撞）、新增的 MODERN 模式标记 `[data-dsh-desktop-corner]`（LEGACY 模式不发布 clearance、不触发）。另经实机测量排除两处**原有**避让机制均已生效：右栏抽屉自己的全屏/收起按钮（被 `--dsh-desktop-controls-clear` 推开）、会话头部 corner 座位（常量 80px 让位 / 右栏打开时整条隐藏）——注入桌面壳真实 CSS 后扫描冲突带（W−100…W−8 × 10…38），每种可达状态下该带内只剩金刚键自己。

### 内部

- **新增 `scripts/test-corner-avoidance.js` 并并入 `npm test`**：把这次的几何常量钉死——金刚键度量（28px 盒 / 4px 间隙 / 8px 内缩 / 10px 顶距 → 组宽 92px）、clear 的 108px 推导、避让规则的形状（`clear − gutter`、`:has(> [data-detail-tab]) + :last-child`、三重作用域）与「留白相消后按钮组右缘 ≤ 金刚键左缘 − 8px」的不等式，避免以后改动其中任一常量而静默恢复重叠。AGENTS.md §4 与 [docs/agents/desktop-ui.md](docs/agents/desktop-ui.md) §4 同步补上这条红线与完整推导。

- **同批修掉 v1.10.7 自己的 Linux 发布失败（CI）**：v1.10.7 首次发版时 Linux job 挂在 rpm 目标上（`rpmbuild failed (exit code 1)`），AppImage 与 deb **都已打好**，整个 job 却红 → `release` job 被跳过 → **Release 根本没发出去**（Windows/macOS 也白跑）。根因不在我们的代码：**2026-10-19 GitHub 把 `ubuntu-latest` 换成 26.04 镜像，其 rpm 6.0.1 忽略 electron-builder 内置 fpm 1.9.3 的 `--define buildroot <dir>`**（rpm 4.20+ 改从 `%{_builddir}/<name>-<version>-build/BUILDROOT` 取文件）→ rpm 包里每个文件都是 "File not found" → rpmbuild exit 1。修法两条：① Linux job 固定 `runs-on: ubuntu-24.04`（rpm 4.18.2；v1.10.6 的 `.rpm` 正是在它上面产出的），**勿跟随 `ubuntu-latest`**；② rpm 目标拆成独立 step 且 `continue-on-error: true`——**一种格式绝不能阻断整个发布**，artifact 上传配 `if-no-files-found: ignore`。AGENTS.md §11 与 [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §11 同步补上这条红线。

## [1.10.6] - 2026-10-01

### 修复

- **「重启核心」快捷键 macOS：⌘⇧R → ⌃⌥⇧R（Windows/Linux 仍为 Ctrl+Alt+Shift+R）**：1.10.5 改的 `⌘⇧R` 与壳自带的「强制重新加载」撞车——`⌘⇧R` 正是 Electron 给 `{ role: "forceReload" }` 的默认加速键，而该 role 就在 `buildMenu()` 的视图菜单里（`main.js`），与新注册的「重新启动 DSH」同处一个应用菜单模板。上次漏掉的原因：结论「全树扫描不存在 `primary+shift+KeyR` 绑定」只扫描了 DSH 核心的 node_modules 树，而 **Electron `role` 加速键是原生命令层注册的，DSH 的 `dsh-client-shortcuts/lib/protocol.js` 完全感知不到**——该结论对核心成立、对壳不成立。新键 ⌃⌥⇧R 同样是三修饰键（`protocol.js` L200 对 windows/macos 的 `modifiers.length >= 3` 直接放行，DSH 与浏览器/系统都够不着），但**解决了 ⌘⌥⇧R 真正难受的根因**：不是"三个修饰键"本身，而是 **⌘ 与 ⇧ 同在右手小指、必须叠键或换手**；⌃⌥⇧R 是 ⌃左小指 / ⌥左拇指 / ⇧右小指 / R左食指，两只手零叠键，且修饰键名字与 Windows 端逐字一致。同时避开 L221 在 mac 上保留的两个族：`⌥` 不带 `⌘`（重音死键命名空间）与 `⌃`+`⌘`。`core.shortcut.mac` 的 zh/en 两条文案（`locales.js` + `client.js` 内嵌副本，共四处）改为 ⌃⌥⇧R，`core.shortcut.win` 两条不动。`restartDSH()` 链路、菜单结构、托盘行为均无变化。

### 内部

- **新增 `scripts/test-shortcut-collisions.js` 并并入 `npm test`**：把这次事故的根因（方法论漏洞）固化成 CI 守卫——解析 `main.js` 取出 `restartCoreAccelerator()` 的两个平台取值，与「所有显式 `accelerator:` 字面量」+「所有在用 Electron `role` 的**默认**加速键」逐平台求交集，并校验 ≥3 修饰键、`protocol.js` L221 保留族、DSH web 双修饰键生成空间。role 可以不写 `accelerator` 仍自带一个默认键，这正是 role 不可见、扫描扫不到的成因。脚本内含一条自证断言，证明它确实能抓到 v1.10.5 那个 `⌘⇧R`，避免守卫本身空转。`scripts/test-locales.js` 另加四条字面量断言，把 win/mac 快捷键提示钉死（该提示已错过两次，不该再靠人眼同步三处副本）。

## [1.10.5] - 2026-09-30

### 变更

- **「重启核心」快捷键 macOS 特例：⌘⌥⇧R → ⌘⇧R（Windows/Linux 仍为 Ctrl+Alt+Shift+R）**：MacBook 上三修饰键是要小指+无名指+食指同时按住别扭姿势，纯属手势负担，且两端本就不该用同一个键。改前把 DSH 侧的占用查了个遍（这次不靠推测）：`dsh-client-shortcuts` 在本壳里跑的是 **web** runtime——我们的 preload 不暴露 `keyboard` 桥，`client.js:1859` 的 `runtime === "desktop"` 分支会抛 "Desktop keyboard bridge unavailable"，所以它必然落到 web 变体；全树扫描 `KeyR` 只找到**一条**真正的快捷键声明（`dsh-client-ui-sidebar-right/lib/client.js:275`，右栏 refresh = `primary+KeyR` / `primary+alt+KeyR`，其余 6 处命中是终端区裸 Ctrl+R 的放行规则、LuckySheet 表格键、xterm 枚举表），即 mac 上 `⌘R`（我们自己的刷新）与 `⌘⌥R`（DSH web 刷新）占着前两格，**不存在任何 `primary+shift+KeyR` 绑定**，且 `protocol.js:109` 明确放行 `primary`+`shift` 两修饰键。反过来 Windows/Linux 的三修饰键是真不能动：Ctrl+Alt+R 正是 DSH 的 web refresh、Ctrl+Shift+R 是 Chromium 硬刷新，只有 `modifiers.length >= 3` 那条一律放行的规则能给出第三个空位。实现上两处注册点（app 菜单注册 + 托盘展示）收敛到同一个 `restartCoreAccelerator()`，不再各写一份字面量；设置页说明文案 `core.shortcut.mac` 的 zh/en 两条改为 ⌘⇧R，Windows 两条不动。`restartDSH()` 链路、菜单结构、托盘行为均无变化。

## [1.10.4] - 2026-09-29

### 修复

- **侧栏左下角更新徽章"点了没反应 + 能反复点"（更新全局单任务）**：两条独立根因——① 徽章**没有任何运行中状态**：鲸港自更新的进度只经 `dsh:shellDownloadProgress` 推给设置页桌面版分区，那是侧栏徽章唯一看不到的地方，点击的返回值被 `.catch(() => {})` 吞掉，屏幕上一个字都不变；② `dsh:downloadShellUpdate` **根本没有并发保护**（核心更新有自己的 `installInProgress`，壳自更新一把都没有），第二次点击会对同一个 temp 路径再起一条完整下载，两条完成回调各拉一次安装器。修复：主进程新增**全局单更新任务状态机 `updateTask`**（核心安装与鲸港自更新共用一把锁——两条链都要替换运行中的应用文件，本就不可能并行），`setUpdateTask()` 是唯一写入口（开任务/推进阶段/收尾都在这里广播，纯进度按 400ms 节流、阶段切换立即推），`pushUpdateState()` 把它连同 kind/phase/percent 推给渲染端；`sendShellProgress()` 成为壳下载进度的唯一漏斗并顺带驱动该状态；`dsh:installUpdate`/`dsh:downloadShellUpdate` 忙时回 `{busy:true}`（**不再静默 resolve 成功形状的失败**）；`updateDSH` 守卫扩为 `installInProgress || updateTaskBusy()`。渲染端徽章改三态：idle（保留两次点击防误触）/ **busy（disabled 状态徽章 + 细进度条，文案按「检查中…/下载中 N%/正在校验安装包…/已下载，正在启动安装程序…」切换，判定放在 autoUpdate 早退之前——运行中的任务没有静默这一说）**/ failed（「更新失败，点击重试」，单击即可重试，tooltip 带失败原因）；设置页两个下载按钮同步置灰。拉起安装器后状态保留 30s 再清零，避免秒内二次点击再拉一个安装器。新增 5 组 i18n key（zh-CN/en-US 同步进 `locales.js` + `client.js` 内嵌副本，`scripts/test-locales.js` 加 20 条断言）。机制详解见 [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §9e。

## [1.10.3] - 2026-09-26

### 变更

- **「重启核心」快捷键 Ctrl+Alt+R → Ctrl+Alt+Shift+R（macOS ⌘⌥⇧R）**：DSH 0.1.7 引入客户端快捷键系统（`dsh-client-shortcuts`），其默认键位规则把 `Ctrl+Alt+X` 系划为默认规划区——desktop 下 Ctrl+Alt+B（右栏开关）/Ctrl+Alt+O（打开本地）/Ctrl+Alt+Enter（全屏，fixed）已占用，web 下 Ctrl+Alt+T/P/O/B 更多，按规则"不含 Alt 的默认键位使用 Mod+Alt"，后续 R 系命令（刷新/重载类）落进 Ctrl+Alt+R 只是时间问题。壳的重启快捷键与该规划区冲突后让路：app 菜单（真正注册处）、托盘菜单展示项、设置页快捷键说明文案（zh/en × win/mac 四条，`locales.js` + `client.js` 内嵌副本同步）统一改为三修饰键 **Ctrl+Alt+Shift+R**——保留 R 的 Restart 语义，DSH 默认键位规则最高只到双修饰键、不会生成三修饰组合，浏览器/系统也无占用，彻底跳出冲突区。纯展示层变更：`restartDSH()` 链路、菜单结构、托盘行为均不动。

## [1.10.2] - 2026-09-21

### 修复

- **右栏展开后会话头部残留 88px 死区（金刚键双重避让）**：0.1.5+ 现行方案假设「右栏打开 → 头部 corner 座位 `:empty` 自动隐藏」，但核心槽位 outlet 恒留一个 `display:contents` 锚点 div（`<div data-slot="conversation.session.header.corner">`）作为子节点——即使 ExpandButton 在展开态渲染 null——`:empty` 永不命中，核心的 `:empty{display:none}` 与「margin-right:80px 规则随之失效」的设计前提一并落空：展开后空 corner 仍以 `margin-left:8 + margin-right:80` 占位，头部右缘留出 88px 死区（此时金刚键小组件落在面板上方、面板自带的全屏/收起按钮已由 `--dsh-desktop-controls-clear` 正确避让，头部这份避让纯属多余）。修复：apply() 新增一个 attributeFilter MutationObserver（+2s 轮询兜底面板重挂载），把面板的 `data-sidebar-right-open` 状态镜像为 `<html data-dsh-desktop-rightbar-open>` 标记，CSS `[data-dsh-desktop][data-dsh-desktop-rightbar-open] [data-conversation-header-corner]{display:none}` 按标记整条隐藏——**刻意不用 `:has()` 探测 corner 内容**：Chromium 跨 `display:contents` 锚点的 `:has()` 失效重算不可靠，实测会把收起态的展开按钮一并误藏（本次经会话内动态插件两态实测验证：展开态 corner 完全脱离布局、收起态按钮正常显示）。LEGACY（≤0.1.4）无该 DOM 属性、结构性不受影响；普通浏览器无 `data-dsh-desktop` 标记同样不受影响。

## [1.10.1] - 2026-09-18

### 变更

- **核心启动链提速（spawn 前 shell 侧开销 ~54ms，此前实测 184–796ms）**：① `dshRuntime()` 不再为选运行时同步 spawn `node.exe --version`——改为读 fetch-node.js 早就写在二进制旁的 `.version` 标记（缺失/解析失败才回退 execFileSync 探测），并把解析结果进程级记忆化（内置 node 只随壳更新变化、override env 启动即固定）；② 重启链杀核后的首次端口复查立即执行（killDSH 已等死透 + settle 窗，原来的盲等 400ms 前摇是纯延迟）；③ `killDSH` 的 400ms settle 从 `syncSleep` 改为异步定时器——原实现每次重启/退出都把主线程硬冻结 400ms（窗口拖动/托盘/启动页全卡）。新增启动耗时日志 `core ready in N ms (spawn → URL)`，以后启动变慢可直接从日志归因（壳准备 vs 核心自身启动）。真机验证（隔离环境 + E2E_RESTARTS 钩子）：冷启动 spawn 后 4377ms 就绪，完整重启链 4.76s。

### 修复

- **`log()` 的 stdout EPIPE 崩溃风暴**：stdout 是管道且读取方先退出时（dev 管道、CI 采集器、后台任务托管），EPIPE 从流上**异步**抛出 → uncaughtException → 处理器自己又 `console.log` → 再抛 EPIPE → 无限递归，实测日志以 ~30MB/s 膨胀。修复：进程启动时给 `process.stdout/stderr` 挂空 `error` 监听吞掉流级错误 + `console.log` 本体包 try/catch（同步抛的边角）；文件日志是唯一权威落点，console 损失永远不许拖垮主进程。
- **build-installers 发布 job 的 401 Bad credentials（v1.10.0 发布事故）**：`release` job 的三个 gh CLI 步骤用 `secrets.GH_TOKEN`（个人 PAT）调 GitHub API——该 secret 未配置/失效时 gh 直接报 `401 Unauthorized: Bad credentials`，Release 发不出去（4 个构建 job 全部成功、产物已上传，唯独最后一步发布失败）。工作流顶部本就有 `permissions: contents: write`，内置 `GITHUB_TOKEN` 的权限完全覆盖「创建/编辑 Release + 上传资产」，改为 `secrets.GITHUB_TOKEN` 后不再依赖任何仓库 secret，这类失败从根上消失。`release-whaleharbor-promo.yml` 此前已用 `GH_TOKEN || GITHUB_TOKEN` 兜底，本次对齐。
- **build-installers 资产校验的空间→点号误判（v1.10.0 发布事故续）**：GitHub 上传资产时把文件名空格规范成点号（`DeepSeek Harness Desktop Setup 1.10.0.exe` → `DeepSeek.Harness.Desktop.Setup.1.10.0.exe`），verify 步骤按原始名精确比对永远匹配不上，8 个资产明明全在 Release 上却 5 次重试后判失败。改为双侧归一化（小写 + 空格→点）后比较。

## [1.10.0] - 2026-09-18

### 新增

- **splash + 设置页 + 托盘/菜单 i18n（AGENTS §6c）**：新增纯函数模块 `locales.js`（zh-CN / en-US 两套词典 + `t()` / `detectLocale()`），壳级用户可见字符串走单一来源。`splash.html` 与 `dsh-desktop-plugin/client.js` 各内嵌一份同源副本，新增 `scripts/check-i18n-sync.js` 守卫两份副本与源端的逐 key 漂移（漏改任一份 CI 立刻红）。`main.js` 的托盘菜单 / 应用菜单 / 启动错误面板按钮（按「已知中文 label → 词典 key」反查表翻译，自定义 label 原样保留）也走同一套词典。`DSH_DESKTOP_LOCALE` 环境变量可覆盖系统 locale（`detectLocale` 做主子标签映射，`en-GB` → `en-US` 而不是粗暴回落中文）；`getThemeSync` 同步返回 `locale`，splash 首帧前消费避免主题 + 语言双闪烁，client 插件 slot 注册 label 也用它同步解析（`<html lang>` 异步就绪前唯一可靠的同步信号）。范围说明（如实）：错误面板的 message/detail 正文与 LEGACY 路径（≤0.1.4 核心的 Session log 胶囊，§4 冻结）本期保持中文，后续批次补。
- **电池友好模式（AGENTS §6d）**：新增纯函数模块 `powerplan.js`（`decidePowerPlan()` + `formatPowerHint()`），核心是「未插电且电量 < 20%」自动降级（auto / lowpower / off 三档位，设置 → 桌面版可选）。**电量来源是 renderer 上报而非主进程**——对照 `electron.d.ts` 验证：主进程 `powerMonitor` 只有 `isOnBatteryPower()` + `on-battery` / `on-ac` 事件，**没有任何电量 API**（草稿曾调用不存在的 `getBatteryLevel`/`isOnBattery`/`battery-changed`，auto 模式静默失效，review 阶段实测抓出并重写）。现在 splash 启动即上报一次、DSH 长驻页面订阅 `chargingchange`/`levelchange` 持续上报（Chromium Battery Status API，`file://` 与 `127.0.0.1` 均为安全上下文），经新 IPC `dsh:batteryReport`（边界校验：非法形状丢弃、电量钳制 0–100）进主进程缓存；未上报前安全默认 normal，绝不误降级。判定结果两条路径广播：① `pushUpdateState().powerPlan` 给 renderer（设置页「当前：低功耗（12%）」提示，电量未知时用短标签「低功耗」、绝不出现 `?%` 占位符）+ 托盘 tooltip ⚡ 标记；② `DSH_DESKTOP_POWER_PLAN` 环境变量给 spawn 出去的 DSH 核心（whpromo 等下游插件启动期读 env 决定是否拉长心跳轮询——本期只发信号，whpromo 实际代码在其独立仓库独立发版）。`powerMonitor` 事件 + 30s 兜底轮询（`unref` 不阻塞退出）驱动重判。
- **新增真机 e2e `npm run test:e2e:i18n-power`**（`scripts/e2e-i18n-powerplan.js`）：隔离 USER_DATA/HOME/PORT + junction 复用真实托管安装，两阶段断言——种子 `powerSaveMode=lowpower` 后日志出现 `power-plan normal → lowpower` 且 spawn env 携带 `DSH_DESKTOP_POWER_PLAN=lowpower`；`DSH_DESKTOP_LOCALE=en-US` 下 `ui locale: en-US`；两阶段核心带 token URL 健康启动且日志无 uncaughtException。开发过程中的教训已写进脚本注释：漏传 `DSH_DESKTOP_USER_DATA` 会让 shell 撞用户真实单实例锁静默退出、隔离日志永远为空。

### 变更

- **`update-settings.json` 新增 `powerSaveMode: "auto"|"lowpower"|"off"`**（默认 `"auto"`）；沿用既有 `readSettings()` / `pushUpdateState()` / IPC 三件套（新增 `dsh:setPowerSaveMode` + `dshDesktop.setPowerSaveMode`）；无效值在 read 端 fall back 到 `auto`，永不拒绝。
- **electron-builder `build.files` 白名单**加 `locales.js` + `powerplan.js`（与既有 `core-version.js` / `shell-asset.js` / `settings-json.js` / `plugin-recovery.js` / `url-extract.js` 同列），打包版不出现「Cannot find module」回归。
- **测试链加 2 个新单测 + 1 个守卫**：`scripts/test-locales.js`（约 40 个 t/detectLocale/词典完整性断言，含「splash 引用的 key 必须存在」）、`scripts/test-powerplan.js`（约 26 个 decidePowerPlan + formatPowerHint 断言，含无电量短标签分支）、`scripts/check-i18n-sync.js`，全部并入 `npm test`。

## [1.9.5] - 2026-09-18

### 修复

- **主进程启动 60 秒后崩溃面板（1.9.4 回归，严重）**：新增的壳更新后台检查定时器触发了 `queryShellLatest` 的潜伏 bug——`User-Agent` 使用了含中文的显示品牌「鲸港 WhaleHarbor」，而 HTTP 头不允许非 latin1 字符，`https.get` 同步抛 `ERR_INVALID_CHAR` → uncaughtException → 错误面板。该 bug 实际自 v1.7.0 品牌更名起就存在：此前只在设置页手动「检查更新」时触发、被 `.catch` 吞成"检查失败"——壳自更新检查自那时起一直是坏的。修复：新增 ASCII-only 的 `SHELL_UA`（`WhaleHarbor/<version>`）替换两处 HTTP 头；后台检查路径整体加防御性 catch（定时器驱动的路径永远不允许触发崩溃面板）。
- **e2e 回归护航加码**：recovery e2e 通过后保持实例存活 75 秒，断言 60 秒静默检查定时器窗口内日志无 uncaughtException/unhandledRejection（本轮修复的直接回归覆盖）。

## [1.9.4] - 2026-09-17

### 修复

- **`prepareDesktopPlugin` 改用 asar 安全的 `copyDirRecursive`**：原逐文件平铺拷贝在插件目录出现任何子目录时（打包版源在 asar 内）会抛 EISDIR → 整个 patch 静默不生成、窗口控制条降级为兜底条。
- **splash 三处**：无桥打开时标题条窗口按钮现在也接线（close 降级 `window.close()`，frameless 窗口不再有"点不动的关闭键"）；错误面板出现时隐藏过期进度条（残留的"已下载 84%"在失败信息下如同撒谎）；状态红字判定补充英文关键词（EADDR/EACCES/EPERM/ENOENT/timeout/failed 等裸错误不再漏标红）。
- **dsh-desktop-plugin `rpc()` 加 10s AbortController 超时**：桥挂死不再无限悬挂 register 重试链与通知；`DSH_DESKTOP_NOTIFY_PORT` 缺失时的固定端口回退不再静默（每次落回 401 都一无所得，现在启动时明确告警）。
- **whaleharbor-promo `findBrowser` 改异步 `execFile`**：原 `execFileSync` 探测跑在 DSH 核心进程内，`/open-app` 触发时可阻塞事件循环数十至数百 ms。
- **浮窗拖拽 IPC 按 rAF 合并**：mousemove 逐事件发送在高刷屏上一秒 120+ 次跨进程往返，现每帧至多一次、mouseup 时冲正最终位移。
- **e2e-plugin-recovery 就绪门禁修复（测试脚本腐化）**：脚本写在 0.1.1-rc.2 无 token 认证时代，裸 `GET /` 就绪探测在 core ≥0.1.2-rc.1（token 认证）上永远 401、门禁永不通过——改用壳日志 `detected URL` 的完整带 token URL 探测，老核心裸 URL 回退兼容。真机回归（0.1.5-rc.2）：recovery/notice 标记 + 双删断言 + E2E RESULT: PASS。

### 变更

- **客户端插件 `useUpdateState` 收敛为页面级共享 store**：侧栏徽章与两个设置区此前各自注册一份 `getUpdateState` + push 监听（每页 3 份），现单份共享，初始拉取补 `.catch`（此前 IPC 失败是 unhandled rejection）；HMR/卸载时经 `ctx.effect` 释放页面级订阅。
- **品牌文案两处落点修正**（仅显示层，内部标识不变）：托盘状态通知标题、设置页「打开鲸港」提示。
- **仓库卫生**：`.gitignore` 补 `.inst-test*/`；`market-friends-pr.md` 草稿收编至 `designs/`；新增 `npm run clean`（清理根目录构建日志/tgz 与 dist 旧版本安装包，本次首清回收 ~404MB）。

- **ESLint 10 落地（warn-first）+ .editorconfig + CI lint 步骤**：flat config 按 Node/浏览器文件组分别声明全局（两个 loader 包裹的 client bundle 是浏览器代码）；`no-control-regex` 关闭（url-extract 剥 ANSI 是合法控制字符正则）、空 catch 放行（代码库带注释忽略的惯用法）、未用 catch 绑定降 warn；顺带修掉 3 处死存储与 2 处脚本小问题。CI 装 devDeps 时跳过 electron 二进制下载（省 ~120MB/次）。
- **main.js 重复逻辑归并（行为等价，真机 e2e 回归 PASS）**：新增 `taskkillTreeWin`（收敛 killDSH / killAdoptedDSH / killTree 三份 Windows taskkill 样板，含非零退出码兜底与超时 unref 语义）、`pollHttpReady`（waitForServerThenOpen 与 probeServerUp 两份 HTTP 探活统一，`req.destroy()` 无参不触发 error 的隐式契约写入文档）、`createLineFeeder`（doSpawn 与 smokeBootDSH 两份按行切分）。附带一处语义收紧：waitForServerThenOpen 轮询期间发生 quit 时中止等待（旧行为会继续轮询并可能向正在退出的应用弹超时面板/拉起页面）。
- **dshmarket 暂存跳过同版本重拷**：每次 spawn 的全量 rm+recopy（同步 IO 落在重启链上）改为版本一致即跳过；pnpm prune 删除后仍自愈重拷。
- **whpromo 轮询自适应 + 浅比较**：/state 活动期（resolving/downloading/verifying）1s、稳态 10s，快照未变不重渲染——此前每秒无条件 fetch + emit × 打开的标签页数；通知游标初始化不受浅比较影响。
- **设置页 ToggleRow 展示 helper**：六处「label + 开关」行收敛为单行调用（刻意不引入 schema 层——维持既定决策）。
- **README 漂移修复（4 处）**：运行时描述改为「内置独立 Node 24 优先、Electron 内嵌仅回退」（正文 + 工作原理图，原文与事实相反）；托盘菜单补「重启核心」与插件分区；功能表补「内置插件市场 + 插件生态」卖点；删掉"仓库已附自签证书"的失实说法（改为指出生成步骤）。
- **新增 `scripts/release.js` 一键发版**：版本校验（prerelease 感知）→ 强制 CHANGELOG 已有对应节（Release 说明来源）→ bump package.json → 自动再生 docs/index.html 离线兜底（latestVer + 中英 rel.fallback，取自 CHANGELOG 要点，HTML 转义 + 截断）→ commit + tag，不自动 push；支持 `--dry-run`。
- **更新徽章双击确认 + 鲸港自更新徽章**：核心/壳更新徽章均改为**两次点击**才执行（10s 确认窗、琥珀色确认态）——误触一击直接杀核心装更新的时代结束；鲸港自身有更新时侧栏也出徽章（中性灰样式，主进程启动 1min 后 + 每 12h 静默检查、设置页手动检查同步），点击两次下载并启动安装。
- **whaleharbor-promo 主题适配 + 失联出口**：引导卡/简版顶栏 CSS 变量化，`prefers-color-scheme: light` 出一套亮色配色（此前硬编码深色）；/state 连续 5 次失败后引导卡切「与鲸港服务失去连接 + 重试」态，不再永远停在「准备中…」。
- **LEGACY 退役标记**：client.js PLACEMENT 处立 TODO——最低支持核心升到 ≥0.1.5 时删除 SessionLogButton/44px 按钮 CSS/隐藏规则（~250 行），现行为不变（§4 红线）。

## [1.9.3] - 2026-09-17

### 修复

- **壳自更新完整性校验（供应链缺口）**：`queryShellLatest` 透传 GitHub 资产 `digest`，下载完成后 SHA-256 校验通过才允许启动安装；校验失败按该源失败处理、损坏文件删除并自动切下一源（错误文案区分"校验失败"与"网络不可达"）。`asset.name` 经 `path.basename()` 清洗后再拼 temp 路径（封镜像可控文件名的 `../` 逃逸）。此前镜像代理返回什么都直接执行——本地 whpromo 插件早有 digest 校验，壳自己反而没有。
- **安装包被杀软拦截时壳直接退出**：`launchShellInstaller` 的 `shell.openPath` 失败（AV 隔离/文件缺失）曾只记日志、随后无条件 `app.quit()`——用户看到应用消失且什么都没发生。现在失败经 `dsh:shellDownloadProgress` 回给设置页，壳保持存活；退出只发生在启动成功之后。
- **whaleharbor-promo SHA-256 校验失败死循环**：损坏文件尺寸恰好等于 total，"同尺寸跳过下载"短路会让重试反复校验同一个坏文件（错误文案还让用户"删除后重试"）。现在校验失败先把坏文件改名 `.sha256-mismatch`（失败则删除）再进错误态。
- **whaleharbor-promo 通知积压回放**：页面关闭期间积压的通知（feed 最多 50 条）会在重开页面时一次性全弹。`/state` 现在带 `notifySeq`，客户端首拉把游标 pin 到当前水位，只弹之后的新通知。
- **whaleharbor-promo 架构探测从未生效（比审查发现更深的实锤）**：`detectEnv` 的 UA-CH 回调给越界 `env` 赋值（ReferenceError 被 `.catch` 吞掉），Apple Silicon 上的架构修正从未落地、永远按 x64 下载。现在 env 由 `detectEnv` 闭包持有、探测 promise 挂 `env.archProbe`，`ensureBegin` 与之 `Promise.race`（800ms 上限），探测晚到且架构变化时重新 `/begin`（服务端在 resolving 阶段允许重选资产）。
- **whaleharbor-promo `downloadMulti` 二次回调**：成功 finish 后迟到的 res error/超时会触发下一源并二次回调（在已 end 的 HTTP 响应上 `writeHead` 抛未捕获异常）。加 settle-once 守卫。
- **托盘「有操作待确认」被 subagent 事件误清**：`approvalPending` 的清零在 `isSubagent` 过滤之前，任意 subagent 状态流转都会解除主 agent 的等待态。现在只有主 agent 自己的流转才解除；`pushTrayMenu` 另按 label 去重，subagent 高频事件不再逐条打桥 RPC。
- **核心更新无方向守卫（可静默降级）**：`updateAvailable` 与启动自动更新此前用 `latest !== installed` 字符串不等式——dist-tag 回移或从 alpha 切回 latest 会把旧版当"更新"装回去。现在统一走 `core-version.js` 的 prerelease 感知比较 `isNewer(latest, installed)`；用户在设置页显式点的安装不受挡（渠道契约不变）。
- **三处静默失败**：① 安装"成功"但定位不到核心（伪成功/杀软隔离）时 splash 永久悬挂——现在弹"未能定位可用的 DSH 核心"错误面板（可重试/退出）；② RPC 桥 5 次绑定失败只剩一行日志——现在经 `update-state` 推 `notifyBridgeOk:false`，设置页显示降级提示；③ 设置写盘失败静默——`dsh:setAutoUpdate`/`dsh:setCoreChannel` 返回态可携带 `writeError`。
- **splash 三处小修**：无桥打开时标题条按钮接线在 `if (!bridge) return` 之前（窗口按钮此前失灵）；错误面板出现时隐藏过期进度条；错误红字判定补充英文关键词。
- **whaleharbor-promo 通知轮询 `since=0`**：同"通知积压回放"条。

### 变更

- **版本比较统一**：新增 `core-version.js`（`parseCoreVersion`/`compareCoreVersions`/`isAtLeastByTriple`/`isNewer`，行为锁在 `scripts/test-core-version.js`）；main.js 四处手写版本正则（`supportsNoOpen`/`targetLineSupportsNpm`/`coreAutoMountsProfilePackages` + 更新判断）收敛到该模块，`compareVersions` 只保留给壳自身的 `v1.2.3` 标签比较。`supportsNoOpen` 现为 `compareCoreVersions(v, "0.1.0-rc.8") >= 0`，语义逐点等价（rc.8 起支持、正式版 > 一切 rc）。
- **壳自更新资产选择抽为 `shell-asset.js`**（`pickShellAsset`/`parseAssetDigest`，行为锁在 `scripts/test-shell-asset.js`）；设置 JSON 解析抽为 `settings-json.js`（BOM 剥离，行为锁在 `scripts/test-settings-json.js`）。三者均登记进 electron-builder `files` 白名单。
- **主窗口 `will-navigate` 防护**：只放行 `file:` 与 `127.0.0.1|localhost:<端口>/`（任意 path，兼容 token 同源跳转），其余 preventDefault + 记日志——preload 桥不能被注入页面带去外部源。
- **客户端插件常驻开销**：placement 的 body 级 MutationObserver 在版本信号解析成功后 disconnect（每次突变 3 个全文档 querySelector 的纯开销归零）；设置导航 sync 早退 + 跳过冗余 marker 写（流式输出期间每秒几十次全文档扫描→近零）。
- **WindowControls 测量优化**：`sync()` 改为先集中读后集中写（消除单次 sync 多次同步 reflow），全部触发源经 requestAnimationFrame 合并，侧栏节点失联时自愈重解析并迁移 ResizeObserver。测量语义与常量未动。
- **测试与 CI 从 0 到 1**：`npm test` 收拢 6 个零依赖纯 Node 测试套件；新增 `.github/workflows/ci.yml`（push/PR 触发：npm test + 全量 node --check）；build-installers/release-whaleharbor-promo 两个 workflow 补 `timeout-minutes`/`concurrency`/artifact `retention-days`；Windows 产物附带上传 `.blockmap` 与 `latest.yml`（差分更新/第二校验源预留）。
- **真机脚本去硬编码路径**：e2e-plugin-recovery / repro-restart-race / repro-plugin-failure 的 node 与核心路径改为 `DSH_DESKTOP_TEST_NODE`/`DSH_DESKTOP_TEST_MANAGED` 覆盖 + 自动探测（打包安装 / dev `build/node`）；embed-exe-icon 的 winCodeSign 缓存改为 `DSH_DESKTOP_WINCODESIGN_CACHE` 覆盖 + `%LOCALAPPDATA%` 标准位置枚举。
- **AGENTS.md 拆分**：主文件 82KB → 25KB（索引 + 红线清单，摆脱 harness 注入截断），完整机制细节移入 `docs/agents/` 四个主题文档（install-and-update / plugins-and-market / rpc-bridge / desktop-ui），主文件带显眼的文档地图。

## [1.9.2] - 2026-09-16

### 变更

- **内置插件市场 dshmarket pin 升级 1.15.0 → 1.47.0**：1.47.0 要求 `@deepseek-ai/cordis` ≥4.0.1、`@deepseek-ai/dsh-settings` ≥0.1.1-rc.2 / 0.1.2-alpha.2 / 0.1.0-rc.7（peer）——1.15.0 与最新 DSH 核心存在 peer 区间错配，装上后插件启动期即抛 peer 警告且 UI primitives 注入失败。`scripts/fetch-market-plugin.js` 默认版本与文档同步；运行时闭包随版本变化新增 `argparse`，仍在白名单内。
- **fetch-market-plugin 显式 trim 非白名单包**：npm 把 dshmarket 的 peer 链（`@deepseek-ai/cordis` → `@deepseek-ai/cosmokit` → `@deepseek-ai/schemastery` → `@standard-schema/spec`）提升到顶层，运行时由 DSH 核心目录解析（`main.js` 的 `prepareBundledMarket` 已只 stage 4 个白名单包，不拷 peer）。为避免多余 `@deepseek-ai/*` 占用 asar 体积 ~1MB 并把"第二实例"风险关到门外，`fetch-market-plugin.js` 在 flatten 后立即删除白名单外的目录。

## [1.9.1] - 2026-09-15

### 修复

- **壳「检查更新」在国内网络下误报「无法获取最新版本」**：根因是 GitHub API 直连瞬时不可达时，兜底镜像链路太弱——唯一活着的 gh-proxy.com 实测冷启动约 17s，超过代码里每源 15s 的超时（被误杀），ghproxy.net 则早已恒定 403。两处加固：
  - **移除失效镜像 ghproxy.net**：默认 `SHELL_MIRRORS` 只保留 `https://gh-proxy.com/`（仍可用 `DSH_DESKTOP_SHELL_MIRRORS` 覆盖，空串禁用镜像）。
  - **壳更新链路每源超时 15s → 30s**（`queryShellLatest` 逐源探测 + `dsh:downloadShellUpdate` 逐源下载）：社区代理慢但可用，过紧的超时会把唯一可用的兜底源误判为失败。

### 变更

- **壳自身更新链路同步多源兜底**（`main.js`）：`queryShellLatest` 从「GitHub 直连单源」改为「直连 → 各镜像前缀逐源尝试」，`dsh:downloadShellUpdate` 同样按「GitHub 直链 → 镜像」顺序逐源下载，任一源超时/非 200 自动切下一个，全部失败才报「所有下载源均失败」。

## [1.9.0] - 2026-09-14

### 变更

- **启动页（splash）全面美化**：卡片式布局（圆角 16px + 双层阴影）、品牌鲸鱼 SVG logo 带旋转光环动画、渐变标题文字、进度条 shimmer 扫光动画、全部元素 fade-in-up 入场动画、按钮 hover/active 状态反馈（缩放 + 颜色过渡）。
- **启动页深/浅主题自动适配**：读取 DSH `settings.yaml` 的 `ui-theme.preference`（system/dark/light），经 Electron `nativeTheme` + CSS 变量双主题系统切换——深色以 `#0b1120` 为基底、浅色以 `#f0f2f5` 为基底，强调色、边框、文字、错误面板全部跟随。preload 桥新增 `getThemeSync()`（同步查询，首次渲染零闪烁）与 `onThemeChange()`（实时推送）；窗口 `backgroundColor` 按主题预设，不出现错误色闪烁。
- **窗口控制按钮统一为 SVG 图标**：启动页标题栏的最小化/最大化/关闭按钮从文本字符（`–` `□` `✕`，光学大小/线宽不一）替换为 12×12 统一 stroke-width 的内联 SVG（Lucide 几何），风格与 DSH 客户端插件控制条一致。
- **错误面板精致化**：错误/信息图标从文本字符改为 SVG（警告三角形/信息圆圈），放在 36×36 圆角方形底色上（`color-mix` 主题色 12% 透明度）；错误状态不再显示 loading spinner；面板带 fade-in 动画；danger 按钮 hover 用 `color-mix` 替代硬编码颜色。

### 变更

- **金刚键（最小化/最大化/关闭）在 DSH 0.1.5+ 上全面重设计，根治与头部/右侧栏按钮的遮挡冲突**：DSH 0.1.5 重构了会话头部（Session log 胶囊改为「更多操作」菜单，右缘新增 open-in-app / 右栏展开按钮集群）并首次引入右侧栏面板（顶部自带全屏/收起按钮），旧的固定控制条把这些原生按钮全部压住。新方案（0.1.5+ 不再使用旧的固定大按钮条）：三个金刚键改为与 DSH 原生图标钮同规格的 28×28 圆钮（对齐右栏展开按钮/面板按钮的度量，关闭钮保留红色 hover），组成角落小组件，三个 UI 状态下都视觉上追加在「侧边栏按钮」右边——① 有会话+右栏收起：头部 corner 展开按钮被一条常量 margin 规则推开，小组件落位其右；② 右栏打开：面板的全屏/收起钮被实测宽度变量推开，小组件仍在窗口最右；③ 无会话/空白会话：小组件独立在右上角。模式判定以 preload 桥上报的已装核心版本（三元组 ≥0.1.5）为权威信号、DOM 标记兜底，不再有模式翻转竞态。**≤0.1.4 核心完全保持现状**（44px 按钮 + 重托管 Session log 胶囊 + 隐藏 DSH 原按钮），窗口拖拽细条机制两种模式共用、行为不变。

## [1.8.1] - 2026-09-12

### 修复

- **核心更新变砖三连（2026-09-12 事故，0.1.2-rc.1 → 0.1.5-rc.2 本机实测）**：更新时 park 失败降级原地安装后，npm 回退安装器在「purge 未删净的 pnpm 符号农场」上崩溃（`npm error Cannot read properties of null (reading 'matches')`，npm/cli#9459，至今未修复），而旧树已被掏空、又无 `dsh.prev` 回滚锚——新版装不上、旧版回不去，应用卡死在错误面板。三层加固：
  - **`killDSH` 等到核心真正死亡才回调**：此前 taskkill 一返回就继续（那只代表 kill 已发起），park 的 rename 与死亡进程的句柄释放竞态——实测 park 的 EPERM 比 exit 事件还早 614ms。现轮询 exit 信号 + 400ms settle（上限 8s）后才放行后续文件手术。
  - **`parkManagedDirForUpdate` rename 退避重试**：此前单次失败即降级原地安装、丢失回滚锚。现重试 4 次（700ms×n 退避）；`dsh.prev` 残留清理失败也单独记日志说明原因，不再伪装成笼统的 park 失败。
  - **npm 路径 purge 必须验证干净，脏则自动换 pnpm**：pnpm 残留检测从「只看 `.modules.yaml`」改为「`.pnpm`/`.modules.yaml`/任何顶层符号链接」（此前第二、三次安装崩溃正是漏检了已失去 `.modules.yaml` 的半删农场）；删除改用带验证的 `rmTreeVerified`（Windows delete-pending 可让 `rmSync` 无报错却留下整棵 `.pnpm` + junction，实测如此），失败退避重试；仍脏则自动改用内置 pnpm 安装（对自己的符号农场免疫，不依赖 PATH），无 pnpm 可用才报错给面板——绝不再把毒树喂给 arborist。`prepareManagedDir` 的反向 purge 同步换用验证式删除。

## [1.8.0] - 2026-09-07

### 新增

- **托盘右键菜单内置「重启核心」**：点击先唤起主窗口（可见 splash 进度）再走 `restartDSH()` 重启链，与菜单 Ctrl+Alt+R 同一链路；菜单项展示 `Ctrl+Alt+R` 快捷键（托盘菜单 accelerator 仅展示不注册，真正的注册仍在 app 菜单）。背景：Windows 的 frameless 窗口没有可见菜单栏，用户此前无从得知重启快捷键的存在。
- **设置页「核心」新增「重启核心」按钮 + 快捷键说明**：按钮经 `hasBridge("restartCore")` 守卫（纯浏览器不渲染），点击禁用防双击；下方整行提示说明行为（窗口短暂回到启动页、更新渠道等改动借此生效）与两个快捷键——Windows 显示 `Ctrl+R 刷新页面；Ctrl+Alt+R 重启核心`，macOS 显示 `⌘ R / ⌘ ⌥ R`（按 UA 区分）。
- **`dshDesktop.restartCore` IPC（`dsh:restartCore`）**：只重启 DSH 核心不重启壳，与 `restartApp`（整壳重启）并列；返回布尔值表示是否真正启动，供按钮反馈。

### 修复

- **`restartDSH()` 新增安装期守卫**：`installInProgress`（首次安装/更新下载进行中）时手动重启静默 no-op——此前此窗口期的 Ctrl+Alt+R 可能 spawn 到半成品安装树；并改为返回是否真正启动，托盘/按钮据此提示。原有 `restartRequested`/`isUpdating` 竞态守卫不变。
- **设置页行内长提示挤压按钮**：`.dsh-desktop-row > .dsh-desktop-hint` 改为占据剩余宽度、在自身内部折行，长提示不再把同行按钮挤到换行（重启核心行由此拆为「按钮行 + 整行提示」两行，与桌面版区既有排版一致）。

## [1.7.1] - 2026-09-05

### 变更

- **窗口控制条样式优化**：右上角最小化/最大化/关闭三个按钮从「36px 顶条内 22px 高 + 上边距 9px」改为**占满整条、紧贴窗口顶边**（hover 高亮铺满整条，与原生无边框标题栏一致），消除按钮距顶部的空隙；三个图标从不同字体的文本字符（`–` `□` `✕`，光学大小/线宽各不相同）替换为**统一尺寸与线宽的内联 SVG**（12×12，24 单位 viewBox + 2 单位圆头描边，Lucide 几何，颜色照常跟随主题与 hover）；左侧 Session log 胶囊改为在条内垂直居中，与整高按钮协调。插件故障兜底控制条（main.js 注入的 `.dsh-desktop-fallback`）同步同样式，两条路径外观一致。

## [1.7.0] - 2026-09-04

### 变更

- **显示品牌更名「鲸港 WhaleHarbor」**（GitHub 上 DSH-Desktop 重名过多）：启动页标题/标题条、窗口/托盘显示名（`APP_NAME`）、README、宣传页、生成 patch 注释全部换新品牌。**内部标识一律不变**——`package.json` 的 `productName`/`name`（决定 userData 路径与安装身份，动了会丢设置/并存安装）、npm 包名、`DSH_DESKTOP_*` 环境变量、`dsh:*` IPC 通道、`dsh-desktop-plugin` 插件包名，对现有用户零影响。

### 修复

- **手编 `update-settings.json` 带 UTF-8 BOM 导致全部设置静默失效**：`readSettings()` 的裸 `JSON.parse` 遇 BOM 直接抛异常、整份设置回落默认（`port`/`coreChannel` 等全部瞬间丢失）。现解析前剥 BOM。排查启示：PowerShell `Set-Content -Encoding utf8` 在部分宿主上会写出 BOM，改设置文件请用编辑器或 `utf8NoBOM`。

### 新增

- **插件 RPC 桥（壳扩展点一期）**：原单用途"通知桥"泛化为双向 JSON-RPC 通道，DSH 插件的 Host 半部现在可以调用壳能力。首批三个方法：① `bridge.register`——插件注册自己 + 上报反向事件端口（插件在 DSH 进程内自起 127.0.0.1 小服务器，壳→插件事件回投走同一 token 认证）；② `notify.show`——通用原生通知（`kind=done/error/approval` 保留默认文案，任意 title/body 亦可；`force:true` 只绕过焦点抑制，保留给用户显式动作的回执；`taskNotify` 总开关永远生效）；③ `tray.setMenu`——**托盘右键菜单贡献**：插件声明式提交菜单项（每插件一个分区、最多 10 项），点击经反向通道回投 `{ event: "tray.click", id }`。生命周期：新核心代际 spawn 时与核心死透时自动清空全部注册/贡献，插件随核心启动重注册。安全模型不变：127.0.0.1 绑定 + 每次启动随机端口/随机 bearer token + 外部 Origin 403 + 4KB 上限；旧形态 `{ kind, summary }` 通知 POST 完全兼容。可观测性：通知被抑制（开关关闭/窗口聚焦）、反向投递失败、未注册插件事件全部写主日志。
- **托盘新增「任务状态」实时项**：`dsh-desktop-plugin` 作为 RPC 桥首个消费者，在托盘菜单实时显示主 agent 状态（空闲 / 运行中(N) / 有操作待确认，subagent 照常过滤），点击该项弹一条带当前状态详情的通知。
- **窗口/任务栏能力（壳扩展点二期）**：RPC 桥新增 `window.progress`（任务栏进度：-1 清除 / 0..1 确定 / >1 不确定）、`window.flash`（任务栏闪烁，窗口获焦自动停止）、`window.badge`（macOS Dock / Linux 启动器角标，Windows 空操作）、`window.overlay`（Windows 任务栏角标图标）、`window.alwaysOnTop`、`window.show` / `window.hide` / `window.minimize`；客户端插件经 `dshDesktop.windowAction(action, params)` IPC 使用同一实现。
- **壳事件总线（二期）**：插件可订阅 `window.visibility`（窗口显示/聚焦/最小化快照）与 `core.lifecycle`（starting / ready / restarting / exited）。Host 插件在 `bridge.register` 里声明 `events` 列表、经反向通道接收；客户端插件用 `dshDesktop.onShellEvent(cb)`。
- **插件设置 KV（二期）**：壳提供按插件命名空间的键值存储（`settings.get`/`settings.set` RPC 与 `dshDesktop.pluginSettingsGet/Set` IPC 同一实现），持久化在 `update-settings.json` 的 `plugins` 桶。插件需要设置 UI 时直接用核心的 `settings.section` 槽挂整页（桌面版设置区自身就是这么挂的），持久化走该 KV；壳不另设行级声明式 schema 层。
- **任务栏实时反馈**：`dsh-desktop-plugin` 消费二期能力——主 agent 运行期间任务栏显示不确定进度条（全部完成后清除），主 agent 出错或等待审批时任务栏按钮闪烁直到窗口获焦。顺带修复一期重写引入的「任务完成通知从未发送」（`wasRunning` 引用未定义变量、被 catch 吞掉）。
- **e2e 钩子**：`DSH_DESKTOP_NOTIFY_TOKEN` 环境变量可钉住桥 token（仅供自动化测试直调桥方法，生产勿设）。
- **插件浮窗 `float.window.*`（桌面宠物等二级悬浮窗口）**：插件可创建小型透明置顶悬浮窗——无边框、不进任务栏、`focusable:false` 永不抢焦点（`showInactive` 显示）。`create {html|url, width, height, x?, y?, transparent?, clickThrough?}`：`html` 内联（data: 加载，≤256KB）或 `url` 仅允许插件自己的 `127.0.0.1` 服务器（富内容自建双向通道）；`state` 下行推 JSON（≤2.5KB，**替换最新值**，壳缓存并在页面加载完成后补发）；`move`（钳制进工作区）/`close`/`closeAll`。页面交互上行：浮窗专用迷你 preload（`float-preload.js`，仅暴露 `__dshFloat.onState/.send`，绝不给主窗口桥面）→ 反向通道 `float.window.input`；崩溃回投 `float.window.closed`。拖动零协议（页面自带 `-webkit-app-region: drag`）。**浮窗随核心代际走**：`resetBridgeContributions()`/主窗口真关闭/退出时统一销毁，核心死了绝不留孤儿宠物。限额每插件 3、全局 6；用户总开关「允许插件浮窗」（默认开，关闭立即清场）。`bridge.register` 响应新增 `capabilities` 数组供特性探测。e2e：`scripts/e2e-float-window.js`（15 项断言）；设计全文 `designs/float-window.md`。

## [1.6.1] - 2026-09-04

### 修复

- **核心更新到 0.1.2-rc.1 后无法启动（pnpm 跨版本线更新的 peer 版本错位）**：在存量目录上 `pnpm add` 跨版本线（0.1.1-rc.2 → 0.1.2-rc.1）时，pnpm 的 peer 解析会复用树上的旧实例——旧 lockfile 把 `dsh-subagent@0.1.2-rc.1` 的 peer `@deepseek-ai/dsh-attachment: ^0.1.2-rc.1` 解析成残存的 0.1.1-rc.2（实测冻在旧 lockfile 里），新代码 import 旧包没有的导出（`admitPromptContent`）→ ESM 链接期 SyntaxError，`llm-deepseek`/`session-controller`/`better-sidebar` 整批加载失败、核心秒崩。全新目录安装不复现（pnpm/npm 均正常）。修复：`prepareManagedDir()` 每次安装前删除 `pnpm-lock.yaml`——壳只跑 `pnpm add`（每次本就全树重解析），lockfile 零收益、纯事故载体。
- **核心 ≥0.1.2 时内置市场重复挂载，启动即崩（`duplicate loader entry id: dsh-market`）**：0.1.2 起核心会把 profile node_modules 里的包自动挂载为 loader 条目，壳暂存市场后再 `- insert:` 就成了第二条。修复：装到的核心 ≥0.1.2 时（`coreAutoMountsProfilePackages()`）patch 改发**覆盖行**（`- id:`，顺带把 `allowRestart: false` 附上）；0.1.1.x 不自动挂载，维持 `- insert:`（版本门禁，勿合并成无条件覆盖）。
- **更新冒烟探针误报超时**：核心 ≥0.1.2-rc.1 起裸 `GET /` 不再返回 <400，更新冒烟启动的探针改为轮询核心自己打印的带 token URL（`extractDshUrl`），并把冒烟子进程 env 里的 `DSH_DESKTOP_PORT` 剥掉（否则核心按 env 绑真实端口、探针却盯着 argv 端口，表现为 90s 假超时）。

### 新增

- **更新三重防线，「点了更新打不开」绝不再发生**：① **park**——安装前把现役树 rename 成 `dsh.prev`，新树装进全新目录（同时消除存量状态诱因），回滚 = 一次 rename，零网络；② **冒烟启动**——提交前在临时端口 + 一次性 home 上无头启动新核心验证（HTTP <400 即通过），树内版本错位这类故障 import 阶段几秒内暴露，失败输出自动落主日志；③ **失败自动回滚**——冒烟失败把旧版**换名**救回并通知用户，无感继续用旧版。注意 Windows delete-pending 陷阱：回滚绝不能"先 rmSync 目标再 rename"（实测 3/3 EPERM，之后核心被 spawn 到被掏空的树上），必须换名策略 + 退避重试。冒烟判定秒数可用 `DSH_DESKTOP_SMOKE_SECONDS` 覆盖。
- **安装器自动切换（npm / pnpm）**：更新目标 ≥0.1.2 → 自动用 **npm**（该版本线优化了发布包 peer 图，实测全新安装 23.7s，对比 0.1.1 时代 >10min 解析爆炸；npm 对 peer 按区间独立解析，结构上不会复现 pnpm 偏斜），其余场景仍 pnpm（内置、裸机可用）；`DSH_DESKTOP_INSTALLER=npm|pnpm` 可强制覆盖；npm 安装前自动清掉 pnpm 时代的符号农场目录。

## [1.6.0] - 2026-09-04

### 修复

- **核心 0.1.2-rc.1+ 启动链接 token 丢失，窗口一直卡在认证界面**：核心新版 `dsh web` 打印的启动链接会携带一次性认证 token（`http://127.0.0.1:3080/?token=…`，页面根路径交换 token 写 cookie 后跳回干净的 `/`）。壳的 `handleLine` 原来用 `line.match(/(https?:\/\/127\.0\.0\.1:\d+)/)` 只截取到端口号——query 里的 token 被直接丢弃，窗口加载无 token 的裸地址，页面以未认证状态启动、永远停在认证等待。修复：URL 提取抽成纯函数模块 `url-extract.js`（`extractDshUrl`），匹配端口后继续保留 `[/?#]` 起的 query/fragment（剥离 ANSI 转义、修剪行尾标点），老核心的裸 URL 行完全兼容；配套单测 `scripts/test-url-extract.js`（13 组断言）。**注意：以后改 URL 提取逻辑先跑 `node scripts/test-url-extract.js`，绝不要把提取改回"只到端口"。**
- **打包白名单漏掉 `url-extract.js`**：electron-builder 的 `build.files` 白名单未包含新增模块，导致安装包里 `main.js` 加载 `./url-extract.js` 失败；已补上（`main.js` 引用的两个本地模块 `plugin-recovery.js` 与 `url-extract.js` 均在白名单内）。

### 新增

- **核心更新渠道选择（稳定版 / 体验版 / 实验版）**：桌面版设置页「核心」新增「更新渠道」下拉——**稳定版=latest / 体验版=next / 实验版=alpha**（npm dist-tag，设置存 `update-settings.json` 的 `coreChannel`，默认 `latest`）。安装（`installPlan`）、版本检查（`queryLatest`）、启动自动更新（`checkForUpdatesOnStartup`）全部按所选渠道解析 tag；切换渠道经 `dsh:setCoreChannel` IPC 持久化并立即重查该渠道最新版本（`updateAvailable`/「最新」显示即时刷新）。dist-tag 是移动指针，某渠道暂无发布版本时静默显示"已是最新版本"，不报错。`DSH_DESKTOP_SPEC` 环境变量仍优先生效（调试/CI 覆盖）。

## [1.5.0] - 2026-08-29

### 修复

- **任务通知严格限定主会话**：此前只有 `agent/status`（完成）通道过滤了 subagent，`agent/error`（失败）与 `approval/request`（待确认）未过滤——subagent 的报错/审批也会弹原生通知。三个事件通道现在全部经 `isSubagent()`（session header 的 `parentSession`/`origin:"subagent"`/`delegationDepth≥1`）过滤，只有主会话的主 agent 完成、失败、需要确认才弹通知。
- **Ctrl+Alt+R 重启偶发「端口已被占用」（v1.4.5 残留竞态）**：v1.4.5 给 exit 处理器的面板/收养探测加了代际校验，但**漏掉了对 `dshProc = null` 与 `clearWatchdog()` 的守卫**——实测（e2e 自动重启 ×8 + 独立复现脚本）被杀核心的 `exit` 事件**经常晚于**新核心的 `doSpawn` 才送达（重启链的 loadFile/同步 IO 拥堵主事件循环，libuv 的 child-wait 回调排队），旧代码于是把 `dshProc` 误清——新核心变成簿记孤儿：**下一次重启无子进程可杀，端口被它一直占用 → 必现「端口已被占用」**。修复：exit 处理器的状态变更先校验身份（`dshProc === child`）与代际（`serial === spawnSerial`），迟到的 exit 完全无害化。
- **taskkill 静默失败无兜底**：`killDSH` 原来不看 taskkill 的退出码（"not found"/"access denied" 也照常走流程），旧核心没被杀死时 10s 端口等待只能干等。修复：① taskkill 非零退出码/启动失败时记日志并回退 `child.kill()` 直接终止；② 重启链端口等待期间，若占用者仍是**刚被杀的那个 pid**（壳持有其子进程句柄，pid 不会被复用，无误杀风险），每 2.5s 重新 taskkill 一次自愈；③ POSIX 侧改为 200ms 轮询进程组存活（死了立刻继续，不再盲等 2s），2s 未死升级 SIGKILL。
- **错误面板/日志可诊断化**：主进程日志现在持久化到 `<userData>/dsh-desktop-main.log`（>1MB 启动时轮转为 .old）——打包版没有控制台，此前每次重启 flake 过后无任何证据可查；「端口已被占用」面板现在附带占用进程的 PID。

### 新增

- **插件故障自动恢复（DSH 被玩坏时自愈）**：核心因插件加载失败而无法启动时（实测 rc.2：bundle 缺失 / 模块语法错误 / `apply()` 抛错全部快速 exit 1，日志形如 `failed to import/apply loader entry <name> (<name>): …`、`cannot resolve profile bundle "X"`），壳现在会：① 从**该代核心自己的输出**（`child.logStart` 起、末尾 80 行——运行期 HMR 补丁报错措辞相同但不会触发）解析出故障插件名；② 映射回 profile bundle（包名/子路径前缀 + 解析各 bundle 的 `dsh.bundle.patch` 挂载名），**DSH 自带的 `@deepseek-ai/*` 系统插件一律排查在外、绝不自动卸载**；③ 自动卸载——从 profile `package.json` 的 `dsh.profile.bundles` **和** `dependencies` 同时移除（只删 bundles 会被下次 `dsh plugin` 的 reconcile 重新挂载）；④ 自动重启核心；⑤ 启动成功后弹出蓝色信息面板，明确列出被卸载的插件及处置说明，确认后进入 UI。特例：罪魁是 `dshmarket` 时额外关闭「内置插件市场」开关（否则壳下次 spawn 会重新暂存挂载）；罪魁是壳自己的 `dsh-desktop-plugin` 时该代不带其挂载行启动（窗口控制由内置备用按钮条兜底）。预算：每壳会话最多 4 次自动恢复，系统插件/无法归因/超预算时落回错误面板。
- 开发/回归钩子：`DSH_DESKTOP_E2E_RESTARTS="N[,ms]"` 环境变量让应用在每次打开 DSH 页面后自动执行 N 次真实重启链（配合 `DSH_DESKTOP_USER_DATA`/`DSH_DESKTOP_HOME`/`DSH_DESKTOP_PORT` 隔离使用）；`scripts/repro-restart-race.js` 可独立实测核心被杀后的端口释放时序；`scripts/repro-plugin-failure.js`（抓取四类插件故障的真实日志格式）、`scripts/test-plugin-recovery.js`（解析器单测，含真实日志回归）、`scripts/e2e-plugin-recovery.js`（自动恢复全链路 e2e）。

## [1.4.5] - 2026-08-27

### 修复

- **手动 Ctrl+Alt+R 重启不稳定（v1.4.4 引入的回归）**：v1.4.4 的「收养探测」与既有的重启守卫之间存在三个竞态窗口，导致手动重启时好时坏——中途闪「进程已退出/启动失败」崩溃面板、窗口闪烁乱跳、或报「端口已被占用」。根因与修复（引入**核心代际号 `spawnSerial`**，所有延迟决策必须确认自己仍代表当前代际）：
  - **过期收养探测劫持手动重启**：核心意外退出后 exit 处理器对原端口轮询 12s（`probeServerUp`），回调只检查 `quitRequested`。用户按 Ctrl+Alt+R 重启后，新核心一绑上端口就被旧探测误认成「外部替身」——`adoptedPid` 记成壳自己的亲儿子、抢跑设 `dshUrl` 并再次 `openDSH`（与 `waitForServerThenOpen` 双重 `loadURL`）；若新核心绑端口晚于探测截止，又在正常重启中途弹崩溃面板。修复：探测回调与 `report()` 均校验 `restartRequested`/代际号/`dshProc`，过期探测一律静默；`probeServerUp` 轮询中发现重启接管即提前退出。
  - **迟到的 exit 事件误报崩溃**：`restartDSH` 原在 `killDSH` 回调里立刻清 `restartRequested`，而被杀核心的 `exit` 事件可能晚于此到达——守卫全 false、`dshUrl` 已清空，误弹「启动失败」面板。修复：`restartRequested` 从按下快捷键起一直保持到 `doSpawn()` 真正拿到新 child 才清除。
  - **连按两次 Ctrl+Alt+R 双 spawn 抢端口**：`restartRequested` 在异步 spawn 链（`ensureDSH`→`isPortFree`→`doSpawn`）期间原已复位，第二条链并发启动两个核心抢端口，输家 EADDRINUSE 又触发上面两条。修复：同上——重启标志覆盖整条链，链上所有中止路径（runtime 版本不足、端口预检失败、spawn error、找不到安装）与成功路径都会释放标志，重试永不悬挂；另加 `isUpdating` 守卫防止更新进行中的手动重启打断安装流程自身的重启链。
  - **重启后端口短暂未释放直接弹「端口已被占用」**：taskkill 杀大进程树（或杀软扫描）时端口释放可能滞后数秒，重启链的端口预检撞上就闪面板。修复：**重启链内**（`restartRequested` 保持期间）端口被占改为等待释放（最长 `PORT_RELEASE_WAIT_MS` = 10s，400ms 轮询）再 spawn，超时才弹面板；**冷启动不等待**——对它而言被占端口就是外部进程，直接弹面板换端口。

## [1.4.4] - 2026-08-27

### 修复

- **dsh-market「重启」与壳冲突（点击后壳无法在原端口启动）**：当用户在 profile 里**自行安装**了 dshmarket
  （`dsh.profile.bundles` 含 `dshmarket`），壳按「用户自己的拷贝优先」原则完全跳过市场挂载行——于是
  `allowRestart: false` 配置也随之丢失，市场的「重启」按钮处于激活状态。点击后市场的 detached helper
  会 spawn 一个脱离壳生命周期的替身核心抢占原端口：壳把旧进程退出误报成「进程已退出」崩溃面板，点重试
  又因端口被替身占用而报「端口已被占用」，陷入死锁。修复（两道防线）：① `prepareBundledMarket()`
  （原 `stageBundledMarket()`）检测到用户自装市场时仍生成一条**普通 `- id:` 覆盖行**（非 `- insert:`，
  不会重复挂载；附 `name` 守卫），强制 `config.allowRestart: false`——已用真实 `dsh --dump-config`
  验证组合结果恰好一行且配置生效；② 纵深防御：核心意外退出且此前已成功启动时，壳先探测原端口
  `ADOPT_RESTART_GRACE_MS`（12s），若替身核心起来了就**收养**它（记录监听 PID、窗口直接 reload 到原
  地址），不再弹崩溃面板；`killDSH()` 会带守卫地清理被收养的进程（`killAdoptedDSH`：仅当记录的 PID 仍
  是该端口监听者时才 taskkill），壳的重启/更新/退出路径因此对替身核心同样有效。已知限制：被收养的进程
  没有 exit 事件监听，它之后再死掉由 `did-fail-load` 兜底回错误面板。

## [1.4.3] - 2026-08-23

### 新增

- **设置导航自定义图标**：DSH 0.1.x 的 `settings.section` 只投影 `id/order/label`，设置壳对每个外部 section
  统一画通用齿轮（没有公开图标字段）。`dsh-desktop-plugin/client.js` 新增 `registerSettingsNavIcons()`：
  用 MutationObserver 给设置对话框导航里文本等于 section label 的行打标记，CSS 隐藏默认齿轮、用
  `currentColor` mask 绘制 Lucide 图标——**核心**（cpu 芯片）与**桌面版**（monitor 显示器）两个设置
  页在侧栏导航里不再显示通用齿轮。换图标只需替换 CSS 里 data URI 的 SVG path。

## [1.4.2] - 2026-08-23

### 修复

- **GitHub Actions 构建的安装包缺失内置 Node（v1.4.1 发布缺陷）**：CI 工作流（`build-installers.yml`）
  用 `npx electron-builder` 直接构建，绕过了 package.json 脚本，因此从未执行 `fetch:node`——`build/node`
  在 CI 上不存在，`extraResources` 打不进内置 node，v1.4.1 的发布版实际回退到 Electron 内嵌运行时，
  Windows 命令弹窗问题依旧。修复：三个平台 job（win/linux/mac×x64/arm64）在 electron-builder 前显式
  增加 `node scripts/fetch-node.js` 步骤；mac 交叉构建（Apple Silicon runner 出 x64 dmg）通过
  `DSH_DESKTOP_NODE_ARCH` 指定目标架构下载对应 node 二进制。
- `scripts/fetch-node.js` 新增 `DSH_DESKTOP_NODE_ARCH` 环境变量：跨架构构建时指定要下载的 Node 架构
  （默认取当前 `process.arch`）。

## [1.4.1] - 2026-08-23

### 修复

- **Windows 下执行命令弹出控制台窗口（实测 Windows 11）**：DSH 核心曾改用 Electron 内嵌 Node
  （`ELECTRON_RUN_AS_NODE`）运行——Electron 二进制是 **GUI 子系统** PE，**永远不会获得/继承控制台**
  （GUI 进程不参与控制台继承，实测 pids=0），于是沙箱 runner 无控制台可传给受限 PowerShell 子进程，
  子进程只能**自己新建可见控制台窗口**，每条命令弹一个（移除独立 Node 后的回归）。修复：恢复**内置独立
  Node**（`scripts/fetch-node.js` 拉取 pin 版本 Node 24 LTS → `build/node/<平台-架构>` → extraResources
  `<resources>/node/<平台-架构>`），`dshRuntime()` 优先用它跑核心/安装器。真实 node 是 **Console 子系统**，
  `CREATE_NO_WINDOW` 下得到**无窗口控制台**，整棵进程树（沙箱 runner → 受限 PowerShell）都继承它——
  任何命令都不弹窗口，**且 DSH 核心代码保持 100% 原始**（升级/重装无兼容风险）。体积代价 ~30MB
  （安装包实测 106MB→128MB）。内置 node 版本低于核心要求（≥22.15）时自动回退 Electron 内嵌并记日志。

### 新增

- `scripts/fetch-node.js`：`npm run fetch:node` 下载固定版本 Node LTS（默认 24.19.0，
  `DSH_DESKTOP_NODE_VERSION` 覆盖，`DSH_DESKTOP_NODE_MIRROR` 换镜像，默认 npmmirror、回退 nodejs.org），
  已接入所有 `pack`/`dist:*` 构建脚本。

## [1.4.0] - 2026-08-22

### 修复

- **窗口控制条被右侧栏插件面板遮挡（实测 mac）**：控制条原本挂载在 `shell.overlay` 槽内、受 DSH 叠层
  上下文限制，右侧栏插件展开后会把最小化/最大化/关闭 + Session log 按钮盖住。修复：改用
  `ReactDOM.createPortal(..., document.body)` 渲染（loader 的 staticModules 暴露 `react-dom`，组件仍在槽的
  React 树里、仅 DOM 出口落到 body 层，`position:fixed` + 最大 z-index 保证最顶）。注：中间一版曾手动
  `appendChild` 把 React 管理的节点挪到 body，导致槽位宿主下次渲染时调和崩溃、按钮全部失效——
  已修正为 portal 正道。
- **打包版内置市场缺失**：electron-builder 会把 asar 里任何嵌套 `node_modules` 整体丢弃（即使 `files`
  白名单显式包含），`stageBundledMarket` 的源目录在打包版里不存在、市场从未真正随包分发。修复：
  `fetch-market-plugin.js` 先装进临时 prefix、再把 `node_modules/*` 展平到 `build/market-plugin/` 顶层。
- **核心启动后崩死（`--expose-internals is required for HMR service`）**：核心 rc.7+ 的启动器会无条件创建
  HMR 服务用于 `cordis.patch.yml` 热重载，而它要求进程以 `node --expose-internals` 启动——缺 flag 时核心
  启动后片刻即崩（全新 home 的 rc.7 与 0.1.1-rc.2 均实测复现，即**新用户首启必炸**，CLI 裸跑同样会炸，
  属核心侧问题）。修复：spawn 参数固定前置 `--expose-internals`（node 选项、不进核心 commander，
  新老核心均安全；实测两版完整启动 + HTTP 200）。
- **DSH 核心安装/更新极慢（arborist 病态解析）**：壳的安装形态是"裸目录 + `@latest`"——首次安装没有任何
  本地状态，更新时新版本的兄弟包依赖区间（钉当次发版线）也让旧 lockfile 失效，所以 npm 每次都从零全树解析；
  dsh 核心是 ~195 个互相依赖的 `@deepseek-ai/*` 包 + react peerDeps，npm 的 arborist 在这种树上 placeDep
  超线性爆炸，实测**仅解析阶段就烧 >10 分钟 CPU 还跑不完**（内置 npm 与系统 npm 同样病态，与网络无关）。
  修复：安装/更新改用**内置 pnpm**（`scripts/fetch-pnpm.js` 拉取 pin 版本，经 extraResources 打进
  `resources/pnpm`，运行时 `node <pnpm.cjs> add --dir <托管目录>`，不依赖 PATH）——同机同树实测
  解析+下载+链接 **17.8s**（npm 光解析就 >10min），热 store 更新 **3.5s**。pnpm 不存在时自动回退原 npm
  命令行。迁移：安装前自动清除 npm 时代留下的 node_modules（无 `.modules.yaml` 判定），pnpm store 固定在
  `<userData>/pnpm-store`（与托管目录同卷保证硬链接）。
- **版本检查去掉 `npm view` 子进程**：`queryLatest()` 改为直连 registry 的 `GET /<name>/<tag>` 单次 HTTP
  请求（每次检查省 ~1s 的子进程启动开销，也不再依赖 npm/pnpm 任何一方在场）。
- **安装进度轮询不再卡主进程**：`trackInstallProgress()` 由"每 1.5s 同步全树 `statSync`"（3.3 万文件单次
  ~615ms，曾把主进程约 40% 时间烧在重复 stat 上并与安装器抢磁盘 I/O）改为每 2s 一次的**异步**遍历，且进度条
  与下载看门狗共享同一个防叠加测量器；pnpm 的下载先落 store 再硬链进安装目录，两个目录一并计入进度。

### 新增

- **桌面壳内不再弹系统浏览器**：DSH 核心自 `0.1.0-rc.8` 起 `web` 命令默认打开系统浏览器，
  桌面壳有自己的 frameless 窗口、不需要这个动作。启动参数自动追加 `--no-open`（核心官方开关），
  并按核心版本做门禁（`supportsNoOpen()`：老核心的 commander 严格解析会把未知选项当错误，
  <0.1.0-rc.8 的核心不传该参数）。

### 变更

- **Electron 33 → 43**（内嵌运行时 Node 20.18→24.18 / Chromium 130→150）：Electron 33 早已 EOL、不再收
  Chromium 安全补丁；本壳用到的 API 面（BrowserWindow/Tray/ipcMain/Notification/powerSaveBlocker/nativeImage）
  全部稳定兼容，已通过 43.4.1 冒烟验证（窗口创建 + sandbox 页面加载 + 托盘图标解码）。注意 Electron 的
  postinstall 下载会被 npm 的 allow-scripts 门禁拦截，升级后若 `node_modules/electron/dist` 缺失，
  手动跑一次 `node node_modules/electron/install.js` 即可。
- **移除内置 Node 发行版，DSH 核心改跑 Electron 内嵌 Node**：Electron 43 内嵌 Node 24.18（满足核心
  ≥22.15 的 node:zlib zstd 需求）。`dshRuntime()` 以 `ELECTRON_RUN_AS_NODE=1` 把 Electron 二进制当纯
  Node 运行核心与安装器（已实测完整拉起核心、含 koffi/sharp/node-pty 等 NAPI 原生模块并 HTTP 200）；
  spawn 前校验内嵌版本，过低直接弹错误面板（1.2.0 zstd 事故的正式护栏）。安装包体积 ↓ ~30MB；
  `fetch-node.js`、`build/node/`、`DSH_DESKTOP_NODE_VERSION/MIRROR` 全部移除。代价（明确接受）：MCP
  子进程依赖用户 PATH 里的 node/npx（终端 Profile 合并已覆盖常规场景）。

## [1.3.1] - 2026-08-21

### 修复

- **内置插件市场在打包安装后不加载（大坑，v1.3.0 回归）**：`stagePackage()` 用
  `fs.cpSync(src, dst, { recursive: true })` 从 `app.asar` 里把 `dshmarket` 复制进
  profile 的 `node_modules`。Electron 的 asar 补丁只覆盖单文件原语
  （`readdirSync`/`statSync`/`copyFileSync`/…），`fs.cpSync` 内部的递归遍历走底层
  `opendir`，绕过补丁——从 asar 内复制目录会抛 `ENOTDIR`/`ENOENT`。该异常一路冒泡到
  `prepareDesktopPlugin()` 的 try/catch，导致整个 patch 文件不生成、`--patch` 不传，
  打包版 dshmarket（甚至窗口控制条）全部不挂载。开发机上"能用"只是因为 profile 里是
  真实的 pnpm 安装（`stageBundledMarket` 检测到已装就直接跳过、从不走这条复制路径）。
  修复：改为逐项 `readdirSync`+`statSync`+`copyFileSync` 的递归复制（全部 asar 安全原语），
  并把市场暂存失败改为非致命——单次失败只记录日志、不拖垮窗口控制条 patch。

## [1.3.0] - 2026-08-20

### 新增

- **内置插件市场（dshmarket，开箱即用）**：桌面壳自带 [dsh-market](https://github.com/dsh-market/dsh-market)
  插件市场（当前 pin 1.15.0），无需用户手动安装即可浏览/搜索/一键安装社区插件。
  构建期由 `scripts/fetch-market-plugin.js`（`npm run fetch:market`，已接入各 `dist:*`
  脚本与 CI）把插件及其运行时闭包（js-yaml/undici/argparse）装进
  `build/market-plugin/`；启动时 `stageBundledMarket()` 把它暂存进 web profile 的
  `node_modules` 并经 `--patch` 覆盖层挂载。**若用户已在 profile 里自行安装过插件市场，
  以用户的安装为准、不重复挂载**（Cordis `- insert:` 是无条件追加，同 id 再插一行会把
  插件挂载两次）。桌面版设置新增「插件市场」开关（默认开，改动需重启 DSH 生效）——
  用户在 profile 里卸载市场后可凭此开关避免壳再次自动装回。内置挂载以
  `allowRestart: false` 挂载：DSH 进程生命周期归 Electron 壳管，插件自带的重启会绕过壳、
  被误判为崩溃。

### 修复

- **窗口控制条/Session log 胶囊在浅色模式下显示异常**：控制条按钮与重做的 Session log
  胶囊此前硬编码深色主题颜色（`#9aa5b8` 文字、白色半透明 hover 背景），浅色模式下文字
  发灰、hover 近乎不可见。全部改用 DSH 主题 token（`--dsw-alias-label-primary/secondary`、
  `--dsw-alias-border-l2`、`--dsw-alias-interactive-bg-hover` 等，与
  `dsh-session-log-export` 原版按钮一致），随明暗主题自动切换；主进程兜底控制条同步更新。
- **macOS 拖拽区盖住会话标题栏、侧栏顶部无法拖动窗口**：拖拽区原本是整条 36px 高的顶部条
  且容器 `pointer-events:auto`，盖住会话头部（其 `padding-top` 仅 12px），macOS 上拖拽区
  会整个吃掉点击，标题栏操作难以点中。现在：控制条容器改为 `pointer-events:none`（透明区
  不再吞点击）；拖拽条改为**细条**，高度由 `topClearance()` 运行时测量——恰好只覆盖会话头部
  顶部留白（兜底 12px，主拖拽条 clamp 6–16px、侧栏 6–28px）；另新增 `.dsh-desktop-drag-side`
  拖拽条铺满侧栏顶部（logo/按钮上方的留白，高度同样运行时测量），侧栏上方也能拖动窗口。
  兜底控制条同步改为细拖拽条方案。
- **macOS 托盘图标比正常菜单栏图标小约一半**：模板图曾在 16×16 方画布上按鲸鱼**宽度**
  80% 适配，鲸鱼宽高比 ≈1.36:1 导致可见高度只有画布的 59%（垂直边距约 40%）。改为
  **22×16pt 宽画布**（菜单栏宽图标是常规形态，如电池）+ 按**高度** 87.5% 适配，可见高度
  14pt，与标准菜单栏图标一致；@2x 相应为 44×32px。

## [1.2.0] - 2026-08-19

### 新增

- **内置 Node.js（解决 mac 从 Finder/Dock 启动无 node/npm 的根本问题）**：macOS 从
  Finder/Dock 启动的 app 没有用户 shell 的 PATH，`spawn("node")`/`spawn("npm")` 会
  ENOENT。现在把官方 Node 发行版（默认 v24.19.0 LTS，自带 npm）随 app 一起打包到
  `resources/node/`（`scripts/fetch-node.js` 下载到 `build/node/<os>-<arch>/`，
  electron-builder `extraResources` 按 `${os}-${arch}` 分发）。运行时优先用内置
  node 跑 DSH，npm 用 `node <npm-cli.js>` 跑（不依赖 PATH，Windows 顺带绕开 cmd 引号坑）；
  找不到内置时才回退系统 node。CI 各构建 job 已加入 fetch 步骤。
- **继承终端 Profile（默认开启，MCP 修复）**：macOS 从 Finder/Dock 启动的 app 没有
  用户 shell 的环境变量，DSH 拉起的 **MCP 服务**（npx/uvx/python 等）找不到可执行文件。
  桌面壳在**启动 DSH 之前**加载用户登录+交互 shell（`<shell> -l -i -c env`，带超时）导出的
  环境变量，合并进 DSH 子进程环境——MCP 作为 DSH 的子进程，启动时就有终端环境。桌面版
  设置新增「继承终端 Profile」开关（默认开），关闭后下次 DSH 重启生效。

### 修复

- **macOS 未签名导致"已损坏，无法打开"**：新增 `scripts/mac-sign.js`（`afterPack` 钩子）——
  未配置 Developer ID 证书时自动对 .app 做 **ad-hoc 自签名**，把 arm64 上吓人的"已损坏"错误变成标准的
  "无法验证开发者"（右键 → 打开 即可运行）。配置了 Developer ID 证书时该钩子不生效。
- **macOS 全选/复制/粘贴失效**：应用菜单缺少「编辑」角色菜单，macOS 不会把 Cmd+C/V/X/A
  路由给页面——补上标准的撤销/剪切/复制/粘贴/全选角色菜单。
- **macOS 托盘图标显示过大**：菜单栏需要小尺寸的「模板」图标（黑 + 透明），原 64px
  彩色图标渲染过大——新增 16px/32px@2x 黑色鲸鱼模板图（`build/tray-iconTemplate*.png`）。
- **subagent 完成任务也弹通知**：任务通知对「任务完成」只弹**主 agent** 完成（subagent
  频繁完成是噪音，不再逐个弹窗）；主 agent 完成、任务失败、需要确认时才会弹桌面通知。
- **macOS 无法拖动窗口**：原拖拽区只是右上角控制条内 18px 的细缝；改为从侧栏右缘延伸到
  按钮的整条 36px 顶部拖拽区（除右侧按钮外均可拖）。
- **会话头部向左避让关闭按钮**：原 CSS 把会话头部右侧工具向左推 150px（`padding-right`）
  以避开右上角控制条，很丑；最终方案：**把 Session log 按钮搬进窗口控制条**（最小化按钮
  左边，四周留呼吸间距），CSS 隐藏 DSH 头部的原按钮——会话头部完全恢复原始布局
  （crumbs/tabs 间距不变），不再用任何下移/左挤 hack。**没有打开的会话、或空白新会话
  （还没有对话内容）时不显示该按钮**（订阅 `sessions.list`：`current` 有值且该会话
  `summary.blank` 不为 true 才渲染，与 DSH 头部隐藏逻辑一致；控制条用 `MutationObserver`
  在按钮出现/消失时重新测量拖拽区终点）。侧栏保持通顶不被遮挡——控制条从侧栏右缘开始
  （JS 实时测量侧栏宽度与按钮起点）。
- **GitHub Release 说明只有版本号+日期**：发布工作流提取 CHANGELOG 章节的正则带了 `m`
  标志，懒匹配在标题行就停住，Release 说明只剩 `## [x.y.z] - 日期` 一行——去掉 `m` 标志，
  Release 说明现在包含完整的变更列表。
- **首发包内置 Node v22.14.0 导致 DSH 启动即失败（1.2.0 已重建）**：DSH 核心 0.1.0-rc.7
  的会话持久化插件（`dsh-session-persistence-jsonl`）需要 `node:zlib` 的 zstd API
  （Node ≥22.15.0 才有），而内置 node 优先级高于系统 node，导致核心一升级应用就打不开
  （报 `does not provide an export named 'createZstdDecompress'`）。重建时内置 Node
  升级到 **v24.19.0 LTS**；`fetch-node.js` 同时改为校验本地缓存版本与目标一致才跳过，
  不一致强制重新下载（避免旧版本缓存被打进新安装包）。

### 变更

- 壳版本号 `1.1.0 → 1.2.0`。
- **移除 Windows 32 位（x86/ia32）安装包**：Node 官方从 24 起不再发布 win-x86 发行版，
  无法为 32 位 Windows 内置 node，Windows 仅保留 x64（`dist:win:x86` 脚本已删除）。

## [1.1.0] - 2026-08-18

### 新增

- **桌面版设置显示壳版本号**：「设置 → 桌面版」顶部新增「壳版本」行。
- **壳自身自更新（GitHub Releases）**：桌面版设置新增「检查更新」；从
  `MoonlitDropOfBlood/DSH-Desktop` 的 GitHub Release 查询最新版本，发现新版本后
  **按当前系统下载对应安装包**（Windows `.exe` / macOS arm64 `.dmg` / macOS x64 `.dmg` /
  Linux `.AppImage`），带下载进度，完成后自动启动安装程序（Windows 下自动退出以便替换）。
- 更新前探测 npm 镜像（原来只有首次安装探测）。

### 修复

- **安装 DSH 失败（ENOENT mkdir，退出码 4294963238）**：Windows 上 npm 命令的引号被
  `cmd /s /c` 弄坏导致路径被空格截断——改为把 `npm` 与每个参数作为独立 argv 传入。
- **点更新"一直没下载"**：npm 连上镜像 CDN 的"黑洞节点"（TCP 握手成功但不传数据）后干等。
  新增四道防线：`fetch-timeout=30s` 快速失败重试、`--loglevel=info` 实时可见下载、
  下载看门狗（120s 无进展自动终止并提示）、更新前镜像探测。
- **更新时主进程崩溃**：全局捕获 `uncaughtException` / `unhandledRejection`，错误显示在
  启动页错误面板（可复制），不再弹无法复制的系统崩溃框。
- **macOS 右上角关闭/最小化按钮无反应**：`-webkit-app-region: drag` 嵌套导致点击被吞——
  改为独立拖拽条 + 按钮显式 `no-drag`；启动页 CSP 补上 `script-src`。
- **核心/插件加载失败时无法关窗**：页面加载失败/渲染进程崩溃回退到自带窗口控制条的启动页；
  插件未挂载时主进程注入兜底控制条；菜单加 `CmdOrCtrl+W/M` 逃生通道。
- **常驻通知栏开启后托盘图标不出现**：改为开启设置即创建托盘图标，无需先点一次关闭。
- **更新覆盖运行中核心导致崩溃**：更新改为先停 DSH 核心再安装，失败可「用当前版本继续」。
- **端口被占用时无法换端口**：启动前预检端口，被占弹「换端口并重试」面板（端口持久化）。
- **任务通知在窗口有焦点时也弹出**：改为只在后台/最小化/藏托盘时通知。
- **任务通知桥无认证**：改为每次启动随机端口 + 随机令牌，外部 Web Origin 直接拒绝。
- **双击图标会启动第二个实例**：拿不到单实例锁时跳过整个启动引导（`gotSingleInstanceLock`）。
- **安装失败弹出系统模态框无法复制**：统一改为启动页错误面板，带「复制错误信息」按钮。

### 变更

- 壳版本号 `1.0.0 → 1.1.0`。

## [1.0.0] - 2026-08-16

### 新增

- 初始版本：DeepSeek Harness 桌面壳。
  - frameless 沉浸式窗口，DSH Web UI 全屏显示，右上角窗口控制条。
  - DSH 核心按需安装（npm `@deepseek-ai/dsh`）与定位（托管目录 / node_modules / `_npx` 缓存）。
  - 设置页：核心版本 / 检查更新 / 自动更新；常驻通知栏 / 阻止休眠 / 任务通知。
  - 系统托盘（开启常驻通知栏后可用）、启动页、崩溃重启、进程树清理。
  - Windows / macOS / Linux 安装包（NSIS / dmg / AppImage+deb+rpm），GitHub Actions 自动发布。
