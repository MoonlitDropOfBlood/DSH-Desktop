#!/usr/bin/env node
"use strict";

/**
 * e2e-cli-path.js — 真机端到端验证「把 dsh 命令加入 PATH」（AGENTS §1d）。
 *
 * 这个脚本会**真的**写 HKCU\Environment\Path，所以：
 *   - 先把原始值（类型 + 未展开的值）读进内存并落盘备份；
 *   - 全程 try/finally + SIGINT/SIGTERM 兜底还原；
 *   - 结束时断言注册表 === 原值。
 *
 * 红线（照抄 §1d）：
 *   - 只改 HKCU\Environment\Path（用户级），**绝不碰系统级**；
 *   - 读写都走 reg.exe（argv 逐个传），**禁用 setx / [Environment]::SetEnvironmentVariable**；
 *   - **绝不动 3080 端口上活着的 DSH**：本脚本用自己的端口 3217，
 *     并且只 taskkill 自己 spawn 出来的 pid 树（/T /F），绝不按端口/进程名杀；
 *   - 隔离 userData / DSH_HOME，绝不碰用户的真实 ~/.dsh 与真实 userData。
 *
 * 用法：node scripts/e2e-cli-path.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const http = require("http");
const { spawn, execFile, execFileSync } = require("child_process");
const { promisify } = require("util");

const ROOT = path.resolve(__dirname, "..");
const cliPath = require(path.join(ROOT, "cli-path.js"));
const pexecFile = promisify(execFile);

// ---- 固定参数 --------------------------------------------------------------
const PORT = Number(process.env.DSH_E2E_CLI_PATH_PORT || 3217);
const CDP_PORT = Number(process.env.DSH_E2E_CLI_PATH_CDP || 9334);
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const MANAGED = process.env.DSH_DESKTOP_TEST_MANAGED
  || path.join(process.env.APPDATA || "", "DeepSeek Harness Desktop", "dsh");
const BUNDLED_NODE = path.join(ROOT, "build", "node", "win32-x64", "node.exe");
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const CMD = "C:\\Windows\\System32\\cmd.exe";

const BACKUP_FILE = path.join(os.tmpdir(), "dsh-e2e-cli-path-original.json");
const REPORT_FILE = path.join(ROOT, "scripts", ".e2e-cli-path-report.json");
const SHOT_ON = path.join(ROOT, "scripts", ".e2e-cli-path-settings-on.png");
const SHOT_OFF = path.join(ROOT, "scripts", ".e2e-cli-path-settings-off.png");

const USER_PATH_KEY = "HKCU\\Environment";
const SYSTEM_PATH_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";

// ---- 断言收集 --------------------------------------------------------------
const assertions = [];
function check(label, ok, detail) {
  const rec = { label, ok: !!ok, detail: detail === undefined ? null : String(detail) };
  assertions.push(rec);
  console.log(`  ${rec.ok ? "ok  " : "FAIL"} ${label}${rec.detail ? " — " + rec.detail : ""}`);
  return rec.ok;
}
function note(msg) {
  console.log(`  ·    ${msg}`);
}
function head(title) {
  console.log(`\n=== ${title} ===`);
}

// ---- 小工具 ----------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
  });
}

async function waitPortFree(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortFree(port)) return true;
    await sleep(500);
  }
  return false;
}

/** 读 HKCU\Environment 的 Path（类型 + 未展开的值）。 */
function readUserPath() {
  const out = execFileSync("reg.exe", ["query", USER_PATH_KEY, "/v", "Path"], { encoding: "utf8" });
  const parsed = cliPath.parseRegQueryPath(out);
  return parsed; // { type, value } | null
}

/** 读系统级 Path（只读，绝不写）。 */
function readSystemPath() {
  try {
    const out = execFileSync("reg.exe", ["query", SYSTEM_PATH_KEY, "/v", "Path"], { encoding: "utf8" });
    const parsed = cliPath.parseRegQueryPath(out);
    return parsed ? parsed.value : "";
  } catch {
    return "";
  }
}

/** 写回 HKCU\Environment 的 Path，保留注册表类型。 */
function writeUserPath(type, value) {
  execFileSync("reg.exe", ["add", USER_PATH_KEY, "/v", "Path", "/t", type, "/d", value, "/f"], {
    stdio: "ignore",
    windowsHide: true
  });
}

/** 广播 WM_SETTINGCHANGE("Environment")，让之后新开的终端看到新 PATH。 */
async function broadcastEnvChange() {
  const r = await cliPath.broadcastEnvChangeWin({ execFile: pexecFile });
  return r;
}

/** 展开 %VAR%（系统级 PATH 里可能有 %SystemRoot% 之类）。 */
function expandEnv(text) {
  return String(text || "").replace(/%([^%]+)%/g, (m, name) => {
    const hit = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
    return hit ? process.env[hit] : m;
  });
}

/**
 * 构造子进程用的 PATH：系统级 + 用户级（读注册表原文再展开）。
 * 关键：变量名用 `Path`（Windows 注册表里的原名），并且先删掉
 * process.env 里其它大小写变体，否则会出现重复键。
 */
function buildChildEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === "path") delete env[k];
    if (k.toLowerCase() === "npm_node_execpath") delete env[k];
  }
  const sys = readSystemPath();
  const usr = readUserPath();
  const raw = [sys, usr && usr.value].filter(Boolean).join(";");
  env.Path = expandEnv(raw);
  return Object.assign(env, extra || {});
}

function runCmd(command, env, timeoutMs = 60000) {
  return new Promise((resolve) => {
    execFile(CMD, ["/d", "/c", command], { env, encoding: "utf8", timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({ err: err ? (err.message || String(err)) : null, stdout: stdout || "", stderr: stderr || "" });
      });
  });
}

function runBash(command, env, timeoutMs = 60000) {
  return new Promise((resolve) => {
    execFile(GIT_BASH, ["-lc", command], { env, encoding: "utf8", timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({ err: err ? (err.message || String(err)) : null, stdout: stdout || "", stderr: stderr || "" });
      });
  });
}

