# 安装与更新机制详解（AGENTS.md §1 / §1b / §1c / §1d / §9 / §11 详版）

> 主索引与红线清单在 [AGENTS.md](../../AGENTS.md)；本文承接其完整细节，两处需同步维护。

## §1. DSH 动态安装与定位（main.js `resolveDSHBin` / `ensureDSH` / `installDSH`）

启动时按顺序找 DSH 安装：
1. 应用托管目录 `%APPDATA%\...\dsh\node_modules\@deepseek-ai\dsh`
2. 应用自身 `node_modules`
3. npm `_npx` 缓存里最新的一份完整安装（**复用，避免重复下载**）

找不到就 `pnpm add --dir <托管目录> @deepseek-ai/dsh@latest`（**内置 pnpm**：经 `node <resources>/pnpm/bin/pnpm.cjs` 运行，不依赖 PATH；含 registry 探测 + 失败重试/换镜像）。pnpm 不存在时（未跑 `fetch:pnpm` 的开发环境）回退老的 `npm install --prefix <托管目录> --no-save …`。

**为什么用 pnpm 装核心（实测大坑，勿改回）**：壳的安装形态是"裸目录 + `@latest`"——首次安装没有任何本地状态；更新时新版本的兄弟包依赖区间钉在当次发版线（`^0.1.1-rc.x`），旧 lockfile 照样全部失效，所以**每次都是从零全树解析**。dsh 核心是 ~195 个互相依赖的 `@deepseek-ai/*` 包 + react peerDeps，npm 的 arborist 在这种树上 placeDep 超线性爆炸——实测**仅解析阶段就烧 >10 分钟 CPU 还没跑完**（内置 npm 11.17 与系统 npm 11.9 同样病态，与网络快慢无关）。同机同树实测 pnpm 解析+下载+链接（446 包）：**17.8s**；热 store 更新 **3.5s**。终端 npx/npm"快"只是因为命中 `_npx` 缓存或项目 lockfile，根本没做全树解析。

**pnpm 化要点（main.js `installPlan` / `prepareManagedDir`）**：① 托管目录先补一个最小 `package.json`（`pnpm add` 需要），并**清掉 npm 时代留下的、无 `.modules.yaml` 的 node_modules**（pnpm 只覆盖它认识的包，旧文件会滞留 ~210MB 死重）；② store 固定在 `<userData>/pnpm-store`——必须与托管目录同卷，否则硬链接退化为全量复制；③ 必须带 `--config.confirmModulesPurge=false` 和 `--reporter=append-only`（splash 无 TTY，任何交互提示都会挂死安装；append-only 输出才能被进度日志逐行解析）；④ pnpm 默认不跑依赖的 install 脚本——本树的原生包（koffi/sharp/node-pty）全部以平台预编译包随 tarball 分发，无需脚本，与 npm 时代被 allow-scripts 门禁跳过的行为一致；⑤ `@tanstack/react-virtual` 的宽 peer 区间会让 pnpm 把 react-dom 解到 19.x（react 是 18.3.1）并打一条 "unmet peer" 警告——**惰性无害**（web 客户端是预构建 bundle，服务端不加载 react-dom），`pnpm.overrides` 的 `$react` 语法要求 react 是直接依赖、用不了，别加。⑥ 版本检查 `queryLatest()` 已改为直连 registry 的 `GET /<name>/<tag>`（一次 HTTP，不再 spawn `npm view`）。

**Windows 上 spawn npm 的引号坑（大坑，必读）**：pnpm 主路径经 `node <pnpm.cjs>` 直跑、不经过 cmd，天然免疫此坑；npm 回退路径仍需遵守——**绝不要**把 npm 命令预拼成一个字符串再丢给 `cmd /d /s /c`，例如 `cmd /d /s /c "npm install --prefix "C:\...\dsh" ..."`，也不要用 `JSON.stringify(path)` 给参数加引号——cmd 的 `/s` 引号剥离会弄坏内嵌引号、按空格截断参数，npm 就会收到一个**相对路径** `--prefix "C:\...\DeepSeek`，然后报 `ENOENT: mkdir`，退出码 `4294963238`（只要路径含空格就必炸，例如 `C:\Users\wwhby\AppData\Roaming\DeepSeek Harness Desktop\dsh`）。**正确做法**：每个参数（含带空格的路径）作为独立 argv 传入 `spawn`，让 Node 的 CreateProcess 自动加引号；`--prefix`/`--dir` 传原始路径、不要 JSON.stringify。

**DSH 的 npm 仓库**：`@deepseek-ai/dsh` 发布在官方 **npmjs.org**（`https://registry.npmjs.org`），国内常用 npmmirror 镜像同步。默认 `DEFAULT_NPM_REGISTRY` = npmmirror（国内快），探测/失败时回退 npmjs.org。可用 `DSH_DESKTOP_NPM_REGISTRY` 覆盖。

**不要用 `npx` 启动 DSH**：本机网络下 npx 在线解析 `@latest` 会挂死在 CDN 节点，`npx --offline` 在 npm 11 + 大缓存下病态空转。**直接 `node <bin> web --patch <patch>` 最可靠**。

**rc.8+ 核心会默认打开系统浏览器（桌面壳必须拦截）**：核心 0.1.0-rc.8 起 `web` 命令默认把 URL 交给系统浏览器（`dsh-web-app` 配置 `openBrowser` 默认 true，官方开关 `--no-open`）。桌面壳有自己的 frameless 窗口，`doSpawn()` 固定追加 `--no-open`——但**必须按核心版本门禁**（`supportsNoOpen()`，实现走 `core-version.js` 的 prerelease 感知比较，行为锁在 `scripts/test-core-version.js`）：老核心的 commander 严格解析、遇未知选项直接 `error: unknown option` 退出（实测 rc.7 即炸），所以 <0.1.0-rc.8 的核心绝不能传。

**版本比较统一（2026-09-16）**：`compareVersions`（dot-int，对 prerelease 不敏感）只保留给**壳自己的** `v1.2.3` 标签比较；核心版本一律走 `core-version.js`——`isAtLeastByTriple`（忽略 prerelease，装 npm 门禁/自动挂载门禁语义）、`isNewer`/`compareCoreVersions`（prerelease 感知，`--no-open` 门禁与更新方向守卫语义）。**更新方向守卫**：`updateAvailable` 与启动自动更新都要求 `isNewer(latest, installed)`——dist-tag 回移或从 alpha 切回 latest 时绝不能把旧版当"更新"装回去；用户在设置页显式点的安装动作不受挡（§6b 契约）。

