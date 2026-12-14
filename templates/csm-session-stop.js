#!/usr/bin/env node
/**
 * CSM Stop hook — セッション終了時にエージェントのHISTORY.mdへ要約を追記
 * CSM v0.4.5+
 *
 * 入力: stdin JSON { session_id, transcript_path, hook_event_name, ... }
 * 条件:
 *   - session_id が session-manager.json の agentSessions 内に存在
 *   - そのエージェントの historyEnabled フロントマターが true
 *   - HISTORY.md がエージェントフォルダに存在
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * Claude Code 2.1.345+ の Stop フック入力の model / context_window.context_window_size を「モデル名・1M」の形にする。
 * model は文字列のことも { id, display_name } のこともある。どちらも無ければ空文字（古い CC でも壊れない）。
 */
function describeModel(input) {
	const m = input && input.model;
	let name = '';
	if (typeof m === 'string') { name = m; }
	else if (m && typeof m === 'object') { name = String(m.id || m.display_name || ''); }
	name = name.replace(/[\r\n]/g, ' ').trim().slice(0, 80);
	const cw = input && input.context_window;
	const size = cw && typeof cw === 'object' ? Number(cw.context_window_size) : NaN;
	let sizeLabel = '';
	if (Number.isFinite(size) && size > 0) {
		sizeLabel = size >= 1000000 ? `${+(size / 1000000).toFixed(1)}M` : `${Math.round(size / 1000)}K`;
	}
	return [name, sizeLabel].filter(Boolean).join('・');
}