function httpOk(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode < 400);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(8000, () => { req.destroy(); resolve(false); });
  });
}

// ---- CDP -------------------------------------------------------------------
function cdpTargets() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${CDP_PORT}/json/list`, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch { resolve([]); }
      });
    });
    req.on("error", () => resolve([]));
    req.setTimeout(5000, () => { req.destroy(); resolve([]); });
  });
}

async function waitAppTarget(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await cdpTargets();
    const hit = list.find((t) => typeof t.url === "string" && t.url.startsWith(`http://127.0.0.1:${PORT}/`));
    if (hit && hit.webSocketDebuggerUrl) return hit;
    await sleep(500);
  }
  return null;
}

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || "cdp error"));
        else res(msg.result);
      }
    });
    ws.addEventListener("error", (e) => reject(new Error(`cdp socket error: ${e && e.message ? e.message : "unknown"}`)));
    ws.addEventListener("close", () => {
      for (const [, p] of pending) p.reject(new Error("cdp socket closed"));
      pending.clear();
    });
    ws.addEventListener("open", () => {
      resolve({
        send(method, params) {
          const id = ++seq;
          return new Promise((res, rej) => {
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id, method, params: params || {} }));
            setTimeout(() => {
              if (pending.has(id)) { pending.delete(id); rej(new Error(`cdp timeout: ${method}`)); }
            }, 180000);
          });
        },
        close() { try { ws.close(); } catch { /* ignore */ } }
      });
    });
  });
}

/** 在页面里跑一段 JS（默认 awaitPromise）。 */
async function cdpEval(cdp, expression, awaitPromise = true) {
  const r = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture: true
  });
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`page exception: ${d.exception && d.exception.description ? d.exception.description : d.text}`);
  }
  return r && r.result ? r.result.value : undefined;
}

// ---- 应用启动 / 关闭 --------------------------------------------------------
const spawned = new Set();

async function launchApp(opts) {
  const label = opts.label || "app";
  const base = opts.base || fs.mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-cli-path-"));
  const userData = path.join(base, "userData");
  const dshHome = path.join(base, "dshhome");
  fs.mkdirSync(userData, { recursive: true });
  if (opts.seedSettings) {
    fs.writeFileSync(path.join(userData, "update-settings.json"),
      JSON.stringify(opts.seedSettings, null, 2), "utf8");
  }
  // 复用真实托管安装（junction），避免重新下载核心。
  try {
    fs.symlinkSync(MANAGED, path.join(userData, "dsh"), "junction");
  } catch (e) {
    note(`(${label}) junction failed: ${e.message} — 核心可能被重新下载（慢）`);
  }

  const env = { ...process.env };
  delete env.npm_node_execpath;
  env.DSH_DESKTOP_USER_DATA = userData;
  env.DSH_DESKTOP_HOME = dshHome;
  env.DSH_DESKTOP_PORT = String(PORT);
  env.DSH_DESKTOP_LOCALE = "zh-CN";
  for (const k of Object.keys(opts.unset || [])) delete env[k];
  for (const k of Object.keys(opts.env || {})) env[k] = opts.env[k];

  const proc = spawn(ELECTRON, [ROOT, `--remote-debugging-port=${CDP_PORT}`], {
    cwd: ROOT,
    env,
    stdio: "ignore",
    windowsHide: false
  });
  spawned.add(proc);
  proc.on("error", (e) => note(`(${label}) spawn error: ${e.message}`));
  return {
    label,
    base,
    userData,
    dshHome,
    proc,
    logFile: path.join(userData, "dsh-desktop-main.log"),
    shimDir: path.join(userData, "bin")
  };
}

async function stopApp(app) {
  if (!app) return;
  try {
    if (app.proc && app.proc.pid) {
      // 只杀自己 spawn 出来的 pid 树（/T /F）；绝不按端口或进程名杀。
      await pexecFile("taskkill", ["/pid", String(app.proc.pid), "/T", "/F"], { windowsHide: true })
        .catch(() => { /* 可能已退出 */ });
    }
  } catch { /* ignore */ }
  spawned.delete(app.proc);
  await sleep(1500);
  await waitPortFree(PORT, 20000);
  // 先删 junction（rmdir 只解除链接，不会删目标），再删临时目录。
  try { fs.rmdirSync(path.join(app.userData, "dsh")); } catch { /* ignore */ }
  try { fs.rmSync(app.base, { recursive: true, force: true }); } catch { /* ignore */ }
}

function readLog(app) {
  try {
    return fs.existsSync(app.logFile) ? fs.readFileSync(app.logFile, "utf8") : "";
  } catch {
    return "";
  }
}

async function waitForLog(app, regex, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = readLog(app);
    const m = text.match(regex);
    if (m) return { text, m };
    if (app.proc && app.proc.exitCode !== null) {
      return { text, m: null, exited: true };
    }
    await sleep(700);
  }
  return { text: readLog(app), m: null };
}

function logHasNewLine(app, sinceLength, needle) {
  const text = readLog(app);
  const tail = text.slice(sinceLength);
  return tail.includes(needle);
}

/**
 * 哨兵 shim：假装「已安装的应用已经发布过 shim」。
 * 门禁档（isolated / dev）必须**一个字节都不动**它 —— 这正是
 * 「dev 跑不得覆盖已发布 shim」「gated 移除不得删 shim」两条规则的证据。
 */
const SENTINEL_DSH = "#!/bin/sh\n# SENTINEL: published by the installed app\nexit 0\n";
const SENTINEL_DSH_CMD = "@echo off\r\nrem SENTINEL: published by the installed app\r\nexit /b 0\r\n";

function writeSentinelShim(shimDir) {
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, "dsh"), SENTINEL_DSH, "utf8");
  fs.writeFileSync(path.join(shimDir, "dsh.cmd"), SENTINEL_DSH_CMD, "utf8");
}

