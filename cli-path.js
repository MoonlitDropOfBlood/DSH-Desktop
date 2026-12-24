"use strict";

/**
 * `dsh` CLI on the user's PATH — pure helpers + injectable I/O.
 *
 * WHY THIS EXISTS
 * ---------------
 * The desktop shell owns the DSH core install (a managed npm tree under
 * <userData>/dsh) and the Node runtime that runs it. The core's own CLI is
 * therefore unreachable from a terminal: `dsh` is not on PATH, and the
 * managed install is an implementation detail (it moves on every core
 * update, and the update flow parks it to `dsh.prev` mid-flight).
 *
 * The shell therefore publishes ONE shim — a tiny launcher named `dsh` —
 * into a dedicated directory, and prepends THAT directory to the user's
 * PATH. The shim resolves the current core + runtime at launch time, so a
 * core update never invalidates it.
 *
 * HARD RULES (see AGENTS.md §1 / §1b and the task brief)
 * -----------------------------------------------------
 *  - The shim directory exposes EXACTLY ONE name: `dsh` (Windows also gets
 *    `dsh.cmd`, because cmd.exe only runs PATHEXT entries). The bundled
 *    Node / pnpm are NEVER published — a user's `node` must stay the user's
 *    own (this is also why §1b keeps the bundled Node out of PATH).
 *  - The shim always runs the core with `--expose-internals` BEFORE
 *    bin.js: core rc.7+ eagerly creates the HMR service and its constructor
 *    hard-requires that node flag (without it the core boots, then dies).
 *  - PATH entries are never quoted and never carry a trailing separator —
 *    a quoted PATH entry is the classic "why is my node not found" bug.
 *  - The user's environment is edited through the REGISTRY only
 *    (HKCU\Environment\Path), never through `setx` (which truncates at 1024
 *    chars and can downgrade REG_EXPAND_SZ) and never through
 *    `[Environment]::SetEnvironmentVariable` (which expands %VAR% at write
 *    time and destroys the unexpanded value). The original registry type is
 *    always written back unchanged.
 *
 * MODULE SHAPE
 * ------------
 * Pure functions (parsing / rendering / comparison) live here; every side
 * effect (registry writes, rc file edits, symlinks) is an async function
 * that takes its I/O as an argument (`{ fs, execFile, platform, home }`).
 * Nothing here touches `process.platform`, reads a file or spawns a
 * process at module load — so the whole module can be exercised on any
 * host (the CI unit tests cover all three platforms from one Linux/Windows
 * box).
 */

/** Marker block written into the user's shell rc files. */
const RC_BEGIN = "# >>> dsh-desktop (dsh CLI) >>>";
const RC_END = "# <<< dsh-desktop (dsh CLI) <<<";

const path = require("path");

// ---- pure helpers ----------------------------------------------------------

/**
 * Split a PATH-like string into its entries.
 * Empty segments are dropped (a trailing separator is normal), the order is
 * preserved and NO trimming happens: a PATH entry may legitimately contain
 * spaces, and silently trimming them would corrupt the value we write back.
 */
function parsePathEntries(value, delimiter) {
  if (typeof value !== "string" || value.length === 0) return [];
  const d = typeof delimiter === "string" && delimiter.length > 0 ? delimiter : ":";
  return value.split(d).filter((entry) => entry.length > 0);
}

/**
 * Canonical form of one PATH entry, for COMPARISON only.
 * Windows: case-insensitive, `\` and `/` are the same separator, trailing
 *   separators are irrelevant (`C:\a\` === `C:\a`).
 * POSIX: case-sensitive and exact, except for a trailing `/`.
 */
function normalizeEntry(entry, win) {
  const s = typeof entry === "string" ? entry : "";
  if (win) return s.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  return s.replace(/\/+$/, "");
}

/** True when two PATH entries denote the same directory. */
function sameEntry(a, b, win) {
  return normalizeEntry(a, win) === normalizeEntry(b, win);
}

/**
 * Index of `dir` inside a PATH-like string, or -1.
 * The comparison rules are platform specific (see normalizeEntry) — Windows
 * PATHs are case-insensitive, POSIX ones are not.
 */
