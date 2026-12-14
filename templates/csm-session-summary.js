#!/usr/bin/env node
// CSM-VERSION: 0.6.9
/**
 * CSM session-summary.js — Stop フック用スクリプト
 *
 * セッション終了時に JSONL からセッション内容を抽出し、
 * Claude CLI（claude -p）で日本語3行要約を生成して
 * session-manager.json の notes に記録する。
 *
 * Claude CLI が失敗した場合はヒューリスティックによる簡易要約にフォールバック。
 *
 * 入力: stdin（Stop フックからのセッションデータ）
 * 出力: stdout（stdin をそのままパススルー）
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

// ── 定数 ──────────────────────────────
const HOME = os.homedir();
const CLAUDE_DIR = path.join(HOME, '.claude');
const DATA_FILE = path.join(CLAUDE_DIR, 'session-manager.json');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const TAIL_SIZE = 48 * 1024; // 48KB
// v0.6.7: 拡張機能（dataStore.ts）と同じロックファイル・同じ形式を使う（旧 .summary.lock は拡張と排他できなかった）
const LOCK_FILE = DATA_FILE + '.lock';
const LOCK_STALE_MS = 15000;
const LOCK_TIMEOUT_MS = 20000; // stale 判定より長く待つ（落ちた持ち主のロックを回収できるまで）
const LOCK_EMPTY_STALE_MS = 3000; // 中身が空のロック（作成直後に落ちた）はこれで回収
const RECLAIM_GUARD_STALE_MS = 5000;
const LOCK_POLL_MS = 50;
const READ_RETRIES = 5;
const READ_RETRY_DELAY_MS = 40;
const CLAUDE_TIMEOUT_MS = 90000; // 90秒

// ── stdin パススルー（同期） ──────────────────
let stdinData = '';
if (require.main === module) {
	try {
		stdinData = fs.readFileSync(0, 'utf8');
	} catch (e) { /* stdin読み取り失敗 */ }
	process.stdout.write(stdinData);
}

// ── セッションIDを取得 ─────────────────────
function extractSessionId() {
	// stdin JSON から取得（複数行）
	const lines = stdinData.split('\n').filter(function(l) { return l.trim(); });
	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const obj = JSON.parse(lines[i]);
			if (obj.sessionId) return obj.sessionId;
			if (obj.session_id) return obj.session_id;
		} catch (e) { /* skip */ }
	}
	// 単一JSONの場合
	try {
		const obj = JSON.parse(stdinData);
		if (obj.sessionId) return obj.sessionId;
		if (obj.session_id) return obj.session_id;
		// transcript_path からUUID推測
		const tp = obj.transcript_path || '';
		const m = tp.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
		if (m) return m[1];
	} catch (e) { /* skip */ }
	// 環境変数フォールバック
	return process.env.SESSION_ID || process.env.CLAUDE_SESSION_ID || null;
}

// ── フック入力（Stop）のオブジェクト。読めなければ {} ──────────────
function parseHookInput() {
	try {
		const obj = JSON.parse(stdinData);
		return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
	} catch (e) {
		return {};
	}
}

// Claude Code 2.1.345+ の model / context_window.context_window_size を「モデル名・1M」の形に。無ければ空文字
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
		sizeLabel = size >= 1000000 ? (+(size / 1000000).toFixed(1)) + 'M' : Math.round(size / 1000) + 'K';
	}
	return [name, sizeLabel].filter(Boolean).join('・');
}

// ── JSONL ファイル検索 ─────────────────────
function findSessionJsonl(sessionId) {
	try {
		const projects = fs.readdirSync(PROJECTS_DIR);
		for (const project of projects) {
			const candidate = path.join(PROJECTS_DIR, project, sessionId + '.jsonl');
			if (fs.existsSync(candidate)) return candidate;
		}
	} catch (e) { /* skip */ }
	return null;
}

