#!/usr/bin/env node
"use strict";

/**
 * apply-cli-path.js — publish (or un-publish) the `dsh` CLI on the user's
 * PATH WITHOUT starting the desktop app.
 *
 * WHY THIS EXISTS
 * ---------------
 * The desktop shell normally owns this: it writes the `dsh` shim into
 * <userData>/bin and prepends that directory to the user's PATH (see
 * cli-path.js + main.js, AGENTS.md §1d). But the shell only does that while
 * it is running, and only when it is PACKAGED (a dev run is gated off on
 * purpose — see cliPathGate()). So when the publication goes wrong (a
 * missing shim, a PATH entry that never landed, a half-reverted rc file)
 * there is no in-app way to fix it: the app is exactly the thing that is
 * broken.
 *
 * This script is the manual fallback. It reuses cli-path.js verbatim (no
 * logic is copied — the registry write, the rc block and the symlink all
 * come from the same module the app uses), it never touches the SYSTEM
 * PATH, and it never uses `setx` / [Environment]::SetEnvironmentVariable
 * (both mangle the value — see cli-path.js).
 *
 * USAGE
 * -----
 *   node scripts/apply-cli-path.js [options]
 *
 *     --user-data <dir>   the shell's userData directory (default: derived
 *                         from package.json's productName)
 *     --node <path>       the node binary the shim must run (default: the
 *                         bundled runtime next to the app; NEVER a node from
 *                         the user's PATH — the user's node stays the user's)
 *     --bin <path>        the DSH core's bin.js (default: the managed
 *                         install under <userData>/dsh)
 *     --revert            remove the publication again (full rollback)
 *     --yes               actually write (without it: a DRY RUN that only
 *                         prints the plan)
 *
 * A dry run is the default: nothing is written, nothing is read from the
 * registry except the current user PATH (read-only), and the plan is
 * printed. `--yes` performs the write.
 *
 * TWO RULES THAT MATTER MORE THAN THE REST
 * ----------------------------------------
 *  1. A FAILED read of the user's PATH is never treated as "the user has no
 *     PATH". The read lists the whole HKCU\Environment key (a `/v Path`
 *     query exits 1 both for "no such value" and for a real failure), and
 *     the three states are kept apart: { type, value } / null (the key
 *     listed fine and holds no Path) / { error } (the read failed). On
 *     { error } nothing is written — writing then would replace the user's
 *     whole PATH with just the shim directory.
 *  2. A rollback that did not fully succeed keeps its shim. Deleting the
 *     launcher while a PATH entry or an rc marker block still points at it
 *     leaves a DANGLING entry: the user's `dsh` stops working and there is
 *     nothing left to fix it with. The shim, the backup and the state file
 *     are therefore removed only when EVERY step succeeded.
 *
 * Node built-ins only; Node 20 compatible.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");

const cliPath = require("../cli-path.js");

const execFileAsync = promisify(execFile);
const PRODUCT_NAME = require("../package.json").productName;

// The same conservative cap as main.js (CLI_PATH_MAX_LENGTH): the Windows
// environment block allows 32 KB, but a PATH that long is already broken —
// refuse rather than truncate the user's PATH.
const CLI_PATH_MAX_LENGTH = 16384;

const PLATFORM = process.platform;
const IS_WIN = PLATFORM === "win32";

// ---- output ----------------------------------------------------------------

function out(line) {
  console.log(line);
}

function step(line) {
  console.log("  " + line);
}

function warn(line) {
  console.error("warning: " + line);
}

function fail(line) {
  console.error("error: " + line);
}

class UsageError extends Error {}

// ---- argument parsing ------------------------------------------------------

function requireValue(argv, index, flag) {
  const value = argv[index];
  if (typeof value !== "string" || value.startsWith("--")) {
    throw new UsageError(`${flag} needs a value`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = { userData: null, node: null, bin: null, revert: false, yes: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--revert") opts.revert = true;
    else if (arg === "--yes" || arg === "-y") opts.yes = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--user-data") opts.userData = requireValue(argv, ++i, "--user-data");
    else if (arg === "--node") opts.node = requireValue(argv, ++i, "--node");
    else if (arg === "--bin") opts.bin = requireValue(argv, ++i, "--bin");
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return opts;
}

function usage() {
  out("apply-cli-path.js — publish (or revert) the `dsh` CLI on the user's PATH");
  out("");
  out("  node scripts/apply-cli-path.js [--user-data <dir>] [--node <path>] [--bin <path>] [--revert] [--yes]");
  out("");
  out("  --user-data <dir>   the shell's userData dir (default: from package.json productName)");
  out("  --node <path>       the node binary the shim runs (default: the bundled runtime)");
  out("  --bin <path>        the DSH core's bin.js (default: <userData>/dsh/...)");
  out("  --revert            remove the publication again");
  out("  --yes               actually write (default: dry run, nothing is written)");
}

// ---- path resolution -------------------------------------------------------

/** The shell's userData directory, derived from package.json's productName. */
function defaultUserData() {
  if (IS_WIN) {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, PRODUCT_NAME);
  }
  if (PLATFORM === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", PRODUCT_NAME);
  }
  return path.join(os.homedir(), ".config", PRODUCT_NAME);
}