function pathEntryIndex(value, dir, opts) {
  const o = opts || {};
  const win = o.win === true;
  const delimiter = typeof o.delimiter === "string" && o.delimiter.length > 0
    ? o.delimiter
    : (win ? ";" : ":");
  const target = normalizeEntry(dir, win);
  if (!target) return -1;
  const entries = parsePathEntries(value, delimiter);
  for (let i = 0; i < entries.length; i++) {
    if (normalizeEntry(entries[i], win) === target) return i;
  }
  return -1;
}

/**
 * Put `dir` at the FRONT of a PATH-like string.
 *
 *   - already first  → returned byte-identical (changed:false). Rewriting an
 *     unchanged value would touch the registry for nothing.
 *   - present later  → every occurrence is removed, then it is prepended
 *     (a PATH with the same directory twice is a classic shadowing bug).
 *   - absent         → prepended.
 *
 * The result NEVER quotes the entry and NEVER ends with a separator.
 * When the result would exceed `maxLength` the input is returned unchanged
 * with error "too-long": the Windows environment block is limited to
 * 32767 chars but the practical limit (and reg.exe's own limit) is far
 * lower, and silently truncating the user's PATH would break their shell.
 */
function prependPathEntry(value, dir, opts) {
  const o = opts || {};
  const win = o.win === true;
  const delimiter = typeof o.delimiter === "string" && o.delimiter.length > 0
    ? o.delimiter
    : (win ? ";" : ":");
  const original = typeof value === "string" ? value : "";
  const target = typeof dir === "string" ? dir : "";
  if (!target) return { value: original, changed: false, error: "invalid-dir" };
  if (pathEntryIndex(original, target, { win, delimiter }) === 0) {
    return { value: original, changed: false, error: null };
  }
  const entries = parsePathEntries(original, delimiter)
    .filter((entry) => !sameEntry(entry, target, win));
  const next = entries.length > 0 ? target + delimiter + entries.join(delimiter) : target;
  if (typeof o.maxLength === "number" && next.length > o.maxLength) {
    return { value: original, changed: false, error: "too-long" };
  }
  return { value: next, changed: true, error: null };
}

/**
 * Remove every occurrence of `dir` from a PATH-like string.
 * An empty result is returned as "" (not as a lone separator).
 */
function removePathEntry(value, dir, opts) {
  const o = opts || {};
  const win = o.win === true;
  const delimiter = typeof o.delimiter === "string" && o.delimiter.length > 0
    ? o.delimiter
    : (win ? ";" : ":");
  const original = typeof value === "string" ? value : "";
  const entries = parsePathEntries(original, delimiter);
  const rest = entries.filter((entry) => !sameEntry(entry, dir, win));
  if (rest.length === entries.length) return { value: original, changed: false };
  return { value: rest.join(delimiter), changed: true };
}

/**
 * Parse the output of `reg.exe query "<key>" /v Path`.
 *
 * The shape is:
 *     HKEY_CURRENT_USER\Environment
 *         Path    REG_EXPAND_SZ    C:\a;C:\b
 *
 * The value name is matched case-insensitively (reg.exe echoes what the
 * registry stores, and the type column is one of REG_SZ / REG_EXPAND_SZ —
 * anything else means we are looking at a different value and must not
 * touch it). The value itself is taken verbatim: it may contain spaces and
 * it may be empty. Unparseable output → null (the caller then treats the
 * PATH as absent instead of guessing).
 */
function parseRegQueryPath(stdout) {
  if (typeof stdout !== "string" || stdout.length === 0) return null;
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*(\S+)\s+(REG_SZ|REG_EXPAND_SZ)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    if (m[1].toLowerCase() !== "path") continue;
    let value = m[3] === undefined ? "" : m[3];
    // A value that is only whitespace is an empty value (reg.exe pads the
    // type column); keep a value with internal spaces untouched.
    if (value.trim() === "") value = "";
    return { type: m[2], value };
  }
  return null;
}

/**
 * Parse the listing of a WHOLE environment key (`reg.exe query "<key>"`,
 * without `/v`) and pick the `Path` value out of it.
 *
 *   { type, value }  — a `Path` value of a supported type exists
 *   null             — the key listed fine and holds NO `Path` value
 *   { error }        — a `Path` value exists but has an unexpected type.
 *                      Never report that as "absent": the caller writes a
 *                      fresh value when it sees `null`.
 */