// ── ファイル末尾読み取り ─────────────────────
function readTail(filePath, bytes) {
	try {
		const fd = fs.openSync(filePath, 'r');
		try {
			const stat = fs.fstatSync(fd);
			const size = stat.size;
			const readSize = Math.min(bytes, size);
			const start = Math.max(0, size - readSize);
			const buf = Buffer.alloc(readSize);
			fs.readSync(fd, buf, 0, readSize, start);
			return buf.toString('utf-8');
		} finally {
			fs.closeSync(fd);
		}
	} catch (e) {
		return '';
	}
}

// ── セッション内容を抽出 ─────────────────────
function extractSessionContent(jsonlPath) {
	const tailText = readTail(jsonlPath, TAIL_SIZE);
	if (!tailText) return '';

	const messages = [];
	const toolsUsed = new Set();
	const filesModified = new Set();
	const lines = tailText.split('\n').filter(function(l) { return l.trim(); });

	for (const line of lines) {
		try {
			const obj = JSON.parse(line);
			// CC 2.1.332+: 中継テキスト（isSynthetic）とスキル展開等（isMeta）は利用者の発言ではない
			if (obj.isSynthetic || (obj.message && obj.message.isSynthetic) || obj.isMeta) continue;

			// ユーザーメッセージ
			if ((obj.type === 'human' || obj.type === 'user') && obj.message && obj.message.content) {
				let text = '';
				if (typeof obj.message.content === 'string') {
					text = obj.message.content;
				} else if (Array.isArray(obj.message.content)) {
					text = obj.message.content
						.filter(function(b) { return b.type === 'text'; })
						.map(function(b) { return b.text || ''; })
						.join(' ');
				}
				// system-reminder は除外
				if (text.length > 5 && !text.startsWith('<system-reminder>')) {
					messages.push('User: ' + text.substring(0, 200));
				}
			}

			// アシスタントメッセージ
			if (obj.type === 'assistant' && obj.message && obj.message.content) {
				const contents = Array.isArray(obj.message.content) ? obj.message.content : [];
				for (const block of contents) {
					if (block.type === 'text' && block.text && block.text.length > 10) {
						messages.push('Assistant: ' + block.text.substring(0, 200));
					}
					if (block.type === 'tool_use') {
						toolsUsed.add(block.name);
						if (block.input) {
							const fp = block.input.file_path || block.input.path || '';
							if (fp) filesModified.add(path.basename(fp));
						}
					}
				}
			}
		} catch (e) { /* skip */ }
	}

	// コンテキスト構築
	let context = '';
	if (toolsUsed.size > 0) {
		context += 'Tools: ' + Array.from(toolsUsed).join(', ') + '\n';
	}
	if (filesModified.size > 0) {
		context += 'Files: ' + Array.from(filesModified).slice(0, 15).join(', ') + '\n';
	}
	context += '\nConversation:\n';
	context += messages.slice(-20).join('\n');
	return context;
}

// ── Claude CLI で要約生成 ─────────────────────
function generateSummaryWithClaude(content) {
	// 4000文字に制限
	const truncated = content.length > 4000
		? content.substring(content.length - 4000)
		: content;

	const promptLines = [
		'以下はClaude Codeセッションの会話ログ抜粋です。日本語3行で簡潔に要約してください。',
		'',
		'各行の形式:',
		'1行目: 主なタスク・目的',
		'2行目: 実施した作業内容',
		'3行目: 結果・現在の状態',
		'',
		'3行のみ出力してください。前置きや説明は不要です。',
		'',
		'---',
		truncated
	];
	const prompt = promptLines.join('\n');

	try {
		const result = spawnSync('claude', ['-p', prompt], {
			encoding: 'utf-8',
			timeout: CLAUDE_TIMEOUT_MS,
			windowsHide: true,
			// サブプロセス識別フラグ（ECC の session-end.js がこれを見てスキップする）
			env: Object.assign({}, process.env, { ECC_SUMMARY_SUBPROCESS: '1' }),
		});

		if (result.status === 0 && result.stdout && result.stdout.trim()) {
			return result.stdout.trim();
		}
		if (result.stderr) {
			process.stderr.write('[session-summary] Claude stderr: ' + result.stderr.substring(0, 300) + '\n');
		}
		if (result.error) {
			process.stderr.write('[session-summary] Claude error: ' + result.error.message + '\n');
		}
	} catch (err) {
		process.stderr.write('[session-summary] Claude CLI exception: ' + err.message + '\n');
	}
	return null;
}

