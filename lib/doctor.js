/**
 * The one-shot doctor: inspects this Termux/Android dsh installation and
 * re-applies the Android-specific source patches from the Termux operations
 * manual (`~/dsh-app/termux-patch.mjs`). Every step is idempotent, so running it
 * on a healthy install only reports `ok`.
 *
 * It never rebuilds native modules unless `repairNativeModules` is on: `npm
 * rebuild` rewrites files the running dsh has already loaded, so the manual
 * sequences it with a restart.
 *
 * @module dsh-termux-bootstrap/doctor
 */
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
	BOOT_TARGETS,
	HARD_LINK_DENIED_CODES,
	applyBootPatch,
	bootPatchState,
	flockLoaderState,
	koffiProblem,
	launcherBody,
	launcherState,
	nodeVersionProblem,
	patchFlockLoader
} from './patch-spec.js';
import { briefRuns, fileSize, findOnPath, homeDir, prefixOf, readJson, run, termuxEnv } from './util.js';

/** Symbol-free step record: `status` is ok | fixed | warning | failed | skipped. */
function step(id, title, status, detail) {
	return { id, title, status, detail };
}

/** Create a probe file and try to hard-link it; Android denies this on most storage. */
export function probeHardLink(directory) {
	const first = join(directory, `.hardlink-probe-${process.pid}`);
	const second = `${first}.link`;
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		writeFileSync(first, 'probe', { mode: 0o600 });
		linkSync(first, second);
		return { denied: false };
	} catch (error) {
		return { denied: HARD_LINK_DENIED_CODES.has(error?.code), code: error?.code };
	} finally {
		rmSync(first, { force: true });
		rmSync(second, { force: true });
	}
}

function isRunningFrom(rootDir) {
	const entry = process.argv[1];
	if (typeof entry !== 'string' || entry.length === 0) return false;
	const candidates = [entry];
	try {
		candidates.push(realpathSync(entry));
	} catch {
		// ignore
	}
	const roots = [rootDir];
	try {
		roots.push(realpathSync(rootDir));
	} catch {
		// ignore
	}
	return candidates.some((candidate) => roots.some((root) => candidate === root || candidate.startsWith(`${root}${sep}`)));
}

/**
 * Inspect and repair the environment.
 *
 * @param {object} options
 * @param {string} [options.home] user home (`$HOME`)
 * @param {string} options.rootDir dsh-app installation directory
 * @param {string} [options.prefix] Termux `$PREFIX`
 * @param {Record<string, string>} [options.env] environment for child processes
 * @param {boolean} [options.repairNativeModules] allow `npm rebuild` when a native artifact is missing
 * @param {number} [options.commandTimeoutMs] timeout for each child command
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{ steps: object[], failed: boolean, hardLinkDenied: boolean|undefined, nativeSkipped: boolean }>}
 */
