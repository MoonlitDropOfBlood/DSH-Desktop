"use strict";

/**
 * Regression lock for cli-path.js — the `dsh` CLI on the user's PATH.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * cli-path.js owns the two scariest pieces of the desktop shell: it edits
 * the USER's environment (HKCU\Environment\Path on Windows, the shell rc
 * files on macOS/Linux) and it ships the launcher that runs the DSH core.
 * A regression here does not throw — it silently breaks the user's shell
 * (a quoted PATH entry, a truncated registry value, a duplicated PATH
 * entry that grows on every new terminal, a frozen %USERPROFILE%).
 *
 * The module was written to be testable: the pure functions are exported
 * and every side effect takes its I/O as an argument ({ fs, execFile,
 * platform, home }). This test therefore drives it from three angles:
 *
 *   1. PURE FUNCTIONS — parsing, comparison, rendering (no I/O at all).
 *   2. INJECTABLE I/O — a fake execFile for the registry helpers and the
 *      REAL fs inside a throwaway temp directory for the rc / symlink work.
 *   3. REAL SUBPROCESSES — the generated rc block is actually SOURCED by
 *      `sh`, and the generated shim is actually EXECUTED (arguments and
 *      exit code must survive the round trip).
 *
 * The tests run on Windows AND on Linux (CI is ubuntu-latest + Node 20).
 * Platform-specific branches are skipped explicitly (a `skip` line, never
 * a failure) — but the LOGIC is platform independent and is always
 * exercised: the rc targets / shim rendering are checked for all three
 * platforms from one host.
 *
 * Zero dependencies: Node built-ins only.
 */

const path = require("path");
const os = require("os");
const fs = require("fs");
const { spawnSync } = require("child_process");

const cli = require("../cli-path.js");

// ---- tiny assertion harness ------------------------------------------------

let failures = 0;
let skipped = 0;

function ok(cond, label) {
  if (cond) {
    console.log("ok   " + label);
    return true;
  }
  failures++;
  console.log("FAIL " + label);
  return false;
}

function eq(actual, expected, label) {
  if (Object.is(actual, expected)) {
    console.log("ok   " + label);
    return true;
  }
  failures++;
  console.log("FAIL " + label);
  console.error("     expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
  return false;
}

function eqJson(actual, expected, label) {
  return eq(JSON.stringify(actual), JSON.stringify(expected), label);
}

function skip(label, reason) {
  skipped++;
  console.log("skip  " + label + " (" + reason + ")");
}

function section(title) {
  console.log("\n-- " + title + " --");
}

/** JSON.parse that returns null instead of throwing (the shim's output). */
function parseJson(text) {
  try {
    return JSON.parse(String(text).trim());
  } catch {
    return null;
  }
}

// ---- temp dir helpers ------------------------------------------------------

const tempDirs = [];

function tempDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-clipath-" + tag + "-"));
  tempDirs.push(dir);
  return dir;
}