## §1b. DSH 运行时 = 内置独立 Node（首选）+ Electron 内嵌 Node（回退）

**为什么内置独立 Node（2026-08 恢复，曾因 Electron 内嵌够用而移除）**：DSH 核心由壳以 `windowsHide:true` spawn。Windows 控制台行为取决于被 spawn 二进制的 **PE 子系统**：
- **真实 node.exe（Console 子系统）** + `CREATE_NO_WINDOW` → 得到**无窗口控制台**，整棵进程树（沙箱 runner → 受限 PowerShell）都继承它，任何命令都不弹窗口——**且 DSH 核心代码零改动**。
- **Electron 二进制（GUI 子系统，`ELECTRON_RUN_AS_NODE` 当 node 用）** → **永远不会获得/继承控制台**（GUI 进程不参与控制台继承，实测 pids=0），于是沙箱 runner 无控制台可传，受限 PowerShell 子进程只能**自己新建可见控制台窗口**——每条命令弹窗（移除独立 node 后出现的回归，实测确认）。

因此 `scripts/fetch-node.js`（`npm run fetch:node`）把固定版本 Node LTS（`DSH_DESKTOP_NODE_VERSION` 覆盖，默认 24.22.1）下到 `build/node/<平台-架构>/node(.exe)`，经 `extraResources` 以 `<resources>/node/<平台-架构>` 随包分发（`build/node` 全量拷入）。**安装包体积代价 ~30MB（实测 106MB→128MB），换取核心零改动 + Windows 无弹窗**。`bundledNode()` 解析它；`dshRuntime()` 优先级：`DSH_DESKTOP_NODE`/`npm_node_execpath` 覆盖 → 内置 node → Electron 内嵌（回退）。内置 node 版本低于核心要求（≥22.15，`MIN_NODE_MAJOR/MIN_NODE_MINOR`）时自动回退内嵌并记日志；内嵌版本过低才弹错误面板（1.2.0 zstd 事故的护栏）。安装器（pnpm）与核心用**同一个 runtime**（`installPlan` 也走 `dshRuntime()`），且 `runInstaller`/`doSpawn` 都带 `windowsHide:true` → 安装过程同样无窗口。**版本探测读 `.version` 标记文件（fetch-node.js 与二进制同事务写入、随包分发），不再同步 spawn `node --version`**——那个子进程诞生坐在每次核心 spawn 的关键路径上，实测冷启动 180–760ms（AV 扫描首次进程诞生）；标记缺失/解析失败才回退 execFileSync 探测。`dshRuntime()` 结果进程级记忆化（内置 node 只随壳更新变化且更新必重启壳，override env 启动即固定）。

- **为什么不用"给核心打补丁"修弹窗**：曾尝试壳托管补丁（启动时往 `dsh-sandbox-windows-acl`/`dsh-subprocess-local` 的 lib 注入 AllocConsole/windowsHide），但核心是 npm `@latest` 装的，补丁锚点随版本变化可能不匹配/不兼容——**已弃用**，核心保持 100% 原始（勿再往核心代码打补丁）。
- **原生模块前提**：DSH 树的原生包全是 **NAPI**（ABI 跨官方 Node/Electron 稳定），内置 node 与 Electron 内嵌都能加载 koffi/sharp/node-pty；往核心里引入 NAN 原生包会破坏此方案。
- **DSH 子进程可见的 node/npm/pnpm**：仍是**用户 PATH** 里的（终端 Profile 合并覆盖 GUI 裸环境）；内置 node 只用于跑核心/安装器，不会注入 PATH。一台完全没装 Node 的机器能跑 DSH 但跑不了 npx 系 MCP 服务。
- 开发时（`npm start`）：`bundledNode()` 回退到 `build/node/<平台-架构>`（dev 路径），与打包版 `process.resourcesPath/node` 一致；没跑 `fetch:node` 则用 Electron 内嵌。
- **spawn 参数固定带 `--expose-internals`（node 选项，非核心参数）**：核心 rc.7+ 的启动器在组合里没有 hmr 服务时会**无条件创建** `cordis-plugin-hmr`（用于监听 `cordis.patch.yml` 热重载），而 `Hmr` 构造函数硬性要求进程以 `node --expose-internals` 启动（`ctx.loader.internal` 只在该 flag 下存在）——没有它核心会启动后片刻崩死（rc.7 与 0.1.1-rc.2 全新 home 均实测复现，CLI 裸跑 `dsh web` 同样会炸，属核心侧问题）。该 flag 放在 `bin.js` **之前**、由 node 自己消费，永远到不了核心的 commander，**对新老核心都安全、无需版本门禁**（实测两版均完整启动 + HTTP 200）。

- **核心 >= 0.1.2-rc.1 打印的 URL 带认证 token，URL 提取必须保留完整行（大坑，勿截断）**：0.1.2-rc.1 起 `dsh web` 的启动链接是 `http://127.0.0.1:3080/?token=…`（query 带一次性认证 token；页面根路径交换 token 写 cookie 后跳回干净的 `/`，官方文档原话）。壳的 `handleLine` 曾用 `line.match(/(https?:\/\/127\.0\.0\.1:\d+)/)` 只截取到端口——token 直接丢掉，窗口加载无 token 的裸地址 → 页面一直卡在未认证的启动界面（"启动 web 丢失 token 卡住"的根因）。**修复**：URL 提取抽成纯函数模块 `url-extract.js`（`extractDshUrl`），匹配 `https?://127.0.0.1:\d+` 后继续吃 `[/?#]` 起的 query/fragment（`[^\s"'<>]*`，行尾标点修剪，剥 ANSI），返回**完整 URL** 交给 `waitForServerThenOpen` → `loadURL`；老核心的裸 URL 行同样兼容。**以后加正则相关改动时，先跑 `node scripts/test-url-extract.js`，绝不要把提取逻辑改回"只到端口"**。`dshUrl` 的所有消费点（布尔判断、`http.get` 探测、`loadURL`、菜单"在浏览器中打开"的 `openExternal`）都兼容带 query 的完整 URL；exit 处理器收养探测用的裸 `http://127.0.0.1:${port}` 是探活用途、不需要 token，保持不变。

