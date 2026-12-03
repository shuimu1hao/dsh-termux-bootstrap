/**
 * Small dependency-free helpers: Termux detection, child processes, atomic
 * JSON/text writes. No cordis/harness imports, so the module stays unit-testable.
 *
 * @module dsh-termux-bootstrap/util
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

/** Termux's `$PREFIX`, where the package-managed toolchain lives. */
export const TERMUX_PREFIX_FALLBACK = '/data/data/com.termux/files/usr';

export function homeDir(env = process.env) {
	return env.HOME || '/data/data/com.termux/files/home';
}

export function prefixOf(env = process.env) {
	return env.PREFIX || TERMUX_PREFIX_FALLBACK;
}

/** Whether this process runs on Android inside Termux. */
export function isTermux(platform = process.platform, env = process.env) {
	return platform === 'android' && typeof env.PREFIX === 'string' && env.PREFIX.includes('/com.termux/');
}

/** Expand a leading `~` (only `~` and `~/...` are supported). */
export function expandHome(value, home = homeDir()) {
	if (typeof value !== 'string' || value.length === 0) return value;
	if (value === '~') return home;
	if (value.startsWith('~/')) return join(home, value.slice(2));
	return value;
}

/** The environment a Termux child process needs: `$PREFIX/bin` first. */
export function termuxEnv(env = process.env) {
	const prefix = prefixOf(env);
	const inherited = (env.PATH || '').split(delimiter).filter((entry) => entry.length > 0);
	const path = [...new Set([join(prefix, 'bin'), ...inherited])].join(delimiter);
	return {
		...env,
		PATH: path,
		TMPDIR: env.TMPDIR || join(prefix, 'tmp'),
		LANG: env.LANG || 'C.UTF-8',
		...(env.LC_ALL ? { LC_ALL: env.LC_ALL } : {}),
		TERM: 'dumb',
		NO_COLOR: '1',
		PAGER: 'cat',
		GIT_PAGER: 'cat'
	};
}

/** Locate an executable on PATH without spawning a shell. */
export function findOnPath(command, env = process.env) {
	for (const entry of (env.PATH || '').split(delimiter).filter(Boolean)) {
		const candidate = join(entry, command);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// keep looking
		}
	}
	return undefined;
}

/**
 * Run a command and always resolve with a normalized outcome; never throws for
 * a missing binary, a non-zero exit or a timeout.
 */
export function run(command, args, { cwd, env = process.env, timeoutMs = 120000, maxBuffer = 16 * 1024 * 1024 } = {}) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (value) => {
			if (!settled) {
				settled = true;
				resolve(value);
			}
		};
		let child;
		try {
			child = execFile(
				command,
				args,
				{ cwd, env, timeout: timeoutMs, maxBuffer, windowsHide: true },
				(error, stdout, stderr) => {
					finish({
						ok: error === null,
						code: child.exitCode,
						signal: child.signalCode,
						timedOut: Boolean(error && error.killed),
						error: error ? error.message : undefined,
						stdout: String(stdout ?? ''),
						stderr: String(stderr ?? '')
					});
				}
			);
		} catch (error) {
			finish({ ok: false, code: null, signal: null, timedOut: false, error: error.message, stdout: '', stderr: '' });
		}
	});
}

/** Read JSON, returning undefined for missing or malformed files. */
export function readJson(file) {
	try {
		return JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return undefined;
	}
}

export function writeTextAtomic(file, text, mode = 0o600) {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, text, { mode });
	renameSync(temp, file);
}

export function writeJsonAtomic(file, value, mode = 0o600) {
	writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export function removeQuietly(path) {
	try {
		rmSync(path, { recursive: true, force: true });
	} catch {
		// best effort
	}
}

export function fileSize(file) {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/** First non-empty line of a command outcome, truncated for log/report lines. */
export function briefRuns(result, limit = 300) {
	const text = (result.stderr || result.stdout || result.error || '').trim().split('\n').filter(Boolean).pop() || '';
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
