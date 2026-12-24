"use strict";

/**
 * 鲸港 WhaleHarbor — the desktop shell for DeepSeek Harness
 * ------------------------
 * A thin Electron shell (published to GitHub) that does NOT bundle the DSH
 * core. DSH is installed on the target machine into the app's user-data
 * directory via the bundled pnpm (npm fallback), and launched under the
 * bundled standalone Node runtime (build/node, a real console-subsystem
 * node binary; see `bundledNode()`), with the Electron-embedded Node
 * (ELECTRON_RUN_AS_NODE) as the fallback. An update check on
 * start + a "检查更新" menu keeps DSH up to date (registry HTTP version
 * query + pnpm add).
 *
 * Why pnpm for the managed install: the DSH core tree is ~195 interdependent
 * @deepseek-ai/* packages (plus react peerDeps), and this shell always
 * installs `@latest` into a bare prefix — no lockfile, so npm's arborist
 * re-resolves the WHOLE tree from scratch every time. Measured on this tree:
 * npm resolution ALONE burns >10 min of single-threaded CPU (placeDep goes
 * superlinear); pnpm resolves + downloads + links the same tree in ~18 s.
 *
 * Flow:
 *   1. resolve the newest available DSH (user-data dir, then any complete
 *      local install such as the npm _npx cache), installing via the bundled
 *      installer when none exists (with a determinate progress bar),
 *   2. pre-check the port; on conflict offer a change-port panel,
 *   3. spawn the core under the bundled standalone Node runtime (default
 *      port 3080),
 *   4. stream install/DSH output into the splash so progress is visible,
 *      route every startup/crash failure to the splash error panel (retry /
 *      change port / quit) instead of a bare system popup,
 *   5. kill the whole DSH tree on quit, offer restart on crash, and a
 *      watchdog that reports a stalled startup instead of hanging silently.
 * Updates stop the DSH core before installing (replacing files under a
 * running core crashed on Windows), then restart the core with the new version.
 */

const { app, BrowserWindow, Menu, Tray, shell, ipcMain, nativeImage, powerSaveBlocker, powerMonitor, Notification, clipboard, screen, nativeTheme } = require("electron");
const { spawn, execFileSync, execFile } = require("child_process");
const path = require("path");
const http = require("http");
const https = require("https");
const fs = require("fs");
const net = require("net");
const crypto = require("crypto");
const os = require("os");
const { promisify } = require("util");
const pluginRecoveryLib = require("./plugin-recovery.js");
const { extractDshUrl } = require("./url-extract.js");
const { compareCoreVersions, isAtLeastByTriple, isNewer } = require("./core-version.js");
const { pickShellAsset, parseAssetDigest } = require("./shell-asset.js");
const { parseSettingsText } = require("./settings-json.js");
const cliPath = require("./cli-path.js");

// Promisified child_process.execFile — the registry helper in cli-path.js
// takes it as an injected dependency (never spawns anything itself), so
// the unit tests can drive it with a fake.
const cliExecFile = promisify(execFile);

// stdout/stderr may be PIPES whose reader went away (dev shells, CI output
// collectors, background-job harnesses): an async EPIPE then surfaces from
// the stream as an uncaughtException — and our handler logs, re-throwing
// EPIPE, looping at ~30 MB/s of log spam (measured 2026-09-18). Swallow
// stream-level write errors; the file sink in log() is authoritative.
for (const stream of [process.stdout, process.stderr]) {
  try { if (stream) stream.on("error", () => {}); } catch { /* not attachable */ }
}

const DEFAULT_PORT = 3080;

// Display brand. NOTE: package.json productName stays "DeepSeek Harness
// Desktop" — it decides the userData path & installer identity; only this
// user-visible string carries the new brand.
const APP_NAME = "鲸港 WhaleHarbor";
/**
 * ASCII-only User-Agent for the shell self-update HTTP requests. HTTP headers
 * must be latin-1: using APP_NAME ("鲸港 WhaleHarbor") here made EVERY
 * queryShellLatest/downloadFile call throw ERR_INVALID_CHAR synchronously —
 * silent "检查失败" since the v1.7.0 brand rename, and a boot+60s crash panel
 * once the background check timer landed in 1.9.4. Display surfaces keep
 * APP_NAME; wire headers get this constant.
 */
const SHELL_UA = "WhaleHarbor/" + app.getVersion();
/** GitHub repo that hosts the shell's own releases (owner/repo). */
const SHELL_REPO = process.env.DSH_DESKTOP_SHELL_REPO || "MoonlitDropOfBlood/DSH-Desktop";
/** GitHub API / release-download mirror prefixes (trailing slash REQUIRED),
 *  used ONLY as fallback when github.com is unreachable (国内网络). These are
 *  community transparent proxies — never trust them with unverified binaries:
 *  the downloaded installer is verified against GitHub's per-asset sha256
 *  digest BEFORE launch (releases published without a digest skip verification
 *  and say so in the log). Mirrors are attempted strictly in order and any
 *  HTTP failure — or a digest mismatch — moves to the next source.
 *  Set DSH_DESKTOP_SHELL_MIRRORS to a comma-separated list to override, or to
 *  an empty string to disable mirrors entirely. 方案 A (self-hosted OSS
 *  latest.json + direct links) lands by pointing DSH_DESKTOP_SHELL_REPO /
 *  these mirrors at our own infrastructure. */
const SHELL_MIRRORS = process.env.DSH_DESKTOP_SHELL_MIRRORS !== undefined
  ? process.env.DSH_DESKTOP_SHELL_MIRRORS.split(",").map((s) => s.trim()).filter(Boolean)
  : ["https://gh-proxy.com/"];
/** npm dist-tag channels for the DSH core update (设置「核心」→「更新渠道」).
 *  稳定版 = latest / 体验版 = next / 实验版 = alpha. Tags are MOVING pointers —
 *  each resolves to whatever the registry currently pins, and a channel that
 *  has no published version yet simply reports "no update". */
const CORE_CHANNELS = ["latest", "next", "alpha"];

/** The npm dist-tag backing the user-selected core update channel. */
function coreChannelTag() {
  const ch = readSettings().coreChannel;
  return CORE_CHANNELS.indexOf(ch) >= 0 ? ch : "latest";
}

/**
 * npm spec used for install / update / version-check of the DSH core.
 * DSH_DESKTOP_SPEC (debug/CI override) wins over the channel selection.
 */
function coreSpec() {
  return process.env.DSH_DESKTOP_SPEC || "@deepseek-ai/dsh@" + coreChannelTag();
}
/** Registry passed to npm. npmmirror is fast/reliable in mainland China. */
const DEFAULT_NPM_REGISTRY = "https://registry.npmmirror.com";
/** Alternate registries tried in order when the default is unreachable/slow. */
const FALLBACK_REGISTRIES = [
  "https://registry.npmmirror.com",
  "https://registry.npmjs.org"
];
/** Number of 500 ms polls (30 minutes) before we declare the server unreachable. */
const MAX_WAIT_POLLS = 3600;
/** Watchdog: if DSH (including a first-time install) is not up within this, act. */
const DEFAULT_STARTUP_TIMEOUT = 30 * 60 * 1000;
/** Rough first-install size used to render a determinate download progress bar. */
const INSTALL_ESTIMATE_MB = (() => {
  const n = Number(process.env.DSH_DESKTOP_INSTALL_ESTIMATE_MB);
  return Number.isFinite(n) && n > 0 ? n : 250;
})();
/** If an install makes no progress (no extraction & no output) this long, kill it. */
const INSTALL_STALL_MS = (() => {
  const s = Number(process.env.DSH_DESKTOP_INSTALL_STALL_SECONDS);
  return Number.isFinite(s) && s > 0 ? s * 1000 : 120 * 1000;
})();
/**
 * Grace period for ADOPTING an externally restarted DSH: when the core exits
 * unexpectedly, a plugin (e.g. dshmarket's one-click self-restart) may be
 * bringing up a detached replacement on the SAME port seconds later. Probe
 * the port this long before reporting the exit as a crash — adopting the
 * replacement beats a crash panel followed by a "port in use" deadlock when
 * the user retries.
 */
const ADOPT_RESTART_GRACE_MS = 12000;
/**
 * How long a RESTART chain waits for the just-killed core's port to be
 * released before falling back to the port-in-use panel. TerminateProcess
 * release is normally immediate, but a big process tree (or AV scanning it)
 * can lag seconds — flashing "端口已被占用" mid-restart is exactly the
 * "manual restart sometimes fails" flake. Cold starts never wait: for them
 * an occupied port means a FOREIGN process and belongs in the panel.
 */
const PORT_RELEASE_WAIT_MS = 10000;

/**
 * Headless boot check for a freshly updated core before the shell commits to
 * it (updateDSH → smokeBootDSH). A broken tree (version skew, bad bundle)
 * dies at import within seconds of `bin.js` booting — far cheaper to catch
 * on a scratch port than after the update replaced a working core.
 * DSH_DESKTOP_SMOKE_SECONDS overrides (production never sets it).
 */
const SMOKE_BOOT_TIMEOUT_MS = (Number(process.env.DSH_DESKTOP_SMOKE_SECONDS) > 0
  ? Number(process.env.DSH_DESKTOP_SMOKE_SECONDS)
  : 90) * 1000;

let mainWindow = null;
let dshProc = null;
let dshUrl = null;
/**
 * Spawn timestamp of the current core generation. Used only for the
 * diagnostic "core ready in N ms" log line at URL detection — keeping boot
 * costs attributable from the log alone (shell prep vs core boot).
 */
let lastSpawnAt = 0;
/**
 * Generation counter for spawned DSH cores. EVERY deferred decision taken on
 * behalf of a core (its exit report, the adopt probe, openDSH) must carry the
 * serial of the core it speaks for and re-check spawnSerial before acting:
 * a manual restart / update kills the old core and spawns a new one, and the
 * old core's late "exit" event or its still-running 12s adopt probe would
 * otherwise paint a crash panel over a healthy restart — or worse, ADOPT the
 * replacement core the shell spawned itself (adoptedPid corruption).
 */
let spawnSerial = 0;
/**
 * PID of an externally restarted DSH core the shell ADOPTED (it owns the port
 * but is not our child — no exit events, no stdio). Tracked so killDSH /
 * restart / quit can still manage it. Null while we own the child ourselves.
 */
let adoptedPid = null;
let quitRequested = false;
let restartRequested = false;
/**
 * PID of the core killDSH most recently issued a kill for. The restart
 * chain's port-recheck uses it to recognize "the port is still held by the
 * VERY core we killed" and re-issue the kill — a silently no-op'd taskkill
 * (nonzero exit, AV interference) otherwise surfaces as a "端口已被占用"
 * panel 10s later. The pid is pinned by our still-open child process handle,
 * so it cannot have been recycled to a foreign process during the wait.
 */
let lastKilledPid = null;
let watchdogTimer = null;
let tray = null;
let isQuitting = false;
const logTail = [];

/**
 * Plugin-failure auto-recovery state (see plugin-recovery.js for the pure
 * logic). When the core dies DURING BOOT because a plugin fails to load, the
 * shell parses the dead child's own output, drops the culprit third-party
 * bundles from the profile (system @deepseek-ai/* bundles are NEVER touched
 * — their repair path is a core update, not a profile edit), and respawns.
 * After the core finally comes up, openDSH shows an info panel listing what
 * was uninstalled before letting the user in.
 */
const pluginRecovery = {
  retries: 0,              // auto-recovery attempts spent this shell session
  removed: [],             // [{ name, note }] — for the post-start info panel
  notifiedCount: 0,        // how many `removed` entries the panel has covered
  desktopPluginDropped: false, // shell's own controls plugin broke the boot
  pendingUrl: null         // DSH url waiting behind the info panel
};
/** Hard cap on auto-recovery respawns per shell session (loop safety). */
const PLUGIN_RECOVERY_MAX = 4;

// ---- single instance ------------------------------------------------------
// Debug/testing hook: DSH_DESKTOP_USER_DATA redirects the ENTIRE userData dir
// (managed DSH install, pnpm store, settings, generated patch). Combined with
// DSH_DESKTOP_HOME + DSH_DESKTOP_PORT it gives a completely isolated
// first-run environment — the single-instance lock is keyed by userData, so a
// redirected instance runs beside the real one. Must run BEFORE the lock
// request and any app.getPath("userData") read.
if (process.env.DSH_DESKTOP_USER_DATA) {
  try {
    fs.mkdirSync(process.env.DSH_DESKTOP_USER_DATA, { recursive: true });
    app.setPath("userData", process.env.DSH_DESKTOP_USER_DATA);
  } catch { /* bad path → keep the default */ }
}

// The desktop app does not support multiple instances. `app.quit()` alone is
// NOT enough: whenReady() still fires before the quit takes effect and would
// open a second window + spawn a second DSH (which then fails on the port).
// So a duplicate instance must skip the ENTIRE bootstrap below.
let gotSingleInstanceLock = false;
let pendingSecondInstanceFocus = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  gotSingleInstanceLock = true;
  // Second launch (desktop icon / exe double-click): bring the running
  // instance's window to the front instead of starting a new one.
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
    } else {
      pendingSecondInstanceFocus = true; // first instance still booting
    }
  });
}

// ---- crash visibility -----------------------------------------------------
// NEVER let an uncaught JS error in the main process become a Windows
// "has stopped working" dialog that the user cannot copy. Log it and surface
// it in the splash error panel (copyable), with a retry/quit escape hatch.
process.on("uncaughtException", (err) => {
  const text = err && err.stack ? err.stack : String(err);
  log(`uncaughtException: ${text}`);
  showStartupError({
    message: "主进程发生未捕获错误",
    detail: `${text}\n\n最近日志：\n${logTail.slice(-25).join("\n")}`,
    canChangePort: false
  });
});
process.on("unhandledRejection", (reason) => {
  const text = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  log(`unhandledRejection: ${text}`);
  showStartupError({
    message: "主进程发生未处理的异步错误",
    detail: `${text}\n\n最近日志：\n${logTail.slice(-25).join("\n")}`,
    canChangePort: false
  });
});

/** True while we are updating the core (its deliberate shutdown must not look like a crash). */
let isUpdating = false;
/** Callback for the in-page install-failure retry / switch-mirror / keep-current actions. */
let pendingInstallCb = null;
// True while updateDSH has parked the working install at dsh.prev: install
// failures must keep offering 「用当前版本继续」 even though resolveDSHBin()
// finds nothing under dsh/ (the old tree lives under the park name), and the
// continue/rollback paths restore it from there. Survives installWithRetry
// re-invocations from the panel's 重试/换镜像 buttons.
let updateParkedTree = false;

/**
 * THE ONE desktop update task (core install + 鲸港 self-update share it).
 *
 * Both flows replace files under the RUNNING app (the core update kills the
 * DSH child, the shell update launches an installer that replaces this exe),
 * so they can never overlap. Historically each entry point guarded only
 * itself — updateDSH's `installInProgress` and nothing at all for
 * dsh:downloadShellUpdate — which let a second click on the sidebar badge
 * start a whole parallel download into the same temp file. This single state
 * is the lock AND the renderer's status source:
 *
 *   null                              → idle
 *   { kind, phase, percent, done:false } → running (phase changes push at once)
 *   { kind, phase, percent, done:true, error } → finished, failed; the badge
 *                                        keeps showing 「更新失败，点击重试」
 *                                        until the next task starts.
 *
 * `kind` is "core" | "shell"; `phase` is a coarse step for the UI only
 * ("stopping" / "downloading" / "verifying" / "launching" / "restarting").
 */
let updateTask = null;
/** Last pushUpdateState() tick, so percent-driven pushes stay throttled. */
let updateTaskPushAt = 0;
/** Progress pushes below this interval are coalesced (phase changes are not). */
const UPDATE_TASK_PUSH_MS = 400;

// ---- helpers ---------------------------------------------------------------
/** Resolved lazily on first write (after the DSH_DESKTOP_USER_DATA override). */
let mainLogPath = null;
function log(msg) {
  const line = `[dsh-desktop] ${msg}`;
  // console.log CAN throw EPIPE when stdout is a broken pipe (output piped to
  // a reader that exited). Left uncaught it recursed through the
  // uncaughtException handler — which itself calls log() — flooding the log
  // file at ~30 MB/s (measured 2026-09-18). The file sink below is the
  // authoritative one; console loss must never take the process down.
  try { console.log(line); } catch { /* broken stdout pipe — ignore */ }
  logTail.push(line);
  if (logTail.length > 600) logTail.shift();
  // Persist to a small rotating file: in the packaged app console output is
  // invisible, and without on-disk history a restart/port flake leaves zero
  // evidence once the process exits.
  try {
    if (!mainLogPath) {
      mainLogPath = path.join(app.getPath("userData"), "dsh-desktop-main.log");
      try {
        if (fs.existsSync(mainLogPath) && fs.statSync(mainLogPath).size > 1024 * 1024) {
          fs.renameSync(mainLogPath, mainLogPath + ".old"); // keep one previous boot
        }
      } catch { /* rotation is best-effort */ }
      fs.appendFileSync(mainLogPath, `[${new Date().toISOString()}] === shell ${app.getVersion()} starting, pid ${process.pid} ===\n`);
    }
    fs.appendFileSync(mainLogPath, `[${new Date().toISOString()}] ${line}\n`);
  } catch { /* logging must never break the app */ }
}

function sendStatus(msg) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("dsh:status", msg);
  }
}

/** Stream a raw output line (npm/DSH) to the splash live-log. */
function sendLog(line) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("dsh:log", line);
  }
}

/** Load the splash/startup page (also used as the error + update screen). */
function loadSplashPage() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadFile(path.join(__dirname, "splash.html")).catch(() => {});
  }
}

/**
 * The effective port DSH will bind. Priority: DSH_DESKTOP_PORT env (dev), then
 * a port the user chose from the startup error panel (persisted), then 3080.
 */
function effectivePort() {
  const forced = process.env.DSH_DESKTOP_PORT;
  if (forced && /^\d+$/.test(forced)) return Number(forced);
  const saved = readSettings().port;
  if (saved && /^\d+$/.test(String(saved))) return Number(saved);
  return DEFAULT_PORT;
}

function resolvePortArgs() {
  return ["--port", String(effectivePort())];
}

/** True when nothing is listening on 127.0.0.1:port. */
function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

/** Find the first free port at/after `from` (bounded scan). */
function suggestFreePort(from) {
  const start = Math.max(1, from);
  return new Promise((resolve) => {
    let i = start;
    const tryNext = () => {
      if (i > start + 200) { resolve(null); return; }
      const p = i;
      const srv = net.createServer();
      srv.once("error", () => { i += 1; tryNext(); });
      srv.once("listening", () => srv.close(() => resolve(p)));
      srv.listen(p, "127.0.0.1");
    };
    tryNext();
  });
}

/**
 * PID of the process LISTENING on <port>, or null. Rare, bounded calls only
 * (adoption / guarded kill of an adopted core) — sync with a hard timeout.
 * v4 only: DSH binds 127.0.0.1, and netstat's TCPv6 rows are excluded by the
 * "TCP " proto match. lsof exits 1 when nothing matches → caught → null.
 */
function listenerPid(port) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("netstat", ["-ano"], { timeout: 8000, windowsHide: true, encoding: "utf8" });
      let anyMatch = null;
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/);
        if (!m || Number(m[2]) !== Number(port)) continue;
        // DSH serves loopback — prefer the 127.0.0.1 row when the port is
        // bound on several local addresses at once.
        if (m[1] === "127.0.0.1") return Number(m[3]);
        if (anyMatch === null) anyMatch = Number(m[3]);
      }
      return anyMatch;
    }
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: 8000, encoding: "utf8" });
    const pid = Number(out.split(/\r?\n/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Async recursive directory size in bytes. The managed tree reaches ~33k
 * files (≈615 ms for one SYNCHRONOUS walk) — doing that synchronously every
 * 1.5 s blocked the Electron main process and fought the installer's own
 * disk I/O. This walker yields on every call, so the UI stays responsive.
 */
function dirSize(dir, cb) {
  let total = 0;
  const walk = (p, done) => {
    fs.readdir(p, { withFileTypes: true }, (err, ents) => {
      if (err) return done(); // transient races / missing dir → partial total
      let i = 0;
      const next = () => {
        if (i >= ents.length) return done();
        const ent = ents[i++];
        const fp = path.join(p, ent.name);
        if (ent.isDirectory()) return walk(fp, next);
        if (ent.isFile()) return fs.stat(fp, (e, st) => { if (!e) total += st.size; next(); });
        next();
      };
      next();
    });
  };
  walk(dir, () => cb(total));
}

/**
 * Shared async size measurer over a set of dirs (install dir + pnpm store).
 * Polls that fire while a walk is in flight are QUEUED onto that walk's
 * completion (never answered with a stale value, never stacking walks) — the
 * progress baseline and the watchdog's first sample must both come from a
 * real measurement, not from the primed zero.
 */
function createSizeMeter(dirs) {
  let last = 0;
  let running = false;
  const waiters = [];
  const measure = (cb) => {
    if (cb) waiters.push(cb);
    if (running) return;
    running = true;
    let i = 0;
    let sum = 0;
    const next = () => {
      if (i >= dirs.length) {
        last = sum;
        running = false;
        const w = waiters.splice(0);
        for (const fn of w) { try { fn(sum); } catch { /* listener errors are non-fatal */ } }
        return;
      }
      dirSize(dirs[i++], (s) => { sum += s; next(); });
    };
    next();
  };
  // Prime `last` so current() is meaningful before the first poll finishes.
  measure();
  return { measure, current: () => last };
}

/**
 * While an install runs, poll the shared size meter and push a determinate
 * progress to the splash. Returns a stop(done) function. Downloads land in
 * the pnpm store FIRST and only then link into the install dir, so the meter
 * must cover both dirs for continuous progress (with the npm fallback the
 * store dir simply never grows).
 */
function trackInstallProgress(meter) {
  const estimateBytes = INSTALL_ESTIMATE_MB * 1024 * 1024;
  let baseline = null;
  let timer = null;
  meter.measure((s) => { baseline = s; });
  const poll = () => {
    if (baseline === null) return;
    meter.measure((sz) => {
      const delta = Math.max(0, sz - baseline);
      const percent = Math.min(99, Math.round((delta / estimateBytes) * 100));
      sendProgress({
        phase: "download",
        downloadedMB: delta / 1024 / 1024,
        percent,
        totalMB: estimateBytes / 1024 / 1024
      });
    });
  };
  timer = setInterval(poll, 2000);
  poll();
  return (done) => {
    if (timer) clearInterval(timer);
    timer = null;
    if (done) {
      sendProgress({
        phase: "done",
        downloadedMB: estimateBytes / 1024 / 1024,
        percent: 100,
        totalMB: estimateBytes / 1024 / 1024
      });
    }
  };
}

function sendProgress(p) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("dsh:progress", p);
  }
}

/**
 * Route any failure to the splash error panel (never a bare system popup, so
 * the user can always select & copy the message). The panel renders one button
 * per action; when `info.actions` is absent a default set is used
 * (重试 / 换端口并重试 / 退出) based on canChangePort.
 */
/**
 * Translate known startup-panel action labels to the UI locale. Callers
 * author labels in Chinese (the historical default); the splash cannot
 * translate them because custom labels are free-form. Reverse-lookup table:
 * an exact zh match maps to a dictionary key and is re-rendered in the
 * current locale; anything else passes through untouched. When the locale
 * is zh-CN the lookup is a no-op by construction (zh value === input).
 */
function localizeActionLabels(actions) {
  const LABEL_TO_KEY = {
    "重试": "splash.action.retry",
    "退出": "splash.action.quit",
    "换端口并重试": "splash.action.changePort",
    "换镜像重试": "splash.action.installSwitchRegistry",
    "用当前版本继续": "splash.action.installContinue",
    "进入 DeepSeek Harness": "splash.action.enter"
  };
  const locale = currentLocale();
  if (locale === "zh-CN" || !Array.isArray(actions)) return actions;
  return actions.map((a) => {
    const key = a && typeof a.label === "string" ? LABEL_TO_KEY[a.label] : null;
    return key ? { ...a, label: require("./locales.js").t(key, locale) } : a;
  });
}

function showStartupError(info) {
  log(`startup error: ${info.message}`);
  if (quitRequested || isQuitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const payload = { ...info };
  if (!Array.isArray(payload.actions) || payload.actions.length === 0) {
    const actions = [{ id: "retry", label: "重试" }];
    if (payload.canChangePort) actions.push({ id: "changePort", label: "换端口并重试" });
    actions.push({ id: "quit", label: "退出" });
    payload.actions = actions;
  }
  payload.actions = localizeActionLabels(payload.actions);
  const isSplash = (() => {
    try { return mainWindow.webContents.getURL().startsWith("file:"); } catch { return false; }
  })();
  const send = (p) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("dsh:startupError", p);
    }
  };
  // Only load the splash when we are not already on it; always send the panel
  // AFTER the page is ready so the listener is registered (no lost message).
  const ensureLoaded = () => {
    if (isSplash) return Promise.resolve();
    return mainWindow.loadFile(path.join(__dirname, "splash.html")).catch(() => {});
  };
  const payloadPromise = payload.canChangePort
    ? suggestFreePort(effectivePort()).then((port) => ({ ...payload, suggestPort: port ?? payload.suggestPort ?? null }))
    : Promise.resolve({ ...payload, suggestPort: null });
  payloadPromise.then((p) => ensureLoaded().then(() => send(p)));
}

/**
 * Belt-and-suspenders for the frameless window: if the DSH page loaded but the
 * desktop plugin failed to mount (so the close button is missing), inject a
 * minimal native-style control strip straight into the page. Idempotent.
 */
function ensureFallbackControls() {
  if (!mainWindow || mainWindow.isDestroyed() || quitRequested) return;
  mainWindow.webContents.executeJavaScript(`
    (function () {
      if (window.__dshDesktopFallbackInjected) return;
      window.__dshDesktopFallbackInjected = true;
      if (document.querySelector('.dsh-desktop-controls')) return; // plugin controls present
      // Desktop mode marker — matches the plugin: only then is the DSH header's
      // original Session log button hidden.
      if (document.documentElement) document.documentElement.setAttribute('data-dsh-desktop', 'true');
      var css = document.createElement('style');
      css.textContent = [
        // Top strip starting where the sidebar ends, buttons at the right —
        // same layout as the plugin's own controls. The container is
        // pointer-events:none so it never swallows session-header clicks; the
        // drag handle is a THIN 12px strip at the very top edge (a full-height
        // drag strip used to cover the header and eat its clicks on macOS),
        // plus a second strip over the empty area above the sidebar's
        // brand/buttons. Colors use DSH theme tokens so they track light/dark.
        '.dsh-desktop-fallback{position:fixed;top:0;left:0;right:0;height:36px;display:flex;align-items:stretch;justify-content:flex-end;z-index:2147483000;user-select:none;pointer-events:none}',
        '.dsh-desktop-fallback .dsh-desktop-fallback-drag{position:absolute;top:0;left:0;right:132px;height:12px;-webkit-app-region:drag;pointer-events:auto}',
        '.dsh-desktop-fallback .dsh-desktop-fallback-drag-side{position:absolute;top:0;right:100%;width:0;height:12px;-webkit-app-region:drag;pointer-events:auto}',
        '.dsh-desktop-fallback .fb{width:44px;box-sizing:border-box;height:100%;margin:0;padding:0;display:flex;align-items:center;justify-content:center;cursor:pointer;color:var(--dsw-alias-label-secondary,#61666b);border:none;background:transparent;-webkit-app-region:no-drag;pointer-events:auto}',
        '.dsh-desktop-fallback .fb:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.06));color:var(--dsw-alias-label-primary,#0f1115)}',
        '.dsh-desktop-fallback .fb-close:hover{background:#e81123;color:#fff}',
        // Hide the DSH header's Session log button so the strip never covers it
        // (matches the plugin: the strip holds its own re-hosted button). The
        // header row itself is left untouched.
        '[data-dsh-desktop] [class*="sessionLogButton"]{display:none!important}'
      ].join('');
      document.head.appendChild(css);
      var strip = document.createElement('div');
      strip.className = 'dsh-desktop-fallback';
      // Same Lucide-style glyphs as the plugin's WindowIcon (12px, 2-unit
      // round stroke on a 24-unit viewBox) so both strips look identical.
      var fbIcon = function (d) {
        return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + d + '"/></svg>';
      };
      strip.innerHTML =
        '<div class="dsh-desktop-fallback-drag-side"></div>' +
        '<div class="dsh-desktop-fallback-drag"></div>' +
        '<button class="fb" data-a="minimize" title="最小化">' + fbIcon('M5 12h14') + '</button>' +
        '<button class="fb" data-a="toggleMaximize" title="最大化/还原">' + fbIcon('M6 6h12v12H6z') + '</button>' +
        '<button class="fb fb-close" data-a="close" title="关闭">' + fbIcon('M6 6l12 12M18 6 6 18') + '</button>';
      strip.addEventListener('click', function (e) {
        var el = e.target && e.target.closest ? e.target.closest('.fb') : null;
        if (el && window.dshDesktop && window.dshDesktop.windowControl) {
          window.dshDesktop.windowControl(el.getAttribute('data-a'));
        }
      });
      document.body.appendChild(strip);
      // Start the strip where the sidebar ends so the sidebar's brand/toggle
      // stay clickable; keep it in sync as the sidebar resizes / the window
      // resizes (matches the plugin's own positioning logic).
      function syncLeft() {
        var overlay = document.querySelector('[data-shell-overlay]');
        var frame = overlay && overlay.parentElement;
        var sidebar = frame && frame.firstElementChild;
        var left = sidebar ? Math.round(sidebar.getBoundingClientRect().right) : 0;
        strip.style.left = left + 'px';
        var dragSide = strip.querySelector('.dsh-desktop-fallback-drag-side');
        if (dragSide) dragSide.style.width = left + 'px';
      }
      syncLeft();
      window.addEventListener('resize', syncLeft);
      if (typeof ResizeObserver !== 'undefined') {
        try {
          var overlay = document.querySelector('[data-shell-overlay]');
          var frame = overlay && overlay.parentElement;
          var sidebar = frame && frame.firstElementChild;
          if (sidebar) new ResizeObserver(syncLeft).observe(sidebar);
        } catch (e) { /* ignore */ }
      }
    })();
  `, true).catch(() => {});
}

