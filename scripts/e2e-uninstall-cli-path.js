#!/usr/bin/env node
"use strict";

/**
 * e2e-uninstall-cli-path.js — 真机验证「卸载时清理 dsh CLI 的 PATH 条目与 shim」（AGENTS §1d）。
 *
 * 这个脚本会**真的**改 HKCU\Environment\Path：先预置一条指向沙箱 shim 目录的条目，卸载钩子
 * 必须把它拿掉、并把其余部分逐字节还原（类型 + 未展开的值）。所以：
 *   - 先把原始值（类型 + 未展开的值）读进内存并落盘备份；
 *   - 全程 try/finally + SIGINT/SIGTERM 兜底还原；
 *   - 结束时断言注册表 === 原值、系统级 PATH 未变、没有残留。
 *
 * 做法：用 electron-builder 缓存里的 makensis 编一个**最小 NSIS 安装器**，它 `!include` 的就是
 * 仓库里那份 `build/installer.nsh`（只补上 electron-builder 会提供的两样东西：`BUILD_RESOURCES_DIR`
 * 与 `isUpdated` 标志宏），然后真的装、真的卸。钩子里的 PowerShell 脚本通过
 * `DSH_CLI_PATH_UNINSTALL_ARGS`（e2e 专用编译期 define，发布构建不定义）指向沙箱，
 * **绝不碰真实 `<userData>`**。
 *
 * 红线：
 *   - 只改 HKCU\Environment\Path（用户级），**绝不碰系统级**；
 *   - 读写都走 reg.exe（argv 逐个传），**禁用 setx / [Environment]::SetEnvironmentVariable**；
 *   - **绝不杀任何进程、绝不碰 3080**：不 spawn 桌面端，只跑自己编出来的安装器 / 卸载器；
 *   - 只删自己建的沙箱目录（%APPDATA%\dsh-uninstall-e2e-*）、自己的临时目录与自己的注册表键。
 *
 * 用法：node scripts/e2e-uninstall-cli-path.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const cliPath = require(path.join(ROOT, "cli-path.js"));

const NSH = path.join(ROOT, "build", "installer.nsh");
const PS1 = path.join(ROOT, "build", "dsh-cli-path-uninstall.ps1");
const APPDATA = process.env.APPDATA || "";
const USER_PATH_KEY = "HKCU\\Environment";
const SYSTEM_PATH_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
const BACKUP_FILE = path.join(os.tmpdir(), "dsh-e2e-uninstall-original.json");
const REPORT_FILE = path.join(ROOT, "scripts", ".e2e-uninstall-cli-path-report.json");

const ID = `${process.pid}-${Date.now().toString(36)}`;
const SANDBOX_NAME = `dsh-uninstall-e2e-${ID}`;
const SANDBOX_ROOT = path.join(APPDATA, SANDBOX_NAME);
const SHIM_DIR = path.join(SANDBOX_ROOT, "bin");
const SHIM_REL = `${SANDBOX_NAME}\\bin`;
const HIVE_TREE = `HKCU\\Software\\${SANDBOX_NAME}`;
const HIVE_KEY = `${HIVE_TREE}\\Environment`;
const HIVE_SUBKEY = `Software\\${SANDBOX_NAME}\\Environment`;
const WORK = path.join(os.tmpdir(), `dsh-uninstall-e2e-${ID}`);
const APP_DIR = path.join(WORK, "app");
const SETUP_EXE = path.join(WORK, "dsh-uninstall-e2e-setup.exe"); // never "setup.exe": NSIS warns (9000)
const UNINSTALL_EXE = path.join(APP_DIR, "Uninstall.exe");
const EXIT_FILE = path.join(WORK, "exit.txt");
const PLUGINDIR_FILE = path.join(WORK, "plugindir.txt");
const NSI_FILE = path.join(WORK, "harness.nsi");
const APP_TXT = path.join(WORK, "app.txt");
const NONE_PROCESS = `dsh-uninstall-e2e-none-${ID}`;
const UNINSTALL_ARGS = `-ShimRel "${SHIM_REL}" -AppProcess "${NONE_PROCESS}"`;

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

/** Sleep without spawning anything (Atomics.wait on a private buffer). */
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, Object.assign({ encoding: "utf8", windowsHide: true }, opts || {}));
  return {
    status: r.status,
    stdout: (r.stdout || "").trim(),
    stderr: (r.stderr || "").trim(),
    error: r.error ? String(r.error.message || r.error) : null
  };
}