## §1c. 继承终端 Profile（MCP 修复，设置"继承终端 Profile"默认开）

**问题**：从 Finder/Dock 启动的 mac app 没有用户 shell 的环境变量，DSH 继承的就是这个"裸"环境，DSH 拉起的 **MCP 服务**（npx/uvx/python 等子进程）找不到可执行文件，起不来。

**机制（保证在 MCP 之前）**：桌面壳在主进程 **spawn DSH 之前**用 `execFileSync` 跑用户的登录+交互 shell（`<shell> -l -i -c env`，依次回退 `-l`、`-i`，8s 超时，`PS1=''` + 过滤 `KEY=VALUE` 行），把导出的环境变量解析出来，合并进 `childEnv()`。**合并语义 = 用户环境优先**：`childEnv()` 基底就是应用自身的 `process.env`（终端启动、`launchctl setenv`、LaunchAgent 注入的变量全都在，直接透传给 DSH/MCP）；Profile 只**补缺**（应用已有的 key 不被覆盖，避免 `.zshrc` 覆盖你在启动前 export 的值）；PATH 特殊处理——Profile 的 PATH **前置**（裸环境下 MCP 必须要用户 PATH）。DSH 是 MCP 的父进程 → MCP 一定在出生时就有终端环境。Windows 跳过（注册表环境已够用）。开关存 `update-settings.json` 的 `inheritTerminalProfile`（默认 true），桌面版设置页可关；`_terminalEnv` 缓存，切开关后置空、下次 DSH 重启生效（`restartDSH`/更新时）。

## §1d. 把 dsh CLI 加入用户 PATH（默认开，AGENTS.md §1d 详版）

**问题**：壳自己托管 DSH 核心（`<userData>/dsh` 的私有 npm 树）并用内置 Node 直跑，**终端里根本没有 `dsh` 这个命令**；而核心自己的 CLI（`dsh plugin --profile <name> …`）是官方文档推荐的操作入口。

**为什么不能直接把托管目录的 bin 挂到 PATH**：① `<managed>/node_modules/.bin/dsh.cmd` 调的是 **PATH 上的 node**（可能是用户另一套版本，也可能根本没有）；② 那个目录里混着几十个别的 bin；③ 核心更新时整棵树被 park 到 `dsh.prev`（见 §9b），此时 PATH 指向它就会启动到一棵半旧的树。

**做法：发布一个 shim**

- shim 目录 = `<userData>/bin`，**刻意不放进托管核心树**（那棵树更新时会被 park / 重装）。
- 目录里只有 `dsh`（Windows 另有 `dsh.cmd`——cmd.exe 只认 PATHEXT 条目；`dsh` 是给 Git Bash / MSYS 用的 POSIX 脚本）。**内置 Node / pnpm 绝不发布**：用户的 `node` 必须还是用户自己的（§1b 红线不变）。
- 内容在**生成时硬编码**当前 `dshRuntime()` 的 node 与 `resolveDSHBin()` 的 bin；`--expose-internals` 固定排在 bin **之前**（§1b：核心 rc.7+ 硬要求，缺了核心启动后崩死）。
- node / bin 不存在时给 **ASCII 友好报错并 exit 1**（更新窗口期尤其重要：只报友好错误，**绝不指向 `dsh.prev`**）。
- **每次核心 spawn 之后重新生成**（首启 / 重启核心 / 核心更新 / 回滚都会刷新；**dev 档例外**——它连 shim 都不碰，见「门禁」）。
- **内容逐字节相同就不重写**：cmd.exe 会把正在运行的批处理文件一直开着（一个 `dsh web` 能占住 `dsh.cmd` 数小时），此时 rename 覆盖会 EPERM / EBUSY。真正需要重写时最多重试 3 次（应对"刚跑完 `dsh --version`"的短暂占用）。
- POSIX shim 用 `-e` / `-f` 而不是 `-x` 判断存在性（Windows 上执行位是模拟的，`-x` 不可靠）。

**Windows：只改用户级 PATH，注册表原样写回**

- 目标 = `HKCU\Environment` 的 `Path` 值。**只改用户级，绝不动系统级**（`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment`）。
- **读 = `reg.exe query "HKCU\Environment"`（列整个键，不用 `/v Path`）**；写 = `reg.exe add "HKCU\Environment" /v Path /t <原类型> /d <值> /f`。**argv 逐个传，不经 cmd**（§1 的引号坑）。
- **为什么不用 `/v Path`**：`reg.exe query … /v Path` 对"值不存在"和"读取失败"**都退出 1**，分不清"用户没有 PATH"和"我们读不到"。第一版实现把两者都当成"没有 PATH"，于是会把用户的 PATH **整个替换成只剩 shim 目录**（备份里记的还是空串）。现在读整键并区分三种结果：**有值（类型 + 未展开的值）/ 键在但没有 Path 值 / 读取失败或类型异常**。
- **读取失败或类型异常时一律拒绝写入、也拒绝移除**（状态里报 `user PATH unreadable: …`）：宁可什么都不动，也绝不用一个空值覆盖用户的 PATH。
- **类型原样保留**：REG_EXPAND_SZ 必须仍是 REG_EXPAND_SZ（降级成 REG_SZ 会把 `%USERPROFILE%\...` 冻成字面量）；**`%VAR%` 一律不展开**。因此**禁用 `setx`**（1024 字符截断 + 可能丢类型）与 **`[Environment]::SetEnvironmentVariable`**（写入时展开 `%VAR%`）。
- 条目形态：不加引号、不带尾分隔符；**已在下标 0 则完全不动**（不为了无谓的差别去重写注册表）；在别处则删掉所有同名条目后前置到最前（PATH 里同一个目录出现两次是经典遮蔽 bug）。
- 长度上限 **16384 字符**：超过就**拒绝写入**（状态里报 `user PATH is too long`），绝不截断——截断会把用户的 shell 弄坏。
- 写之前把原值（类型 + **未展开**的值）落到 `<userData>/cli-path-backup.json`（**文件已存在就不覆盖**：要留的是"第一次改动前"的原始状态）。
- 写完用 PowerShell `-EncodedCommand` 广播 `WM_SETTINGCHANGE("Environment")`（让**之后新开**的终端看到新 PATH）；广播失败只记日志——值已经进注册表了。
- **已经开着的终端不会变**：任何机制都改不了它自己那份环境副本。
- 系统级 PATH 里若有 `dsh.exe` / `dsh.cmd` / `dsh.bat` / `dsh`：**只提示，不动**（状态 `cliPathShadowed`，设置页显示"… 仍排在前面，会优先于桌面端"）。系统级 PATH 排在用户级前面，这样的条目永远赢。