/** The registry npm currently uses; overridable, and switched by 探测/重试. */
let currentRegistry = process.env.DSH_DESKTOP_NPM_REGISTRY || DEFAULT_NPM_REGISTRY;

function resolveNpmRegistry() {
  return currentRegistry;
}

/**
 * Probe candidate registries and return the fastest reachable one (HEAD the
 * package metadata). Used to pick a working mirror before a first-time
 * install on a possibly-restricted network. Falls back to the current
 * registry if every probe fails (the error will surface during install).
 */
function probeFastestRegistry(cb) {
  const candidates = [...new Set([currentRegistry, ...FALLBACK_REGISTRIES])];
  let pending = candidates.length;
  let chosen = null;
  const finish = (reg) => {
    if (chosen) return;
    chosen = reg;
    cb(reg);
  };
  for (const reg of candidates) {
    const url = `${reg.replace(/\/$/, "")}/${encodeURIComponent("@deepseek-ai/dsh")}`;
    let settled = false;
    // Registries are https:// — use the matching transport (http.get rejects
    // https: URLs with ERR_INVALID_PROTOCOL).
    const transport = reg.startsWith("https:") ? https : http;
    const req = transport.get(url, (res) => {
      res.resume();
      if (!settled && res.statusCode !== undefined && res.statusCode < 400) {
        settled = true;
        finish(reg);
      }
    });
    req.setTimeout(8000, () => { req.destroy(); });
    req.on("error", () => { /* ignore; this registry is just skipped */ });
    req.on("close", () => {
      pending -= 1;
      if (pending === 0 && !chosen) finish(currentRegistry);
    });
  }
  // Hard cap: never wait forever for probing.
  setTimeout(() => { if (!chosen) finish(currentRegistry); }, 10000);
}

// ---- DSH runtime: bundled standalone Node (preferred) -----------------------
// The DSH core is spawned by this shell with windowsHide:true, and Windows
// console behavior depends on the SUBSYSTEM of the spawned binary:
//   - a REAL node (node.exe, CONSOLE subsystem) under CREATE_NO_WINDOW gets a
//     WINDOWLESS console that every descendant inherits — so the whole DSH
//     tree (sandbox runner → confined PowerShell) runs with no visible window,
//     and the DSH core's own code stays completely unmodified;
//   - the Electron binary (GUI subsystem, run as Node via ELECTRON_RUN_AS_NODE)
//     NEVER has a console (GUI processes do not participate in console
//     inheritance at all), so the sandbox runner has none to pass down and its
//     confined PowerShell child allocates a VISIBLE console for every command —
//     the Windows console-popup regression that followed removing the bundled
//     Node.
// Therefore the shell ships a pinned standalone Node (scripts/fetch-node.js →
// build/node/<platform-arch> → extraResources `<resources>/node`), preferring
// it over the embedded runtime. Cost: ~30 MB per installer, accepted so the
// core stays pristine and console-clean. The embedded runtime remains the
// fallback (tracking Electron's Node), and DSH_DESKTOP_NODE / npm_node_execpath
// override everything.

/** DSH core's Node floor: node:zlib zstd APIs (the 1.2.0 incident). */
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 15;

/** The bundled standalone Node binary, if present (packaged or dev build). */
function bundledNode() {
  try {
    const dir = `${process.platform}-${process.arch}`;
    const file = process.platform === "win32" ? "node.exe" : "node";
    const candidates = [
      path.join(process.resourcesPath, "node", dir, file),
      path.join(__dirname, "build", "node", dir, file)
    ];
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return c; } catch { /* keep looking */ }
    }
  } catch { /* fall through */ }
  return null;
}

/** Parse a binary's `--version` output into [major, minor, patch], or null. */
function nodeVersion(bin) {
  try {
    const out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10000 });
    const m = String(out).match(/v(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  } catch { return null; }
}

/** Whether a [major, minor] version tuple meets the given floor. */
function nodeAtLeast(majorMinor, minMajor, minMinor) {
  if (!majorMinor) return false;
  return majorMinor[0] > minMajor || (majorMinor[0] === minMajor && majorMinor[1] >= minMinor);
}

/**
 * Version of the bundled standalone Node as [major, minor, patch], or null.
 * fetch-node.js stages a `.version` marker next to the binary (shipped via
 * extraResources), so read it instead of running `node --version`: that
 * synchronous child-process birth sat on EVERY core spawn and cost 180–760 ms
 * on the boot chain (cold, AV-scanned first birth per session; ~30 ms warm).
 * Falls back to probing the binary when the marker is missing (hand-placed
 * runtimes) or unparseable.
 */
function bundledNodeVersion(bin) {
  try {
    const m = fs.readFileSync(path.join(path.dirname(bin), ".version"), "utf8").trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  } catch { /* no marker — probe the binary itself */ }
  return nodeVersion(bin);
}

/**
 * The runtime that executes the DSH core and the installer.
 * Returns `{ command, runAsNode }`:
 *   1. DSH_DESKTOP_NODE / npm_node_execpath override (a real node, no flag),
 *   2. the bundled standalone node (no flag),
 *   3. the Electron binary itself with ELECTRON_RUN_AS_NODE=1 (fallback).
 *
 * Memoized for the process lifetime: the bundled binary only changes with a
 * shell update (which relaunches the app) and the env override is fixed at
 * launch, so re-resolving per spawn bought nothing.
 */
let _dshRuntime = null;
function dshRuntime() {
  if (_dshRuntime) return _dshRuntime;
  const override = process.env.DSH_DESKTOP_NODE || process.env.npm_node_execpath;
  if (override) {
    try { if (fs.existsSync(override)) return (_dshRuntime = { command: override, runAsNode: false }); } catch { /* fall through */ }
  }
  const bundled = bundledNode();
  if (bundled) {
    const v = bundledNodeVersion(bundled);
    if (nodeAtLeast(v, MIN_NODE_MAJOR, MIN_NODE_MINOR)) {
      return (_dshRuntime = { command: bundled, runAsNode: false });
    }
    log(`bundled node@${v ? v.join(".") : "?"} below DSH's Node floor — falling back to embedded runtime`);
  }
  return (_dshRuntime = { command: process.execPath, runAsNode: true });
}

/**
 * DSH core needs Node >= 22.15 (node:zlib zstd APIs). A real node (bundled or
 * override) was already version-gated in dshRuntime(); only the embedded
 * runtime (a build property of the shell) is re-checked here.
 */
function runtimeSupportsDsh(runtime) {
  if (!runtime.runAsNode) return true;
  const m = String(process.versions.node || "").match(/^(\d+)\.(\d+)/);
  return nodeAtLeast(m && [Number(m[1]), Number(m[2])], MIN_NODE_MAJOR, MIN_NODE_MINOR);
}

// ---- bundled pnpm (extraResources → <resources>/pnpm) ----------------------
// The installer for the managed DSH core. pnpm is platform-independent JS
// (scripts/fetch-pnpm.js stages the pinned npm package into build/pnpm), so
// one staged copy serves every os/arch. Resolution is WHY pnpm: npm's
// arborist goes superlinear on the ~195 interdependent @deepseek-ai/*
// packages of a bare-prefix `@latest` install (>10 min of CPU-bound
// placeDep, measured); pnpm does the same tree in seconds.
function bundledPnpmCli() {
  try {
    const cli = path.join(process.resourcesPath, "pnpm", "bin", "pnpm.cjs");
    return fs.existsSync(cli) ? cli : null;
  } catch { return null; }
}

/** Dev (`npm start`) source of pnpm after `npm run fetch:pnpm`. */
function devPnpmCli() {
  try {
    const cli = path.join(__dirname, "build", "pnpm", "node_modules", "pnpm", "bin", "pnpm.cjs");
    return fs.existsSync(cli) ? cli : null;
  } catch { return null; }
}

function resolvePnpmCli() {
  return bundledPnpmCli() || devPnpmCli();
}

/**
 * How to run npm for the FALLBACK install path (used only when pnpm was not
 * bundled/fetched). npm itself is never bundled — Windows keeps the proven
 * `cmd /d /s /c npm` form; unix uses DSH_DESKTOP_NPM or PATH's npm. Every
 * argument stays a SEPARATE argv entry (Windows quoting trap — see the
 * runInstaller comment).
 */
function npmSpawn(commandArgs) {
  if (process.platform === "win32") {
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", "npm", ...commandArgs] };
  }
  const envNpm = process.env.DSH_DESKTOP_NPM;
  if (envNpm) {
    try { if (fs.existsSync(envNpm)) return { command: envNpm, args: commandArgs }; } catch { /* fall through */ }
  }
  return { command: "npm", args: commandArgs };
}

// ---- inherit the user's terminal profile (macOS/Linux MCP fix) -------------
// Launched from Finder/Dock (macOS) or a desktop launcher (Linux), the app has
// NO user shell environment (no PATH, no exports from ~/.zshrc / ~/.bash_profile
// …). DSH inherits that bare env, so the MCP servers it spawns cannot find
// their binaries (npx, uvx, python, …). When the "继承系统终端 Profile" setting
// is on (default), we load the user's login+interactive shell env and merge it
// into the DSH child env. This happens in the desktop shell BEFORE DSH spawns —
// MCP is a descendant of DSH, so it always gets the terminal env at birth.
let _terminalEnv = null;

/** The user's login shell (or a sane default for the platform). */
function terminalShell() {
  if (process.env.SHELL && path.isAbsolute(process.env.SHELL)) {
    try { if (fs.existsSync(process.env.SHELL)) return process.env.SHELL; } catch { /* fall through */ }
  }
  return process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

/** Parse `KEY=VALUE` lines out of `env` output (ignores prompts/banners). */
function parseEnvOutput(text) {
  const env = {};
  if (!text) return env;
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

/**
 * Run the shell with a login+interactive profile once and capture its exported
 * env. Best-effort with a hard timeout: a slow/hostile profile must never block
 * startup. Returns `{}` when nothing usable comes back.
 */
function loadTerminalProfileSync() {
  const shells = [terminalShell(), "/bin/zsh", "/bin/bash"].filter((s, i, a) => a.indexOf(s) === i);
  for (const shell of shells) {
    for (const flags of [["-l", "-i"], ["-l"], ["-i"]]) {
      try {
        const out = execFileSync(shell, [...flags, "-c", "env"], {
          encoding: "utf8",
          timeout: 8000,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, PS1: "", PROMPT: "" }
        });
        const parsed = parseEnvOutput(out);
        if (parsed.PATH) {
          log(`terminal profile loaded (${shell} ${flags.join(" ")})`);
          return parsed;
        }
      } catch {
        /* try the next shell/flags combo */
      }
    }
  }
  log("terminal profile unavailable — MCP may lack shell env");
  return {};
}

/** Resolve the terminal env to merge into child processes (cached). */
function resolveTerminalEnv() {
  if (_terminalEnv) return _terminalEnv;
  if (process.platform === "win32" || !readSettings().inheritTerminalProfile) {
    return (_terminalEnv = {});
  }
  return (_terminalEnv = loadTerminalProfileSync() || {});
}

function childEnv() {
  // Base = the app's OWN environment (process.env): whatever the launch context
  // provided — a terminal launch, `launchctl setenv`, LaunchAgents, or the bare
  // Finder/Dock env — passes straight through to DSH and every MCP server it
  // spawns. So the user's environment variables are always respected.
  const env = { ...process.env };
  // The terminal profile then only FILLS what the app doesn't already have
  // (macOS/Linux GUI launch has a bare env — MCP servers need PATH etc.). The
  // app's own value wins whenever both set the same key, so an env var the user
  // exported before launching the app is never clobbered by re-sourcing the
  // profile. PATH is special: the profile PATH is PREPENDED (not just gap-fill),
  // because MCP needs the user's PATH even though the bare env always has one.
  const terminal = resolveTerminalEnv();
  for (const [k, v] of Object.entries(terminal)) {
    if (k.toUpperCase() === "PATH") continue; // PATH merged below
    if (!(k in env)) env[k] = v;
  }
  if (terminal.PATH) {
    env.PATH = terminal.PATH + (env.PATH ? path.delimiter + env.PATH : "");
  }
  env.npm_config_registry = resolveNpmRegistry();
  // Fail fast on blackholed CDN connections instead of npm stalling silently
  // for many minutes (a CDN node can accept TCP but never send data). 120s per
  // request still catches a dead node within ~2 min, while remaining generous
  // enough that a slow-but-alive network (npm's own default is 5 min) does not
  // abort healthy requests and then burn time on retries — which made
  // dependency analysis far slower than a plain terminal `npm install`.
  env.npm_config_fetch_timeout = "120000";
  env.npm_config_fetch_retries = "3";
  env.npm_config_fetch_retry_mintimeout = "2000";
  env.npm_config_fetch_retry_maxtimeout = "10000";
  if (process.env.DSH_DESKTOP_HOME) env.DSH_HOME = process.env.DSH_DESKTOP_HOME;
  if (process.env.DSH_DESKTOP_NPM_CACHE) env.npm_config_cache = process.env.DSH_DESKTOP_NPM_CACHE;
  // Task-notify bridge credentials: only the spawned DSH process receives them,
  // so its host-half plugin can authenticate to the local bridge.
  if (notifyToken) env.DSH_DESKTOP_NOTIFY_TOKEN = notifyToken;
  if (notifyPort) env.DSH_DESKTOP_NOTIFY_PORT = String(notifyPort);
  // Power-plan signal: downstream plugins (whpromo, future shell-aware
  // plugins) read this on startup to decide how often to poll. The shell
  // also pushes live updates via the bridge's reverse channel, but env is
  // the boot-time signal so plugins don't need a one-shot handshake.
  const plan = currentPowerPlan();
  env.DSH_DESKTOP_POWER_PLAN = plan && plan.mode === "lowpower" ? "lowpower" : "normal";
  // Publish the `dsh` CLI to the DSH core (and to every MCP server it
  // spawns): the shell's shim directory goes FIRST so our `dsh` wins over
  // any system-wide one. Only the `dsh` NAME is published — the bundled
  // Node / pnpm are never injected into PATH (a user's `node` must stay
  // the user's own; see AGENTS §1b).
  if (readSettings().cliOnPath !== false) {
    const shimDir = cliShimDir();
    if (shimDir) {
      // Windows spells the variable "Path" in process.env — find the
      // existing key case-insensitively instead of adding a duplicate
      // "PATH" entry (two PATH keys in one env block = undefined which
      // one the child sees).
      const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
      const current = env[key] || "";
      const win = process.platform === "win32";
      if (cliPath.pathEntryIndex(current, shimDir, { win, delimiter: path.delimiter }) !== 0) {
        env[key] = current ? shimDir + path.delimiter + current : shimDir;
      }
    }
  }
  return env;
}

// ---- `dsh` CLI on the user's PATH ------------------------------------------
// The DSH core lives in a managed npm tree under <userData>/dsh, and that
// tree is REPLACED on every core update (the update flow even parks it to
// `dsh.prev` for a moment), so the core's own CLI is not reachable from a
// terminal. The shell therefore publishes ONE shim — named `dsh` — into
// <userData>/bin and prepends THAT directory to the user's PATH.
//
// HARD RULES (AGENTS §1 / §1b, and the "don't inject node/pnpm" red line):
//   - the shim directory exposes exactly one name (`dsh`; Windows also gets
//     `dsh.cmd`, because cmd.exe only runs PATHEXT entries). The bundled
//     Node / pnpm are NEVER published — a user's `node` stays the user's own;
//   - the shim always runs the core with `--expose-internals` BEFORE bin.js
//     (core rc.7+ hard-requires that node flag or it dies after booting);
//   - the shim never points at the parked `dsh.prev` tree: during an update
//     it reports a friendly error instead;
//   - the user's PATH is edited through the REGISTRY only, keeping the
//     original REG_EXPAND_SZ type — never `setx`, never
//     `[Environment]::SetEnvironmentVariable` (both mangle the value);
//   - PATH entries are never quoted and never carry a trailing separator;
//   - nothing here may block or fail the startup chain: every failure lands
//     in the state object and the log, never in a native modal dialog.

/** Conservative cap for the HKCU PATH value (the registry block is 32 KB,
 *  but a PATH that long is already broken; refuse rather than truncate). */
const CLI_PATH_MAX_LENGTH = 16384;

/** Live CLI/PATH state — surfaced to the settings UI through pushUpdateState. */
const cliPathState = {
  applied: false,
  error: null,
  shadowed: null,
  skipped: null
};

/**
 * Where the `dsh` shim lives: <userData>/bin.
 * Deliberately NOT inside the managed core tree: that tree is parked and
 * reinstalled during updates, which would take the shim with it.
 */
function cliShimDir() {
  try {
    return path.join(app.getPath("userData"), "bin");
  } catch {
    return "";
  }
}

/**
 * Write one shim file (temp file + rename: a crash must never leave a
 * half-written launcher behind).
 *
 * A byte-identical file is left ALONE. cmd.exe keeps a running batch file
 * open for as long as the command runs (a `dsh web` session holds `dsh.cmd`
 * for hours), and a rename onto an open batch file can fail with EPERM /
 * EBUSY on Windows. The shim's content only changes when the core or the
 * runtime path changes, so skipping the no-op rewrite also removes pointless
 * churn on every core spawn. A real rewrite is retried a few times for a
 * short-lived holder (a terminal that just ran `dsh --version`).
 */
function writeShimFile(file, content, mode) {
  try {
    const st = fs.statSync(file);
    if (st.isFile() && fs.readFileSync(file, "utf8") === content) {
      if (typeof mode === "number" && (st.mode & 0o777) !== mode) {
        try { fs.chmodSync(file, mode); } catch { /* mode is advisory on Windows */ }
      }
      return;
    }
  } catch { /* not there yet (or unreadable) — write it */ }
  const tmp = `${file}.tmp-${process.pid}`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      if (attempt < 3) syncSleep(150 * attempt);
    }
  }
  throw lastErr;
}

/**
 * (Re)generate the shim(s) for the CURRENT core + runtime.
 * Windows gets `dsh.cmd` (cmd.exe) AND a `dsh` shell script (Git Bash /
 * MSYS users type `dsh` there); POSIX gets the `dsh` script only.
 * Other files in the directory are left alone.
 */
function ensureCliShim() {
  const dir = cliShimDir();
  if (!dir) return { ok: false, dir: "", error: "no userData dir" };
  const found = resolveDSHBin();
  if (!found) return { ok: false, dir, error: "core not installed" };
  const runtime = dshRuntime();
  const posix = cliPath.renderPosixShim({
    node: runtime.command,
    bin: found.bin,
    runAsNode: runtime.runAsNode
  });
  const cmd = cliPath.renderWinCmdShim({
    node: runtime.command,
    bin: found.bin,
    runAsNode: runtime.runAsNode
  });
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform === "win32") {
      writeShimFile(path.join(dir, "dsh.cmd"), cmd, 0o644);
      writeShimFile(path.join(dir, "dsh"), posix, 0o755);
    } else {
      writeShimFile(path.join(dir, "dsh"), posix, 0o755);
    }
    return { ok: true, dir, error: null };
  } catch (err) {
    return { ok: false, dir, error: err && err.message ? err.message : String(err) };
  }
}

/** Delete the shim files (and the directory when it becomes empty). */
function removeShimFiles(dir) {
  if (!dir) return;
  for (const name of ["dsh", "dsh.cmd"]) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* ignore */ }
  }
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* ignore */ }
}

/**
 * Gate for the PATH / rc side effects.
 *   - DSH_DESKTOP_CLI_PATH=0 disables the feature (the shim is still written
 *     — it lives in this run's own userData and is harmless without a PATH
 *     entry);
 *   - an isolated userData (e2e / debugging) must never touch the REAL
 *     user's PATH (shim still written);
 *   - a development run (`npm start`) must touch NOTHING AT ALL: it shares
 *     <userData> with the packaged app, so even the shim in there is the
 *     installed app's — see applyCliPath().
 * DSH_DESKTOP_CLI_PATH=1 forces the PATH write on (the dedicated PATH e2e,
 * which runs in dev mode with an isolated userData).
 */
function cliPathGate() {
  if (process.env.DSH_DESKTOP_CLI_PATH === "0") return { allowed: false, reason: "env-off" };
  if (process.env.DSH_DESKTOP_USER_DATA && process.env.DSH_DESKTOP_E2E_CLI_PATH !== "1") {
    return { allowed: false, reason: "isolated" };
  }
  if (!app.isPackaged && process.env.DSH_DESKTOP_CLI_PATH !== "1") {
    return { allowed: false, reason: "dev" };
  }
  return { allowed: true, reason: null };
}

/** Serialized CLI/PATH sync — one chain, so a spawn-triggered sync and a
 *  settings-triggered sync can never interleave their registry writes. */
let _cliPathChain = Promise.resolve();

/**
 * Bring the user's PATH (and the shim) in line with the `cliOnPath`
 * setting. Fire-and-forget from the spawn path; NEVER throws — every
 * failure becomes state + a log line.
 */
function syncCliPath(reason) {
  _cliPathChain = _cliPathChain
    .then(() => runCliPathSync(reason))
    .catch((err) => {
      log(`cli-path: unexpected failure (${reason}): ${err && err.message ? err.message : err}`);
      cliPathState.error = "internal error";
      cliPathState.skipped = null;
    });
  return _cliPathChain;
}

/** The actual work behind syncCliPath(). */
async function runCliPathSync(reason) {
  const settings = readSettings();
  const dir = cliShimDir();
  log(`cli-path: sync (${reason}) cliOnPath=${settings.cliOnPath !== false}`);
  if (settings.cliOnPath === false) {
    await removeCliPath(dir);
  } else {
    await applyCliPath(dir);
  }
  pushUpdateState();
}

/** Publish the CLI: shim first, then (if allowed) the PATH entry. */
async function applyCliPath(dir) {
  cliPathState.error = null;
  cliPathState.skipped = null;
  cliPathState.applied = false;
  const gate = cliPathGate();
  if (!gate.allowed && gate.reason === "dev") {
    // A development run (`npm start`) SHARES <userData> with the packaged
    // app — Electron derives both from productName (measured: `electron .`
    // resolves userData to %APPDATA%\DeepSeek Harness Desktop) — so the shim
    // in there belongs to the INSTALLED app, and the PATH entry this run is
    // not allowed to touch points at it. Rewriting the shim with dev paths
    // (build/node, this checkout) would silently repoint the user's `dsh`
    // at a checkout that may be gone tomorrow. Touch nothing at all.
    cliPathState.skipped = gate.reason;
    log("cli-path: skipped (dev) — the published shim is left untouched");
    return;
  }
  const shim = ensureCliShim();
  if (!shim.ok) {
    // No core → no shim → nothing to publish. Never write a PATH entry
    // pointing at a directory without a working launcher.
    cliPathState.error = shim.error || "shim failed";
    log(`cli-path: shim failed: ${cliPathState.error}`);
    return;
  }
  if (!gate.allowed) {
    cliPathState.skipped = gate.reason;
    log(`cli-path: skipped (${gate.reason}) — shim written to ${dir}`);
    return;
  }
  if (process.platform === "win32") {
    await applyCliPathWin(dir);
  } else {
    await applyCliPathPosix(dir);
  }
  // Windows only: is a system-wide `dsh` shadowing ours? (The system PATH
  // is consulted before the user PATH, so such an entry always wins. We
  // report it — we never touch the system PATH.)
  cliPathState.shadowed = process.platform === "win32" ? await detectCliPathShadow() : null;
}

/** Windows: prepend the shim dir to HKCU\Environment\Path. */
async function applyCliPathWin(dir) {
  const current = await cliPath.readUserPathWin({ execFile: cliExecFile });
  if (current && current.error) {
    // A FAILED read must never be mistaken for "the user has no PATH": the
    // first implementation returned null for both and would have replaced
    // the whole PATH with just the shim dir (and "backed up" the empty
    // string). Refuse to write anything instead.
    cliPathState.error = `user PATH unreadable: ${current.error}`;
    cliPathState.applied = false;
    log(`cli-path: refusing to write the user PATH (${current.error})`);
    return;
  }
  // Keep the ORIGINAL registry type (REG_EXPAND_SZ must never be
  // downgraded to REG_SZ — the %VAR% entries would stop expanding).
  const type = current ? current.type : "REG_EXPAND_SZ";
  const value = current ? current.value : "";
  const pre = cliPath.prependPathEntry(value, dir, {
    win: true,
    delimiter: ";",
    maxLength: CLI_PATH_MAX_LENGTH
  });
  if (pre.error) {
    cliPathState.error = pre.error === "too-long" ? "user PATH is too long" : pre.error;
    cliPathState.applied = false;
    log(`cli-path: refusing to write the user PATH (${pre.error})`);
    return;
  }
  if (pre.changed) {
    // Back up the original (type + UNEXPANDED value) before the first write.
    const backupFile = path.join(app.getPath("userData"), "cli-path-backup.json");
    try {
      if (!fs.existsSync(backupFile)) {
        fs.writeFileSync(
          backupFile,
          JSON.stringify({ type, value, savedAt: new Date().toISOString(), dir }, null, 2),
          "utf8"
        );
      }
    } catch (err) {
      log(`cli-path: backup failed: ${err && err.message ? err.message : err}`);
    }
    const write = await cliPath.writeUserPathWin({ execFile: cliExecFile }, type, pre.value);
    if (!write.ok) {
      cliPathState.error = `registry write failed: ${write.error}`;
      cliPathState.applied = false;
      log(`cli-path: registry write failed: ${write.error}`);
      return;
    }
    log(`cli-path: user PATH updated (${type})`);
    // Let terminals opened from now on see the new PATH. A failure here is
    // cosmetic (the value IS in the registry) — log it, never fail.
    const bc = await cliPath.broadcastEnvChangeWin({ execFile: cliExecFile });
    if (!bc.ok) log(`cli-path: env broadcast failed (${bc.error})`);
  } else {
    log("cli-path: user PATH already starts with the shim dir");
  }
  cliPathState.applied = cliPath.pathEntryIndex(pre.value, dir, { win: true, delimiter: ";" }) === 0;
}

/** POSIX: mark the user's shell rc files (and add the ~/.local/bin symlink). */
async function applyCliPathPosix(dir) {
  const home = os.homedir();
  const userData = app.getPath("userData");
  const statePath = path.join(userData, "cli-path-state.json");
  const backupDir = path.join(userData, "cli-path-backup");
  const rc = await cliPath.applyRcFiles({
    fs,
    platform: process.platform,
    home,
    dir,
    backupDir,
    statePath
  });
  for (const e of rc.errors) log(`cli-path: rc error on ${e.file}: ${e.error}`);
  if (rc.changed.length) {
    log(`cli-path: rc updated (${rc.changed.map((c) => path.basename(c.file)).join(", ")})`);
  }
  const link = await cliPath.ensureFallbackSymlink({
    fs,
    platform: process.platform,
    home,
    shimPath: path.join(dir, "dsh")
  });
  if (!link.ok) log(`cli-path: fallback symlink failed: ${link.error}`);
  cliPathState.applied = posixCliApplied(dir, home);
}