/**
 * Read the `Path` value of a registry key the way the PRODUCT does: list the
 * whole key and pick the value by name (cli-path.js parseUserPathListing).
 *   { type, value } | null (no Path value) | { error } (unreadable / odd type)
 */
function readKey(key) {
  const r = run("reg.exe", ["query", key]);
  if (r.error) return { error: r.error };
  if (r.status !== 0) return { error: r.stderr || r.stdout || `reg query exited ${r.status}` };
  return cliPath.parseUserPathListing(r.stdout);
}

/** Write `Path` with an explicit type (argv per argument — never a shell string). */
function writeValue(key, type, value) {
  const r = run("reg.exe", ["add", key, "/v", "Path", "/t", type, "/d", value, "/f"]);
  if (r.status !== 0) throw new Error(`reg add failed: ${r.stderr || r.stdout}`);
}

/** Read the SYSTEM Path (read-only, never written) — a snapshot to prove we never touch it. */
function readSystemPath() {
  const r = run("reg.exe", ["query", SYSTEM_PATH_KEY, "/v", "Path"]);
  if (r.status !== 0) return null;
  return cliPath.parseRegQueryPath(r.stdout);
}

function samePath(a, b) {
  return !!a && !!b && !a.error && !b.error && a.type === b.type && a.value === b.value;
}
function describe(p) {
  if (!p) return String(p);
  if (p.error) return `{error: ${p.error}}`;
  return `${p.type} len=${p.value.length}`;
}
function readDiag(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/** Tell Windows the environment changed (same broadcast the product uses). */
function broadcastEnvChange() {
  const script = [
    "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class DshEnvBroadcastE2E{[DllImport(\"user32.dll\",SetLastError=true,CharSet=CharSet.Auto)]public static extern IntPtr SendMessageTimeout(IntPtr hWnd,uint Msg,UIntPtr wParam,string lParam,uint fuFlags,uint uTimeout,out UIntPtr lpdwResult);}'",
    "$r=[UIntPtr]::Zero",
    "[void][DshEnvBroadcastE2E]::SendMessageTimeout([IntPtr]0xffff,0x1A,[UIntPtr]::Zero,'Environment',2,5000,[ref]$r)"
  ].join("\n");
  return run("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")
  ]);
}

// ---- 工具链（electron-builder 缓存里的 makensis + StdUtils） ----------------