**macOS：只改 rc 文件**

- 追加幂等标记块到 `~/.zshrc`（**不存在则新建**——全新 macOS 账户通常没有 .zshrc）、`~/.bash_profile`（存在才改）、`~/.bashrc`（存在才改）。标记块内容：

```sh
# >>> dsh-desktop (dsh CLI) >>>
case ":$PATH:" in *:"<dir>":*) ;; *) PATH="<dir>:$PATH" ;; esac
export PATH
# <<< dsh-desktop (dsh CLI) <<<
```

- 块内的 `case` 守卫保证**重复 source 幂等**（rc 文件每个新终端都会 source 一次，naive 的 `PATH=dir:$PATH` 会让 PATH 无限增长）。
- **不做 `/etc/paths.d`**（要 root 权限）；**不做 `launchctl setenv`**（只影响 GUI 启动的进程，且不持久）；**不支持 fish**。

**Linux：rc + 符号链接兜底**

- 标记块只追加到**已存在的** `~/.profile` / `~/.bashrc` / `~/.zshrc`（Linux 上不凭空造启动文件）。
- 另外在 `~/.local/bin` 建一个指向 shim 的**符号链接**（`~/.local/bin` 通常已在 PATH 里，能覆盖"不读 rc 的登录方式"）。已有**别人的** `dsh` → **绝不覆盖**，报 conflict；已有**我们自己的**悬空链接（shim 目录被手工删了）→ 删掉重建，指向当前 shim。

**POSIX 写入细节**

- 首次改动某个文件前，把原文件备份到 `<userData>/cli-path-backup/<文件名>`（**只备一次**，后续修改不再覆盖原始备份）。
- rc 文件是符号链接时（dotfile 管理器常见）**写到真实文件**（否则要么写失败，要么被管理器覆盖回去）。
- 写入 = 同目录临时文件 + rename（原子）+ 保留原 mode。
- 单个文件失败**不连累**其它文件（逐个 try/catch，错误只进日志）。
- `<userData>/cli-path-state.json` 记录**我们创建过**哪些文件（关闭时据此删掉"只剩我们标记块"的文件）。
- **只有完整的标记块才算我们的块**：`RC_BEGIN` 到文件末尾没有 `RC_END`（误粘贴 / 写了一半 / 脚本中途死了）时，**整个文件原样保留并跳过**——旧实现会把那行之后的用户内容整段删掉。写（`applyRcBlock`）与剥离（`stripRcBlock`）两条路径都遵守这条。`removeRcFiles` 现在**只清掉已了结文件的 created 记录**，失败的文件保留在 state 里，便于下次重试。

**门禁（gate）：三档，但 `dev` 档连 shim 都不写**

- `DSH_DESKTOP_CLI_PATH=0` → **env-off**（关闭 PATH / rc 写入；**shim 仍会生成**）；`DSH_DESKTOP_CLI_PATH=1` → 强制开启（打包版 e2e 用，同时绕过 isolated 与 dev 两道门禁）。
- 设了 `DSH_DESKTOP_USER_DATA` 且 `DSH_DESKTOP_E2E_CLI_PATH !== "1"` → **isolated**（隔离 userData 的运行不得碰真实用户环境）。
- `!app.isPackaged` 且 `DSH_DESKTOP_CLI_PATH !== "1"` → **dev**（`npm start` 不得改开发者自己的 PATH）。
- **env-off / isolated 两档仍然写 shim**（只是不碰 PATH / rc）；**dev 档连 shim 都不写**：dev 与打包版**共用同一个 `<userData>`**（实测 `electron .` 的 userData = `%APPDATA%\DeepSeek Harness Desktop`，Electron 两者都由 `productName` 推出），那里的 shim 属于**已安装的应用**，而 dev 跑的 PATH 条目并不允许被它碰。用 dev 路径（`build/node`、本检出）覆盖那个 shim，等于把用户的 `dsh` 悄悄指到一份明天可能就不见的检出上——所以 dev 档**什么都不碰**。
- **移除同样受门禁约束，而且拦截时什么都不动**：一个隔离 e2e 运行或一次 `npm start` 若设置里 `cliOnPath=false`，不该把打包版加的条目 / 真实用户的 rc 撤掉；**也不该删 shim**——dev 与打包版共用 userData，删了 shim 会让 PATH 里留下一条指向空目录的**悬空条目**（第一版就是这么坏的：门禁拦下了移除，却照样删了 shim）。所以拦截时：PATH 不改、rc 不改、**shim 不删**、备份 / state 不删。
- **e2e 红线**：e2e / repro 脚本必须继续带 `DSH_DESKTOP_USER_DATA` 隔离（开关默认开，不隔离就会去改真实用户环境）；**专门测 PATH 的 e2e** 才显式设 `DSH_DESKTOP_E2E_CLI_PATH=1` + `DSH_DESKTOP_CLI_PATH=1`，并且**必须备份 / 还原**真实用户 PATH。

**对 DSH 自身的影响**

- `childEnv()` 在 `cliOnPath` 为真时把 shim 目录**前置**进核心子进程的 PATH（Windows 先大小写不敏感地找 `Path` 键，**不新建重复键**——一个环境块里两个 PATH 键，子进程看到哪个是不确定的）→ DSH 里的 agent / MCP 子进程立刻能用 `dsh`。
- **内置 node / pnpm 仍然不进 PATH**（§1b 红线不变）。
- 核心保持 100% 原始、不打补丁；`dsh plugin` 仍依赖用户自己的 pnpm。

**设置页**