/**
 * Did the POSIX publication actually take effect?
 * True when at least one rc file carries the marker block; when NO rc file
 * exists at all the ~/.local/bin symlink is the only channel we have.
 */
function posixCliApplied(dir, home) {
  const targets = cliPath.rcTargets(process.platform, home);
  let existing = 0;
  let withBlock = 0;
  for (const target of targets) {
    let text;
    try {
      if (!fs.existsSync(target.file)) continue;
      existing += 1;
      text = fs.readFileSync(target.file, "utf8");
    } catch {
      continue;
    }
    if (text.includes(cliPath.RC_BEGIN) && text.includes(cliPath.RC_END)) withBlock += 1;
  }
  if (withBlock > 0) return true;
  if (existing > 0) return false;
  const fb = cliPath.fallbackBinDir(process.platform, home);
  if (!fb) return false;
  try {
    return fs.existsSync(path.join(fb, "dsh"));
  } catch {
    return false;
  }
}

/**
 * Windows only: a `dsh` that sits EARLIER in the process PATH (a system-wide
 * install) would shadow our shim — the system-level PATH is consulted
 * before the user-level one, so such an entry always wins. We do NOT touch
 * it (the system PATH is not ours); we only report it.
 */
async function detectCliPathShadow() {
  try {
    const out = await cliExecFile(
      "reg.exe",
      ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "/v", "Path"],
      { encoding: "utf8", windowsHide: true }
    );
    const text = out && typeof out === "object" && typeof out.stdout === "string" ? out.stdout : String(out || "");
    const parsed = cliPath.parseRegQueryPath(text);
    if (!parsed) return null;
    for (const entry of cliPath.parsePathEntries(parsed.value, ";")) {
      for (const name of ["dsh.exe", "dsh.cmd", "dsh.bat", "dsh"]) {
        try {
          if (fs.existsSync(path.join(entry, name))) return entry;
        } catch { /* ignore */ }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Un-publish the CLI: remove the PATH entry / rc blocks / symlink / shim. */
async function removeCliPath(dir) {
  cliPathState.error = null;
  cliPathState.skipped = null;
  const gate = cliPathGate();
  if (!gate.allowed) {
    // The gate protects the REAL user's environment — and that protection
    // must hold for REMOVAL too: an isolated e2e run (or `npm start`) whose
    // settings say cliOnPath=false would otherwise strip the entry the
    // packaged app added, or rewrite the user's real rc files. The shim is
    // NOT "this run's" either: a dev run shares <userData> with the packaged
    // app, so deleting the shim while the PATH entry stays would leave a
    // dangling entry. Touch NOTHING.
    cliPathState.skipped = gate.reason;
    cliPathState.applied = false;
    log(`cli-path: removal skipped (${gate.reason}) — nothing was changed`);
    return;
  }
  const home = os.homedir();
  const userData = app.getPath("userData");
  const statePath = path.join(userData, "cli-path-state.json");
  // Only a fully successful removal may drop the backup/state files: they
  // are the ONLY record of what the user's PATH / rc files looked like
  // before we touched them.
  let clean = true;
  if (process.platform === "win32") {
    const current = await cliPath.readUserPathWin({ execFile: cliExecFile });
    if (current && current.error) {
      // Cannot read → cannot remove. Leave the entry, the shim and the
      // backup exactly as they are so the user can retry.
      cliPathState.error = `user PATH unreadable: ${current.error}`;
      log(`cli-path: cannot remove the user PATH entry (${current.error}) — nothing was changed`);
      return;
    }
    if (current) {
      const removed = cliPath.removePathEntry(current.value, dir, { win: true, delimiter: ";" });
      if (removed.changed) {
        // Write back with the ORIGINAL registry type.
        const write = await cliPath.writeUserPathWin({ execFile: cliExecFile }, current.type, removed.value);
        if (write.ok) {
          log("cli-path: user PATH entry removed");
          const bc = await cliPath.broadcastEnvChangeWin({ execFile: cliExecFile });
          if (!bc.ok) log(`cli-path: env broadcast failed (${bc.error})`);
          cliPathState.applied = false;
        } else {
          cliPathState.error = `registry write failed: ${write.error}`;
          cliPathState.applied = true;
          clean = false;
          log(`cli-path: registry write failed: ${write.error}`);
        }
      } else {
        cliPathState.applied = false;
      }
    } else {
      cliPathState.applied = false;
    }
  } else {
    const rc = await cliPath.removeRcFiles({ fs, platform: process.platform, home, dir, statePath });
    for (const e of rc.errors) log(`cli-path: rc error on ${e.file}: ${e.error}`);
    if (rc.changed.length) log(`cli-path: rc cleaned (${rc.changed.length} file(s))`);
    if (rc.errors.length) {
      cliPathState.error = "rc cleanup failed";
      clean = false;
    }
    const link = await cliPath.removeFallbackSymlink({
      fs,
      platform: process.platform,
      home,
      shimPath: path.join(dir, "dsh")
    });
    if (!link.ok) {
      log(`cli-path: fallback symlink removal failed: ${link.error}`);
      cliPathState.error = cliPathState.error || "symlink cleanup failed";
      clean = false;
    }
    cliPathState.applied = posixCliApplied(dir, home);
  }
  cliPathState.shadowed = null;
  // The shim, the backup and the state file only go away once the PATH / rc
 // side has ACTUALLY been rolled back. Deleting the shim while the PATH
  // entry (or an rc block) still points at it would leave a dangling entry —
  // the same trap the gate guards against above — and the backup is the only
  // record of what the user's environment looked like before we touched it.
  if (clean) {
    removeShimFiles(dir);
    for (const name of ["cli-path-backup.json", "cli-path-state.json"]) {
      try { fs.unlinkSync(path.join(userData, name)); } catch { /* ignore */ }
    }
    try { fs.rmSync(path.join(userData, "cli-path-backup"), { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    log("cli-path: removal incomplete — shim, backup and state kept for recovery");
  }
}

/** Managed DSH install location (outside the packaged app): <userData>/dsh. */
function dshDir() {
  return path.join(app.getPath("userData"), "dsh");
}

/**
 * Content-addressed pnpm store for the managed install: <userData>/pnpm-store.
 * Deliberately inside userData so it is ALWAYS on the same volume as dshDir()
 * (pnpm hard-links store → install dir; cross-volume linking fails or silently
 * degrades to full copies).
 */
function pnpmStoreDir() {
  return path.join(app.getPath("userData"), "pnpm-store");
}

/**
 * rmSync that VERIFIES its work. Windows can complete an rm without any error
 * yet leave entries behind while a dying process's handles are still
 * releasing (delete-pending keeps the NAME visible until the last handle
 * closes) — measured 2026-09-12: a purge that "succeeded" left the whole
 * .pnpm store plus a junction, and the half-purged farm then crashed npm
 * (npm/cli#9459). Retried with backoff; returns true only when the target is
 * gone or provably empty (an empty dir is safe for both installers).
 */
function rmTreeVerified(target, label, attempts = 4) {
  const emptyEnough = () => {
    try { return fs.readdirSync(target).length === 0; } catch { return true; }
  };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (err) {
      log(`${label}: rm attempt ${attempt} failed: ${err.message}`);
    }
    if (!fs.existsSync(target) || emptyEnough()) return true;
    if (attempt < attempts) {
      log(`${label}: still present (delete-pending handles?) — retrying in ${600 * attempt}ms`);
      syncSleep(600 * attempt);
    }
  }
  return !fs.existsSync(target) || emptyEnough();
}

/**
 * True when a node_modules still carries artifacts arborist must never see:
 * the pnpm store layout (.pnpm/.modules.yaml) or top-level symlink/junction
 * farm links. npm running over any of these without its own hidden lockfile
 * can crash with "Cannot read properties of null (reading 'matches')"
 * (npm/cli#9459, unfixed as of npm 11.19) instead of a clean error.
 */
function dirHasForeignInstallerArtifacts(nm) {
  let entries;
  try { entries = fs.readdirSync(nm); } catch { return false; }
  if (entries.includes(".pnpm") || entries.includes(".modules.yaml")) return true;
  for (const e of entries) {
    try { if (fs.lstatSync(path.join(nm, e)).isSymbolicLink()) return true; } catch { /* raced away */ }
  }
  return false;
}

/**
 * Prepare the shell-owned managed dir for `pnpm add`:
 *  1. materialize a minimal package.json when absent (pnpm add requires one;
 *     a pnpm-managed install then keeps its own pnpm-lock.yaml across updates);
 *  2. purge a FOREIGN node_modules left by the npm era (no .modules.yaml).
 *     pnpm only replaces the packages it manages — stale npm-era top-level
 *     copies would linger as dead weight (~210 MB), and removing the whole
 *     tree first makes the result deterministic. Cost is small: with the
 *     shared pnpm store already populated, the relink takes seconds.
 * NOTE: react-dom peer noise — @tanstack/react-virtual's wide peer range
 * makes pnpm pick the newest react-dom (19.x) next to react 18, printing an
 * "unmet peer" warning. It is INERT here (the web client ships prebuilt
 * bundles; nothing server-side loads react-dom) and a pnpm override cannot
 * fix it declaratively ($react requires react as a DIRECT dep) — so we log
 * and tolerate it, exactly as the npm era tolerated its own peer quirks.
 */
function prepareManagedDir() {
  try {
    fs.mkdirSync(dshDir(), { recursive: true });
    const nm = path.join(dshDir(), "node_modules");
    if (fs.existsSync(nm) && dirHasForeignInstallerArtifacts(nm)) {
      log("removing foreign (npm-era) node_modules before pnpm install");
      // Verified rm: pnpm tolerates leftover foreign junk (dead weight only),
      // so a failed purge is logged, not fatal — but it must be visible.
      if (!rmTreeVerified(nm, "pnpm-path purge")) {
        log("pnpm-path purge could not fully clean node_modules — pnpm add proceeds over the leftovers");
      }
    }
    // An npm-era package-lock.json is meaningless to pnpm — drop it.
    try { fs.rmSync(path.join(dshDir(), "package-lock.json"), { force: true }); } catch { /* ignore */ }
    // A stale pnpm-lock.yaml is a LIABILITY here, never an asset: the shell
    // only ever runs `pnpm add <spec>` (full re-resolution every time), but a
    // lockfile carried over from the PREVIOUS version line lets the peer
    // resolver reuse old snapshots across a version-line jump. Measured
    // 2026-09-04: 0.1.1-rc.2 → 0.1.2-rc.1 update resolved dsh-subagent@0.1.2-
    // rc.1's peer `@deepseek-ai/dsh-attachment: ^0.1.2-rc.1` to the stale
    // 0.1.1-rc.2 instance (frozen in the old lockfile) → core died at import
    // ("does not provide an export named 'admitPromptContent'"). A fresh
    // resolve with no lockfile was proven to pick 0.1.2-rc.1 correctly.
    try { fs.rmSync(path.join(dshDir(), "pnpm-lock.yaml"), { force: true }); } catch { /* ignore */ }
    const pj = path.join(dshDir(), "package.json");
    if (!fs.existsSync(pj)) {
      fs.writeFileSync(pj, JSON.stringify({ name: "dsh-managed", private: true }, null, 2) + "\n", "utf8");
    }
  } catch (err) {
    log(`prepareManagedDir failed: ${err.message}`);
  }
}

/**
 * Build the install command for the managed dir. Preferred: bundled pnpm
 * running under the SAME runtime as the core (dshRuntime — Electron's Node
 * via ELECTRON_RUN_AS_NODE; nothing depends on PATH). Fallback: the previous
 * npm command line when pnpm was not bundled/fetched.
 * Every argument stays a SEPARATE argv entry (Windows quoting trap — see the
 * runInstaller comment).
 */
/**
 * True when the update TARGET (latestKnown — the channel tag's resolved
 * version) is 0.1.2+: that release optimized the published peer-dependency
 * graph, which took npm from a >10min resolution blowup on the 0.1.1-era tree
 * (measured, npm 11.17) to a 23.7s full install (measured 2026-09-04). npm
 * also resolves peers independently by semver range, so it structurally
 * cannot reproduce the pnpm stale-peer-reuse skew behind the 2026-09-04
 * mixed-version incident. Unknown target → false (pnpm always works).
 */
function targetLineSupportsNpm() {
  // Triple-only semantics (an rc ON the 0.1.2 line counts) — core-version.js.
  return isAtLeastByTriple(latestKnown, "0.1.2");
}

/** npm is not bundled — it comes from the user's PATH (or DSH_DESKTOP_NPM). */
function npmOnPath() {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["npm"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The pnpm install command for the managed dir, or null without a bundled /
 *  fetched pnpm. Extracted so the npm path can fall back to it mid-install
 *  when the managed dir cannot be made safe for arborist (npm/cli#9459). */
function buildPnpmPlan() {
  const pnpmCli = resolvePnpmCli();
  if (!pnpmCli) return null;
  const runtime = dshRuntime();
  return {
    installer: "pnpm",
    command: runtime.command,
    runAsNode: runtime.runAsNode,
    args: [
      pnpmCli, "add",
      "--dir", dshDir(),
      "--store-dir", pnpmStoreDir(),
      // Line-per-line progress parseable by both the splash log and the
      // stall watchdog (the default TTY renderer emits escape sequences).
      "--reporter=append-only",
      // An existing managed dir may hold a FOREIGN (npm-installed)
      // node_modules; pnpm must purge it WITHOUT an interactive prompt
      // (the splash has no TTY, a prompt would hang the install forever).
      "--config.confirmModulesPurge=false",
      coreSpec()
    ]
  };
}

function installPlan() {
  // DSH_DESKTOP_INSTALLER=npm|pnpm forces a choice (debugging / rollback);
  // otherwise pnpm stays the workhorse except for ≥0.1.2 targets, where npm
  // is equally fast and immune to the peer-reuse skew (see
  // targetLineSupportsNpm). No PATH npm (bare machines) → pnpm, always.
  const forced = String(process.env.DSH_DESKTOP_INSTALLER || "").trim().toLowerCase();
  const wantNpm = forced === "npm" || (forced !== "pnpm" && targetLineSupportsNpm() && npmOnPath());
  if (!wantNpm) {
    const pnpmPlan = buildPnpmPlan();
    if (pnpmPlan) return pnpmPlan;
  }
  // NOTE: pass the prefix path RAW (no JSON.stringify) — npmSpawn hands each
  // arg to spawn separately and Node quotes paths with spaces correctly.
  // --loglevel=info makes npm print per-request lines while downloading, so
  // the stall watchdog sees real activity (and the user sees it downloading).
  const plan = npmSpawn(["install", "--prefix", dshDir(), "--no-save", "--no-audit", "--no-fund", "--loglevel=info", coreSpec()]);
  plan.installer = "npm";
  plan.runAsNode = false;
  return plan;
}

/**
 * Resolve the DSH install to run. Returns `{ bin, base }`:
 *   - `bin`  — absolute path to `@deepseek-ai/dsh/lib/bin.js`,
 *   - `base` — the dsh package directory (its node_modules is where the desktop
 *     plugin package is staged so DSH's client-modules scan can resolve it).
 * Priority: the app's managed install (userData/dsh), then this app's own
 * node_modules, then the newest complete install in the npm _npx cache.
 * @returns `{ bin, base }` or null.
 */
function resolveDSHBin() {
  const candidates = [
    path.join(dshDir(), "node_modules", "@deepseek-ai", "dsh"),
    path.join(__dirname, "node_modules", "@deepseek-ai", "dsh")
  ];
  for (const base of candidates) {
    const bin = path.join(base, "lib", "bin.js");
    if (fs.existsSync(bin)) return { bin, base };
  }
  try {
    const cacheBase = path.join(process.env.LOCALAPPDATA || "", "npm-cache", "_npx");
    const dirs = fs.existsSync(cacheBase) ? fs.readdirSync(cacheBase) : [];
    let best = null;
    let bestTime = 0;
    for (const dir of dirs) {
      const base = path.join(cacheBase, dir, "node_modules", "@deepseek-ai", "dsh");
      const bin = path.join(base, "lib", "bin.js");
      if (fs.existsSync(bin)) {
        const t = fs.statSync(bin).mtimeMs;
        if (t > bestTime) {
          bestTime = t;
          best = { bin, base };
        }
      }
    }
    return best;
  } catch {
    return null;
  }
}

function readInstalledVersion() {
  try {
    const found = resolveDSHBin();
    if (found) {
      const pkg = path.join(found.base, "package.json");
      if (fs.existsSync(pkg)) {
        const json = JSON.parse(fs.readFileSync(pkg, "utf8"));
        if (typeof json.version === "string") return json.version;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * True when the resolved core understands the web command's `--no-open` flag.
 * `dsh web` gained a default-browser handoff in core 0.1.0-rc.8 (with this
 * flag to suppress it); the desktop renders the UI in its own frameless
 * window, so the handoff is pure noise. The flag MUST be gated on the core
 * version: older cores parse with strict commander (`program.parse` without
 * allowUnknownOption), so an unknown `--no-open` would ABORT their startup.
 * Version shape note: a final `0.1.0` (no rc suffix) is NEWER than every
 * `0.1.0-rc.N` — core-version.js's prerelease-aware compare encodes exactly
 * that (locked by scripts/test-core-version.js; a drift here aborts old
 * cores' startup).
 */
function supportsNoOpen(base) {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(base, "package.json"), "utf8"));
    // `--no-open` landed IN 0.1.0-rc.8, so the gate is "at or above rc.8":
    // rc.8 itself qualifies, rc.7 does not, the final 0.1.0 outranks every rc.
    return compareCoreVersions(json.version, "0.1.0-rc.8") >= 0;
  } catch {
    return false;
  }
}

/**
 * Spawn the installer (pnpm, or npm as fallback) with live output streaming;
 * onExit(code, stderrTail). Returns `{ child, lastOutputMs }` so callers can
 * kill a stalled install.
 *
 * Windows quoting trap (fixed): never pre-join the install command into one
 * string like `npm install --prefix "C:\...\dsh" ...` and hand it to
 * `cmd /s /c` — cmd's /s quote-stripping mangles the embedded quotes and
 * splits arguments at spaces, so npm receives a RELATIVE
 * `--prefix "C:\...\DeepSeek` and fails with ENOENT mkdir. Instead the plan
 * carries the executable and every argument as SEPARATE argv entries and
 * Node's CreateProcess quoting handles paths with spaces.
 */
function runInstaller(plan, cwd, onExit) {
  const env = childEnv();
  // Electron-as-node: the Electron binary behaves as plain Node only under
  // this env flag (harmless to any descendant that is not the Electron binary).
  if (plan.runAsNode) env.ELECTRON_RUN_AS_NODE = "1";
  let errBuf = "";
  const tracker = { child: null, lastOutputMs: Date.now() };
  const onData = () => { tracker.lastOutputMs = Date.now(); };
  const child = spawn(plan.command, plan.args, {
    env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
  });
  tracker.child = child;
  child.stdout.on("data", (c) => {
    onData();
    const s = c.toString();
    s.split("\n").forEach((l) => { if (l.trim()) sendLog(l.trim()); });
  });
  child.stderr.on("data", (c) => {
    onData();
    const s = c.toString();
    errBuf += s;
    s.split("\n").forEach((l) => { if (l.trim()) sendLog(l.trim()); });
  });
  child.on("error", (err) => onExit(-1, `spawn error: ${err.message}`));
  child.on("close", (code) => onExit(code, errBuf));
  return tracker;
}

/** The DSH home the spawned dsh will use (matches childEnv's DSH_HOME). */
function dshHomeDir() {
  return process.env.DSH_DESKTOP_HOME || path.join(app.getPath("home"), ".dsh");
}

/**
 * Stage the desktop window-controls client plugin so the spawned DSH serves it.
 *
 * DSH's client-modules scan resolves each mounted `dsh.client` package with
 * `require.resolve("<name>/package.json")` from the profile baseUrl, which is
 * the web profile directory `<DSH_HOME>/profiles/web`. So the tiny plugin
 * package (shipped inside this wrapper, only a few hundred bytes — NOT the DSH
 * core) is copied into `<DSH_HOME>/profiles/web/node_modules/dsh-desktop-plugin`,
 * and a `--patch` overlay mounts the `dsh-desktop-plugin` row. The patch file
 * lives in the app user-data dir so it is writable and regenerates each launch.
 *
 * @returns the absolute patch file path, or null on failure.
 */
// ---- bundled plugin market (dshmarket) --------------------------------------
/**
 * The shell ships a pinned copy of the dshmarket plugin (the visual plugin
 * market) so every install has it out of the box — no npm download at first
 * run. scripts/fetch-market-plugin.js installs the pinned version into
 * build/market-plugin (packed via `files`, flattened out of node_modules);
 * here we STAGE the packages into the DSH web profile and mount the plugin
 * through our --patch overlay.
 *
 * Only the market's own runtime packages are staged (dshmarket + js-yaml +
 * undici + argparse): every @deepseek-ai/* import (dsh-settings, schemastery,
 * client injects) resolves against the DSH core install — a profile-installed
 * copy does not bring those into the profile either (verified against a real
 * pnpm-managed profile: its lockfile lists only js-yaml + undici + argparse).
 */
function majorOf(v) { const m = String(v || "").match(/\d+/); return m ? m[0] : null; }

/**
 * Recursively copy a directory tree with asar-safe primitives ONLY.
 *
 * WHY NOT fs.cpSync: this project's source directory is shipped inside an
 * asar archive (app.asar). Electron patches individual fs calls
 * (readdirSync/statSync/copyFileSync/...) to be asar-transparent, but
 * fs.cpSync's internal recursive walker uses a low-level opendir that
 * bypasses the patch — copying OUT of an asar with fs.cpSync throws
 * ENOTDIR/ENOENT. That silently broke the bundled market staging on every
 * packaged install (the dev profile works only because it is a real pnpm
 * install, so this path never ran locally). Every call below is one of the
 * asar-aware primitives.
 */
function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src)) {
    const s = path.join(src, entry);
    const d = path.join(dst, entry);
    if (fs.statSync(s).isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * Copy one staged package into the profile. mode "always" overwrites (the
 * desktop owns the dshmarket copy); mode "compatible" only fills in when the
 * package is missing or the existing copy's major version differs — the
 * profile's node_modules can be pnpm-managed, so never clobber a compatible
 * copy another plugin may rely on.
 */
function stagePackage(srcDir, name, dstDir, mode) {
  const src = path.join(srcDir, name);
  const dst = path.join(dstDir, name);
  if (!fs.existsSync(src)) return;
  if (fs.existsSync(dst)) {
    try {
      const sv = majorOf(JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version);
      const dv = majorOf(JSON.parse(fs.readFileSync(path.join(dst, "package.json"), "utf8")).version);
      const sameMajor = sv && dv && sv === dv;
      // "compatible" (dependency fills): only fill in on missing/major-mismatch —
      // never clobber a compatible copy another plugin may rely on (pnpm may
      // manage the profile's node_modules).
      if (mode !== "always" && sameMajor) return;
      // "always" (dshmarket — the shell OWNS this copy): skip the restage when
      // the major matches. The staged copy only ever changes with the shell
      // itself, so same-major == compatible; a pnpm prune that deletes it still
      // self-heals via the existsSync check above. Avoids a full rm+recopy on
      // EVERY spawn — that sync IO sits on the restart chain (AGENTS §2b exit
      // latency) for zero benefit.
      if (mode === "always" && sameMajor) {
        log(`${name} profile copy already at v${dv} — skipping restage`);
        return;
      }
    } catch { /* unreadable — refresh it below */ }
  }
  fs.rmSync(dst, { recursive: true, force: true });
  copyDirRecursive(src, dst);
}

/**
 * Decide how the dsh-market plugin market appears in the --patch overlay, and
 * stage the bundled copy when it is the one to be mounted. Returns one of:
 *
 *  - "user":   the profile ALREADY mounts dshmarket itself (its package.json
 *              bundles list, or a hand-written row in cordis.patch.yml). The
 *              user's own copy wins: Cordis `- insert:` appends
 *              unconditionally, so adding a second row with the same id would
 *              mount the plugin TWICE. The caller instead emits a plain
 *              `- id:` OVERRIDE row forcing allowRestart:false — the market's
 *              self-restart spawns a detached core that bypasses the shell's
 *              lifecycle (the exit looks like a crash here, and the
 *              replacement steals the port). Checked FIRST, independent of
 *              the bundleMarket toggle: that toggle only governs the BUNDLED
 *              copy, never lifecycle safety over the user's own.
 *  - "staged": the shell staged its pinned copy into the profile; the caller
 *              INSERTs the mount row (also with allowRestart:false).
 *  - null:     no market row (feature switched off, or the bundle is missing).
 */
/**
 * True when the installed core auto-mounts profile node_modules packages
 * during bundle composition (0.1.2+): a shell-staged dshmarket then becomes a
 * loader entry BY ITSELF, so the shell's patch must OVERRIDE that entry
 * (`- id:`) instead of INSERTing a second one — measured 2026-09-04: rc.1 +
 * staged market + insert row = "duplicate loader entry id: dsh-market" boot
 * crash. 0.1.1.x does not auto-mount (the insert row is required there).
 */
function coreAutoMountsProfilePackages() {
  // Triple-only semantics (an rc ON the 0.1.2 line counts) — core-version.js.
  return isAtLeastByTriple(readInstalledVersion(), "0.1.2");
}

function prepareBundledMarket() {
  const profileDir = path.join(dshHomeDir(), "profiles", "web");
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
    const bundles = (((pkg || {}).dsh || {}).profile || {}).bundles;
    if (Array.isArray(bundles) && bundles.includes("dshmarket")) {
      log("bundled market: profile already bundles dshmarket — user's own copy wins (allowRestart still forced off)");
      return "user";
    }
  } catch { /* no profile package.json yet → not user-mounted */ }
  try {
    const patchText = fs.readFileSync(path.join(profileDir, "cordis.patch.yml"), "utf8");
    if (patchText.includes("dshmarket")) {
      log("bundled market: profile cordis.patch.yml already mounts dshmarket — user's own copy wins (allowRestart still forced off)");
      return "user";
    }
  } catch { /* no patch file → not user-mounted */ }
  if (readSettings().bundleMarket === false) {
    log("bundled market: disabled in settings — skipped");
    return null;
  }
  const srcDir = path.join(__dirname, "build", "market-plugin");
  // NOTE: no "/node_modules" suffix — fetch-market-plugin.js FLATTENS the
  // packages to the top because electron-builder drops nested node_modules
  // from app.asar entirely (even when a files whitelist names them).
  if (!fs.existsSync(path.join(srcDir, "dshmarket", "package.json"))) {
    log("bundled market: build/market-plugin not found (run `npm run fetch:market`) — skipped");
    return null;
  }
  const dstDir = path.join(profileDir, "node_modules");
  fs.mkdirSync(dstDir, { recursive: true });
  stagePackage(srcDir, "dshmarket", dstDir, "always");
  for (const dep of ["js-yaml", "undici", "argparse"]) stagePackage(srcDir, dep, dstDir, "compatible");
  log(`bundled market staged into ${dstDir}`);
  if (coreAutoMountsProfilePackages()) {
    // The core mounts the staged copy on its own; the patch must not INSERT a
    // second row — prepareDesktopPlugin emits the override form instead.
    log("bundled market: core auto-mounts profile node_modules packages — patch will override its entry, not insert");
    return "staged-auto";
  }
  return "staged";
}

function prepareDesktopPlugin() {
  try {
    const srcDir = path.join(__dirname, "dsh-desktop-plugin");
    if (!fs.existsSync(path.join(srcDir, "package.json"))) return null;
    const targetDir = path.join(dshHomeDir(), "profiles", "web", "node_modules", "dsh-desktop-plugin");
    // copyDirRecursive (asar-safe primitives), NOT a flat readdirSync loop:
    // a subdirectory added to dsh-desktop-plugin/ would make copyFileSync
    // throw EISDIR in the packaged app (the source lives inside the asar),
    // the catch below would drop the WHOLE patch, and the window controls
    // would silently degrade to the fallback strip.
    copyDirRecursive(srcDir, targetDir);
    const patchPath = path.join(app.getPath("userData"), "desktop-plugin.patch.yml");
    let patch =
      "# Generated by 鲸港 WhaleHarbor (DSH desktop shell). Mounts the frameless-window\n" +
      "# controls client plugin (and the built-in plugin market) into the DSH web UI.\n";
    let hasRows = false;
    if (pluginRecovery.desktopPluginDropped) {
      // Plugin recovery: this very plugin broke the core's boot — spawn this
      // generation WITHOUT its mount row (fallback controls cover the window).
      patch += "# dsh-desktop-plugin row omitted: auto-disabled after a boot failure (plugin recovery).\n";
    } else {
      patch +=
        "- insert:\n" +
        "  - id: dsh-desktop-plugin\n" +
        "    name: 'dsh-desktop-plugin'\n";
      hasRows = true;
    }
    let marketMode = null;
    try {
      marketMode = prepareBundledMarket();
    } catch (err) {
      // A market staging failure must never drop the window-controls patch:
      // report it and continue with the desktop plugin alone.
      log(`bundled market staging failed (continuing without it): ${err.message}`);
    }
    if (marketMode === "staged") {
      patch +=
        "# Built-in plugin market (dshmarket), staged into the profile by the shell.\n" +
        "- insert:\n" +
        "  - id: dsh-market\n" +
        "    name: 'dshmarket'\n" +
        "    config:\n" +
        "      # The Electron shell owns the DSH process lifecycle; the market's\n" +
        "      # own restart would spawn a rogue core and look like a crash here.\n" +
        "      allowRestart: false\n";
      hasRows = true;
    } else if (marketMode === "staged-auto" || marketMode === "user") {
      patch +=
        "# The profile mounts its own dshmarket copy — never INSERT a second row\n" +
        "# (Cordis `- insert:` appends unconditionally and would mount it TWICE).\n" +
        "# This plain `- id:` row OVERRIDES the existing entry instead (the name\n" +
        "# guard skips it harmlessly if the id ever belongs to another package).\n" +
        "# NOTE: the override REPLACES the row's whole `config` object (per-key\n" +
        "# assignment, no deep merge) — safe here because dshmarket's own mount\n" +
        "# row carries no config, and its remaining keys (profile/maxSnapshots)\n" +
        "# fall back to `--profile web` / defaults.\n" +
        "# allowRestart:false: the market's self-restart spawns a detached core\n" +
        "# that bypasses the shell's lifecycle — the old process's exit reads as\n" +
        "# a crash and the replacement steals the port.\n" +
        "- id: dsh-market\n" +
        "  name: 'dshmarket'\n" +
        "  config:\n" +
        "    allowRestart: false\n";
      hasRows = true;
    }
    if (!hasRows) {
      // Nothing left to mount (desktop plugin dropped by recovery AND market
      // absent/disabled) — an empty patch file would still parse, but skipping
      // --patch entirely is one less moving part in a recovery boot.
      log("desktop plugin patch has no rows — spawning without --patch");
      return null;
    }
    fs.writeFileSync(patchPath, patch, "utf8");
    log(`desktop plugin staged at ${targetDir}`);
    return patchPath;
  } catch (err) {
    log(`prepareDesktopPlugin failed: ${err.message}`);
    return null;
  }
}

/**
 * Ensure a DSH install exists. Uses the newest available one if present;
 * otherwise installs into the managed dir (probing the fastest registry
 * first, and offering retry / switch-mirror / quit on failure).
 * cb(installOrNull) where install = `{ bin, base }`.
 */
function ensureDSH(cb) {
  const existing = resolveDSHBin();
  if (existing) {
    log(`using DSH at ${existing.base}`);
    cb(existing);
    return;
  }
  log("no local DSH found — installing");
  sendStatus("正在检测最快的 npm 镜像源…");
  probeFastestRegistry((registry) => {
    currentRegistry = registry;
    log(`using registry ${registry}`);
    installInProgress = true; // guard: never overlap the first install with auto-update
    installWithRetry((result) => {
      installInProgress = false;
      if (result && result.ok) cb(resolveDSHBin());
      else if (result && result.continue) cb(resolveDSHBin());
    });
  });
}

/**
 * Run one install of DSH into the managed dir, streaming output and a
 * determinate progress bar. cb({ ok, code, errTail }).
 */
function installDSH(cb) {
  const reg = resolveNpmRegistry();
  let plan = installPlan();
  sendStatus(`正在安装最新版 DSH（${plan.installer}，镜像：${reg}）…\n首次安装约 ${INSTALL_ESTIMATE_MB}MB，可能需要几分钟。`);
  log(`installing dsh via ${reg} (${plan.installer})`);
  if (plan.installer === "pnpm") prepareManagedDir(); // pnpm add needs a package.json; purge npm-era node_modules
  else if (dirHasForeignInstallerArtifacts(path.join(dshDir(), "node_modules"))) {
    // Mirror policy: a pnpm-era managed dir (symlink farm + .pnpm store) is
    // foreign to npm's flat layout — purge it so npm builds a clean tree.
    // The purge MUST be verified: npm over a half-purged farm (delete-pending
    // leftovers from a core that died mid-purge) crashes arborist with
    // "Cannot read properties of null (reading 'matches')" (npm/cli#9459)
    // — 2026-09-12 that left no install AND no old version: a bricked tree.
    const nm = path.join(dshDir(), "node_modules");
    log("removing pnpm-era node_modules before npm install");
    if (!rmTreeVerified(nm, "npm-path purge")) {
      const pnpmPlan = buildPnpmPlan();
      if (pnpmPlan) {
        log("managed dir still dirty — npm aborted, switching installer to bundled pnpm");
        plan = pnpmPlan;
        prepareManagedDir();
      } else {
        // Refusing to feed arborist a poison tree beats a guaranteed crash:
        // the error panel offers 重试 / 换镜像重试 (a later attempt can still
        // succeed once the handles holding the tree release).
        log("npm aborted: pnpm-era node_modules could not be fully removed and no bundled pnpm is available");
        cb({ ok: false, code: -1, errTail: "pnpm-era node_modules could not be fully removed (files held by another process); bundled pnpm unavailable for fallback" });
        return;
      }
    }
  }
  const dirs = plan.installer === "pnpm" ? [pnpmStoreDir(), dshDir()] : [dshDir()];
  const meter = createSizeMeter(dirs);
  const stopProgress = trackInstallProgress(meter);
  const inst = runInstaller(plan, null, (code, errTail) => {
    clearInterval(stallTimer);
    stopProgress(code === 0);
    if (code === 0) {
      log(`install done (${plan.installer})`);
      cb({ ok: true, code: 0, errTail: "" });
      return;
    }
    log(`install failed code=${code} (${plan.installer})${errTail ? `\n${errTail.slice(-600)}` : ""}`);
    cb({ ok: false, code, errTail });
  });

  // Download watchdog: a blackholed CDN node can accept TCP but never send
  // data, leaving the installer spinning with zero progress forever. If no
  // bytes have been written AND no installer output for INSTALL_STALL_MS once
  // the download has STARTED, kill it and surface the stall (the error panel
  // then offers 重试 / 换镜像重试).
  //
  // IMPORTANT: the watchdog only arms after the first bytes land on disk.
  // The dependency-resolution phase runs silently (little log output, no disk
  // writes) and — with the npm fallback on a slow network — can legitimately
  // take many minutes; killing it then aborts a perfectly healthy install.
  // So a "stall" only means something once bytes have begun to flow. Note
  // macOS GUI-launched apps get no shell env, so
  // DSH_DESKTOP_INSTALL_STALL_SECONDS cannot be set there — the default
  // behavior must be safe on its own.
  let lastGrowth = null;
  let lastActivity = Date.now();
  let downloadStarted = false;
  const stallTimer = setInterval(() => {
    meter.measure((sz) => {
      if (lastGrowth === null) { lastGrowth = sz; return; }
      if (sz > lastGrowth) {
        lastGrowth = sz;
        lastActivity = Date.now();
        downloadStarted = true;
        return;
      }
      if (inst.lastOutputMs > lastActivity) { lastActivity = inst.lastOutputMs; return; }
      if (downloadStarted && Date.now() - lastActivity > INSTALL_STALL_MS) {
        clearInterval(stallTimer);
        log(`install stalled (no progress for ${Math.round(INSTALL_STALL_MS / 1000)}s) — killing ${plan.installer}`);
        sendLog("下载无进展：镜像节点可能异常，正在中止本次安装，请重试或换镜像…");
        const pid = inst.child && inst.child.pid;
        try {
          if (pid && process.platform === "win32") {
            spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          } else if (inst.child) {
            inst.child.kill();
          }
        } catch { /* ignore */ }
      }
    });
  }, 10000);
}

/**
 * Install with retry / switch-mirror / keep-current / quit. Failures surface in
 * the splash error panel (copyable), never a native modal. cb({ ok }) on
 * success (or { ok:false, continue:true } to keep the current version). Quit is
 * terminal: cb is not called.
 */
function installWithRetry(cb) {
  installDSH((result) => {
    if (result.ok) { pendingInstallCb = null; cb(result); return; }
    if (quitRequested) { app.quit(); return; }
    // During an update the working tree may be parked at dsh.prev (nothing
    // under dsh/ for resolveDSHBin to find) — the old version still exists
    // and "用当前版本继续" must stay available.
    const hasExisting = updateParkedTree || !!resolveDSHBin();
    pendingInstallCb = cb;
    showStartupError({
      message: "安装 DSH 失败",
      detail: `通过 ${resolveNpmRegistry()} 安装 DSH 失败。\n退出码：${result.code}\n\n错误日志（末尾）：\n${(result.errTail || "").slice(-1200) || logTail.slice(-15).join("\n")}`,
      canChangePort: false,
      actions: [
        { id: "installRetry", label: "重试" },
        { id: "installSwitchRegistry", label: "换镜像重试" },
        ...(hasExisting ? [{ id: "installContinue", label: "用当前版本继续" }] : []),
        { id: "quit", label: "退出" }
      ]
    });
  });
}

/**
 * Split a spawn stream into trimmed non-empty lines. Buffers partial chunks;
 * feed the SAME feeder both stdout and stderr (order interleaves, lines don't).
 * Shared by doSpawn's core-output parser and smokeBootDSH's headless probe.
 */
function createLineFeeder(onLine) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) onLine(line);
    }
  };
}

// ---- DSH lifecycle ---------------------------------------------------------
function spawnDSH() {
  ensureDSH((found) => {
    if (!found || quitRequested) {
      // Chain aborted before any child existed — release the restart guard
      // so a later restart press / panel retry can re-enter.
      restartRequested = false;
      // Installer reported success but resolveDSHBin() still comes up empty
      // (pseudo-success, or antivirus quarantined the tree): a bare return
      // left the splash hanging forever with no panel and no way out.
      if (!found && !quitRequested) {
        showStartupError({
          message: "未能定位可用的 DSH 核心",
          detail: "安装流程结束后仍找不到 @deepseek-ai/dsh（安装器可能伪成功，或文件被杀软隔离）。\n可以重试安装，或退出后检查杀软隔离区。\n\n最近日志：\n" + logTail.slice(-20).join("\n"),
          canChangePort: false
        });
      }
      return;
    }
    // Pre-flight port check: if the target port is already taken (another DSH
    // or program), give the user the choice to switch ports instead of failing
    // with an opaque error.
    const port = effectivePort();
    const portBusyPanel = () => {
      const holder = listenerPid(port);
      log(`port ${port} in use${holder !== null ? ` (held by pid ${holder})` : ""} — asking user to switch`);
      restartRequested = false; // chain aborted at the port pre-flight
      showStartupError({
        message: `端口 ${port} 已被占用`,
        detail: `另一个 DeepSeek Harness 或程序正在使用 ${port} 端口${holder !== null ? `（占用进程 PID：${holder}）` : ""}。\n你可以换一个空闲端口后重试，或先关闭占用该端口的程序。`,
        canChangePort: true
      });
    };
    isPortFree(port).then((free) => {
      if (quitRequested) return;
      if (free) {
        doSpawn(found);
        return;
      }
      if (!restartRequested) {
        portBusyPanel();
        return;
      }
      // Restart chain: the port was held by the core killDSH JUST killed.
      // Wait briefly for its release instead of flashing the port-in-use
      // panel at the user mid-restart (see PORT_RELEASE_WAIT_MS). While
      // waiting, self-heal a silently-failed first kill: if the holder is
      // STILL that very core (pid pinned by our open child handle — never a
      // recycled foreign pid), taskkill it again.
      const deadline = Date.now() + PORT_RELEASE_WAIT_MS;
      let lastRekill = 0;
      const recheck = () => {
        if (quitRequested) { restartRequested = false; return; }
        isPortFree(port).then((free2) => {
          if (quitRequested) { restartRequested = false; return; }
          if (free2) { doSpawn(found); return; }
          const elapsed = PORT_RELEASE_WAIT_MS - (deadline - Date.now());
          if (process.platform === "win32" && lastKilledPid !== null && elapsed > 1500 && Date.now() - lastRekill > 2500) {
            const holder = listenerPid(port); // sync, rare failure path only
            if (holder === lastKilledPid) {
              lastRekill = Date.now();
              log(`port ${port} still held by killed core pid ${holder} — issuing taskkill again`);
              try { spawn("taskkill", ["/pid", String(holder), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* ignore */ }
            }
          }
          if (Date.now() < deadline) { setTimeout(recheck, 400); return; }
          portBusyPanel();
        });
      };
      log(`port ${port} not released yet after restart kill — waiting briefly`);
      // First recheck NOW, not after a blind 400 ms pre-delay: killDSH already
      // waited for actual death plus the settle window, so the port is usually
      // free immediately — the pre-delay was pure latency on every restart.
      recheck();
    });
  });
}

function doSpawn(found) {
  // This call site is now the CURRENT generation: bumping the serial here
  // invalidates every deferred decision (exit report / adopt probe /
  // openDSH) still pending for the PREVIOUS core — a restart or update has
  // already replaced it, so its death must stay silent.
  const serial = ++spawnSerial;
  // New core generation: drop bridge registrations/contributions of the
  // previous core — its plugins re-register after boot, and stale tray items
  // would keep pointing at a dead reverse-channel port.
  resetBridgeContributions();
  emitShellEvent("core.lifecycle", { state: "starting" });
  const { bin, base } = found;
  const runtime = dshRuntime();
  // The DSH core requires Node >= 22.15 (node:zlib zstd APIs — the 1.2.0
  // incident). A real node (bundled or override) was already version-gated in
  // dshRuntime(); only the embedded Electron-Node fallback can be too old, so
  // refuse loudly instead of a cryptic boot crash.
  if (!runtimeSupportsDsh(runtime)) {
    restartRequested = false; // chain aborted: allow a later retry to re-enter
    showStartupError({
      message: "内置运行时版本过低",
      detail: `DSH 核心需要 Node.js ≥ 22.15（node:zlib zstd API），当前壳内嵌 Node ${process.versions.node}。\n请升级桌面壳版本，或设 DSH_DESKTOP_NODE 指向一个 ≥22.15 的 Node 二进制。\n\n最近日志：\n${logTail.slice(-20).join("\n")}`,
      canChangePort: false
    });
    return;
  }
  const portArgs = resolvePortArgs();
  // Mount the window-controls client plugin via a --patch overlay. `--patch`
  // is a launcher flag that conflicts with the `web` SUBcommand, so use the
  // launcher form `--patch <file> --profile web` (equivalent to `dsh web`).
  const patchPath = prepareDesktopPlugin();
  const patchArgs = patchPath ? ["--patch", patchPath] : [];
  // Core ≥0.1.0-rc.8 opens the default browser on `web` startup; the desktop
  // renders the UI in its own frameless window, so suppress the handoff. The
  // flag is version-gated: older cores reject unknown options at parse time.
  const noOpenArgs = supportsNoOpen(base) ? ["--no-open"] : [];
  const profileArgs = ["--profile", "web", ...portArgs, ...noOpenArgs];
  log(`spawning: ${runtime.command} ${bin} ${patchArgs.join(" ")} ${profileArgs.join(" ")}${runtime.runAsNode ? " (ELECTRON_RUN_AS_NODE)" : ""}`);
  sendStatus("正在启动 DeepSeek Harness…");

  const env = childEnv();
  if (runtime.runAsNode) env.ELECTRON_RUN_AS_NODE = "1";
  // e2e observability: the power-plan signal actually handed to THIS core
  // generation (asserted by scripts/e2e-i18n-powerplan.js).
  log(`spawn env: DSH_DESKTOP_POWER_PLAN=${env.DSH_DESKTOP_POWER_PLAN}`);
  // --expose-internals is a NODE option (consumed by the runtime before
  // bin.js, never reaching the core's strict commander): core rc.7+ launchers
  // eagerly create the HMR service for cordis.patch.yml hot-watching, and the
  // Hmr constructor hard-requires this flag — without it the core boots, then
  // dies moments later (measured on rc.7 AND 0.1.1-rc.2 with fresh homes).
  const child = spawn(runtime.command, ["--expose-internals", bin, ...patchArgs, ...profileArgs], {
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  dshProc = child;
  lastSpawnAt = Date.now();
  // Keep the `dsh` CLI publication in sync with the core that just started:
  // the shim must point at the CURRENT core (a core update replaces the
  // managed tree), and the PATH entry must exist before the user opens a
  // terminal. Fire-and-forget — this must never delay the boot chain.
  try { syncCliPath("spawn"); } catch { /* never block the spawn chain */ }
  // Remember where THIS generation's output begins in logTail: the plugin
  // recovery parser must only see this boot's lines — a previous failed
  // attempt's "failed to apply loader entry …" text still sitting in the tail
  // must not retrigger recovery on a later, unrelated exit.
  child.logStart = logTail.length;
  // The fresh child now owns its own lifecycle reporting. restartRequested
  // deliberately stays raised from restartDSH() until THIS point (not just
  // until killDSH's callback): the killed core's "exit" event can be
  // delivered after the callback already ran, and without the flag the late
  // exit would read as a fresh crash ("启动失败" panel mid-restart). It also
  // keeps a second restart press during the async spawn chain (ensureDSH →
  // isPortFree → here) from double-spawning two cores that race for the port.
  restartRequested = false;

  const feed = createLineFeeder(handleLine);
  child.stdout.on("data", feed);
  child.stderr.on("data", feed);
  child.on("error", (err) => {
    log(`spawn error: ${err.message}`);
    // No "exit" event follows a spawn failure — release the restart guard so
    // the panel's retry can re-enter.
    restartRequested = false;
    showStartupError({
      message: `无法启动 DSH：${err.message}`,
      detail: `最近日志：\n${logTail.slice(-20).join("\n")}`,
      canChangePort: true
    });
  });
  child.on("exit", (code, signal) => {
    log(`dsh exited code=${code ?? "null"} signal=${signal ?? "null"}`);
    const hadStarted = Boolean(dshUrl);
    // This exit event may have been delivered LATE — after the restart chain
    // already doSpawn()'d the NEXT core (main-loop congestion delays libuv's
    // child-wait callback; measured: delivery can lag arbitrarily). Without
    // identity/generation guards, a stale exit would (a) null dshProc while
    // the NEW core runs — orphaning it, so every later restart press finds no
    // child to kill and the port stays busy forever ("端口已被占用" on every
    // subsequent restart) — and (b) disarm the NEW core's startup watchdog.
    if (dshProc === child) dshProc = null;
    if (serial !== spawnSerial) return; // a newer generation owns lifecycle UX
    clearWatchdog();
    if (quitRequested || restartRequested || isUpdating) return;
    const tail = logTail.slice(-25).join("\n");
    // Only THIS generation's output is admissible as plugin-failure evidence.
    const freshTail = logTail.slice(typeof child.logStart === "number" ? child.logStart : 0).join("\n");
    const portConflict = /EADDRINUSE|address already in use|already in use/i.test(tail);
    const report = () => {
      // Superseded: a restart/update already spawned a newer core (or is
      // mid-chain towards one). THIS core's death must not paint a crash
      // panel over the in-flight restart — the new generation owns the UX.
      if (restartRequested || serial !== spawnSerial) return;
      // A boot killed by a broken plugin self-heals: uninstall the culprit
      // and respawn instead of showing a dead-end panel.
      if (attemptPluginRecovery(freshTail)) return;
      // The core is gone for good (no restart in flight): its bridge
      // contributions are dead weight — clear them so the tray stops showing
      // items whose clicks would go nowhere.
      resetBridgeContributions();
      emitShellEvent("core.lifecycle", { state: "exited", code: code ?? null });
      showStartupError({
        message: hadStarted ? "DeepSeek Harness 进程已退出" : "DeepSeek Harness 启动失败",
        detail: `退出码：${code ?? "无"}\n\n最近日志：\n${tail}`,
        canChangePort: portConflict || !hadStarted,
        suggestPort: portConflict ? null : undefined
      });
    };
    // A plugin may have restarted the core OUT-OF-BAND — dshmarket's
    // one-click self-restart SIGTERMs this process and brings up a detached
    // replacement on the SAME port seconds later. (The shell force-disables
    // that button via allowRestart:false, but the market's own settings page
    // lets a user turn it back on.) Give the port a short grace period and
    // ADOPT the replacement — the window just reloads to it — instead of
    // misreporting a crash and deadlocking on "port in use" at retry. A real
    // crash simply times the probe out and gets the panel as before.
    if (!hadStarted) { report(); return; }
    const port = effectivePort();
    const url = `http://127.0.0.1:${port}`;
    probeServerUp(url, ADOPT_RESTART_GRACE_MS, (up) => {
      // The user may have pressed the restart shortcut (or an update restarted the
      // core) while this probe was polling — the port answering then belongs
      // to OUR OWN new child, never to an external replacement. Adopting it
      // would record the shell's own child in adoptedPid and fire a second
      // openDSH racing waitForServerThenOpen; reporting would paint a crash
      // panel over a healthy restart. Stale probes stay silent.
      if (quitRequested || restartRequested || serial !== spawnSerial || dshProc) return;
      if (!up) { report(); return; }
      adoptedPid = listenerPid(port);
      dshUrl = url;
      log(`adopted externally restarted DSH at ${url} (pid ${adoptedPid ?? "unknown"})`);
      openDSH(url);
    });
  });

  armWatchdog();
}

function handleLine(line) {
  sendLog(line);
  // Child output must ALSO enter the in-memory tail: the exit handler's
  // plugin-recovery parser (child.logStart slice) and the error panels'
  // "最近日志" both read logTail. Not written to the persistent log file —
  // that stays shell-side-only and bounded.
  logTail.push(line);
  if (logTail.length > 600) logTail.shift();
  // Core >= 0.1.2-rc.1 prints the web URL WITH an auth token (query/fragment),
  // e.g. "dsh web: http://127.0.0.1:3080/?token=AbC…". extractDshUrl keeps the
  // FULL URL — truncating to the bare origin would drop the token and leave the
  // window stuck on the unauthenticated boot screen.
  const url = extractDshUrl(line);
  if (url && !dshUrl) {
    dshUrl = url;
    log(`detected URL: ${dshUrl}`);
    if (lastSpawnAt) log(`core ready in ${Date.now() - lastSpawnAt} ms (spawn → URL)`);
    clearWatchdog();
    sendStatus("Web 服务已就绪，正在打开…");
    waitForServerThenOpen(dshUrl);
  }
}

function armWatchdog() {
  clearWatchdog();
  const timeoutMs = (() => {
    const s = Number(process.env.DSH_DESKTOP_TIMEOUT);
    if (Number.isFinite(s) && s > 0) return s * 1000;
    return DEFAULT_STARTUP_TIMEOUT;
  })();
  watchdogTimer = setTimeout(() => {
    watchdogTimer = null;
    if (dshUrl || quitRequested) return;
    log("watchdog: DSH not up within timeout");
    killDSH(() => {
      showStartupError({
        message: "启动 DSH 超时",
        detail: `启动 DSH 超时（首次安装或网络较慢时需更久）。\n\n最近日志：\n${logTail.slice(-20).join("\n")}`,
        canChangePort: true
      });
    });
  }, timeoutMs);
}

function clearWatchdog() {
  if (watchdogTimer) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
}

/**
 * Poll a URL every 500ms (single-request timeout 2.5s) until it answers <400.
 * Single primitive behind both server-readiness consumers:
 *   - waitForServerThenOpen: unbounded attempts, opens the DSH page on ready;
 *   - probeServerUp: bounded by a deadline (externally-restarted core probe).
 * req.destroy() on timeout is deliberately ARG-LESS: destroying without an
 * error argument releases the socket without emitting "error", so the retry
 * is scheduled exactly once — right here.
 * opts:
 *   deadlineMs  — give up (onGiveUp) after this long (0/unset = no deadline)
 *   maxAttempts — hard attempt cap (0/unset = unlimited)
 *   guard       — checked before every attempt; truthy aborts via onGiveUp
 *                 (the lifecycle moved on: quit requested, a restart took over)
 *   onReady     — fired once with the winning HTTP status code
 *   onGiveUp    — fired once when the poll aborts or expires
 */
function pollHttpReady(url, opts) {
  let settled = false;
  const until = opts.deadlineMs ? Date.now() + opts.deadlineMs : Infinity;
  const done = (up, code) => {
    if (settled) return;
    settled = true;
    if (up && opts.onReady) opts.onReady(code);
    else if (!up && opts.onGiveUp) opts.onGiveUp();
  };
  let attempts = 0;
  const retry = () => {
    if (settled) return;
    attempts++;
    if (Date.now() >= until || (opts.maxAttempts && attempts > opts.maxAttempts)) { done(false); return; }
    setTimeout(attempt, 500);
  };
  const attempt = () => {
    if (settled) return;
    if (opts.guard && opts.guard()) { done(false); return; }
    const req = http.get(url, (res) => {
      res.resume();
      if (res.statusCode !== undefined && res.statusCode < 400) done(true, res.statusCode);
      else retry();
    });
    req.setTimeout(2500, () => { req.destroy(); retry(); });
    req.on("error", retry);
  };
  attempt();
}

function waitForServerThenOpen(url) {
  if (quitRequested) return;
  pollHttpReady(url, {
    maxAttempts: MAX_WAIT_POLLS,
    guard: () => quitRequested,
    onReady: (code) => {
      log(`server ready (HTTP ${code}) at ${url}`);
      openDSH(url);
    },
    onGiveUp: () => {
      if (!quitRequested) showFatal(`等待 Web 服务超时（${url}）。请查看日志后重试。`);
    }
  });
}

/**
 * Poll a URL until it answers (<400) or the deadline passes, then cb(up).
 * Bounded cousin of waitForServerThenOpen: used to detect an externally
 * restarted DSH core on our port (see the dshProc "exit" handler). Aborts
 * early when a restart/quit takes over: whatever binds the port next is OUR
 * OWN new core, not an external replacement — the decision belongs to the
 * restart chain, not us.
 */
function probeServerUp(url, deadlineMs, cb) {
  pollHttpReady(url, {
    deadlineMs,
    guard: () => quitRequested || restartRequested,
    onReady: () => cb(true),
    onGiveUp: () => cb(false)
  });
}

function startDSH() {
  if (dshProc) return;
  spawnDSH();
}

/**
 * Windows: request a process-tree kill via `taskkill /pid <pid> /T /F` — the
 * shared boilerplate behind killDSH / killAdoptedDSH / killTree. finish()
 * fires when the kill was REQUESTED (taskkill "close"/"error" or the safety
 * timeout); it does NOT wait for actual death — killDSH polls for that itself
 * afterwards (2026-09-12: callers do file surgery right after the callback).
 * Hooks:
 *   onNonZeroExit — taskkill answers "not found"/"access denied" via its EXIT
 *                   CODE while still firing "close"
 *   onStartError  — taskkill itself failed to spawn
 *   unrefTimeout  — don't hold the process open on the safety timer (killTree)
 */
function taskkillTreeWin(pid, timeoutMs, finish, hooks) {
  try {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });
    killer.on("close", (kcode) => {
      if (kcode !== 0 && hooks && hooks.onNonZeroExit) hooks.onNonZeroExit(kcode);
      finish();
    });
    killer.on("error", (err) => {
      if (hooks && hooks.onStartError) hooks.onStartError(err);
      finish();
    });
    const t = setTimeout(finish, timeoutMs);
    if (hooks && hooks.unrefTimeout) t.unref();
  } catch {
    finish();
  }
}

function killDSH(cb) {
  const proc = dshProc;
  dshProc = null;
  if (proc && proc.pid) lastKilledPid = proc.pid;
  // An adopted (externally restarted) core is reaped after the owned child,
  // so a restart/quit never leaves a detached replacement holding the port.
  const afterOwned = () => {
    if (adoptedPid !== null) { killAdoptedDSH(cb); return; }
    if (cb) cb();
  };
  if (!proc) {
    afterOwned();
    return;
  }
  let done = false;
  const settle = () => {
    if (!done) {
      done = true;
      afterOwned();
    }
  };
  // taskkill / SIGTERM returning only means the kill was REQUESTED — the OS
  // tears the tree down asynchronously and callers do file surgery right
  // after this callback (park rename, purge, port probe). Wait for actual
  // death before firing: 2026-09-12 the park rename ran 614ms ahead of the
  // exit event, EPERM'd, and the degraded in-place install bricked the tree.
  const finish = () => {
    if (done) return;
    if (proc.exitCode !== null || proc.signalCode !== null) { settle(); return; }
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (proc.exitCode !== null || proc.signalCode !== null || Date.now() - t0 > 8000) {
        clearInterval(iv);
        // Settle window: handle release can lag the death signal. ASYNC — the
        // old syncSleep(400) here hard-froze the main thread on every
        // restart/quit (window drag, splash, tray all stalled mid-restart).
        setTimeout(settle, 400);
      }
    }, 100);
  };
  if (process.platform === "win32") {
    taskkillTreeWin(proc.pid, 3000, finish, {
      onNonZeroExit: (kcode) => {
        log(`taskkill /pid ${proc.pid} exited code=${kcode} — direct kill fallback`);
        try { proc.kill("SIGKILL"); } catch { /* already gone */ }
      },
      onStartError: (err) => {
        log(`taskkill failed to start: ${err.message} — direct kill fallback`);
        try { proc.kill("SIGKILL"); } catch { /* already gone */ }
      }
    });
  } else {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
    // Poll for actual death instead of a blind fixed wait: finish as soon as
    // the process group is gone (fast path), escalate to SIGKILL when a
    // graceful shutdown outlives 2s (the old core holds the port until then
    // and the restart chain would race it).
    let waited = 0;
    const iv = setInterval(() => {
      waited += 200;
      let alive = true;
      try { process.kill(-proc.pid, 0); } catch { alive = false; }
      if (!alive) { clearInterval(iv); finish(); return; }
      if (waited >= 2000) {
        clearInterval(iv);
        try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ }
        setTimeout(finish, 300);
      }
    }, 200);
  }
}

/**
 * Kill an ADOPTED (externally restarted) DSH core by PID. Guarded: the kill
 * only proceeds when the recorded PID is STILL the listener on our port, so
 * a recycled PID now belonging to an unrelated process is never touched.
 */
function killAdoptedDSH(cb) {
  const pid = adoptedPid;
  adoptedPid = null;
  if (pid === null) {
    if (cb) cb();
    return;
  }
  const port = effectivePort();
  if (listenerPid(port) !== pid) {
    log(`adopted dsh pid ${pid} no longer owns port ${port} — leaving it alone`);
    if (cb) cb();
    return;
  }
  log(`killing adopted dsh pid ${pid}`);
  let done = false;
  const finish = () => {
    if (!done) {
      done = true;
      if (cb) cb();
    }
  };
  if (process.platform === "win32") {
    taskkillTreeWin(pid, 3000, finish);
  } else {
    // Not our child and not a process-group leader we created: signal the
    // single process (its own children die with it or linger as before).
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
    setTimeout(() => { if (cb) cb(); }, 2000);
  }
}

/**
 * Plugin-failure auto-recovery. Called with the dead child's OWN-generation
 * output (see child.logStart). When the boot was killed by plugin load
 * failures that map to removable third-party bundles (or the shell-mounted
 * market / desktop plugin), the culprits are uninstalled and the core is
 * respawned — returns true to tell the caller the recovery chain now owns
 * the UX (no error panel). Returns false for anything else: system bundles
 * (@deepseek-ai/* — repair path is a core update, never a profile edit),
 * unattributable names, unparseable output, or an exhausted retry budget.
 */
function attemptPluginRecovery(freshTail) {
  if (quitRequested || isQuitting || isUpdating || restartRequested) return false;
  // Only the tail END is admissible: a boot failure kills the process right
  // after printing, while runtime HMR patch errors (same wording) are followed
  // by plenty of normal operation lines before any later, unrelated crash.
  const lines = freshTail.split("\n");
  const evidence = lines.slice(-80).join("\n");
  const culprits = pluginRecoveryLib.parseBootFailure(evidence);
  if (culprits.entries.length === 0 && culprits.bundles.length === 0) return false;
  const profileDir = path.join(dshHomeDir(), "profiles", "web");
  const plan = pluginRecoveryLib.planRecovery(profileDir, culprits);
  const actionable = plan.removable.length > 0 || plan.market || plan.desktopPlugin;
  if (!actionable) {
    log(`plugin recovery: culprits [${[...plan.system, ...plan.unknown].join(", ")}] are system bundles or unattributable — not auto-removing`);
    return false;
  }
  if (pluginRecovery.retries >= PLUGIN_RECOVERY_MAX) {
    log(`plugin recovery: budget (${PLUGIN_RECOVERY_MAX}) exhausted — deferring to the error panel`);
    return false;
  }
  const removedNow = [];
  const record = (name, note) => {
    if (pluginRecovery.removed.some((r) => r.name === name)) return;
    const rec = { name, note };
    pluginRecovery.removed.push(rec);
    removedNow.push(rec);
  };
  try {
    if (plan.removable.length > 0) {
      const res = pluginRecoveryLib.removeBundlesFromProfile(profileDir, plan.removable);
      for (const name of res.removed) {
        record(name, name === pluginRecoveryLib.MARKET_PLUGIN
          ? "已从 profile 卸载，内置插件市场已一并关闭（可在“桌面版”设置页重新开启）"
          : "已从启动配置移除（文件仍保留在 profile 目录，可修复后重新安装）");
      }
    }
  } catch (err) {
    log(`plugin recovery: profile edit failed: ${err.message}`);
    return false;
  }
  // The market can ALSO be mounted by the shell's own generated patch
  // (staged mode) — only the bundleMarket switch keeps it from coming back.
  if (plan.market) {
    writeSettings({ bundleMarket: false });
    record(pluginRecoveryLib.MARKET_PLUGIN, "内置插件市场已关闭（可在“桌面版”设置页重新开启）");
  }
  // The shell's own window-controls plugin: respawn WITHOUT its mount row;
  // the injected fallback control strip keeps the frameless window usable.
  if (plan.desktopPlugin) {
    pluginRecovery.desktopPluginDropped = true;
    record(pluginRecoveryLib.DESKTOP_PLUGIN, "桌面控制插件已停用（窗口控制改用内置备用按钮条）");
  }
  if (removedNow.length === 0) return false;
  pluginRecovery.retries += 1;
  const names = removedNow.map((r) => r.name).join(", ");
  log(`plugin recovery #${pluginRecovery.retries}: boot killed by [${[...culprits.entries, ...culprits.bundles].join(", ")}] — removed ${names}; respawning`);
  // Cosmetic status; the splash reload inside restartDSH races the first
  // send, so re-send after the reload has had a moment to land.
  const statusText = `检测到插件启动失败，已自动卸载：${names}，正在重新启动…`;
  sendStatus(statusText);
  setTimeout(() => sendStatus(statusText), 1200);
  restartDSH();
  return true;
}

function restartDSH() {
  // isUpdating: an install in progress ends with its OWN restartDSH() — a
  // manual restart here would kill the mid-install state and its splash.
  // installInProgress (first install / update download): respawning now could
  // resolve a half-written tree — a manual restart stays a no-op until done.
  // Returns whether a restart actually STARTED (the tray item / settings-page
  // button use it for feedback; older callers ignore the return value).
  if (restartRequested || isUpdating || installInProgress) return false;
  restartRequested = true;
  log("restarting DSH…");
  emitShellEvent("core.lifecycle", { state: "restarting" });
  killDSH(() => {
    // NOTE: restartRequested stays TRUE from here until doSpawn() assigns the
    // fresh child — resetting it here (as before) re-opened two races: the
    // killed core's late "exit" event arrived after this callback and painted
    // a "启动失败" panel mid-restart, and a second restart press during the
    // async spawn chain double-spawned two cores racing for the port.
    dshUrl = null;
    clearWatchdog();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, "splash.html"));
    }
    startDSH();
  });
  return true;
}

function showFatal(message) {
  log(`fatal: ${message}`);
  showStartupError({
    message,
    detail: `最近日志：\n${logTail.slice(-20).join("\n")}`,
    canChangePort: true
  });
}

// ---- update check ----------------------------------------------------------
let latestKnown = null;
let installInProgress = false;

// ---- theme (appearance) ------------------------------------------------------
/**
 * Read DSH's ui-theme preference from <DSH_HOME>/settings.yaml.
 * Returns "system" | "dark" | "light" (default "system" when unreadable).
 * The file is tiny YAML; we parse just the ui-theme block without a YAML lib.
 */
function readDshThemePreference() {
  try {
    const yaml = fs.readFileSync(path.join(dshHomeDir(), "settings.yaml"), "utf8");
    const m = yaml.match(/^ui-theme:\s*\n([\s\S]*?)(?=^\S|\n\S|\s*$)/m);
    if (!m) return "system";
    const p = m[1].match(/^\s+preference:\s*(\S+)/m);
    if (!p) return "system";
    const v = p[1].trim().replace(/["']/g, "");
    return v === "dark" || v === "light" ? v : "system";
  } catch {
    return "system";
  }
}

/** Current resolved theme: { preference, dark, locale } sent to the splash page.
 *  locale is the same value every consumer (splash, settings page, tray menu)
 *  uses — see AGENTS §15. The renderer never has to read it independently. */
function currentTheme() {
  const preference = readDshThemePreference();
  // nativeTheme.shouldUseDarkColors already resolves "system" against the OS.
  nativeTheme.themeSource = preference === "system" ? "system" : preference;
  return {
    preference,
    systemDark: nativeTheme.shouldUseDarkColors,
    locale: currentLocale()
  };
}

/** Resolve the shell UI locale: DSH_DESKTOP_LOCALE override wins (debug/CI),
 *  then Electron's app.getLocale() (system locale at launch — the right
 *  source for "what does the user want"). Goes through detectLocale() so
 *  primary-subtag / regional variants map correctly ("en-GB" → en-US,
 *  "zh-Hant" → zh-CN) — a whitelist-only exact match used to knock every
 *  non-exact system tag down to the default. Unsupported values fall
 *  through to DEFAULT_LOCALE = zh-CN: staying on a known-good translation
 *  beats showing the user a language they didn't ask for. */
function currentLocale() {
  const { detectLocale } = require("./locales.js");
  return detectLocale(process.env.DSH_DESKTOP_LOCALE || app.getLocale() || "");
}

/** Push the current theme to the splash window (fire-and-forget). */
function pushTheme() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("dsh:theme", currentTheme());
}

/** Path to the persisted shell settings (update + tray toggles). */
function settingsPath() {
  return path.join(app.getPath("userData"), "update-settings.json");
}

/** Raw persisted settings object (all fields, including plugin KV buckets). */
function readRawSettings() {
  try {
    // BOM strip + shape check live in settings-json.js (locked by
    // scripts/test-settings-json.js): hand-edited files often carry a BOM,
    // and a bare JSON.parse then throws — silently resetting EVERY setting
    // to defaults (2026-09 incident).
    return parseSettingsText(fs.readFileSync(settingsPath(), "utf8"));
  } catch {
    return {};
  }
}

function readSettings() {
  const json = readRawSettings();
  // powerSaveMode ∈ {"auto", "lowpower", "off"} — invalid values fall back
  // to "auto" (the safe default: no false-positive lowpower engagement, and
  // no manual override needed). See AGENTS §16.
  const powerMode = ["auto", "lowpower", "off"].indexOf(json.powerSaveMode) >= 0
    ? json.powerSaveMode
    : "auto";
  return {
    autoUpdate: json.autoUpdate === true,
    closeToTray: json.closeToTray === true,
    preventSleep: json.preventSleep === true,
    taskNotify: json.taskNotify === true,
    inheritTerminalProfile: json.inheritTerminalProfile !== false, // default ON
    allowFloatWindows: json.allowFloatWindows !== false, // default ON
    bundleMarket: json.bundleMarket !== false, // default ON
    // Publish the `dsh` CLI on the user's PATH — default ON (the shell
    // owns the core install, so the CLI is unreachable without it).
    cliOnPath: json.cliOnPath !== false,
    coreChannel: CORE_CHANNELS.indexOf(json.coreChannel) >= 0 ? json.coreChannel : "latest",
    powerSaveMode: powerMode,
    port: /^\d+$/.test(String(json.port)) ? Number(json.port) : undefined
  };
}

function writeSettings(patch) {
  try {
    // Merge onto the RAW object — a typed-read spread would silently erase
    // fields readSettings doesn't model (the plugin settings KV bucket).
    const next = { ...readRawSettings(), ...patch };
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2), "utf8");
    return { ok: true };
  } catch (err) {
    log(`writeSettings failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

/** Attach a failed settings persist to the state returned to the renderer —
 *  the settings UI toasts it instead of the write vanishing silently. */
function withWriteError(state, write) {
  return (write && write.ok === false)
    ? { ...state, writeError: write.error || "设置保存失败" }
    : state;
}

// ---- 插件设置 KV（phase-2 扩展点） -------------------------------------------
// Per-plugin namespaced key-value storage, persisted in the `plugins` bucket of
// update-settings.json: { plugins: { "<plugin>": { "<key>": scalar } } }.
// Plugin names stay an ORGANIZATIONAL key (same trust domain as the bridge
// token); validation only keeps the file tidy. `null` value deletes the key;
// empty buckets are pruned. Used by both the RPC bridge (host plugins) and the
// dsh:pluginSettings IPC (client plugins).
const PLUGIN_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const PLUGIN_SETTINGS_MAX_KEYS = 50;
const PLUGIN_SETTINGS_MAX_VALUE_CHARS = 500;

/** Read one plugin's whole bucket ({} when absent). */
function pluginSettingsBucket(plugin) {
  const plugins = readRawSettings().plugins;
  const mine = plugins && typeof plugins === "object" ? plugins[plugin] : undefined;
  return (mine && typeof mine === "object" && !Array.isArray(mine)) ? mine : {};
}

/** Validate key/value; returns an error string or null. null value = delete. */
function pluginSettingsValidate(bucket, key, value) {
  if (!PLUGIN_KEY_RE.test(key)) return "invalid key";
  if (value === null || value === undefined) return null; // delete
  const t = typeof value;
  if (t !== "string" && t !== "number" && t !== "boolean") return "value must be a string/number/boolean (null deletes)";
  if (t === "number" && !Number.isFinite(value)) return "number value must be finite";
  if (t === "string" && value.length > PLUGIN_SETTINGS_MAX_VALUE_CHARS) return "string value too long";
  if (bucket[key] === undefined && Object.keys(bucket).length >= PLUGIN_SETTINGS_MAX_KEYS) return "too many keys";
  return null;
}

/** Set/delete one key in a plugin's bucket. Returns { ok, error? }. */
function pluginSettingsSet(plugin, key, value) {
  const bucket = pluginSettingsBucket(plugin);
  const invalid = pluginSettingsValidate(bucket, key, value);
  if (invalid) return { ok: false, error: invalid };
  const raw = readRawSettings();
  const plugins = (raw.plugins && typeof raw.plugins === "object" && !Array.isArray(raw.plugins)) ? raw.plugins : {};
  const mine = { ...bucket };
  if (value === null || value === undefined) delete mine[key];
  else mine[key] = value;
  if (Object.keys(mine).length) plugins[plugin] = mine;
  else delete plugins[plugin];
  if (Object.keys(plugins).length) raw.plugins = plugins;
  else delete raw.plugins;
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(raw, null, 2), "utf8");
    return { ok: true };
  } catch (err) {
    log(`pluginSettingsSet failed: ${err.message}`);
    return { ok: false, error: "persist failed" };
  }
}

// ---- 阻止休眠 (powerSaveBlocker) -------------------------------------------
let sleepBlockerId = null;

function applyPreventSleep() {
  const want = readSettings().preventSleep;
  if (want && sleepBlockerId === null) {
    sleepBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    log(`prevent-sleep ON (blocker ${sleepBlockerId})`);
  } else if (!want && sleepBlockerId !== null) {
    powerSaveBlocker.stop(sleepBlockerId);
    sleepBlockerId = null;
    log("prevent-sleep OFF");
  }
}

// ---- 电池友好 (powerMonitor + powerplan.js) ----------------------------------
// AGENTS §16. The shell subscribes to Electron's powerMonitor events, feeds
// the latest battery state into decidePowerPlan(), and propagates the
// resulting plan to:
//   - the renderer (pushUpdateState().powerPlan — drives the settings hint +
//     UI chrome),
//   - the spawned DSH core (DSH_DESKTOP_POWER_PLAN env var — downstream
//     plugins like whpromo read it on startup to quiet their heartbeat
//     polling),
//   - the tray tooltip (so the user sees why background activity slowed),
//   - the system tray menu (subtle label so powerusers can confirm).
//
// decidePowerPlan() is the single source of truth — see powerplan.js and
// scripts/test-powerplan.js for the threshold/mode matrix. The shell must
// never make its own battery → lowpower decision; that's the whole point
// of having the pure function + locked tests.
let powerPlanCache = { mode: "normal", reason: "init", source: "auto" };

/**
 * Battery state cache. CRITICAL CONSTRAINT (2026-09 review): Electron's
 * main-process powerMonitor has NO battery-level API — its battery surface
 * is exactly `isOnBatteryPower()` + the `on-battery` / `on-ac` events
 * (verified against node_modules/electron/electron.d.ts; an earlier draft
 * called `powerMonitor.getBatteryLevel()` and `powerMonitor.isOnBattery`,
 * neither of which exists → the level was silently always null and auto
 * mode could never engage). The battery LEVEL therefore comes from the
 * RENDERER via the Chromium Battery Status API (`navigator.getBattery()`,
 * available in our file:// splash and the http://127.0.0.1 DSH page — both
 * secure contexts): splash reports once at boot (so the first spawn env is
 * already informed when the report wins the race), the long-lived DSH page
 * keeps reporting on chargingchange/levelchange.
 *
 * Until the first report arrives the state is { onBattery: false,
 * levelPercent: null } → decidePowerPlan() returns normal (safe default,
 * no false positives). Manual "lowpower" mode works regardless.
 */
let batteryState = { onBattery: false, levelPercent: null, reported: false };

/** Validate + cache one renderer battery report, then re-decide the plan.
 *  Payloads come from our own preload, but house style is to validate at
 *  the boundary anyway (splash/client both send; bad shapes are ignored). */
function applyBatteryReport(payload) {
  if (!payload || typeof payload !== "object") return;
  const onBattery = payload.onBattery === true;
  let level = null;
  if (typeof payload.levelPercent === "number" && Number.isFinite(payload.levelPercent)
      && payload.levelPercent >= 0 && payload.levelPercent <= 100) {
    level = Math.round(payload.levelPercent);
  }
  const changed = batteryState.onBattery !== onBattery || batteryState.levelPercent !== level;
  batteryState = { onBattery, levelPercent: level, reported: true };
  if (changed) {
    log(`battery report: onBattery=${onBattery} level=${level === null ? "unknown" : level + "%"}`);
  }
  refreshPowerPlan();
}

/** The battery snapshot fed into decidePowerPlan(). Blends the renderer's
 *  report (level + charging flag) with powerMonitor's always-available
 *  isOnBatteryPower() so an on-ac/on-battery event alone still flips the
 *  charging side before any renderer report lands. */
function readBatteryEnv() {
  try {
    if (typeof powerMonitor.isOnBatteryPower === "function") {
      return { onBattery: powerMonitor.isOnBatteryPower(), levelPercent: batteryState.levelPercent };
    }
  } catch { /* fall through to the cached report */ }
  return { onBattery: batteryState.onBattery, levelPercent: batteryState.levelPercent };
}

/** Re-decide the current plan and broadcast. Called once at boot, then on
 *  every powerMonitor event, battery report, and mode toggle. */
function refreshPowerPlan() {
  const { decidePowerPlan } = require("./powerplan.js");
  const before = powerPlanCache.mode;
  powerPlanCache = decidePowerPlan(readBatteryEnv(), readSettings().powerSaveMode);
  if (powerPlanCache.mode !== before) {
    log(`power-plan ${before} → ${powerPlanCache.mode} (reason=${powerPlanCache.reason})`);
    // The tray tooltip reflects the plan — refresh it so the user sees the
    // ⚡ marker the moment the plan flips.
    refreshTrayTooltip();
  }
  // Always push so the settings page's "currently: ..." hint stays fresh.
  pushUpdateState();
}

/** Effective plan the renderer / env var should see. */
function currentPowerPlan() {
  if (!powerPlanCache || !powerPlanCache.mode) return { mode: "normal", reason: "init", source: "auto" };
  return powerPlanCache;
}

/** Wire up the powerMonitor listeners. Called once from app.whenReady. */
function startPowerMonitor() {
  // Only on-battery / on-ac exist (there is NO "battery-changed" event —
  // an earlier draft subscribed to one and it silently never fired). Level
  // changes arrive via the renderer's batteryReport instead (see the
  // batteryState comment). The 30s tick is a belt-and-suspenders for
  // platforms where the events are late; unref'd so it never blocks exit.
  try {
    if (typeof powerMonitor.on === "function") {
      powerMonitor.on("on-battery", () => refreshPowerPlan());
      powerMonitor.on("on-ac", () => refreshPowerPlan());
    }
  } catch (err) {
    log(`powerMonitor wiring failed: ${err && err.message ? err.message : err}`);
  }
  refreshPowerPlan();
  const powerTick = setInterval(() => refreshPowerPlan(), 30000);
  if (typeof powerTick.unref === "function") powerTick.unref();
}

/** Expose the current plan as an env-var object for callers that want to
 *  inject it (currently unused — childEnv() inlines the value, see the
 *  // Power-plan signal comment there). Kept as a documented helper so
 *  other spawn sites (CI / smoke-test harnesses) can include it without
 *  re-deriving the logic. */
function _powerPlanEnv() {
  return { DSH_DESKTOP_POWER_PLAN: currentPowerPlan().mode };
}

// ---- 插件 RPC 桥 (local HTTP bridge from the DSH host half) -----------------
// The dsh-desktop-plugin's HOST half runs inside the DSH process; it talks to
// this tiny local server over a small JSON-RPC-ish protocol — the shell's
// PHASE-1 extension surface for host-side plugins:
//
//   POST { method, params }  ->  { ok: true, ... } | { ok: false, error }
//
//   bridge.register { plugin, eventPort } — announce a plugin plus the
//     localhost port where ITS tiny HTTP server receives shell -> plugin
//     events (the reverse channel, e.g. tray menu clicks). Same token auth
//     in both directions.
//   notify.show { kind?, title?, body? }  — raise a native desktop
//     Notification (gated by the 任务通知 toggle + focus suppression).
//   tray.setMenu { plugin, items: [{ id, label, enabled? }] } — contribute a
//     section to the tray context menu; item clicks are posted back to the
//     plugin's eventPort as { event: "tray.click", id }.
//
// Legacy posts of the pre-RPC shape { kind, summary } (no method) still route
// to notify.show, so an older plugin copy keeps notifying against a new shell.
//
// Security: the bridge is bound to 127.0.0.1 only (never exposed to the LAN),
// uses a RANDOM per-launch port (no fixed, predictable port to squat) and
// requires a RANDOM per-launch bearer token that is passed to the DSH process
// via env (a web page or unrelated local process cannot know it). Requests
// carrying a foreign web Origin are rejected outright, and payloads are capped.
// Plugin names are an ORGANIZATIONAL key only — the whole DSH process shares
// one token, so this is not a security boundary between plugins inside it.
let notifyServer = null;
let notifyToken = "";
let notifyPort = 34951;

// Reverse-channel targets: plugin name -> { eventPort }.
const bridgePlugins = new Map();
// Tray menu contributions: plugin name -> [{ id, label, enabled }].
const trayContribs = new Map();
const PLUGIN_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const MAX_TRAY_ITEMS_PER_PLUGIN = 10;

/** Fresh random port + token for this launch, before DSH is spawned. */
function generateNotifyCredentials() {
  // DSH_DESKTOP_NOTIFY_TOKEN is a dev/e2e hook (NEVER set in production): it
  // pins the bridge token so a test can call the bridge directly. The same env
  // is inherited by the spawned core via childEnv, so auth still lines up.
  notifyToken = process.env.DSH_DESKTOP_NOTIFY_TOKEN || crypto.randomBytes(24).toString("hex");
  notifyPort = 40000 + Math.floor(Math.random() * 10000);
  log(`task-notify credentials ready (port ${notifyPort})`);
}

function startNotifyServer() {
  if (notifyServer) return;
  const tryListen = (port, attempts) => {
    const srv = http.createServer(notifyBridgeHandler);
    srv.once("error", (err) => {
      if (attempts > 0) {
        log(`task-notify bind failed on ${port}: ${err.message}; retrying`);
        tryListen(port + 1 + Math.floor(Math.random() * 5), attempts - 1);
      } else {
        // Task notifications / tray contributions / float windows all ride on
        // this bridge — surface the degradation (settings UI hint) instead of
        // failing silently with only a log line.
        log(`task-notify bridge could not listen: ${err.message}`);
        pushUpdateState();
      }
    });
    srv.listen(port, "127.0.0.1", () => {
      notifyServer = srv;
      notifyPort = port; // keep the port handed to DSH in sync with reality
      log(`task-notify bridge listening on ${port}`);
    });
  };
  tryListen(notifyPort, 5);
}

function stopNotifyServer() {
  if (notifyServer) {
    notifyServer.close();
    notifyServer = null;
  }
}

/** Bridge request handler: origin + token + size checks, then RPC dispatch. */
function notifyBridgeHandler(req, res) {
  // A real browser tab has no business calling this localhost endpoint. Reject
  // any request that carries a foreign web Origin (defense in depth on top of
  // the token; browsers also block this via Private Network Access / CORS).
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end("{}");
    return;
  }
  // Require the per-launch bearer token that only the DSH process knows.
  if (!notifyToken || req.headers["x-dsh-notify-token"] !== notifyToken) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end("{}");
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end("{}");
    return;
  }
  let body = "";
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > 4096) { req.destroy(); return; } // cap payload abuse
    body += c;
  });
  req.on("end", () => {
    let result;
    try {
      result = bridgeDispatch(JSON.parse(body));
    } catch {
      result = { ok: false, error: "malformed request" };
    }
    if (!res.writableEnded) {
      res.writeHead(result && result.ok === false ? 400 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    }
  });
}

/** Route one bridge request. `data` is the decoded JSON body. */
function bridgeDispatch(data) {
  if (!data || typeof data !== "object") return { ok: false, error: "bad payload" };
  // Legacy notify posts ({ kind, summary }) carry no method — map them onto
  // notify.show so an older plugin copy keeps working against the new bridge.
  const isLegacy = typeof data.method !== "string";
  const method = isLegacy
    ? (typeof data.kind === "string" ? "notify.show" : "")
    : data.method;
  const params = (data.params && typeof data.params === "object") ? data.params : data;
  switch (method) {
    case "bridge.register": return rpcBridgeRegister(params);
    case "notify.show": return rpcNotifyShow(params, isLegacy);
    case "tray.setMenu": return rpcTraySetMenu(params);
    case "settings.get": return rpcSettingsGet(params);
    case "settings.set": return rpcSettingsSet(params);
    case "window.progress":
    case "window.flash":
    case "window.badge":
    case "window.overlay":
    case "window.alwaysOnTop":
    case "window.show":
    case "window.hide":
    case "window.minimize": return windowAction(method.slice("window.".length), params);
    case "float.window.create": return rpcFloatCreate(params);
    case "float.window.state": return rpcFloatState(params);
    case "float.window.move": return rpcFloatMove(params);
    case "float.window.close": return rpcFloatClose(params);
    case "float.window.closeAll": return rpcFloatCloseAll(params);
    case "float.window.menu": return rpcFloatMenu(params);
    default: return { ok: false, error: `unknown method: ${method || "(none)"}` };
  }
}

/** bridge.register: announce a plugin, its event port, and event subscriptions. */
function rpcBridgeRegister(params) {
  const plugin = typeof params.plugin === "string" ? params.plugin : "";
  const eventPort = Number(params.eventPort);
  if (!PLUGIN_NAME_RE.test(plugin)) return { ok: false, error: "invalid plugin name" };
  if (!Number.isInteger(eventPort) || eventPort < 1 || eventPort > 65535) {
    return { ok: false, error: "invalid eventPort" };
  }
  // Optional subscription to shell events (phase-2 event bus); unknown names
  // are silently dropped so a plugin built for a newer shell still registers.
  const events = Array.isArray(params.events)
    ? params.events.filter((e) => SHELL_EVENTS.indexOf(e) >= 0)
    : [];
  bridgePlugins.set(plugin, { eventPort, events });
  log(`bridge: plugin "${plugin}" registered (event port ${eventPort}${events.length ? `, subscribed: ${events.join(", ")}` : ""})`);
  // `capabilities` lets plugins feature-detect optional bridge surfaces
  // cleanly instead of probing each method and eating ok:false responses.
  return { ok: true, events, capabilities: ["float.window"] };
}

/** notify.show: raise a native notification (toggle + focus gates inside). */
function rpcNotifyShow(params, isLegacy) {
  // `force: true` bypasses ONLY the focus-suppression gate — reserved for
  // responses to explicit user actions (e.g. clicking a contributed tray
  // item, where the window may regain focus before the popup posts).
  notifyTaskEvent(params, !isLegacy, params.force === true);
  return { ok: true };
}

/** tray.setMenu: replace one plugin's tray-menu section ([] clears it). */
function rpcTraySetMenu(params) {
  const plugin = typeof params.plugin === "string" ? params.plugin : "";
  if (!PLUGIN_NAME_RE.test(plugin)) return { ok: false, error: "invalid plugin name" };
  if (!bridgePlugins.has(plugin)) {
    return { ok: false, error: "plugin not registered (call bridge.register first)" };
  }
  const raw = Array.isArray(params.items) ? params.items : [];
  const items = [];
  for (const entry of raw.slice(0, MAX_TRAY_ITEMS_PER_PLUGIN)) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const label = typeof entry.label === "string" ? entry.label : "";
    if (!id || !label) continue;
    items.push({ id: id.slice(0, 64), label: label.slice(0, 80), enabled: entry.enabled !== false });
  }
  if (items.length) trayContribs.set(plugin, items);
  else trayContribs.delete(plugin);
  log(`bridge: plugin "${plugin}" tray menu -> ${items.length} item(s)`);
  rebuildTrayMenu();
  return { ok: true, count: items.length };
}

/** Post a shell -> plugin event to the plugin's registered reverse channel. */
function postBridgeEvent(plugin, payload) {
  const entry = bridgePlugins.get(plugin);
  if (!entry || !notifyToken) {
    log(`bridge event to "${plugin}" dropped: plugin not registered`);
    return;
  }
  try {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: "127.0.0.1",
      port: entry.eventPort,
      path: "/",
      method: "POST",
      headers: {
        "content-type": "application/json",
        // The reverse channel authenticates with the same per-launch token —
        // the plugin's event server rejects posts without it.
        "x-dsh-notify-token": notifyToken,
        "content-length": Buffer.byteLength(body)
      }
    }, (res) => { res.resume(); });
    req.on("error", (err) => { log(`bridge event to "${plugin}" failed: ${err.message}`); });
    req.end(body);
  } catch (err) {
    log(`bridge event to "${plugin}" threw: ${err && err.message}`);
  }
}

/**
 * Drop every plugin registration/contribution. Called when a NEW core
 * generation spawns (its plugins re-register after boot) and when the current
 * core died for good — stale tray items would otherwise keep pointing at a
 * dead reverse-channel port and fail silently on click.
 */
function resetBridgeContributions() {
  closeAllFloatWindows();
  if (!bridgePlugins.size && !trayContribs.size && !floatWindows.size) return;
  bridgePlugins.clear();
  trayContribs.clear();
  rebuildTrayMenu();
}

// ---- 浮窗（float.window.* RPC：桌面宠物等二级悬浮窗口） ----------------------
// Plugins may create SMALL always-on-top auxiliary windows (desktop pets,
// mini status tiles). The window is SHELL-owned — created and destroyed by
// this process, tied to the plugin's core generation (resetBridgeContributions
// closes them, so a dead core never leaves an orphan pet on screen). Content
// is provided by the plugin: inline `html` (light mode, relay-based) or a
// `url` on the plugin's own 127.0.0.1 server (rich mode, its own transport).
// Downstream state: float.window.state, REPLACE-LATEST semantics (cached and
// replayed on did-finish-load). Upstream interaction: the page calls
// __dshFloat.send(data) → reverse channel float.window.input — the same
// envelope as tray.click. Windows are never focusable, never in the taskbar.
// Full design: designs/float-window.md.
const FLOAT_WINDOWS_PER_PLUGIN = 3;
const FLOAT_WINDOWS_GLOBAL = 6;
const FLOAT_STATE_MAX_CHARS = 2500; // serialized float.window.state budget
const FLOAT_HTML_MAX_CHARS = 256 * 1024;
const FLOAT_INPUT_MAX_CHARS = 2000; // page -> plugin per-message budget
const FLOAT_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/;
const floatWindows = new Map(); // id -> { id, plugin, win, state }
const floatIdsByPlugin = new Map(); // plugin -> Set<id>
const floatIdBySender = new Map(); // webContents.id -> id
let floatSeq = 0;

/** One plugin's float window, or null when absent / not owned by `plugin`. */
function floatOwned(plugin, id) {
  if (!id) return null;
  const entry = floatWindows.get(id);
  return entry && entry.plugin === plugin ? entry : null;
}

/** Destroy one float window and scrub every bookkeeping map. Idempotent. */
function destroyFloatWindow(id, reason) {
  const entry = floatWindows.get(id);
  if (!entry) return;
  floatWindows.delete(id);
  try { floatIdBySender.delete(entry.win.webContents.id); } catch { /* gone */ }
  const ids = floatIdsByPlugin.get(entry.plugin);
  if (ids) { ids.delete(id); if (!ids.size) floatIdsByPlugin.delete(entry.plugin); }
  try { entry.win.destroy(); } catch { /* already destroyed */ }
  // `reason` set → the owner learns about it (crash / OS close / load fail);
  // explicit float.window.close stays silent (the plugin asked for it).
  if (reason) postBridgeEvent(entry.plugin, { event: "float.window.closed", data: { id, reason } });
}

/** Destroy ALL float windows — core resets, kill-switch off, real quit. */
function closeAllFloatWindows() {
  if (!floatWindows.size) return;
  for (const id of [...floatWindows.keys()]) destroyFloatWindow(id);
}

/** Re-assert HWND_TOPMOST for every live float window.
 * Windows demotes never-activated NOACTIVATE topmost windows into the normal
 * z-band while KEEPING the WS_EX_TOPMOST style bit (observed live: pet window
 * listed below ordinary windows in the z-order chain, so any window could
 * cover it). Electron's setAlwaysOnTop re-issues SetWindowPos(HWND_TOPMOST)
 * on every call, so a slow watchdog climbs the window back into the topmost
 * band. */
const floatTopmostWatchdog = setInterval(() => {
  if (!floatWindows.size) return;
  for (const entry of floatWindows.values()) {
    try {
      if (!entry.win.isDestroyed()) entry.win.setAlwaysOnTop(true, "floating");
    } catch { /* gone */ }
  }
}, 2500);
if (floatTopmostWatchdog.unref) floatTopmostWatchdog.unref();

/** Clamp a window's top-left into the nearest display's work area. */
function clampFloatPoint(x, y, width, height) {
  let best = null, bestDist = Infinity;
  for (const d of screen.getAllDisplays()) {
    const a = d.workArea;
    const cx = Math.min(Math.max(x, a.x), Math.max(a.x, a.x + a.width - width));
    const cy = Math.min(Math.max(y, a.y), Math.max(a.y, a.y + a.height - height));
    const dist = Math.abs(cx - x) + Math.abs(cy - y);
    if (dist < bestDist) { bestDist = dist; best = { x: cx, y: cy }; }
  }
  return best || { x, y };
}

function rpcFloatCreate(params) {
  const plugin = typeof params.plugin === "string" ? params.plugin : "";
  if (!PLUGIN_NAME_RE.test(plugin)) return { ok: false, error: "invalid plugin name" };
  if (!bridgePlugins.has(plugin)) return { ok: false, error: "plugin not registered (call bridge.register first)" };
  if (readSettings().allowFloatWindows === false) return { ok: false, error: "float windows disabled" };
  const mine = floatIdsByPlugin.get(plugin);
  if ((mine && mine.size >= FLOAT_WINDOWS_PER_PLUGIN) || floatWindows.size >= FLOAT_WINDOWS_GLOBAL) {
    return { ok: false, error: "too many float windows" };
  }
  const hasHtml = typeof params.html === "string" && params.html.length > 0;
  const hasUrl = typeof params.url === "string" && params.url.length > 0;
  if (hasHtml === hasUrl) return { ok: false, error: "provide exactly one of html | url" };
  if (hasHtml && params.html.length > FLOAT_HTML_MAX_CHARS) return { ok: false, error: "html too long" };
  if (hasUrl && !FLOAT_URL_RE.test(params.url)) {
    return { ok: false, error: "url must be http://127.0.0.1:<port>/... (localhost allowed)" };
  }
  const clampDim = (v, dflt) => (Number.isInteger(v) ? Math.min(800, Math.max(16, v)) : dflt);
  const width = clampDim(params.width, 160);
  const height = clampDim(params.height, 160);
  const transparent = params.transparent !== false;
  const clickThrough = params.clickThrough === true;

  // Default anchor: bottom-right of the primary work area, 24px margins.
  const work = screen.getPrimaryDisplay().workArea;
  const reqX = Number.isInteger(params.x) ? params.x : work.x + work.width - width - 24;
  const reqY = Number.isInteger(params.y) ? params.y : work.y + work.height - height - 24;
  const pos = clampFloatPoint(reqX, reqY, width, height);

  let win;
  try {
    win = new BrowserWindow({
      width, height, x: pos.x, y: pos.y,
      frame: false, transparent, resizable: false, movable: true,
      minimizable: false, maximizable: false, fullscreenable: false,
      alwaysOnTop: true, skipTaskbar: true, focusable: false,
      thickFrame: false, // transparent windows keep square-corner artifacts away
      roundedCorners: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "float-preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
  } catch (err) {
    return { ok: false, error: `create failed: ${err && err.message}` };
  }
  win.setAlwaysOnTop(true, "floating"); // "floating" level: above normal, below fullscreen
  try { win.setIgnoreMouseEvents(clickThrough, { forward: true }); } catch { /* unsupported platform */ }

  const id = `f-${++floatSeq}`;
  const entry = { id, plugin, win, state: undefined };
  floatWindows.set(id, entry);
  if (!floatIdsByPlugin.has(plugin)) floatIdsByPlugin.set(plugin, new Set());
  floatIdsByPlugin.get(plugin).add(id);
  try { floatIdBySender.set(win.webContents.id, id); } catch { /* gone */ }

  win.webContents.on("did-finish-load", () => {
    // Replace-latest: replay the newest state once the page can hear us.
    const cur = floatWindows.get(id);
    if (cur && cur.state !== undefined) {
      try { cur.win.webContents.send("dsh-float:state", cur.state); } catch { /* gone */ }
    }
  });
  win.webContents.on("render-process-gone", () => destroyFloatWindow(id, "crash"));
  win.on("closed", () => destroyFloatWindow(id, "closed"));

  const load = hasHtml
    ? win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(params.html))
    : win.loadURL(params.url);
  load.catch((err) => {
    log(`float window ${id} load failed: ${err && err.message}`);
    destroyFloatWindow(id, "load-failed");
  });
  win.showInactive(); // never steal focus, by construction
  log(`bridge: plugin "${plugin}" float window ${id} created (${width}x${height} @ ${pos.x},${pos.y}${clickThrough ? ", click-through" : ""})`);
  return { ok: true, id, x: pos.x, y: pos.y, width, height };
}

function rpcFloatState(params) {
  const entry = floatOwned(typeof params.plugin === "string" ? params.plugin : "", typeof params.id === "string" ? params.id : "");
  if (!entry) return { ok: false, error: "unknown float window" };
  if (params.state === undefined || params.state === null) return { ok: false, error: "missing state" };
  let serialized;
  try { serialized = JSON.stringify(params.state); } catch { return { ok: false, error: "state must be JSON-serializable" }; }
  if (!serialized || serialized.length > FLOAT_STATE_MAX_CHARS) return { ok: false, error: "state too large" };
  entry.state = params.state;
  try { entry.win.webContents.send("dsh-float:state", params.state); } catch { /* gone */ }
  return { ok: true };
}

function rpcFloatMove(params) {
  const entry = floatOwned(typeof params.plugin === "string" ? params.plugin : "", typeof params.id === "string" ? params.id : "");
  if (!entry) return { ok: false, error: "unknown float window" };
  if (!Number.isInteger(params.x) || !Number.isInteger(params.y)) return { ok: false, error: "x/y must be integers" };
  const size = entry.win.getSize();
  const pos = clampFloatPoint(params.x, params.y, size[0], size[1]);
  entry.win.setPosition(pos.x, pos.y);
  return { ok: true, x: pos.x, y: pos.y };
}

function rpcFloatClose(params) {
  const entry = floatOwned(typeof params.plugin === "string" ? params.plugin : "", typeof params.id === "string" ? params.id : "");
  if (!entry) return { ok: false, error: "unknown float window" };
  destroyFloatWindow(entry.id); // silent: the owner issued this close itself
  return { ok: true };
}

function rpcFloatCloseAll(params) {
  const plugin = typeof params.plugin === "string" ? params.plugin : "";
  if (!PLUGIN_NAME_RE.test(plugin)) return { ok: false, error: "invalid plugin name" };
  const ids = floatIdsByPlugin.get(plugin);
  if (ids) for (const id of [...ids]) destroyFloatWindow(id);
  return { ok: true };
}

// Float page -> plugin interactions (clicks etc.). The sender's webContents
// identity is the auth: only windows WE created sit behind this channel.
ipcMain.on("dsh-float:input", (event, data) => {
  const id = floatIdBySender.get(event.sender.id);
  if (!id) return;
  const entry = floatWindows.get(id);
  if (!entry) return;
  try { JSON.stringify(data === undefined ? null : data); } catch { return; }
  if (data !== undefined && JSON.stringify(data).length > FLOAT_INPUT_MAX_CHARS) return;
  postBridgeEvent(entry.plugin, { event: "float.window.input", data: { id, data: data === undefined ? null : data } });
});

// Preload-implemented dragging: the float page forwards mouse-move deltas
// while the left button is held (float-preload.js), we translate the window.
// This replaces `-webkit-app-region: drag`, which on Windows swallows right
// clicks into the SYSTEM window menu — the proxy keeps the whole surface
// interactive (right-click menu + dblclick everywhere, drag anywhere).
ipcMain.on("dsh-float:drag", (event, delta) => {
  const id = floatIdBySender.get(event.sender.id);
  if (!id) return;
  const entry = floatWindows.get(id);
  if (!entry || !entry.win || entry.win.isDestroyed()) return;
  if (!delta || !Number.isFinite(delta.dx) || !Number.isFinite(delta.dy)) return;
  const pos = entry.win.getPosition();
  const size = entry.win.getSize();
  const next = clampFloatPoint(pos[0] + Math.round(delta.dx), pos[1] + Math.round(delta.dy), size[0], size[1]);
  entry.win.setPosition(next.x, next.y);
});

// Right-click on a float window → pop the plugin's declared menu (see
// rpcFloatMenu) at the cursor; item clicks go back as float.window.menu.click.
ipcMain.on("dsh-float:ctxmenu", (event) => {
  const id = floatIdBySender.get(event.sender.id);
  if (!id) return;
  const entry = floatWindows.get(id);
  if (!entry || !entry.win || entry.win.isDestroyed()) return;
  const items = entry.menu || [];
  if (!items.length) return;
  const template = items.map((it) => it.type === "separator"
    ? { type: "separator" }
    : {
        label: it.label,
        enabled: it.enabled !== false,
        click: () => postBridgeEvent(entry.plugin, { event: "float.window.menu.click", data: { id: entry.id, itemId: it.id } })
      });
  try { Menu.buildFromTemplate(template).popup({ window: entry.win }); } catch (err) {
    log(`float window ${id} menu popup failed: ${err && err.message}`);
  }
});

/**
 * float.window.menu: declare the right-click menu for one float window
 * (declarative, like tray.setMenu: [] clears). Item clicks are delivered to
 * the plugin's eventPort as { event: "float.window.menu.click", data: { id,
 * itemId } }.
 */
function rpcFloatMenu(params) {
  const plugin = typeof params.plugin === "string" ? params.plugin : "";
  const entry = floatOwned(plugin, typeof params.id === "string" ? params.id : "");
  if (!entry) return { ok: false, error: "unknown float window" };
  const raw = Array.isArray(params.items) ? params.items : [];
  const items = [];
  for (const it of raw.slice(0, MAX_TRAY_ITEMS_PER_PLUGIN)) {
    if (!it || typeof it !== "object") continue;
    if (it.type === "separator") { items.push({ type: "separator" }); continue; }
    const id = typeof it.id === "string" ? it.id : "";
    const label = typeof it.label === "string" ? it.label : "";
    if (!id || !label) continue;
    items.push({ id: id.slice(0, 64), label: label.slice(0, 80), enabled: it.enabled !== false });
  }
  entry.menu = items;
  return { ok: true, count: items.filter((it) => it.type !== "separator").length };
}

// ---- 壳事件总线 + 窗口/任务栏能力 + 设置 RPC（phase-2 扩展点） ----------------
// emitShellEvent fans a shell event out to both consumers: the renderer (the
// `dsh:shell-event` channel, for client plugins via dshDesktop.onShellEvent)
// and every registered host plugin that subscribed to the event name through
// bridge.register's `events` list (delivered over the reverse channel as
// `{ event, data }`, same envelope as tray.click).
const SHELL_EVENTS = ["window.visibility", "core.lifecycle"];

function emitShellEvent(event, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send("dsh:shell-event", { event, data: data || {} }); } catch { /* page not ready */ }
  }
  for (const [plugin, entry] of bridgePlugins) {
    if (entry.events && entry.events.indexOf(event) >= 0) {
      postBridgeEvent(plugin, { event, data: data || {} });
    }
  }
}

/** Current window visibility snapshot, sent as window.visibility's payload. */
function windowVisibilityData() {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  return {
    visible: win ? win.isVisible() : false,
    focused: win ? win.isFocused() : false,
    minimized: win ? win.isMinimized() : false
  };
}

const WINDOW_ACTIONS = ["progress", "flash", "badge", "overlay", "alwaysOnTop", "show", "hide", "minimize"];

/**
 * One window/taskbar capability, shared by the RPC bridge (`window.*` methods,
 * host plugins) and the `dsh:windowAction` IPC (client plugins). Every action
 * is validated; actions needing a window fail cleanly while it is destroyed.
 */
function windowAction(action, params) {
  if (WINDOW_ACTIONS.indexOf(action) < 0) return { ok: false, error: `unknown window action: ${action}` };
  const p = params && typeof params === "object" ? params : {};
  // One compact log line per call — these are invisible-by-nature effects, so
  // the persistent log is the only way to answer "did my flash/progress fire?"
  // (never log overlay's dataUrl payload itself).
  const summary = action === "progress" ? `value=${p.value}`
    : (action === "flash" || action === "alwaysOnTop") ? `flag=${p.flag !== false}`
    : action === "badge" ? `text=${String(p.text ?? "").slice(0, 20)}`
    : action === "overlay" ? (p.dataUrl ? "set" : "clear")
    : "";
  log(`window action: ${action}${summary ? ` (${summary})` : ""}`);
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!win && action !== "badge") return { ok: false, error: "no window" };
  switch (action) {
    case "progress": {
      // Electron semantics: -1 clears, 0..1 determinate, >1 indeterminate.
      let v = Number(p.value);
      if (!Number.isFinite(v)) return { ok: false, error: "value must be a number (-1 clears, 0..1, >1 indeterminate)" };
      v = Math.max(-1, Math.min(2, v));
      win.setProgressBar(v);
      return { ok: true };
    }
    case "flash": {
      const flag = p.flag !== false;
      win.flashFrame(flag);
      // Attention flashing normally stops on focus; guarantee it so a
      // forgotten flash:true cannot blink the taskbar button forever.
      if (flag) win.once("focus", () => { try { win.flashFrame(false); } catch { /* gone */ } });
      return { ok: true };
    }
    case "badge": {
      // macOS dock badge / Linux launcher count; a no-op on Windows.
      const text = String(p.text == null ? "" : p.text).slice(0, 20);
      if (process.platform === "darwin" && app.dock) app.dock.setBadge(text);
      else if (process.platform === "linux") {
        const n = parseInt(text, 10);
        app.setBadgeCount(Number.isFinite(n) ? Math.max(0, n) : 0);
      }
      return { ok: true };
    }
    case "overlay": {
      // Windows taskbar overlay icon (base64 png/jpeg data URL; empty clears).
      const dataUrl = typeof p.dataUrl === "string" ? p.dataUrl : "";
      const description = typeof p.description === "string" ? p.description.slice(0, 120) : "";
      if (!dataUrl) { win.setOverlayIcon(null, ""); return { ok: true }; }
      if (dataUrl.length > 32768 || !/^data:image\/(png|jpeg);base64,/.test(dataUrl)) {
        return { ok: false, error: "dataUrl must be a base64 png/jpeg data URL (<=32KB)" };
      }
      const img = nativeImage.createFromDataURL(dataUrl);
      if (img.isEmpty()) return { ok: false, error: "invalid image data" };
      win.setOverlayIcon(img, description);
      return { ok: true };
    }
    case "alwaysOnTop":
      win.setAlwaysOnTop(p.flag === true);
      return { ok: true };
    case "show":
      showMainWindow();
      return { ok: true };
    case "minimize":
      win.minimize();
      return { ok: true };
    case "hide":
      // Prefer the tray — a hidden window without a tray icon is unreachable.
      if (tray) win.hide();
      else win.minimize();
      return { ok: true };
    default:
      return { ok: false, error: "unhandled" };
  }
}

/** settings.get: read one key or the whole bucket of a plugin's KV store. */
function rpcSettingsGet(params) {
  const plugin = typeof params.plugin === "string" ? params.plugin : "";
  if (!PLUGIN_NAME_RE.test(plugin)) return { ok: false, error: "invalid plugin name" };
  const bucket = pluginSettingsBucket(plugin);
  if (typeof params.key === "string") {
    const value = bucket[params.key];
    return { ok: true, value: value === undefined ? null : value };
  }
  return { ok: true, values: bucket };
}

/** settings.set: write/delete one key in a plugin's KV store. */
function rpcSettingsSet(params) {
  const plugin = typeof params.plugin === "string" ? params.plugin : "";
  const key = typeof params.key === "string" ? params.key : "";
  if (!PLUGIN_NAME_RE.test(plugin)) return { ok: false, error: "invalid plugin name" };
  return pluginSettingsSet(plugin, key, params.value === undefined ? null : params.value);
}

function notifyTaskEvent(data, generic, force) {
  if (!data || typeof data !== "object") return;
  const kind = typeof data.kind === "string" ? data.kind : "";
  let title = typeof data.title === "string" ? data.title : "";
  let body = typeof data.body === "string" ? data.body : "";
  if (!body && typeof data.summary === "string") body = data.summary;
  // Kind-tagged posts (the desktop plugin's task lifecycle events) get their
  // default title/body. Legacy unknown kinds stay dropped; the generic
  // notify.show API falls back to the app name so any plugin can notify.
  if (!title) {
    if (kind === "done") { title = "任务完成"; if (!body) body = "主任务已完成。"; }
    else if (kind === "error") { title = "任务失败"; if (!body) body = "Agent 运行出错。"; }
    else if (kind === "approval") { title = "需要确认"; if (!body) body = "有操作需要你批准。"; }
    else if (generic) title = APP_NAME;
    else return;
  }
  title = title.slice(0, 120);
  body = body.slice(0, 500);
  if (!readSettings().taskNotify) {
    log(`notify suppressed (任务通知 off): ${title} — ${body}`);
    return;
  }
  // When the desktop window is focused & on screen the user is already looking
  // at the app (DSH shows task state inline) — a native popup is just noise.
  // Notify only when the app is in the background / minimized / hidden.
  // `force` (explicit user action, e.g. clicking a contributed tray item)
  // bypasses this gate — but never the 任务通知 master toggle above.
  const foreground = mainWindow && !mainWindow.isDestroyed()
    && mainWindow.isVisible() && mainWindow.isFocused() && !mainWindow.isMinimized();
  if (foreground && !force) {
    log(`notify suppressed (window focused): ${title} — ${body}`);
    return;
  }
  log(`notify: ${title} — ${body}`);
  if (Notification.isSupported()) {
    new Notification({ title, body }).show();
  }
}

// ---- tray (常驻通知栏) -----------------------------------------------------
/**
 * Build the tray icon for the current platform. Windows/Linux use the colored
 * 64px tile. macOS menu bars are small (≈22px) and expect a monochrome
 * "template" image, so a full-color 64px tile renders far too large — use the
 * dedicated 16px template (black whale + alpha) with a 2x retina
 * representation, and mark it as a template so the system tints it to match
 * the current menu-bar appearance (light/dark).
 */
function buildTrayImage() {
  const iconPath = path.join(__dirname, "build", "tray-icon.png");
  if (process.platform !== "darwin") {
    return fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createEmpty();
  }
  const t16 = path.join(__dirname, "build", "tray-iconTemplate.png");
  const t32 = path.join(__dirname, "build", "tray-iconTemplate@2x.png");
  const image = fs.existsSync(t16)
    ? nativeImage.createFromPath(t16)
    : nativeImage.createEmpty();
  if (fs.existsSync(t32)) {
    image.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(t32) });
  }
  image.setTemplateImage(true);
  return image;
}

/** Create the system-tray icon with a right-click menu. Idempotent. */
function ensureTray() {
  if (tray) return;
  try {
    tray = new Tray(buildTrayImage());
    refreshTrayTooltip();
    rebuildTrayMenu();
    tray.on("click", () => showMainWindow());
  } catch (err) {
    // Some Linux desktop environments (e.g. stock GNOME) have no system tray.
    // Degrade gracefully: the close button then just quits as usual.
    log(`tray unavailable: ${err.message}`);
    tray = null;
  }
}

/** Update the tray tooltip with the current power-plan hint. Called from
 *  ensureTray() and refreshPowerPlan() so the bolt glyph + level appear the
 *  moment the plan flips. */
function refreshTrayTooltip() {
  if (!tray || tray.isDestroyed()) return;
  const { formatPowerHint } = require("./powerplan.js");
  tray.setToolTip(formatPowerHint(currentPowerPlan(), currentLocale()));
}

/**
 * Assemble the tray context menu: built-in entries (打开/退出) plus one
 * separated section per bridge plugin that contributed items via tray.setMenu
 * (registration order). Contributed item clicks route back to the plugin's
 * reverse channel as { event: "tray.click", id }. Rebuilt on every
 * tray.setMenu, on tray (re)creation, and when contributions reset.
 *
 * The built-in labels go through locales.js's `t()` so the tray follows the
 * system locale the splash uses (AGENTS §15). Plugin-contributed labels are
 * passed through untouched — those strings are authored by the plugin and
 * only the plugin knows how to translate them.
 */
/**
 * Accelerator for 「重启核心」 — the single definition that BOTH the app menu
 * (which registers it) and the tray menu (which only DISPLAYS it) read. Keep
 * it a function, not a constant literal duplicated at the two call sites.
 *
 *   Windows / Linux: `CmdOrCtrl+Alt+Shift+R`
 *   macOS:           `Control+Alt+Shift+R`  (⌃⌥⇧R)
 *
 * Both are three-modifier chords, which is the structural free slot: no
 * browser, OS, or DSH claim reaches that far. Everything shorter is taken,
 * and the shorter candidates are split across TWO worlds that a single scan
 * will not cover — the core tree and this file's own Menu template:
 *
 *   ⌘R    — `{ role: "reload" }`       in OUR OWN buildMenu() (视图 → 重新加载)
 *   ⌘⇧R   — `{ role: "forceReload" }`  in OUR OWN buildMenu() (视图 → 强制重新加载)
 *   ⌘⌥R   — DSH's right-sidebar refresh, which runs in the **web** runtime
 *            inside this shell (our preload exposes no `keyboard` bridge, so
 *            `runtime === "desktop"` would throw "Desktop keyboard bridge
 *            unavailable" — dsh-client-shortcuts/lib/client.js); its web
 *            variant defaults to `primary+alt+KeyR`.
 *
 * Why macOS gets Control rather than Command: the awkwardness of ⌘⌥⇧R was never
 * "three modifiers" — it is that ⌘ and ⇧ BOTH live under the right pinky, so the
 * chord forces a stacked or two-right-hand grip. ⌃ puts one key under each pinky
 * (⌃ left, ⇧ right) with ⌥ on the left thumb and R on the left index: same three
 * modifiers, no stacking. The spelling also matches Windows key-for-key.
 *
 * DSH's own rules back this up (dsh-client-shortcuts/lib/protocol.js): L200
 * returns null for `modifiers.length >= 3` on windows/macos, so no ≥3-modifier
 * chord is ever reserved; and the two-modifier families that ARE reserved on
 * macOS — ⌥ without ⌘ (accent dead-keys) and ⌃+⌘ (L221) — are both avoided here.
 *
 * v1.10.5 special-cased macOS to `⌘⇧R` on the strength of a scan that covered
 * only the DSH core's node_modules tree. It missed the first two rows above:
 * Electron `role` accelerators are registered natively in the app menu and are
 * invisible to DSH's `protocol.js`, so "no `primary+shift+KeyR` binding exists"
 * was true of the core and false of the shell — the two collided inside
 * buildMenu()'s own template. `scripts/test-shortcut-collisions.js` now enforces
 * that intersection check in CI; when changing this chord, change nothing else
 * until that script is green.
 */
function restartCoreAccelerator() {
  return process.platform === "darwin" ? "Control+Alt+Shift+R" : "CmdOrCtrl+Alt+Shift+R";
}

function rebuildTrayMenu() {
  if (!tray) return;
  const { t } = require("./locales.js");
  const locale = currentLocale();
  const template = [
    { label: t("tray.menu.open", locale, "打开鲸港"), click: () => showMainWindow() },
    {
      // Same restart chain as the app menu (restartCoreAccelerator()). The
      // accelerator is DISPLAY-ONLY in tray context menus (the working
      // registration lives in the app menu) — but Windows users have no
      // visible menu bar at all, so spelling the shortcut here is how they ever
      // discover it.
      label: t("tray.menu.restartCore", locale, "重启核心"),
      accelerator: restartCoreAccelerator(),
      click: () => { showMainWindow(); restartDSH(); }
    }
  ];
  for (const [plugin, items] of trayContribs) {
    if (!items.length) continue;
    template.push({ type: "separator" });
    for (const item of items) {
      template.push({
        label: item.label,
        enabled: item.enabled,
        click: () => postBridgeEvent(plugin, { event: "tray.click", id: item.id })
      });
    }
  }
  template.push({ type: "separator" });
  template.push({ label: t("tray.menu.quit", locale, "退出"), click: () => { isQuitting = true; app.quit(); } });
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function destroyTray() {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

/** Show (or recreate) the main window, e.g. after restoring from the tray. */
function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
}

/** Push the current shell/update state to the renderer (drives the sidebar badge + settings UI). */
function pushUpdateState() {
  const installed = readInstalledVersion();
  const settings = readSettings();
  const state = {
    installed: installed,
    latest: latestKnown,
    shellVersion: app.getVersion(),
    autoUpdate: settings.autoUpdate,
    closeToTray: settings.closeToTray,
    preventSleep: settings.preventSleep,
    taskNotify: settings.taskNotify,
    inheritTerminalProfile: settings.inheritTerminalProfile,
    allowFloatWindows: settings.allowFloatWindows,
    bundleMarket: settings.bundleMarket,
    // `dsh` CLI on PATH: the switch, where the shim lives, whether the
    // publication actually took effect, the last error (English, short)
    // and whether a system-wide `dsh` shadows ours.
    cliOnPath: settings.cliOnPath,
    cliShimDir: cliShimDir(),
    cliPathApplied: cliPathState.applied,
    cliPathError: cliPathState.error,
    cliPathShadowed: cliPathState.shadowed,
    cliPathSkipped: cliPathState.skipped,
    coreChannel: settings.coreChannel,
    powerSaveMode: settings.powerSaveMode,
    // Effective power plan (after applying the user mode against the current
    // battery state). The renderer only needs to know whether we are in
    // lowpower now, plus the human-readable level for the tooltip / hint
    // text — the underlying decidePowerPlan() lives in powerplan.js.
    powerPlan: currentPowerPlan(),
    // i18n locale (AGENTS §15). Every renderer-side string lookup goes
    // through locales.js's t() with this value; main-process strings
    // (tray menu, app menu, IPC messages) use the same source.
    locale: currentLocale(),
    // Prerelease-aware direction guard: a dist-tag rollback or a channel
    // switch back (alpha → latest) must not flag an OLDER core as updatable —
    // the old `latest !== installed` let auto-update silently downgrade.
    updateAvailable: Boolean(installed && latestKnown && isNewer(latestKnown, installed)),
    // 鲸港 self-update hint (sidebar badge): fed by the silent background
    // check and by manual 检查更新 in the settings page.
    shellUpdateAvailable: Boolean(shellUpdateInfo),
    shellLatestVersion: shellUpdateInfo ? shellUpdateInfo.version : null,
    // The ONE update task (see updateTask above): { kind, phase, percent,
    // done, error } while running or after a failure, null when idle. The
    // sidebar badge renders its status from this and refuses clicks — the
    // renderer never has to guess whether a download is already running.
    updateTask: updateTask ? Object.assign({}, updateTask) : null,
    // False = the local RPC bridge never came up (task notifications, tray
    // contributions and float windows are dead); the settings UI shows a hint.
    notifyBridgeOk: Boolean(notifyServer)
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("dsh:update-state", state);
  }
  return state;
}

/** True while an update task is actually running (a finished-but-failed task
 *  does not block a retry). */
function updateTaskBusy() {
  return Boolean(updateTask && !updateTask.done);
}

/**
 * Start / advance / finish the single update task, then push the state so the
 * sidebar badge and the settings pages follow it. Every entry point (core
 * install, shell self-update) goes through here — that is what makes "one
 * task at a time" a property of the main process instead of a promise the
 * renderer has to remember.
 *
 *   setUpdateTask("shell", "downloading", { percent })  — start / advance
 *   setUpdateTask(null, null, { error })                — failed (retryable)
 *   setUpdateTask(null)                                 — finished OK
 *
 * Progress-only advances are throttled to UPDATE_TASK_PUSH_MS: a download
 * fires dozens of chunks per second and each push re-reads settings + the
 * installed version. Phase changes and the terminal states always push.
 */
function setUpdateTask(kind, phase, opts) {
  const o = opts || {};
  if (kind === null) {
    if (!o.error) {
      updateTask = null;
      updateTaskPushAt = 0;
      pushUpdateState();
      return;
    }
    // Keep the kind of the task that failed so the badge knows which label
    // (core vs 鲸港) to show next to 「重试」.
    updateTask = {
      kind: (updateTask && updateTask.kind) || o.kind || "core",
      phase: (updateTask && updateTask.phase) || "failed",
      percent: (updateTask && updateTask.percent) || null,
      done: true,
      error: String(o.error)
    };
    updateTaskPushAt = 0;
    pushUpdateState();
    return;
  }
  const phaseChanged = !updateTask || updateTask.phase !== phase || updateTask.kind !== kind;
  updateTask = {
    kind,
    phase,
    percent: typeof o.percent === "number" ? o.percent : null,
    done: false,
    error: null
  };
  const now = Date.now();
  if (phaseChanged || o.force === true || now - updateTaskPushAt >= UPDATE_TASK_PUSH_MS) {
    updateTaskPushAt = now;
    pushUpdateState();
  }
}

/** Split "@deepseek-ai/dsh@latest" → { name: "@deepseek-ai/dsh", tag: "latest" }. */
function parseSpec(spec) {
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    const at = slash === -1 ? -1 : spec.indexOf("@", slash);
    return at === -1
      ? { name: spec, tag: "latest" }
      : { name: spec.slice(0, at), tag: spec.slice(at + 1) || "latest" };
  }
  const at = spec.indexOf("@");
  return at === -1
    ? { name: spec, tag: "latest" }
    : { name: spec.slice(0, at), tag: spec.slice(at + 1) || "latest" };
}

/**
 * Query the latest published version with ONE cheap HTTPS GET to
 * <registry>/<name>/<tag> — no node/npm spawn at all (the old `npm view`
 * subprocess cost ~1 s of startup alone, and bundled pnpm has no `view`).
 * cb(latestOrNull); any failure (offline, registry down, non-200) → null,
 * which just skips the passive update check.
 */
function queryLatest(cb) {
  const { name, tag } = parseSpec(coreSpec());
  const reg = resolveNpmRegistry().replace(/\/+$/, "");
  const url = `${reg}/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`;
  const transport = url.startsWith("https:") ? https : http;
  try {
    const req = transport.get(url, { headers: { Accept: "application/json" } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); cb(null); return; }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        let v = null;
        try {
          const parsed = JSON.parse(body);
          if (typeof parsed.version === "string") v = parsed.version;
        } catch { /* malformed body */ }
        latestKnown = v;
        cb(v);
      });
    });
    req.setTimeout(15000, () => { req.destroy(); cb(null); });
    req.on("error", () => cb(null));
  } catch {
    cb(null);
  }
}

/**
 * Update DSH safely. Because the installer replaces files under the running
 * DSH's own directory (EPERM/EBUSY on Windows — which used to crash the core
 * mid-update), we FIRST stop the DSH process, then install, then start the
 * new version.
 * cb(updated) — true when the new core was installed and is restarting.
 */
// ---- update safety: park the old tree, smoke-boot the new one --------------

/** Directory that briefly holds the PREVIOUS managed install during an update.
 *  Same volume as dshDir(), so the rename is a metadata op, not a copy. */
function parkedDshDir() {
  return dshDir() + ".prev";
}

/**
 * Move the current managed install aside so the update installs into a FRESH
 * directory (also sidesteps the stale-state reuse that mixed version lines on
 * 2026-09-04). This is the rollback guarantee: if the new tree fails to
 * install or fails its smoke boot, restoring the old one is a single rename —
 * no network, no reinstall, no user-visible state beyond the restart itself.
 * Returns true when the park happened.
 */
function parkManagedDirForUpdate() {
  const prev = parkedDshDir();
  // A leftover dsh.prev from an interrupted update must go — but its removal
  // failing (AV holding it) blocks the rename below, so say WHY instead of
  // masking it as a generic park failure.
  try {
    fs.rmSync(prev, { recursive: true, force: true });
  } catch (err) {
    log(`update: leftover dsh.prev cleanup failed: ${err.message}`);
    if (fs.existsSync(prev)) {
      log("update: dsh.prev still present — cannot park, installing in place");
      return false;
    }
  }
  if (!fs.existsSync(dshDir())) return false; // first install — nothing to park
  // Retried with backoff: handles can lag the kill even past the death wait
  // (AV/indexer, sandbox runner teardown). 2026-09-12 a single-shot rename
  // EPERM'd against the dying core, degraded to an in-place install, and the
  // failed npm install over the purged-in-place tree left no install AND no
  // rollback anchor — a bricked app. Losing the anchor is the worst outcome;
  // a few seconds of retries are cheap insurance.
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      fs.renameSync(dshDir(), prev);
      log("update: parked current install at dsh.prev (rollback anchor)");
      return true;
    } catch (err) {
      if (attempt < 4) {
        const wait = 700 * attempt;
        log(`update: park rename busy (${err.code || err.message}) — retry ${attempt}/3 in ${wait}ms`);
        syncSleep(wait);
      } else {
        // Rare (handles held well past death). Fall back to the historical
        // in-place install; the purge verification and pnpm fallback still
        // guard the tree, and the smoke boot guards the commit.
        log(`update: could not park managed dir (${err.message}) — installing in place`);
      }
    }
  }
  return false;
}

/** Swap the parked previous install back in. Returns true when restored.
 *
 *  NEVER rmSync the target before renaming onto it: a freshly "deleted" tree
 *  stays delete-pending on Windows for a while (AV / system handles keep
 *  share-delete handles open), the name lingers in the namespace, and rename
 *  onto it EPERMs — measured 3/3 failures (retries at 1.5s/3s included) in the
 *  update e2e, followed by the shell respawn-ing a core from the vaporized
 *  tree. Instead: rename the broken tree ASIDE (rename works on live trees —
 *  the park itself proves it), rename the old tree in, delete the strays
 *  asynchronously. Retried with backoff for anything that still races. */
function restoreParkedManagedDir() {
  const prev = parkedDshDir();
  if (!fs.existsSync(prev)) return false;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const side = dshDir() + ".broken-" + Date.now();
    let movedAside = false;
    try {
      if (fs.existsSync(dshDir())) {
        fs.renameSync(dshDir(), side);
        movedAside = true;
      }
      try {
        fs.renameSync(prev, dshDir());
      } catch (err) {
        // Keep the state coherent for the next attempt: put the broken tree
        // back where resolveDSHBin expects it.
        if (movedAside) { try { fs.renameSync(side, dshDir()); } catch { /* ignore */ } }
        throw err;
      }
      log("update: restored previous install from dsh.prev");
      if (movedAside) fs.rm(side, { recursive: true, force: true }, () => { /* best effort */ });
      return true;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        const wait = attempt * 2000;
        log(`update rollback: rename busy (${err.code || err.message}) — retry ${attempt}/2 in ${wait}ms`);
        syncSleep(wait);
      }
    }
  }
  log(`update: FAILED to restore parked install: ${lastErr ? lastErr.message : "unknown"}`);
  return false;
}

/** Synchronous sleep for the main process — only used where the update flow
 *  must not proceed until the filesystem has settled (no UI interactivity is
 *  expected mid-update; the splash is static). */
function syncSleep(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

/** Drop the parked tree after a successful update (async — up to a few seconds
 *  of unlinking, must not block the restart chain). */
function discardParkedManagedDir() {
  const prev = parkedDshDir();
  fs.rm(prev, { recursive: true, force: true }, () => { /* best effort */ });
}

/** Kill a spawned process tree without touching any shell lifecycle state.
 *  done() fires once the kill was REQUESTED and given a moment to propagate —
 *  callers do filesystem surgery on the tree afterwards and must not race the
 *  dying process's releasing handles. */
function killTree(child, done) {
  let settled = false;
  const finish = () => { if (!settled) { settled = true; if (done) done(); } };
  try {
    const pid = child && child.pid;
    if (!pid || child.exitCode !== null || child.signalCode) { finish(); return; }
    if (process.platform === "win32") {
      taskkillTreeWin(pid, 5000, finish, { unrefTimeout: true });
    } else {
      child.once("close", finish);
      child.kill("SIGKILL");
      setTimeout(finish, 3000).unref();
    }
  } catch { finish(); }
}

/**
 * Headless boot check for a freshly installed core: spawn it exactly like
 * doSpawn does (same runtime, --expose-internals, launcher-flag ordering) on
 * a scratch port and a THROWAWAY home, and wait until it serves HTTP <400,
 * exits, or the deadline passes. The throwaway home is deliberate: the failure
 * class this guards (tree-internal import errors — the 2026-09-04 mixed-version
 * incident) reproduces on a fresh profile, while letting the NEW core boot the
 * REAL profile would migrate it forward and poison the very rollback this
 * smoke feeds. Passes when the core serves HTTP before the deadline; any
 * earlier exit or the deadline itself is a failure. The probe child is fully
 * isolated from shell state (no dshProc / spawnSerial / logTail / watchdog)
 * and is killed and given time to release its files before cb fires.
 * cb({ ok, detail }) — detail is a short output tail for panels/notifications.
 */
function smokeBootDSH(cb) {
  const found = resolveDSHBin();
  if (!found) { cb({ ok: false, detail: "更新后找不到 DSH 安装" }); return; }
  const runtime = dshRuntime();
  if (!runtimeSupportsDsh(runtime)) {
    cb({ ok: false, detail: `运行时版本过低（Node ${process.versions.node}，核心要求 ≥22.15）` });
    return;
  }
  const smokeHome = path.join(app.getPath("userData"), "smoke-home-" + Date.now());
  try { fs.mkdirSync(smokeHome, { recursive: true }); } catch { /* ignore */ }
  // Scratch port: take a free one from the OS and release it immediately.
  const scratch = net.createServer();
  scratch.once("error", () => cb({ ok: false, detail: "无可用临时端口" }));
  scratch.once("listening", () => {
    const port = scratch.address().port;
    scratch.close(() => runSmoke(port));
  });
  scratch.listen(0, "127.0.0.1");

  function runSmoke(port) {
    const { bin, base } = found;
    const noOpenArgs = supportsNoOpen(base) ? ["--no-open"] : [];
    const args = ["--expose-internals", bin, "--profile", "web", "--port", String(port), ...noOpenArgs];
    const env = childEnv();
    if (runtime.runAsNode) env.ELECTRON_RUN_AS_NODE = "1";
    // The port comes from argv; a shell-level DSH_DESKTOP_PORT (dev isolation
    // or a user's global env) must not reach the core — measured in the e2e
    // update run: the smoke child honored the inherited env port while the
    // probe watched the argv port, reading as a 90s "timeout".
    delete env.DSH_DESKTOP_PORT;
    env.DSH_HOME = smokeHome;
    log(`smoke boot: ${runtime.command} ${args.join(" ")} (throwaway home)`);
    const child = spawn(runtime.command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const lines = [];
    let printedUrl = null;
    let settled = false;
    const finish = (ok, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child, () => {
        // The tree is dead — drop the throwaway home and let handles settle.
        fs.rm(smokeHome, { recursive: true, force: true }, () => { /* best effort */ });
        setTimeout(() => {
          log(`smoke boot ${ok ? "PASSED" : "FAILED"}${why ? ` — ${why}` : ""}`);
          if (!ok && lines.length) log(`smoke boot output tail:\n${lines.slice(-15).join("\n")}`);
          const detail = ((why ? why + "\n" : "") + lines.slice(-12).join("\n")).slice(-1500);
          cb({ ok, detail });
        }, 500);
      });
    };
    const timer = setTimeout(() => {
      finish(false, `冒烟启动超时（${Math.round(SMOKE_BOOT_TIMEOUT_MS / 1000)}s 内未在临时端口上就绪）`);
    }, SMOKE_BOOT_TIMEOUT_MS);
    const feed = createLineFeeder((line) => {
      lines.push(line);
      // Core ≥0.1.2-rc.1 gates the web server on an auth token: the URL it
      // prints carries `?token=…`, and a token-less GET / no longer answers
      // <400 — probing the bare port therefore reads as "never ready" even
      // though the core is up (measured in the update e2e). Poll the URL the
      // core itself printed, exactly like handleLine feeds the real flow.
      const u = extractDshUrl(line);
      if (u && u.includes(`:${port}`)) printedUrl = u;
    });
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("error", (err) => finish(false, `冒烟启动进程错误：${err.message}`));
    child.on("exit", (code) => finish(false, `更新后的核心在启动阶段即退出（code=${code ?? "null"}）`));
    // Success signal = HTTP ready on the scratch port, polled at the URL the
    // core printed (token included — see feed()). The deadline timer above is
    // the backstop; settled makes whichever fires first win.
    const bareUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + SMOKE_BOOT_TIMEOUT_MS;
    const poll = () => {
      if (settled) return;
      const req = http.get(printedUrl || bareUrl, (res) => {
        res.resume();
        if (res.statusCode !== undefined && res.statusCode < 400) finish(true, "");
        else pollLater();
      });
      req.setTimeout(2500, () => { req.destroy(); pollLater(); });
      req.on("error", pollLater);
    };
    const pollLater = () => {
      if (!settled && Date.now() < deadline) setTimeout(poll, 500);
    };
    poll();
  }
}

function updateDSH(cb) {
  // ONE update task, app-wide: a core install already running (including the
  // first-boot install) or a 鲸港 self-update in flight blocks a second one.
  // The caller learns why through the shared `updateTask` state, not a silent
  // false — see setUpdateTask / the busy branch of dsh:installUpdate.
  if (installInProgress || updateTaskBusy()) {
    log("update: refused, another update task is already running");
    cb(false);
    return;
  }
  installInProgress = true;
  isUpdating = true; // DSH's deliberate shutdown during update is not a crash
  setUpdateTask("core", "stopping", { force: true });
  log("stopping DSH for safe update");
  sendStatus("正在停止核心以安全更新…");
  killDSH(() => {
    dshUrl = null;
    clearWatchdog();
    loadSplashPage();
    const prevVersion = readInstalledVersion();
    // Park the working tree FIRST: the update then installs into a fresh
    // directory and the old version stays one rename away no matter what the
    // installer or the new tree does (see parkManagedDirForUpdate).
    updateParkedTree = parkManagedDirForUpdate();
    sendStatus("正在检测可用的 npm 镜像源…");
    // Probe the registries first (like the first-install path) so the update
    // does not silently hang on an unreachable registry/CDN.
    probeFastestRegistry((registry) => {
      currentRegistry = registry;
      log(`update: using registry ${registry}`);
      sendStatus("正在下载最新版 DSH…");
      setUpdateTask("core", "downloading");
      installWithRetry((result) => {
        installInProgress = false;
        if (!result) { isUpdating = false; return; } // quit path (park, if any, is cleaned up by the next update)
        if (result.ok) {
          sendStatus("正在验证新版本能否启动…");
          setUpdateTask("core", "verifying");
          smokeBootDSH((smoke) => {
            isUpdating = false;
            updateParkedTree = false;
            if (smoke.ok) {
              log("latest DSH installed (smoke boot passed)");
              latestKnown = readInstalledVersion();
              setUpdateTask(null); // clears the badge state AND pushes it
              discardParkedManagedDir();
              if (Notification.isSupported()) {
                new Notification({ title: "更新完成", body: `DSH 已更新到 ${latestKnown ?? "最新版"}，正在重启核心…` }).show();
              }
              restartDSH();
              cb(true);
            } else if (restoreParkedManagedDir()) {
              // The new tree cannot boot — swap the last known-good one back
              // in. The shell keeps working on the old version; the failure
              // detail rides the notification and the persistent main log.
              log("update: new version failed smoke boot — rolled back to previous install");
              if (Notification.isSupported()) {
                new Notification({
                  title: "更新已自动回滚",
                  body: `新版本启动验证失败，已恢复到 ${prevVersion ?? "上一版本"}，不影响使用。详情见主日志。`
                }).show();
              }
              sendStatus("新版本启动验证失败，已自动回滚，正在用原版本重启…");
              setUpdateTask(null, null, { error: "新版本启动验证失败，已回滚到原版本" });
              restartDSH();
              cb(false);
            } else {
              // Nothing to roll back to (first install / park failed): let the
              // regular spawn path surface the failure with its full UX.
              sendStatus("新版本验证未通过，正在尝试启动…");
              setUpdateTask(null, null, { error: "新版本启动验证未通过" });
              restartDSH();
              cb(false);
            }
          });
        } else {
          // install failed and the user chose to keep the current version
          if (updateParkedTree) restoreParkedManagedDir();
          updateParkedTree = false;
          isUpdating = false;
          sendStatus("已取消更新，正在用当前版本重启…");
          setUpdateTask(null, null, { error: "更新已取消" });
          restartDSH();
          cb(false);
        }
      });
    });
  });
}

/** Auto-update path on startup: probe latest, auto-install when enabled. */
function checkForUpdatesOnStartup() {
  queryLatest((latest) => {
    if (!latest) return;
    pushUpdateState();
    const installed = readInstalledVersion();
    // Direction guard: only a genuinely NEWER latest may trigger auto-update —
    // never reinstall an older core after a tag rollback / channel switch.
    const hasUpdate = Boolean(installed && isNewer(latest, installed));
    log(`update check: installed=${installed} latest=${latest}`);
    if (!hasUpdate) return;
    if (readSettings().autoUpdate) {
      log("auto-update enabled — installing latest");
      updateDSH(() => {});
    }
  });
}

/** Relaunch the whole app (used after a completed update). */
function relaunchApp() {
  log("relaunching app for update");
  isQuitting = true; // bypass the hide-to-tray close interception
  app.relaunch();
  app.exit(0);
}

// ---- window / UI -----------------------------------------------------------
function createWindow() {
  const iconPath = path.join(__dirname, "build", "icon.png");
  // Resolve the theme BEFORE creating the window so backgroundColor matches.
  const theme = currentTheme();
  const bgColor = theme.systemDark ? "#0b1120" : "#f0f2f5";
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 620,
    title: APP_NAME,
    backgroundColor: bgColor,
    show: false,
    // Taskbar icon (the DeepSeek whale tile); the packaged shortcut icon comes
    // from electron-builder's win.icon (the same PNG, auto-converted to .ico).
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    // Frameless: no native title bar / menu row. Window controls are rendered
    // inside the DSH UI by the dsh-desktop-plugin client plugin (mounted via
    // --patch), which calls the `dsh:window` IPC through the preload bridge.
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, "splash.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());

  // Push the resolved theme to the splash as soon as its preload is ready.
  mainWindow.webContents.on("did-finish-load", () => {
    const url = (() => { try { return mainWindow.webContents.getURL(); } catch { return ""; } })();
    if (url.startsWith("file:")) pushTheme();
  });

  // If the DSH page fails to load (core down, plugin/bundle failure, port
  // misroute), fall back to the splash so the window controls + retry/quit
  // options stay available — never a bare uncloseable window.
  mainWindow.webContents.on("did-fail-load", (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || quitRequested || isQuitting) return;
    if (errorCode === -3) return; // ERR_ABORTED (superseded navigation)
    if (!validatedURL || validatedURL.startsWith("file:")) return; // splash itself
    log(`page load failed: ${errorCode} ${errorDescription} ${validatedURL}`);
    showStartupError({
      message: "界面加载失败",
      detail: `${errorDescription}（${errorCode}）\nURL：${validatedURL}\n\n最近日志：\n${logTail.slice(-20).join("\n")}`,
      canChangePort: true
    });
  });
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    if (quitRequested || isQuitting) return;
    log(`renderer gone: ${details.reason}`);
    showStartupError({
      message: "界面进程异常退出",
      detail: `原因：${details.reason}${details.exitCode ? `，退出码 ${details.exitCode}` : ""}\n\n最近日志：\n${logTail.slice(-20).join("\n")}`,
      canChangePort: false
    });
  });
  // After the DSH page loads, give the desktop plugin a moment to mount its
  // window controls; if they never appear, inject a fallback control strip so
  // the user can always close/minimize/maximize the frameless window.
  mainWindow.webContents.on("did-finish-load", () => {
    if (quitRequested) return;
    const url = (() => { try { return mainWindow.webContents.getURL(); } catch { return ""; } })();
    if (url.startsWith("file:")) return; // splash has its own title bar
    setTimeout(() => ensureFallbackControls(), 1500);
    setTimeout(() => ensureFallbackControls(), 6000);
  });

  // 常驻通知栏: when enabled, closing the window hides to the tray instead of
  // quitting; the tray menu offers "打开" / "退出". A real quit (menu quit,
  // update relaunch, app.quit) sets isQuitting first and bypasses this. If the
  // tray is unavailable (some Linux DEs), we do NOT hide — we let it quit.
  mainWindow.on("close", (event) => {
    if (isQuitting) return;
    if (readSettings().closeToTray) {
      ensureTray();
      if (tray) {
        event.preventDefault();
        mainWindow.hide();
      }
    }
  });
  mainWindow.on("closed", () => {
    // The main window really closed (tray-off path): float windows must die
    // too — otherwise `window-all-closed` never fires (pets keep the app
    // alive) and quitting the shell would leave pets stranded on screen.
    closeAllFloatWindows();
    mainWindow = null;
  });
  // Phase-2 shell event bus: a fresh window.visibility snapshot on every
  // transition (show/hide/focus/blur/minimize/restore). `closed` nulls
  // mainWindow, and windowVisibilityData() degrades to all-false after that.
  const emitVisibility = () => emitShellEvent("window.visibility", windowVisibilityData());
  mainWindow.on("show", emitVisibility);
  mainWindow.on("hide", emitVisibility);
  mainWindow.on("focus", emitVisibility);
  mainWindow.on("blur", emitVisibility);
  mainWindow.on("minimize", emitVisibility);
  mainWindow.on("restore", emitVisibility);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  // Navigation guard: the preload bridge (window controls, restartCore,
  // settings writes, update triggers) is exposed to whatever page this window
  // shows — a poisoned DSH page must not carry it to a foreign origin.
  // loadURL/loadFile do NOT emit will-navigate, so the splash load and the
  // initial core URL are unaffected; same-origin hops (incl. the ?token=… → /
  // swap after auth) stay allowed — ANY path on the core's port is fine,
  // everything else is blocked and logged.
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const port = effectivePort();
    if (/^file:/i.test(url) || new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost):${port}(?:/|$)`, "i").test(url)) return;
    event.preventDefault();
    log(`blocked in-page navigation to ${url}`);
  });
}