/** 哨兵 shim 是否**逐字节**还在原样（没被覆盖、也没被删）。 */
function sentinelIntact(shimDir) {
  const p1 = path.join(shimDir, "dsh");
  const p2 = path.join(shimDir, "dsh.cmd");
  if (!fs.existsSync(p1) || !fs.existsSync(p2)) return false;
  return fs.readFileSync(p1, "utf8") === SENTINEL_DSH
    && fs.readFileSync(p2, "utf8") === SENTINEL_DSH_CMD;
}

// 哨兵备份 / state 文件：门禁拦下「移除」时**连备份都不能删**
//（备份是用户 PATH 唯一的恢复依据）。
const SENTINEL_BACKUP = JSON.stringify({ sentinel: "backup", value: "PRE-EXISTING" }, null, 2);
const SENTINEL_STATE = JSON.stringify({ sentinel: "state" }, null, 2);

function writeSentinelStateFiles(userData) {
  fs.writeFileSync(path.join(userData, "cli-path-backup.json"), SENTINEL_BACKUP, "utf8");
  fs.writeFileSync(path.join(userData, "cli-path-state.json"), SENTINEL_STATE, "utf8");
}

function stateFilesIntact(userData) {
  const b = path.join(userData, "cli-path-backup.json");
  const s = path.join(userData, "cli-path-state.json");
  if (!fs.existsSync(b) || !fs.existsSync(s)) return false;
  return fs.readFileSync(b, "utf8") === SENTINEL_BACKUP
    && fs.readFileSync(s, "utf8") === SENTINEL_STATE;
}

// ---- 备份 / 还原 ------------------------------------------------------------
let ORIGINAL = null;
let restored = false;

function saveBackup() {
  const cur = readUserPath();
  if (!cur) throw new Error("无法读取 HKCU\\Environment\\Path");
  ORIGINAL = { type: cur.type, value: cur.value, savedAt: new Date().toISOString() };
  fs.writeFileSync(BACKUP_FILE, JSON.stringify(ORIGINAL, null, 2), "utf8");
  console.log(`  原始 PATH 已备份：${BACKUP_FILE}`);
  console.log(`  类型：${ORIGINAL.type}，长度：${ORIGINAL.value.length}`);
  return ORIGINAL;
}

/** 还原（幂等）。同步实现，方便挂到 process.on('exit')。 */
function restoreRegistrySync(reason) {
  if (!ORIGINAL || restored) return;
  try {
    const cur = readUserPath();
    if (!cur || cur.type !== ORIGINAL.type || cur.value !== ORIGINAL.value) {
      writeUserPath(ORIGINAL.type, ORIGINAL.value);
    }
    restored = true;
    console.log(`\n[restore] 已还原 HKCU\\Environment\\Path（${reason || "end"}）`);
  } catch (e) {
    console.error(`\n[restore] 还原失败：${e.message} —— 请手动执行：`);
    console.error(`  reg add "HKCU\\Environment" /v Path /t ${ORIGINAL.type} /d "${ORIGINAL.value}" /f`);
  }
}

async function restoreRegistryAsync(reason) {
  restoreRegistrySync(reason);
  if (ORIGINAL && !restored) return;
  try {
    const bc = await broadcastEnvChange();
    note(`[restore] WM_SETTINGCHANGE 广播：${bc.ok ? "ok" : "failed (" + bc.error + ")"}`);
  } catch (e) {
    note(`[restore] 广播异常：${e.message}`);
  }
  const cur = readUserPath();
  check("还原后注册表 === 原值（类型 + 值逐字节）",
    !!cur && cur.type === ORIGINAL.type && cur.value === ORIGINAL.value,
    cur ? `${cur.type} len=${cur.value.length}` : "读取失败");
}

process.on("SIGINT", () => {
  restoreRegistrySync("SIGINT");
  process.exit(130);
});
process.on("SIGTERM", () => {
  restoreRegistrySync("SIGTERM");
  process.exit(143);
});
process.on("exit", () => {
  try { restoreRegistrySync("exit"); } catch { /* ignore */ }
});