- 开关在「设置 → 桌面版」分区，存 `update-settings.json` 的 `cliOnPath`，**默认开**（`!== false`）。
- 状态行优先级：**error → shadowed → applied → pending**；被门禁跳过（isolated / dev / env-off）时按 pending（"尚未写入 PATH"）显示。IPC `dsh:setCliOnPath` 会**等待**写入完成再回状态，失败通过 `cliPathError` / `writeError` 报给页面（不弹原生对话框）。

**关闭 = 完整回滚**

- Windows：从 `HKCU\Environment` 的 `Path` 里移除条目，**按原注册表类型写回**，然后广播环境变更。
- Windows：**读不到 PATH 时不删**（读不到 → 无法定位条目 → 保持原样，让用户重试）。
- POSIX：从 rc 文件里**剥离标记块**（块外内容逐字节保留）；**我们创建**且剥完只剩空白的文件直接删掉（不留空 ~/.zshrc）；删掉 `~/.local/bin/dsh` 符号链接（**只删指向我们 shim 的那个**）。
- POSIX：遇到**未闭合**的标记块的文件**跳过不删**（报 `unterminated-block`），并保留它在 state 里的记录以便重试。
- **只有全部成功**才删 shim 文件（`dsh` / `dsh.cmd`，目录空则删目录）以及 `<userData>/cli-path-backup.json` / `cli-path-state.json` / `cli-path-backup/`；任一步失败就**全部保留**——PATH 条目或 rc 标记块还在时删掉 shim 会留下悬空条目，而备份是用户 PATH / rc 原貌的唯一记录。
- **被门禁拦下的移除是空操作**（见上）：PATH / rc / shim / 备份全部保持原样。

**备份与还原（用户自己动手时）**

- **手动工具**：`node scripts/apply-cli-path.js` 可以在**不启动桌面端**的情况下发布 / 撤销 CLI（复用同一份 `cli-path.js` 逻辑，不碰系统级 PATH，也不用 `setx` / `[Environment]::SetEnvironmentVariable`）——桌面端本身起不来、或发布半坏时用它兜底。
- Windows：`<userData>\cli-path-backup.json` 里是 `{ type, value, savedAt, dir }`，`value` 是**未展开**的原值——用 `reg.exe add "HKCU\Environment" /v Path /t <type> /d <value> /f` 写回即可（保持原类型，别用 `setx`）。
- POSIX：`<userData>/cli-path-backup/` 下是各 rc 文件的原始副本，`cp <userData>/cli-path-backup/.zshrc ~/.zshrc` 即可回滚。

**验证矩阵（如实记录）**

| 平台 | 状态 |
|---|---|
| Windows | 真机已验证（`npm run test:e2e:cli-path`，即 `scripts/e2e-cli-path.js`）——覆盖 **写入 / 关闭回滚 / 幂等 / 三档门禁** 四条链路 |
| Linux | 只在 **WSL 里用临时 HOME** 验证过（rc 标记块 + `~/.local/bin` 符号链接） |
| macOS | **未在真机验证**——只有纯函数层面的单元测试覆盖（`scripts/test-cli-path.js`） |

**卸载清理（仅 Windows NSIS 安装版）**

卸载桌面端时，PATH 里那条 shim 条目、`<userData>/bin` 下的启动器、以及备份 / state 文件会被**自动清掉**。