/**
 * Where the bundled node runtime may live.
 *
 * The bundled runtime ships inside the app bundle (`resources/node/<plat>-
 * <arch>`); a dev checkout has it under `build/node/`. We NEVER fall back
 * to a `node` on the user's PATH: the shim must run the SAME node the app
 * would use (AGENTS §1b — the user's own node must stay the user's own).
 */
function nodeCandidates(userData) {
  const exe = IS_WIN ? "node.exe" : "node";
  const tag = `${PLATFORM}-${process.arch}`;
  const appRoot = path.resolve(__dirname, "..");
  const list = [];
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    list.push(path.join(local, "Programs", PRODUCT_NAME, "resources", "node", tag, exe));
  }
  if (PLATFORM === "darwin") {
    list.push(path.join("/Applications", `${PRODUCT_NAME}.app`, "Contents", "Resources", "node", tag, exe));
  }
  list.push(path.join(appRoot, "resources", "node", tag, exe));
  list.push(path.join(appRoot, "build", "node", tag, exe));
  list.push(path.join(path.dirname(userData), "resources", "node", tag, exe));
  list.push(path.join(userData, "node", tag, exe));
  return list;
}

function resolveNode(explicit, userData) {
  if (explicit) {
    return fs.existsSync(explicit) ? explicit : null;
  }
  for (const candidate of nodeCandidates(userData)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** The DSH core's bin.js (the managed install under <userData>/dsh). */
function defaultBin(userData) {
  return path.join(userData, "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
}

// ---- atomic file write -----------------------------------------------------

/** Temp file + rename in the same directory (a crash never leaves a half-written shim). */
function writeFileAtomic(file, text, mode) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.apply-cli-path-${process.pid}-${Date.now().toString(36)}`);
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: typeof mode === "number" ? mode : 0o644 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

// ---- the two flows ---------------------------------------------------------

/**
 * Publish the CLI: shim first, then the PATH entry / rc files.
 * Returns 0 on success, 1 on failure.
 */
async function applyFlow(ctx) {
  const { userData, shimDir, binPath, nodePath } = ctx;

  // Windows: read the user's PATH FIRST. A FAILED read must abort before we
  // write anything: treating it as "the user has no PATH" would replace the
  // user's whole PATH with just the shim directory (and back up an empty
  // string). "No Path value" (null) is a legitimate answer — only an
  // explicit { error } is a failure.
  let winCurrent = null;
  if (IS_WIN) {
    winCurrent = await cliPath.readUserPathWin({ execFile: execFileAsync });
    if (winCurrent && winCurrent.error) {
      fail(`could not read HKCU\\Environment\\Path: ${winCurrent.error}`);
      fail("refusing to touch the user PATH (its current value is unknown — writing now could destroy it)");
      return 1;
    }
  }

  // 1. the shim
  const posixShim = cliPath.renderPosixShim({ node: nodePath, bin: binPath, runAsNode: false });
  const cmdShim = cliPath.renderWinCmdShim({ node: nodePath, bin: binPath, runAsNode: false });
  const shimFiles = IS_WIN
    ? [{ file: path.join(shimDir, "dsh.cmd"), text: cmdShim, mode: 0o644 },
      { file: path.join(shimDir, "dsh"), text: posixShim, mode: 0o755 }]
    : [{ file: path.join(shimDir, "dsh"), text: posixShim, mode: 0o755 }];

  out("shim:");
  for (const shim of shimFiles) step(shim.file);
  for (const shim of shimFiles) {
    writeFileAtomic(shim.file, shim.text, shim.mode);
  }
  step("written");

  // 2. the PATH entry / the rc files
  if (IS_WIN) {
    const type = winCurrent ? winCurrent.type : "REG_EXPAND_SZ";
    const value = winCurrent ? winCurrent.value : "";
    const pre = cliPath.prependPathEntry(value, shimDir, {
      win: true,
      delimiter: ";",
      maxLength: CLI_PATH_MAX_LENGTH
    });
    if (pre.error) {
      fail(pre.error === "too-long"
        ? `the user PATH would exceed ${CLI_PATH_MAX_LENGTH} characters — refusing to write`
        : `cannot compute the new PATH (${pre.error})`);
      return 1;
    }
    if (!pre.changed) {
      out("PATH:");
      step("HKCU\\Environment\\Path already starts with the shim dir — nothing to do");
      return 0;
    }
    // The backup holds the ORIGINAL type + the UNEXPANDED value.
    const backupFile = path.join(userData, "cli-path-backup.json");
    if (!fs.existsSync(backupFile)) {
      writeFileAtomic(backupFile, JSON.stringify({
        type,
        value,
        savedAt: new Date().toISOString(),
        dir: shimDir
      }, null, 2), 0o644);
    }
    const write = await cliPath.writeUserPathWin({ execFile: execFileAsync }, type, pre.value);
    if (!write.ok) {
      fail(`the registry write failed: ${write.error}`);
      warn(`the original PATH is still backed up in ${backupFile}`);
      return 1;
    }
    out("PATH:");
    step(`HKCU\\Environment\\Path updated (${type})`);
    step(`backup: ${backupFile}`);
    const bc = await cliPath.broadcastEnvChangeWin({ execFile: execFileAsync });
    if (!bc.ok) warn(`the environment broadcast failed (${bc.error}) — new terminals may need a restart`);
    else step("broadcast: WM_SETTINGCHANGE(\"Environment\")");
    return 0;
  }

  // POSIX: the rc marker block + the ~/.local/bin symlink.
  const home = os.homedir();
  const statePath = path.join(userData, "cli-path-state.json");
  const backupDir = path.join(userData, "cli-path-backup");
  const rc = await cliPath.applyRcFiles({ fs, platform: PLATFORM, home, dir: shimDir, backupDir, statePath });
  out("rc files:");
  if (rc.changed.length) {
    for (const c of rc.changed) step(`${c.file}${c.created ? " (created)" : " (patched)"}`);
  } else {
    step("nothing to change");
  }
  for (const e of rc.errors) fail(`rc file ${e.file}: ${e.error}`);

  const link = await cliPath.ensureFallbackSymlink({
    fs,
    platform: PLATFORM,
    home,
    shimPath: path.join(shimDir, "dsh")
  });
  out("fallback symlink:");
  if (link.path) step(`${link.path}${link.changed ? " (created)" : " (unchanged)"}`);
  else step("not used on this platform");
  if (!link.ok) warn(`the fallback symlink failed: ${link.error}`);
  return rc.errors.length ? 1 : 0;
}

/**
 * Un-publish the CLI: PATH entry / rc block / symlink / shim files.
 * The backup + state files are only dropped when EVERYTHING succeeded.
 */
async function revertFlow(ctx) {
  const { userData, shimDir } = ctx;
  let clean = true;

  if (IS_WIN) {
    const current = await cliPath.readUserPathWin({ execFile: execFileAsync });
    if (current && current.error) {
      // The read FAILED: we do not know what the user's PATH looks like, so
      // we must not touch it — and we must not pretend there is "nothing to
      // remove" (the entry may well still be there).
      fail(`could not read HKCU\\Environment\\Path: ${current.error}`);
      fail("nothing was changed — the shim, the backup and the state file are KEPT");
      clean = false;
    } else if (!current) {
      out("PATH:");
      step("the user PATH holds no Path value — nothing to remove");
    } else {
      const removed = cliPath.removePathEntry(current.value, shimDir, { win: true, delimiter: ";" });
      if (!removed.changed) {
        out("PATH:");
        step("the shim dir is not in the user PATH — nothing to do");
      } else {
        const write = await cliPath.writeUserPathWin({ execFile: execFileAsync }, current.type, removed.value);
        out("PATH:");
        if (write.ok) {
          step(`HKCU\\Environment\\Path updated (${current.type})`);
          const bc = await cliPath.broadcastEnvChangeWin({ execFile: execFileAsync });
          if (!bc.ok) warn(`the environment broadcast failed (${bc.error})`);
        } else {
          fail(`the registry write failed: ${write.error}`);
          clean = false;
        }
      }
    }
  } else {
    const home = os.homedir();
    const statePath = path.join(userData, "cli-path-state.json");
    const rc = await cliPath.removeRcFiles({ fs, platform: PLATFORM, home, dir: shimDir, statePath });
    out("rc files:");
    if (rc.changed.length) {
      for (const c of rc.changed) step(`${c.file}${c.created ? " (deleted)" : " (cleaned)"}`);
    } else {
      step("nothing to clean");
    }
    for (const e of rc.errors) {
      fail(`rc file ${e.file}: ${e.error}`);
      clean = false;
    }
    const link = await cliPath.removeFallbackSymlink({
      fs,
      platform: PLATFORM,
      home,
      shimPath: path.join(shimDir, "dsh")
    });
    out("fallback symlink:");
    if (link.changed) step("removed");
    else step("nothing to remove");
    if (!link.ok) {
      warn(`the fallback symlink removal failed: ${link.error}`);
      clean = false;
    }
  }

  // The shim files themselves — but ONLY when the rollback was complete.
  // A PATH entry or an rc block that is still there points at this
  // directory: deleting the launcher would leave a DANGLING entry (the
  // user's `dsh` would stop working with no launcher to point at).
  out("shim:");
  if (!clean) {
    step("KEPT — the rollback was not complete (a PATH entry or an rc block still points at it)");
  } else {
    for (const name of ["dsh", "dsh.cmd"]) {
      const file = path.join(shimDir, name);
      if (!fs.existsSync(file)) continue;
      try {
        fs.unlinkSync(file);
        step(`${file} (removed)`);
      } catch (err) {
        fail(`${file}: ${err && err.message ? err.message : String(err)}`);
        clean = false;
      }
    }
    try {
      if (fs.existsSync(shimDir) && fs.readdirSync(shimDir).length === 0) fs.rmdirSync(shimDir);
    } catch { /* the directory is not empty (or not there) — leave it alone */ }
  }

  if (clean) {
    for (const name of ["cli-path-backup.json", "cli-path-state.json"]) {
      try { fs.unlinkSync(path.join(userData, name)); } catch { /* ignore */ }
    }
    try { fs.rmSync(path.join(userData, "cli-path-backup"), { recursive: true, force: true }); } catch { /* ignore */ }
    out("cleanup:");
    step("the backup + state files were removed");
  } else {
    out("cleanup:");
    step("the backup + state files were KEPT (the rollback was not complete)");
    step("the shim, the backup and the state file were KEPT — fix the cause and run --revert again");
  }
  return clean ? 0 : 1;
}

// ---- dry run ---------------------------------------------------------------

async function dryRun(ctx, opts) {
  const { userData, shimDir, binPath, nodePath, binOk, nodeOk } = ctx;
  out("dry run — nothing is written. Re-run with --yes to apply.");
  out("");
  out("paths:");
  step(`userData : ${userData}`);
  step(`shim dir : ${shimDir}`);
  if (opts.revert) {
    step("node     : not needed (a revert only removes what is there)");
    step("core bin : not needed (a revert only removes what is there)");
  } else {
    step(`node     : ${nodeOk ? nodePath : "NOT FOUND — pass --node <path>"}`);
    step(`core bin : ${binOk ? binPath : "NOT FOUND — pass --bin <path>"}`);
  }
  if (opts.revert) {
    out("");
    out("plan (revert):");
    if (IS_WIN) {
      step("list HKCU\\Environment (the whole key) and remove the shim dir from the Path value");
      step("if that read FAILS: nothing is changed at all (exit 1) — a failed read is not 'no PATH'");
      step("write it back with the ORIGINAL registry type (never setx)");
      step('broadcast WM_SETTINGCHANGE("Environment")');
    } else {
      step("strip the marker block from the rc files (delete the ones we created)");
      step("an UNTERMINATED marker block is skipped (the file is not ours) — that is an error");
      step("remove the ~/.local/bin symlink (only ours)");
    }
    step("delete the shim files (dsh, dsh.cmd) and the directory if it is empty");
    step("the shim, the backup and the state files are deleted ONLY if everything succeeded");
    step("(otherwise they are KEPT — a PATH entry without a launcher is a dangling entry)");
    return 0;
  }
  out("");
  out("plan (apply):");
  if (IS_WIN) {
    step("list HKCU\\Environment (the whole key) and read the Path value");
    step("if that read FAILS: nothing is written at all (exit 1) — a failed read is not 'no PATH'");
    step(`write ${path.join(shimDir, "dsh.cmd")} (cmd.exe)`);
    step(`write ${path.join(shimDir, "dsh")} (Git Bash / MSYS)`);
    step(`prepend the shim dir (max ${CLI_PATH_MAX_LENGTH} chars, no quotes, no trailing separator)`);
    step(`write ${path.join(userData, "cli-path-backup.json")} (only if it does not exist yet)`);
    step("write HKCU\\Environment\\Path back (reg.exe add, the original type is kept)");
    step('broadcast WM_SETTINGCHANGE("Environment")');
  } else {
    step(`write ${path.join(shimDir, "dsh")} (mode 0755)`);
    step("append the marker block to the rc files (idempotent, atomically, with a backup)");
    step("create the ~/.local/bin symlink (only if it is not somebody else's)");
    step(`state: ${path.join(userData, "cli-path-state.json")}`);
    step(`backup: ${path.join(userData, "cli-path-backup")}`);
  }
  if (!binOk || !nodeOk) {
    out("");
    warn("the plan above cannot be executed yet: the node runtime and/or the DSH core were not found.");
    warn("start the desktop app once (it installs the core), or pass --node and --bin explicitly.");
  }
  return 0;
}

// ---- main ------------------------------------------------------------------

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      fail(err.message);
      usage();
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    usage();
    return 0;
  }

  const userData = path.resolve(opts.userData || defaultUserData());
  const shimDir = path.join(userData, "bin");
  const binPath = path.resolve(opts.bin || defaultBin(userData));
  const nodePath = opts.node ? path.resolve(opts.node) : resolveNode(null, userData);
  const binOk = fs.existsSync(binPath);
  const nodeOk = !!nodePath && fs.existsSync(nodePath);
  const ctx = { userData, shimDir, binPath, nodePath, binOk, nodeOk };

  out(`dsh CLI on PATH — ${opts.revert ? "revert" : "apply"} (${PRODUCT_NAME})`);
  out("");

  if (!opts.yes) {
    return dryRun(ctx, opts);
  }

  if (opts.revert) {
    return revertFlow(ctx);
  }

  // Apply: everything must be resolvable BEFORE we touch anything.
  if (!binOk) {
    fail(`the DSH core was not found at ${binPath}`);
    fail("pass --bin <path> (the core's lib/bin.js) or start the desktop app once so it installs the core");
    return 1;
  }
  if (!nodeOk) {
    fail("the bundled node runtime was not found");
    fail("pass --node <path> (the node binary the shim must run) — this script never falls back to a node from your PATH");
    return 1;
  }
  try {
    return await applyFlow(ctx);
  } catch (err) {
    fail(err && err.message ? err.message : String(err));
    warn("nothing else was touched; the shim (if written) is harmless without a PATH entry");
    return 1;
  }
}

main().then((code) => {
  process.exit(code);
}).catch((err) => {
  fail(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
