/**
 * Ensures the Termux terminal bundle (`dsh-termux-shell`, which provides the
 * `termux_bash` tool and the session-log hard-link fallback) is installed and
 * selected in the current profile.
 *
 * Order of preference:
 *   1. already installed and enabled -> nothing to do;
 *   2. installed but disabled -> select the bundle layer again;
 *   3. not installed -> install from a local source directory, downloading the
 *      package tarball from the configured mirrors when it is missing.
 *
 * The profile is changed through the `pluginManager` service, which is the same
 * pnpm/link path as `dsh plugin add` and the Plugins page. No shell command
 * edits the profile.
 *
 * @module dsh-termux-bootstrap/installer
 */
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { expandHome, homeDir, readJson, run } from './util.js';

/** GitHub tarballs for the previously published Termux terminal plugin. */
export const DEFAULT_DOWNLOAD_SOURCES = [
	'https://codeload.github.com/shuimu1hao/dsh-termux-shell/tar.gz/refs/heads/master',
	'https://ghfast.top/https://github.com/shuimu1hao/dsh-termux-shell/archive/refs/heads/master.tar.gz',
	'https://github.com/shuimu1hao/dsh-termux-shell/archive/refs/heads/master.tar.gz'
];

/** Does `directory` hold the expected package? */
export function isPackageDir(directory, name) {
	if (typeof directory !== 'string' || directory.length === 0) return false;
	const manifest = readJson(join(directory, 'package.json'));
	return manifest?.name === name;
}

/** Search a directory tree (two levels) for the expected package root. */
export function findPackageDir(root, name, depth = 2) {
	if (isPackageDir(root, name)) return root;
	if (depth <= 0) return undefined;
	let entries;
	try {
		entries = readdirSync(root);
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		const found = findPackageDir(join(root, entry), name, depth - 1);
		if (found !== undefined) return found;
	}
	return undefined;
}

/** Summarize a plugin-manager `ChangeResult` for the report. */
export function describeChange(result) {
	if (!result || typeof result !== 'object') return '没有返回结果';
	const parts = [];
	if (result.application) parts.push(`application=${result.application}`);
	if (result.error?.code) {
		parts.push(`${result.error.code}${result.error.diagnostic ? `：${trim(result.error.diagnostic, 240)}` : ''}`);
	}
	if (result.packageResult?.output) parts.push(trim(result.packageResult.output, 240));
	if (Array.isArray(result.warnings) && result.warnings.length > 0) {
		parts.push(...result.warnings.map((warning) => trim(warning, 160)));
	}
	return parts.join('；') || '已完成';
}