function main() {
	let input;
	try {
		const raw = fs.readFileSync(0, 'utf-8');
		input = JSON.parse(raw);
	} catch {
		process.stdout.write('{}');
		return;
	}

	const sessionId = input.session_id;
	const transcriptPath = input.transcript_path;
	if (!sessionId) { process.stdout.write('{}'); return; }

	const home = os.homedir();

	// session-manager.json からエージェント名を特定
	let agentName = '';
	try {
		const smPath = path.join(home, '.claude', 'session-manager.json');
		const data = JSON.parse(fs.readFileSync(smPath, 'utf-8'));
		const bindings = data.agentSessions || {};
		for (const [name, info] of Object.entries(bindings)) {
			if (info && info.sessionId === sessionId) { agentName = name; break; }
		}
	} catch {
		process.stdout.write('{}');
		return;
	}
	if (!agentName) { process.stdout.write('{}'); return; }

	// エージェント定義 .md を プロジェクト優先 → グローバル の順で検索。
	// デフォルトは scope-follows-md（見つかったスコープに書く）。
	// フロントマターに historyScope: "global" | "project" があれば強制。
	const cwd = input.cwd || process.cwd();
	const globalHistory = path.join(home, '.claude', 'agents', agentName, 'HISTORY.md');
	const projectHistory = path.join(cwd, '.claude', 'agents', agentName, 'HISTORY.md');
	const scopedLookup = [
		{ scope: 'project', md: path.join(cwd, '.claude', 'agents', `${agentName}.md`), history: projectHistory },
		{ scope: 'global', md: path.join(home, '.claude', 'agents', `${agentName}.md`), history: globalHistory },
	];

	let historyEnabled = false;
	let historyPath = '';
	let overrideScope = '';
	for (const { md, history } of scopedLookup) {
		if (!fs.existsSync(md)) { continue; }
		try {
			const content = fs.readFileSync(md, 'utf-8');
			const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
			if (!m) { continue; }
			if (!/^historyEnabled:\s*true\s*$/m.test(m[1])) { continue; }
			historyEnabled = true;
			// historyScope 上書き
			const sm = m[1].match(/^historyScope:\s*["']?(global|project)["']?\s*$/m);
			if (sm) { overrideScope = sm[1]; }
			historyPath = history;
			break;
		} catch { /* next */ }
	}
	if (!historyEnabled) { process.stdout.write('{}'); return; }
	// overrideScope が指定されていれば差し替え
	if (overrideScope === 'global') { historyPath = globalHistory; }
	else if (overrideScope === 'project') { historyPath = projectHistory; }
	if (!historyPath || !fs.existsSync(historyPath)) { process.stdout.write('{}'); return; }

	// transcript末尾から要約を生成
	if (!transcriptPath || !fs.existsSync(transcriptPath)) { process.stdout.write('{}'); return; }

	let tail = '';
	try {
		const stat = fs.statSync(transcriptPath);
		const readSize = Math.min(65536, stat.size);
		const fd = fs.openSync(transcriptPath, 'r');
		try {
			const buf = Buffer.alloc(readSize);
			fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
			tail = buf.toString('utf-8');
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		process.stdout.write('{}');
		return;
	}

	const lines = tail.split('\n').filter(l => l.trim());
	// 先頭行は途中切れの可能性
	const safeLines = lines.length > 1 ? lines.slice(1) : lines;

	const parts = [];
	for (const line of safeLines.slice(-20)) {
		try {
			const entry = JSON.parse(line);
			const msg = entry.message || {};
			// CC 2.1.332+: 中継テキスト（isSynthetic）とスキル展開等（isMeta）は利用者の発言ではない
			if (entry.isSynthetic || msg.isSynthetic || entry.isMeta) { continue; }
			if (entry.type === 'user' && msg.role === 'user') {
				const c = msg.content;
				if (typeof c === 'string' && c) {
					parts.push('[User] ' + c.substring(0, 100));
				}
			} else if (entry.type === 'assistant' && msg.role === 'assistant') {
				const c = msg.content;
				if (typeof c === 'string' && c) {
					parts.push('[Asst] ' + c.substring(0, 150));
				} else if (Array.isArray(c)) {
					const text = c.filter(b => b && b.type === 'text').map(b => b.text || '').join('');
					if (text) { parts.push('[Asst] ' + text.substring(0, 150)); }
				}
			}
		} catch { /* skip */ }
	}

	if (parts.length === 0) { process.stdout.write('{}'); return; }

	const now = new Date();
	const dateStr = now.toISOString().substring(0, 10);
	const timeStr = now.toTimeString().substring(0, 5);
	// Claude Code 2.1.144+: input.elapsed_time に "3h 2m 5s" 形式の経過時間が付与される
	const elapsedSuffix = input.elapsed_time ? ` ${input.elapsed_time}` : '';
	// Claude Code 2.1.145+: input.background_tasks / input.session_crons — 継続中タスク数
	const bgTasks = Array.isArray(input.background_tasks) ? input.background_tasks.length : 0;
	const cronTasks = Array.isArray(input.session_crons) ? input.session_crons.length : 0;
	const continuingSuffix = bgTasks > 0 || cronTasks > 0
		? ` (background tasks ${bgTasks + cronTasks} 件継続中)`
		: '';
	// Claude Code 2.1.345+: input.model / input.context_window.context_window_size（無ければ付けない）
	const modelLabel = describeModel(input);
	const modelSuffix = modelLabel ? ` ${modelLabel}` : '';
	const summary = parts.slice(-4).join('\n');
	const entryText = `\n### ${dateStr} ${timeStr} (セッション終了時自動記録${elapsedSuffix}${continuingSuffix}${modelSuffix})\n${summary}\n`;

	try {
		fs.appendFileSync(historyPath, entryText, 'utf-8');
	} catch { /* noop */ }

	// terminalSequence 通知 (Claude Code 2.1.141+)
	// session-manager.json の hookSettings.desktopNotification が true の場合のみ発火 (opt-in)
	let desktopNotification = false;
	try {
		const smData = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'session-manager.json'), 'utf-8'));
		desktopNotification = smData.hookSettings?.desktopNotification === true;
	} catch { /* 設定読み取り失敗は無視 */ }

	if (desktopNotification) {
		// Claude Code 2.1.141+ terminalSequence:
		// ESC ]2;... BEL = xterm window title (shows in taskbar / triggers terminal notification)
		// BEL (\u0007) = terminal bell (audible / OS notification if terminal configured)
		const esc = '\u001b';
		const bel = '\u0007';
		const titleSeq = `${esc}]2;CSM: ${agentName} \u30BB\u30C3\u30B7\u30E7\u30F3\u7D42\u4E86${bel}`;
		process.stdout.write(JSON.stringify({ terminalSequence: titleSeq + bel }));
	} else {
		process.stdout.write('{}');
	}
}

if (require.main === module) {
	main();
} else {
	// 単体テスト用（フックとしての動作には影響しない）
	module.exports = { describeModel };
}