// Window-control IPC used by the custom title bar buttons.
ipcMain.on("dsh:window", (_event, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === "minimize") {
    mainWindow.minimize();
  } else if (action === "toggleMaximize") {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === "close") {
    mainWindow.close();
  }
});

// Synchronous theme query for the splash page's first paint (avoids a flash
// of the wrong palette). Called from preload before any async channel is up.
ipcMain.on("dsh:getThemeSync", (event) => {
  event.returnValue = currentTheme();
});

// Battery report from the renderer (splash at boot, DSH page on
// chargingchange/levelchange) — the main process has no battery-level API,
// so this is the only path the level can arrive by. See the batteryState
// comment next to refreshPowerPlan(). Fire-and-forget: a bad payload is
// dropped, the plan simply keeps its previous inputs.
ipcMain.on("dsh:batteryReport", (_e, payload) => {
  try {
    applyBatteryReport(payload);
  } catch (err) {
    log(`batteryReport failed: ${err && err.message ? err.message : err}`);
  }
});

// ---- update IPC (driven by the embedded DSH settings UI) -------------------
// Renderer reads the current state, triggers a fresh check, toggles auto-update,
// starts an update, and restarts the app.
ipcMain.handle("dsh:getUpdateState", () => pushUpdateState());
ipcMain.handle("dsh:checkUpdate", () => new Promise((resolve) => {
  queryLatest(() => resolve(pushUpdateState()));
}));
ipcMain.handle("dsh:setAutoUpdate", (_e, value) => {
  const write = writeSettings({ autoUpdate: value === true });
  return withWriteError(pushUpdateState(), write);
});
// Switch the core update channel (稳定版=latest / 体验版=next / 实验版=alpha).
// Persists immediately; re-queries the channel's latest so updateAvailable and
// the "最新" display follow the new tag. The next install/update uses it too.
ipcMain.handle("dsh:setCoreChannel", (_e, value) => {
  const tag = CORE_CHANNELS.indexOf(value) >= 0 ? value : "latest";
  const write = writeSettings({ coreChannel: tag });
  queryLatest(() => pushUpdateState());
  return withWriteError(pushUpdateState(), write);
});
ipcMain.handle("dsh:installUpdate", () => new Promise((resolve) => {
  // A second click while a task runs must say so instead of resolving
  // `{restarted:false}`, which reads exactly like "nothing happened".
  // installInProgress also covers the first-boot install (updateDSH refuses it
  // too, but that refusal arrives as a plain `{restarted:false}`).
  if (updateTaskBusy() || installInProgress) {
    resolve({ restarted: false, busy: true });
    return;
  }
  try {
    updateDSH((updated) => resolve({ restarted: !!updated }));
  } catch (err) {
    log(`installUpdate threw: ${err && err.stack ? err.stack : String(err)}`);
    showStartupError({
      message: "更新失败（主进程异常）",
      detail: `${err && err.stack ? err.stack : String(err)}\n\n最近日志：\n${logTail.slice(-25).join("\n")}`,
      canChangePort: false
    });
    resolve({ restarted: false });
  }
}));
ipcMain.handle("dsh:restartApp", () => {
  relaunchApp();
  return true;
});
// Restart ONLY the DSH core (kill + respawn; the shell keeps running) — the
// settings page's 重启核心 button. Same chain as the restart menu item and
// the tray entry. The boolean tells the button whether a restart actually
// started (false while already restarting / updating / installing).
ipcMain.handle("dsh:restartCore", () => restartDSH());

