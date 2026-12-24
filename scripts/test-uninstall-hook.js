"use strict";

/**
 * Regression lock for the NSIS uninstall hook:
 *   build/installer.nsh              — the NSIS side (customUnInstall)
 *   build/dsh-cli-path-uninstall.ps1 — the PowerShell side (the actual cleanup)
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The hook runs at the very END of an uninstall, when $INSTDIR is already gone,
 * and it edits the USER's own PATH. Two things can go wrong without anybody
 * noticing until a user uninstalls:
 *
 *   - the script stops being pure ASCII (it is embedded in the uninstaller and
 *     compiled on machines whose code page we do not control), or its baked-in
 *     <userData> paths drift from package.json's productName (productName IS
 *     the userData folder name);
 *   - someone "simplifies" the script into something that writes the PATH with
 *     setx / SetEnvironmentVariable, touches HKLM, or deletes the shim before
 *     the PATH entry is provably gone.
 *
 * So this test pins the red lines from AGENTS.md 1d statically, and — on
 * Windows, where powershell.exe exists — runs the shipped script once against
 * a registry key that does not exist: it must refuse and change nothing. That
 * one run also proves the file is syntactically valid PowerShell.
 *
 * Zero dependencies: Node built-ins only. Runs on Linux CI too (the dynamic
 * part is skipped there).
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const NSH = path.join(ROOT, "build", "installer.nsh");
const PS1 = path.join(ROOT, "build", "dsh-cli-path-uninstall.ps1");
const pkg = require(path.join(ROOT, "package.json"));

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

function skip(label) {
  skipped++;
  console.log("skip " + label);
}

function isAscii(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0 || code > 0x7f) return false;
  }
  return true;
}

// ---- fixtures --------------------------------------------------------------

const nsh = fs.readFileSync(NSH, "utf8");
const ps1 = fs.readFileSync(PS1, "utf8");
const productName = (pkg.build && pkg.build.productName) || pkg.productName;

// ---- build/installer.nsh ---------------------------------------------------

ok(fs.existsSync(NSH), "build/installer.nsh exists");
ok(isAscii(nsh), "build/installer.nsh is pure ASCII (it is compiled by makensis on any code page)");
ok(/^!macro customUnInstall$/m.test(nsh), "build/installer.nsh defines !macro customUnInstall");
ok(/^!ifmacrodef customUnInstall$/m.test(nsh),
  "build/installer.nsh guards against being included twice (!ifmacrodef customUnInstall)");
ok(nsh.includes('File /oname=$PLUGINSDIR\\dsh-cli-path-uninstall.ps1 "${BUILD_RESOURCES_DIR}\\dsh-cli-path-uninstall.ps1"'),
  "the script is embedded from ${BUILD_RESOURCES_DIR} and extracted to $PLUGINSDIR");
ok(nsh.includes("nsExec::ExecToLog"), "the script is run with nsExec::ExecToLog (its output lands in the uninstall log)");
ok(nsh.includes("-NoProfile -NonInteractive -ExecutionPolicy Bypass -File"),
  "PowerShell is started with -NoProfile -NonInteractive -ExecutionPolicy Bypass -File");
ok(nsh.includes('"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe"'),
  "PowerShell is called through $SYSDIR (an uninstaller cannot rely on the user's PATH)");
ok(nsh.includes('"--updated"') && nsh.includes("${isUpdated}"),
  "an upgrade is detected through BOTH --updated and ${isUpdated}");
ok(/!ifdef DSH_CLI_PATH_UNINSTALL_ARGS[\s\S]*?nsExec::ExecToLog `\$\{DSH_CLI_PATH_UNINSTALL_CMD\} \$\{DSH_CLI_PATH_UNINSTALL_ARGS\}`[\s\S]*?!else[\s\S]*?nsExec::ExecToLog `\$\{DSH_CLI_PATH_UNINSTALL_CMD\}`[\s\S]*?!endif/
  .test(nsh),
  "a release build passes NO argument to the script (the e2e-only define adds them)");
ok(!/\bsetx\b/i.test(nsh) && !/SetEnvironmentVariable/i.test(nsh),
  "the NSIS side never mentions setx / SetEnvironmentVariable");
ok(!/HKLM|LocalMachine/i.test(nsh), "the NSIS side never mentions HKLM / LocalMachine");
ok(!/^\s*(Abort|Quit|MessageBox)\b/m.test(nsh),
  "a failed cleanup never aborts the uninstall and never pops a dialog (DetailPrint only)");
ok(/\$R0 != 0[\s\S]*?DetailPrint/.test(nsh), "a non-zero exit is reported through DetailPrint");

// ---- build/dsh-cli-path-uninstall.ps1 --------------------------------------

ok(fs.existsSync(PS1), "build/dsh-cli-path-uninstall.ps1 exists");
ok(isAscii(ps1), "build/dsh-cli-path-uninstall.ps1 is pure ASCII (it is embedded in the uninstaller)");

const firstStatement = ps1.split(/\r?\n/).find((line) => line.trim() !== "" && !line.trim().startsWith("#"));
eq(firstStatement, "param(", "the first statement is the param() block (PowerShell requires it first)");

ok(ps1.includes("[string]$ShimRel = '" + productName + "\\bin'"),
  `-ShimRel defaults to '<productName>\\bin' (${productName}\\bin) — productName decides <userData>`);
ok(ps1.includes("[string]$AppProcess = '" + productName + "'"),
  `-AppProcess defaults to '<productName>' (${productName})`);
ok(/\[string\]\$HiveSubKey = 'Environment'/.test(ps1), "-HiveSubKey defaults to 'Environment' (HKCU\\Environment)");

ok(ps1.includes("[Microsoft.Win32.Registry]::CurrentUser"), "only HKCU is opened (Registry::CurrentUser)");
ok(!/LocalMachine|HKLM/.test(ps1), "the script never mentions HKLM / LocalMachine");
ok(!/\bsetx\b/i.test(ps1) && !/SetEnvironmentVariable/i.test(ps1),
  "the script never uses setx / SetEnvironmentVariable (they truncate or expand %VAR%)");
ok(ps1.includes("DoNotExpandEnvironmentNames"), "the raw, unexpanded value is read (DoNotExpandEnvironmentNames)");
ok(ps1.includes("GetValueKind('Path')"), "the registry type is read before anything is written");
ok(/RegistryValueKind\]::String/.test(ps1) && /RegistryValueKind\]::ExpandString/.test(ps1),
  "only REG_SZ / REG_EXPAND_SZ are accepted; any other type means 'change nothing'");
ok(ps1.includes("$rw.SetValue('Path', $next, $kind)"), "the value is written back with the ORIGINAL registry type");
ok(ps1.includes("[StringComparison]::Ordinal"),
  "the read-back comparison is ordinal (a case-insensitive compare could hide a changed value)");
ok(/\$rb\.SetValue\('Path', \$raw, \$kind\)/.test(ps1), "a failed round trip puts the ORIGINAL value back");
ok(ps1.includes("SendMessageTimeout") && ps1.includes("'Environment'"),
  "WM_SETTINGCHANGE(\"Environment\") is broadcast after a change");

ok(ps1.includes("Get-Process -Name $AppProcess"), "a still-running app blocks the cleanup");
ok(ps1.includes("$env:APPDATA") && ps1.includes("IsPathRooted") && ps1.includes("StartsWith($appDataRoot"),
  "APPDATA must be set, absolute, and the shim dir must live under it");

ok(ps1.includes("@('dsh', 'dsh.cmd')"), "both shim files are deleted");
ok(ps1.includes("@('cli-path-backup.json', 'cli-path-state.json')"), "the backup and the state file are deleted");
ok(ps1.includes("cli-path-backup'") || ps1.includes('"cli-path-backup"'), "the POSIX backup directory is deleted too");

const writeAt = ps1.indexOf("$rw.SetValue('Path', $next, $kind)");
const deleteAt = ps1.indexOf("[IO.File]::Delete($f)");
const verifyAt = ps1.indexOf("$backKind -ne $kind");
ok(writeAt > 0 && verifyAt > writeAt && deleteAt > verifyAt,
  "ORDER: write the PATH, verify the round trip, and only then delete the shim (never the other way round)");
ok(ps1.indexOf("Stop-Cleanup $verifyFail") < deleteAt,
  "a failed verification stops before anything is deleted");
ok(/function Stop-Cleanup[\s\S]*?nothing was changed[\s\S]*?exit 1/.test(ps1),
  "Stop-Cleanup says 'nothing was changed' and exits 1");
ok(/^ {2}exit 0$/m.test(ps1), "the clean path exits 0");
ok(!/Invoke-Expression|\biex\b|Remove-Item/.test(ps1), "no Invoke-Expression / iex / Remove-Item");

// ---- package.json wiring ---------------------------------------------------

ok(String(pkg.scripts.test).includes("node scripts/test-uninstall-hook.js"),
  "npm test runs scripts/test-uninstall-hook.js");
eq(pkg.scripts["test:e2e:uninstall-cli-path"], "node scripts/e2e-uninstall-cli-path.js",
  "npm run test:e2e:uninstall-cli-path runs scripts/e2e-uninstall-cli-path.js");
ok(fs.existsSync(path.join(ROOT, "scripts", "e2e-uninstall-cli-path.js")), "scripts/e2e-uninstall-cli-path.js exists");

// ---- dynamic smoke (Windows only) ------------------------------------------
// Run the SHIPPED script against a registry key that does not exist, with a
// shim dir that does not exist either and an app name that is not running:
// it must refuse, say why, exit 1 — and, since nothing is reachable, change
// nothing. (It also proves the file is valid PowerShell.)

const pwsh = process.platform === "win32" ? "powershell.exe" : "";
if (!pwsh) {
  skip("dynamic smoke: the shipped script refuses an unreadable key (no powershell.exe on this platform)");
} else {
  const id = `${process.pid}-${Date.now().toString(36)}`;
  const r = spawnSync(pwsh, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PS1,
    "-ShimRel", `dsh-uninstall-hook-selftest-${id}\\bin`,
    "-AppProcess", `dsh-uninstall-hook-selftest-none-${id}`,
    "-HiveSubKey", `Software\\dsh-uninstall-hook-selftest-${id}\\nokey`
  ], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  const out = String(r.stdout || "").trim();
  eq(r.status, 1, "dynamic smoke: exit code 1 when the environment key cannot be opened");
  ok(out.includes("cleanup skipped: cannot open the environment key"),
    "dynamic smoke: the reason is the unreadable key (and the script parsed and ran)");
  ok(out.includes("nothing was changed"), "dynamic smoke: it says nothing was changed");
  ok(!/cannot be loaded|Unexpected token|ParseError|term 'param'/i.test(String(r.stderr || "")),
    "dynamic smoke: PowerShell reported no parse/load error");
}

console.log("");
if (failures > 0) {
  console.log(`${failures} assertion(s) FAILED`);
  process.exit(1);
}
console.log(`all uninstall-hook assertions passed (${skipped} skipped)`);
