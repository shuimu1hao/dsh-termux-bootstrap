import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	DEFAULT_DOWNLOAD_SOURCES,
	describeChange,
	ensureTerminalBundle,
	findPackageDir,
	isPackageDir
} from '../lib/installer.js';

function tempDir(t) {
	const directory = mkdtempSync(join(tmpdir(), 'dsh-bootstrap-test-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function makePackage(directory, name = 'dsh-termux-shell', version = '0.2.0') {
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version }));
	return directory;
}

function fakeManager(initial, { onInstall } = {}) {
	const bundles = initial.map((bundle) => ({ ...bundle }));
	const calls = { install: [], enable: [] };
	return {
		calls,
		async listBundles() {
			return bundles.map((bundle) => ({ ...bundle }));
		},
		async setBundleEnabled(name, enabled) {
			calls.enable.push([name, enabled]);
			const bundle = bundles.find((value) => value.name === name);
			if (bundle) bundle.enabled = enabled;
			return { application: 'applied', stage: 'enable', target: name, changed: true };
		},
		async installBundle(spec, options) {
			calls.install.push([spec, options]);
			if (onInstall) onInstall(spec);
			bundles.push({
				name: 'dsh-termux-shell',
				version: '0.2.0',
				installed: true,
				enabled: true,
				source: `link:${spec}`
			});
			return { application: 'applied', stage: 'install', target: spec, changed: true };
		}
	};
}

test('default download sources point at the published terminal plugin', () => {
	assert.ok(DEFAULT_DOWNLOAD_SOURCES.length >= 1);
	for (const url of DEFAULT_DOWNLOAD_SOURCES) assert.match(url, /dsh-termux-shell/);
});

test('isPackageDir compares the manifest name', (t) => {
	const directory = makePackage(join(tempDir(t), 'pkg'));
	assert.equal(isPackageDir(directory, 'dsh-termux-shell'), true);
	assert.equal(isPackageDir(directory, 'other'), false);
	assert.equal(isPackageDir(join(directory, 'missing'), 'dsh-termux-shell'), false);
});

test('findPackageDir walks one level down', (t) => {
	const root = tempDir(t);
	const nested = makePackage(join(root, 'dsh-termux-shell-master'));
	assert.equal(findPackageDir(root, 'dsh-termux-shell'), nested);
	assert.equal(findPackageDir(root, 'nope'), undefined);
});

test('already installed and enabled is a no-op', async () => {
	const manager = fakeManager([{ name: 'dsh-termux-shell', installed: true, enabled: true, version: '0.2.0' }]);
	const result = await ensureTerminalBundle({ manager, downloadSources: [] });
	assert.equal(result.status, 'ok');
	assert.deepEqual(manager.calls.install, []);
	assert.deepEqual(manager.calls.enable, []);
});

test('installed but disabled is re-enabled', async () => {
	const manager = fakeManager([{ name: 'dsh-termux-shell', installed: true, enabled: false, version: '0.2.0' }]);
	const result = await ensureTerminalBundle({ manager, downloadSources: [] });
	assert.equal(result.status, 'fixed');
	assert.deepEqual(manager.calls.enable, [['dsh-termux-shell', true]]);
});

test('missing bundle installs from a local source directory', async (t) => {
	const directory = makePackage(join(tempDir(t), 'dsh-termux-shell'));
	const manager = fakeManager([]);
	const result = await ensureTerminalBundle({ manager, sourceDir: directory, downloadSources: [] });
	assert.equal(result.status, 'fixed');
	assert.equal(manager.calls.install.length, 1);
	assert.equal(manager.calls.install[0][0], directory);
	assert.deepEqual(manager.calls.install[0][1], { enabled: true });
});

test('missing source and no download sources fails cleanly', async (t) => {
	const manager = fakeManager([]);
	const result = await ensureTerminalBundle({
		manager,
		home: tempDir(t),
		sourceDir: join(tempDir(t), 'nope'),
		downloadSources: []
	});
	assert.equal(result.status, 'failed');
	assert.match(result.detail, /找不到可安装的源码/);
	assert.deepEqual(manager.calls.install, []);
});

test('an install that does not appear in the bundle list is reported as failed', async (t) => {
	const directory = makePackage(join(tempDir(t), 'dsh-termux-shell'));
	const manager = {
		async listBundles() {
			return [];
		},
		async setBundleEnabled() {
			throw new Error('unexpected re-enable');
		},
		async installBundle(spec) {
			return {
				application: 'failed',
				stage: 'install',
				target: spec,
				changed: false,
				error: { code: 'not-found', diagnostic: 'pnpm failed' }
			};
		}
	};
	const result = await ensureTerminalBundle({ manager, sourceDir: directory, downloadSources: [] });
	assert.equal(result.status, 'failed');
	assert.match(result.detail, /not-found|pnpm failed/);
});

test('downloads and extracts the tarball when the local directory is missing', async (t) => {
	const home = tempDir(t);
	const staging = tempDir(t);
	const source = makePackage(join(staging, 'dsh-termux-shell'));
	writeFileSync(join(source, 'README.md'), randomBytes(4096).toString('hex'));
	const archive = join(staging, 'payload.tar.gz');
	execFileSync('tar', ['-czf', archive, '-C', staging, 'dsh-termux-shell']);
	assert.ok(source.length > 0);
	const bytes = readFileSync(archive);
	const fetchImpl = async (url) => {
		assert.match(url, /^https:\/\/example\.test\//);
		return {
			ok: true,
			status: 200,
			arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
		};
	};
	const manager = fakeManager([]);
	const result = await ensureTerminalBundle({
		manager,
		home,
		sourceDir: join(home, 'dsh-plugins', 'dsh-termux-shell'),
		downloadSources: ['https://example.test/dsh-termux-shell.tar.gz'],
		fetchImpl,
		env: { ...process.env, HOME: home }
	});
	assert.equal(result.status, 'fixed');
	assert.equal(manager.calls.install.length, 1);
	assert.equal(manager.calls.install[0][0], join(home, 'dsh-plugins', 'dsh-termux-shell'));
});

test('describeChange surfaces error codes and output', () => {
	assert.match(describeChange({ application: 'failed', error: { code: 'not-a-bundle' } }), /not-a-bundle/);
	assert.equal(describeChange(undefined), '没有返回结果');
	assert.match(describeChange({ application: 'applied' }), /application=applied/);
});
