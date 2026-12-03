import assert from 'node:assert/strict';
import test from 'node:test';
import {
	BOOT_ADDON_BLOCK,
	BOOT_PATCHED_MARKER,
	FLOCK_PLATFORM_GUARD,
	applyBootPatch,
	bootPatchState,
	flockLoaderState,
	koffiProblem,
	launcherBody,
	launcherState,
	nodeVersionProblem,
	patchFlockLoader
} from '../lib/patch-spec.js';

test('nodeVersionProblem accepts dsh-supported Node.js', () => {
	assert.equal(nodeVersionProblem('24.9.0'), undefined);
	assert.equal(nodeVersionProblem('26.4.0'), undefined);
	assert.match(nodeVersionProblem('24.8.1'), /低于/);
	assert.match(nodeVersionProblem('22.11.0'), /低于/);
	assert.match(nodeVersionProblem('nonsense'), /无法识别/);
});

test('koffiProblem only rejects 3.0-3.3', () => {
	assert.equal(koffiProblem('3.4.0'), undefined);
	assert.equal(koffiProblem('4.0.0'), undefined);
	assert.match(koffiProblem('3.1.2'), /3\.4\.x/);
	assert.match(koffiProblem(undefined), /无法识别/);
});

test('flock loader classification and idempotent patch', () => {
	const pending = `    ${FLOCK_PLATFORM_GUARD}\n        throw new Error('nope');\n    }\n`;
	assert.equal(flockLoaderState(pending), 'pending');
	const patched = patchFlockLoader(pending);
	assert.equal(flockLoaderState(patched), 'patched');
	assert.match(patched, /platform !== 'android'/);
	assert.equal(patchFlockLoader(patched), patched, 'second application is a no-op');
	assert.equal(flockLoaderState('nothing here'), 'unknown');
	assert.equal(flockLoaderState(undefined), 'unknown');
});

test('boot patch classification and idempotent patch', () => {
	const source = `before\n${BOOT_ADDON_BLOCK}\nafter\n`;
	assert.equal(bootPatchState(source), 'pending');
	const patched = applyBootPatch(source);
	assert.equal(bootPatchState(patched), 'patched');
	assert.ok(patched.includes(BOOT_PATCHED_MARKER));
	assert.equal(applyBootPatch(patched), patched, 'second application is a no-op');
	assert.equal(bootPatchState('unrelated source'), 'unknown');
	assert.equal(applyBootPatch('unrelated source'), 'unrelated source');
});

test('launcher body and state', () => {
	const prefix = '/data/data/com.termux/files/usr';
	const home = '/data/data/com.termux/files/home';
	const binPath = `${home}/dsh-app/node_modules/@deepseek-ai/dsh/lib/bin.js`;
	const body = launcherBody({ prefix, binPath, home });
	assert.ok(body.startsWith(`#!${prefix}/bin/bash\n`));
	assert.ok(body.includes('--expose-internals'));
	assert.equal(launcherState(undefined, body), 'missing');
	assert.equal(launcherState('', body), 'missing');
	assert.equal(launcherState(body, body), 'ok');
	// A launcher written by dsh-app/termux-patch.mjs differs only in comments.
	assert.equal(
		launcherState(`#!/bin/bash\n# other comment\nexec node --expose-internals "$HOME/dsh-app/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"\n`, body),
		'ok'
	);
	assert.equal(launcherState('#!/bin/bash\nexec node app.js "$@"\n', body), 'different');
});
