import assert from 'node:assert/strict';
import test from 'node:test';
import { renderReport } from '../lib/report.js';

const base = {
	version: '0.1.0',
	startedAt: '2026-12-03T00:00:00.000Z',
	finishedAt: '2026-12-03T00:00:05.000Z',
	steps: [
		{ id: 'node', title: 'Node.js 版本', status: 'ok', detail: 'v26.4.0' },
		{ id: 'flock-binding', title: 'flock 原生绑定', status: 'fixed', detail: '已编译' },
		{ id: 'launcher', title: 'dsh 启动器', status: 'warning', detail: '未改动' }
	],
	terminal: { status: 'fixed', name: 'dsh-termux-shell', detail: '已安装' }
};

test('report lists every step, the terminal bundle and the self-disable result', () => {
	const text = renderReport({ ...base, status: 'completed', disable: { disabled: true, attempt: 1 } });
	assert.match(text, /# Termux 引导报告/);
	assert.match(text, /Node\.js 版本 \| ✅/);
	assert.match(text, /flock 原生绑定 \| 🔧/);
	assert.match(text, /dsh 启动器 \| ⚠️/);
	assert.match(text, /dsh-termux-shell：🔧 已安装/);
	assert.match(text, /## 自关闭/);
	assert.match(text, /已在插件管理器中关闭/);
	assert.match(text, /✅ 已完成/);
});

test('report explains an incomplete run and a failed self-disable', () => {
	const text = renderReport({
		...base,
		status: 'incomplete',
		terminal: { status: 'failed', name: 'dsh-termux-shell', detail: '下载失败' },
		disable: { disabled: false, reason: '多次尝试后仍未关闭该插件行' }
	});
	assert.match(text, /未全部完成/);
	assert.match(text, /dsh-termux-shell：❌ 下载失败/);
	assert.match(text, /未能自动关闭：多次尝试后仍未关闭该插件行/);
});