function findMakensis() {
  if (process.env.DSH_DESKTOP_TEST_MAKENSIS) return process.env.DSH_DESKTOP_TEST_MAKENSIS;
  const cache = path.join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache", "nsis");
  let names;
  try {
    names = fs.readdirSync(cache);
  } catch {
    return "";
  }
  for (const name of names.filter((n) => /^nsis-\d/.test(n)).sort().reverse()) {
    for (const rel of [path.join("Bin", "makensis.exe"), "makensis.exe"]) {
      const p = path.join(cache, name, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return "";
}

function findStdUtils() {
  const include = path.join(ROOT, "node_modules", "app-builder-lib", "templates", "nsis", "include");
  const cache = path.join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache", "nsis");
  let pluginDir = "";
  try {
    for (const name of fs.readdirSync(cache).filter((n) => /^nsis-resources-/.test(n)).sort().reverse()) {
      const p = path.join(cache, name, "plugins", "x86-unicode");
      if (fs.existsSync(path.join(p, "StdUtils.dll"))) {
        pluginDir = p;
        break;
      }
    }
  } catch {
    /* reported by the caller */
  }
  return { include, nsh: path.join(include, "StdUtils.nsh"), pluginDir };
}

// ---- 最小安装器（include 仓库里那份 build/installer.nsh） --------------------

function harnessSource(std) {
  const lines = [
    "; GENERATED by scripts/e2e-uninstall-cli-path.js -- compile-time test harness.",
    "; It includes the SHIPPED build/installer.nsh and supplies the two things",
    "; electron-builder would: BUILD_RESOURCES_DIR and the isUpdated flag macro",
    "; (verbatim from NsisScriptGenerator.flags). DSH_CLI_PATH_UNINSTALL_ARGS is",
    "; the e2e seam that points the hook's script at a sandbox; a release build",
    "; never defines it.",
    '!include "LogicLib.nsh"',
    '!include "FileFunc.nsh"',
    "Unicode true",
    `!addincludedir "${std.include}"`,
    '!include "StdUtils.nsh"',
    `!addplugindir /x86-unicode "${std.pluginDir}"`,
    "!macro _isUpdated _a _b _t _f",
    '  ${StdUtils.TestParameter} $R9 "updated"',
    "  StrCmp \"$R9\" \"true\" `${_t}` `${_f}`",
    "!macroend",
    "!define isUpdated `\"\" isUpdated \"\"`",
    `!define BUILD_RESOURCES_DIR "${path.join(ROOT, "build")}"`,
    `!define DSH_CLI_PATH_UNINSTALL_ARGS '${UNINSTALL_ARGS}'`,
    `!include "${NSH}"`,
    'Name "dsh-uninstall-e2e"',
    `OutFile "${SETUP_EXE}"`,
    `InstallDir "${APP_DIR}"`,
    "RequestExecutionLevel user",
    "ShowInstDetails nevershow",
    "ShowUninstDetails nevershow",
    "",
    'Section "install"',
    "  SetOutPath $INSTDIR",
    `  File /oname=app.txt "${APP_TXT}"`,
    '  WriteUninstaller "$INSTDIR\\Uninstall.exe"',
    "SectionEnd",
    "",
    'Section "un.install"',
    '  StrCpy $R0 "not-run"',
    "  !ifmacrodef customUnInstall",
    "    !insertmacro customUnInstall",
    "  !endif",
    `  FileOpen $1 "${EXIT_FILE}" w`,
    '  FileWrite $1 "$R0"',
    "  FileClose $1",
    `  FileOpen $1 "${PLUGINDIR_FILE}" w`,
    '  FileWrite $1 "$PLUGINSDIR"',
    "  FileClose $1",
    '  Delete "$INSTDIR\\app.txt"',
    '  Delete "$INSTDIR\\Uninstall.exe"',
    "  RMDir $INSTDIR",
    "SectionEnd",
    ""
  ];
  return lines.join("\n");
}

function buildHarness(std, makensis) {
  fs.mkdirSync(WORK, { recursive: true });
  fs.writeFileSync(APP_TXT, "dsh-uninstall-e2e\n", "utf8");
  fs.writeFileSync(NSI_FILE, harnessSource(std), "utf8");
  // Same flags electron-builder uses: warnings are errors, UTF-8 input.
  return run(makensis, ["-WX", "-INPUTCHARSET", "UTF8", "/V2", NSI_FILE], { cwd: WORK });
}

function installHarness() {
  const r = run(SETUP_EXE, ["/S"]);
  return { r, ok: r.status === 0 && fs.existsSync(UNINSTALL_EXE) };
}

/**
 * Run the uninstaller the way a user does (silent, no _?=): NSIS copies itself
 * to %TEMP% and the process we started may exit before the work is done, so the
 * exit file written at the END of the uninstall section is what we wait for.
 */
function uninstallHarness(extraArgs) {
  try {
    fs.unlinkSync(EXIT_FILE);
  } catch {
    /* not there */
  }
  const r = run(UNINSTALL_EXE, ["/S"].concat(extraArgs || []), { timeout: 120000 });
  const deadline = Date.now() + 60000;
  let code = null;
  while (Date.now() < deadline) {
    const text = readDiag(EXIT_FILE);
    if (text) {
      code = text;
      break;
    }
    sleepSync(200);
  }
  return { r, code };
}

/** Run the shipped PowerShell script directly (the same file the uninstaller extracts). */
function runScript(extra, env) {
  const args = [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PS1
  ].concat(extra || []);
  return run("powershell.exe", args, { timeout: 120000, env: env || process.env });
}

// ---- 沙箱状态 --------------------------------------------------------------

const SANDBOX_FILES = [
  path.join(SHIM_DIR, "dsh"),
  path.join(SHIM_DIR, "dsh.cmd"),
  path.join(SANDBOX_ROOT, "cli-path-backup.json"),
  path.join(SANDBOX_ROOT, "cli-path-state.json"),
  path.join(SANDBOX_ROOT, "cli-path-backup", "rc.bak")
];

/** A published-looking state: shim files + backup + state, all with sentinel content. */
function publishSandbox() {
  fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
  fs.mkdirSync(SHIM_DIR, { recursive: true });
  fs.writeFileSync(path.join(SHIM_DIR, "dsh"), "#!/bin/sh\n# dsh-uninstall-e2e sentinel\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(SHIM_DIR, "dsh.cmd"), "@rem dsh-uninstall-e2e sentinel\r\n@exit /b 0\r\n", "utf8");
  fs.writeFileSync(
    path.join(SANDBOX_ROOT, "cli-path-backup.json"),
    JSON.stringify({ sentinel: true, type: "REG_EXPAND_SZ", value: "sentinel" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(SANDBOX_ROOT, "cli-path-state.json"),
    JSON.stringify({ sentinel: true, created: [] }),
    "utf8"
  );
  fs.mkdirSync(path.join(SANDBOX_ROOT, "cli-path-backup"), { recursive: true });
  fs.writeFileSync(path.join(SANDBOX_ROOT, "cli-path-backup", "rc.bak"), "sentinel\n", "utf8");
}

/** What is STILL there of the published state: the files that exist, plus the shim dir. */
function sandboxLeftovers() {
  const left = SANDBOX_FILES.filter((p) => fs.existsSync(p));
  if (fs.existsSync(SHIM_DIR)) left.push(SHIM_DIR);
  return left;
}

/** True when the hook removed every piece of the published state (the shim dir included). */
function sandboxGone() {
  return sandboxLeftovers().length === 0;
}

/** True when NOTHING of the published state was touched. */
function sandboxKept() {
  return sandboxLeftovers().length === SANDBOX_FILES.length + 1;
}

/** A one-line description for a "kept" assertion. */
function keptDetail() {
  return `${sandboxLeftovers().length} of ${SANDBOX_FILES.length + 1} still there`;
}

function pickRunningProcess() {
  const r = run("tasklist.exe", ["/FO", "CSV", "/NH"]);
  const names = new Set();
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^"([^"]+)"/.exec(line.trim());
    if (m) names.add(m[1].replace(/\.exe$/i, "").toLowerCase());
  }
  for (const want of ["explorer", "svchost", "csrss", "lsass", "services"]) {
    if (names.has(want)) return want;
  }
  const first = names.values().next().value;
  return first || "";
}

function cleanup() {
  try {
    fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
  try {
    run("reg.exe", ["delete", HIVE_TREE, "/f"]);
  } catch {
    /* already gone */
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(WORK, { recursive: true, force: true });
      break;
    } catch {
      sleepSync(300);
    }
  }
}

// ---- 主体 ------------------------------------------------------------------

let originalForSignal = null;

function restoreUserPath(orig) {
  try {
    writeValue(USER_PATH_KEY, orig.type, orig.value);
  } catch (err) {
    return String(err && err.message ? err.message : err);
  }
  const now = readKey(USER_PATH_KEY);
  return samePath(now, orig) ? null : `registry is ${describe(now)} after the restore`;
}

function onSignal(sig) {
  console.error(`\n!! ${sig}: restoring the user PATH and removing the sandbox`);
  try {
    if (originalForSignal) restoreUserPath(originalForSignal);
  } catch {
    /* nothing more we can do here */
  }
  try {
    cleanup();
  } catch {
    /* nothing more we can do here */
  }
  process.exit(130);
}

function main() {
  if (process.platform !== "win32") {
    console.log("SKIP: this e2e only runs on Windows (the uninstall hook is NSIS-only)");
    return 0;
  }
  if (!APPDATA) {
    console.error("APPDATA is not set");
    return 1;
  }
  for (const f of [NSH, PS1]) {
    if (!fs.existsSync(f)) {
      console.error(`missing ${f}`);
      return 1;
    }
  }
  const makensis = findMakensis();
  const std = findStdUtils();
  if (!makensis) {
    console.error("makensis not found in the electron-builder cache (set DSH_DESKTOP_TEST_MAKENSIS)");
    return 1;
  }
  if (!fs.existsSync(std.nsh) || !std.pluginDir) {
    console.error("StdUtils.nsh / StdUtils.dll not found (node_modules + electron-builder cache)");
    return 1;
  }

  const orig = readKey(USER_PATH_KEY);
  if (!orig || orig.error) {
    console.error(`refusing to run: cannot read ${USER_PATH_KEY}\\Path (${describe(orig)})`);
    return 1;
  }
  if (orig.value.split(";").some((entry) => entry.length === 0)) {
    // The hook drops empty segments once it changes anything, so a PATH with
    // them could not be restored byte for byte by the hook itself. Do not
    // rewrite such a PATH for a test.
    console.error("refusing to run: the user PATH has empty segments (a test rewrite could not be undone exactly)");
    return 1;
  }
  originalForSignal = orig;
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  fs.writeFileSync(BACKUP_FILE, JSON.stringify({
    key: USER_PATH_KEY,
    type: orig.type,
    value: orig.value,
    at: new Date().toISOString()
  }, null, 2), "utf8");
  const systemBefore = readSystemPath();

  try {
    head("preflight");
    note(`original user PATH: ${describe(orig)} (backup: ${BACKUP_FILE})`);
    note(`makensis: ${makensis}`);
    const built = buildHarness(std, makensis);
    check("harness compiles with -WX (the shipped installer.nsh is warning-free)", built.status === 0,
      built.status === 0 ? "" : (built.stdout + "\n" + built.stderr).slice(-600));
    if (built.status !== 0) return finish(orig, systemBefore);

    // ---- R1: 真实卸载器 + 真实用户 PATH，happy path ------------------------
    head("R1 real uninstaller: the published entry + shim go, everything else stays byte-identical");
    publishSandbox();
    const variant = `${SHIM_DIR.replace(/\\/g, "/").toUpperCase()}\\`;
    const published = `${SHIM_DIR};${orig.value};${variant}`;
    const expected = cliPath.removePathEntry(published, SHIM_DIR, { win: true, delimiter: ";" });
    writeValue(USER_PATH_KEY, orig.type, published);
    check("R1 preflight: the user PATH now holds the sandbox dir twice (once in another spelling)",
      samePath(readKey(USER_PATH_KEY), { type: orig.type, value: published }), describe(readKey(USER_PATH_KEY)));
    check("R1 reference: cli-path.js removePathEntry() predicts exactly the original value",
      expected.changed === true && expected.value === orig.value, `changed=${expected.changed}`);
    const inst1 = installHarness();
    check("R1 the test installer ran and wrote Uninstall.exe", inst1.ok,
      inst1.ok ? "" : `status=${inst1.r.status} ${inst1.r.stderr}`);
    const un1 = uninstallHarness([]);
    check("R1 the uninstaller reached the end of its uninstall section", un1.code !== null,
      un1.code === null ? `status=${un1.r.status} ${un1.r.stderr}` : "");
    check("R1 the hook's exit code is 0", un1.code === "0", un1.code);
    const after1 = readKey(USER_PATH_KEY);
    check("R1 registry type is unchanged", !!after1 && after1.type === orig.type, describe(after1));
    check("R1 registry value === the original, byte for byte", !!after1 && after1.value === orig.value,
      after1 && !after1.error ? `len=${after1.value.length}` : describe(after1));
    check("R1 no sandbox entry is left in the user PATH",
      !!after1 && !after1.error && !after1.value.toLowerCase().includes(SANDBOX_NAME.toLowerCase()));
    check("R1 %VAR% stayed unexpanded",
      !!after1 && !after1.error && after1.value === orig.value && (!orig.value.includes("%") || after1.value.includes("%")));
    check("R1 shim files, backup, state and the backup dir are gone", sandboxGone(), sandboxLeftovers().join(", "));
    note(`$PLUGINSDIR was ${readDiag(PLUGINDIR_FILE) || "(not recorded)"}`);

    // ---- R2: 什么都没发布，卸载也什么都不改 -------------------------------
    head("R2 real uninstaller: nothing published -> nothing changes");
    check("R2 preflight: nothing of the published state is left and the user PATH is the original",
      sandboxGone() && samePath(readKey(USER_PATH_KEY), orig), sandboxLeftovers().join(", "));
    const inst2 = installHarness();
    check("R2 the test installer ran", inst2.ok, inst2.ok ? "" : inst2.r.stderr);
    const un2 = uninstallHarness([]);
    check("R2 the hook's exit code is 0", un2.code === "0", un2.code);
    check("R2 user PATH unchanged (type + value)", samePath(readKey(USER_PATH_KEY), orig), describe(readKey(USER_PATH_KEY)));
    check("R2 nothing new appeared under APPDATA", sandboxGone(), sandboxLeftovers().join(", "));

    // ---- R3: 升级（--updated）一律跳过 -------------------------------------
    head("R3 real uninstaller with --updated (an upgrade): nothing is touched");
    publishSandbox();
    const published3 = `${SHIM_DIR};${orig.value}`;
    writeValue(USER_PATH_KEY, orig.type, published3);
    const inst3 = installHarness();
    check("R3 the test installer ran", inst3.ok, inst3.ok ? "" : inst3.r.stderr);
    const un3 = uninstallHarness(["--updated"]);
    check("R3 the hook did not run at all", un3.code === "not-run", un3.code);
    check("R3 the user PATH still holds the entry",
      samePath(readKey(USER_PATH_KEY), { type: orig.type, value: published3 }), describe(readKey(USER_PATH_KEY)));
    check("R3 shim, backup and state are untouched", sandboxKept(), keptDetail());
    const restored3 = restoreUserPath(orig);
    check("R3 manual restore brought the original back", restored3 === null, restored3 || "");

    // ---- R4: 应用数据已被卸载器删掉（--delete-app-data）→ PATH 条目仍要清 ----
    head("R4 real uninstaller after the app data was deleted: the PATH entry still goes");
    publishSandbox();
    const published4 = `${SHIM_DIR};${orig.value}`;
    writeValue(USER_PATH_KEY, orig.type, published4);
    fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true }); // what --delete-app-data does before customUnInstall
    check("R4 preflight: the sandbox (shim included) is gone, the PATH still points at it",
      !fs.existsSync(SANDBOX_ROOT) && samePath(readKey(USER_PATH_KEY), { type: orig.type, value: published4 }));
    const inst4 = installHarness();
    check("R4 the test installer ran", inst4.ok, inst4.ok ? "" : inst4.r.stderr);
    const un4 = uninstallHarness([]);
    check("R4 the hook's exit code is 0", un4.code === "0", un4.code);
    check("R4 the user PATH is the original again (no dangling entry)",
      samePath(readKey(USER_PATH_KEY), orig), describe(readKey(USER_PATH_KEY)));
    check("R4 nothing was recreated under APPDATA", !fs.existsSync(SANDBOX_ROOT));

    // ---- S1: 直接跑脚本，沙箱注册表键，覆盖拼写变体 + 空段 -----------------
    head("S1 the shipped script against a sandbox hive: spellings, empty segments, parity with cli-path.js");
    publishSandbox();
    const value1 = [
      "C:\\keep me",
      "%USERPROFILE%\\tools",
      SHIM_DIR.replace(/\\/g, "/"),
      "",
      SHIM_DIR.toUpperCase(),
      `${SHIM_DIR}\\`,
      "C:\\last"
    ].join(";");
    writeValue(HIVE_KEY, "REG_EXPAND_SZ", value1);
    const exp1 = cliPath.removePathEntry(value1, SHIM_DIR, { win: true, delimiter: ";" });
    const s1 = runScript(["-ShimRel", SHIM_REL, "-AppProcess", NONE_PROCESS, "-HiveSubKey", HIVE_SUBKEY]);
    check("S1 exit code 0", s1.status === 0, s1.stdout || s1.stderr);
    check("S1 stdout says the entry was removed", s1.stdout.includes("user PATH entry removed"), s1.stdout);
    const h1 = readKey(HIVE_KEY);
    check("S1 hive value === cli-path.js removePathEntry() result", !!h1 && !h1.error && h1.value === exp1.value,
      h1 && !h1.error ? h1.value : describe(h1));
    check("S1 both spellings and the empty segment are gone",
      exp1.value === "C:\\keep me;%USERPROFILE%\\tools;C:\\last", exp1.value);
    check("S1 type stayed REG_EXPAND_SZ and %USERPROFILE% stayed unexpanded",
      !!h1 && !h1.error && h1.type === "REG_EXPAND_SZ" && h1.value.includes("%USERPROFILE%\\tools"), describe(h1));
    check("S1 shim, backup and state are gone", sandboxGone(), sandboxLeftovers().join(", "));

    // ---- S2: 值类型不对 → 拒绝，什么都不改 ---------------------------------
    head("S2 unexpected value type: refuse and change nothing");
    publishSandbox();
    run("reg.exe", ["add", HIVE_KEY, "/v", "Path", "/t", "REG_DWORD", "/d", "1", "/f"]);
    const s2 = runScript(["-ShimRel", SHIM_REL, "-AppProcess", NONE_PROCESS, "-HiveSubKey", HIVE_SUBKEY]);
    check("S2 exit code 1", s2.status === 1, `${s2.status} ${s2.stdout}`);
    check("S2 the reason names the unexpected type", s2.stdout.includes("unexpected Path type"), s2.stdout);
    const h2 = readKey(HIVE_KEY);
    check("S2 the value is still REG_DWORD (the product parser still rejects it)",
      !!h2 && !!h2.error && h2.error.includes("REG_DWORD"), JSON.stringify(h2));
    check("S2 shim, backup and state were kept", sandboxKept(), keptDetail());
    check("S2 the real user PATH was not touched", samePath(readKey(USER_PATH_KEY), orig));

    // ---- S3: 键读不到 → 拒绝，什么都不改 -----------------------------------
    head("S3 unreadable key: refuse and change nothing");
    publishSandbox();
    const value3 = `${SHIM_DIR};C:\\keep`;
    writeValue(HIVE_KEY, "REG_EXPAND_SZ", value3);
    const s3 = runScript(["-ShimRel", SHIM_REL, "-AppProcess", NONE_PROCESS, "-HiveSubKey", `Software\\${SANDBOX_NAME}\\nokey`]);
    check("S3 exit code 1", s3.status === 1, `${s3.status} ${s3.stdout}`);
    check("S3 the reason is the unreadable key", s3.stdout.includes("cannot open the environment key"), s3.stdout);
    const h3 = readKey(HIVE_KEY);
    check("S3 the readable hive still holds the entry", !!h3 && !h3.error && h3.value === value3, describe(h3));
    check("S3 shim, backup and state were kept", sandboxKept(), keptDetail());

    // ---- S4: 应用还在跑 → 拒绝，什么都不改 ---------------------------------
    head("S4 the app is still running: refuse and change nothing");
    const running = pickRunningProcess();
    note(`using the running process "${running}" as the app name`);
    const s4 = runScript(["-ShimRel", SHIM_REL, "-AppProcess", running, "-HiveSubKey", HIVE_SUBKEY]);
    check("S4 exit code 1", s4.status === 1, `${s4.status} ${s4.stdout}`);
    check("S4 the reason is the running process", s4.stdout.includes("still running"), s4.stdout);
    const h4 = readKey(HIVE_KEY);
    check("S4 the hive is unchanged", !!h4 && !h4.error && h4.value === value3, describe(h4));
    check("S4 shim, backup and state were kept", sandboxKept(), keptDetail());

    // ---- S5: 三个入口守卫 ---------------------------------------------------
    head("S5 the three entry guards: outside APPDATA / no shim dir / APPDATA unset");
    const s5a = runScript(["-ShimRel", "..\\evil", "-AppProcess", NONE_PROCESS, "-HiveSubKey", HIVE_SUBKEY]);
    check("S5a a shim dir outside APPDATA is refused",
      s5a.status === 1 && s5a.stdout.includes("outside APPDATA"), `${s5a.status} ${s5a.stdout}`);
    const s5b = runScript(["-ShimRel", "", "-AppProcess", NONE_PROCESS, "-HiveSubKey", HIVE_SUBKEY]);
    check("S5b an empty shim dir is refused",
      s5b.status === 1 && s5b.stdout.includes("no shim directory"), `${s5b.status} ${s5b.stdout}`);
    const s5c = runScript(["-ShimRel", SHIM_REL, "-AppProcess", NONE_PROCESS, "-HiveSubKey", HIVE_SUBKEY],
      Object.assign({}, process.env, { APPDATA: "" }));
    check("S5c an unset APPDATA is refused",
      s5c.status === 1 && s5c.stdout.includes("APPDATA is not set"), `${s5c.status} ${s5c.stdout}`);
    const h5 = readKey(HIVE_KEY);
    check("S5 the hive is unchanged", !!h5 && !h5.error && h5.value === value3, describe(h5));
    check("S5 shim, backup and state were kept", sandboxKept(), keptDetail());

    // ---- S6: 键里根本没有 Path 值 → 视为「无需改 PATH」，但残留照清 --------
    head("S6 the key holds no Path value: the PATH is left alone, the leftovers still go");
    run("reg.exe", ["delete", HIVE_KEY, "/v", "Path", "/f"]);
    run("reg.exe", ["add", HIVE_KEY, "/v", "TEMP", "/t", "REG_SZ", "/d", "keep-me", "/f"]);
    const s6 = runScript(["-ShimRel", SHIM_REL, "-AppProcess", NONE_PROCESS, "-HiveSubKey", HIVE_SUBKEY]);
    check("S6 exit code 0", s6.status === 0, `${s6.status} ${s6.stdout}`);
    check("S6 stdout says there was nothing to clean", s6.stdout.includes("nothing to clean"), s6.stdout);
    check("S6 no Path value was created", readKey(HIVE_KEY) === null, JSON.stringify(readKey(HIVE_KEY)));
    check("S6 shim, backup and state are gone", sandboxGone(), sandboxLeftovers().join(", "));

    // ---- S7: REG_SZ 的类型也要原样保留 ------------------------------------
    head("S7 a REG_SZ Path keeps its type");
    publishSandbox();
    const value7 = `${SHIM_DIR};C:\\keep;%USERPROFILE%\\x`;
    writeValue(HIVE_KEY, "REG_SZ", value7);
    const s7 = runScript(["-ShimRel", SHIM_REL, "-AppProcess", NONE_PROCESS, "-HiveSubKey", HIVE_SUBKEY]);
    check("S7 exit code 0", s7.status === 0, `${s7.status} ${s7.stdout}`);
    const h7 = readKey(HIVE_KEY);
    check("S7 the type is still REG_SZ and the rest is byte-identical",
      !!h7 && !h7.error && h7.type === "REG_SZ" && h7.value === "C:\\keep;%USERPROFILE%\\x", describe(h7));
    check("S7 shim, backup and state are gone", sandboxGone(), sandboxLeftovers().join(", "));
  } finally {
    // Whatever happened above, the machine goes back to the original state.
    const restored = restoreUserPath(orig);
    if (restored) console.error(`!! could not restore the user PATH: ${restored}`);
    cleanup();
  }

  return finish(orig, systemBefore);
}

function finish(orig, systemBefore) {
  head("final: the machine is back to the original state");
  const now = readKey(USER_PATH_KEY);
  check("user PATH === the original (type + raw value)", samePath(now, orig), describe(now));
  check("no sandbox entry is left in the user PATH",
    !!now && !now.error && !now.value.toLowerCase().includes("dsh-uninstall-e2e"));
  const systemNow = readSystemPath();
  check("the system PATH was never touched",
    (systemBefore === null && systemNow === null) || samePath(systemBefore, systemNow),
    `${describe(systemBefore)} -> ${describe(systemNow)}`);
  check("the sandbox directory is gone", !fs.existsSync(SANDBOX_ROOT));
  const hive = readKey(HIVE_KEY);
  check("the sandbox registry tree is gone", !!hive && !!hive.error, JSON.stringify(hive));
  check("the work directory is gone", !fs.existsSync(WORK));
  // The PATH was rewritten during the run (and put back by hand): tell
  // Windows once, so terminals started from now on see the original.
  broadcastEnvChange();

  const failed = assertions.filter((a) => !a.ok);
  const report = {
    at: new Date().toISOString(),
    original: { type: orig.type, length: orig.value.length },
    passed: assertions.length - failed.length,
    failed: failed.length,
    assertions
  };
  try {
    fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2), "utf8");
  } catch {
    /* the report is a convenience, not a gate */
  }
  console.log(`\n${failed.length === 0 ? "E2E RESULT: PASS" : "E2E RESULT: FAIL"} — ${report.passed}/${assertions.length} assertions`);
  if (failed.length) {
    for (const f of failed) console.log(`  FAIL ${f.label}${f.detail ? " — " + f.detail : ""}`);
  }
  return failed.length === 0 ? 0 : 1;
}

process.exit(main());