// ---- phase-2 extension IPC (client plugins, via window.dshDesktop) ---------
// Same implementations as the RPC bridge methods, so both plugin halves share
// one validation/behavior surface. Payloads are plain JSON.
ipcMain.handle("dsh:windowAction", (_e, payload) => {
  if (!payload || typeof payload.action !== "string") return { ok: false, error: "bad payload" };
  return windowAction(payload.action, payload);
});
ipcMain.handle("dsh:pluginSettings", (_e, payload) => {
  if (!payload || typeof payload !== "object") return { ok: false, error: "bad payload" };
  const plugin = typeof payload.plugin === "string" ? payload.plugin : "";
  if (!PLUGIN_NAME_RE.test(plugin)) return { ok: false, error: "invalid plugin name" };
  if (payload.op === "get") {
    const bucket = pluginSettingsBucket(plugin);
    if (typeof payload.key === "string") {
      const value = bucket[payload.key];
      return { ok: true, value: value === undefined ? null : value };
    }
    return { ok: true, values: bucket };
  }
  if (payload.op === "set") {
    const key = typeof payload.key === "string" ? payload.key : "";
    return pluginSettingsSet(plugin, key, payload.value === undefined ? null : payload.value);
  }
  return { ok: false, error: `unknown op: ${payload.op}` };
});

