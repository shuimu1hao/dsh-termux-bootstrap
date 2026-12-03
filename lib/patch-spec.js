/**
 * Pure constants and text predicates for the Termux native patches.
 *
 * Everything here mirrors `~/dsh-app/termux-patch.mjs` from the Termux
 * operations manual, so the bootstrap can re-apply the same idempotent edits
 * without depending on that script being present. No cordis/harness imports:
 * the module is unit-tested on its own.
 *
 * @module dsh-termux-bootstrap/patch-spec
 */

/** Node.js major/minor required by dsh 0.2.2 and later. */
export const REQUIRED_NODE = [24, 9];

/** `flock.js` rejects every platform except linux/darwin before the patch. */
export const FLOCK_PLATFORM_GUARD = "if (platform !== 'linux' && platform !== 'darwin') {";
export const FLOCK_PLATFORM_GUARD_PATCHED =
	"if (platform !== 'linux' && platform !== 'darwin' && platform !== 'android') {";

/**
 * The two dsh-app-boot entry points that call the missing Android binding.
 * Relative to the dsh-app `node_modules` directory.
 */
export const BOOT_TARGETS = [
	'@deepseek-ai/dsh-app-boot/lib/index.js',
	'@deepseek-ai/dsh-app-boot/lib/worker/profile-resolution-bootstrap.js'
];

/** Original block: requires `node-addon-require-builtin`, which has no Android binary. */
export const BOOT_ADDON_BLOCK = [
	'\tconst addon = createRequire(import.meta.url)("node-addon-require-builtin");',
	'\tconst esmModule = addon.requireBuiltin("internal/modules/esm/loader");',
	'\tconst cjsModule = addon.requireBuiltin("internal/modules/cjs/loader");',
	'\tconst cjsHelpers = addon.requireBuiltin("internal/modules/helpers");',
	'\tconst esmUtils = addon.requireBuiltin("internal/modules/esm/utils");',
	'\tconst esmResolve = addon.requireBuiltin("internal/modules/esm/resolve");'
].join('\n');

/** Replacement: plain `createRequire`, valid because the launcher passes --expose-internals. */
export const BOOT_PATCH_BLOCK = [
	'\t// Termux patch: node-addon-require-builtin ships no Android binding, so require',
	'\t// Node internals directly; the dsh launcher passes --expose-internals.',
	'\tconst requireInternal = createRequire(import.meta.url);',
	'\tconst esmModule = requireInternal("internal/modules/esm/loader");',
	'\tconst cjsModule = requireInternal("internal/modules/cjs/loader");',
	'\tconst cjsHelpers = requireInternal("internal/modules/helpers");',
	'\tconst esmUtils = requireInternal("internal/modules/esm/utils");',
	'\tconst esmResolve = requireInternal("internal/modules/esm/resolve");'
].join('\n');

/** Markers used to classify a boot source file. */
export const BOOT_PATCHED_MARKER = 'const requireInternal = createRequire(import.meta.url);';
export const BOOT_PENDING_MARKER = 'const addon = createRequire(import.meta.url)("node-addon-require-builtin");';

/** Platform guard accepted by the `flock` binding, used for the report. */
export const HARD_LINK_DENIED_CODES = new Set(['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK']);

/**
 * Node.js version check. Returns a problem message, or undefined when the
 * running Node satisfies dsh's requirement.
 */
export function nodeVersionProblem(version = process.versions.node) {
	const parts = String(version).split('.').map((part) => Number.parseInt(part, 10));
	const [major, minor] = parts;
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return `无法识别 Node.js 版本：${version}`;
	if (major > REQUIRED_NODE[0]) return undefined;
	if (major === REQUIRED_NODE[0] && minor >= REQUIRED_NODE[1]) return undefined;
	return `Node.js ${version} 低于 dsh 要求的 ${REQUIRED_NODE[0]}.${REQUIRED_NODE[1]}`;
}

/**
 * koffi 3.1.x fails to compile on bionic (`statx` layout conflict); the dsh-app
 * package pins 3.4.x through `overrides`. Returns a problem message or undefined.
 */
export function koffiProblem(version) {
	const parts = String(version ?? '').split('.').map((part) => Number.parseInt(part, 10));
	const [major, minor] = parts;
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return `无法识别 koffi 版本：${String(version)}`;
	if (major === 3 && minor < 4) {
		return `koffi ${version} 在 Android(bionic) 上编译失败；在 dsh-app/package.json 的 overrides 里锁定 3.4.x 后重装`;
	}
	return undefined;
}

/** Classify the `flock.js` platform guard. */
export function flockLoaderState(text) {
	if (typeof text !== 'string') return 'unknown';
	if (text.includes(FLOCK_PLATFORM_GUARD_PATCHED)) return 'patched';
	if (text.includes(FLOCK_PLATFORM_GUARD)) return 'pending';
	// A differently formatted guard that already accepts android is good enough.
	if (/\bplatform\b[^\n]*'android'/.test(text)) return 'patched';
	return 'unknown';
}

/** Apply the `flock.js` platform guard patch (idempotent). */
export function patchFlockLoader(text) {
	if (flockLoaderState(text) !== 'pending') return text;
	return text.replace(FLOCK_PLATFORM_GUARD, FLOCK_PLATFORM_GUARD_PATCHED);
}

/** Classify a dsh-app-boot source file. */
export function bootPatchState(text) {
	if (typeof text !== 'string') return 'unknown';
	if (text.includes(BOOT_PATCHED_MARKER)) return 'patched';
	if (text.includes(BOOT_PENDING_MARKER)) return 'pending';
	return 'unknown';
}

/** Replace the addon block with the plain-require block (idempotent). */
export function applyBootPatch(text) {
	if (bootPatchState(text) !== 'pending') return text;
	return text.replace(BOOT_ADDON_BLOCK, BOOT_PATCH_BLOCK);
}

/**
 * Body of `$PREFIX/bin/dsh` for this install. A path under `$HOME` is written
 * as `$HOME/...` so it matches the launcher from `termux-patch.mjs`.
 */
export function launcherBody({ prefix, binPath, home = process.env.HOME }) {
	const display =
		typeof home === 'string' && home.length > 0 && binPath.startsWith(`${home}/`)
			? `$HOME${binPath.slice(home.length)}`
			: binPath;
	return [
		`#!${prefix}/bin/bash`,
		'# dsh launcher for Termux: --expose-internals replaces the missing',
		'# node-addon-require-builtin Android binding (written by dsh-termux-bootstrap).',
		`exec node --expose-internals "${display}" "$@"`,
		''
	].join('\n');
}

/**
 * Compare the installed launcher with the expected one. `ok` tolerates comment
 * differences from `termux-patch.mjs` as long as the exec line is right.
 */
export function launcherState(existing, expected) {
	if (typeof existing !== 'string' || existing.length === 0) return 'missing';
	if (existing === expected) return 'ok';
	const exec = expected.split('\n').find((line) => line.startsWith('exec node --expose-internals'));
	if (typeof exec === 'string' && existing.includes(exec)) return 'ok';
	return 'different';
}