// ── フォールバック要約（ヒューリスティック） ──────────
function generateFallbackSummary(jsonlPath) {
	const tailText = readTail(jsonlPath, TAIL_SIZE);
	if (!tailText) return null;

	const lines = tailText.split('\n').filter(function(l) { return l.trim(); });
	let firstUserMsg = '';
	let lastUserMsg = '';
	const toolsUsed = new Set();
	const filesModified = new Set();

	for (const line of lines) {
		try {
			const obj = JSON.parse(line);
			if (obj.isSynthetic || (obj.message && obj.message.isSynthetic) || obj.isMeta) continue;
			if ((obj.type === 'human' || obj.type === 'user') && obj.message && obj.message.content) {
				const text = typeof obj.message.content === 'string' ? obj.message.content : '';
				if (text.length > 5 && !text.startsWith('<system-reminder>')) {
					if (!firstUserMsg) firstUserMsg = text.substring(0, 100);
					lastUserMsg = text.substring(0, 100);
				}
			}
			if (obj.type === 'assistant' && obj.message && obj.message.content) {
				const contents = Array.isArray(obj.message.content) ? obj.message.content : [];
				for (const block of contents) {
					if (block.type === 'tool_use') {
						toolsUsed.add(block.name);
						if (block.input) {
							const fp = block.input.file_path || block.input.path || '';
							if (fp && (block.name === 'Edit' || block.name === 'Write')) {
								filesModified.add(path.basename(fp));
							}
						}
					}
				}
			}
		} catch (e) { /* skip */ }
	}

	if (!firstUserMsg) return null;

	const tools = Array.from(toolsUsed).slice(0, 6).join(', ') || 'なし';
	const files = Array.from(filesModified).slice(0, 5).join(', ') || 'なし';
	return 'タスク: ' + firstUserMsg + '\n変更: ' + files + ' (ツール: ' + tools + ')\n最終: ' + lastUserMsg;
}

// ── 同期スリープ ──────────────────────
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ── 構造チェック（拡張機能 dataStore.ts の validateManagerData と同じ基準） ──
function isPlainObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateManagerData(value) {
	if (!isPlainObject(value)) return 'トップレベルがオブジェクトではない';
	var arrayKeys = ['bookmarks', 'taskLogs', 'agents'];
	var objectKeys = ['tags', 'customNames', 'notes', 'agentSessions', 'hookSettings'];
	for (var i = 0; i < arrayKeys.length; i++) {
		if (value[arrayKeys[i]] !== undefined && !Array.isArray(value[arrayKeys[i]])) return arrayKeys[i] + ' が配列ではない';
	}
	for (var j = 0; j < objectKeys.length; j++) {
		if (value[objectKeys[j]] !== undefined && !isPlainObject(value[objectKeys[j]])) return objectKeys[j] + ' がオブジェクトではない';
	}
	return null;
}

// ── 厳格な読み込み（v0.6.7） ─────────────────
// 無い（ENOENT）ときだけ null。parse 失敗・0 バイト・EBUSY 等は少し待って再試行し、駄目なら例外。
// 書き込み途中のファイルを読んで「空」と誤認したまま保存しないため。
function readDataStrictSync() {
	var lastError = '';
	for (var attempt = 0; attempt <= READ_RETRIES; attempt++) {
		if (attempt > 0) sleepSync(READ_RETRY_DELAY_MS * attempt);
		var raw;
		try {
			raw = fs.readFileSync(DATA_FILE, 'utf-8');
		} catch (e) {
			if (e && e.code === 'ENOENT') return null;
			lastError = (e && e.code) || String(e);
			continue;
		}
		if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
		if (!raw.trim()) { lastError = 'EEMPTY'; continue; }
		var parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (e) {
			lastError = 'EPARSE';
			continue;
		}
		var problem = validateManagerData(parsed);
		if (!problem) return parsed;
		lastError = 'EINVALID: ' + problem;
	}
	throw new Error('session-manager.json を読み込めません（' + lastError + '）');
}

