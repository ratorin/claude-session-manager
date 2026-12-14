// sessionFloatPanel.ts — 会話一覧のフロート表示（v0.6.9）
//
// サイドバーのビュー（TreeView）は別ウィンドウに切り離せない（VS Code 1.149 時点）。別ウィンドウに出せるのはエディタのタブだけなので、
// 会話一覧を WebviewPanel として作り、`workbench.action.moveEditorToNewWindow` で補助ウィンドウへ移す。
// その後、設定に応じてコンパクト表示・最前面固定にする。コマンドが無い環境では普通のタブのまま開く（エラーにしない）。
//
// データは SessionTreeProvider が読み込み済みのものを使い回す（同じものを二重に読み込まない）。
// 開けるのは 1 つだけ。開いていれば前に出す。

import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as dataStore from '../models/dataStore';
import type { SessionTreeProvider } from '../providers/sessionTreeProvider';
import { buildFloatGroups, planFloatWindow, FLOAT_COMMANDS, FloatGroup } from '../utils/sessionFloatData';
import { getSharedOfficialBookmarkStore } from '../services/officialBookmarks';

export type SessionStatusFn = (sessionId: string) => { status?: string } | undefined;

let floatPanel: vscode.WebviewPanel | undefined;
// 別ウィンドウへ移している最中か
let moving = false;

export function registerSessionFloatCommands(
	context: vscode.ExtensionContext,
	sessionProvider: SessionTreeProvider,
	statusOf: SessionStatusFn,
): void {
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.showSessionsFloat', () => showSessionsFloat(sessionProvider, statusOf)),
	);
}

async function buildPayload(sessionProvider: SessionTreeProvider, statusOf: SessionStatusFn): Promise<FloatGroup[]> {
	const { sessions, liveIds } = sessionProvider.getVisibleSessionsSnapshot();
	const [bookmarks, tags, agents] = await Promise.all([
		dataStore.getBookmarks(),
		dataStore.getAllTags(),
		dataStore.getAgents(),
	]);
	const agentBySession = new Map<string, string>();
	for (const a of agents) {
		if (a.sessionId) { agentBySession.set(a.sessionId, a.displayName || a.name); }
	}
	return buildFloatGroups({
		sessions,
		liveIds,
		bookmarks: new Set(bookmarks),
		tags,
		agentBySession,
		statusOf,
	});
}

/** パネルがアクティブ（そのウィンドウで前面のエディタ）になるのを待つ。timeoutMs 以内にならなければ false */
async function waitUntilActive(panel: vscode.WebviewPanel, timeoutMs = 1000): Promise<boolean> {
	const end = Date.now() + timeoutMs;
	while (!panel.active && Date.now() < end) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return panel.active;
}

/** 補助ウィンドウへ移し、設定に応じてコンパクト・最前面にする。戻り値: 別ウィンドウにできたか */
async function moveToFloatingWindow(panel: vscode.WebviewPanel): Promise<boolean> {
	const cfg = vscode.workspace.getConfiguration('claudeManager.sessionsFloat');
	const available = new Set(await vscode.commands.getCommands(true));
	const plan = planFloatWindow(available, {
		newWindow: cfg.get<boolean>('newWindow', true),
		compact: cfg.get<boolean>('compact', true),
		alwaysOnTop: cfg.get<boolean>('alwaysOnTop', true),
	});
	if (!plan.move) { return false; }
	// moveEditorToNewWindow は「アクティブなエディタ」を動かす。自分のパネルがアクティブでなければ
	// 利用者のファイルを動かしてしまうので、移さずタブのままにする
	if (!(await waitUntilActive(panel))) { return false; }
	try {
		await vscode.commands.executeCommand(FLOAT_COMMANDS.move);
	} catch {
		return false; // 移せなければ普通のタブのまま
	}
	// 以下は補助ウィンドウ（移した先）に対して効く。移った先でアクティブになってから実行する
	if (!(await waitUntilActive(panel))) { return true; }
	if (plan.compact) {
		try { await vscode.commands.executeCommand(FLOAT_COMMANDS.compact); } catch { /* */ }
	}
	if (plan.alwaysOnTop) {
		try { await vscode.commands.executeCommand(FLOAT_COMMANDS.alwaysOnTop); } catch { /* */ }
	}
	return true;
}