function cleanupTempDirs() {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Can this host create file symlinks? (Windows needs a privilege.) */
function symlinksSupported() {
  const dir = tempDir("symprobe");
  const target = path.join(dir, "target");
  const link = path.join(dir, "link");
  fs.writeFileSync(target, "x", "utf8");
  try {
    fs.symlinkSync(target, link, "file");
    return true;
  } catch {
    return false;
  }
}

const HAS_SYMLINKS = symlinksSupported();

// =============================================================================
// The tests themselves live in an async main() — the I/O helpers are
// promise-based, and CommonJS forbids a top-level await.
// =============================================================================

async function main() {

// ---- 1. PURE FUNCTIONS ------------------------------------------------------

section("module contract");

for (const name of [
  "parsePathEntries", "pathEntryIndex", "prependPathEntry", "removePathEntry",
  "parseRegQueryPath", "renderWinCmdShim", "renderPosixShim", "renderRcBlock",
  "applyRcBlock", "stripRcBlock", "rcTargets", "fallbackBinDir",
  "readUserPathWin", "writeUserPathWin", "broadcastEnvChangeWin",
  "applyRcFiles", "removeRcFiles", "ensureFallbackSymlink", "removeFallbackSymlink"
]) {
  ok(typeof cli[name] === "function", "cli-path.js exports " + name + "()");
}
eq(typeof cli.RC_BEGIN, "string", "RC_BEGIN is a string");
eq(typeof cli.RC_END, "string", "RC_END is a string");
ok(cli.RC_BEGIN.length > 0 && cli.RC_END.length > 0, "RC markers are non-empty");

section("parsePathEntries");

eqJson(cli.parsePathEntries("", ":"), [], "empty string → no entries");
eqJson(cli.parsePathEntries(null, ":"), [], "non-string → no entries");
eqJson(cli.parsePathEntries("a", ":"), ["a"], "single entry");
eqJson(cli.parsePathEntries("a:b", ":"), ["a", "b"], "two entries");
eqJson(cli.parsePathEntries("a:b:", ":"), ["a", "b"], "trailing separator is dropped");
eqJson(cli.parsePathEntries("a::b", ":"), ["a", "b"], "empty segments are dropped");
eqJson(cli.parsePathEntries(":a:b:", ":"), ["a", "b"], "leading/trailing separators are dropped");
eqJson(cli.parsePathEntries("a;b", ";"), ["a", "b"], "custom delimiter ';'");
eqJson(cli.parsePathEntries("a;b", ":"), ["a;b"], "a different delimiter is not split");
eqJson(cli.parsePathEntries(" a : b ", ":"), [" a ", " b "], "entries are NOT trimmed (spaces belong to the path)");
eqJson(cli.parsePathEntries("C:\\a;C:\\b", ";"), ["C:\\a", "C:\\b"], "windows-style value with ';'");
eqJson(cli.parsePathEntries("a:b", ""), ["a", "b"], "an empty delimiter falls back to ':'");

section("pathEntryIndex");

eq(cli.pathEntryIndex("C:\\a;C:\\b", "C:\\b", { win: true, delimiter: ";" }), 1, "windows: found at index 1");
eq(cli.pathEntryIndex("C:\\a;C:\\b", "c:\\b", { win: true, delimiter: ";" }), 1, "windows: case-insensitive");
eq(cli.pathEntryIndex("C:/a;C:\\b", "C:\\a", { win: true, delimiter: ";" }), 0, "windows: '/' and '\\' are the same separator");
eq(cli.pathEntryIndex("C:\\a\\;C:\\b", "C:\\a", { win: true, delimiter: ";" }), 0, "windows: a trailing separator is irrelevant");
eq(cli.pathEntryIndex("C:\\a", "C:\\b", { win: true, delimiter: ";" }), -1, "windows: absent → -1");
eq(cli.pathEntryIndex("/usr/bin:/usr/local", "/usr/local", {}), 1, "posix: found at index 1");
eq(cli.pathEntryIndex("/usr/Bin", "/usr/bin", {}), -1, "posix: case-sensitive");
eq(cli.pathEntryIndex("/usr/bin/", "/usr/bin", {}), 0, "posix: a trailing '/' is ignored");
eq(cli.pathEntryIndex("/usr/bin", "/usr/bin/", {}), 0, "posix: a trailing '/' on the target is ignored");
eq(cli.pathEntryIndex("/usr/bin", "/usr/local/bin", {}), -1, "posix: absent → -1");
eq(cli.pathEntryIndex("C:\\a;C:\\b", "C:\\b", { win: true }), 1, "windows: the delimiter defaults to ';'");
eq(cli.pathEntryIndex("/a:/b", "/b", { win: false }), 1, "posix: the delimiter defaults to ':'");
eq(cli.pathEntryIndex("C:\\a", "", { win: true }), -1, "an empty target is never found");

section("prependPathEntry");

{
  const r = cli.prependPathEntry("C:\\x", "C:\\shim", { win: true, delimiter: ";" });
  eq(r.value, "C:\\shim;C:\\x", "absent → prepended");
  eq(r.changed, true, "absent → changed");
  eq(r.error, null, "absent → no error");
}
{
  const original = "C:\\shim;C:\\x";
  const r = cli.prependPathEntry(original, "C:\\shim", { win: true, delimiter: ";" });
  eq(r.value, original, "already first → the value is byte-identical");
  eq(r.changed, false, "already first → changed=false");
  eq(r.error, null, "already first → no error");
}
{
  const r = cli.prependPathEntry("C:\\a;C:\\shim;C:\\shim;C:\\b", "C:\\shim", { win: true, delimiter: ";" });
  eq(r.value, "C:\\shim;C:\\a;C:\\b", "present later → moved to the front, duplicates dropped");
  eq(r.changed, true, "present later → changed");
}
{
  const r = cli.prependPathEntry("", "C:\\shim", { win: true, delimiter: ";" });
  eq(r.value, "C:\\shim", "an empty value → the result is just the directory");
  eq(r.changed, true, "an empty value → changed");
}
{
  const original = "C:\\a";
  const r = cli.prependPathEntry(original, "C:\\shim", { win: true, delimiter: ";", maxLength: 8 });
  eq(r.error, "too-long", "maxLength exceeded → error 'too-long'");
  eq(r.value, original, "maxLength exceeded → the original value is untouched");
  eq(r.changed, false, "maxLength exceeded → changed=false");
}
{
  const r = cli.prependPathEntry("C:\\a;", "C:\\shim", { win: true, delimiter: ";" });
  eq(r.value, "C:\\shim;C:\\a", "the result never ends with a separator");
  ok(r.value.indexOf('"') < 0, "the result is never quoted");
}
{
  const original = "C:\\%USERPROFILE%\\bin;C:\\Program Files\\x";
  const r = cli.prependPathEntry(original, "C:\\shim", { win: true, delimiter: ";" });
  eq(r.value, "C:\\shim;C:\\%USERPROFILE%\\bin;C:\\Program Files\\x",
    "%USERPROFILE% and entries with spaces are preserved byte for byte");
}
{
  const r = cli.prependPathEntry("C:\\a", "", { win: true });
  eq(r.error, "invalid-dir", "an empty directory is rejected");
  eq(r.changed, false, "an empty directory changes nothing");
}
{
  const r = cli.prependPathEntry("/usr/bin", "/opt/dsh", {});
  eq(r.value, "/opt/dsh:/usr/bin", "posix: prepended with ':'");
}

section("removePathEntry");

{
  const r = cli.removePathEntry("a;X;b;x", "x", { win: true, delimiter: ";" });
  eq(r.value, "a;b", "every occurrence is removed (windows comparison is case-insensitive)");
  eq(r.changed, true, "removed → changed");
}
{
  const r = cli.removePathEntry("a;b", "c", { win: true, delimiter: ";" });
  eq(r.value, "a;b", "no match → the value is unchanged");
  eq(r.changed, false, "no match → changed=false");
}
{
  const r = cli.removePathEntry("x;x", "x", { win: true, delimiter: ";" });
  eq(r.value, "", "removing everything yields an empty string (not a lone separator)");
  eq(r.changed, true, "removing everything → changed");
}
{
  const r = cli.removePathEntry("/usr/bin:/opt/x", "/opt/x", {});
  eq(r.value, "/usr/bin", "posix: the entry is removed");
}

section("parseRegQueryPath");

{
  const out = "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\a;C:\\b\r\n\r\n";
  eqJson(cli.parseRegQueryPath(out), { type: "REG_EXPAND_SZ", value: "C:\\a;C:\\b" },
    "standard reg query output (CRLF)");
}
{
  const out = "HKEY_CURRENT_USER\\Environment\n    Path    REG_SZ    C:\\Program Files\\x\n";
  eqJson(cli.parseRegQueryPath(out), { type: "REG_SZ", value: "C:\\Program Files\\x" },
    "a value containing spaces is taken verbatim");
}
{
  const out = "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ\r\n";
  eqJson(cli.parseRegQueryPath(out), { type: "REG_SZ", value: "" }, "an empty value stays empty");
}
{
  const out = "HKEY_CURRENT_USER\\Environment\r\n    PATH    REG_SZ    C:\\x\r\n";
  eqJson(cli.parseRegQueryPath(out), { type: "REG_SZ", value: "C:\\x" }, "the value name is matched case-insensitively");
}
{
  const out = "HKEY_CURRENT_USER\\Environment\r\n    Path2   REG_SZ    C:\\x\r\n";
  eq(cli.parseRegQueryPath(out), null, "a different value name is ignored");
}
{
  const out = "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_DWORD    5\r\n";
  eq(cli.parseRegQueryPath(out), null, "a different value type is ignored");
}
{
  const out = "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    C:\\REG_SZ stuff\r\n";
  eqJson(cli.parseRegQueryPath(out), { type: "REG_SZ", value: "C:\\REG_SZ stuff" },
    "a value that contains the text 'REG_SZ' is not mis-parsed");
}
eq(cli.parseRegQueryPath("garbage output"), null, "garbage output → null");
eq(cli.parseRegQueryPath(""), null, "empty output → null");
eq(cli.parseRegQueryPath(null), null, "no output → null");

section("parseUserPathListing");

{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n"
    + "    TEMP    REG_SZ    C:\\Temp\r\n"
    + "    Path    REG_EXPAND_SZ    C:\\a;C:\\b\r\n";
  eqJson(cli.parseUserPathListing(listing), { type: "REG_EXPAND_SZ", value: "C:\\a;C:\\b" },
    "a whole-key listing → the Path value is picked out");
}
{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n"
    + "    TEMP    REG_SZ    C:\\Temp\r\n"
    + "    Path    REG_SZ    C:\\Program Files\\x\r\n";
  eqJson(cli.parseUserPathListing(listing), { type: "REG_SZ", value: "C:\\Program Files\\x" },
    "a value containing spaces is taken verbatim");
}
{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ\r\n";
  eqJson(cli.parseUserPathListing(listing), { type: "REG_SZ", value: "" }, "an empty value stays empty");
}
{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    \r\n";
  eqJson(cli.parseUserPathListing(listing), { type: "REG_SZ", value: "" }, "a whitespace-only value is empty");
}
{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n"
    + "    TEMP    REG_SZ    C:\\Temp\r\n"
    + "    Path    REG_EXPAND_SZ    C:\\a;C:\\b\r\n";
  eqJson(cli.parseUserPathListing(listing), { type: "REG_EXPAND_SZ", value: "C:\\a;C:\\b" },
    "a CRLF listing is parsed");
}
{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n    TEMP    REG_SZ    C:\\Temp\r\n";
  eq(cli.parseUserPathListing(listing), null, "a listing WITHOUT a Path value → null (not an error)");
}
{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_DWORD    5\r\n";
  const parsed = cli.parseUserPathListing(listing);
  ok(!!parsed && typeof parsed.error === "string", "a Path with an unsupported type → { error }");
  ok(parsed.error.indexOf("REG_DWORD") >= 0, "the error names the offending type");
  eq(parsed.type, undefined, "a Path with an unsupported type carries no type");
  eq(parsed.value, undefined, "a Path with an unsupported type carries no value");
}
{
  const listing = "HKEY_CURRENT_USER\\Environment\r\n    PATH    REG_EXPAND_SZ    C:\\x\r\n";
  eqJson(cli.parseUserPathListing(listing), { type: "REG_EXPAND_SZ", value: "C:\\x" },
    "the value name is matched case-insensitively");
}
eq(cli.parseUserPathListing(""), null, "an empty listing → null");
eq(cli.parseUserPathListing(null), null, "no listing → null");
eq(cli.parseUserPathListing("garbage output"), null, "unparseable output → null");

section("renderWinCmdShim");

{
  const shim = cli.renderWinCmdShim({ node: "C:\\app\\node.exe", bin: "C:\\app\\bin.js" });
  const lines = shim.split("\n");
  ok(lines[0] === "@echo off", "the cmd shim starts with '@echo off'");
  ok(shim.includes('set "DSH_NODE=C:\\app\\node.exe"'), "DSH_NODE is set in double quotes");
  ok(shim.includes('set "DSH_BIN=C:\\app\\bin.js"'), "DSH_BIN is set in double quotes");
  ok(shim.includes('if not exist "%DSH_NODE%"'), "the node existence check uses the quoted variable");
  ok(shim.includes('if not exist "%DSH_BIN%"'), "the bin existence check uses the quoted variable");
  ok(shim.includes("bundled Node not found"), "the friendly 'node missing' error is present");
  ok(shim.includes("DSH core not installed or updating"), "the friendly 'core missing' error is present");
  ok(shim.includes('if "0"=="1" set "ELECTRON_RUN_AS_NODE=1"'), "runAsNode=false → the ELECTRON_RUN_AS_NODE switch is off");
  const last = lines[lines.length - 2];
  eq(last, '"%DSH_NODE%" --expose-internals "%DSH_BIN%" %*', "the last command runs node with --expose-internals and %*");
  ok(last.indexOf("--expose-internals") < last.indexOf("%DSH_BIN%"), "--expose-internals comes BEFORE the bin");
  eq(lines[lines.length - 1], "", "the cmd shim ends with a newline");
  ok(shim.indexOf("endlocal") < 0, "the cmd shim contains no 'endlocal' (it would swallow the errorlevel)");
  ok(shim.indexOf("dsh.prev") < 0, "the cmd shim never points at the parked dsh.prev tree");
}
{
  const shim = cli.renderWinCmdShim({ node: "C:\\a b\\node.exe", bin: "C:\\x\\bin.js", runAsNode: true });
  ok(shim.includes('if "1"=="1" set "ELECTRON_RUN_AS_NODE=1"'), "runAsNode=true → the ELECTRON_RUN_AS_NODE switch is on");
}
{
  const shim = cli.renderWinCmdShim({ node: "C:\\pct 100%\\node.exe", bin: "C:\\x\\bin.js" });
  ok(shim.includes("100%%"), "'%' is escaped as '%%' inside a cmd batch file");
  ok(shim.indexOf("100%\\") < 0, "no single '%' survives in the cmd shim");
}

section("renderPosixShim");

{
  const shim = cli.renderPosixShim({ node: "/app/node", bin: "/app/bin.js" });
  const lines = shim.split("\n");
  ok(lines[0] === "#!/bin/sh", "the posix shim starts with a shebang");
  ok(shim.includes("DSH_NODE='/app/node'"), "DSH_NODE is set in single quotes");
  ok(shim.includes("DSH_BIN='/app/bin.js'"), "DSH_BIN is set in single quotes");
  ok(shim.includes("bundled Node not found"), "the friendly 'node missing' error is present");
  ok(shim.includes("DSH core not installed or updating"), "the friendly 'core missing' error is present");
  ok(shim.includes('if [ ! -e "$DSH_NODE" ]'), "the node check uses the quoted variable");
  ok(shim.includes('if [ ! -f "$DSH_BIN" ]'), "the bin check uses the quoted variable");
  ok(shim.includes('if [ "0" = "1" ]'), "runAsNode=false → the ELECTRON_RUN_AS_NODE switch is off");
  const last = lines[lines.length - 2];
  eq(last, 'exec "$DSH_NODE" --expose-internals "$DSH_BIN" "$@"', "the last command execs node with --expose-internals and \"$@\"");
  ok(last.indexOf("--expose-internals") < last.indexOf("$DSH_BIN"), "--expose-internals comes BEFORE the bin");
  eq(lines[lines.length - 1], "", "the posix shim ends with a newline");
  ok(shim.indexOf("endlocal") < 0, "the posix shim contains no 'endlocal'");
  ok(shim.indexOf("dsh.prev") < 0, "the posix shim never points at the parked dsh.prev tree");
}
{
  const shim = cli.renderPosixShim({ node: "/app/node", bin: "/app/bin.js", runAsNode: true });
  ok(shim.includes('if [ "1" = "1" ]'), "runAsNode=true → the ELECTRON_RUN_AS_NODE switch is on");
}
{
  const shim = cli.renderPosixShim({ node: "/it's/node", bin: "/a`b/bin.js" });
  ok(shim.includes("DSH_NODE='/it'\\''s/node'"), "a single quote is escaped as '\\''");
  ok(shim.includes("DSH_BIN='/a`b/bin.js'"), "a backtick needs no escaping inside single quotes");
}

section("renderRcBlock / applyRcBlock / stripRcBlock");

{
  const block = cli.renderRcBlock("/opt/dsh/bin");
  ok(block.includes(cli.RC_BEGIN), "the rc block starts with RC_BEGIN");
  ok(block.includes(cli.RC_END), "the rc block ends with RC_END");
  ok(block.includes('case ":$PATH:" in *":/opt/dsh/bin:"*) ;; *) PATH="/opt/dsh/bin:$PATH" ;; esac'),
    "the block prepends the directory exactly once (the case guard)");
  ok(block.includes("export PATH"), "the block exports PATH");
  ok(block.endsWith("\n"), "the rc block ends with a newline");
}
{
  const block = cli.renderRcBlock("/opt/dsh/bin/");
  ok(block.includes('*":/opt/dsh/bin:"*'), "a trailing '/' is removed from the directory");
  ok(block.indexOf("/opt/dsh/bin/") < 0, "no trailing '/' survives in the block");
}
{
  const e = "/opt/my bin";
  const block = cli.renderRcBlock("/opt/my bin");
  ok(block.includes(`PATH="${e}:$PATH"`), "a directory with a space is kept as-is");
}
{
  const block = cli.renderRcBlock("/opt/$HOME");
  ok(block.includes("/opt/\\$HOME"), "a '$' is escaped");
}
{
  const block = cli.renderRcBlock("/opt/`x`");
  ok(block.includes("/opt/\\`x\\`"), "a backtick is escaped");
}
{
  const block = cli.renderRcBlock('/opt/"q"');
  ok(block.includes('/opt/\\"q\\"'), "a double quote is escaped");
}
{
  const block = cli.renderRcBlock("/opt\\win");
  ok(block.includes("/opt\\\\win"), "a backslash is escaped");
}
{
  const original = "export A=1\n";
  const applied = cli.applyRcBlock(original, "/opt/dsh/bin");
  ok(applied.changed, "applyRcBlock reports a change");
  ok(applied.text.startsWith("export A=1\n"), "the content outside the block is preserved byte for byte");
  ok(applied.text.endsWith(cli.renderRcBlock("/opt/dsh/bin")), "the block is appended at the end");
  eq(applied.error, undefined, "a successful applyRcBlock carries no error field");
}
{
  const first = cli.applyRcBlock("export A=1\n", "/opt/dsh/bin");
  const second = cli.applyRcBlock(first.text, "/opt/dsh/bin");
  eq(second.changed, false, "applyRcBlock is idempotent (changed=false the second time)");
  eq(second.text, first.text, "applyRcBlock is idempotent (identical text)");
}
{
  const crlf = "export A=1\r\nexport B=2\r\n";
  const applied = cli.applyRcBlock(crlf, "/opt/dsh/bin");
  ok(applied.text.startsWith("export A=1\r\nexport B=2\r\n"), "a CRLF rc file keeps its line endings outside the block");
  const again = cli.applyRcBlock(applied.text, "/opt/dsh/bin");
  eq(again.changed, false, "a CRLF rc file is idempotent too");
}
{
  const text = "before\n" + cli.renderRcBlock("/opt/dsh/bin") + "\nafter\n";
  const stripped = cli.stripRcBlock(text);
  eq(stripped.changed, true, "stripRcBlock reports a change");
  eq(stripped.unterminated, false, "a complete block: unterminated=false");
  eq(stripped.text, "before\n\nafter\n", "everything outside the block is preserved byte for byte");
}
{
  const stripped = cli.stripRcBlock(cli.renderRcBlock("/opt/dsh/bin"));
  eq(stripped.text, "", "a file that holds nothing but the block collapses to an empty string");
  eq(stripped.unterminated, false, "a complete block: unterminated=false");
}
{
  const stripped = cli.stripRcBlock("nothing here\n");
  eq(stripped.changed, false, "a file without a block is not changed");
  eq(stripped.text, "nothing here\n", "a file without a block is returned unchanged");
  eq(stripped.unterminated, false, "a file without a block: unterminated=false");
}

// ---- an UNTERMINATED marker block is not ours: it must not be "stripped" ----
// (stripping it would swallow the user's own rc content — a data-loss bug)
{
  const broken = cli.RC_BEGIN + "\nexport FOO=1\n";
  const stripped = cli.stripRcBlock(broken);
  eq(stripped.text, broken, "an unterminated block: the text is byte-identical");
  eq(stripped.changed, false, "an unterminated block: changed=false");
  eq(stripped.unterminated, true, "an unterminated block: unterminated=true");
  const applied = cli.applyRcBlock(broken, "/opt/dsh/bin");
  eq(applied.text, broken, "applyRcBlock on an unterminated block: the text is byte-identical");
  eq(applied.changed, false, "applyRcBlock on an unterminated block: changed=false");
  eq(applied.error, "unterminated-block", "applyRcBlock on an unterminated block: error='unterminated-block'");
}
{
  // The marker line may carry a CRLF ending — it still counts as the marker.
  const broken = "before\n" + cli.RC_BEGIN + "\r\nexport FOO=1\r\n";
  const stripped = cli.stripRcBlock(broken);
  eq(stripped.unterminated, true, "an unterminated block (CRLF) is detected");
  eq(stripped.text, broken, "an unterminated block (CRLF): the text is byte-identical");
}

section("rcTargets / fallbackBinDir");

{
  const targets = cli.rcTargets("darwin", "/home/me");
  eqJson(targets.map((t) => t.file), ["/home/me/.zshrc", "/home/me/.bash_profile", "/home/me/.bashrc"],
    "darwin targets: .zshrc, .bash_profile, .bashrc");
  eqJson(targets.map((t) => t.create), [true, false, false], "darwin: only .zshrc may be created");
}
{
  const targets = cli.rcTargets("linux", "/home/me");
  eqJson(targets.map((t) => t.file), ["/home/me/.profile", "/home/me/.bashrc", "/home/me/.zshrc"],
    "linux targets: .profile, .bashrc, .zshrc");
  eqJson(targets.map((t) => t.create), [false, false, false], "linux: nothing is created");
}
{
  const targets = cli.rcTargets("win32", "C:\\Users\\me");
  eq(targets.length, 0, "win32 has no rc targets (the registry is used there)");
}
{
  const targets = cli.rcTargets("darwin", "C:\\Users\\me");
  eq(targets[0].file, "C:\\Users\\me\\.zshrc", "a windows-style home is joined with backslashes");
}
{
  const targets = cli.rcTargets("darwin", "/home/me");
  eq(targets[0].file, "/home/me/.zshrc", "a posix-style home is joined with slashes");
}
eq(cli.fallbackBinDir("linux", "/home/me"), "/home/me/.local/bin", "linux fallback bin dir");
eq(cli.fallbackBinDir("darwin", "/home/me"), null, "darwin has no fallback bin dir");
eq(cli.fallbackBinDir("win32", "C:\\Users\\me"), null, "win32 has no fallback bin dir");
eq(cli.fallbackBinDir("linux", "C:\\Users\\me"), "C:\\Users\\me\\.local\\bin", "a windows-style home keeps the windows separator");

// ---- 2. INJECTABLE I/O — the registry helpers (fake execFile) --------------

section("readUserPathWin");

function fakeExec(calls, result, shouldThrow) {
  return async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (shouldThrow) throw new Error("boom");
    return typeof result === "function" ? result(cmd, args) : result;
  };
}

const REG_LISTING = "HKEY_CURRENT_USER\\Environment\r\n"
  + "    TEMP    REG_SZ    C:\\Temp\r\n"
  + "    Path    REG_EXPAND_SZ    C:\\a;C:\\b\r\n"
  + "\r\n";

{
  const calls = [];
  const parsed = await cli.readUserPathWin({ execFile: fakeExec(calls, { stdout: REG_LISTING }) });
  eqJson(parsed, { type: "REG_EXPAND_SZ", value: "C:\\a;C:\\b" }, "the { stdout } shape is parsed");
  eq(calls[0].cmd, "reg.exe", "reg.exe is queried");
  eqJson(calls[0].args, ["query", "HKCU\\Environment"], "the reg query argv lists the WHOLE key (no /v Path)");
}
{
  const calls = [];
  const parsed = await cli.readUserPathWin({ execFile: fakeExec(calls, REG_LISTING) });
  eqJson(parsed, { type: "REG_EXPAND_SZ", value: "C:\\a;C:\\b" }, "a plain string return is parsed too");
}
{
  // The key lists fine and holds no Path value → null (NOT an error): the
  // caller may then create a fresh Path value.
  const calls = [];
  const parsed = await cli.readUserPathWin({
    execFile: fakeExec(calls, { stdout: "HKEY_CURRENT_USER\\Environment\r\n    TEMP    REG_SZ    C:\\Temp\r\n" })
  });
  eq(parsed, null, "a key without a Path value → null");
}
{
  // A read FAILURE must never look like "the user has no PATH" — that is
  // what used to wipe the user's PATH (write a value of just the shim dir).
  const calls = [];
  const parsed = await cli.readUserPathWin({ execFile: fakeExec(calls, null, true) });
  ok(!!parsed && typeof parsed.error === "string", "a rejected execFile → { error } (never null)");
  eq(parsed.type, undefined, "a failed read carries no type");
  eq(parsed.value, undefined, "a failed read carries no value");
}
{
  const parsed = await cli.readUserPathWin({});
  ok(!!parsed && typeof parsed.error === "string", "no execFile at all → { error } (never null)");
  eq(parsed.error, "no execFile", "no execFile → error 'no execFile'");
}
{
  const parsed = await cli.readUserPathWin({
    execFile: fakeExec([], { stdout: "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_DWORD    5\r\n" })
  });
  ok(!!parsed && typeof parsed.error === "string", "a Path with an unsupported type → { error }");
}
{
  const parsed = await cli.readUserPathWin({ execFile: fakeExec([], { stdout: "garbage" }) });
  eq(parsed, null, "an unparseable listing → null (the key listed but holds no Path)");
}

section("writeUserPathWin");

{
  const calls = [];
  const res = await cli.writeUserPathWin({ execFile: fakeExec(calls, {}) }, "REG_EXPAND_SZ", "C:\\shim;C:\\a");
  eq(res.ok, true, "a successful write reports ok");
  eq(res.error, null, "a successful write reports no error");
  eq(calls[0].cmd, "reg.exe", "reg.exe is used (never setx)");
  eqJson(calls[0].args,
    ["add", "HKCU\\Environment", "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", "C:\\shim;C:\\a", "/f"],
    "the reg add argv is exact");
}
{
  const calls = [];
  const res = await cli.writeUserPathWin({ execFile: fakeExec(calls, {}) }, "REG_SZ", "C:\\x");
  eq(res.ok, true, "the REG_SZ write reports ok");
  eqJson(calls[0].args, ["add", "HKCU\\Environment", "/v", "Path", "/t", "REG_SZ", "/d", "C:\\x", "/f"],
    "the REG_SZ type is written back unchanged");
}
{
  const calls = [];
  const res = await cli.writeUserPathWin({ execFile: fakeExec(calls, {}) }, "REG_BINARY", "C:\\x");
  eq(res.ok, false, "an invalid type is rejected");
  eq(res.error, "invalid-type", "an invalid type → error 'invalid-type'");
  eq(calls.length, 0, "an invalid type never reaches reg.exe");
}
{
  const calls = [];
  const res = await cli.writeUserPathWin({ execFile: fakeExec(calls, {}) }, "REG_SZ", "/leading-slash");
  eq(res.ok, false, "a value starting with '/' is rejected (reg.exe would read it as a switch)");
  eq(res.error, "invalid-value", "a leading '/' → error 'invalid-value'");
  eq(calls.length, 0, "a rejected value never reaches reg.exe");
}
{
  const calls = [];
  let threw = false;
  let res = null;
  try {
    res = await cli.writeUserPathWin({ execFile: fakeExec(calls, null, true) }, "REG_SZ", "C:\\x");
  } catch {
    threw = true;
  }
  eq(threw, false, "a failing reg.exe does not throw");
  eq(res.ok, false, "a failing reg.exe → ok=false");
  eq(typeof res.error, "string", "a failing reg.exe reports the error message");
}

section("broadcastEnvChangeWin");

{
  const calls = [];
  const res = await cli.broadcastEnvChangeWin({ execFile: fakeExec(calls, {}) });
  eq(res.ok, true, "a successful broadcast reports ok");
  eq(calls[0].cmd, "powershell.exe", "powershell.exe is used");
  const idx = calls[0].args.indexOf("-EncodedCommand");
  ok(idx > 0, "the script is passed as -EncodedCommand");
  ok(calls[0].args.includes("-NoProfile"), "powershell runs with -NoProfile");
  const script = Buffer.from(calls[0].args[idx + 1], "base64").toString("utf16le");
  ok(script.indexOf("SendMessageTimeout") >= 0, "the script calls SendMessageTimeout");
  ok(script.indexOf("0x1A") >= 0, "the script uses WM_SETTINGCHANGE (0x1A)");
  ok(script.indexOf("'Environment'") >= 0, "the script broadcasts the 'Environment' message");
  ok(script.indexOf("0xffff") >= 0, "the script broadcasts to HWND_BROADCAST (0xffff)");
}
{
  const calls = [];
  let threw = false;
  let res = null;
  try {
    res = await cli.broadcastEnvChangeWin({ execFile: fakeExec(calls, null, true) });
  } catch {
    threw = true;
  }
  eq(threw, false, "a failing powershell does not throw");
  eq(res.ok, false, "a failing powershell → ok=false");
  eq(typeof res.error, "string", "a failing powershell reports the error message");
}

// ---- 3. INJECTABLE I/O — the rc files (real fs in a temp directory) ---------

section("applyRcFiles / removeRcFiles");

{
  // macOS: a missing .zshrc IS created (and remembered in the state file).
  const home = tempDir("darwin");
  const binDir = path.join(home, "bin");
  const statePath = path.join(home, "state", "cli-path-state.json");
  const backupDir = path.join(home, "state", "cli-path-backup");
  const res = await cli.applyRcFiles({ fs, platform: "darwin", home, dir: binDir, backupDir, statePath });
  ok(fs.existsSync(path.join(home, ".zshrc")), "darwin: a missing .zshrc is created");
  const created = res.changed.find((c) => c.file === path.join(home, ".zshrc"));
  ok(!!created && created.created === true, "darwin: the created file is reported as created");
  ok(!fs.existsSync(path.join(home, ".bash_profile")), "darwin: .bash_profile is NOT created");
  ok(!fs.existsSync(path.join(home, ".bashrc")), "darwin: .bashrc is NOT created");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  ok(Array.isArray(state.created) && state.created.indexOf(path.join(home, ".zshrc")) >= 0,
    "the created file is remembered in the state file");
  ok(fs.readFileSync(path.join(home, ".zshrc"), "utf8").includes(cli.RC_BEGIN),
    "the created .zshrc holds the marker block");

  // ... and it is deleted again on removal.
  const removed = await cli.removeRcFiles({ fs, platform: "darwin", home, dir: binDir, statePath });
  ok(removed.changed.length >= 1, "removeRcFiles reports the change");
  ok(!fs.existsSync(path.join(home, ".zshrc")), "a file we created ourselves is deleted again");
}
{
  // Linux: nothing is invented.
  const home = tempDir("linux");
  const binDir = path.join(home, "bin");
  const statePath = path.join(home, "state", "cli-path-state.json");
  const res = await cli.applyRcFiles({ fs, platform: "linux", home, dir: binDir, backupDir: path.join(home, "backup"), statePath });
  eq(res.changed.length, 0, "linux: no rc file is created when none exists");
  ok(!fs.existsSync(path.join(home, ".profile")), "linux: .profile is NOT created");
  ok(!fs.existsSync(path.join(home, ".bashrc")), "linux: .bashrc is NOT created");
  ok(!fs.existsSync(path.join(home, ".zshrc")), "linux: .zshrc is NOT created");
}
{
  // An existing file: backed up once, mode preserved, idempotent.
  const home = tempDir("existing");
  const rcFile = path.join(home, ".bashrc");
  fs.writeFileSync(rcFile, "echo hello\n", "utf8");
  if (process.platform !== "win32") fs.chmodSync(rcFile, 0o600);
  const binDir = path.join(home, "bin");
  const backupDir = path.join(home, "backup");
  const statePath = path.join(home, "state.json");
  const res = await cli.applyRcFiles({ fs, platform: "linux", home, dir: binDir, backupDir, statePath });
  eq(res.changed.length, 1, "an existing rc file is patched");
  const backupFile = path.join(backupDir, ".bashrc");
  ok(fs.existsSync(backupFile), "the original rc file is backed up");
  eq(fs.readFileSync(backupFile, "utf8"), "echo hello\n", "the backup holds the original content");
  ok(fs.readFileSync(rcFile, "utf8").includes(cli.RC_BEGIN), "the rc file carries the marker block");
  if (process.platform !== "win32") {
    eq(fs.statSync(rcFile).mode & 0o777, 0o600, "the rc file mode is preserved");
  } else {
    skip("the rc file mode is preserved", "POSIX mode bits are meaningless on Windows");
  }
  const second = await cli.applyRcFiles({ fs, platform: "linux", home, dir: binDir, backupDir, statePath });
  eq(second.changed.length, 0, "a second apply changes nothing");
  // A later modification must NOT overwrite the backup.
  fs.appendFileSync(rcFile, "echo more\n", "utf8");
  await cli.applyRcFiles({ fs, platform: "linux", home, dir: binDir, backupDir, statePath });
  eq(fs.readFileSync(backupFile, "utf8"), "echo hello\n", "the backup is written only once");
}
{
  // Removal restores the original content byte for byte.
  const home = tempDir("restore");
  const rcFile = path.join(home, ".bashrc");
  const original = "export A=1\n# a comment\nexport B=2\n";
  fs.writeFileSync(rcFile, original, "utf8");
  const binDir = path.join(home, "bin");
  const statePath = path.join(home, "state.json");
  await cli.applyRcFiles({ fs, platform: "linux", home, dir: binDir, backupDir: path.join(home, "backup"), statePath });
  const res = await cli.removeRcFiles({ fs, platform: "linux", home, dir: binDir, statePath });
  ok(res.changed.length >= 1, "the patched rc file is reported as changed");
  eq(fs.readFileSync(rcFile, "utf8"), original, "the rc file is restored byte for byte");
}
{
  // One broken target must not take the others down.
  const home = tempDir("broken");
  const profile = path.join(home, ".profile");
  fs.writeFileSync(profile, "export A=1\n", "utf8");
  fs.mkdirSync(path.join(home, ".bashrc")); // a DIRECTORY cannot be read as a file
  const binDir = path.join(home, "bin");
  const res = await cli.applyRcFiles({
    fs, platform: "linux", home, dir: binDir,
    backupDir: path.join(home, "backup"), statePath: path.join(home, "state.json")
  });
  eq(res.errors.length, 1, "the failing target is reported as an error");
  ok(res.errors[0].file.indexOf(".bashrc") >= 0, "the error names the failing file");
  eq(res.changed.length, 1, "the other targets are still processed");
  ok(fs.readFileSync(profile, "utf8").includes(cli.RC_BEGIN), "the healthy target was patched anyway");
}
{
  // An UNTERMINATED marker block: the file is NOT ours to rewrite — it must
  // stay byte-identical, must not be backed up, and must not stop the others.
  const home = tempDir("unterminated");
  const badFile = path.join(home, ".bashrc");
  const badText = cli.RC_BEGIN + "\nexport FOO=1\n";
  fs.writeFileSync(badFile, badText, "utf8");
  const profile = path.join(home, ".profile");
  fs.writeFileSync(profile, "export A=1\n", "utf8");
  const backupDir = path.join(home, "backup");
  const res = await cli.applyRcFiles({
    fs, platform: "linux", home, dir: path.join(home, "bin"),
    backupDir, statePath: path.join(home, "state.json")
  });
  eq(res.errors.length, 1, "the unterminated rc file is reported as an error");
  eq(res.errors[0].error, "unterminated-block", "the error is 'unterminated-block'");
  eq(fs.readFileSync(badFile, "utf8"), badText, "the unterminated rc file is byte-identical (nothing was written)");
  ok(!fs.existsSync(path.join(backupDir, ".bashrc")), "the unterminated rc file was NOT backed up");
  eq(res.changed.length, 1, "the other targets are still processed");
  ok(fs.readFileSync(profile, "utf8").includes(cli.RC_BEGIN), "the healthy target was patched anyway");
}
{
  // The same on removal — and the state bookkeeping: a file whose removal
  // FAILED keeps its "created" record (a retry still knows we made it), a
  // settled file is cleared.
  const home = tempDir("unterminated-remove");
  const badFile = path.join(home, ".bashrc");
  const badText = cli.RC_BEGIN + "\nexport FOO=1\n";
  fs.writeFileSync(badFile, badText, "utf8");
  const profile = path.join(home, ".profile");
  fs.writeFileSync(profile, "export A=1\n", "utf8");
  const statePath = path.join(home, "state.json");
  fs.writeFileSync(statePath, JSON.stringify({ created: [badFile, profile], symlink: null }), "utf8");
  const res = await cli.removeRcFiles({ fs, platform: "linux", home, dir: path.join(home, "bin"), statePath });
  eq(res.errors.length, 1, "the unterminated rc file is reported as an error on removal");
  eq(res.errors[0].error, "unterminated-block", "the removal error is 'unterminated-block'");
  eq(fs.readFileSync(badFile, "utf8"), badText, "the unterminated rc file is byte-identical after the removal");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  ok(state.created.indexOf(badFile) >= 0, "the failed file KEEPS its 'created' record (a retry still knows it)");
  ok(state.created.indexOf(profile) < 0, "the settled file is cleared from the 'created' record");
}
{
  // A file that could not be processed at all (a directory) also keeps its
  // "created" record; the healthy ones are cleared.
  const home = tempDir("failed-remove");
  fs.mkdirSync(path.join(home, ".bashrc"));
  const profile = path.join(home, ".profile");
  fs.writeFileSync(profile, "export A=1\n", "utf8");
  const statePath = path.join(home, "state.json");
  const badFile = path.join(home, ".bashrc");
  fs.writeFileSync(statePath, JSON.stringify({ created: [badFile, profile], symlink: null }), "utf8");
  const res = await cli.removeRcFiles({ fs, platform: "linux", home, dir: path.join(home, "bin"), statePath });
  eq(res.errors.length, 1, "the unreadable target is reported as an error");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  ok(state.created.indexOf(badFile) >= 0, "the failed file keeps its 'created' record");
  ok(state.created.indexOf(profile) < 0, "the settled file is cleared from the 'created' record");
}
{
  // A symlinked rc file must be written THROUGH to the real file.
  if (!HAS_SYMLINKS) {
    skip("a symlinked rc file is written through to the real file", "this host cannot create symlinks");
  } else {
    const home = tempDir("symlink");
    const realFile = path.join(home, "realrc");
    const linkFile = path.join(home, ".bashrc");
    fs.writeFileSync(realFile, "export A=1\n", "utf8");
    fs.symlinkSync(realFile, linkFile, "file");
    const res = await cli.applyRcFiles({
      fs, platform: "linux", home, dir: path.join(home, "bin"),
      backupDir: path.join(home, "backup"), statePath: path.join(home, "state.json")
    });
    eq(res.changed.length, 1, "the symlinked rc file is patched");
    ok(fs.readFileSync(realFile, "utf8").includes(cli.RC_BEGIN), "the REAL file behind the symlink holds the block");
    ok(fs.lstatSync(linkFile).isSymbolicLink(), "the symlink itself is still a symlink");
  }
}

section("ensureFallbackSymlink / removeFallbackSymlink");

{
  // A foreign file is never overwritten.
  const home = tempDir("fb-conflict");
  const fb = path.join(home, ".local", "bin");
  fs.mkdirSync(fb, { recursive: true });
  fs.writeFileSync(path.join(fb, "dsh"), "not ours\n", "utf8");
  const res = await cli.ensureFallbackSymlink({ fs, platform: "linux", home, shimPath: "/somewhere/else/dsh" });
  eq(res.ok, false, "a foreign file in ~/.local/bin is a conflict");
  eq(res.error, "conflict", "the conflict is reported as 'conflict'");
  eq(fs.readFileSync(path.join(fb, "dsh"), "utf8"), "not ours\n", "the foreign file is never overwritten");
  const rm = await cli.removeFallbackSymlink({ fs, platform: "linux", home, shimPath: "/somewhere/else/dsh" });
  eq(rm.changed, false, "the removal does not touch a foreign file");
  ok(fs.existsSync(path.join(fb, "dsh")), "the foreign file is still there");
}
{
  const res = await cli.ensureFallbackSymlink({ fs, platform: "darwin", home: "/home/me", shimPath: "/x/dsh" });
  eq(res.ok, true, "darwin: the fallback symlink is a no-op");
  eq(res.path, null, "darwin: the fallback symlink has no path");
  eq(res.changed, false, "darwin: the fallback symlink changes nothing");
  const rm = await cli.removeFallbackSymlink({ fs, platform: "darwin", home: "/home/me", shimPath: "/x/dsh" });
  eq(rm.changed, false, "darwin: the fallback removal changes nothing");
  const resWin = await cli.ensureFallbackSymlink({ fs, platform: "win32", home: "C:\\Users\\me", shimPath: "C:\\x\\dsh" });
  eq(resWin.changed, false, "win32: the fallback symlink changes nothing");
}
if (!HAS_SYMLINKS) {
  skip("the fallback symlink is created / re-pointed / removed", "this host cannot create symlinks");
} else {
  const home = tempDir("fb");
  const shimPath = path.join(home, "bin", "dsh");
  fs.mkdirSync(path.dirname(shimPath), { recursive: true });
  fs.writeFileSync(shimPath, "#!/bin/sh\n", "utf8");
  const link = path.join(home, ".local", "bin", "dsh");

  const created = await cli.ensureFallbackSymlink({ fs, platform: "linux", home, shimPath });
  eq(created.ok, true, "the fallback symlink is created");
  eq(created.changed, true, "the creation reports a change");
  ok(fs.lstatSync(link).isSymbolicLink(), "~/.local/bin/dsh is a symlink");

  const again = await cli.ensureFallbackSymlink({ fs, platform: "linux", home, shimPath });
  eq(again.ok, true, "a second call is fine");
  eq(again.changed, false, "a second call reports no change");

  // A dangling link of OURS is re-pointed at the shim.
  fs.unlinkSync(shimPath);
  const dangling = await cli.ensureFallbackSymlink({ fs, platform: "linux", home, shimPath });
  eq(dangling.ok, true, "our own dangling symlink is repaired");
  eq(dangling.changed, true, "the repair reports a change");
  eq(fs.readlinkSync(link), shimPath, "the dangling symlink points at the shim again");

  // Somebody else's symlink is a conflict and is never repointed.
  const home2 = tempDir("fb-other");
  const fb2 = path.join(home2, ".local", "bin");
  fs.mkdirSync(fb2, { recursive: true });
  const other = path.join(home2, "other-dsh");
  fs.writeFileSync(other, "#!/bin/sh\n", "utf8");
  const link2 = path.join(fb2, "dsh");
  fs.symlinkSync(other, link2, "file");
  const conflict = await cli.ensureFallbackSymlink({ fs, platform: "linux", home: home2, shimPath: "/somewhere/else/dsh" });
  eq(conflict.ok, false, "a foreign symlink is a conflict");
  eq(conflict.error, "conflict", "the foreign symlink is reported as 'conflict'");
  eq(fs.readlinkSync(link2), other, "the foreign symlink is never repointed");

  // The removal only deletes OUR symlink.
  const rmForeign = await cli.removeFallbackSymlink({ fs, platform: "linux", home: home2, shimPath: "/somewhere/else/dsh" });
  eq(rmForeign.changed, false, "the removal ignores a foreign symlink");
  ok(fs.existsSync(link2), "the foreign symlink is still there");
  const rmOurs = await cli.removeFallbackSymlink({ fs, platform: "linux", home, shimPath });
  eq(rmOurs.ok, true, "our own symlink is removed");
  eq(rmOurs.changed, true, "the removal reports a change");
  ok(!fs.existsSync(link), "our symlink is gone");
}

// ---- 4. REAL SUBPROCESSES — the generated artifacts must actually work ------

section("real subprocess: the rc block is actually sourced");

if (process.platform === "win32") {
  skip("the rc block is sourced by sh", "POSIX shells do not exist on Windows");
} else {
  const home = tempDir("src");
  const shimDir = path.join(home, "bin");
  const rcFile = path.join(home, "rc");
  fs.writeFileSync(rcFile, cli.renderRcBlock(shimDir), "utf8");
  const shPath = fs.existsSync("/bin/sh") ? "/bin/sh" : "sh";
  const baseEnv = { HOME: home, RC: rcFile, PATH: "/usr/bin:/bin" };

  const res = spawnSync(shPath, ["-c", '. "$RC"; printf "%s" "$PATH"'], { env: baseEnv, encoding: "utf8" });
  eq(res.status, 0, "sourcing the rc file succeeds");
  const entries = res.stdout.split(":");
  eq(entries[0], shimDir, "the shim directory is FIRST on PATH after sourcing");
  eq(entries.filter((e) => e === shimDir).length, 1, "the shim directory appears exactly once");

  const twice = spawnSync(shPath, ["-c", '. "$RC"; . "$RC"; printf "%s" "$PATH"'], { env: baseEnv, encoding: "utf8" });
  eq(twice.status, 0, "sourcing the rc file twice succeeds");
  eq(twice.stdout.split(":").filter((e) => e === shimDir).length, 1,
    "sourcing the rc file twice still adds the directory only once");

  const emptyEnv = { HOME: home, RC: rcFile, PATH: "" };
  const empty = spawnSync(shPath, ["-c", '. "$RC"; printf "%s" "$PATH"'], { env: emptyEnv, encoding: "utf8" });
  eq(empty.status, 0, "sourcing with an empty PATH succeeds");
  ok(empty.stdout.indexOf(shimDir) === 0, "the shim directory is added even when PATH was empty");
}

section("real subprocess: the posix shim actually runs the core");

if (process.platform === "win32") {
  skip("the posix shim forwards its arguments", "POSIX shells do not exist on Windows");
} else {
  const home = tempDir("shim-posix");
  const binJs = path.join(home, "bin.js");
  fs.writeFileSync(binJs,
    "console.log(JSON.stringify({ execArgv: process.execArgv, argv: process.argv.slice(2) }));\n",
    "utf8");
  const shim = path.join(home, "dsh");
  fs.writeFileSync(shim, cli.renderPosixShim({ node: process.execPath, bin: binJs }), { encoding: "utf8", mode: 0o755 });
  const shPath = fs.existsSync("/bin/sh") ? "/bin/sh" : "sh";
  const env = { HOME: home, PATH: "/usr/bin:/bin" };

  const res = spawnSync(shPath, [shim, "a", "b c", "--x"], { env, encoding: "utf8" });
  eq(res.status, 0, "the posix shim runs");
  const payload = parseJson(res.stdout);
  ok(!!payload, "the posix shim produced parsable output");
  if (payload) {
    eqJson(payload.argv, ["a", "b c", "--x"], "the posix shim forwards the arguments in order");
    ok(payload.execArgv.indexOf("--expose-internals") >= 0, "the posix shim passes --expose-internals to node");
  }

  const exitJs = path.join(home, "exit.js");
  fs.writeFileSync(exitJs, "process.exit(7);\n", "utf8");
  const exitShim = path.join(home, "dsh-exit");
  fs.writeFileSync(exitShim, cli.renderPosixShim({ node: process.execPath, bin: exitJs }), { encoding: "utf8", mode: 0o755 });
  const exitRes = spawnSync(shPath, [exitShim], { env, encoding: "utf8" });
  eq(exitRes.status, 7, "the posix shim propagates the exit code of the core");

  const missingNode = path.join(home, "dsh-missing-node");
  fs.writeFileSync(missingNode, cli.renderPosixShim({ node: "/definitely/not/here/node", bin: binJs }), { encoding: "utf8", mode: 0o755 });
  const missingNodeRes = spawnSync(shPath, [missingNode], { env, encoding: "utf8" });
  eq(missingNodeRes.status, 1, "a missing node exits with 1");
  ok(String(missingNodeRes.stderr).indexOf("bundled Node not found") >= 0, "a missing node prints the friendly error on stderr");

  const missingBin = path.join(home, "dsh-missing-bin");
  fs.writeFileSync(missingBin, cli.renderPosixShim({ node: process.execPath, bin: "/definitely/not/here/bin.js" }), { encoding: "utf8", mode: 0o755 });
  const missingBinRes = spawnSync(shPath, [missingBin], { env, encoding: "utf8" });
  eq(missingBinRes.status, 1, "a missing core exits with 1");
  ok(String(missingBinRes.stderr).indexOf("DSH core not installed or updating") >= 0, "a missing core prints the friendly error on stderr");
}

section("real subprocess: the windows shim actually runs the core");

if (process.platform !== "win32") {
  skip("the windows shim forwards its arguments", "cmd.exe only exists on Windows");
} else {
  const home = tempDir("shim-win");
  const binJs = path.join(home, "bin.js");
  fs.writeFileSync(binJs,
    "console.log(JSON.stringify({ execArgv: process.execArgv, argv: process.argv.slice(2) }));\n",
    "utf8");
  const shim = path.join(home, "dsh.cmd");
  fs.writeFileSync(shim, cli.renderWinCmdShim({ node: process.execPath, bin: binJs }), "utf8");

  // cmd.exe needs the outer quotes (/s strips the first and the last one),
  // and the argument must reach cmd VERBATIM — Node's own Windows argument
  // quoting would escape the inner quotes and break the command.
  const cmdLine = `""${shim}" a "b c" "--x"`;
  const res = spawnSync("cmd.exe", ["/d", "/s", "/c", cmdLine], {
    encoding: "utf8",
    windowsVerbatimArguments: true
  });
  eq(res.status, 0, "the windows shim runs");
  const payload = parseJson(res.stdout);
  ok(!!payload, "the windows shim produced parsable output");
  if (payload) {
    eqJson(payload.argv, ["a", "b c", "--x"], "the windows shim forwards the arguments in order");
    ok(payload.execArgv.indexOf("--expose-internals") >= 0, "the windows shim passes --expose-internals to node");
  }

  const exitJs = path.join(home, "exit.js");
  fs.writeFileSync(exitJs, "process.exit(7);\n", "utf8");
  const exitShim = path.join(home, "exit.cmd");
  fs.writeFileSync(exitShim, cli.renderWinCmdShim({ node: process.execPath, bin: exitJs }), "utf8");
  const exitRes = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${exitShim}" "`], {
    encoding: "utf8",
    windowsVerbatimArguments: true
  });
  eq(exitRes.status, 7, "the windows shim propagates the exit code of the core");

  const missingNodeShim = path.join(home, "missing-node.cmd");
  fs.writeFileSync(missingNodeShim, cli.renderWinCmdShim({ node: "C:\\definitely\\not\\here\\node.exe", bin: binJs }), "utf8");
  const missingNodeRes = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${missingNodeShim}" "`], {
    encoding: "utf8",
    windowsVerbatimArguments: true
  });
  eq(missingNodeRes.status, 1, "a missing node exits with 1");
  ok(String(missingNodeRes.stderr).indexOf("bundled Node not found") >= 0, "a missing node prints the friendly error on stderr");

  const missingBinShim = path.join(home, "missing-bin.cmd");
  fs.writeFileSync(missingBinShim, cli.renderWinCmdShim({ node: process.execPath, bin: "C:\\definitely\\not\\here\\bin.js" }), "utf8");
  const missingBinRes = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${missingBinShim}" "`], {
    encoding: "utf8",
    windowsVerbatimArguments: true
  });
  eq(missingBinRes.status, 1, "a missing core exits with 1");
  ok(String(missingBinRes.stderr).indexOf("DSH core not installed or updating") >= 0, "a missing core prints the friendly error on stderr");
}

// ---- done -------------------------------------------------------------------

cleanupTempDirs();

console.log("");
if (failures) {
  console.error(`${failures} assertion(s) failed` + (skipped ? `, ${skipped} skipped` : ""));
  process.exit(1);
}
console.log(`all cli-path assertions passed${skipped ? ` (${skipped} skipped)` : ""}`);

}

main().catch((err) => {
  console.error("FAIL the test harness itself threw: " + (err && err.stack ? err.stack : String(err)));
  process.exit(1);
});