// ── アトミック書き込み（v0.6.7） ─────────────────
// 一時ファイルに書いて rename。読み手が途中の内容（空ファイル）を見ない。
function writeFileAtomicSync(filePath, content) {
	var tmp = filePath + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
	try {
		var fd = fs.openSync(tmp, 'wx');
		try {
			fs.writeFileSync(fd, content, 'utf-8');
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		for (var attempt = 0; ; attempt++) {
			try {
				fs.renameSync(tmp, filePath);
				return;
			} catch (e) {
				var transient = e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY');
				if (!transient || attempt >= 12) throw e;
				sleepSync(20 * (attempt + 1));
			}
		}
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch (e2) { /* 無ければよい */ }
		throw e;
	}
}

// ── ロック（同期版・拡張機能と共通の形式とファイル名） ──────────────
function isProcessAlive(pid) {
	try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

function readLockSnapshot(lockPath) {
	var raw, mtimeMs;
	try {
		raw = fs.readFileSync(lockPath, 'utf-8');
		mtimeMs = fs.statSync(lockPath).mtimeMs;
	} catch (e) {
		if (e && e.code === 'ENOENT') return null;
		return { raw: '', mtimeMs: Date.now() };
	}
	var snap = { raw: raw, mtimeMs: mtimeMs };
	try {
		var info = JSON.parse(raw);
		if (info && typeof info.pid === 'number') snap.pid = info.pid;
		if (info && typeof info.createdAt === 'string' && isFinite(Date.parse(info.createdAt))) snap.createdAt = Date.parse(info.createdAt);
		if (info && typeof info.host === 'string') snap.host = info.host;
	} catch (e) { /* 書き込み途中のロック → mtime で判断 */ }
	return snap;
}

function isStaleLock(snap) {
	var age = Date.now() - (snap.createdAt || snap.mtimeMs);
	// 中身が空・壊れている: 作成直後なら新しい。しばらく経っても空なら作成直後に落ちた
	if (typeof snap.pid !== 'number') return age > LOCK_EMPTY_STALE_MS;
	var sameHost = !snap.host || snap.host === os.hostname();
	if (sameHost && !isProcessAlive(snap.pid)) return true;
	return age > LOCK_STALE_MS;
}

// 持ち主が死んでいる／古すぎるロックだけを回収する。
// 回収は <lock>.reclaim ガードで直列化する（同じ古いロックを見た 2 者の片方が取り直した新しいロックを、
// もう片方が消して排他が破れるのを防ぐ。拡張機能 dataSafety.ts と同じ方式）
function tryReclaimStaleLock(lockPath) {
	var snap = readLockSnapshot(lockPath);
	if (!snap) return true;
	if (!isStaleLock(snap)) return false;
	var guardPath = lockPath + '.reclaim';
	try {
		fs.closeSync(fs.openSync(guardPath, 'wx'));
	} catch (e) {
		if (e && e.code === 'EEXIST') {
			try {
				if (Date.now() - fs.statSync(guardPath).mtimeMs > RECLAIM_GUARD_STALE_MS) fs.unlinkSync(guardPath);
			} catch (e2) { /* */ }
		}
		return false;
	}
	try {
		var again = readLockSnapshot(lockPath);
		if (!again) return true;
		if (!isStaleLock(again)) return false;
		try { fs.unlinkSync(lockPath); } catch (e) { if (!e || e.code !== 'ENOENT') return false; }
		return true;
	} finally {
		try { fs.unlinkSync(guardPath); } catch (e) { /* */ }
	}
}

// 取得できたらトークン（文字列）、できなければ null
function acquireLockSync(lockPath) {
	var token = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
	var body = JSON.stringify({
		pid: process.pid,
		createdAt: new Date().toISOString(),
		host: os.hostname(),
		owner: 'csm-session-summary',
		token: token
	});
	var deadline = Date.now() + LOCK_TIMEOUT_MS;
	while (true) {
		var fd = null;
		try {
			fd = fs.openSync(lockPath, 'wx');
			fs.writeFileSync(fd, body, 'utf-8');
			fs.closeSync(fd);
			return token;
		} catch (e) {
			if (fd !== null) {
				// 作成はできたが書けなかった → 自分の空ロックを片付けてあきらめる
				try { fs.closeSync(fd); } catch (e2) { /* */ }
				try { fs.unlinkSync(lockPath); } catch (e2) { /* */ }
				return null;
			}
			var code = e && e.code;
			if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') return null;
			if (code === 'EEXIST' && tryReclaimStaleLock(lockPath)) continue;
			if (Date.now() >= deadline) return null;
			sleepSync(LOCK_POLL_MS + Math.floor(Math.random() * LOCK_POLL_MS));
		}
	}
}

// まだ自分のロックか（書き込み直前に確認する）
function lockHeldBy(lockPath, token) {
	try {
		return fs.readFileSync(lockPath, 'utf-8').indexOf(token) >= 0;
	} catch (e) {
		return false;
	}
}

// 自分のロックのときだけ消す
function releaseLock(lockPath, token) {
	if (!lockHeldBy(lockPath, token)) return;
	try { fs.unlinkSync(lockPath); } catch (e) { /* ignore */ }
}

// ── 縮小チェック用 ─────────────────────
function countEntries(v) {
	if (Array.isArray(v)) return v.length;
	if (v && typeof v === 'object') return Object.keys(v).length;
	return 0;
}

function shapeOf(data) {
	return {
		bookmarks: countEntries(data.bookmarks),
		tags: countEntries(data.tags),
		customNames: countEntries(data.customNames),
		notes: countEntries(data.notes),
		agentSessions: countEntries(data.agentSessions)
	};
}

// before より件数が減った区分の名前一覧
function findShrunkSections(before, after) {
	return Object.keys(before).filter(function(k) { return after[k] < before[k]; });
}

// ── メイン処理 ─────────────────────────
function main() {
	// 1. セッションIDを取得
	const sessionId = extractSessionId();
	if (!sessionId) {
		process.stderr.write('[session-summary] No session ID found. Skip.\n');
		return;
	}

	// 2. session-manager.json を読む（無い・読めないときは何もしない）
	let data;
	try {
		data = readDataStrictSync();
	} catch (e) {
		process.stderr.write('[session-summary] Cannot read session-manager.json. Skip.\n');
		return;
	}
	if (!data) {
		process.stderr.write('[session-summary] session-manager.json not found. Skip.\n');
		return;
	}

	// 3. 既にノートがある場合はスキップ（手動ノートの上書き防止）
	//    前回の自動要約のみの場合は更新を許可
	const existingNote = (data.notes && data.notes[sessionId]) || '';
	const isAutoNote = existingNote.startsWith('[自動要約]') || existingNote.startsWith('[自動要約（簡易）]');
	if (existingNote.trim() && !isAutoNote) {
		return;
	}

	// 4. JSONL を検索
	const jsonlPath = findSessionJsonl(sessionId);
	if (!jsonlPath) return; // JSONL が無いセッション（print mode等）

	// 5. セッション内容を抽出
	const content = extractSessionContent(jsonlPath);
	if (!content || content.length < 50) return; // 短すぎるセッション

	// 6. Claude CLI で要約生成
	process.stderr.write('[session-summary] Generating summary... (' + sessionId.substring(0, 8) + ')\n');
	let summary = generateSummaryWithClaude(content);
	let isAI = true;

	// 7. フォールバック
	if (!summary) {
		process.stderr.write('[session-summary] Claude CLI failed. Using fallback.\n');
		summary = generateFallbackSummary(jsonlPath);
		isAI = false;
	}
	if (!summary) return;

	// 8. session-manager.json に書き込み（拡張と共通のロック付き・アトミック書き込み）
	const lockPath = LOCK_FILE;
	const lockToken = acquireLockSync(lockPath);
	if (!lockToken) {
		process.stderr.write('[session-summary] Lock acquisition failed. Skip.\n');
		return;
	}

	try {
		// ロック内で最新データを読み直す（読めなければ保存しない）
		try {
			data = readDataStrictSync();
		} catch (e) {
			process.stderr.write('[session-summary] Cannot re-read session-manager.json. Skip.\n');
			return;
		}
		if (!data) return;

		const before = shapeOf(data);

		// レース条件対策: 再チェック
		const notes = data.notes || {};
		const recheck = notes[sessionId] || '';
		const recheckIsAuto = recheck.startsWith('[自動要約]') || recheck.startsWith('[自動要約（簡易）]');
		if (recheck.trim() && !recheckIsAuto) return;

		// 先頭は '[自動要約]' / '[自動要約（簡易）]' のまま（自動要約かどうかの判定に使う）。モデル名は同じ行に続ける
		const modelLabel = describeModel(parseHookInput());
		const label = (isAI ? '[自動要約]' : '[自動要約（簡易）]') + (modelLabel ? '（' + modelLabel + '）' : '');
		const nextNotes = Object.assign({}, notes);
		nextNotes[sessionId] = label + '\n' + summary;
		const next = Object.assign({}, data, { notes: nextNotes });

		// 安全弁: メモを 1 件足す（または置き換える）だけなので、どの区分も減ってはいけない
		const shrunk = findShrunkSections(before, shapeOf(next));
		if (shrunk.length > 0) {
			process.stderr.write('[session-summary] Shrink detected (' + shrunk.join(',') + '). Skip.\n');
			return;
		}

		// 書き込み直前に所有を確認（長く止まっている間にロックを回収されていたら書かない）
		if (!lockHeldBy(lockPath, lockToken)) {
			process.stderr.write('[session-summary] Lock lost. Skip.\n');
			return;
		}
		writeFileAtomicSync(DATA_FILE, JSON.stringify(next, null, '\t'));
		data = next;
		process.stderr.write('[session-summary] Summary saved: ' + sessionId.substring(0, 8) + '...\n');

		// HISTORY.md に自動追記（エージェントに紐づいているセッションのみ）
		try {
			var agentName = null;
			for (var name in (data.agentSessions || {})) {
				if (data.agentSessions[name] && data.agentSessions[name].sessionId === sessionId) {
					agentName = name;
					break;
				}
			}
			if (agentName) {
				var historyPath = path.join(CLAUDE_DIR, 'agents', agentName, 'HISTORY.md');
				if (fs.existsSync(historyPath)) {
					var dateStr = new Date().toISOString().split('T')[0];
					var timeStr = new Date().toTimeString().substring(0, 5);
					var entry = '\n### ' + dateStr + ' ' + timeStr + ' (セッション終了・自動記録)\n' + summary + '\n';
					fs.appendFileSync(historyPath, entry, 'utf-8');
					process.stderr.write('[session-summary] HISTORY.md updated: ' + agentName + '\n');
				}
			}
		} catch (histErr) {
			process.stderr.write('[session-summary] HISTORY.md error: ' + histErr.message + '\n');
		}
	} finally {
		releaseLock(lockPath, lockToken);
	}
}

if (require.main === module) {
	try {
		main();
	} catch (err) {
		process.stderr.write('[session-summary] Error: ' + err.message + '\n');
	}
} else {
	// 単体テスト用（フックとしての動作には影響しない）
	module.exports = {
		readDataStrictSync: readDataStrictSync,
		writeFileAtomicSync: writeFileAtomicSync,
		acquireLockSync: acquireLockSync,
		releaseLock: releaseLock,
		lockHeldBy: lockHeldBy,
		validateManagerData: validateManagerData,
		describeModel: describeModel,
		shapeOf: shapeOf,
		findShrunkSections: findShrunkSections,
		LOCK_FILE: LOCK_FILE,
		DATA_FILE: DATA_FILE
	};
}