async function showSessionsFloat(sessionProvider: SessionTreeProvider, statusOf: SessionStatusFn): Promise<void> {
	if (floatPanel) {
		// 別ウィンドウへ移している最中は何もしない（割り込むと別のエディタが動く）
		if (moving) { return; }
		// 開いていれば前に出す（別ウィンドウにある場合もそのウィンドウが前に出る）
		floatPanel.reveal(undefined, false);
		return;
	}

	const panel = vscode.window.createWebviewPanel(
		'claudeSessionsFloat',
		'💬 会話一覧',
		{ viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
		{ enableScripts: true, retainContextWhenHidden: true },
	);
	floatPanel = panel;
	const nonce = crypto.randomBytes(16).toString('hex');
	panel.webview.html = getFloatHtml(nonce, panel.webview.cspSource);

	// 一覧・稼働状態・公式ブックマークが変わったら送り直す（まとめて 300ms 後）。
	// 隠れている間は送らず、表示されたときに 1 回だけ送る
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pendingWhileHidden = false;
	const push = (): void => {
		if (!panel.visible) { pendingWhileHidden = true; return; }
		if (timer) { clearTimeout(timer); }
		timer = setTimeout(() => {
			timer = undefined;
			void buildPayload(sessionProvider, statusOf)
				.then((groups) => panel.webview.postMessage({ type: 'data', groups, updatedAt: Date.now() }))
				.catch(() => { /* 次の更新で送る */ });
		}, 300);
	};
	const subs: vscode.Disposable[] = [
		sessionProvider.onDidChangeTreeData(() => push()),
		sessionProvider.onDidRefresh(() => push()),
		panel.onDidChangeViewState((e) => {
			if (e.webviewPanel.visible && pendingWhileHidden) {
				pendingWhileHidden = false;
				push();
			}
		}),
	];
	const unsubscribeStore = getSharedOfficialBookmarkStore()?.onDidChange(() => push());

	panel.webview.onDidReceiveMessage(async (m: { type?: string; id?: string }) => {
		if (m?.type === 'ready') { push(); return; }
		if (m?.type === 'refresh') { sessionProvider.refresh(); return; }
		if (!m?.id) { return; }
		const session = sessionProvider.getAllParentSessions().find((s) => s.id === m.id);
		if (!session) { return; }
		// 既存のコマンドを呼ぶ（会話一覧の右クリックと同じ動作）
		if (m.type === 'open') {
			await vscode.commands.executeCommand('claudeManager.previewSession', { session });
		} else if (m.type === 'resume') {
			await vscode.commands.executeCommand('claudeManager.openInClaude', { session });
		}
	}, undefined, subs);

	panel.onDidDispose(() => {
		if (timer) { clearTimeout(timer); }
		for (const s of subs) { s.dispose(); }
		unsubscribeStore?.();
		if (floatPanel === panel) { floatPanel = undefined; }
	});

	moving = true;
	let floated = false;
	try {
		floated = await moveToFloatingWindow(panel);
	} finally {
		moving = false;
	}
	if (!floated) {
		void vscode.window.setStatusBarMessage('会話一覧をタブで開きました（このエディタでは別ウィンドウに出せません）', 5000);
	}
}

function getFloatHtml(nonce: string, cspSource: string): string {
	return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
	body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0; margin: 0; }
	header { position: sticky; top: 0; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); padding: 6px 8px; display: flex; gap: 6px; border-bottom: 1px solid var(--vscode-panel-border); z-index: 1; }
	#q { flex: 1; min-width: 0; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); padding: 3px 6px; }
	button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 2px 8px; cursor: pointer; }
	button:hover { background: var(--vscode-button-secondaryHoverBackground); }
	details { border-bottom: 1px solid var(--vscode-panel-border); }
	summary { padding: 4px 8px; cursor: pointer; font-weight: 600; opacity: 0.85; }
	.count { font-weight: normal; opacity: 0.6; margin-left: 4px; }
	.row { display: flex; align-items: center; gap: 6px; padding: 3px 8px 3px 16px; cursor: pointer; }
	.row:hover { background: var(--vscode-list-hoverBackground); }
	.dot { width: 8px; flex: none; text-align: center; }
	.dot.busy { color: var(--vscode-charts-green, #89d185); }
	.dot.idle { color: var(--vscode-charts-yellow, #e2c08d); }
	.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.meta { flex: none; opacity: 0.7; font-size: 0.9em; white-space: nowrap; }
	.resume { flex: none; visibility: hidden; }
	.row:hover .resume { visibility: visible; }
	.empty { padding: 16px; opacity: 0.7; }
</style>
</head>
<body>
<header>
	<input id="q" type="search" placeholder="検索（名前・プロジェクト・タグ）">
	<button id="refresh" title="会話一覧を読み直す">↻</button>
</header>
<main id="list"><div class="empty">読み込み中…</div></main>
<script nonce="${nonce}">
	const vscode = acquireVsCodeApi();
	let groups = [];
	const collapsed = new Set((vscode.getState() || {}).collapsed || []);
	const list = document.getElementById('list');
	const q = document.getElementById('q');

	function fmt(ms) {
		const d = new Date(ms);
		const now = new Date();
		const pad = (n) => String(n).padStart(2, '0');
		const sameDay = d.toDateString() === now.toDateString();
		return sameDay ? pad(d.getHours()) + ':' + pad(d.getMinutes()) : (d.getMonth() + 1) + '/' + d.getDate();
	}

	function el(tag, cls, text) {
		const e = document.createElement(tag);
		if (cls) { e.className = cls; }
		if (text !== undefined) { e.textContent = text; }
		return e;
	}

	function render() {
		const kw = q.value.trim().toLowerCase();
		list.textContent = '';
		let shown = 0;
		for (const g of groups) {
			const rows = g.rows.filter((r) => !kw
				|| r.name.toLowerCase().includes(kw)
				|| g.label.toLowerCase().includes(kw)
				|| r.tags.some((t) => t.toLowerCase().includes(kw))
				|| (r.agent || '').toLowerCase().includes(kw));
			if (rows.length === 0) { continue; }
			shown += rows.length;
			const det = el('details');
			det.open = kw ? true : !collapsed.has(g.project);
			const sum = el('summary', '', g.label);
			sum.title = g.project;
			sum.appendChild(el('span', 'count', String(rows.length)));
			det.appendChild(sum);
			det.addEventListener('toggle', () => {
				if (kw) { return; }
				if (det.open) { collapsed.delete(g.project); } else { collapsed.add(g.project); }
				vscode.setState({ collapsed: [...collapsed] });
			});
			for (const r of rows) {
				const row = el('div', 'row');
				row.title = r.name + (r.agent ? '\\n🤖 ' + r.agent : '') + (r.model ? '\\n' + r.model : '');
				const statusCls = r.live ? (r.status === 'busy' ? 'busy' : 'idle') : '';
				const dot = el('span', 'dot ' + statusCls, r.live ? '●' : '');
				dot.title = r.live ? (r.status === 'busy' ? '応答中' : '待機中（稼働中）') : '';
				row.appendChild(dot);
				row.appendChild(el('span', 'name', r.name));
				const badges = [];
				if (r.agent) { badges.push('🤖' + r.agent); }
				if (r.bookmarked) { badges.push('★'); }
				if (r.officialCount > 0) { badges.push('🔖' + r.officialCount); }
				if (r.hasCustomName) { badges.push('✏'); }
				if (r.tags.length > 0) { badges.push('[' + r.tags.join(', ') + ']'); }
				badges.push(fmt(r.lastMs));
				row.appendChild(el('span', 'meta', badges.join(' ')));
				const resume = el('button', 'resume', '▶');
				resume.title = 'Claude Code で再開';
				resume.addEventListener('click', (e) => { e.stopPropagation(); vscode.postMessage({ type: 'resume', id: r.id }); });
				row.appendChild(resume);
				row.addEventListener('click', () => vscode.postMessage({ type: 'open', id: r.id }));
				det.appendChild(row);
			}
			list.appendChild(det);
		}
		if (shown === 0) { list.appendChild(el('div', 'empty', kw ? '一致する会話がありません' : '会話がありません')); }
	}

	q.addEventListener('input', render);
	document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
	window.addEventListener('message', (event) => {
		const m = event.data;
		if (m && m.type === 'data') { groups = m.groups || []; render(); }
	});
	vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