- **范围**：**只有 Windows NSIS 安装版**（`npm run dist:win`）带卸载器钩子。**portable 目标、macOS、Linux 没有卸载器**，行为不变——那三处卸载后 `<userData>/bin` 与 PATH / rc 里的痕迹仍在，要按下面的「手动清理」处理。
- **机制**：`build/installer.nsh` 定义 NSIS 宏 `customUnInstall`，electron-builder 把它插在**卸载 section 的最末尾**——那时 `$INSTDIR` 已被删，带 `--delete-app-data` 时 `%APPDATA%\<productName>` 也已被删。所以清理由一个**自包含的 PowerShell 脚本** `build/dsh-cli-path-uninstall.ps1` 完成（它不依赖安装目录里的任何东西）；宏用 `File /oname=$PLUGINSDIR\dsh-cli-path-uninstall.ps1 "${BUILD_RESOURCES_DIR}\dsh-cli-path-uninstall.ps1"` 把它解到卸载器临时目录，再用 `nsExec::ExecToLog` 调 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File …`。
- **升级绝不动**：卸载器带 `--updated`（安装器覆盖旧版本时 electron-builder 就是这样调旧卸载器的）或 `${isUpdated}` 为真时，钩子**只打印一行、什么都不改**——否则每次升级都会把用户的 `dsh` 撤掉，直到新版首次启动才恢复。
- **脚本按顺序做的事（顺序本身是红线）**：
  1. 以下情况**什么都不改**、exit 1：应用进程（进程名 = productName）还在跑；`%APPDATA%` 不是绝对路径；shim 目录算出来不在 `%APPDATA%` 之下。
  2. 只读打开 `HKCU\Environment`，用 `DoNotExpandEnvironmentNames` 读 `Path` 的**原始未展开值**并读它的注册表类型。
  3. 值不存在 → PATH 无需改（clean）。**读不到、或类型不是 REG_SZ / REG_EXPAND_SZ → 什么都不改、exit 1**（宁可不动也不毁用户 PATH）。
  4. 删掉所有等于 `<userData>\bin` 的条目（大小写不敏感、`/` 与 `\` 等价、尾部分隔符忽略——与 `cli-path.js` 同一套规则；有删除时才顺带丢掉空段），用 `RegistryKey.SetValue(name, value, kind)` **按原类型**写回。**禁用 `setx`**（1024 截断 / 丢类型）、**禁用 `[Environment]::SetEnvironmentVariable`**（写入时展开 `%VAR%`）、**绝不碰 HKLM**。
  5. 写完**回读**，要求类型与原始值逐字节一致；不一致就把原值写回并 exit 1。
  6. 广播 `WM_SETTINGCHANGE("Environment")`（失败不致命）。
  7. **只有到这里（PATH 条目确实没了）**才删 `<userData>\bin\dsh`、`<userData>\bin\dsh.cmd`（目录空了才删目录）以及 `<userData>\cli-path-backup.json`、`cli-path-state.json`、`cli-path-backup\`。
  8. exit 0 = clean；exit 1 = 什么都没改（原因写到卸载器详情日志）。
- **"clean" 的定义 = PATH 条目可证明已消失**（读成功 + 写成功 + 回读逐字节一致）；**只有 clean 才删 shim / 备份 / state**（否则 PATH 里会剩一条指向空目录的悬空条目）。
- **钩子不删 `<userData>\dsh`**（托管核心）等用户数据——那仍由卸载器的 `--delete-app-data` 决定。
- **脚本参数**：`param()` 里烤进去的默认值（`-ShimRel` = `<productName>\bin`、`-AppProcess` = `<productName>`）必须与 `package.json` 的 `productName` 一致（它决定 `<userData>`）；**安装器从不传这三个参数**（`-ShimRel` / `-AppProcess` / `-HiveSubKey` 只给真机 e2e 把同一个脚本指向沙箱用）。
- **脚本必须纯 ASCII**（它被嵌进卸载器，makensis 用 `-WX` 编译、警告即错误），且不得出现 HKLM / LocalMachine / setx / SetEnvironmentVariable；守卫 `scripts/test-uninstall-hook.js`（已并入 `npm test`）。
- **验证状态（2026-12-24）**：`npm run test:e2e:uninstall-cli-path`（`scripts/e2e-uninstall-cli-path.js`）在 Windows 真机通过 **63 条断言**——用 electron-builder 缓存里的 makensis 把**同一份 `build/installer.nsh`** 编成最小安装器**真装真卸**（写入 / 幂等 / 升级跳过 / 应用数据已删），再直接跑脚本验全部拒绝分支与 REG_SZ 类型保留。钩子用 e2e 专用编译期 define `DSH_CLI_PATH_UNINSTALL_ARGS` 指向沙箱（**不碰真实 `<userData>`**），但 **R1/R3/R4 会临时改真实 `HKCU\Environment\Path`**——脚本先备份原值（类型 + 未展开值），跑完逐字节还原并断言，系统级 PATH 全程只读比对。`npx electron-builder --win nsis` 在 `-WX` 下两遍 makensis 均通过，构建出的**真实卸载器 exe 内嵌脚本与 `build/dsh-cli-path-uninstall.ps1` SHA-256 一致**。**未做**：没有在本机跑真实安装包的卸载（会覆盖已装应用）。

**已知限制（卸载清理）**

- **组策略把 PowerShell 锁死时脚本跑不起来**：MachinePolicy / UserPolicy 级 `AllSigned` / `Restricted` 会阻止脚本执行 → PATH 条目与 `<userData>\bin` 留下（退化成"没有钩子"的旧行为，是安全失败）。
- **卸载由另一个管理员账户执行时**，动的是那个账户的 HKCU / `%APPDATA%`，原用户的条目会留下。
- **卸载器不知道 `DSH_DESKTOP_USER_DATA` 覆盖过的 userData**，那种条目不会清。
- 脚本用 `Get-Process` 判断应用是否还在跑；`%APPDATA%` 取的是**卸载进程**的环境变量。

**未做的事 / 已知残留**

- **portable / macOS / Linux 没有卸载器**，卸载后 `<userData>/bin`（shim）、PATH 条目或 rc 标记块会留下。手动清理：① 卸载前先在设置页关掉开关（壳会按原类型写回并广播）；或 ② 手工删除——Windows：注册表里删掉那一项 + 删 `%APPDATA%\DeepSeek Harness Desktop\bin`；macOS / Linux：删 rc 里的标记块 + 删 `~/.local/bin/dsh` 链接 + 删 `<userData>/bin`。
- 不做 `/etc/paths.d`、不做 `launchctl setenv`、不支持 fish。
- 不改核心、不给核心打补丁。

**使用注意**

- 已经开着的终端不会变：Windows 要**新开终端**；macOS / Linux 要 `source ~/.zshrc`（或新开终端）。
- 桌面核心在跑时，终端里执行 `dsh web` 会**再起一个 Web 服务**，可能与桌面端抢端口——自己加 `--port` 换个端口。
- `dsh plugin --profile desktop …` 之前要**完全退出桌面端**（核心对 desktop profile 的报错原文："Open DeepSeek Harness Desktop once to initialize its profile, then fully quit it before running dsh plugin --profile desktop."）。

## §9. 更新安全（先停 DSH 再装，防崩溃）

- **更新会崩的根因**：安装器直接覆盖**正在运行**的 DSH 目录（`<userData>/dsh/node_modules/@deepseek-ai/dsh`）。Windows 下运行中进程文件被替换 → EPERM/EBUSY，安装报错且 DSH 进程被删文件而崩。
- **修复**：`updateDSH()` 先 `killDSH()` 停掉核心 → 回 splash → 安装（带进度条）→ `restartDSH()` 起新版本。失败时 `resolveDSHBin()` 回退旧版本/缓存，不会留死状态。**更新只重启核心，不需要重启整个 Electron 壳**。
- 安装失败操作（重试 / 换镜像重试 / **用当前版本继续**（有旧版时）/ 退出）都在页面错误面板里，`pendingInstallCb` 保存续作回调。更新期间受管目录被 park 到 `dsh.prev`（见下），`updateParkedTree` 标志保证「用当前版本继续」按钮不消失。
- 若更新过程仍异常，`dsh:installUpdate` 有 try/catch、主进程有全局 `uncaughtException`/`unhandledRejection` 兜底，都会把错误打到页面面板（可复制）而不是系统弹窗。

### 9b. 更新三重防线（2026-09-04 事故后加，"点了更新就打不开"绝不能再发生）

事故：0.1.1-rc.2 → 0.1.2-rc.1 更新后核心秒崩。根因是 **pnpm 在存量目录上跨版本线更新时，peer 解析复用了树上的旧实例**——旧 lockfile 把 `dsh-subagent@0.1.2-rc.1` 的 peer `@deepseek-ai/dsh-attachment: ^0.1.2-rc.1` 解析成了残存的 0.1.1-rc.2（冻在旧 lockfile 里），新代码 import 旧包没有的导出 → ESM 链接期 SyntaxError → 整批核心包加载失败。全新目录 pnpm/npm 都不复现；npm 修复了 peer 解析成本（见 9c）但 pnpm 仍是默认。三道防线（`updateDSH()` → `parkManagedDirForUpdate` → `installWithRetry` → `smokeBootDSH` → 提交/回滚）：

- **① park（回滚锚）**：安装前把现役树整体 `renameSync` 成 `dsh.prev`（同卷元数据操作，瞬间完成），新树装进全新目录——既消除"存量状态"这个事故诱因，又让回滚变成一次 rename（零网络、零重装、离线可用）。rename 失败（AV 握着句柄）就降级为原地安装并记日志。**回滚绝不能"先 rmSync 目标再 rename"**：Windows 的删除是延迟生效的（delete-pending，AV 握着 share-delete 句柄时名字滞留命名空间），rm 成功后紧跟的 rename 会连续 EPERM（e2e 实测 3/3 失败），之后 `existsSync` 又为 true，壳会把核心 spawn 到一棵已被掏空的树上。`restoreParkedManagedDir()` 必须用"换名"策略：坏树 rename 到 `dsh.broken-<ts>`、旧树 rename 进来、坏树异步删，带 3 次退避重试。
- **② 冒烟启动（`smokeBootDSH`）**：提交前用同款运行时（`--expose-internals`、launcher 参数序）在随机临时端口上无头启动新核心，HTTP <400 即通过（30s 内），提前退出/超时即失败——树内版本错位这类故障在 import 阶段几秒内就死，远比重启进坏树便宜。三个必须：**一次性 home**（`env.DSH_HOME = userData/smoke-home-<ts>`，用完即删——让新核心启动真实 profile 会把它迁移到新版本格式，回滚后旧核心读不了；事故分类里的失败在全新 profile 上照样复现，冒烟不损失覆盖面）；**剥掉 `env.DSH_DESKTOP_PORT`**（冒烟端口来自 argv，壳级 env 会把核心引去真实端口、探针却盯着 argv 端口，表现为 90s 超时——e2e 实测）；**探针必须用核心自己打印的带 token URL**（`extractDshUrl(line)`，rc.1 起裸 `GET /` 不再 <400，探裸端口会永远"未就绪"）。失败时把子进程输出尾巴写进主日志（唯一现场证据）。
- **③ 失败自动回滚**：冒烟失败 → restore（见①）→ 通知「更新已自动回滚，已恢复到 <旧版>」→ 重启旧版，用户无感继续用；无处可回滚（首次安装/park 失败）才走原错误面板。**killTree 后必须等进程死透（taskkill 完成回调 + 500ms settle）再做文件手术**，taskkill 是异步的。

### 9c. 安装器选择（pnpm / npm 自动切换）

`installPlan()` 按目标版本线选安装器：**目标（`latestKnown`，渠道 tag 的解析结果）≥0.1.2 → npm，否则 pnpm**（三元组语义，`core-version.js` 的 `isAtLeastByTriple`）；`DSH_DESKTOP_INSTALLER=npm|pnpm` 强制覆盖；PATH 上没有 npm（裸机）→ 永远 pnpm。依据：0.1.2 优化了发布包的 peer dependency 图，npm arborist 从 0.1.1 时代的 >10 分钟解析爆炸（实测放弃）变成 23.7s 全新安装（实测 2026-09-04，npm 11.17 + npmmirror），且 npm 对 peer 按区间独立解析最高满足版本，**结构上不会复现 pnpm 的旧实例复用偏斜**（9b 事故根因）。npm 不随壳分发（走用户 PATH / `DSH_DESKTOP_NPM`），所以 `npmOnPath()` 探测失败就回落 pnpm。npm 安装前若发现 pnpm 时代的 `node_modules/.modules.yaml` 会先清掉（符号农场对 npm 是异物；镜像 `prepareManagedDir` 的反向策略）。更新流程永远先 park 再安装，所以 npm 实际总是面对空目录，pnpm→npm 迁移零风险。

### 9d. pnpm lockfile 是负资产（勿删此逻辑）

`prepareManagedDir()` 每次都删 `pnpm-lock.yaml`。壳只跑 `pnpm add <spec>`（每次全树重解析），lockfile 没有任何收益，却携带上一版本线的快照供 peer 解析器复用——9b 事故的直接载体。**加新逻辑时不要"优化"掉这行删除**。

### 9e. 全局单更新任务（`updateTask`，2026-09-29 事故后加）

事故：侧栏左下角的更新徽章点下去"没反应"、还能反复点。两条独立的根因：① **徽章没有任何运行中状态**——壳自更新的进度只推给设置页的桌面版分区（`dsh:shellDownloadProgress` 的唯一消费者是 `DesktopSection`），从侧栏点的用户根本看不到；② **`dsh:downloadShellUpdate` 根本没有并发保护**（`updateDSH` 只有自己的 `installInProgress`），第二次点击会对着同一个 temp 路径再起一条完整下载，两条 `finishOk` 各拉一次安装器。

修复是一个主进程状态机 `updateTask`（**核心安装与壳自更新共用同一把锁**，两条链都要替换运行中的应用文件，本就不可能并行）：

- 形状：`null`（空闲）｜`{ kind:"core"|"shell", phase, percent, done:false }`（运行中）｜`{ …, done:true, error }`（已失败，徽章继续显示「更新失败，点击重试」直到下一次任务开始）。`phase` 纯粹给 UI 看：`querying` / `downloading` / `verifying` / `launching` / `stopping`。
- **唯一写入口 `setUpdateTask()`**：开任务 / 推进阶段 / 收尾都走它，末尾调 `pushUpdateState()` 广播。纯进度推进按 `UPDATE_TASK_PUSH_MS`（400ms）节流——下载每秒几十个 chunk，每次广播都要重读 settings + 已装版本；阶段切换与终态**永远立即广播**。
- **锁在主进程**：`dsh:installUpdate` / `dsh:downloadShellUpdate` 入口先查 `updateTaskBusy()`，忙时回 `{busy:true}`（**不要再静默 resolve 成功-shaped 的失败**，那正是"点了没反应"的手感）；`updateDSH` 的守卫从 `installInProgress` 扩成 `installInProgress || updateTaskBusy()`。
- `sendShellProgress()` 是壳下载进度的**唯一漏斗**，顺带驱动 task（错误分支在这里收尾——安装器启动失败只走这条路，没有调用方兜底），所以侧栏徽章和设置页读的是同一份状态，不再是两路。
- 拉起安装器成功后 task 保留 30s 再清零：win 反正 2s 后退出；其他平台避免用户秒内再点一次又拉一个安装器。
- 渲染端（`client.js` `UpdateBadge`）三态：idle（两次点击确认）/ busy（**disabled 状态徽章 + 进度条**，文案按 phase 切换；busy 判定放在 `autoUpdate` 早退**之前**，运行中的任务没有"静默"这一说）/ failed（可点重试）。设置页两个按钮也按 `taskBusy` 置灰。

## §11. 壳自身自更新（GitHub Releases，区别于 DSH 核心的 npm 更新）

- 壳的版本来源：`app.getVersion()`（package.json），`pushUpdateState()` 里带 `shellVersion`，桌面版设置页显示。
- 检查更新：`dsh:checkShellUpdate` → `queryShellLatest()` 查 `https://api.github.com/repos/${SHELL_REPO}/releases/latest`（默认 `MoonlitDropOfBlood/DSH-Desktop`，可 `DSH_DESKTOP_SHELL_REPO` 覆盖），逐源尝试 API（直连 → 各镜像前缀）。另有 `checkShellUpdateSilent()` 定时后台检查（开机 1min 后 + 每 12h），只喂侧栏徽章不弹面板。
- **User-Agent 必须 ASCII（2026-09-18 崩溃事故）**：`queryShellLatest`/`downloadFile` 的 UA 用 `SHELL_UA`（`"WhaleHarbor/" + app.getVersion()`）。曾用显示品牌 `APP_NAME`（"鲸港 WhaleHarbor" 含中文）——HTTP 头不允许非 latin1 字符，`https.get` **同步抛** `ERR_INVALID_CHAR`：v1.7.0 起手动「检查更新」被 `.catch` 吞成"检查失败"（壳自更新检查一直坏的根因），1.9.4 的 60s 后台检查定时器引爆成每次开机一分钟的崩溃面板。**显示文案用 APP_NAME，线上 HTTP 头一律 SHELL_UA**；定时器驱动的后台路径（checkShellUpdateSilent）整体加防御性 catch——绝不触发 uncaughtException 崩溃面板。recovery e2e 常驻 75s 存活断言覆盖该定时器窗口。
- 按平台选资产 `shellAssetForPlatform`（规则在 `shell-asset.js`，锁在 `scripts/test-shell-asset.js`）：win32→`.exe`；darwin→arm64 用 `arm64.dmg`、x64 优先非 arm64 的 `.dmg`（**别用 `.find(/\.dmg$/)` 会误拿 arm64**）；linux→`.AppImage`（回退 `.deb`/`.rpm`）。
- 下载：`dsh:downloadShellUpdate` → `downloadFile()`（`https.get` + 跟随 302 重定向，GitHub 资产会跳转 `objects.githubusercontent.com`；socket 30s 无数据超时）→ 进度经 `dsh:shellDownloadProgress` 推给桌面版设置 UI，**同时经 `sendShellProgress` 汇入 §9e 的全局 `updateTask`（侧栏徽章靠它显示）**。**完整性校验（2026-09-16 起）**：下载完成后对 GitHub 资产的 `digest` 字段（`sha256:<hex>`，解析在 `shell-asset.js` 的 `parseAssetDigest`）做 SHA-256 校验，不匹配 = 该源失败、损坏文件删除、自动切下一源；Release 未提供 digest 时跳过校验并记日志。`asset.name` 经 `path.basename()` 清洗后才拼 temp 路径（镜像可控名字段的 `../` 逃逸封死）。全部源耗尽且发生过校验失败时，错误文案区分"校验失败"与"网络不可达"。**入口必须先查 `updateTaskBusy()`**（§9e）——这里曾经完全没有并发保护，重复点击会并行下载同一个资产并重复拉起安装器。
- 启动安装：`launchShellInstaller()`：win 打开 NSIS 安装包并 2s 后退出应用（安装器要替换运行中的 exe）；mac 打开 dmg；linux chmod +x 后打开 AppImage。**`shell.openPath` 失败（杀软拦截等）不再退出应用**——错误经 `dsh:shellDownloadProgress` 回给设置页，壳保持存活。
- GitHub API 未认证限速 60 次/时，够用；网络不可达时优雅失败（toast 提示）。
- 发布流程：打 `v*` 标签 → GitHub Actions 构建并上传资产到 Release（见 `.github/workflows/build-installers.yml`）。CI 同时上传 `*.exe.blockmap` 与 `latest.yml`（electron-builder 产物）——为将来差分更新/第二校验源预留。
- **Linux 打包 job 固定 `ubuntu-24.04` + rpm 目标非阻断（2026-10-21 修，v1.10.7 发布失败）**：v1.10.7 的 Linux job 挂在 rpm 目标上（`rpmbuild failed (exit code 1)`），AppImage 与 deb **都已打好**，却整个 job 红 → `release` job 被跳过 → **Release 根本没发出去**（Windows/macOS 也白跑）。根因不在我们的代码：**2026-10-19 GitHub 把 `ubuntu-latest` 换成 26.04 镜像，其 rpm 6.0.1 忽略 electron-builder 内置 fpm 1.9.3 的 `--define buildroot <dir>`**（rpm 4.20+ 改从 `%{_builddir}/<name>-<version>-build/BUILDROOT` 取文件）→ rpm 包里每个文件都是 "File not found" → rpmbuild exit 1。修法两条：① Linux job `runs-on: ubuntu-24.04`（rpm 4.18.2；v1.10.6 的 `.rpm` 正是在它上面产出的）——**勿跟随 `ubuntu-latest`**；② rpm 目标拆成独立 step 且 `continue-on-error: true`——**一种格式绝不能阻断整个发布**，artifact 上传配 `if-no-files-found: ignore`（缺 .rpm 时 Release 照发，资产列表里一眼可见）。将来 24.04 退役要换镜像时，先确认目标镜像的 rpm 还认不认 `--define buildroot`；否则用「把 buildroot 同时按 `--buildroot` 传」的 rpmbuild 包装脚本绕开。
- 镜像 `SHELL_MIRRORS`（`DSH_DESKTOP_SHELL_MIRRORS` 覆盖，空串禁用）默认仅 gh-proxy.com（ghproxy.net 实测恒定 403 已移除）；**镜像表/超时参数与 plugins/whaleharbor-promo 是两份拷贝**，任何一边改动必须检查另一边（两处互设了锚点注释）。
