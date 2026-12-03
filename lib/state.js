/**
 * Durable run state for the one-shot bootstrap: a lock to avoid overlapping
 * runs (including an HMR reload of this plugin), and the completion record that
 * makes the plugin a no-op once the work is done.
 *
 * @module dsh-termux-bootstrap/state
 */
import { join } from 'node:path';
import { readJson, removeQuietly, writeJsonAtomic } from './util.js';

/**
 * Where state, the human report and the download staging live. Keyed by
 * profile so two profiles started from the same installation never share a
 * completion record.
 */
export function statePaths(home, profile = process.env.DSH_PROFILE || 'default') {
	const safeProfile = String(profile).replace(/[^A-Za-z0-9._-]/g, '_') || 'default';
	const dir = join(home, '.dsh', 'termux-bootstrap', safeProfile);
	return {
		dir,
		stateFile: join(dir, 'state.json'),
		reportFile: join(dir, 'report.md'),
		lockFile: join(dir, 'lock.json'),
		downloadDir: join(dir, 'download')
	};
}

export function loadState(paths) {
	const state = readJson(paths.stateFile);
	return state && typeof state === 'object' ? state : {};
}

export function saveState(paths, state) {
	writeJsonAtomic(paths.stateFile, state);
}

function processAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === 'EPERM';
	}
}

/**
 * Take the run lock. Returns false when another run (or a reload of this
 * plugin in the same process) is still in flight. A lock left by a dead
 * process, or one older than `staleMs`, is taken over.
 */
export function acquireLock(paths, { now = Date.now(), staleMs = 15 * 60 * 1000 } = {}) {
	const current = readJson(paths.lockFile);
	if (current && typeof current.at === 'number' && now - current.at < staleMs && processAlive(current.pid)) {
		return false;
	}
	writeJsonAtomic(paths.lockFile, { pid: process.pid, at: now, startedAt: new Date(now).toISOString() });
	return true;
}

export function releaseLock(paths) {
	removeQuietly(paths.lockFile);
}
