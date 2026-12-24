# AGENTS.md — 鲸港 WhaleHarbor

面向 AI agent 与协作者的开发指南。**读这里再动手**，尤其是「关键机制（红线清单）」——每条红线都是实测事故的教训。本文件是**索引 + 红线清单**；各机制完整细节在 `docs/agents/` 主题文档，改到对应领域时**必须连主题文档一起读**：

| 主题文档 | 覆盖范围 |
|---|---|
| [install-and-update.md](docs/agents/install-and-update.md) | §1 安装/pnpm/引号坑、§1b 内置 Node 运行时、§1c 终端 Profile、§1d dsh CLI 加入用户 PATH、§9 更新安全三重防线、§11 壳自更新 |
| [plugins-and-market.md](docs/agents/plugins-and-market.md) | §2 插件挂载、§2b 内置市场与重启/收养链全部坑、§2c whaleharbor-promo |
| [rpc-bridge.md](docs/agents/rpc-bridge.md) | §3 三通道/任务通知/RPC 协议/安全/浮窗/导航防护 |
| [desktop-ui.md](docs/agents/desktop-ui.md) | §4 窗口控制条、§5 托盘、§8 启动页 |

> **命名说明（2026-09）**：显示品牌已更名「鲸港 WhaleHarbor」（GitHub 上 DSH-Desktop 重名过多）。**内部标识一律不变**：npm 包名 `dsh-desktop`、`DSH_DESKTOP_*` 环境变量、`dsh:*` IPC 通道、`dsh-desktop-plugin` 插件包、`package.json` 的 `productName`（决定 userData 路径与安装身份，动了会导致设置丢失/并存安装）——只有用户可见文案携带新品牌。

## 项目是什么

把 **DeepSeek Harness（DSH）** 包装成一个桌面应用（Electron 外壳）：

- **DSH 核心不打进包里**——目标机器上通过 `npm install @deepseek-ai/dsh@latest` 动态安装（首次自动装，之后复用）。
- 窗口是 **frameless**（无原生标题栏），窗口控制按钮（最小化/最大化/关闭）由**嵌入 DSH UI 的客户端插件**渲染。
- 提供：设置页（版本/更新、常驻通知栏、阻止休眠、任务通知）、系统托盘、启动页、崩溃重启、进程树清理。
- 支持 Windows / macOS / Linux（托盘在无托盘桌面环境的 Linux 上优雅降级）。

## 目录结构

```
dsh-desktop/
├── main.js                 # Electron 主进程：全部生命周期、IPC、托盘、设置、通知桥
├── core-version.js         # 纯函数：核心版本解析/比较（prerelease 感知 + 三元组两种语义）
├── shell-asset.js          # 纯函数：壳自更新资产选择（arm64/x64 陷阱）+ GitHub digest 解析
├── settings-json.js        # 纯函数：设置 JSON 解析（BOM 剥离，勿内联回 main.js）
├── plugin-recovery.js      # 纯函数：插件故障日志 → 罪魁归因/自动卸载计划
├── url-extract.js          # 纯函数：核心启动日志 → 完整 URL（含 token，勿截断）
├── cli-path.js             # 纯函数 + 可注入 I/O：`dsh` CLI 的 PATH 发布（注册表 / rc / 符号链接）
├── preload.js              # contextBridge：暴露 dshDesktop.* 给渲染进程（DSH 页面）
├── float-preload.js        # 浮窗专用迷你 preload（只暴露 __dshFloat）
├── splash.html             # 启动页（frameless 下自带标题条）
├── package.json            # electron-builder 配置 + 脚本（npm test 在 CI 直跑）
├── dsh-desktop-plugin/     # DSH 客户端+主机插件包（随应用一起打包，非 DSH 核心）
│   ├── index.js            #   Host 半部：任务事件 → notify.show；托盘状态项；反向事件服务器
│   └── client.js           #   Client 半部：窗口控制条、侧栏更新徽章、设置页
├── plugins/whaleharbor-promo/  # 鲸港 Web 引导插件（独立发 npm，见 docs/agents/plugins-and-market.md §2c）
├── scripts/                # fetch-*（node/pnpm/market）、test-*（零依赖单测）、e2e-*/repro-*（真机）
├── docs/
│   ├── index.html          # 宣传页（GitHub Pages，零 emoji 硬性要求）
│   └── agents/             # AGENTS.md 的主题详解（索引见文件头表格）
└── build/                  # whale.svg 源 + 图标产物；market-plugin/pnpm/node 为 gitignore 构建期下载；
                            #   installer.nsh + dsh-cli-path-uninstall.ps1 = NSIS 卸载钩子（§1d）
```

## 关键机制（红线清单）

### 1. DSH 动态安装与定位（main.js `resolveDSHBin` / `ensureDSH` / `installDSH`）

按序找现成安装（托管目录 → 应用自带 node_modules → npm `_npx` 缓存），找不到走 `installPlan()` 安装。红线：

- **pnpm 装核心是实测定稿，勿改回 npm 默认**——npm arborist 在"裸目录 + `@latest` 全树重解析"场景实测 >10 分钟 CPU 爆炸；npm 仅对 ≥0.1.2 目标自动启用（见 §9c）。
- pnpm 必带 `--reporter=append-only` + `--config.confirmModulesPurge=false`；store 固定 `<userData>/pnpm-store` 且必须与托管目录**同卷**（否则硬链接退化全量复制）。
- **spawn npm 参数必须逐个 argv 传入**，绝不预拼字符串、绝不 `JSON.stringify` 路径（Windows cmd `/s` 引号剥离大坑，路径含空格必炸 ENOENT mkdir）。
- **绝不用 `npx` 启动 DSH**——直接 `node <bin> --expose-internals <bin.js> --patch <patch> --profile web [--port X]`。
- `--no-open` 必须按 `supportsNoOpen()` 版本门禁追加（<0.1.0-rc.8 的核心遇未知选项直接退出；实现走 `core-version.js`，行为锁在 `scripts/test-core-version.js`）。
- registry 默认 npmmirror、失败回退 npmjs.org（`DSH_DESKTOP_NPM_REGISTRY` 覆盖）。
- **版本比较统一（2026-09-16）**：核心版本一律走 `core-version.js`（三元组门禁用 `isAtLeastByTriple`，更新方向用 `isNewer`）；main.js 的 `compareVersions` 只许比较壳自己的 `v1.2.3` 标签。**更新方向守卫**：`updateAvailable` 与启动自动更新都要求 `isNewer(latest, installed)`——渠道切回/dist-tag 回移绝不能把旧版当更新装；用户显式点的安装不受挡。