export async function runDoctor(options = {}) {
	const home = options.home ?? homeDir();
	const prefix = options.prefix ?? prefixOf();
	const env = termuxEnv(options.env ?? process.env);
	const rootDir = options.rootDir;
	const repairNativeModules = options.repairNativeModules === true;
	const commandTimeoutMs = options.commandTimeoutMs ?? 600000;
	const log = options.log ?? (() => {});
	const steps = [];
	const record = (value) => {
		steps.push(value);
		log(`[termux-bootstrap] ${value.status.padEnd(7)} ${value.title}: ${value.detail ?? ''}`);
		return value;
	};

	// 1. Node.js ---------------------------------------------------------------
	const nodeProblem = nodeVersionProblem();
	record(step('node', 'Node.js 版本', nodeProblem ? 'warning' : 'ok', nodeProblem ?? `v${process.versions.node}`));

	// 2. Storage location ------------------------------------------------------
	const profileDir = process.env.DSH_PROFILE_DIR;
	const shared = [home, profileDir].filter((value) => typeof value === 'string' && value.startsWith('/storage/'));
	record(
		step(
			'storage',
			'存储位置',
			shared.length > 0 ? 'warning' : 'ok',
			shared.length > 0
				? `${shared.join(', ')} 在共享存储（FUSE）上；插件/源码应放在 $HOME，否则符号链接与权限会失败`
				: `$HOME 与应用私有存储（${home}）`
		)
	);

	// 3. pnpm ------------------------------------------------------------------
	const pnpm = findOnPath('pnpm', env);
	if (pnpm) {
		record(step('pnpm', 'pnpm', 'ok', pnpm));
	} else {
		const npm = findOnPath('npm', env);
		if (!npm) {
			record(step('pnpm', 'pnpm', 'failed', '找不到 pnpm，也找不到 npm；请先 pkg install nodejs-lts，再 npm install -g pnpm'));
		} else {
			const result = await run(npm, ['install', '-g', 'pnpm'], { env, timeoutMs: commandTimeoutMs });
			const installed = Boolean(findOnPath('pnpm', env));
			record(
				step(
					'pnpm',
					'pnpm',
					installed ? 'fixed' : 'failed',
					installed ? '已执行 npm install -g pnpm' : `npm install -g pnpm 失败：${briefRuns(result)}`
				)
			);
		}
	}

	// 4. dsh-app layout --------------------------------------------------------
	const packageJsonPath = join(rootDir, 'package.json');
	const dshApp = readJson(packageJsonPath);
	const nodeModules = join(rootDir, 'node_modules');
	const nativeSkipped = !dshApp || !existsSync(nodeModules);
	record(
		step(
			'dsh-app',
			'dsh 安装目录',
			nativeSkipped ? 'warning' : 'ok',
			nativeSkipped
				? `未在 ${rootDir} 找到 package.json/node_modules；跳过原生补丁（可用 dshAppDir 配置指定其它目录）`
				: `${rootDir}（${dshApp.dependencies?.['@deepseek-ai/dsh'] ?? '未声明 @deepseek-ai/dsh'}）`
		)
	);

	if (!nativeSkipped) {
		// 5. koffi -------------------------------------------------------------
		const koffi = readJson(join(nodeModules, 'koffi/package.json'));
		if (!koffi) {
			record(step('koffi', 'koffi 版本', 'skipped', '未安装 koffi（本机不需要它）'));
		} else {
			const problem = koffiProblem(koffi.version);
			record(step('koffi', 'koffi 版本', problem ? 'warning' : 'ok', problem ?? `koffi ${koffi.version}`));
		}

		// 6. flock binding -----------------------------------------------------
		await repairFlockBinding({ record, nodeModules, prefix, env, commandTimeoutMs });

		// 7. flock loader ------------------------------------------------------
		const flockLoader = join(nodeModules, '@deepseek-ai/node-addon-system/lib/flock.js');
		if (!existsSync(flockLoader)) {
			record(step('flock-loader', 'flock 平台判断', 'skipped', '未找到 node-addon-system/lib/flock.js'));
		} else {
			const source = readFileSync(flockLoader, 'utf8');
			const state = flockLoaderState(source);
			if (state === 'patched') {
				record(step('flock-loader', 'flock 平台判断', 'ok', '已允许 android'));
			} else if (state === 'pending') {
				writeFileSync(flockLoader, patchFlockLoader(source));
				record(step('flock-loader', 'flock 平台判断', 'fixed', `已放开 android 判断：${flockLoader}`));
			} else {
				record(
					step(
						'flock-loader',
						'flock 平台判断',
						'warning',
						'内容与预期不符（dsh 版本可能已变化）；若出现 "flock is not supported on android-arm64"，请人工检查该文件'
					)
				);
			}
		}

		// 8. dsh-app-boot require-builtin patches ------------------------------
		record(repairBootPatches({ nodeModules }));

		// 9. launcher ----------------------------------------------------------
		record(repairLauncher({ rootDir, prefix, home }));

		// 10. node-pty artifact ------------------------------------------------
		await checkNodePty({ record, nodeModules, env, commandTimeoutMs, repairNativeModules });
	}

	// 11. hard-link capability -------------------------------------------------
	const probeDir = join(home, '.dsh');
	const probe = probeHardLink(probeDir);
	record(
		step(
			'hardlink',
			'会话日志硬链接',
			'ok',
			probe.denied
				? `本机拒绝 hard link（${probe.code}），dsh 会话首条消息会 EACCES；由 dsh-termux-shell 的 rename 兜底解决（下一步安装）`
				: probe.denied === false
					? '本机允许 hard link，无需额外兜底'
					: `探测失败（${probe.code ?? '未知错误'}），不影响后续步骤`
		)
	);

	return {
		steps,
		failed: steps.some((value) => value.status === 'failed'),
		hardLinkDenied: probe.denied,
		nativeSkipped
	};
}

async function repairFlockBinding({ record, nodeModules, prefix, env, commandTimeoutMs }) {
	const addonDir = join(nodeModules, '@deepseek-ai/node-addon-system');
	if (!existsSync(addonDir)) {
		record(step('flock-binding', 'flock 原生绑定', 'skipped', '未找到 @deepseek-ai/node-addon-system'));
		return;
	}
	const version = readJson(join(addonDir, 'package.json'))?.version ?? '0.0.0';
	const bindingDir = join(nodeModules, '@deepseek-ai/node-addon-system-android-arm64');
	const binding = join(bindingDir, 'bin/system.node');
	if (process.platform !== 'android') {
		record(step('flock-binding', 'flock 原生绑定', 'skipped', `当前平台是 ${process.platform}，不需要 android 绑定`));
		return;
	}
	if (fileSize(binding) > 0) {
		record(step('flock-binding', 'flock 原生绑定', 'ok', `已存在：${binding}`));
		return;
	}
	const clang = findOnPath('clang', env);
	if (!clang) {
		record(step('flock-binding', 'flock 原生绑定', 'failed', '缺少 clang，无法编译；请 pkg install clang'));
		return;
	}
	mkdirSync(dirname(binding), { recursive: true, mode: 0o700 });
	const result = await run(
		clang,
		['-shared', '-fPIC', '-O2', '-I', join(prefix, 'include/node'), '-o', binding, join(addonDir, 'src/flock.c')],
		{ env, timeoutMs: commandTimeoutMs }
	);
	if (result.ok && fileSize(binding) > 0) {
		writeFileSync(
			join(bindingDir, 'package.json'),
			`${JSON.stringify(
				{
					name: '@deepseek-ai/node-addon-system-android-arm64',
					version,
					private: true,
					description: 'Locally built Termux/bionic flock binding (see dsh-termux-bootstrap)'
				},
				null,
				2
			)}\n`
		);
		record(step('flock-binding', 'flock 原生绑定', 'fixed', `已用 clang 编译 ${binding}`));
	} else {
		record(step('flock-binding', 'flock 原生绑定', 'failed', `clang 编译失败：${briefRuns(result)}`));
	}
}