function parseUserPathListing(stdout) {
  if (typeof stdout !== "string" || stdout.length === 0) return null;
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!m || m[1].toLowerCase() !== "path") continue;
    if (m[2] !== "REG_SZ" && m[2] !== "REG_EXPAND_SZ") {
      return { error: `unexpected registry type ${m[2]}` };
    }
    let value = m[3] === undefined ? "" : m[3];
    if (value.trim() === "") value = "";
    return { type: m[2], value };
  }
  return null;
}

/** Escape `%` for a cmd batch file (a literal `%` is written as `%%`). */
function escapePercent(text) {
  return String(text === null || text === undefined ? "" : text).replace(/%/g, "%%");
}

/** Escape a value for a double-quoted shell context. */
function escapeDoubleQuoted(text) {
  return String(text === null || text === undefined ? "" : text)
    .replace(/([\\"$`])/g, "\\$1");
}

/** Escape a value for a single-quoted shell context. */
function escapeSingleQuoted(text) {
  return String(text === null || text === undefined ? "" : text)
    .replace(/'/g, "'\\''");
}

/**
 * The Windows shim (dsh.cmd).
 *
 * It fails LOUDLY but cleanly when the core is missing or being updated
 * (the update flow parks the managed tree to `dsh.prev` for a moment —
 * during that window the shim must say so instead of launching a stale or
 * half-installed core).
 *
 * The last line runs node with `%*` so the exit code of the core reaches
 * the caller, and there is deliberately NO trailing `endlocal` (it would
 * swallow the errorlevel).
 */
function renderWinCmdShim(opts) {
  const o = opts || {};
  const node = escapePercent(o.node || "");
  const bin = escapePercent(o.bin || "");
  const flag = o.runAsNode ? "1" : "0";
  return [
    "@echo off",
    "setlocal",
    `set "DSH_NODE=${node}"`,
    `set "DSH_BIN=${bin}"`,
    'if not exist "%DSH_NODE%" (',
    "  echo dsh: bundled Node not found - reinstall DeepSeek Harness Desktop 1>&2",
    "  exit /b 1",
    ")",
    'if not exist "%DSH_BIN%" (',
    "  echo dsh: DSH core not installed or updating - open the desktop app first 1>&2",
    "  exit /b 1",
    ")",
    `if "${flag}"=="1" set "ELECTRON_RUN_AS_NODE=1"`,
    '"%DSH_NODE%" --expose-internals "%DSH_BIN%" %*',
    ""
  ].join("\n");
}

/**
 * The POSIX shim (dsh).
 *
 * The same file is written on Windows as well (Git Bash / MSYS users run
 * `dsh` from a POSIX shell), so the embedded paths may well be Windows
 * paths — they are written verbatim inside single quotes.
 *
 * `-e` / `-f` instead of `-x`: on Windows the executable bit is emulated
 * and `-x` is unreliable, while existence checks are exact.
 */
function renderPosixShim(opts) {
  const o = opts || {};
  const node = escapeSingleQuoted(o.node || "");
  const bin = escapeSingleQuoted(o.bin || "");
  const flag = o.runAsNode ? "1" : "0";
  return [
    "#!/bin/sh",
    `DSH_NODE='${node}'`,
    `DSH_BIN='${bin}'`,
    'if [ ! -e "$DSH_NODE" ]; then echo "dsh: bundled Node not found - reinstall DeepSeek Harness Desktop" >&2; exit 1; fi',
    'if [ ! -f "$DSH_BIN" ]; then echo "dsh: DSH core not installed or updating - open the desktop app first" >&2; exit 1; fi',
    `if [ "${flag}" = "1" ]; then ELECTRON_RUN_AS_NODE=1; export ELECTRON_RUN_AS_NODE; fi`,
    'exec "$DSH_NODE" --expose-internals "$DSH_BIN" "$@"',
    ""
  ].join("\n");
}

/**
 * The rc marker block: it prepends the shim directory to PATH, but only
 * once (the `case` guard makes repeated sourcing idempotent — a shell rc
 * file is sourced by every new terminal, and a naive `PATH=dir:$PATH`
 * would grow PATH forever).
 */
function renderRcBlock(dir) {
  const d = String(dir === null || dir === undefined ? "" : dir).replace(/\/+$/, "");
  const e = escapeDoubleQuoted(d);
  return [
    RC_BEGIN,
    `case ":$PATH:" in *":${e}:"*) ;; *) PATH="${e}:$PATH" ;; esac`,
    "export PATH",
    RC_END,
    ""
  ].join("\n");
}

/**
 * Remove every COMPLETE marker block from an rc file's text.
 * Everything outside the blocks is preserved byte for byte; a file that
 * holds nothing but whitespace after the strip collapses to "".
 *
 * An UNTERMINATED block (a `RC_BEGIN` line with no `RC_END` before EOF — a
 * stray paste, a half-written file, a script that died mid-write) is NOT one
 * of our blocks and is left completely alone: swallowing everything after
 * it would delete the user's own rc content. The caller must skip such a
 * file (`unterminated: true`) instead of rewriting it.
 */
function stripRcBlock(text) {
  const src = typeof text === "string" ? text : "";
  const lines = src.split("\n");
  const drop = new Array(lines.length).fill(false);
  let open = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (open < 0) {
      if (trimmed === RC_BEGIN) open = i;
      continue;
    }
    if (trimmed === RC_END) {
      for (let j = open; j <= i; j++) drop[j] = true;
      open = -1;
    }
  }
  if (open >= 0) return { text: src, changed: false, unterminated: true };
  const kept = lines.filter((_, i) => !drop[i]);
  const result = kept.join("\n");
  return { text: result.trim() === "" ? "" : result, changed: drop.some(Boolean), unterminated: false };
}

/**
 * Put the marker block at the END of an rc file's text.
 * The old block (if any) is removed first, so the operation is idempotent.
 */
function applyRcBlock(text, dir) {
  const src = typeof text === "string" ? text : "";
  const stripped = stripRcBlock(src);
  if (stripped.unterminated) return { text: src, changed: false, error: "unterminated-block" };
  const block = renderRcBlock(dir);
  let out = stripped.text;
  if (out.length > 0 && !out.endsWith("\n")) out += "\n";
  out += block;
  // "changed" = the file content actually differs (so an already-patched
  // rc file is never rewritten on every sync).
  return { text: out, changed: out !== src };
}

/**
 * Join a file name under `home`.
 *
 * Deliberately NOT `path.join`: that would follow the HOST's separator
 * rules, so a Linux target computed on a Windows test box would come out
 * as "\home\u\.zshrc". The separator style is derived from the HOME path
 * itself instead, so the result is identical on every host.
 */
function homeJoin(home, ...names) {
  const base = typeof home === "string" ? home : "";
  if (!base) return names.join("/");
  const winStyle = /^[A-Za-z]:[\\/]/.test(base) || base.indexOf("\\") >= 0;
  const joiner = winStyle ? path.win32 : path.posix;
  return joiner.join(base, ...names);
}

/**
 * The rc files we touch, per platform.
 * Only zsh's rc is CREATED on macOS (a fresh macOS user always has one);
 * everywhere else we refuse to invent shell startup files.
 */
function rcTargets(platform, home) {
  if (platform === "darwin") {
    return [
      { file: homeJoin(home, ".zshrc"), create: true },
      { file: homeJoin(home, ".bash_profile"), create: false },
      { file: homeJoin(home, ".bashrc"), create: false }
    ];
  }
  if (platform === "linux") {
    return [
      { file: homeJoin(home, ".profile"), create: false },
      { file: homeJoin(home, ".bashrc"), create: false },
      { file: homeJoin(home, ".zshrc"), create: false }
    ];
  }
  return [];
}

/**
 * The fallback bin directory (Linux only): ~/.local/bin is on PATH for most
 * modern distributions through ~/.profile, so a symlink there makes the
 * CLI reachable even when we could not edit any rc file.
 */
function fallbackBinDir(platform, home) {
  if (platform !== "linux") return null;
  return homeJoin(home, ".local", "bin");
}

// ---- injectable I/O --------------------------------------------------------

/** Read the persisted CLI state (which rc files we created, symlink path). */
function readCliState(fs, statePath) {
  const empty = { created: [], symlink: null };
  if (!fs || !statePath) return empty;
  try {
    const json = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!json || typeof json !== "object") return empty;
    return {
      created: Array.isArray(json.created) ? json.created.filter((x) => typeof x === "string") : [],
      symlink: typeof json.symlink === "string" ? json.symlink : null
    };
  } catch {
    return empty;
  }
}

/** Persist the CLI state (best effort — a lost state file only costs a stale rc file). */
function writeCliState(fs, statePath, state) {
  if (!fs || !statePath) return;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  } catch { /* best effort */ }
}

/** lstat that never throws (a missing path is simply null). */
function safeLstat(fs, target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** realpath that never throws (a broken link is simply null). */
function safeRealpath(fs, target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/** readlink that never throws (a missing path / non-link is simply null). */
function safeReadlink(fs, target) {
  try {
    const link = fs.readlinkSync(target);
    return typeof link === "string" && link.length > 0 ? link : null;
  } catch {
    return null;
  }
}

/**
 * True when the symlink at `target` points at `shimPath`.
 *
 * The link's OWN target is compared first: that is exactly what we wrote
 * (`symlinkSync(shimPath, target)` stores it literally), it survives a
 * DANGLING link (the shim directory deleted by hand — realpath cannot
 * resolve that at all), and it does not break when a PARENT of the shim
 * path is itself a symlink (macOS `/var` → `/private/var`, where realpath
 * would answer with the resolved path and never match). realpath is the
 * fallback for a link somebody else created that still lands on our shim.
 */
function linkPointsAt(fs, target, shimPath) {
  const want = path.resolve(shimPath || "");
  const link = safeReadlink(fs, target);
  if (link && path.resolve(path.dirname(target), link) === want) return true;
  const resolved = safeRealpath(fs, target);
  return !!resolved && path.resolve(resolved) === want;
}

/** A unique-enough suffix for a temp file (no `process` in this module). */
function tempSuffix() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Atomic write: temp file in the same directory + rename (keeps the mode). */
function writeFileAtomic(fs, file, text, mode) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.dsh-cli-tmp-${tempSuffix()}`);
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: typeof mode === "number" ? mode : 0o644 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Write an rc file, following symlinks to the REAL file (dotfile managers
 * keep ~/.bashrc as a symlink into their own store — writing through the
 * link would either fail or be undone by the manager).
 */
function writeRcFile(fs, file, text) {
  let target = file;
  let mode = 0o644;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) {
      try { target = fs.realpathSync(file); } catch { target = file; }
    }
    try {
      const st2 = fs.statSync(target);
      mode = st2.mode & 0o777;
    } catch { /* keep the default */ }
  } catch { /* keep the default */ }
  writeFileAtomic(fs, target, text, mode);
}

/**
 * Read the user's PATH from HKCU\Environment.
 *
 * Returns
 *   { type, value }  — the value exists (RAW registry type, UNEXPANDED value)
 *   null             — the key listed fine and holds no `Path` value
 *   { error }        — the read FAILED (reg.exe missing / blocked / errored)
 *                      or the value has an unexpected type
 *
 * The whole key is listed (no `/v`) ON PURPOSE: a `/v Path` query exits 1
 * both for "no such value" and for a genuine failure, so it cannot tell
 * "the user has no PATH" from "we could not read it". Treating the latter
 * as an empty PATH would replace the user's entire PATH with just the shim
 * directory (and back up the empty string). Callers MUST refuse to write
 * when they get `{ error }`.
 */
async function readUserPathWin({ execFile } = {}) {
  if (!execFile) return { error: "no execFile" };
  try {
    const out = await execFile(
      "reg.exe",
      ["query", "HKCU\\Environment"],
      { encoding: "utf8", windowsHide: true }
    );
    const text = out && typeof out === "object" && typeof out.stdout === "string" ? out.stdout : String(out || "");
    return parseUserPathListing(text);
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Write the user's PATH back to HKCU\Environment.
 *
 * The registry TYPE is passed through untouched: downgrading REG_EXPAND_SZ
 * to REG_SZ would freeze `%USERPROFILE%\...` into a literal string and
 * break every future expansion (this is exactly what `setx` does wrong).
 *
 * `setx` and `[Environment]::SetEnvironmentVariable` are BANNED:
 *   - setx truncates the value at 1024 chars and can drop the type;
 *   - SetEnvironmentVariable expands %VAR% at write time.
 * reg.exe with an explicit /t is the only tool that round-trips faithfully.
 */
async function writeUserPathWin({ execFile } = {}, type, value) {
  if (!execFile) return { ok: false, error: "no execFile" };
  if (type !== "REG_SZ" && type !== "REG_EXPAND_SZ") {
    return { ok: false, error: "invalid-type" };
  }
  const data = typeof value === "string" ? value : "";
  if (data.startsWith("/")) return { ok: false, error: "invalid-value" };
  try {
    await execFile(
      "reg.exe",
      ["add", "HKCU\\Environment", "/v", "Path", "/t", type, "/d", data, "/f"],
      { encoding: "utf8", windowsHide: true }
    );
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Base64 of a string's UTF-16LE bytes — PowerShell's -EncodedCommand
 * expects exactly that. Implemented by hand (no Buffer): this module stays
 * free of Node-only globals so it can be loaded anywhere.
 */
function utf16leBase64(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes.push(code & 0xff, (code >> 8) & 0xff);
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | (b1 === undefined ? 0 : b1) >> 4];
    out += b1 === undefined ? "=" : alphabet[((b1 & 15) << 2) | (b2 === undefined ? 0 : b2) >> 6];
    out += b2 === undefined ? "=" : alphabet[b2 & 63];
  }
  return out;
}

/**
 * Tell Windows that the environment changed, so terminals opened from now
 * on see the new PATH (an already-running terminal keeps its own copy —
 * nothing can do that for it).
 * Uses WM_SETTINGCHANGE("Environment") through SendMessageTimeout.
 */
async function broadcastEnvChangeWin({ execFile } = {}) {
  if (!execFile) return { ok: false, error: "no execFile" };
  const script = [
    "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class DshEnvBroadcast{[DllImport(\"user32.dll\",SetLastError=true,CharSet=CharSet.Auto)]public static extern IntPtr SendMessageTimeout(IntPtr hWnd,uint Msg,UIntPtr wParam,string lParam,uint fuFlags,uint uTimeout,out UIntPtr lpdwResult);}'",
    "$r=[UIntPtr]::Zero",
    "[void][DshEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff,0x1A,[UIntPtr]::Zero,'Environment',2,5000,[ref]$r)"
  ].join("\n");
  try {
    const encoded = utf16leBase64(script);
    await execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 15000 }
    );
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Add the marker block to every rc target we may touch.
 *
 * Rules:
 *  - a missing file is only created when the target allows it, and then it
 *    holds nothing but our block (remembered in the state file, so removal
 *    can delete it again);
 *  - an existing file is backed up (once) before the first modification;
 *  - the write is atomic (temp file + rename) and keeps the file mode;
 *  - a single failing file never aborts the others.
 */
async function applyRcFiles({ fs, platform, home, dir, backupDir, statePath } = {}) {
  const result = { changed: [], errors: [] };
  if (!fs) return result;
  const targets = rcTargets(platform, home);
  const state = readCliState(fs, statePath);
  const created = state.created.slice();
  for (const target of targets) {
    const file = target.file;
    try {
      let exists = false;
      try { exists = fs.existsSync(file); } catch { exists = false; }
      if (!exists) {
        if (!target.create) continue;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeFileAtomic(fs, file, renderRcBlock(dir), 0o644);
        if (!created.includes(file)) created.push(file);
        result.changed.push({ file, created: true });
        continue;
      }
      const original = fs.readFileSync(file, "utf8");
      const applied = applyRcBlock(original, dir);
      if (applied.error) {
        // An unterminated marker block: the file is NOT ours to rewrite
        // (stripping it would eat the user's content). Leave it untouched.
        result.errors.push({ file, error: applied.error });
        continue;
      }
      if (!applied.changed) continue;
      if (backupDir) {
        try {
          fs.mkdirSync(backupDir, { recursive: true });
          const backupFile = path.join(backupDir, path.basename(file));
          let hasBackup = false;
          try { hasBackup = fs.existsSync(backupFile); } catch { hasBackup = false; }
          if (!hasBackup) fs.writeFileSync(backupFile, original, "utf8");
        } catch (err) {
          result.errors.push({ file, error: `backup failed: ${err && err.message ? err.message : String(err)}` });
        }
      }
      writeRcFile(fs, file, applied.text);
      result.changed.push({ file, created: false });
    } catch (err) {
      result.errors.push({ file, error: err && err.message ? err.message : String(err) });
    }
  }
  writeCliState(fs, statePath, { created, symlink: state.symlink });
  return result;
}

/**
 * Remove the marker block from every rc target.
 * A file we created ourselves (and that now holds nothing but our block) is
 * deleted again — we must not leave an empty ~/.zshrc behind.
 *
 * The state file's `created` list only loses the entries that were actually
 * settled (stripped / deleted / no longer present); a file whose removal
 * FAILED keeps its entry so a later retry still knows we created it.
 */
async function removeRcFiles({ fs, platform, home, dir: _dir, statePath } = {}) {
  const result = { changed: [], errors: [] };
  if (!fs) return result;
  const targets = rcTargets(platform, home);
  const state = readCliState(fs, statePath);
  const settled = new Set();
  for (const target of targets) {
    const file = target.file;
    try {
      let exists = false;
      try { exists = fs.existsSync(file); } catch { exists = false; }
      if (!exists) { settled.add(file); continue; }
      const original = fs.readFileSync(file, "utf8");
      const stripped = stripRcBlock(original);
      const weCreated = state.created.includes(file);
      if (stripped.unterminated) {
        result.errors.push({ file, error: "unterminated-block" });
        continue;
      }
      if (!stripped.changed) { settled.add(file); continue; }
      if (weCreated && stripped.text.trim() === "") {
        fs.unlinkSync(file);
        settled.add(file);
        result.changed.push({ file, created: true });
        continue;
      }
      writeRcFile(fs, file, stripped.text);
      settled.add(file);
      result.changed.push({ file, created: false });
    } catch (err) {
      result.errors.push({ file, error: err && err.message ? err.message : String(err) });
    }
  }
  writeCliState(fs, statePath, {
    created: state.created.filter((file) => !settled.has(file)),
    symlink: state.symlink
  });
  return result;
}

/**
 * Make the CLI reachable through ~/.local/bin (Linux fallback).
 * A pre-existing file that is not our symlink is NEVER overwritten — the
 * user's own `dsh` wins, we just report the conflict.
 */
async function ensureFallbackSymlink({ fs, platform, home, shimPath } = {}) {
  const dir = fallbackBinDir(platform, home);
  if (!fs || !dir) return { ok: true, path: null, changed: false, error: null };
  const target = path.join(dir, "dsh");
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  } catch (err) {
    return { ok: false, path: target, changed: false, error: err && err.message ? err.message : String(err) };
  }
  const stat = safeLstat(fs, target);
  if (stat) {
    if (stat.isSymbolicLink()) {
      if (linkPointsAt(fs, target, shimPath)) {
        // Ours and already resolving to the shim — nothing to do.
        if (safeRealpath(fs, target)) return { ok: true, path: target, changed: false, error: null };
        // Ours but DANGLING (the shim dir was removed by hand): re-point it.
        try {
          fs.unlinkSync(target);
          fs.symlinkSync(shimPath, target);
          return { ok: true, path: target, changed: true, error: null };
        } catch (err) {
          return { ok: false, path: target, changed: false, error: err && err.message ? err.message : String(err) };
        }
      }
    }
    // Something that is not our symlink lives there — never overwrite it.
    return { ok: false, path: target, changed: false, error: "conflict" };
  }
  try {
    fs.symlinkSync(shimPath, target);
    return { ok: true, path: target, changed: true, error: null };
  } catch (err) {
    return { ok: false, path: target, changed: false, error: err && err.message ? err.message : String(err) };
  }
}

/** Remove the ~/.local/bin symlink — but only when it is ours. */
async function removeFallbackSymlink({ fs, platform, home, shimPath } = {}) {
  const dir = fallbackBinDir(platform, home);
  if (!fs || !dir) return { ok: true, changed: false, error: null };
  const target = path.join(dir, "dsh");
  const stat = safeLstat(fs, target);
  if (!stat || !stat.isSymbolicLink()) return { ok: true, changed: false, error: null };
  if (!linkPointsAt(fs, target, shimPath)) return { ok: true, changed: false, error: null };
  try {
    fs.unlinkSync(target);
    return { ok: true, changed: true, error: null };
  } catch (err) {
    return { ok: false, changed: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = {
  RC_BEGIN,
  RC_END,
  parsePathEntries,
  pathEntryIndex,
  prependPathEntry,
  removePathEntry,
  parseRegQueryPath,
  parseUserPathListing,
  renderWinCmdShim,
  renderPosixShim,
  renderRcBlock,
  applyRcBlock,
  stripRcBlock,
  rcTargets,
  fallbackBinDir,
  readUserPathWin,
  writeUserPathWin,
  broadcastEnvChangeWin,
  applyRcFiles,
  removeRcFiles,
  ensureFallbackSymlink,
  removeFallbackSymlink
};