原理与细节 → [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §1。

### 1b. DSH 运行时 = 内置独立 Node（首选）+ Electron 内嵌 Node（回退）

`dshRuntime()` 优先级：`DSH_DESKTOP_NODE`/`npm_node_execpath` 覆盖 → 内置 node（`build/node/<平台-架构>`，`npm run fetch:node`）→ Electron 内嵌。红线：

- 内置独立 Node 是**无弹窗方案**根基（Console 子系统 + CREATE_NO_WINDOW 整树继承无窗口控制台；Electron GUI 子系统无控制台可继承 → 每条命令弹窗）——**勿移除**。安装器与核心共用同一 runtime，`windowsHide:true` 全链路。
- **版本探测读 `.version` 标记文件**（fetch-node.js 与二进制同事务写入、随包分发），不再同步 spawn `node --version`（曾占每次核心 spawn 180–760ms 冷启动，AV 扫描首次进程诞生）；标记缺失/解析失败才回退 execFileSync 探测；`dshRuntime()` 结果进程级记忆化。
- spawn 参数固定带 `--expose-internals`（放 bin.js 之前）：rc.7+ 核心 HMR 硬要求，没有它核心启动后崩死；对新老核心安全、无需门禁。
- **核心保持 100% 原始，绝不打补丁**；原生包全是 NAPI（引入 NAN 包会破坏内置 Node 方案）。
- **URL 提取必须保完整 token**（`url-extract.js`）——改 URL 相关先跑 `node scripts/test-url-extract.js`，绝不要改回"只到端口"。

PE 子系统分析、fetch-node 细节 → [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §1b。

### 1c. 继承终端 Profile（设置"继承终端 Profile"默认开）

主进程 spawn DSH **之前**跑用户登录 shell 导出环境变量合并进 `childEnv()`（mac 从 Dock 启动是裸环境，MCP 起不来）。语义 = **用户环境优先、Profile 只补缺**，但 Profile 的 PATH **前置**；Windows 跳过。开关 `inheritTerminalProfile` 存 `update-settings.json`，切换后下次 DSH 重启生效。

### 1d. 把 dsh CLI 加入用户 PATH（设置「把 dsh 命令加入 PATH」默认开）

壳自己托管 DSH 核心（`<userData>/dsh` 的私有 npm 树）并用内置 Node 直跑，**终端里因此没有 `dsh` 可用**；而核心自己的 CLI（`dsh plugin --profile <name> …`）是官方推荐的操作入口。壳因此发布**一个 shim**（`<userData>/bin` 下的 `dsh`，Windows 另有 `dsh.cmd`），并把**那个目录**前置进用户 PATH。开关 `cliOnPath` 存 `update-settings.json`，**默认开**（`!== false`），设置页在「桌面版」分区。红线：

- **只发布 `dsh` 这一个名字，内置 Node / pnpm 绝不进 PATH**——用户的 `node` 必须还是用户自己的（§1b 红线不变）；`<managed>/node_modules/.bin/dsh.cmd` 也不能直接用：它调 PATH 上的 node、同目录混着几十个别的 bin、核心更新时目录被 park 到 `dsh.prev`。
- **shim 内容在生成时硬编码当前 `dshRuntime()` 的 node 与 `resolveDSHBin()` 的 bin，`--expose-internals` 必须排在 bin 之前**（核心 rc.7+ 硬要求，缺了启动后崩死）；node / bin 不存在时给 ASCII 友好报错并 exit 1；**每次核心 spawn 后重新生成**（首启 / 重启 / 核心更新 / 回滚都会刷新），但**内容逐字节相同就不重写**——`dsh.cmd` 正被 cmd 占用时 rename 会 EPERM；更新窗口期只报友好错误，**绝不指向 `dsh.prev`**。
- **Windows 只改用户级 `HKCU\Environment\Path`，读 / 写都走 `reg.exe`（argv 逐个传，不经 cmd）**：**原样保留注册表类型**（REG_EXPAND_SZ 绝不能降级成 REG_SZ）且**不展开 `%VAR%`**；条目不加引号、不带尾分隔符；已在下标 0 则不动（在别处则挪到最前并去重）；超 16384 字符**拒绝写入**；写前落 `<userData>/cli-path-backup.json`（不存在才写）；写完用 PowerShell `-EncodedCommand` 广播 `WM_SETTINGCHANGE("Environment")`（广播失败只记日志）；**禁用 `setx`（1024 截断 / 丢类型）与 `[Environment]::SetEnvironmentVariable`（写入时展开 `%VAR%`）**；**绝不动系统级 PATH**——系统级里有 `dsh.*` 只能在设置页提示（`cliPathShadowed`）。
- **读 Windows PATH 必须列整个 `HKCU\Environment` 键（不用 `/v Path`）**——`reg.exe query … /v Path` 对"值不存在"和"读取失败"**都退出 1**，分不清"用户没有 PATH"和"我们读不到"；旧实现把后者当成空 PATH，会把用户 PATH 整个替换成只剩 shim 目录（备份里记的还是空串）。现在读整键，**读取失败或类型异常一律拒绝写入 / 拒绝移除**（宁可不动，也不毁用户的 PATH）。
- **macOS 只改 rc 文件**：幂等标记块（`# >>> dsh-desktop (dsh CLI) >>>` … `# <<< dsh-desktop (dsh CLI) <<<`）追加到 `~/.zshrc`（**不存在则新建**——全新 macOS 账户通常没有）与已存在的 `~/.bash_profile` / `~/.bashrc`；**不做 `/etc/paths.d`（要 root）、不做 `launchctl setenv`（只影响 GUI 进程且不持久）；fish 不支持**。
- **Linux**：标记块只追加到**已存在的** `~/.profile` / `~/.bashrc` / `~/.zshrc`（绝不凭空造 rc 文件）；另外在 `~/.local/bin` 建指向 shim 的符号链接（覆盖不读 rc 的场景）——**别人的 `dsh` 绝不覆盖**（报 conflict），我们自己的悬空链接会重新指向。
- **POSIX 写入必须原子**：首次改动前把原文件备份到 `<userData>/cli-path-backup/`（**只备一次**）；符号链接的 rc 写到**真实文件**；同目录临时文件 + rename 原子替换并保留 mode；单个文件失败不连累其它；`<userData>/cli-path-state.json` 记录我们创建的文件。
- **只有完整的标记块才算我们的块**：`RC_BEGIN` 到文件末尾没有 `RC_END`（误粘贴 / 写了一半）时**原样保留并跳过该文件**——旧实现会把那行之后的用户内容全删。`removeRcFiles` 现在**只清掉已了结文件的 created 记录**，失败的文件保留以便重试。
- **门禁三档，但 `dev` 档连 shim 都不写**：`DSH_DESKTOP_CLI_PATH=0` → env-off（**仍写 shim**，只是不碰 PATH / rc）；设了 `DSH_DESKTOP_USER_DATA` 且 `DSH_DESKTOP_E2E_CLI_PATH !== "1"` → isolated（**仍写 shim**）；`!app.isPackaged` 且 `DSH_DESKTOP_CLI_PATH !== "1"` → dev（**shim 也不写、什么都不碰**）。**dev 与打包版共用同一个 `<userData>`**（实测 `electron .` 的 userData = `%APPDATA%\DeepSeek Harness Desktop`），所以 dev 跑绝不能覆盖已安装应用发布的 shim——否则用户的 `dsh` 会被悄悄指到开发检出里的 `build/node`。**门禁拦下"移除"时同样什么都不动**：不改 PATH / rc、**不删 shim**、不删备份（删了 shim 会让 PATH 留下悬空条目）。**e2e / repro 脚本必须继续带 `DSH_DESKTOP_USER_DATA` 隔离**——开关默认开，不隔离就会去改真实用户环境；专门测 PATH 的 e2e 才显式设 `DSH_DESKTOP_E2E_CLI_PATH=1` + `DSH_DESKTOP_CLI_PATH=1`，并且**必须备份 / 还原**。
- **对 DSH 自身的影响**：`childEnv()` 在 `cliOnPath` 为真时把 shim 目录**前置**进核心子进程的 PATH（Windows 先大小写不敏感找 `Path` 键，**不新建重复键**），所以 DSH 里的 agent / MCP 子进程立刻能用 `dsh`；**内置 node / pnpm 仍然不进 PATH**。
- **不改核心**：核心保持 100% 原始（§1b），`dsh plugin` 仍依赖用户自己的 pnpm。
- **关闭 = 完整回滚**：Windows 移除 PATH 条目（**按原注册表类型写回**）+ 广播；POSIX 剥离标记块（**我们创建且只剩空白则删文件**）+ 删符号链接；**只有全部成功**才删 shim 文件（目录空则删目录）与备份 / state 文件——任一步失败就**全部保留**（PATH 或 rc 还指着 shim 时删掉它会留下悬空条目；备份是用户环境原貌的唯一记录）。
- **卸载钩子只存在于 Windows NSIS 安装版**（`npm run dist:win`）：`build/installer.nsh` 的 `customUnInstall` 在卸载 section **末尾**跑一个**自包含**的 PowerShell 脚本 `build/dsh-cli-path-uninstall.ps1`——那时 `$INSTDIR` 已被删、带 `--delete-app-data` 时 `%APPDATA%\<productName>` 也已被删，**脚本不能依赖安装目录里的任何东西**（别想从那里跑 node 或应用代码）。portable 目标、macOS、Linux **没有卸载器**，行为不变（rc 标记块 / `~/.local/bin/dsh` / `<userData>/bin` 卸载后仍在，要手动清理）。
- **卸载脚本必须纯 ASCII**（它被嵌进卸载器，makensis 用 `-WX` 编译、警告即错误），且**不得出现 HKLM / LocalMachine / setx / SetEnvironmentVariable**；守卫 `scripts/test-uninstall-hook.js`（并入 `npm test`）。
- **脚本 `param()` 里烤进去的默认值**（`-ShimRel` = `<productName>\bin`、`-AppProcess` = `<productName>`）必须与 `package.json` 的 `productName` 一致（它决定 `<userData>`）；**安装器从不传这三个参数**（`-ShimRel` / `-AppProcess` / `-HiveSubKey` 只给真机 e2e 把同一个脚本指向沙箱用）。
- **升级必须跳过**（卸载器带 `--updated` 或 `${isUpdated}` 为真时，钩子只打印一行、什么都不改）——否则每次覆盖升级都会把用户的 `dsh` 撤掉，直到新版首次启动才恢复。
- **"clean" 的定义 = PATH 条目可证明已消失**（读成功 + 写成功 + 回读逐字节一致）；**只有 clean 才删 shim / 备份 / state**（否则会留下悬空条目）。钩子**不删** `<userData>\dsh`（托管核心）等用户数据——那仍由卸载器的 `--delete-app-data` 决定。

验证状态：Windows 真机已验证（`npm run test:e2e:cli-path`，覆盖 **写入 / 关闭回滚 / 幂等 / 三档门禁** 四条链路）；Linux 只在 WSL 里用临时 HOME 验证过；**macOS 分支未在真机验证**（纯函数层有零依赖单测 `scripts/test-cli-path.js` 覆盖）。

**卸载钩子验证状态（2026-12-24）**：Windows 真机已验证——`npm run test:e2e:uninstall-cli-path`（63 条断言）：用 electron-builder 缓存里的 makensis 把**同一份 `build/installer.nsh`** 编成最小安装器，**真装真卸**跑 写入 / 幂等 / 升级跳过 / 应用数据已删 四条链路；再直接跑脚本验全部拒绝分支（类型异常 / 键读不到 / 应用还在跑 / 三个入口守卫）与 REG_SZ 类型保留；结束时断言真实 `HKCU\Environment\Path` 与系统级 PATH 逐字节未变。`npx electron-builder --win nsis`（`-WX`，两遍 makensis）编译通过，且构建出的**真实卸载器 exe 内嵌的脚本与 `build/dsh-cli-path-uninstall.ps1` SHA-256 一致**。**未做**：没有在本机跑真实安装包的卸载（那会覆盖已装应用）。

**卸载清理（仅 Windows NSIS 安装版）**：卸载桌面端时，钩子会自动删掉用户 PATH 里的 shim 条目、`<userData>/bin` 下的启动器与备份 / state 文件；**升级（覆盖安装）一律跳过**，不会把用户的 `dsh` 撤掉。portable / macOS / Linux 没有卸载器，那三处的残留仍需手动清理。机制、执行顺序、红线与限制 → 主题文档 §1d。

机制、三端差异、门禁、备份与还原、验证矩阵 → [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §1d。

### 2. 客户端插件挂载（`prepareDesktopPlugin` + `--patch`）

红线：

- patch 新增行用 **`- insert:`（值必须是列表）**，普通 `- id:` 是覆盖；写成单映射核心 exit 1。`--patch` 必须放 `--profile` **之前**。
- client bundle 必须经 `window.__ModuleLoader__.load({id, factory})` 注册；`package.json` 的 `exports` 必须含 `"./package.json"`；访问 `ctx.slots` 必须 `exports.inject = ["slots"]`。
- 设置导航图标：核心 ≥0.2.2-rc.1 必须用 `settings.section.icon`，注册 id 与目标 `settings.section` 完全一致（核心在该槽声明后把图标包进 `span.navIcon`；旧 `button>svg:first-child` 已匹配不到，会残留双图标）。旧核心的 MutationObserver + CSS mask 只作回退，新槽回调注册图标前必须 dispose 观察器并清 marker；绝不让两套方案同时作用于新核心。回退 sync 仍需**早退 + 跳过冗余写**。守卫 `scripts/test-settings-nav-icons.js`。

挂载机制、bundle 正确格式 → [docs/agents/plugins-and-market.md](docs/agents/plugins-and-market.md) §2。

### 2b. 内置插件市场（dshmarket，`prepareBundledMarket`）

红线（全部实测大坑）：

- 从 asar 复制**必须用逐项 asar 安全原语**（`copyDirRecursive`）——`fs.cpSync` 递归抛 ENOTDIR；暂存失败**非致命**（勿改回 throw）。
- `allowRestart: false` 必须带，**用户自装市场也不例外**（覆盖行强制；否则替身核心孤儿 + 端口死锁）。
- 用户已自装时**绝不重复挂载**（`- insert:` 是无条件追加）；自装检测**先于** `bundleMarket` 开关。
- 核心 ≥0.1.2 自动挂载 profile 包 → 用覆盖行；0.1.1.x 维持 `- insert:`。**两个版本门禁别合并成无条件覆盖行**（0.1.1.x 上覆盖行找不到目标，市场消失）。
- 只暂存 dshmarket + js-yaml + undici + argparse 四包；**不要**把 `@deepseek-ai/*` 拷进 profile（核心包第二实例）。

三态返回、收养外部重启、spawnSerial 代际校验、exit 晚到常态、taskkill 兜底、插件故障自动恢复（证据窗两条铁律）、e2e 钩子 → [docs/agents/plugins-and-market.md](docs/agents/plugins-and-market.md) §2b。

### 2c. 鲸港 Web 引导插件（whaleharbor-promo）

红线：`dsh.bundle` 清单勿删（收录门槛）；发布走 **`whaleharbor-promo-v*` 标签**（裸 `v*` 已被桌面壳构建占用），npm 走 OIDC Trusted Publishing（Node 24 勿降 20）；下载链 SHA-256 校验失败**隔离坏文件**（尺寸匹配短路会死循环）；架构探测走 `env.archProbe` 竞态 + 服务端 resolving 阶段重选资产；镜像表/30s 超时/arm64 资产规则与 main.js 是**两份拷贝**，改动必须两边同步。

全部细节 → [docs/agents/plugins-and-market.md](docs/agents/plugins-and-market.md) §2c。

### 3. Electron ↔ DSH 通信（三条通道）

| 通道 | 方向 | 用途 |
|---|---|---|
| `preload` 的 `dshDesktop.*` IPC | 渲染进程→主进程 | 窗口控制、设置读写、更新、重启 |
| `dsh:update-state` 事件 | 主进程→渲染进程 | 推送版本/设置状态给插件 UI |
| **RPC 桥** `127.0.0.1:<随机端口>` | DSH Host 进程→主进程 | `bridge.register` / `notify.show` / `tray.setMenu` / settings KV / `window.*` / 浮窗 |
| **反向事件通道** | 主进程→DSH Host 进程 | 托盘点击/壳事件回投 |

红线：

- **只有主 agent 才能通知**（`isSubagent()` 过滤 session header）；`approvalPending` 的清零也必须在过滤**之后**（subagent 事件曾误清托盘"待确认"）。
- 桥安全模型：仅 127.0.0.1 + 每启随机端口/token + 外部 Origin 403 + 4KB 上限 + 焦点抑制；**桥始终监听**（勿按 taskNotify 门控）；`force:true` 只绕焦点抑制；legacy `{kind,summary}` 路由与未知 kind 丢弃行为不回归。
- `writeSettings`/`pluginSettingsSet` 必须合并 `readRawSettings()` 的 **raw 对象**（`readSettings()` 定形视图会擦掉 plugins 桶）；写失败经 IPC 返回 `writeError` 给设置页提示。
- 浮窗是壳的资产、随核心代际关停；主窗口真关闭必须 `closeAllFloatWindows()`（否则 window-all-closed 永不触发、应用退不出去）。
- 插件设置 UI 唯一扩展点 = 核心 `settings.section` 整页槽；**刻意不做行级 schema 层**（勿重新引入）。
- 主窗口有 `will-navigate` 防护：只放行 `file:` 与 `127.0.0.1|localhost:<port>/`（任意 path，兼容 token 跳转），其余 preventDefault——preload 桥不能被带去外部源。

协议全文（notify/tray/KV/window.*/事件总线/浮窗/生命周期/导航防护）→ [docs/agents/rpc-bridge.md](docs/agents/rpc-bridge.md)。

### 4. 窗口控制条（沉浸式，不重叠）

红线（全部实测大坑，勿退回旧方案）：

- 控制条从侧栏右缘开始（JS 测量），侧栏通顶；**不要**"整 AppFrame 下移"方案。
- 拖拽区是**细条 + `topClearance()` 运行时量高**，勿改回整条 36px；主条 clamp 6–16px 上限是故意的；勿给侧栏容器加 drag。
- macOS 吞点击坑：容器不带 app-region，独立细条承载 drag，按钮显式 no-drag。
- 控制条经 `ReactDOM.createPortal(..., document.body)` 渲染；**绝不手动 appendChild React 管理的节点**（调和 NotFoundError，按钮全灭）。
- 0.1.5+ 金刚键 = 原生风格 28px 角落小组件 + **常量** `margin-right:80px`（常量不测量）；该 80px 规则**必须带 `[data-dsh-desktop-corner]` 限定**（不限则没有金刚键时头部仍留 80px 空洞）；右栏打开时 corner 座位必须整条 `display:none`（slot outlet 恒留 `display:contents` 锚点 div，核心 `:empty` 永不命中；**勿用 `:has()` 探测 corner 内容**——Chromium 跨该锚点的 `:has()` 失效重算不可靠，2026-09 实测把收起态展开按钮误藏——现行方案：MutationObserver（`data-sidebar-right-open`/`hidden`/`aria-hidden`）+2s 轮询只把**当前可见**面板的 `data-sidebar-right-open` 镜像成 `<html data-dsh-desktop-rightbar-open>` 状态标记，CSS 按标记隐藏，否则头部残留 88px 死区）；**LEGACY(≤0.1.4) 完全保持现状**；模式判定权威信号 = 版本三元组 ≥0.1.5（DOM 标记只做解析前兜底；版本解析成功后 body 级观察者即 disconnect）。
- **金刚键 vs 自动化任务详情页右上角按钮（2026-10-20 修）**：schedule 的「任务管理」整页注册在核心 `main` 槽，右半详情面板顶栏的操作组（关联会话/更多/关闭）就落在窗口右上角，与固定浮层的金刚键**重叠**（浮层 z-index 顶格→按钮被盖+点击被吃）。避让与右栏 chrome 同一把尺子：操作组 `margin-right: calc(var(--dsh-desktop-controls-clear) - var(--detail-gutter))`——**留白相消**，按钮组右缘恒为 W−108（小组件左缘再往左 8px），核心改留白只是间隙变宽。选择器只认 schedule 的稳定属性 `data-detail-tab`（`:has(> [data-detail-tab]) + :last-child`），并三重限定：`[data-slot="main"]`（右栏抽屉里同一组件在 dock 条之下 y≥38，不重叠**不该被推**）/ `[data-rightbar-collapsed]`（右栏开着本就不撞）/ `[data-dsh-desktop-corner]`（MODERN 标记，LEGACY 不触发）。**勿**改成裸 `margin-right:108px`（随核心留白偏移）。守卫 `scripts/test-corner-avoidance.js`（已并入 `npm test`）。
- Session log 隐藏规则只限桌面（`data-dsh-desktop` 标记）；原生逃生通道（Ctrl+M/W、mac 编辑菜单角色）必须保留。
- **金刚键占位状态必须同源（2026-10-23 修：用户报「金刚键导致部分 UI 错乱，息屏恢复/插件 client 刷新后发作，Ctrl+R 才恢复」）**：避让体系有三份状态——金刚键组 DOM、`<html data-dsh-desktop-corner>` 标记（"右上角被占"）、`--dsh-desktop-controls-clear`（占位宽度 108px）。**旧实现把后两者分给两处不相干的代码**：占位宽度由 `sync()` **JS 实测**后写进 `<html>` **内联 style**，而插件 cleanup 会 `removeProperty` 掉它；标记由 effect 设置却**从不清理**。二者因此能互相打架，且**只有整页刷新能复位**：占位宽度一缺失，核心侧规则退化成 `calc(0px − var(--detail-gutter))` = **负外边距**，把核心自己的按钮**往右推进金刚键带**（实测右栏「收起」按钮 margin-right 108px→0px、位置 x=1504→1612、**与金刚键重叠 26px**，被盖住且点击被吃）；标记一泄漏，核心继续为一个**已不在屏幕上**的小组件让路（头部 80px 空洞）。**现行**：占位宽度改为**样式表常量** `[data-dsh-desktop][data-dsh-desktop-corner]{--dsh-desktop-controls-clear:108px}`（与标记同源，不可能不一致）；标记**随小组件一起摘除**（effect cleanup + `apply()` cleanup 各一次）；避让规则再包 `max(0px, calc(...))`——变量缺失时退化成"不避让"而非"往右撞进金刚键"。**勿**把占位宽度改回 JS `setProperty` 发布，**勿**让标记脱离小组件单独存活。守卫 `scripts/test-corner-avoidance.js`（已并入 `npm test`）另锁「不由 JS 发布 / 标记有 cleanup / 规则永不为负 / 头部 80px 规则带标记限定」四条。真机复现台 `scripts/repro-corner-hmr.mjs`（Edge 无头 + CDP + 仿真 preload 桥；`stale` 场景直接量重叠像素）。
- **版本通知与右栏可见性（2026-10-27 修）**：`placementStore.setVersion()` 必须**直接 `publish()` 版本结果**，不得借道会在 `versionModern` 落定后早退的 DOM fallback `notifyDomChanged()`——否则首帧 DOM 判定会被永久冻结。右栏标记只认**当前可见**的 open 面板：核心会保留其他会话的 `hidden` 子树且仍带 `data-sidebar-right-open`，裸 `document.querySelector()` 会把它们误判为当前右栏展开，持续隐藏当前会话的展开按钮；观察器必须同时监听 `hidden`/`aria-hidden`，2s 轮询仅作插入前赋值的兜底。**这两条不改变上一版 108px CSS 常量与标记同源方案。** 行为守卫 `scripts/test-placement-rightbar.js`（已并入 `npm test`）直接执行生产函数，锁版本通知、可见/隐藏面板混合语义。
- `sync()` 测量**先读后写 + rAF 合并 + 侧栏失联自愈**（2026-09-16 优化，测量语义未动）。

完整方案与废弃方案史 → [docs/agents/desktop-ui.md](docs/agents/desktop-ui.md) §4。

### 5. 托盘 + 常驻通知栏

托盘图标在**开启设置当下**创建（勿只在关闭时建）；macOS 用模板图 `tray-iconTemplate(.png/@2x.png)`；一切退出路径先 `isQuitting = true`；托盘内置「重启核心」与设置页按钮同一链路，`restartDSH()` 忙时静默 no-op 返回 false。细节 → [docs/agents/desktop-ui.md](docs/agents/desktop-ui.md) §5。

**快捷键唯一来源 = `restartCoreAccelerator()`**（app 菜单注册处与托盘展示处都读它，勿各写一份字面量）：**Windows/Linux `CmdOrCtrl+Alt+Shift+R`、macOS `Control+Alt+Shift+R`（⌃⌥⇧R）**。两端都是**三修饰键**——那是结构性空位（`protocol.js` L200 对 win/mac 的 `modifiers.length >= 3` 直接 `return null`，任何 ≥3 修饰键组合都不被 DSH 保留，浏览器/系统也够不着）。更短的组合全被占着，且**占用分布在两个只扫一处就发现不了的世界**：Electron 原生侧 = 我们自己 `buildMenu()` 的 `{ role: "reload" }`（⌘R）与 `{ role: "forceReload" }`（⌘⇧R）；DSH 侧 = 右栏 refresh（本壳里跑 **web** runtime，preload 不暴露 `keyboard` 桥，desktop 分支会直接抛异常，故取 web 变体默认 `primary+alt+KeyR` = ⌘⌥R）。**mac 为什么用 ⌃ 而不是 ⌘**：`⌘⌥⇧R` 难受的根因不是"三个修饰键"，而是 **⌘ 和 ⇧ 都在右手小指下、必须叠键或换手**；`⌃⌥⇧R` 四个键分处两只手（⌃左小指 / ⌥左拇指 / ⇧右小指 / R左食指）零叠键，且修饰键名字与 Windows 端逐字一致。**勿退回 `⌥` 不带 `⌘` 的组合**（`protocol.js` L221 保留整个重音死键命名空间，⌥+字母在 mac 上本身就是特殊字符输入）。**CI 守卫 = `scripts/test-shortcut-collisions.js`**（已并入 `npm test`）：把该 chord 与 main.js 里所有显式 `accelerator:` 字面量、以及所有在用的 Electron `role` 的**默认**加速键逐平台求交集，并校验 ≥3 修饰键与 L221 保留族；任何交集立刻红。**改这个键之前先看它，别再只扫 DSH 核心树**——v1.10.5 就是因为只扫了核心树、把"核心没占 ⌘⇧R"误当成"没人占"，结果与自家 `{ role: "forceReload" }` 撞车。设置页说明文案分 `core.shortcut.win` / `core.shortcut.mac`（zh/en × 2，`locales.js` + `client.js` 内嵌副本同步，由 `scripts/test-locales.js` 四条字面量断言钉死）。

### 6. 阻止休眠 / 任务通知 / 设置持久化

- 阻止休眠：`powerSaveBlocker` prevent-app-suspension；设置项全部存 `%APPDATA%\...\update-settings.json`。
- **`parseSettingsText`（settings-json.js）剥 UTF-8 BOM 勿删**——一个 BOM 曾让全部设置静默回落默认值（2026-09 实测；行为锁在 `scripts/test-settings-json.js`）。**脚本写 UTF-8 一律 BOM-free**：`[System.IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($false)))`。
- BOM 的第二个受害者是 profile 插件的 `package.json`（typert-loader 裸 JSON.parse → 核心 exit 1，plugin-recovery 归因为系统包、不误卸）。

### 6b. 核心更新渠道（稳定版 latest / 体验版 next / 实验版 alpha）

`coreChannelTag()`/`coreSpec()` 把渠道映射为 npm dist-tag；**安装、版本检查、自动更新全走当前渠道**；`DSH_DESKTOP_SPEC` 优先。渠道暂无发布版本 → `queryLatest` 返回 null → 显示"已是最新"，不报错。切换渠道立即重查刷新显示。UI 文案在 client.js 的 `CORE_CHANNELS`/`CHANNEL_LABEL`。

### 6c. 界面 i18n（locales.js + 内嵌副本 + sync 守卫）

- **唯一源 = `locales.js`**：纯函数模块导出 `t(key, locale, fallback?, vars?)` + `detectLocale(acceptLanguage)` + `SUPPORTED_LOCALES`（`["zh-CN", "en-US"]`，新增语种先扩这里再加词典）；未知 key 永远不抛、走 `fallback` → 默认 locale → key 本身（可定位的「红色」调试位）；不支持的 locale 全部回落到 `zh-CN` —— **永远不要**把不在 SUPPORTED 列表的 locale 直接透传给用户（暴露没翻译的语种比强行翻译更糟）。
- **三处必须内嵌副本**：`splash.html`、`dsh-desktop-plugin/client.js`、以及任何未来加的"不能 `require()` 的渲染端"。每个副本顶部都带 `I18N = { ... }` 副本 + 极简 `t()` 函数，**与 `locales.js` 字节级同步**。CI 守卫 = `scripts/check-i18n-sync.js`：用 brace+string-aware extractor 抓出每个副本的字典，逐 key 与 `_DICTIONARIES` 比对；任何 drift 立刻红。改 i18n 三步：① 改 `locales.js` 源；② 同步复制到所有内嵌副本；③ 跑 `npm test`（含 `check-i18n-sync`）确认绿。
- **locale 三处下发**：① `app.getLocale()` → `currentLocale()` → `getThemeSync().locale` → splash 在首帧前消费，避免主题 + 语言双闪烁；② `pushUpdateState().locale` → renderer 侧 `useLocale()`；③ `<html lang>` 由 renderer 同步设、`registerSettingsNavIcons` 监听 `MutationObserver` 在 locale 切换时清旧 marker 重匹配。`DSH_DESKTOP_LOCALE` 环境变量覆盖系统 locale（CI / 调试用）。
- **DSH slot label 是注册时一次性**：ctx.slots.register 的 `label` 字段由 DSH 内部缓存、不响应运行时 locale 切换。slot 注册时用 `resolveInitialLocale()` 拿当前语种——**优先走 `getThemeSync().locale`**（sendSync IPC，注册时刻唯一可靠的同步信号；`<html lang>` 在 DSH 文档刚加载时尚未就绪，异步 `getUpdateState` 更没回来，曾导致 en-US 用户 slot label 永远落 zh-CN）；运行时切语种需要重启 DSH 才生效（**刻意保留**，避免 DSH 内部多处缓存 label 不一致）。设置 nav 行匹配（`registerSettingsNavIcons`）则完全跑 `MutationObserver`，每次按 `<html lang>` 当前值重算标签、不匹配即摘除旧 marker。
- **locale 切换不重启壳**：locale 变化仅推送 `dsh:update-state.locale` + `dsh:theme.locale`；壳进程本身不动；renderer 自己重新渲染。
- **i18n 测试必锁**：新增 key 必须在 `scripts/test-locales.js` 里加断言（至少 zh-CN + en-US 两条），否则该 key 实际是"默默未翻译"。

### 6d. 电池友好（powerplan.js + powerMonitor + renderer 电量上报）

- **唯一源 = `powerplan.js`**：`decidePowerPlan({onBattery, levelPercent}, mode)` 纯函数（`mode ∈ {"auto","lowpower","off"}`），`LOW_BATTERY_THRESHOLD === 20`（exclusive：`20%` 不算低电）。无效输入永不抛，未知 mode 回落到 `"auto"`。`formatPowerHint(plan, locale)` 给托盘 tooltip 用，⚡ 前缀写在 helper 里（不在词典），保证各语种一致；电量未知时降级短标签 `power.lowpower.short`（绝不渲染 `?%` 或裸 `{level}` 占位符）。
- **三档语义不可改**：auto = 未插电 + 电量 < 20% 时低功耗；lowpower = 强制低功耗；off = 强制正常。**auto 永不主动把电池良好的笔记本降级**（兜底：`levelPercent=null` = 电量未知 = 始终 normal，绝不误报）。
- **主进程没有电量 API（2026-09 对照 electron.d.ts 实证）**：`powerMonitor` 的电池面只有 `isOnBatteryPower()`（方法）+ `onBatteryPower`（属性）+ `on-battery` / `on-ac` 两事件；**不存在** `getBatteryLevel`、`isOnBattery`、`battery-changed`（草稿调用过这些幻影 API，auto 静默失效——勿再引入）。**电量唯一来源 = renderer 上报**：splash 启动即报一次、DSH 长驻页面订阅 `chargingchange`/`levelchange` 持续报，走 `dsh:batteryReport` IPC（入口校验：非法形状丢弃、电量钳 0–100）；未上报前安全默认 normal。**只在 mode 变化时调 `refreshTrayTooltip()`**（setToolTip 触发平台重绘，别刷屏）。
- **两条广播路径**：① `pushUpdateState().powerPlan` 给 renderer（设置页「当前：…」提示 + 托盘 tooltip）；② `childEnv().DSH_DESKTOP_POWER_PLAN` 给 spawn 出去的 DSH 核心（whpromo 等下游插件启动期读 env；本期只发信号，whpromo 实际轮询逻辑在其独立仓库独立发版）。**env 是 boot-time 信号**，运行时切档靠 IPC。
- **IPC `dsh:setPowerSaveMode`**：白名单 `["auto","lowpower","off"]`，无效值在 read 端 fall back（永不 reject —— 与 `coreChannel` 同语义）。
- **测试必锁**：`scripts/test-powerplan.js` 覆盖三档 × 边界（19% / 20% / null level / 无 level 字段）+ tooltip 本地化与短标签分支，缺一不可；真机闭环 `npm run test:e2e:i18n-power`（种子 lowpower → 日志 + spawn env 断言；`DSH_DESKTOP_LOCALE=en-US` → `ui locale: en-US`）。**e2e 脚本红线：spawn 必须带 `DSH_DESKTOP_USER_DATA`/`DSH_DESKTOP_HOME` 隔离——漏传会撞用户真实单实例锁静默退出，隔离日志永远为空（2026-09 实测大坑）。**

### 7. 图标

源 = `build/whale.svg`；`npm run icon` 用 `@resvg/resvg-js` 光栅化（**不要用 Electron 离屏渲染**，>128px 崩）；electron-builder 自动转 .ico/.icns；Windows 任务栏图标开发态显示 electron 默认（固有限制）。

### 8. 启动页 = 错误面板 + 进度（splash.html）

红线：**CSP 必须含 `script-src 'unsafe-inline'`**；一切启动/崩溃/安装失败走页面错误面板（`dsh:startupError` + `dsh:startupChoice`，可复制错误），**绝不弹原生模态框**；`did-fail-load`/`render-process-gone` 回退 splash；安装进度用共享**异步** size meter（勿改回同步 dirSizeSync 轮询——曾烧主进程 40% CPU）；端口占用预检 + 换端口面板；安装"成功"但定位不到核心时弹错误面板（勿静默返回）。**下载黑洞节点四道防线**（120s fetch timeout 勿改回 30s、逐行输出、看门狗只在 `downloadStarted` 后武装、更新前也探测镜像）→ [docs/agents/desktop-ui.md](docs/agents/desktop-ui.md) §8。

### 9. 更新安全（先停 DSH 再装）+ 三重防线

- 更新 = `killDSH()` → 安装（带进度）→ `restartDSH()`；**只重启核心，不重启壳**；失败面板提供 重试/换镜像/用当前版本继续/退出。
- **三重防线勿删**：① park 到 `dsh.prev`，回滚用**换名** rename（**绝不能先 rmSync 再 rename**——Windows delete-pending 实测 3/3 失败）；② 冒烟启动 `smokeBootDSH` 三必须（一次性 home、剥 `DSH_DESKTOP_PORT`、探针用带 token URL）；③ 冒烟失败自动回滚（killTree 等死透再做文件手术）。
- 安装器按目标版本线自动选 npm/pnpm（≥0.1.2 → npm；`DSH_DESKTOP_INSTALLER` 覆盖；裸机无 npm → pnpm）。
- **`prepareManagedDir` 每次删 `pnpm-lock.yaml` 勿删**——lockfile 是 peer 偏斜事故（9b）的直接载体。
- **更新全局只有一个任务（`updateTask`，主进程持锁）**：核心安装与鲸港自更新共用一把锁（`setUpdateTask` 是唯一写入口，`pushUpdateState` 把 `updateTask` 广播给渲染端）。忙时 `dsh:installUpdate`/`dsh:downloadShellUpdate` 必须回 `{busy:true}`，**绝不能静默 resolve 成功形状的失败**（那正是"点了没反应"的手感）；侧栏徽章的 busy 判定要放在 `autoUpdate` 早退**之前**——运行中的任务没有"静默"这一说。→ [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §9e。

事故复盘与全部细节 → [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §9。

### 10. 单实例（双击图标防双开）

`requestSingleInstanceLock()` 失败时**必须用 `gotSingleInstanceLock` 标志跳过整个 whenReady 引导**（只 `app.quit()` 不够——第二实例仍会建窗 + 起 DSH 撞端口）；第二实例由第一实例的 `second-instance` 事件恢复窗口。

### 11. 壳自身自更新（GitHub Releases）

`queryShellLatest` 逐源查（直连 → `SHELL_MIRRORS` 镜像前缀）；`shellAssetForPlatform`（规则在 `shell-asset.js`，**勿用裸 `.find(/\.dmg$/)` 误拿 arm64**）；**下载完成必须校验 GitHub 资产 `digest`（SHA-256）才允许启动安装**——镜像（gh-proxy.com）是社区代理，不可信任；`asset.name` 过 `path.basename()` 再拼 temp 路径；`openPath` 失败（杀软拦截）**不退出应用**、错误回设置页；`compareVersions` 只用于壳版本。**HTTP 头 UA 必须用 `SHELL_UA`（ASCII），严禁塞 `APP_NAME`**——APP_NAME 含中文，HTTP 头不允许非 latin1，塞进去 `https.get` 同步抛 `ERR_INVALID_CHAR`：v1.7.0 品牌更名起潜伏（手动检查被 `.catch` 吞成"检查失败"）、1.9.4 的 60s 后台检查定时器引爆成开机崩溃面板；定时器驱动的路径一律加防御性 catch。发布 = `v*` 标签 → build-installers.yml（CI 同时上传 `.blockmap`/`latest.yml` 备用）。**build-installers 发布 job 用内置 `GITHUB_TOKEN`（工作流顶部 `permissions: contents: write` 已授权），不依赖任何仓库 secret——别改回 `secrets.GH_TOKEN` 个人 PAT（v1.10.0 事故：secret 未配/失效 → gh `401 Bad credentials`，Release 发不出去）**。**镜像表/超时与 whaleharbor-promo 是两份拷贝，改动两边同步**。**Linux 打包 job 必须固定 `ubuntu-24.04`**（2026-10-19 起 `ubuntu-latest` 是 26.04 镜像，其 rpm 6.0.1 **忽略 fpm 的 `--define buildroot`** → rpm 里每个文件都 "File not found" → rpmbuild 必挂 → 整个 job 红 → **Release 发不出去**，v1.10.7 就这么失败的）；且 **rpm 目标必须非阻断**（拆独立 step + `continue-on-error`）——一种格式不许拖垮整个发布。**macOS 打包 job 固定 `macos-15`**（`macos-14` 镜像已于 2026-11-02 退役：job 排队 1 秒内报 `The configuration 'macos-14-arm64-us-default' is not supported` 并被取消 → `Publish GitHub Release` 因 needs 不满足被跳过 → **Release 发不出去**，v1.11.0 首发就撞上了；`macos-15` 支持到 2027-11-29，暂不跟随 `macos-latest` = macos-26）。细节 → [docs/agents/install-and-update.md](docs/agents/install-and-update.md) §11。

## 开发 / 运行 / 验证

```bash
npm install          # 装依赖（首次）
npm test             # 全部零依赖单测（url-extract / plugin-recovery / core-version /
                     #   shell-asset / settings-json / locales / powerplan /
                     #   shortcut-collisions / corner-avoidance / placement-rightbar /
                     #   settings-nav-icons / cli-path / check-i18n-sync / 宣传页守卫）——CI 的 ci.yml 每次 push/PR 都跑
npm run icon         # 重新生成图标（改了鲸鱼配色/边距后）
npm start            # 开发运行（frameless 窗口）
npm run fetch:market # 下载内置插件市场到 build/market-plugin/（dist:* 会自动跑）
npm run fetch:pnpm   # 下载内置 pnpm 到 build/pnpm/（dist:* 会自动跑；dev 下不跑则安装回退 npm）
npm run fetch:node   # 下载内置 Node 到 build/node/
npm run pack         # 打包目录到 dist/<平台>-unpacked/（会先 fetch 三件套）
npm run dist:win     # NSIS 安装包（dist:mac / dist:linux / dist:portable 同理）
```

**测试分层（2026-09-16 起）**：

- **CI 可跑**：`npm test` 全部零 npm 依赖，`.github/workflows/ci.yml` 在每次 push/PR 上跑它 + 对所有追踪 .js 的 `node --check` 语法清扫。**改正则/版本语义/设置解析相关代码，测试必须先过。**
- **必须真机（非沙箱，绝不进 CI）**：`npm run test:e2e:recovery`（插件故障自愈全链路，需 GUI + taskkill）、`npm run test:e2e:i18n-power`（i18n locale + 电源计划全链路）、`npm run test:e2e:float`（浮窗，需对活壳实例 + `DSH_DESKTOP_NOTIFY_TOKEN`）、`npm run test:e2e:cli-path`（`dsh` CLI 的 PATH 发布，见 §1d；**必须备份 / 还原真实用户 PATH**）、`npm run test:e2e:uninstall-cli-path`（`dsh` CLI 的卸载清理，见 §1d；**会临时改真实用户 PATH，必须备份 / 还原**）、`npm run repro:restart-race`、`npm run repro:plugin-failure`。运行时路径默认自动探测（打包安装 / dev 的 `build/node`），可用 `DSH_DESKTOP_TEST_NODE`（node 可执行文件）与 `DSH_DESKTOP_TEST_MANAGED`（DSH 托管目录）覆盖。

**开发运行注意**：

- 默认端口 3080。**如果浏览器里开着另一个 DSH（当前会话），必须先 `$env:DSH_DESKTOP_PORT="3100"` 隔离端口，否则新实例绑定失败**。
- 启动时只隔离端口即可（`DSH_DESKTOP_PORT`），**不要用 `DSH_DESKTOP_HOME` 隔离环境**——用户要看真实 `~/.dsh` 数据。
- 启动/清理进程时**绝对不要碰 3080 的进程**（那是当前运行环境，杀了会中断会话）。只清理桌面应用自己的进程（匹配 `dsh-desktop` / `electron.exe .` / `win-unpacked`）。

### 验证一个改动（推荐顺序）

1. `npm test`（含 node --check 全量语法清扫；本地可只跑 `node --check <改动的js>`）。
2. 改 `dsh-desktop-plugin/` 后：重启应用（`prepareDesktopPlugin` 启动时重拷插件，**必须重启整个应用**才生效）。
3. 改主进程 IPC/设置后：`npm start` 重启验证。
4. 改图标后：`npm run icon`，`npm run pack`，检查 `dist/win-unpacked/*.exe` 图标。
5. 涉及重启/更新链的改动：真机跑 `DSH_DESKTOP_E2E_RESTARTS` 回归钩子。

## 打包已知问题

- **winCodeSign 符号链接失败**：Windows 未开开发者模式时，7z 解压 winCodeSign 无法创建 symlink。解决：开开发者模式；或 `signAndEditExecutable: false` 跳过资源编辑（exe 没图标），再 `node scripts/embed-exe-icon.js <exe>` 手动嵌图标（rcedit 缓存路径可用 `DSH_DESKTOP_WINCODESIGN_CACHE` 覆盖，默认探测 `%LOCALAPPDATA%\electron-builder\Cache\winCodeSign`）。
- **`CSC_IDENTITY_AUTO_DISCOVERY=false`** 跳过代码签名（无签名证书时需要）。注意该开关**不影响 `CSC_LINK`**——配了仍会签名。
- **macOS 未签名导致"已损坏/无法验证"**：三层方案——① `scripts/mac-sign.js`（afterPack）ad-hoc 自签名兜底（"已损坏"→"无法验证开发者"，永不 fail build）；② 自制自签名证书（只在信任它的 Mac 上免提示）；③ 付费 Apple Developer：Developer ID + notarytool 公证（CI 的 CSC_LINK/APPLE_* secrets 已全部接好，配就配全套，只配一半会构建失败；`--deep` 路径仅 ad-hoc 兜底在用，真配证书后走 electron-builder 原生流程）。Windows 侧目前无代码签名（SmartScreen 警告）。
- asar 内容验证：`node node_modules/@electron/asar/bin/asar.js list dist/win-unpacked/resources/app.asar`。
- **`build.files` 是逐文件白名单**——main.js 新增本地 require 模块必须逐个登记（core-version.js / shell-asset.js / settings-json.js / plugin-recovery.js / url-extract.js / cli-path.js 均已登记）；漏登记 = 开发版正常、打包版 `Cannot find module`。

## 宣传页（docs/index.html，GitHub Pages）约定

- **硬性要求：全文零表情符号**——图标一律内联 SVG（Lucide 风格），改完跑 `node scripts/check-docs-page.js`（已并入 `npm test`）。
- 版本/更新日志浏览器端自动 fetch GitHub Releases；**离线兜底内容（`latestVer`/`rel.fallback`）需在发版时手动同步**（曾落后 2 版）。
- 中英双语：`data-i18n` + `I18N` 词典，`localStorage["dsh-desktop-lang"]`；新增文案必须双语同步。
- 视觉验证：无头 Edge 截图需非沙箱；`--dump-dom` 验证动态内容更可靠。

## 常规开发命令

```bash
npm test                 # 全部单测 + 宣传页守卫
node --check <file>      # 单文件语法检查
npm start                # 运行
npm run pack             # 打包目录
```

## 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_DESKTOP_PORT` | 指定端口（默认 3080） |
| `DSH_DESKTOP_HOME` | 覆盖 DSH_HOME（默认 `~/.dsh`；调试隔离用，日常勿设） |
| `DSH_DESKTOP_USER_DATA` | 覆盖整个 userData（托管安装/pnpm store/设置；与 HOME+PORT 组合可完整模拟新用户首启，单实例锁也随 userData 隔离） |
| `DSH_DESKTOP_NPM_REGISTRY` | npm 镜像（默认 npmmirror，国内网络需要） |
| `DSH_DESKTOP_NPM_CACHE` | npm 缓存目录 |
| `DSH_DESKTOP_SPEC` | 覆盖 DSH npm 规格（默认按「更新渠道」tag 组成；设了则优先，调试/CI 用） |
| `DSH_DESKTOP_TIMEOUT` | 启动看门狗超时秒数（默认 1800s） |
| `DSH_DESKTOP_NOTIFY_TOKEN` | **e2e/调试钩子（生产绝不设置）**：钉住 RPC 桥 token |
| `DSH_DESKTOP_INSTALL_ESTIMATE_MB` | 安装进度条估算总大小（默认 250MB） |
| `DSH_DESKTOP_INSTALL_STALL_SECONDS` | 下载无进展判定秒数（默认 120s，超时 kill npm） |
| `DSH_DESKTOP_SHELL_REPO` | 壳自更新的 GitHub 仓库（默认 `MoonlitDropOfBlood/DSH-Desktop`） |
| `DSH_DESKTOP_SHELL_MIRRORS` | 壳自更新镜像前缀（逗号分隔，空串禁用；默认 gh-proxy.com） |
| `DSH_DESKTOP_NODE` | 用真实的 Node 二进制覆盖 DSH 运行时（优先于内置 node 与 Electron 内嵌；调试用） |
| `DSH_DESKTOP_NODE_VERSION` | `fetch:node` 下载的内置 Node 版本（默认 24.22.1） |
| `DSH_DESKTOP_NODE_MIRROR` | 内置 Node 二进制镜像（默认 npmmirror，回退 nodejs.org） |
| `DSH_DESKTOP_NPM` | 覆盖 npm 回退路径要 spawn 的 npm 可执行文件绝对路径 |
| `DSH_DESKTOP_MARKET_VERSION` | `fetch:market` 下载的 dshmarket 版本（默认 1.15.0） |
| `DSH_DESKTOP_PNPM_VERSION` | `fetch:pnpm` 下载的内置 pnpm 版本（默认 10.33.0） |
| `DSH_DESKTOP_INSTALLER` | 强制核心安装器：`npm` / `pnpm`（默认自动，见 §9c） |
| `DSH_DESKTOP_SMOKE_SECONDS` | 更新冒烟启动判定秒数（默认 90s；生产绝不设置） |
| `DSH_DESKTOP_E2E_RESTARTS` | e2e 回归钩子：每次打开 DSH 页后自动跑 N 次真实重启链（生产绝不设置） |
| `DSH_DESKTOP_CLI_PATH` | **`dsh` CLI 发布开关（§1d）**：`1` = 强制开启写入（打包版 e2e 用；也会绕过 dev / isolated 两道门禁），`0` = **关闭 PATH / rc 写入**（shim 仍会生成；只有 dev 档连 shim 都不写） |
| `DSH_DESKTOP_E2E_CLI_PATH` | **e2e 钩子（生产绝不设置）**：`1` = 即使在 `DSH_DESKTOP_USER_DATA` 隔离态下也允许写用户 PATH——只有专门测 PATH 的 e2e 才设，且必须备份 / 还原 |
| `DSH_DESKTOP_TEST_NODE` | 真机 e2e/repro 脚本的 node 可执行文件覆盖（默认自动探测） |
| `DSH_DESKTOP_TEST_MANAGED` | 真机 e2e/repro 脚本的 DSH 托管目录覆盖 |
| `DSH_DESKTOP_WINCODESIGN_CACHE` | embed-exe-icon 的 winCodeSign 缓存根覆盖 |
| `DSH_DESKTOP_LOCALE` | 覆盖界面 locale（默认 `app.getLocale()`；值必须在 locales.js 的 SUPPORTED 列表内；CI/调试用） |
| `DSH_DESKTOP_POWER_PLAN` | **下游只读（主进程 spawn 时写入）**：当前生效的电源计划（`lowpower` / `normal`）；whpromo 等插件启动期读 env 决定是否降级心跳轮询 |
| `WHPROMO_*`（REPO/MIRRORS/RELEASE_JSON） | whaleharbor-promo 插件环境变量（见 docs/agents/plugins-and-market.md §2c） |
