/**
 * Orchestration for the one-shot bootstrap: guards (platform, completed state,
 * lock), doctor, terminal-bundle installation, report, self-disable.
 *
 * Every failure is contained: this runs during startup and must never take the
 * Host down, so each step records a status instead of throwing.
 *
 * @module dsh-termux-bootstrap/bootstrap
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDoctor } from './doctor.js';
import { ensureTerminalBundle } from './installer.js';
import { renderReport } from './report.js';
import { acquireLock, loadState, releaseLock, saveState, statePaths } from './state.js';
import { expandHome, homeDir, isTermux, prefixOf, writeJsonAtomic, writeTextAtomic } from './util.js';

export const PACKAGE_NAME = 'dsh-termux-bootstrap';
export const ROW_ID = 'termux-bootstrap';

let running = false;

/** The active profile name, used to keep per-profile state apart. */
export function resolveProfileKey(ctx) {
	try {
		const profile = ctx.get('profileContext');
		if (profile && typeof profile.name === 'string' && profile.name.length > 0) return profile.name;
		if (profile && typeof profile.dir === 'string' && profile.dir.length > 0) return profile.dir.split('/').filter(Boolean).pop();
	} catch {
		// fall through to the command line
	}
	const index = process.argv.indexOf('--profile');
	if (index >= 0 && typeof process.argv[index + 1] === 'string' && process.argv[index + 1].length > 0) {
		return process.argv[index + 1];
	}
	return process.env.DSH_PROFILE || 'default';
}

function sleep(ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

/** Read this package's version without importing JSON (ESM import assertions vary by Node). */
export function packageVersion() {
	try {
		const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
		return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
	} catch {
		return '0.0.0';
	}
}

function log(message) {
	console.warn(message);
}

async function withTimeout(promise, timeoutMs) {
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs);
		timer.unref?.();
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Disable this plugin row through the same profile path the Plugins page uses.
 * The row is looked up by patch id/module name so the exact entry id does not
 * have to be guessed.
 */
export async function disableSelf(ctx, { timeoutMs = 20000, reportDir } = {}) {
	const trace = { at: new Date().toISOString(), source: 'plugin' };
	const finish = (result) => {
		Object.assign(trace, result);
		try {
			const directory = reportDir ?? join(homeDir(), '.dsh', 'termux-bootstrap');
			writeJsonAtomic(join(directory, 'disable.json'), trace);
		} catch {
			// diagnostics are best effort
		}
		return result;
	};
	let manager;
	try {
		manager = ctx.get('pluginManager');
	} catch (error) {
		return finish({ disabled: false, reason: 'pluginManager 不可用', error: String(error) });
	}
	if (!manager || typeof manager.setPluginEnabled !== 'function') {
		return finish({ disabled: false, reason: 'pluginManager 不可用' });
	}
	let rows;
	try {
		rows = await manager.listPlugins();
	} catch (error) {
		return finish({ disabled: false, reason: `读取插件列表失败：${error?.message ?? error}` });
	}
	const row = rows.find((item) => item?.patchId === ROW_ID || item?.moduleName === PACKAGE_NAME);
	if (!row) return finish({ disabled: false, reason: '未找到本插件的行' });
	trace.row = { entryId: row.entryId, patchId: row.patchId, enabled: row.enabled };
	if (row.enabled === false) return finish({ disabled: true, reason: '已经是关闭状态' });
	log(`[termux-bootstrap] disabling ${row.entryId}`);
	// Right after an HMR install the manager's file lock or a pending reconcile can
	// refuse the first call; the row state is checked and the call retried.
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		try {
			// The call unloads this plugin through HMR, so its promise may never settle.
			const outcome = await withTimeout(Promise.resolve(manager.setPluginEnabled(row.entryId, false)), timeoutMs);
			trace.lastOutcome = outcome ?? null;
			let after;
			try {
				after = await manager.listPlugins();
			} catch {
				after = undefined;
			}
			const now = after?.find((item) => item?.entryId === row.entryId);
			if (now?.enabled === false) return finish({ disabled: true, attempt, result: outcome ?? null });
			if (outcome?.application === 'restart-required' || outcome?.application === 'applied') {
				return finish({ disabled: true, attempt, result: outcome ?? null });
			}
			trace.lastError = outcome?.error?.code ?? `application=${outcome?.application ?? 'unknown'}`;
		} catch (error) {
			trace.lastError = error?.message ?? String(error);
			trace.lastStack = error?.stack;
		}
		if (attempt < 3) await sleep(1500);
	}
	return finish({ disabled: false, reason: trace.lastError ?? '多次尝试后仍未关闭该插件行', attempts: 3 });
}

function writeReport(paths, { version, status, startedAt, finishedAt, steps, terminal, notes, disable }) {
	try {
		writeTextAtomic(
			paths.reportFile,
			renderReport({ version, status, startedAt, finishedAt, steps, terminal, notes, disable }),
			0o600
		);
	} catch (error) {
		log(`[termux-bootstrap] could not write the report: ${error?.message ?? error}`);
	}
}

/**
 * Run the bootstrap once. Safe to call multiple times; later calls no-op once
 * the state says the work is complete (unless the config sets `rerun`).
 *
 * @param {object} ctx cordis context
 * @param {ReturnType<import('./index.js').normalizeConfig>} options
 */