// ---- shell self-update (GitHub releases) -----------------------------------
// The shell itself is versioned & released on GitHub (SHELL_REPO). We query the
// latest release, pick the installer matching this platform, download it (with
// progress) and launch it: win32→NSIS .exe, darwin→.dmg, linux→.AppImage/.deb/.rpm.
function shellVersionCurrent() {
  return app.getVersion();
}

/** Last known shell (鲸港) update, from the silent background check or a
 *  manual 检查更新 in the settings page — feeds the sidebar badge hint. */
let shellUpdateInfo = null;

/** Silent background shell-update check: no panel, no toast — just keeps the
 *  sidebar hint current. Runs ~1min after boot, then every 12h. A timer-driven
 *  path must NEVER reach uncaughtException (that surfaces the crash panel) —
 *  every layer gets its own catch and logs instead. */
function checkShellUpdateSilent() {
  if (isQuitting || isUpdating || updateTaskBusy()) return;
  try {
    queryShellLatest((info) => {
      try {
        if (!info) return;
        const has = compareVersions(info.version, shellVersionCurrent()) > 0;
        const next = has ? { version: info.version } : null;
        if (Boolean(next) !== Boolean(shellUpdateInfo)
          || (next && shellUpdateInfo && next.version !== shellUpdateInfo.version)) {
          shellUpdateInfo = next;
          pushUpdateState();
        }
      } catch (err) {
        log(`shell update check callback failed: ${err.message}`);
      }
    });
  } catch (err) {
    log(`shell update check failed: ${err.message}`);
  }
}