function trim(text, limit) {
	const value = String(text).trim().replace(/\s+/g, ' ');
	return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export function findBundle(bundles, name) {
	return (bundles ?? []).find((bundle) => bundle?.name === name);
}

/**
 * Ensure the terminal bundle is installed and selected.
 *
 * @param {object} options
 * @param {object} options.manager `pluginManager` service (listBundles/setBundleEnabled/installBundle)
 * @param {string} [options.bundleName]
 * @param {string} [options.home]
 * @param {string} [options.sourceDir] configured source directory
 * @param {string[]} [options.downloadSources] tarball URLs tried in order
 * @param {typeof fetch} [options.fetchImpl]
 * @param {typeof run} [options.runCommand]
 * @param {Record<string, string>} [options.env]
 * @param {number} [options.commandTimeoutMs]
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{ status: 'ok'|'fixed'|'failed', detail: string, name: string, version?: string }>}
 */
export async function ensureTerminalBundle(options) {
	const {
		manager,
		bundleName = 'dsh-termux-shell',
		home = homeDir(),
		sourceDir,
		downloadSources = DEFAULT_DOWNLOAD_SOURCES,
		fetchImpl = globalThis.fetch,
		runCommand = run,
		env = process.env,
		commandTimeoutMs = 300000,
		log = () => {}
	} = options;

	const before = await manager.listBundles();
	const existing = findBundle(before, bundleName);

	if (existing?.installed === true && existing.enabled === true) {
		return {
			status: 'ok',
			name: bundleName,
			version: existing.version,
			detail: `${bundleName} 已安装并启用${existing.version ? `（${existing.version}）` : ''}`
		};
	}

	if (existing?.installed === true) {
		log(`[termux-bootstrap] re-enabling ${bundleName}`);
		const result = await manager.setBundleEnabled(bundleName, true);
		const after = await manager.listBundles();
		const now = findBundle(after, bundleName);
		if (now?.enabled === true) {
			return { status: 'fixed', name: bundleName, version: now.version, detail: `已重新启用 ${bundleName}` };
		}
		return { status: 'failed', name: bundleName, detail: `启用 ${bundleName} 失败：${describeChange(result)}` };
	}

	let resolved;
	try {
		resolved = await resolveSourceDir({
			home,
			sourceDir,
			bundleName,
			downloadSources,
			fetchImpl,
			runCommand,
			env,
			commandTimeoutMs,
			log
		});
	} catch (error) {
		return { status: 'failed', name: bundleName, detail: `找不到可安装的源码：${error.message}` };
	}

	log(`[termux-bootstrap] installing ${bundleName} from ${resolved.directory} (${resolved.action})`);
	let result;
	try {
		result = await manager.installBundle(resolved.directory, { enabled: true });
	} catch (error) {
		return { status: 'failed', name: bundleName, detail: `安装 ${bundleName} 失败：${error.message}` };
	}

	const after = await manager.listBundles();
	const now = findBundle(after, bundleName);
	if (now?.installed === true && now.enabled === true) {
		return {
			status: 'fixed',
			name: bundleName,
			version: now.version,
			detail: `已从 ${resolved.directory} 安装 ${bundleName}${now.version ? `@${now.version}` : ''}（${resolved.action}）`
		};
	}
	return { status: 'failed', name: bundleName, detail: `安装 ${bundleName} 未生效：${describeChange(result)}` };
}

async function resolveSourceDir({ home, sourceDir, bundleName, downloadSources, fetchImpl, runCommand, env, commandTimeoutMs, log }) {
	const configured = sourceDir ? expandHome(sourceDir, home) : join(home, 'dsh-plugins', bundleName);
	if (isPackageDir(configured, bundleName)) {
		return { directory: configured, action: 'reused' };
	}
	if (downloadSources.length === 0) {
		throw new Error(`本地没有 ${configured}，且没有配置下载地址`);
	}
	await downloadPackage({
		directory: configured,
		bundleName,
		downloadSources,
		fetchImpl,
		runCommand,
		env,
		commandTimeoutMs,
		log
	});
	if (!isPackageDir(configured, bundleName)) {
		throw new Error(`${configured} 中不是 ${bundleName} 包`);
	}
	return { directory: configured, action: 'downloaded' };
}

async function downloadPackage({ directory, bundleName, downloadSources, fetchImpl, runCommand, env, commandTimeoutMs, log }) {
	const home = env.HOME || homeDir(env);
	const pluginsRoot = join(home, 'dsh-plugins');
	if (directory !== pluginsRoot && !directory.startsWith(`${pluginsRoot}${sep}`)) {
		throw new Error(`拒绝覆盖 ${directory}：下载安装只写入 $HOME/dsh-plugins 下的目录`);
	}
	if (typeof fetchImpl !== 'function') throw new Error('当前 Node.js 没有 fetch，无法下载');

	const staging = join(home, '.dsh', 'termux-bootstrap', 'download');
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true, mode: 0o700 });
	const failures = [];

	for (const url of downloadSources) {
		const archive = join(staging, `${bundleName}.tar.gz`);
		try {
			log(`[termux-bootstrap] downloading ${url}`);
			const response = await fetchImpl(url, { redirect: 'follow' });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const buffer = Buffer.from(await response.arrayBuffer());
			if (buffer.byteLength < 1024) throw new Error(`响应过小（${buffer.byteLength} 字节），可能不是压缩包`);
			writeFileSync(archive, buffer, { mode: 0o600 });
			const extract = join(staging, 'extract');
			rmSync(extract, { recursive: true, force: true });
			mkdirSync(extract, { recursive: true, mode: 0o700 });
			const tar = await runCommand('tar', ['-xzf', archive, '-C', extract], { env, timeoutMs: commandTimeoutMs });
			if (!tar.ok) throw new Error(`tar 解压失败：${(tar.stderr || tar.error || String(tar.code)).trim()}`);
			const found = findPackageDir(extract, bundleName);
			if (found === undefined) throw new Error('压缩包里没有找到预期的插件目录');
			mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
			rmSync(directory, { recursive: true, force: true });
			renameSync(found, directory);
			return;
		} catch (error) {
			failures.push(`${url} -> ${error.message}`);
		}
	}
	throw new Error(failures.join(' | '));
}
