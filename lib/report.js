/**
 * Render the human-readable report written next to the state file. The report
 * is what a user opens after the plugin disables itself; the detail page of the
 * bundle points at it.
 *
 * @module dsh-termux-bootstrap/report
 */

const ICONS = {
	ok: '✅',
	fixed: '🔧',
	warning: '⚠️',
	failed: '❌',
	skipped: '➖'
};

const RESULT_TEXT = {
	completed: '✅ 已完成，插件已自动关闭',
	incomplete: '⚠️ 未全部完成，插件保持启用，下次启动 dsh 会重试',
	'gave-up': '❌ 多次尝试仍未完成，插件保持启用但不再自动执行；设置 rerun: true 可重试',
	'not-termux': '➖ 当前不是 Termux/Android，未做任何修改，插件已自动关闭',
	'not-ready': '➖ 本次没有执行：已在前一次运行中完成',
	skipped: '➖ 已跳过'
};

function line(value) {
	return String(value ?? '').replace(/\r?\n/g, ' ').trim();
}

/**
 * @param {object} options
 * @param {string} options.version plugin version
 * @param {string} options.status completed | incomplete | gave-up | not-termux | skipped
 * @param {string} options.startedAt ISO timestamp
 * @param {string} options.finishedAt ISO timestamp
 * @param {object[]} options.steps doctor steps
 * @param {object|null} options.terminal terminal bundle result
 * @param {string[]} [options.notes]
 */
export function renderReport({ version, status, startedAt, finishedAt, steps = [], terminal = null, notes = [], disable = null }) {
	const rows = steps.map(
		(value) => `| ${line(value.title)} | ${ICONS[value.status] ?? value.status} | ${line(value.detail) || '—'} |`
	);
	const sections = [
		'# Termux 引导报告',
		'',
		`- 插件：dsh-termux-bootstrap ${version}`,
		`- 开始：${startedAt}`,
		`- 结束：${finishedAt}`,
		`- 结果：${RESULT_TEXT[status] ?? status}`,
		'- 机器可读状态：`~/.dsh/termux-bootstrap/<profile>/state.json`',
		'',
		'## 检查与修复',
		''
	];
	if (rows.length > 0) {
		sections.push('| 项目 | 状态 | 说明 |', '| --- | --- | --- |', ...rows);
	} else {
		sections.push('（本次没有执行检查）');
	}
	sections.push('', '## 终端插件', '');
	if (terminal) {
		sections.push(`- ${line(terminal.name)}：${ICONS[terminal.status] ?? ''} ${line(terminal.detail)}`);
	} else {
		sections.push('- 未请求安装（installTerminalPlugin: false）');
	}
	if (disable !== null && typeof disable === 'object') {
		sections.push('', '## 自关闭', '');
		sections.push(
			disable.disabled === true
				? `- 已在插件管理器中关闭本插件的行（${disable.attempt ?? 1} 次尝试）。`
				: `- 未能自动关闭：${line(disable.reason) || '未知原因'}。重启 dsh 后会再试一次。`
		);
	}
	if (notes.length > 0) {
		sections.push('', '## 说明', '', ...notes.map((note) => `- ${line(note)}`));
	}
	return `${sections.join('\n')}\n`;
}