/** Compare two dotted SHELL versions (v1.2.3 tags, no prereleases); >0 if a
 *  is newer than b. DSH CORE versions must go through core-version.js instead
 *  — this one is prerelease-insensitive, fine only for the shell's plain tags. */
function compareVersions(a, b) {
  const pa = String(a || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/** Query the latest GitHub release of the shell. cb(infoOrNull).
 *  Tries the API directly, then each mirror prefix in SHELL_MIRRORS, so the
 *  update check still works when github.com is unreachable (国内网络). */
function queryShellLatest(cb) {
  const candidates = [
    `https://api.github.com/repos/${SHELL_REPO}/releases/latest`,
    ...SHELL_MIRRORS.map((m) => `${m}https://api.github.com/repos/${SHELL_REPO}/releases/latest`),
  ];
  const attempt = (i) => {
    if (i >= candidates.length) { cb(null); return; }
    const req = https.get(candidates[i], {
      headers: { "User-Agent": SHELL_UA, Accept: "application/vnd.github+json" }
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        if (res.statusCode !== 200) { attempt(i + 1); return; }
        try {
          const json = JSON.parse(body);
          const assets = Array.isArray(json.assets) ? json.assets : [];
          cb({
            tag: json.tag_name,
            version: String(json.tag_name || "").replace(/^v/i, ""),
            url: json.html_url || `https://github.com/${SHELL_REPO}/releases`,
            assets: assets.map((a) => ({
              name: a.name,
              size: a.size || 0,
              browser_download_url: a.browser_download_url,
              // GitHub exposes a sha256 digest per release asset (the same
              // field the whaleharbor-promo plugin verifies) — the download
              // flow pins the installer to it before launch.
              digest: typeof a.digest === "string" ? a.digest : ""
            }))
          });
        } catch {
          attempt(i + 1);
        }
      });
    });
    // 30s per source: community proxies can be slow but alive (gh-proxy.com
    // measured ~17s cold) — a tighter timeout false-negatives the only
    // working fallback when github.com is unreachable.
    req.setTimeout(30000, () => { req.destroy(); attempt(i + 1); });
    req.on("error", () => attempt(i + 1));
  };
  attempt(0);
}