export async function runBootstrap(ctx, options) {
	if (running) return;
	running = true;
	const home = homeDir();
	const profile = resolveProfileKey(ctx);
	const paths = statePaths(home, profile);
	const version = packageVersion();
	const startedAt = new Date().toISOString();
	try {
		if (!isTermux()) {
			const finishedAt = new Date().toISOString();
			saveState(paths, { version, status: 'not-termux', completed: false, attempts: 0, startedAt, finishedAt, steps: [], terminal: null });
			writeReport(paths, {
				version,
				status: 'not-termux',
				startedAt,
				finishedAt,
				steps: [],
				terminal: null,
				notes: ['该插件只处理 Android/Termux；当前平台未做任何修改。']
			});
			if (options.disableWhenDone) await disableSelf(ctx, { reportDir: paths.dir });
			return;
		}

		const previous = loadState(paths);
		if (previous.completed === true && previous.version === version && options.rerun !== true) {
			// The work is already done; make sure the row is off (a restart-required
			// disable from an earlier run can leave it enabled).
			if (options.disableWhenDone) await disableSelf(ctx, { reportDir: paths.dir });
			return;
		}
		if (previous.gaveUp === true && previous.version === version && options.rerun !== true) {
			log('[termux-bootstrap] previous run gave up; set rerun: true to try again');
			return;
		}
		if (!acquireLock(paths)) {
			log('[termux-bootstrap] another bootstrap run is in progress; skipping');
			return;
		}

		let finishedAt;
		try {
			const rootDir = expandHome(options.dshAppDir, home) || join(home, 'dsh-app');
			const doctor = await runDoctor({
				home,
				rootDir,
				prefix: prefixOf(),
				repairNativeModules: options.repairNativeModules,
				commandTimeoutMs: options.commandTimeoutMs,
				log
			});

			const attempts = (Number(previous.attempts) || 0) + 1;
			let terminal = null;
			if (options.installTerminalPlugin) {
				const manager = ctx.get('pluginManager');
				if (!manager || typeof manager.installBundle !== 'function') {
					terminal = { status: 'failed', name: options.terminalBundle, detail: 'pluginManager 服务不可用，无法安装终端插件' };
				} else {
					try {
						terminal = await ensureTerminalBundle({
							manager,
							bundleName: options.terminalBundle,
							home,
							sourceDir: options.terminalSourceDir,
							downloadSources: options.downloadSources,
							commandTimeoutMs: options.commandTimeoutMs,
							log
						});
					} catch (error) {
						terminal = { status: 'failed', name: options.terminalBundle, detail: error?.message ?? String(error) };
					}
				}
			}

			const terminalOk = options.installTerminalPlugin !== true || terminal?.status !== 'failed';
			const completed = !doctor.failed && terminalOk;
			const gaveUp = !completed && attempts >= options.maxAttempts;
			const status = completed ? 'completed' : gaveUp ? 'gave-up' : 'incomplete';
			finishedAt = new Date().toISOString();
			const notes = [];
			if (completed) {
				notes.push('原生补丁（flock 绑定、启动器）在 dsh 下次启动时完全生效。');
				notes.push('本插件已自动关闭；需要重新执行时，在 Plugins 页面重新启用，并在 profile 的 cordis.patch.yml 中为 termux-bootstrap 设置 rerun: true。');
			} else {
				notes.push('未全部完成：查看上表修正后重启 dsh，本插件会再试一次。');
			}
			if (doctor.hardLinkDenied === true) {
				notes.push('本机拒绝硬链接，会话日志由 dsh-termux-shell 的 rename 兜底发布。');
			}

			saveState(paths, {
				version,
				status,
				completed,
				gaveUp,
				attempts,
				startedAt,
				finishedAt,
				steps: doctor.steps,
				terminal
			});
			writeReport(paths, {
				version,
				status,
				startedAt,
				finishedAt,
				steps: doctor.steps,
				terminal,
				notes
			});
			log(`[termux-bootstrap] ${status}; report: ${paths.reportFile}`);

			let disable = null;
			if (completed && options.disableWhenDone) {
				disable = await disableSelf(ctx, { reportDir: paths.dir });
				saveState(paths, { ...loadState(paths), disable });
				writeReport(paths, {
					version,
					status,
					startedAt,
					finishedAt,
					steps: doctor.steps,
					terminal,
					notes,
					disable
				});
			} else {
				saveState(paths, { ...loadState(paths), disable: { disabled: false, reason: '未请求自动关闭或未完成' } });
			}
		} finally {
			releaseLock(paths);
		}
	} catch (error) {
		log(`[termux-bootstrap] unexpected failure: ${error?.stack ?? error}`);
		const finishedAt = new Date().toISOString();
		const status = 'incomplete';
		const failedStep = {
			id: 'unexpected',
			title: '未预期的错误',
			status: 'failed',
			detail: error?.message ?? String(error)
		};
		try {
			saveState(paths, {
				version,
				status,
				completed: false,
				gaveUp: false,
				attempts: (Number(loadState(paths).attempts) || 0) + 1,
				startedAt,
				finishedAt,
				steps: [failedStep],
				terminal: null
			});
			writeReport(paths, {
				version,
				status,
				startedAt,
				finishedAt,
				steps: [failedStep],
				terminal: null,
				notes: ['执行中断，详情见 dsh 启动日志。']
			});
		} catch {
			// reporting is best effort
		}
	} finally {
		running = false;
	}
}