function repairBootPatches({ nodeModules }) {
	const patched = [];
	const fixed = [];
	const unknown = [];
	const missing = [];
	for (const relative of BOOT_TARGETS) {
		const file = join(nodeModules, relative);
		if (!existsSync(file)) {
			missing.push(relative);
			continue;
		}
		const source = readFileSync(file, 'utf8');
		const state = bootPatchState(source);
		if (state === 'patched') {
			patched.push(relative);
		} else if (state === 'pending') {
			writeFileSync(file, applyBootPatch(source));
			fixed.push(relative);
		} else {
			unknown.push(relative);
		}
	}
	if (fixed.length > 0) {
		return step('boot-patch', 'dsh-app-boot 内部模块补丁', 'fixed', `已修补 ${fixed.join(', ')}`);
	}
	if (unknown.length > 0) {
		return step(
			'boot-patch',
			'dsh-app-boot 内部模块补丁',
			'warning',
			`内容与预期不符：${unknown.join(', ')}；dsh 升级后可能已自行适配，若启动报 node-addon-require-builtin 请人工检查`
		);
	}
	if (missing.length > 0) {
		return step('boot-patch', 'dsh-app-boot 内部模块补丁', 'skipped', `未找到：${missing.join(', ')}`);
	}
	return step('boot-patch', 'dsh-app-boot 内部模块补丁', 'ok', `已修补 ${patched.length} 个入口`);
}

function repairLauncher({ rootDir, prefix, home }) {
	const binPath = join(rootDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
	const launcherPath = join(prefix, 'bin/dsh');
	const expected = launcherBody({ prefix, binPath, home });
	if (!existsSync(binPath)) {
		return step('launcher', 'dsh 启动器', 'skipped', `未找到 ${binPath}（非本机安装布局）`);
	}
	const existing = existsSync(launcherPath) ? readFileSync(launcherPath, 'utf8') : undefined;
	const state = launcherState(existing, expected);
	if (state === 'ok') {
		return step('launcher', 'dsh 启动器', 'ok', launcherPath);
	}
	if (!isRunningFrom(rootDir)) {
		return step(
			'launcher',
			'dsh 启动器',
			'warning',
			`${launcherPath} ${state === 'missing' ? '不存在' : '内容不同'}，但当前进程不是从 ${rootDir} 启动的，未改动`
		);
	}
	try {
		const isLink = existsSync(launcherPath) && lstatSync(launcherPath).isSymbolicLink();
		if (isLink || existsSync(launcherPath)) rmSync(launcherPath, { force: true });
		writeFileSync(launcherPath, expected, { mode: 0o755 });
		chmodSync(launcherPath, 0o755);
		return step('launcher', 'dsh 启动器', 'fixed', `已写入 ${launcherPath}（--expose-internals）`);
	} catch (error) {
		return step('launcher', 'dsh 启动器', 'failed', `写入 ${launcherPath} 失败：${error.message}`);
	}
}

async function checkNodePty({ record, nodeModules, env, commandTimeoutMs, repairNativeModules }) {
	const artifact = join(nodeModules, 'node-pty/build/Release/pty.node');
	if (fileSize(artifact) > 0) {
		record(step('node-pty', '原生 PTY 模块', 'ok', artifact));
		return;
	}
	if (!repairNativeModules) {
		record(
			step(
				'node-pty',
				'原生 PTY 模块',
				'warning',
				'缺少 node-pty/build/Release/pty.node；停止 dsh 后运行 cd ~/dsh-app && node termux-patch.mjs（或把 repairNativeModules 设为 true）'
			)
		);
		return;
	}
	const npm = findOnPath('npm', env);
	if (!npm) {
		record(step('node-pty', '原生 PTY 模块', 'failed', '缺少 npm，无法重编译 node-pty'));
		return;
	}
	const result = await run(npm, ['rebuild', 'node-pty', '@deepseek-ai/dsh-subprocess-local'], {
		cwd: dirname(nodeModules),
		env: { ...env, GYP_DEFINES: `android_ndk_path=${env.PREFIX}` },
		timeoutMs: commandTimeoutMs
	});
	if (result.ok && fileSize(artifact) > 0) {
		record(step('node-pty', '原生 PTY 模块', 'fixed', '已执行 npm rebuild node-pty @deepseek-ai/dsh-subprocess-local'));
	} else {
		record(step('node-pty', '原生 PTY 模块', 'failed', `npm rebuild 失败：${briefRuns(result)}`));
	}
}