/** Pick the installer asset matching the current platform/arch (rules live in
 *  shell-asset.js — tested by scripts/test-shell-asset.js, incl. the §11
 *  arm64/x64 dmg trap). */
function shellAssetForPlatform(assets) {
  return pickShellAsset(assets, process.platform, process.arch);
}

/** Download url → dest following redirects, with onProgress(got, total). */
function downloadFile(url, dest, onProgress, cb) {
  const follow = (u, hops) => {
    const req = https.get(u, { headers: { "User-Agent": SHELL_UA } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops <= 0) { cb(new Error("重定向过多")); return; }
        follow(new URL(res.headers.location, u).toString(), hops - 1);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); cb(new Error(`HTTP ${res.statusCode}`)); return; }
      const total = Number(res.headers["content-length"]) || 0;
      let got = 0;
      const out = fs.createWriteStream(dest);
      res.on("data", (c) => { got += c.length; onProgress(got, total); });
      res.pipe(out);
      out.on("error", (e) => { req.destroy(); cb(e); });
      out.on("finish", () => { out.close(() => cb(null)); });
      res.on("error", (e) => { out.destroy(); cb(e); });
    });
    req.setTimeout(30000, () => req.destroy());
    req.on("error", (e) => cb(e));
  };
  try { follow(url, 5); } catch (e) { cb(e); }
}

/** sha256 of a file (lowercase hex) — verifies the downloaded shell installer
 *  against the GitHub release asset digest before it is ever executed. */
function sha256File(file, cb) {
  try {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (c) => hash.update(c));
    stream.on("error", (e) => { try { stream.close(); } catch { /* ignore */ } cb(e); });
    stream.on("end", () => { try { stream.close(); } catch { /* ignore */ } cb(null, hash.digest("hex")); });
  } catch (e) {
    cb(e);
  }
}

function sendShellProgress(p) {
  // Single funnel for shell-download progress: it also drives the shared
  // update task, so the sidebar badge follows the SAME state the settings page
  // renders instead of a second stream that only the settings page could see
  // (that gap is why a badge click looked like nothing had happened).
  if (p && updateTask && updateTask.kind === "shell" && !updateTask.done) {
    if (p.error) {
      // A launch failure arrives here alone (no caller-side fail()); the
      // download-failure path closes the task twice with the same text.
      setUpdateTask(null, null, { error: p.error });
    } else if (p.phase === "verify") {
      setUpdateTask("shell", "verifying", { percent: 100 });
    } else if (p.phase === "done") {
      setUpdateTask("shell", "launching", { percent: 100 });
    } else {
      setUpdateTask("shell", "downloading", { percent: p.percent });
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("dsh:shellDownloadProgress", p);
  }
}

/** Launch the downloaded installer for the current platform. */
function launchShellInstaller(file) {
  if (process.platform === "linux") {
    try { fs.chmodSync(file, 0o755); } catch { /* ignore */ }
  }
  log(`launching shell installer: ${file}`);
  shell.openPath(file).then((err) => {
    if (err) {
      // AV interception / quarantined file: quitting here used to strand the
      // user with a vanished app and nothing on screen — surface the error in
      // the settings UI and keep the shell alive instead.
      log(`open installer failed: ${err}`);
      sendShellProgress({ error: `无法启动安装包：${err}` });
      return;
    }
    if (process.platform === "win32") {
      // The NSIS installer needs the app closed to replace the running exe.
      setTimeout(() => { isQuitting = true; app.quit(); }, 2000);
    }
    // Keep the badge on 「已下载，正在启动安装程序…」 for a moment instead of
    // snapping back to an armed 「鲸港新版 x」 button: re-clicking within
    // seconds would launch a second installer over the first. On Windows the
    // app is quitting anyway; elsewhere the badge returns to idle.
    setTimeout(() => {
      if (isQuitting) return;
      if (updateTask && updateTask.kind === "shell" && !updateTask.done) setUpdateTask(null);
    }, 30000);
  }).catch((e) => {
    log(`open installer threw: ${(e && e.message) || e}`);
    sendShellProgress({ error: `无法启动安装包：${(e && e.message) || "未知错误"}` });
  });
}

// Shell self-update IPC (driven by the 桌面版 settings UI).
ipcMain.handle("dsh:checkShellUpdate", () => new Promise((resolve) => {
  queryShellLatest((info) => {
    if (!info) {
      resolve({ shellCurrent: shellVersionCurrent(), error: "无法获取最新版本（GitHub 不可达或仓库无 Release）" });
      return;
    }
    const has = compareVersions(info.version, shellVersionCurrent()) > 0;
    // Badge sync: a manual check here also feeds the sidebar shell-update hint.
    shellUpdateInfo = has ? { version: info.version } : null;
    const asset = has ? shellAssetForPlatform(info.assets) : null;
    pushUpdateState();
    resolve({
      shellCurrent: shellVersionCurrent(),
      shellLatest: info.version,
      shellHasUpdate: has,
      shellAssetName: asset ? asset.name : null,
      shellAssetSize: asset ? asset.size : 0,
      releaseUrl: info.url
    });
  });
}));
ipcMain.handle("dsh:downloadShellUpdate", () => new Promise((resolve) => {
  // The badge used to let a second click start a SECOND download of the same
  // asset into the same temp path, with the second finishOk launching the
  // installer on top of the first. One task at a time, main-process enforced.
  if (updateTaskBusy()) {
    log("shell download: refused, another update task is already running");
    resolve({ ok: false, busy: true, error: "已有更新任务在进行中" });
    return;
  }
  setUpdateTask("shell", "querying", { force: true });
  const fail = (error) => {
    setUpdateTask(null, null, { error });
    resolve({ ok: false, error });
  };
  queryShellLatest((info) => {
    if (!info) { fail("无法获取最新版本"); return; }
    const asset = shellAssetForPlatform(info.assets);
    if (!asset) {
      fail(`当前平台（${process.platform}/${process.arch}）没有可下载的安装包`);
      return;
    }
    // Mirrors are community proxies — never execute an unverified binary.
    // When the release publishes an asset digest, the downloaded file is
    // pinned to it: a mismatch fails the SOURCE and the file is discarded.
    // basename() also closes the theoretical "../" escape out of temp via a
    // mirror-controlled asset name.
    const digestHex = parseAssetDigest(asset.digest);
    const safeName = path.basename(String(asset.name || ""));
    if (!safeName || safeName === "." || safeName === "..") {
      fail("安装包文件名异常，已取消下载");
      return;
    }
    const dest = path.join(app.getPath("temp"), safeName);
    // 多源兜底：GitHub 直链 -> 各镜像前缀。任一源失败（超时/非 200/摘要不符）自动切下一个。
    const sources = [
      asset.browser_download_url,
      ...SHELL_MIRRORS.map((m) => m + asset.browser_download_url),
    ];
    log(`downloading shell ${info.version}: ${safeName}${digestHex ? " (sha256 digest pinned)" : " (release has no asset digest — verification skipped)"}`);
    sendShellProgress({ percent: 0, downloadedMB: 0, totalMB: (asset.size || 0) / 1024 / 1024 });
    let digestFailed = false;
    const finishOk = () => {
      sendShellProgress({ percent: 100, phase: "done" });
      launchShellInstaller(dest);
      resolve({ ok: true, file: dest });
    };
    const attempt = (i) => {
      if (i >= sources.length) {
        const errText = digestFailed
          ? "安装包 SHA-256 校验失败（下载内容与 GitHub 发布摘要不符，已丢弃）。请稍后重试，或从 Releases 页手动下载"
          : "所有下载源均失败（GitHub 与镜像均不可达），请检查网络后重试";
        log(`shell download failed: ${errText}`);
        // fail() also closes the task → the badge flips to 「更新失败，点击重试」
        // and the single-task lock releases for the next attempt.
        sendShellProgress({ error: errText });
        fail(errText);
        return;
      }
      downloadFile(sources[i], dest, (got, total) => {
        sendShellProgress({
          percent: total ? Math.round((got / total) * 100) : 0,
          downloadedMB: got / 1024 / 1024,
          totalMB: total / 1024 / 1024
        });
      }, (err) => {
        if (err) {
          log(`shell download via ${sources[i]} failed: ${err.message}`);
          attempt(i + 1);
          return;
        }
        if (!digestHex) { finishOk(); return; }
        sendShellProgress({ percent: 100, phase: "verify" });
        sha256File(dest, (hashErr, hex) => {
          if (hashErr || hex !== digestHex) {
            digestFailed = true;
            log(`shell download digest MISMATCH via ${sources[i]}${hashErr ? ` (${hashErr.message})` : `: got sha256:${hex || "?"}`}`);
            try { fs.rmSync(dest, { force: true }); } catch { /* forensics over tidiness */ }
            attempt(i + 1);
            return;
          }
          log(`shell installer digest verified (sha256:${hex.slice(0, 16)}…, ${dest})`);
          finishOk();
        });
      });
    };
    attempt(0);
  });
}));

// Copy arbitrary text to the system clipboard (used by the splash "复制错误信息"
// button so the user can paste the crash text into a chat / issue).
ipcMain.on("dsh:copyText", (_event, text) => {
  try {
    if (typeof text === "string" && text.length > 0) clipboard.writeText(text);
  } catch (err) {
    log(`copyText failed: ${err.message}`);
  }
});

// Choices from the splash error panel: retry / change port / quit / install
// actions. Everything stays in-page — nothing goes through a native modal.
ipcMain.on("dsh:startupChoice", (_event, payload) => {
  const action = payload && payload.action;
  if (action === "retry") {
    restartDSH();
  } else if (action === "changePort") {
    const port = Number(payload && payload.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) {
      writeSettings({ port });
      log(`user changed port to ${port}`);
    }
    restartDSH();
  } else if (action === "quit") {
    isQuitting = true;
    app.quit();
  } else if (action === "installRetry" || action === "installSwitchRegistry") {
    const cb = pendingInstallCb;
    pendingInstallCb = null;
    if (action === "installSwitchRegistry") {
      const others = FALLBACK_REGISTRIES.filter((r) => r !== currentRegistry);
      currentRegistry = others[0] || DEFAULT_NPM_REGISTRY;
      log(`switching registry to ${currentRegistry}`);
    }
    if (cb) installWithRetry(cb);
  } else if (action === "installContinue") {
    const cb = pendingInstallCb;
    pendingInstallCb = null;
    if (cb) cb({ ok: false, continue: true });
  } else if (action === "continue") {
    // Info-panel acknowledgement after plugin auto-recovery: enter the UI.
    const url = pluginRecovery.pendingUrl;
    pluginRecovery.pendingUrl = null;
    if (url) openDSH(url);
  }
});

// Shell settings (常驻通知栏 / 阻止休眠 / 任务通知) — toggled from the settings UI.
ipcMain.handle("dsh:setCloseToTray", (_e, value) => {
  writeSettings({ closeToTray: value === true });
  if (value === true) ensureTray(); // icon appears immediately, not only on close
  else destroyTray();
  return pushUpdateState();
});
ipcMain.handle("dsh:setPreventSleep", (_e, value) => {
  writeSettings({ preventSleep: value === true });
  applyPreventSleep();
  return pushUpdateState();
});
ipcMain.handle("dsh:setTaskNotify", (_e, value) => {
  writeSettings({ taskNotify: value === true });
  if (value === true) startNotifyServer();
  return pushUpdateState();
});
ipcMain.handle("dsh:setInheritTerminalProfile", (_e, value) => {
  writeSettings({ inheritTerminalProfile: value !== false });
  _terminalEnv = null; // re-evaluate on the next DSH spawn/restart
  return pushUpdateState();
});
ipcMain.handle("dsh:setCliOnPath", async (_e, value) => {
  // Publish / un-publish the `dsh` CLI on the user's PATH. The write is
  // awaited so the settings UI sees the resulting state (applied / error /
  // skipped) in the same reply.
  const write = writeSettings({ cliOnPath: value !== false });
  await syncCliPath("setting");
  return withWriteError(pushUpdateState(), write);
});
ipcMain.handle("dsh:setBundleMarket", (_e, value) => {
  // Takes effect on the next DSH (re)start — the --patch overlay (and the
  // staged profile copy) is composed per spawn, never hot-swapped.
  writeSettings({ bundleMarket: value !== false });
  return pushUpdateState();
});
ipcMain.handle("dsh:setAllowFloatWindows", (_e, value) => {
  writeSettings({ allowFloatWindows: value !== false });
  if (value === false) closeAllFloatWindows(); // kill-switch is immediate
  return pushUpdateState();
});
ipcMain.handle("dsh:setPowerSaveMode", (_e, value) => {
  // Whitelist: only the documented values are accepted. Anything else falls
  // back to "auto" (the safe default) — see readSettings() + powerplan.js.
  const mode = ["auto", "lowpower", "off"].indexOf(value) >= 0 ? value : "auto";
  const write = writeSettings({ powerSaveMode: mode });
  // Re-decide immediately so the tray tooltip + settings hint reflect the
  // new mode without waiting for the next powerMonitor event.
  refreshPowerPlan();
  return withWriteError(pushUpdateState(), write);
});

// Dev/e2e hook (never set in production): DSH_DESKTOP_E2E_RESTARTS="N[,ms]"
// auto-invokes restartDSH() N times, ms after each successful openDSH — this
// exercises the real restart chain (kill → port wait → respawn) headlessly.
const E2E_RESTARTS = (() => {
  const m = /^(\d+)(?:,(\d+))?$/.exec(process.env.DSH_DESKTOP_E2E_RESTARTS || "");
  return m ? { left: Number(m[1]), intervalMs: Number(m[2] || 12000) } : null;
})();

function openDSH(url) {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  // The core answered HTTP — tell subscribers before any UI interception
  // (the plugin-recovery notice below may delay the actual navigation).
  emitShellEvent("core.lifecycle", { state: "ready" });
  // Plugin recovery: plugins were auto-uninstalled to get this boot up —
  // tell the user WHICH ones (and what was done) before entering the UI.
  // Covers each newly removed batch exactly once per shell session.
  if (pluginRecovery.removed.length > pluginRecovery.notifiedCount) {
    pluginRecovery.notifiedCount = pluginRecovery.removed.length;
    pluginRecovery.pendingUrl = url;
    const names = pluginRecovery.removed.map((r) => r.name).join(", ");
    log(`plugin recovery: showing uninstall notice for ${names}`);
    const lines = pluginRecovery.removed.map((r) => `• ${r.name}${r.note ? `\n  ${r.note}` : ""}`);
    showStartupError({
      message: "已自动修复插件导致的启动失败",
      tone: "info",
      detail:
        `以下插件在启动时加载失败，已被自动卸载：\n\n${lines.join("\n")}\n\n` +
        `排查范围已排除 DSH 自带的系统插件（它们不会被自动卸载）。\n` +
        `如需恢复某个插件，可在确认其版本兼容后重新安装。`,
      actions: [{ id: "continue", label: "进入 DeepSeek Harness" }]
    });
    return;
  }
  log(`loading ${url}`);
  mainWindow.loadURL(url).catch((err) => log(`load error: ${err.message}`));
  if (E2E_RESTARTS && E2E_RESTARTS.left > 0) {
    E2E_RESTARTS.left -= 1;
    log(`e2e: auto-restart armed in ${E2E_RESTARTS.intervalMs}ms (${E2E_RESTARTS.left} left after this)`);
    setTimeout(() => { log("e2e: firing restartDSH()"); restartDSH(); }, E2E_RESTARTS.intervalMs);
  }
}

function buildMenu() {
  const isMac = process.platform === "darwin";
  const { t } = require("./locales.js");
  const locale = currentLocale();
  const template = [
    ...(isMac ? [{ role: "appMenu" }] : []),
    {
      label: "DSH",
      submenu: [
        { label: t("menu.dsh.restartCore", locale, "重新启动 DSH"), accelerator: restartCoreAccelerator(), click: () => restartDSH() },
        { type: "separator" },
        // Native escape hatches: these always work even if the DSH-rendered
        // window controls are missing (plugin failure, frozen page, etc.).
        { label: t("menu.dsh.minimize", locale, "最小化窗口"), accelerator: "CmdOrCtrl+M", click: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize(); } },
        { label: t("menu.dsh.close", locale, "关闭窗口"), accelerator: "CmdOrCtrl+W", click: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close(); } },
        { type: "separator" },
        {
          label: t("menu.dsh.openInBrowser", locale, "在浏览器中打开"),
          enabled: () => Boolean(dshUrl),
          click: () => {
            if (dshUrl) shell.openExternal(dshUrl);
          }
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit", label: t("menu.dsh.quit", locale, "退出") }
      ]
    },
    {
      label: t("menu.edit", locale, "编辑"),
      submenu: [
        // Standard edit roles: these are what makes Cmd/Ctrl+C/V/X/A actually
        // work on macOS (without an Edit menu, macOS does not route the
        // keyboard shortcuts to the renderer — the infamous "cannot copy /
        // paste / select all" bug in frameless Electron apps). They also add
        // the same shortcuts on Windows/Linux.
        { role: "undo", label: t("menu.edit.undo", locale, "撤销") },
        { role: "redo", label: t("menu.edit.redo", locale, "重做") },
        { type: "separator" },
        { role: "cut", label: t("menu.edit.cut", locale, "剪切") },
        { role: "copy", label: t("menu.edit.copy", locale, "复制") },
        { role: "paste", label: t("menu.edit.paste", locale, "粘贴") },
        { role: "selectAll", label: t("menu.edit.selectAll", locale, "全选") }
      ]
    },
    {
      label: t("menu.view", locale, "视图"),
      submenu: [
        { role: "reload", label: t("menu.view.reload", locale, "重新加载") },
        { role: "forceReload", label: t("menu.view.forceReload", locale, "强制重新加载") },
        { role: "toggleDevTools", label: t("menu.view.devTools", locale, "开发者工具") },
        { type: "separator" },
        { role: "resetZoom", label: t("menu.view.resetZoom", locale, "实际大小") },
        { role: "zoomIn", label: t("menu.view.zoomIn", locale, "放大") },
        { role: "zoomOut", label: t("menu.view.zoomOut", locale, "缩小") },
        { type: "separator" },
        { role: "togglefullscreen", label: t("menu.view.fullscreen", locale, "全屏") }
      ]
    },
    {
      label: t("menu.window", locale, "窗口"),
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac ? [] : [{ role: "close" }])
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- app lifecycle ---------------------------------------------------------
app.whenReady().then(() => {
  // A duplicate instance must NOT create a window or start DSH — it quits.
  if (!gotSingleInstanceLock) {
    app.quit();
    return;
  }
  buildMenu();
  generateNotifyCredentials(); // random bridge port + token, before DSH spawns
  createWindow();
  startDSH();
  applyPreventSleep(); // restore persisted 阻止休眠
  // Battery-friendly power plan (AGENTS §16). Wire BEFORE the tray is
  // created so the first tray tooltip already reflects the current battery
  // state — otherwise the user would see the old "WhaleHarbor" tooltip
  // until the first powerMonitor event fires.
  startPowerMonitor();
  // The bridge is the general plugin RPC carrier (tray menu contributions,
  // notifications, …), not just the 任务通知 transport — always listen. The
  // taskNotify toggle gates whether notifications POP, not the bridge itself.
  startNotifyServer();
  // 常驻通知栏: the tray icon must exist as soon as the feature is on — not
  // only after the first "close" click. Otherwise the user cannot restore the
  // window from the tray.
  if (readSettings().closeToTray) ensureTray();
  setTimeout(checkForUpdatesOnStartup, 8000); // non-blocking, after boot kicks off
  // 鲸港 shell self-update: a silent background check keeps the sidebar badge
  // hint current (the settings page stays the on-demand entry). ~1min after
  // boot, then every 12h.
  setTimeout(checkShellUpdateSilent, 60000);
  setInterval(checkShellUpdateSilent, 12 * 60 * 60 * 1000);
  log(`ui locale: ${currentLocale()} (app.getLocale=${app.getLocale()})`);

  // A second launch arrived while this instance was still booting: make sure
  // the (now created) window comes to the front.
  if (pendingSecondInstanceFocus) {
    pendingSecondInstanceFocus = false;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }

  app.on("activate", () => {
    // macOS dock click: show the (possibly tray-hidden) window.
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  // When 常驻通知栏 is on, the close button hides to the tray instead of
  // closing, so this only fires on a real quit.
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  isQuitting = true;
  quitRequested = true;
  clearWatchdog();
  destroyTray();
  closeAllFloatWindows();
  stopNotifyServer();
  if (sleepBlockerId !== null) {
    powerSaveBlocker.stop(sleepBlockerId);
    sleepBlockerId = null;
  }
  killDSH();
});