// ---- 页面内脚本片段 --------------------------------------------------------
const NAV_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const find = async (fn, timeout) => {
    const end = Date.now() + (timeout || 15000);
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(120); }
    return null;
  };
  const out = { steps: [], rounds: [] };
  // 账号菜单是 portal + 动画，React 偶尔会在我们 click 之前把节点换掉，
  // 导致 click 落空。所以「开菜单 → 点设置 → 等面板」整体带重试，
  // 每一轮都重新取节点（并检查 isConnected）。
  let panel = null;
  for (let round = 0; round < 6 && !panel; round++) {
    const already = document.querySelector('[data-shortcut-modal="settings"]');
    if (already) { out.rounds.push({ round, how: 'already-open' }); panel = already; break; }
    const btn = await find(() => {
      const b = document.querySelector('button[aria-label="账号菜单"]');
      return b && b.isConnected ? b : null;
    }, 5000);
    if (!btn) { out.rounds.push({ round, step: 'no-button' }); await sleep(400); continue; }
    btn.click();
    const menu = await find(() => document.querySelector('[role="menu"]'), 2500);
    if (!menu) { out.rounds.push({ round, step: 'no-menu' }); await sleep(400); continue; }
    out.steps.push('account-menu');
    const item = await find(() => Array.from(document.querySelectorAll('[role="menuitem"]'))
      .find(el => (el.textContent || '').trim().startsWith('设置') && el.isConnected), 3000);
    if (!item) { out.rounds.push({ round, step: 'no-item' }); await sleep(400); continue; }
    out.steps.push('menuitem:' + (item.textContent || '').trim());
    item.click();
    panel = await find(() => document.querySelector('[data-shortcut-modal="settings"]'), 6000);
    out.rounds.push({ round, step: 'clicked-item', panel: !!panel });
  }
  if (!panel) {
    out.ok = false; out.step = 'panel';
    out.modals = Array.from(document.querySelectorAll('[data-shortcut-modal]')).map(e => e.getAttribute('data-shortcut-modal'));
    out.body = Array.from(document.body.children).map(e => ({
      tag: e.tagName, role: e.getAttribute('role'),
      cls: typeof e.className === 'string' ? e.className.slice(0, 60) : '' }));
    return out;
  }
  out.steps.push('panel');
  const nav = await find(() => Array.from(panel.querySelectorAll('button'))
    .find(b => (b.textContent || '').trim() === '桌面版'), 20000);
  if (!nav) {
    out.ok = false; out.step = 'desktop-nav';
    out.buttons = Array.from(panel.querySelectorAll('button')).map(b => (b.textContent || '').trim()).slice(0, 60);
    return out;
  }
  out.steps.push('desktop-nav');
  nav.click();
  await sleep(800);
  const row = await find(() => {
    const r = Array.from(document.querySelectorAll('.dsh-desktop-row'))
      .find(x => { const l = x.querySelector('.dsh-desktop-label');
        return l && (l.textContent || '').trim() === '把 dsh 命令加入 PATH'; });
    return r;
  }, 20000);
  if (!row) { out.ok = false; out.step = 'cli-row'; return out; }
  out.steps.push('cli-row');
  try { row.scrollIntoView({ block: 'center' }); } catch (e) { /* ignore */ }
  await sleep(300);
  const rect = row.getBoundingClientRect();
  const input = row.querySelector('label.dsh-desktop-toggle input[type="checkbox"]');
  const status = Array.from(document.querySelectorAll('.dsh-desktop-row'))
    .map(r => (r.textContent || '').trim())
    .filter(t => t.startsWith('已生效：') || t.startsWith('尚未写入 PATH') || t.startsWith('写入 PATH 失败'));
  out.ok = true;
  out.rect = { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
  out.visible = typeof row.checkVisibility === 'function'
    ? row.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    : (rect.width > 0 && rect.height > 0);
  out.hasToggle = !!input;
  out.checked = input ? input.checked : null;
  out.status = status;
  return out;
})()`;

const TOGGLE_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const alertTexts = () => Array.from(document.querySelectorAll('[role="alert"]'))
    .map(a => (a.textContent || '').trim()).filter(Boolean);
  const row = Array.from(document.querySelectorAll('.dsh-desktop-row'))
    .find(r => { const l = r.querySelector('.dsh-desktop-label');
      return l && (l.textContent || '').trim() === '把 dsh 命令加入 PATH'; });
  if (!row) return { ok: false, step: 'row' };
  const input = row.querySelector('label.dsh-desktop-toggle input[type="checkbox"]');
  if (!input) return { ok: false, step: 'toggle' };
  const before = input.checked;
  // 上一条 toast 可能还挂在 DOM 里（同一个 [role=alert] 节点复用），
  // 所以先快照旧文案，只认「点击之后新出现」的文案。
  const prev = new Set(alertTexts());
  input.click();
  const end = Date.now() + 12000;
  let toastText = null;
  while (Date.now() < end) {
    const fresh = alertTexts().filter(t => !prev.has(t));
    const hit = fresh.find(t => t.includes('PATH') || t.includes('dsh 命令'));
    if (hit) { toastText = hit; break; }
    await sleep(80);
  }
  return { ok: true, before, toastText, prev: Array.from(prev) };
})()`;

const STATE_SCRIPT = `(async () => {
  const s = await window.dshDesktop.getUpdateState();
  return {
    cliOnPath: s && s.cliOnPath,
    cliShimDir: s && s.cliShimDir,
    cliPathApplied: s && s.cliPathApplied,
    cliPathError: s && s.cliPathError,
    cliPathShadowed: s && s.cliPathShadowed,
    cliPathSkipped: s && s.cliPathSkipped
  };
})()`;

