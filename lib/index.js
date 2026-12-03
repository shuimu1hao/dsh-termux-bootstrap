/**
 * `dsh-termux-bootstrap` — a one-shot Termux setup assistant for DeepSeek
 * Harness.
 *
 * The Web Plugins page installs a bundle; this row finishes the Termux-specific
 * setup that a plain npm install leaves broken, then removes itself from the
 * running profile:
 *
 * 1. repair the Android patches (flock binding + platform guard, dsh-app-boot
 *    internal-module entry points, the `$PREFIX/bin/dsh` launcher) and check
 *    pnpm/node/storage;
 * 2. install and select the Termux terminal bundle `dsh-termux-shell`, which
 *    provides `termux_bash` and the session-log hard-link fallback;
 * 3. write a report to `~/.dsh/termux-bootstrap/report.md`;
 * 4. disable this plugin row through `pluginManager` so it runs exactly once.
 *
 * @module dsh-termux-bootstrap
 */
import z from '@deepseek-ai/schemastery';
import { runBootstrap } from './bootstrap.js';
import { DEFAULT_DOWNLOAD_SOURCES } from './installer.js';

export const name = 'termux-bootstrap';

/** Only the profile plugin manager is needed; without it nothing can be changed. */
export const inject = ['pluginManager'];

export const Config = z.object({
	/** Run the bootstrap on startup. */
	enabled: z.boolean().default(true),
	/** Run again even when a previous run completed with the same plugin version. */
	rerun: z.boolean().default(false),
	/** Wait this long after the plugin mounts, so startup is never blocked. */
	delayMs: z.number().default(3000),
	/** dsh-app installation directory; empty means `$HOME/dsh-app`. */
	dshAppDir: z.string().default(''),
	/** Install and select the Termux terminal bundle. */
	installTerminalPlugin: z.boolean().default(true),
	/** Terminal bundle package name. */
	terminalBundle: z.string().default('dsh-termux-shell'),
	/** Local source directory for the terminal bundle; empty means `$HOME/dsh-plugins/<terminalBundle>`. */
	terminalSourceDir: z.string().default(''),
	/** Tarball URLs tried in order when the local source directory is missing. */
	downloadSources: z.array(z.string()).default(DEFAULT_DOWNLOAD_SOURCES),
	/** Allow `npm rebuild` for a missing PTY artifact. Rewrites files the running dsh has loaded. */
	repairNativeModules: z.boolean().default(false),
	/** Disable this plugin row once every step is done. */
	disableWhenDone: z.boolean().default(true),
	/** Stop retrying after this many runs that did not complete. */
	maxAttempts: z.number().default(3),
	/** Timeout for each child command. */
	commandTimeoutMs: z.number().default(600000)
});

function take(config, key, fallback) {
	const value = config?.[key];
	if (value === undefined || value === null) return fallback;
	return typeof value.get === 'function' ? value.get() : value;
}

function positive(value, fallback) {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? number : fallback;
}

/** Materialize the row config once; the Web form may hand over reactive cells. */
export function normalizeConfig(config = {}) {
	const sources = take(config, 'downloadSources', DEFAULT_DOWNLOAD_SOURCES);
	const delay = Number(take(config, 'delayMs', 3000));
	return {
		enabled: take(config, 'enabled', true) !== false,
		rerun: take(config, 'rerun', false) === true,
		delayMs: Number.isFinite(delay) ? Math.min(Math.max(delay, 0), 600000) : 3000,
		dshAppDir: take(config, 'dshAppDir', ''),
		installTerminalPlugin: take(config, 'installTerminalPlugin', true) !== false,
		terminalBundle: take(config, 'terminalBundle', 'dsh-termux-shell') || 'dsh-termux-shell',
		terminalSourceDir: take(config, 'terminalSourceDir', ''),
		downloadSources: Array.isArray(sources) ? sources.filter((value) => typeof value === 'string' && value.length > 0) : [],
		repairNativeModules: take(config, 'repairNativeModules', false) === true,
		disableWhenDone: take(config, 'disableWhenDone', true) !== false,
		maxAttempts: Math.max(1, Math.floor(positive(take(config, 'maxAttempts', 3), 3))),
		commandTimeoutMs: positive(take(config, 'commandTimeoutMs', 600000), 600000)
	};
}

export function apply(ctx, config = {}) {
	const options = normalizeConfig(config);
	if (!options.enabled) return;
	const timer = setTimeout(() => {
		void runBootstrap(ctx, options);
	}, options.delayMs);
	timer.unref?.();
	ctx.effect(() => () => clearTimeout(timer));
}

export default { name, inject, Config, apply };
