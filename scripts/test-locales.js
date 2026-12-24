"use strict";

/**
 * Regression lock for locales.js (i18n feature, AGENTS §15):
 *   - t(key, locale, fallback?) returns the localized string, the fallback
 *     when the key is missing in the chosen locale, then the same for the
 *     default locale, then the key itself as a last resort (never throw).
 *   - detectLocale(acceptLanguage) picks a supported locale from the
 *     Accept-Language header (RFC 7231 weight order), falling back to the
 *     module default when nothing matches. Unsupported tags are skipped,
 *     q=0 entries are skipped, malformed entries are skipped.
 *
 * The behaviour is intentionally pure (no I/O, no globals) so the tests
 * run under `npm test` without any Electron / node-specific env.
 */

const { t, detectLocale, SUPPORTED_LOCALES, DEFAULT_LOCALE } = require("../locales.js");

let failures = 0;
function eq(actual, expected, label) {
  const ok = actual === expected;
  console.log((ok ? "ok   " : "FAIL ") + label);
  if (!ok) {
    failures++;
    console.error(`     expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

// ---- SUPPORTED_LOCALES / DEFAULT_LOCALE shape ------------------------------
eq(Array.isArray(SUPPORTED_LOCALES), true, "SUPPORTED_LOCALES is an array");
eq(SUPPORTED_LOCALES.indexOf("zh-CN") >= 0, true, "SUPPORTED_LOCALES contains zh-CN");
eq(SUPPORTED_LOCALES.indexOf("en-US") >= 0, true, "SUPPORTED_LOCALES contains en-US");
eq(DEFAULT_LOCALE, "zh-CN", "default locale is zh-CN");

// ---- t() with explicit locale ---------------------------------------------
eq(t("splash.title", "zh-CN"), "鲸港 WhaleHarbor", "splash.title zh-CN");
eq(t("splash.title", "en-US"), "WhaleHarbor", "splash.title en-US");
eq(t("splash.starting", "en-US"), "Starting…", "splash.starting en-US");
eq(t("splash.starting", "zh-CN"), "正在启动…", "splash.starting zh-CN");

// ---- keys referenced by splash.html data-i18n MUST exist in the source ----
// (splash.port.label was once referenced but never defined → the splash port
// panel rendered the literal key string; 2026-09 review finding.)
eq(t("splash.port.label", "zh-CN"), "端口", "splash.port.label zh-CN (referenced by splash data-i18n)");
eq(t("splash.port.label", "en-US"), "Port", "splash.port.label en-US");
// main.js startup-panel action labels (reverse-lookup table) must resolve.
eq(t("splash.action.changePort", "en-US"), "Change port and retry", "splash.action.changePort en-US");
eq(t("splash.action.changePort", "zh-CN"), "换端口并重试", "splash.action.changePort zh-CN");
eq(t("splash.action.installSwitchRegistry", "zh-CN"), "换镜像重试", "splash.action.installSwitchRegistry zh-CN");
eq(t("splash.action.installContinue", "zh-CN"), "用当前版本继续", "splash.action.installContinue zh-CN");
eq(t("splash.action.enter", "zh-CN"), "进入 DeepSeek Harness", "splash.action.enter zh-CN");
eq(t("splash.action.enter", "en-US"), "Open DeepSeek Harness", "splash.action.enter en-US");
// low-power short label (used when the battery level is unknown).
eq(t("power.lowpower.short", "zh-CN"), "低功耗", "power.lowpower.short zh-CN");
eq(t("power.lowpower.short", "en-US"), "Low power", "power.lowpower.short en-US");

// ---- update-task badge strings (AGENTS: one global update task) -------------
// The sidebar badge renders these while the task runs / after it failed. A
// missing key here used to surface as the raw key in the sidebar, so every
// one is locked in both locales.
eq(t("core.updateBadge.busy", "zh-CN"), "正在更新核心…", "core.updateBadge.busy zh-CN");
eq(t("core.updateBadge.busy", "en-US"), "Updating core…", "core.updateBadge.busy en-US");
eq(t("shell.updateBadge.verifying", "zh-CN"), "正在校验安装包…", "shell.updateBadge.verifying zh-CN");
eq(t("shell.updateBadge.verifying", "en-US"), "Verifying installer…", "shell.updateBadge.verifying en-US");
eq(t("shell.updateBadge.launching", "zh-CN"), "已下载，正在启动安装程序…", "shell.updateBadge.launching zh-CN");
eq(t("shell.updateBadge.launching", "en-US"), "Downloaded — launching installer…", "shell.updateBadge.launching en-US");
eq(t("update.busy.title", "zh-CN"), "更新任务进行中…（全局仅允许一个更新任务）", "update.busy.title zh-CN");
eq(t("update.busy.title", "en-US"), "Update in progress… (only one update task runs at a time)", "update.busy.title en-US");
eq(t("update.failed.title", "zh-CN"), "更新失败，点击重试", "update.failed.title zh-CN");
eq(t("update.failed.title", "en-US"), "Update failed — click to retry", "update.failed.title en-US");
// Labels the badge reuses from the settings page must exist too (percent form).
eq(t("desktop.shellDownloading", "zh-CN", null, { percent: 42 }), "下载中 42%", "desktop.shellDownloading zh-CN interpolates {percent}");
eq(t("desktop.shellDownloading", "en-US", null, { percent: 42 }), "Downloading 42%", "desktop.shellDownloading en-US interpolates {percent}");
eq(t("desktop.shellDownloading.undef", "zh-CN"), "下载中…", "desktop.shellDownloading.undef zh-CN");
eq(t("desktop.shellDownloading.undef", "en-US"), "Downloading…", "desktop.shellDownloading.undef en-US");
eq(t("desktop.shellChecking", "zh-CN"), "检查中…", "desktop.shellChecking zh-CN");
eq(t("desktop.shellChecking", "en-US"), "Checking…", "desktop.shellChecking en-US");

// ---- CLI-on-PATH (把 dsh 命令加入 PATH) -----------------------------------
// Every key of this feature is pinned literally in both locales: the
// settings page renders them with placeholders ({dir} / {path} / {error}),
// so a missing translation would surface as a raw "{dir}" in the UI.
eq(t("desktop.cliOnPath", "zh-CN"), "把 dsh 命令加入 PATH", "desktop.cliOnPath zh-CN");
eq(t("desktop.cliOnPath", "en-US"), "Add the dsh command to PATH", "desktop.cliOnPath en-US");
eq(t("desktop.cliOnPath.hint", "zh-CN"), "把桌面端的 dsh 启动器放到 PATH 最前面，新开的终端里可以直接运行 dsh（与桌面端同一份核心、同一个 Node）。关闭后立即移除。", "desktop.cliOnPath.hint zh-CN");
eq(t("desktop.cliOnPath.hint", "en-US"), "Puts the desktop's dsh launcher at the front of PATH so new terminals can run dsh (same core and Node as the desktop app). Turning it off removes it.", "desktop.cliOnPath.hint en-US");
eq(t("desktop.cliOnPath.applied", "zh-CN"), "已生效：{dir}（新开终端即可使用 dsh）", "desktop.cliOnPath.applied zh-CN");
eq(t("desktop.cliOnPath.applied", "en-US"), "Active: {dir} (open a new terminal to use dsh)", "desktop.cliOnPath.applied en-US");
eq(t("desktop.cliOnPath.pending", "zh-CN"), "尚未写入 PATH", "desktop.cliOnPath.pending zh-CN");
eq(t("desktop.cliOnPath.pending", "en-US"), "Not written to PATH yet", "desktop.cliOnPath.pending en-US");
eq(t("desktop.cliOnPath.error", "zh-CN"), "写入 PATH 失败：{error}", "desktop.cliOnPath.error zh-CN");
eq(t("desktop.cliOnPath.error", "en-US"), "Could not update PATH: {error}", "desktop.cliOnPath.error en-US");
eq(t("desktop.cliOnPath.shadowed", "zh-CN"), "注意：{path} 在 PATH 中仍排在前面，会优先于桌面端", "desktop.cliOnPath.shadowed zh-CN");
eq(t("desktop.cliOnPath.shadowed", "en-US"), "Note: {path} still comes first in PATH and wins over the desktop launcher", "desktop.cliOnPath.shadowed en-US");
eq(t("desktop.cliOnPath.enabled", "zh-CN"), "已开启：dsh 命令已加入 PATH（新开终端生效）", "desktop.cliOnPath.enabled zh-CN");
eq(t("desktop.cliOnPath.enabled", "en-US"), "Enabled: dsh was added to PATH (open a new terminal)", "desktop.cliOnPath.enabled en-US");
eq(t("desktop.cliOnPath.disabled", "zh-CN"), "已关闭：已从 PATH 移除 dsh 命令", "desktop.cliOnPath.disabled zh-CN");
eq(t("desktop.cliOnPath.disabled", "en-US"), "Disabled: dsh was removed from PATH", "desktop.cliOnPath.disabled en-US");
// Placeholder interpolation for this feature (the settings page fills
// {dir} / {path} / {error} from the main process' update state).
eq(t("desktop.cliOnPath.applied", "zh-CN", null, { dir: "C:/shims" }), "已生效：C:/shims（新开终端即可使用 dsh）", "desktop.cliOnPath.applied zh-CN interpolates {dir}");
eq(t("desktop.cliOnPath.applied", "en-US", null, { dir: "C:/shims" }), "Active: C:/shims (open a new terminal to use dsh)", "desktop.cliOnPath.applied en-US interpolates {dir}");
eq(t("desktop.cliOnPath.shadowed", "zh-CN", null, { path: "C:/npm" }), "注意：C:/npm 在 PATH 中仍排在前面，会优先于桌面端", "desktop.cliOnPath.shadowed zh-CN interpolates {path}");
eq(t("desktop.cliOnPath.shadowed", "en-US", null, { path: "C:/npm" }), "Note: C:/npm still comes first in PATH and wins over the desktop launcher", "desktop.cliOnPath.shadowed en-US interpolates {path}");
eq(t("desktop.cliOnPath.error", "zh-CN", null, { error: "EPERM" }), "写入 PATH 失败：EPERM", "desktop.cliOnPath.error zh-CN interpolates {error}");
eq(t("desktop.cliOnPath.error", "en-US", null, { error: "EPERM" }), "Could not update PATH: EPERM", "desktop.cliOnPath.error en-US interpolates {error}");

// ---- t() fallback chain ---------------------------------------------------
// 1) unknown key + explicit fallback string  → fallback
eq(t("never.defined", "en-US", "FALLBACK"), "FALLBACK", "unknown key with explicit fallback");
// 2) unknown key + no fallback + zh-CN default  → key itself (debuggable)
eq(t("never.defined", "en-US"), "never.defined", "unknown key returns key as last resort (debuggable)");
// 3) locale missing in catalog + known key  → falls through to default locale
eq(t("splash.title", "fr-FR"), "鲸港 WhaleHarbor", "unsupported locale falls through to default");
// 4) locale missing + unknown key  → key as last resort
eq(t("never.defined", "fr-FR"), "never.defined", "unsupported locale + unknown key → key");

// ---- t() defensive inputs (no throws) -------------------------------------
let threw = false;
try { t(null, "en-US", "x"); } catch (e) { threw = true; }
eq(threw, false, "t(null, ...) does not throw");
eq(t(null, "en-US", "FB"), "FB", "t(null, ...) returns fallback");

threw = false;
try { t("k", undefined, "FB"); } catch (e) { threw = true; }
eq(threw, false, "t(..., undefined, FB) does not throw");
eq(t("k", undefined, "FB"), "FB", "t(..., undefined, FB) returns fallback");

threw = false;
try { t("k", ""); } catch (e) { threw = true; }
eq(threw, false, "t(..., '') does not throw");

// ---- detectLocale: direct hits --------------------------------------------
eq(detectLocale("zh-CN"), "zh-CN", "detectLocale exact zh-CN");
eq(detectLocale("en-US"), "en-US", "detectLocale exact en-US");
eq(detectLocale("en"), "en-US", "detectLocale primary subtag en → en-US");
eq(detectLocale("zh"), "zh-CN", "detectLocale primary subtag zh → zh-CN");

// ---- detectLocale: multi-value, q weights ---------------------------------
eq(detectLocale("zh-CN,en-US;q=0.9"), "zh-CN", "multi-value: highest weight wins (zh-CN first)");
eq(detectLocale("en-US,zh-CN;q=0.9"), "en-US", "multi-value: explicit weight reorders");
eq(detectLocale("fr-FR;q=0.8,en-US;q=0.5,zh-CN;q=0.3"), "en-US", "multi-value: supported entry above default-support still picks supported");

// ---- detectLocale: q=0 entries are ignored --------------------------------
eq(detectLocale("fr-FR;q=0.8,en-US;q=0"), DEFAULT_LOCALE, "q=0 en-US skipped, no other supported tag → default locale");

// ---- detectLocale: malformed / empty --------------------------------------
eq(detectLocale(""), DEFAULT_LOCALE, "empty Accept-Language → default");
eq(detectLocale(null), DEFAULT_LOCALE, "null Accept-Language → default");
eq(detectLocale(undefined), DEFAULT_LOCALE, "undefined Accept-Language → default");
eq(detectLocale("garbage,,;"), DEFAULT_LOCALE, "garbage → default");
eq(detectLocale("zh-Hans"), "zh-CN", "zh-Hans (Chinese Simplified macro) → zh-CN (Simplified Chinese is the supported Chinese)");

// ---- restart-core shortcut hint (AGENTS §5) --------------------------------
// Pinned literally, not just "key exists": the mac hint has now been wrong
// TWICE. v1.10.5 advertised ⌘⇧R, which collides with the shell's own
// `{ role: "forceReload" }` in buildMenu() — a binding invisible to any scan of
// the DSH core tree. If this assertion fires, the accelerator in
// restartCoreAccelerator() changed without the three copies being resynced, or
// somebody re-litigated the chord without grepping main.js's Menu template.
// test-shortcut-collisions.js is the other half of this lock.
eq(t("core.shortcut.mac", "zh-CN"), "快捷键：⌘ R 刷新页面；⌃ ⌥ ⇧ R 重启核心", "core.shortcut.mac zh-CN");
eq(t("core.shortcut.mac", "en-US"), "Shortcuts: ⌘ R reload · ⌃ ⌥ ⇧ R restart core", "core.shortcut.mac en-US");
eq(t("core.shortcut.win", "zh-CN"), "快捷键：Ctrl+R 刷新页面；Ctrl+Alt+Shift+R 重启核心", "core.shortcut.win zh-CN");
eq(t("core.shortcut.win", "en-US"), "Shortcuts: Ctrl+R reload · Ctrl+Alt+Shift+R restart core", "core.shortcut.win en-US");

if (failures) {
  console.error(`\n${failures} assertion(s) failed`);
  process.exit(1);
}
console.log("\nall locales assertions passed");