// ---- 各阶段 ----------------------------------------------------------------
async function phaseA(original) {
  head("Phase A — 真实写入用户 PATH（默认开启）");
  const app = await launchApp({
    label: "A",
    env: { DSH_DESKTOP_E2E_CLI_PATH: "1", DSH_DESKTOP_CLI_PATH: "1" }
  });
  try {
    const { m: urlM } = await waitForLog(app, /detected URL: (http:\/\/127\.0\.0\.1:\d+\/\S+)/, 240000);
    check("A1 主进程启动并检测到 DSH URL", !!urlM, urlM ? urlM[1] : readLog(app).slice(-400));
    if (!urlM) return { app, ok: false };

    const target = await waitAppTarget(120000);
    check("A2 CDP 找到 DSH 页面 target", !!target, target ? target.url : "no target");
    if (!target) return { app, ok: false };

    const upd = await waitForLog(app, /cli-path: user PATH updated \((REG_SZ|REG_EXPAND_SZ)\)/, 60000);
    check("A3 日志出现 `cli-path: user PATH updated`", !!upd.m, upd.m ? upd.m[0] : "未出现");
    check("A3b 新 readUserPathWin 契约未报错（无 `user PATH unreadable` / `refusing to write`）",
      !/user PATH unreadable|refusing to write the user PATH/.test(readLog(app)), "ok");

    const httpOkNow = await httpOk(urlM[1]);
    check("A4 DSH URL（含 token）可访问", httpOkNow, urlM[1]);

    // --- 注册表断言 ---
    const cur = readUserPath();
    const expectValue = app.shimDir + ";" + original.value;
    check("A5 注册表类型仍为 REG_EXPAND_SZ", !!cur && cur.type === original.type,
      cur ? cur.type : "读取失败");
    check("A6 注册表值 === shimDir + ';' + 原值（逐字节）",
      !!cur && cur.value === expectValue,
      cur ? `len=${cur.value.length} expect len=${expectValue.length}` : "读取失败");
    check("A7 未展开的 %USERPROFILE% 仍然保留",
      !!cur && cur.value.includes("%USERPROFILE%"), cur ? "包含" : "缺失");
    // 只校验**我们加进去的那一条**：shim 目录不带引号、不带尾分隔符。
    // （用户自己原有的条目（如 "…\PowerToys\bin\"）本来就带尾反斜杠，
    //   壳不该、也不允许去"修正"用户自己的 PATH。）
    const firstEntry = cur ? cur.value.split(";")[0] : "";
    check("A8 我们插入的条目无引号、无尾分隔符",
      firstEntry === app.shimDir, firstEntry);

    // --- 备份文件 ---
    const backupFile = path.join(app.userData, "cli-path-backup.json");
    const backupExists = fs.existsSync(backupFile);
    let backup = null;
    try { backup = JSON.parse(fs.readFileSync(backupFile, "utf8")); } catch { /* ignore */ }
    check("A9 <userData>/cli-path-backup.json 存在", backupExists, backupFile);
    check("A10 备份文件里的 value === 原值（未展开）",
      !!backup && backup.value === original.value,
      backup ? `len=${String(backup.value).length}` : "无备份");
    check("A11 备份文件里的 type === 原类型",
      !!backup && backup.type === original.type, backup ? backup.type : "无备份");

    // --- shim 目录 ---
    let binFiles = [];
    try { binFiles = fs.existsSync(app.shimDir) ? fs.readdirSync(app.shimDir).sort() : []; } catch { /* ignore */ }
    check("A12 shim 目录只有 dsh + dsh.cmd（不含内置 node/pnpm）",
      binFiles.length === 2 && binFiles.includes("dsh") && binFiles.includes("dsh.cmd"),
      JSON.stringify(binFiles));

    const cmdShim = fs.existsSync(path.join(app.shimDir, "dsh.cmd"))
      ? fs.readFileSync(path.join(app.shimDir, "dsh.cmd"), "utf8") : "";
    const posixShim = fs.existsSync(path.join(app.shimDir, "dsh"))
      ? fs.readFileSync(path.join(app.shimDir, "dsh"), "utf8") : "";
    check("A13 dsh.cmd 里 --expose-internals 排在 bin.js 之前",
      /--expose-internals\s+"%DSH_BIN%"/.test(cmdShim),
      (cmdShim.split("\n").find((l) => l.includes("--expose-internals")) || "").trim());
    check("A14 shim 指向内置 Node（build/node/win32-x64/node.exe）",
      cmdShim.includes(BUNDLED_NODE), cmdShim.includes(BUNDLED_NODE) ? BUNDLED_NODE : cmdShim.slice(0, 200));
    check("A15 shim 指向托管核心的 lib/bin.js",
      /DSH_BIN=.*@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/.test(cmdShim),
      (cmdShim.split("\n").find((l) => l.indexOf("DSH_BIN=") === 0) || "").trim());
    check("A16 POSIX shim 同样带 --expose-internals",
      posixShim.includes("--expose-internals"), posixShim.split("\n").slice(-3).join(" | "));

    // --- 绝不指向 dsh.prev ---
    check("A17 shim 未指向被 park 的 dsh.prev",
      !/dsh\.prev/.test(cmdShim) && !/dsh\.prev/.test(posixShim), "ok");

    // --- 新终端里真的能用 dsh ---
    const childEnv = buildChildEnv();
    const whereRes = await runCmd("where dsh", childEnv);
    const whereLines = whereRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    check("A18 cmd `where dsh` 第一行是 <shimDir>\\dsh",
      whereLines[0] === path.join(app.shimDir, "dsh"), JSON.stringify(whereLines));
    check("A19 cmd `where dsh` 第二行是 <shimDir>\\dsh.cmd",
      whereLines[1] === path.join(app.shimDir, "dsh.cmd"), JSON.stringify(whereLines));

    const verRes = await runCmd("dsh --version", childEnv, 120000);
    const ver = (verRes.stdout + verRes.stderr).trim();
    check("A20 新终端里 `dsh --version` 可运行", !verRes.err && /^\d+\.\d+\.\d+/.test(ver), ver.split("\n")[0] || verRes.err);

    // Git Bash 的 MSYS 路径映射（%TEMP% → /tmp）不可预测，用 cygpath -w 归一化。
    const bashRes = await runBash("command -v dsh; cygpath -w \"$(command -v dsh)\"; dsh --version", childEnv, 120000);
    const bashLines = bashRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const bashWin = (bashLines[1] || "").replace(/\//g, "\\");
    check("A21 Git Bash `command -v dsh` 解析到 shim 目录",
      bashWin.toLowerCase() === path.join(app.shimDir, "dsh").toLowerCase(),
      `got=${bashLines[0]} (win=${bashWin})`);
    check("A22 Git Bash 里 `dsh --version` 可运行",
      /^\d+\.\d+\.\d+/.test(bashLines[2] || ""), bashLines[2] || bashRes.stderr);

    const fullLog = readLog(app);
    check("A23 主进程日志无 uncaughtException / unhandledRejection",
      !/uncaughtException|unhandledRejection/.test(fullLog), "ok");

    return { app, ok: true, targetUrl: urlM[1], version: ver.split("\n")[0] };
  } catch (err) {
    check("A* Phase A 执行异常", false, err.message);
    return { app, ok: false };
  }
}

async function phaseB(app) {
  head("Phase B — 真实 UI 点击（设置 → 桌面版 → 开关）");
  const target = await waitAppTarget(60000);
  if (!target) {
    check("B0 找到 DSH 页面 target", false, "no target");
    return { ok: false };
  }
  const cdp = await cdpConnect(target.webSocketDebuggerUrl);
  try {
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    const state0 = await cdpEval(cdp, STATE_SCRIPT);
    check("B1 getUpdateState(): cliOnPath === true", state0 && state0.cliOnPath === true, JSON.stringify(state0));
    check("B2 getUpdateState(): cliPathApplied === true", state0 && state0.cliPathApplied === true, JSON.stringify(state0));
    check("B3 getUpdateState(): cliPathError 为空", state0 && !state0.cliPathError, JSON.stringify(state0));
    check("B4 getUpdateState(): cliShimDir === <userData>/bin",
      state0 && state0.cliShimDir === app.shimDir, JSON.stringify(state0));
    check("B5 getUpdateState(): cliPathSkipped 为空（未被门禁拦下）",
      state0 && !state0.cliPathSkipped, JSON.stringify(state0));

    const nav = await cdpEval(cdp, NAV_SCRIPT);
    check("B6 导航到「设置 → 桌面版」并找到 CLI 开关行", !!(nav && nav.ok),
      nav && nav.ok ? JSON.stringify(nav.steps) : JSON.stringify(nav));
    if (!nav || !nav.ok) return { ok: false };
    check("B7 CLI 开关行可见且尺寸非零",
      nav.rect && nav.rect.w > 0 && nav.rect.h > 0 && nav.visible !== false,
      JSON.stringify({ rect: nav.rect, visible: nav.visible }));
    check("B8 CLI 行内存在 checkbox 开关", nav.hasToggle === true, JSON.stringify({ hasToggle: nav.hasToggle }));
    check("B9 状态行显示「已生效：<dir>（新开终端即可使用 dsh）」",
      Array.isArray(nav.status) && nav.status.some((s) => s.startsWith("已生效：") && s.includes(app.shimDir)),
      JSON.stringify(nav.status));

    // 截图：开启状态
    const shot1 = await cdp.send("Page.captureScreenshot", { format: "png" });
    if (shot1 && shot1.data) {
      fs.writeFileSync(SHOT_ON, Buffer.from(shot1.data, "base64"));
      check("B10 截图（开启态）已保存", fs.existsSync(SHOT_ON), SHOT_ON);
    } else {
      check("B10 截图（开启态）已保存", false, "captureScreenshot 无数据");
    }

    // --- 关掉 ---
    const logLenBefore = readLog(app).length;
    const tog = await cdpEval(cdp, TOGGLE_SCRIPT);
    check("B11 点击开关（关闭）成功触发", !!(tog && tog.ok), JSON.stringify(tog));
    check("B12 关闭后的 toast 文案正确",
      !!(tog && tog.toastText === "已关闭：已从 PATH 移除 dsh 命令"),
      JSON.stringify(tog && tog.toastText));

    let off = null;
    for (let i = 0; i < 60; i++) {
      off = await cdpEval(cdp, STATE_SCRIPT);
      if (off && off.cliOnPath === false && off.cliPathApplied === false) break;
      await sleep(250);
    }
    check("B13 关闭后 getUpdateState(): cliOnPath === false", off && off.cliOnPath === false, JSON.stringify(off));
    check("B14 关闭后 getUpdateState(): cliPathApplied === false", off && off.cliPathApplied === false, JSON.stringify(off));

    const curOff = readUserPath();
    check("B15 关闭后注册表回到原值（逐字节 + 类型）",
      !!curOff && curOff.type === ORIGINAL.type && curOff.value === ORIGINAL.value,
      curOff ? `${curOff.type} len=${curOff.value.length}` : "读取失败");
    check("B16 关闭后 shim 文件已删除",
      !fs.existsSync(path.join(app.shimDir, "dsh")) && !fs.existsSync(path.join(app.shimDir, "dsh.cmd")),
      app.shimDir);
    check("B17 关闭后备份文件已删除",
      !fs.existsSync(path.join(app.userData, "cli-path-backup.json")), "cli-path-backup.json");
    check("B18 日志出现 `cli-path: user PATH entry removed`",
      logHasNewLine(app, logLenBefore, "cli-path: user PATH entry removed"), "ok");

    const shot2 = await cdp.send("Page.captureScreenshot", { format: "png" });
    if (shot2 && shot2.data) {
      fs.writeFileSync(SHOT_OFF, Buffer.from(shot2.data, "base64"));
      check("B19 截图（关闭态）已保存", fs.existsSync(SHOT_OFF), SHOT_OFF);
    } else {
      check("B19 截图（关闭态）已保存", false, "captureScreenshot 无数据");
    }

    // --- 再打开 ---
    const tog2 = await cdpEval(cdp, TOGGLE_SCRIPT);
    check("B20 再次点击开关（开启）成功触发", !!(tog2 && tog2.ok), JSON.stringify(tog2));
    check("B21 开启后的 toast 文案正确",
      !!(tog2 && tog2.toastText === "已开启：dsh 命令已加入 PATH（新开终端生效）"),
      JSON.stringify(tog2 && tog2.toastText));

    let on = null;
    for (let i = 0; i < 60; i++) {
      on = await cdpEval(cdp, STATE_SCRIPT);
      if (on && on.cliOnPath === true && on.cliPathApplied === true) break;
      await sleep(250);
    }
    check("B22 再开启后 getUpdateState(): cliOnPath/cliPathApplied 均为 true",
      on && on.cliOnPath === true && on.cliPathApplied === true, JSON.stringify(on));

    const curOn = readUserPath();
    check("B23 再开启后注册表 === shimDir + ';' + 原值",
      !!curOn && curOn.value === app.shimDir + ";" + ORIGINAL.value && curOn.type === ORIGINAL.type,
      curOn ? `${curOn.type} len=${curOn.value.length}` : "读取失败");

    // --- 幂等：再等 2s，注册表不应被重复改写 ---
    const logLen3 = readLog(app).length;
    await sleep(2000);
    const curIdem = readUserPath();
    check("B24 幂等：2s 后注册表值不变",
      !!curIdem && curIdem.value === app.shimDir + ";" + ORIGINAL.value,
      curIdem ? `len=${curIdem.value.length}` : "读取失败");
    check("B25 幂等：没有新的 `user PATH updated` 日志",
      !logHasNewLine(app, logLen3, "cli-path: user PATH updated"), "ok");

    return { ok: true, off: off, on: on };
  } catch (err) {
    check("B* Phase B 执行异常", false, err.message);
    return { ok: false };
  } finally {
    cdp.close();
  }
}

async function phaseC(original) {
  head("Phase C — 门禁（isolated / env-off / 移除也受门禁约束）");

  // 先把注册表摆回「原值」这一干净基线，后面的门禁用例才有可比性。
  writeUserPath(original.type, original.value);
  await broadcastEnvChange();
  const base0 = readUserPath();
  check("C0 基线：注册表 === 原值", !!base0 && base0.value === original.value,
    base0 ? `len=${base0.value.length}` : "读取失败");

  // C1: isolated（设了 DSH_DESKTOP_USER_DATA 但没有 DSH_DESKTOP_E2E_CLI_PATH）
  {
    const app = await launchApp({
      label: "C1",
      unset: ["DSH_DESKTOP_E2E_CLI_PATH", "DSH_DESKTOP_CLI_PATH"]
    });
    try {
      const r = await waitForLog(app, /cli-path: skipped \(isolated\)/, 240000);
      check("C1 日志出现 `cli-path: skipped (isolated)`", !!r.m, r.m ? r.m[0] : readLog(app).slice(-300));
      const cur = readUserPath();
      check("C1 注册表 === 原值（未被改动）",
        !!cur && cur.type === original.type && cur.value === original.value,
        cur ? `len=${cur.value.length}` : "读取失败");
      check("C1 shim 仍然生成了（门禁只挡 PATH 写入）",
        fs.existsSync(path.join(app.shimDir, "dsh")) && fs.existsSync(path.join(app.shimDir, "dsh.cmd")),
        app.shimDir);
    } finally {
      await stopApp(app);
    }
  }

  // C2: env-off（DSH_DESKTOP_CLI_PATH=0）
  {
    const app = await launchApp({
      label: "C2",
      env: { DSH_DESKTOP_E2E_CLI_PATH: "1", DSH_DESKTOP_CLI_PATH: "0" }
    });
    try {
      const r = await waitForLog(app, /cli-path: skipped \(env-off\)/, 240000);
      check("C2 日志出现 `cli-path: skipped (env-off)`", !!r.m, r.m ? r.m[0] : readLog(app).slice(-300));
      const cur = readUserPath();
      check("C2 注册表 === 原值（未被改动）",
        !!cur && cur.type === original.type && cur.value === original.value,
        cur ? `len=${cur.value.length}` : "读取失败");
      check("C2 shim 仍然生成了（门禁只挡 PATH 写入）",
        fs.existsSync(path.join(app.shimDir, "dsh")) && fs.existsSync(path.join(app.shimDir, "dsh.cmd")),
        app.shimDir);
    } finally {
      await stopApp(app);
    }
  }

  // C3: 移除也受门禁约束（isolated + cliOnPath=false）
  // 预置两样东西：① PATH 里「已发布」的 shim 目录条目 ② <userData>/bin 里的
  // 哨兵 shim 文件。门禁生效时**两者都必须原封不动**：条目留着、shim 也不许删
  // （删了就变成「PATH 里有条目、目录里却没有启动器」的悬空条目）。
  {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-cli-path-c3-"));
    const c3ShimDir = path.join(base, "userData", "bin");
    writeSentinelShim(c3ShimDir);
    writeSentinelStateFiles(path.join(base, "userData"));
    const seeded = c3ShimDir + ";" + original.value;
    writeUserPath(original.type, seeded);
    await broadcastEnvChange();
    check("C3 前置：注册表已含 C3 的 shim 目录",
      (readUserPath() || {}).value === seeded, seeded.slice(0, 80) + "…");
    check("C3 前置：哨兵 shim 已就位", sentinelIntact(c3ShimDir), c3ShimDir);
    check("C3 前置：哨兵备份 / state 文件已就位",
      stateFilesIntact(path.join(base, "userData")),
      "cli-path-backup.json / cli-path-state.json");
    const app = await launchApp({
      label: "C3",
      base,
      unset: ["DSH_DESKTOP_E2E_CLI_PATH", "DSH_DESKTOP_CLI_PATH"],
      seedSettings: { cliOnPath: false }
    });
    try {
      const r = await waitForLog(app, /cli-path: removal skipped \(isolated\)/, 240000);
      check("C3 日志出现 `cli-path: removal skipped (isolated)`", !!r.m, r.m ? r.m[0] : readLog(app).slice(-300));
      const cur = readUserPath();
      check("C3 注册表未被移除（移除被门禁拦下，条目原样保留）",
        !!cur && cur.type === original.type && cur.value === seeded,
        cur ? `len=${cur.value.length}` : "读取失败");
      // 门禁拦下「移除」时**什么都不动**：不改 PATH、不删 shim、不删备份。
      // 删了 shim 会让 PATH 里留下一个没有启动器的悬空条目。
      check("C3 哨兵 shim 逐字节原样保留（gated 移除不得删 shim → 不留悬空条目）",
        sentinelIntact(app.shimDir), app.shimDir);
      check("C3 备份 / state 文件也逐字节未被删（gated 移除不动任何东西）",
        stateFilesIntact(app.userData),
        "cli-path-backup.json / cli-path-state.json");
    } finally {
      await stopApp(app);
    }
  }

  // C4: dev 门禁（DSH_DESKTOP_E2E_CLI_PATH=1 + **不设** DSH_DESKTOP_CLI_PATH）
  // app.isPackaged 为假 → reason "dev"。dev 跑与打包版**共用同一个
  // <userData>**（Electron 的 app.getName() 取 productName，实测
  // `electron .` 的 userData = %APPDATA%\DeepSeek Harness Desktop），所以
  // dev 跑既不能改 PATH，也不能覆盖已安装应用发布的 shim。
  {
    // 先把基线还回去，给 C4 一个干净起点
    writeUserPath(original.type, original.value);
    await broadcastEnvChange();
    const baseCur = readUserPath();
    check("C4 前置：注册表回到基线",
      !!baseCur && baseCur.type === original.type && baseCur.value === original.value,
      baseCur ? `len=${baseCur.value.length}` : "读取失败");

    const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-cli-path-c4-"));
    const c4ShimDir = path.join(base, "userData", "bin");
    writeSentinelShim(c4ShimDir);
    check("C4 前置：哨兵 shim 已就位", sentinelIntact(c4ShimDir), c4ShimDir);

    const app = await launchApp({
      label: "C4",
      base,
      unset: ["DSH_DESKTOP_CLI_PATH"],
      env: { DSH_DESKTOP_E2E_CLI_PATH: "1" }
    });
    try {
      const r = await waitForLog(app, /cli-path: skipped \(dev\)/, 240000);
      check("C4 日志出现 `cli-path: skipped (dev)`", !!r.m, r.m ? r.m[0] : readLog(app).slice(-300));
      const cur = readUserPath();
      check("C4 注册表 === 原值（dev 门禁未写 PATH）",
        !!cur && cur.type === original.type && cur.value === original.value,
        cur ? `len=${cur.value.length}` : "读取失败");
      check("C4 哨兵 shim 逐字节未被覆盖（dev 跑不得改已发布的 shim）",
        sentinelIntact(app.shimDir), app.shimDir);
      check("C4 dev 档没有另写 shim（目录里只有哨兵那两份）",
        fs.existsSync(path.join(app.shimDir, "dsh"))
        && fs.existsSync(path.join(app.shimDir, "dsh.cmd")),
        app.shimDir);
    } finally {
      await stopApp(app);
    }
  }

  // 收尾：把基线还回去
  writeUserPath(original.type, original.value);
  await broadcastEnvChange();
}

// ---- 主流程 ----------------------------------------------------------------
(async () => {
  console.log("e2e-cli-path —— 真机验证「把 dsh 命令加入 PATH」");
  console.log(`  端口：${PORT}（绝不动 3080）  CDP：${CDP_PORT}  electron：${ELECTRON}`);

  head("前置检查");
  check("C0.1 electron.exe 存在", fs.existsSync(ELECTRON), ELECTRON);
  check("C0.2 托管核心存在", fs.existsSync(path.join(MANAGED, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")),
    MANAGED);
  check("C0.3 内置 Node 存在", fs.existsSync(BUNDLED_NODE), BUNDLED_NODE);
  check("C0.4 Git Bash 存在", fs.existsSync(GIT_BASH), GIT_BASH);
  const portFree = await isPortFree(PORT);
  check("C0.5 端口 3217 空闲", portFree, String(PORT));
  const cdpFree = await isPortFree(CDP_PORT);
  check("C0.6 CDP 端口 9334 空闲", cdpFree, String(CDP_PORT));
  if (!portFree || !cdpFree) {
    console.log("\nE2E RESULT: FAIL（前置检查未通过）");
    process.exitCode = 1;
    return;
  }

  // 备份
  head("备份真实用户 PATH");
  let original;
  try {
    original = saveBackup();
  } catch (e) {
    console.log(`E2E RESULT: FAIL —— ${e.message}`);
    process.exitCode = 1;
    return;
  }

  const report = {
    startedAt: new Date().toISOString(),
    port: PORT,
    cdpPort: CDP_PORT,
    original: { type: original.type, length: original.value.length },
    backupFile: BACKUP_FILE,
    assertions: [],
    notes: []
  };

  let phaseAApp = null;
  try {
    const a = await phaseA(original);
    phaseAApp = a.app;
    report.phaseA = { ok: !!a.ok };

    if (phaseAApp) {
      const b = await phaseB(phaseAApp);
      report.phaseB = { ok: !!b.ok };
    }
  } catch (err) {
    check("* 主流程异常", false, err.message);
  } finally {
    if (phaseAApp) await stopApp(phaseAApp);
  }

  // Phase C 在 A/B 之后跑（需要干净的注册表状态）
  try {
    await phaseC(original);
    report.phaseC = { ok: true };
  } catch (err) {
    check("* Phase C 异常", false, err.message);
    report.phaseC = { ok: false, error: err.message };
  }

  // ---- 收尾：还原 ----
  head("收尾 —— 还原真实用户 PATH");
  await restoreRegistryAsync("end");

  const finalCur = readUserPath();
  check("Z1 结束后注册表 === 原值（类型 + 逐字节）",
    !!finalCur && finalCur.type === ORIGINAL.type && finalCur.value === ORIGINAL.value,
    finalCur ? `${finalCur.type} len=${finalCur.value.length}` : "读取失败");
  check("Z2 结束后无残留的 dsh PATH 条目",
    !!finalCur && !finalCur.value.split(";").some((e) => /[\\/]bin$/i.test(e.trim()) && /dsh-e2e-cli-path/i.test(e)),
    "ok");

  const failed = assertions.filter((a) => !a.ok);
  report.finishedAt = new Date().toISOString();
  report.assertions = assertions;
  report.failed = failed.length;
  report.total = assertions.length;
  report.finalRegistry = finalCur ? { type: finalCur.type, length: finalCur.value.length } : null;
  report.screenshots = { on: SHOT_ON, off: SHOT_OFF };
  try {
    fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2), "utf8");
    console.log(`\n报告已写入：${REPORT_FILE}`);
  } catch (e) {
    console.log(`\n报告写入失败：${e.message}`);
  }

  console.log(`\n断言：${assertions.length - failed.length}/${assertions.length} 通过`);
  if (failed.length) {
    console.log("失败项：");
    for (const f of failed) console.log(`  - ${f.label}${f.detail ? " — " + f.detail : ""}`);
  }
  console.log(`\nE2E RESULT: ${failed.length ? "FAIL" : "PASS"}`);
  process.exitCode = failed.length ? 1 : 0;
})().catch((err) => {
  console.error("脚本异常：", err);
  restoreRegistrySync("crash");
  process.exitCode = 1;
});
