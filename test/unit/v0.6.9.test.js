/**
 * v0.6.9 のユニットテスト
 *
 *   B. 公式ブックマーク（Claude Code 拡張の session-bookmarks）の読み取り・監視・本文の解決
 *   F. 会話一覧のフロート表示（データの組み立て・別ウィンドウ化の判断）
 *   C. CC 2.1.334〜2.1.346 追従（他セッションからのメッセージ・<task>・Stop フックのモデル名・64KB・スキル v5）
 *
 * ⚠️ 実 ~/.claude と公式のブックマークフォルダは絶対に触らない:
 *   すべて一時フォルダで行い、HOME / USERPROFILE を差し替えて os.homedir() が一時フォルダであることを確かめる。
 *
 * 実行: npm run compile && node --test test/unit/v0.6.9.test.js
 */

'use strict';

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const OUT = path.join(REPO, 'out');
const TEMPLATES = path.join(REPO, 'templates');

// 実ホームと実際の公式ブックマークフォルダ（差し替え前に控える。読み取りのみ）
//   VS Code のほか、Insiders・Cursor・Antigravity・VSCodium の globalStorage も確かめる
const REAL_HOME = path.resolve(os.homedir());
const REAL_OFFICIAL_DIRS = process.env.APPDATA
	? ['Code', 'Code - Insiders', 'Cursor', 'Antigravity', 'VSCodium'].map((app) =>
		path.join(process.env.APPDATA, app, 'User', 'globalStorage', 'anthropic.claude-code', 'session-bookmarks'))
	: [];
function snapshotDir(dir) {
	try {
		return fs.readdirSync(dir).sort().map((n) => {
			const st = fs.statSync(path.join(dir, n));
			return `${n}:${st.size}:${st.mtimeMs}`;
		}).join('|');
	} catch { return '(なし)'; }
}
const REAL_OFFICIAL_BEFORE = REAL_OFFICIAL_DIRS.map(snapshotDir);
after(() => {
	REAL_OFFICIAL_DIRS.forEach((dir, i) => {
		assert.equal(snapshotDir(dir), REAL_OFFICIAL_BEFORE[i], `実際の公式ブックマークフォルダが変わっていないこと: ${dir}`);
	});
});

// ── vscode モック ───────────────────────────────────────────────────────────
const warnings = [];
const vscodeMock = {
	workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_k, def) => def }) },
	window: {
		createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
		showWarningMessage: (msg) => { warnings.push(msg); return Promise.resolve(undefined); },
	},
	OutputChannel: class { appendLine() {} },
};
const origLoad = Module._load.bind(Module);
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') { return vscodeMock; }
	return origLoad(request, parent, isMain);
};

function tmpDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), `csm-v069-${prefix}-`));
}

function isolateHome() {
	const home = tmpDir('home');
	fs.mkdirSync(path.join(home, '.claude', 'agents'), { recursive: true });
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	if (path.resolve(os.homedir()) !== path.resolve(home) || path.resolve(home) === REAL_HOME) {
		throw new Error(`FATAL: home isolation failed (os.homedir()=${os.homedir()}) — 実 ~/.claude 保護のため中断`);
	}
	for (const key of Object.keys(require.cache)) {
		if (key.startsWith(OUT)) { delete require.cache[key]; }
	}
	return home;
}

// 最初のテストより前に一度隔離しておく（将来ホームを使うモジュールを読み込むテストを足しても実ホームを見ない）
isolateHome();

const load = (rel) => require(path.join(OUT, rel));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 3000) {
	const end = Date.now() + ms;
	while (Date.now() < end) { if (pred()) { return true; } await sleep(25); }
	return pred();
}

const SID1 = 'd750dbde-f8c8-452c-aa06-256a886f8418';
const SID2 = 'e5a57269-6ad5-4e23-90ae-721739f518b5';

// ════════════════════════════════════════════════════════════════════════════
// B. 公式ブックマーク
// ════════════════════════════════════════════════════════════════════════════

test('B1 1 ファイルの検証: 正しい形・writtenAt / projects の省略・壊れた要素だけ捨てる・形の違うものは null', () => {
	const ob = load('services/officialBookmarks');
	const ok = ob.parseBookmarkFile(SID1, JSON.stringify({
		updatedAt: 1797195515480,
		projects: 'C:\\Users\\taro\\.claude\\projects',
		bookmarks: [
			{ uuid: 'u-1', addedAt: 10, writtenAt: 5 },
			{ uuid: 'u-2', addedAt: 20 },
			{ uuid: 'u-1', addedAt: 30 },          // 重複
			{ uuid: '', addedAt: 1 },              // 空 uuid
			{ uuid: 'u-3' },                       // addedAt なし
			'x',                                   // 要素が文字列
		],
	}));
	assert.deepEqual(ok.file.bookmarks, [{ uuid: 'u-1', addedAt: 10, writtenAt: 5 }, { uuid: 'u-2', addedAt: 20 }]);
	assert.equal(ok.file.projects, 'C:\\Users\\taro\\.claude\\projects');
	assert.equal(ob.parseBookmarkFile(SID1, JSON.stringify({ updatedAt: 1, bookmarks: [] })).file.projects, undefined, 'projects 省略可');

	for (const [raw, why] of [
		['{', 'JSON でない'],
		['[]', '配列'],
		[JSON.stringify({ bookmarks: [] }), 'updatedAt なし'],
		[JSON.stringify({ updatedAt: 1, bookmarks: {} }), 'bookmarks が配列でない'],
		[JSON.stringify({ updatedAt: 1, projects: 3, bookmarks: [] }), 'projects が文字列でない'],
	]) {
		const r = ob.parseBookmarkFile(SID1, raw);
		assert.equal(r.file, null, why);
		assert.ok(r.reason, why);
	}
	assert.equal(ob.parseBookmarkFile('../evil', JSON.stringify({ updatedAt: 1, bookmarks: [] })).file, null, 'ファイル名がセッション ID の形でない');
	assert.equal(
		ob.officialBookmarkDir(path.join('G', 'globalStorage', 'ratorin.claude-session-manager')),
		path.join('G', 'globalStorage', 'anthropic.claude-code', 'session-bookmarks'),
	);
});

test('B2 フォルダの読み取り: 壊れた・大きすぎる・関係ないファイルは黙って飛ばしてログだけ、フォルダが無ければ空。ファイルは書き換えない', async () => {
	const ob = load('services/officialBookmarks');
	assert.equal((await ob.readAllBookmarkFiles(path.join(tmpDir('none'), 'missing'))).size, 0);

	const dir = tmpDir('ob');
	fs.writeFileSync(path.join(dir, `${SID1}.json`), JSON.stringify({ updatedAt: 2, bookmarks: [{ uuid: 'a', addedAt: 1 }] }));
	fs.writeFileSync(path.join(dir, `${SID2}.json`), '{ 壊れている');
	fs.writeFileSync(path.join(dir, 'aaaa-big.json'), JSON.stringify({ updatedAt: 1, bookmarks: [], pad: 'x'.repeat(ob.MAX_BOOKMARK_FILE_BYTES) }));
	fs.writeFileSync(path.join(dir, 'readme.txt'), 'x');
	fs.writeFileSync(path.join(dir, 'bbbb-empty.json'), JSON.stringify({ updatedAt: 1, bookmarks: [] }));
	const before = snapshotDir(dir);
	const logs = [];
	const files = await ob.readAllBookmarkFiles(dir, (l) => logs.push(l));
	assert.deepEqual([...files.keys()], [SID1], '読めたものだけ（空のブックマークは数えない）');
	assert.ok(logs.some((l) => l.includes(`${SID2}.json`)), '壊れたファイルはログに残す');
	assert.ok(logs.some((l) => l.includes('aaaa-big.json')), '大きすぎるファイルはログに残す');
	assert.equal(snapshotDir(dir), before, '読み取りだけでファイルは変わらない');
});

test('B3 監視: ファイルが増えたら通知・フォルダが無いうちはポーリングして、できたら読む', async () => {
	const ob = load('services/officialBookmarks');
	// 監視（fs.watch）
	const dir = tmpDir('watch');
	const store = new ob.OfficialBookmarkStore(dir, { debounceMs: 30, pollMs: 100 });
	let changes = 0;
	store.onDidChange(() => { changes++; });
	await store.start();
	assert.equal(store.getAll().size, 0);
	fs.writeFileSync(path.join(dir, `${SID1}.json`), JSON.stringify({ updatedAt: 1, bookmarks: [{ uuid: 'x', addedAt: 1 }] }));
	assert.ok(await waitFor(() => store.countForSession(SID1) === 1), '追加が反映される');
	assert.ok(changes >= 1);
	assert.deepEqual([...store.getUuidsForSession(SID1)], ['x']);
	store.dispose();

	// フォルダがまだ無い → ポーリング
	const parent = tmpDir('poll');
	const later = path.join(parent, 'session-bookmarks');
	const store2 = new ob.OfficialBookmarkStore(later, { debounceMs: 30, pollMs: 80 });
	await store2.start();
	fs.mkdirSync(later);
	fs.writeFileSync(path.join(later, `${SID2}.json`), JSON.stringify({ updatedAt: 1, bookmarks: [{ uuid: 'y', addedAt: 1 }, { uuid: 'z', addedAt: 2 }] }));
	assert.ok(await waitFor(() => store2.countForSession(SID2) === 2), 'フォルダができたら読む');
	store2.dispose();
});

function writeJsonl(file, entries) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

test('B4 本文の解決: 見つかる・本文なし・見つからない、キャッシュと追記分だけの再検索、書き直されたら読み直す', async () => {
	const r = load('utils/bookmarkMessageResolver');
	r.clearBookmarkMessageCache();
	const file = path.join(tmpDir('jsonl'), 'p', `${SID1}.jsonl`);
	writeJsonl(file, [
		{ type: 'user', uuid: 'u0', timestamp: '2026-12-10T12:00:00.000Z', message: { role: 'user', content: '依頼' } },
		{ type: 'assistant', uuid: 'a1', timestamp: '2026-12-10T12:58:54.587Z', message: { role: 'assistant', content: [{ type: 'text', text: '\n\n対象: チーム縁の下のメンバー\n2 行目' }] } },
		{ type: 'assistant', uuid: 'a2', timestamp: '2026-12-10T13:00:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } },
		...Array.from({ length: 200 }, (_, i) => ({ type: 'assistant', uuid: `f${i}`, message: { content: 'x'.repeat(500) } })),
	]);
	const res = await r.resolveBookmarkMessages(file, ['a1', 'a2', 'gone']);
	assert.deepEqual({ found: res.get('a1').found, line: res.get('a1').firstLine, role: res.get('a1').role }, { found: true, line: '対象: チーム縁の下のメンバー', role: 'assistant' });
	assert.equal(res.get('a1').timestamp.toISOString(), '2026-12-10T12:58:54.587Z');
	assert.equal(res.get('a2').firstLine, '（ツール: Bash）');
	assert.equal(res.get('gone').found, false, '見つからない');

	// 見つからなかった uuid が後から追記されたら、追記分だけ探して見つける
	fs.appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'gone', message: { content: '後から' } }) + '\n');
	assert.equal((await r.resolveBookmarkMessages(file, ['gone'])).get('gone').firstLine, '後から');

	// 書き直されて縮んだら最初から（消えたものは見つからない）
	writeJsonl(file, [{ type: 'assistant', uuid: 'a9', message: { content: '新しい' } }]);
	const after = await r.resolveBookmarkMessages(file, ['a1', 'a9']);
	assert.equal(after.get('a1').found, false);
	assert.equal(after.get('a9').firstLine, '新しい');

	// ファイルが無い
	assert.equal((await r.resolveBookmarkMessages(path.join(path.dirname(file), 'none.jsonl'), ['x'])).get('x').found, false);
	// セッション ID から会話ファイルを探す
	assert.equal(await r.findSessionJsonl(SID1, [path.dirname(path.dirname(file))]), file);
	assert.equal(await r.findSessionJsonl('../x', [path.dirname(path.dirname(file))]), undefined);
});

test('B5 レビュー対応: parentUuid だけ一致する行は数えない・長い 1 行・同じ大きさの書き直し・UNC の projects は使わない', async () => {
	const r = load('utils/bookmarkMessageResolver');
	r.clearBookmarkMessageCache();
	const file = path.join(tmpDir('jsonl2'), 'p', `${SID2}.jsonl`);
	writeJsonl(file, [
		// 子の行（parentUuid が目的の uuid）が先に来ても、uuid が一致する行だけを採る
		{ type: 'assistant', uuid: 'child', parentUuid: 'target', message: { content: '子' } },
		{ type: 'user', uuid: 'big', message: { content: [{ type: 'tool_result', content: 'y'.repeat(3 * 1024 * 1024) }] } },
		{ type: 'assistant', uuid: 'target', message: { content: '本人' } },
	]);
	const res = await r.resolveBookmarkMessages(file, ['target']);
	assert.equal(res.get('target').firstLine, '本人');

	// 同じ大きさで書き直された（更新日時だけ変わった）→ 最初から読み直す
	const content = fs.readFileSync(file, 'utf-8').replace('"本人"', '"別人"');
	await sleep(20);
	fs.writeFileSync(file, content);
	fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
	assert.equal((await r.resolveBookmarkMessages(file, ['target'])).get('target').firstLine, '別人');

	assert.equal(r.isSafeProjectsDir('\\\\attacker\\share'), false, 'UNC は使わない');
	assert.equal(r.isSafeProjectsDir('//attacker/share'), false);
	assert.equal(r.isSafeProjectsDir('relative/dir'), false);
	assert.equal(r.isSafeProjectsDir(path.resolve(os.tmpdir())), true);
});

test('B6 レビュー対応: 書き込み途中で壊れて見えるファイルは前回の内容を保つ・読み込み中の変更も取りこぼさない', async () => {
	const ob = load('services/officialBookmarks');
	const dir = tmpDir('keep');
	const file = path.join(dir, `${SID1}.json`);
	fs.writeFileSync(file, JSON.stringify({ updatedAt: 1, bookmarks: [{ uuid: 'a', addedAt: 1 }] }));
	const store = new ob.OfficialBookmarkStore(dir, { debounceMs: 20, pollMs: 100 });
	await store.start();
	assert.equal(store.countForSession(SID1), 1);
	fs.writeFileSync(file, '{"updatedAt":2,"bookm'); // 書き込み途中
	await store.reload();
	assert.equal(store.countForSession(SID1), 1, '壊れて見える間も前回の 1 件を保つ');
	fs.writeFileSync(file, JSON.stringify({ updatedAt: 3, bookmarks: [{ uuid: 'a', addedAt: 1 }, { uuid: 'b', addedAt: 2 }] }));
	// 読み込み中にもう一度呼ばれても、終わったあとで最新を読む
	const p1 = store.reload();
	const p2 = store.reload();
	await Promise.all([p1, p2]);
	assert.equal(store.countForSession(SID1), 2);
	store.dispose();
});

// ════════════════════════════════════════════════════════════════════════════
// F. フロート表示
// ════════════════════════════════════════════════════════════════════════════

test('F1 フロート表示のデータ: プロジェクトごと・新しい順・稼働状態・ブックマーク・タグ・名前・公式ブックマーク', () => {
	const f = load('utils/sessionFloatData');
	const d = (h) => new Date(Date.UTC(2026, 11, 14, h));
	const groups = f.buildFloatGroups({
		sessions: [
			{ id: 's1', project: 'c:\\xampp', firstMessage: '依頼1', lastTimestamp: d(1) },
			{ id: 's2', project: 'C:/xampp', firstMessage: '依頼2', customName: '名前2', lastTimestamp: d(5), officialBookmarkCount: 2 },
			{ id: 's3', project: 'c:/GDrive/fusui', firstMessage: '依頼3', claudeTitle: 'タイトル3', lastTimestamp: d(3) },
		],
		liveIds: new Set(['s2']),
		bookmarks: new Set(['s1']),
		tags: { 重要: ['s1', 's3'], 作業中: ['s1'] },
		agentBySession: new Map([['s2', 'CSM開発部']]),
		statusOf: (id) => (id === 's2' ? { status: 'busy' } : undefined),
	});
	assert.deepEqual(groups.map((g) => g.label), ['xampp', 'fusui'], 'まとまりは新しい順・区切り文字と大文字小文字の違いは同じプロジェクト');
	assert.deepEqual(groups[0].rows.map((r) => r.id), ['s2', 's1'], '中身も新しい順');
	const s2 = groups[0].rows[0];
	assert.deepEqual(
		{ name: s2.name, live: s2.live, status: s2.status, custom: s2.hasCustomName, ob: s2.officialCount, agent: s2.agent },
		{ name: '名前2', live: true, status: 'busy', custom: true, ob: 2, agent: 'CSM開発部' },
	);
	const s1 = groups[0].rows[1];
	assert.deepEqual({ bm: s1.bookmarked, tags: s1.tags, status: s1.status }, { bm: true, tags: ['作業中', '重要'], status: undefined });
	assert.equal(groups[1].rows[0].name, 'タイトル3');
	assert.equal(f.projectLabel(''), '(不明)');
});

test('F2 別ウィンドウ化の判断: コマンドが無い・設定 OFF ならタブのまま、コンパクト・最前面は別ウィンドウにできたときだけ', () => {
	const f = load('utils/sessionFloatData');
	const all = new Set(Object.values(f.FLOAT_COMMANDS));
	const on = { newWindow: true, compact: true, alwaysOnTop: true };
	assert.deepEqual(f.planFloatWindow(all, on), { move: true, compact: true, alwaysOnTop: true });
	assert.deepEqual(f.planFloatWindow(new Set(), on), { move: false, compact: false, alwaysOnTop: false }, '古い VS Code・フォーク');
	assert.deepEqual(f.planFloatWindow(all, { ...on, newWindow: false }), { move: false, compact: false, alwaysOnTop: false });
	assert.deepEqual(f.planFloatWindow(all, { ...on, alwaysOnTop: false }), { move: true, compact: true, alwaysOnTop: false });
	assert.deepEqual(f.planFloatWindow(new Set([f.FLOAT_COMMANDS.move]), on), { move: true, compact: false, alwaysOnTop: false }, '補助コマンドだけ無い');
});

// ════════════════════════════════════════════════════════════════════════════
// C. CC 2.1.334〜2.1.346 追従
// ════════════════════════════════════════════════════════════════════════════

const PEER_ENTRY = {
	type: 'user',
	isMeta: true,
	timestamp: '2026-12-08T07:38:54.320Z',
	origin: { kind: 'peer', name: 'cms-ff', from: 'uds:x', body: 'キングランマネージャー（cms-ff）から中継：検証用の実績画面\n2 行目' },
	message: { role: 'user', content: 'Another Claude session sent a message:\n<cross-session-message from="uds:x">\n本文\n</cross-session-message>' },
};

test('C1 他セッションからのメッセージ（isMeta 付き・origin.kind=peer）と <task> で始まる発言は、発言として数える', () => {
	isolateHome();
	const u = load('utils/userUtterance');
	assert.deepEqual(u.classifyUserEntry(PEER_ENTRY), { kind: 'utterance', text: '📨 cms-ff: キングランマネージャー（cms-ff）から中継：検証用の実績画面' });
	const noOrigin = { ...PEER_ENTRY, origin: undefined };
	assert.deepEqual(u.classifyUserEntry(noOrigin), { kind: 'utterance', text: '📨 本文' }, 'origin が無くても <cross-session-message> なら発言');
	assert.equal(u.classifyUserEntry({ type: 'user', message: { content: '<task>\n請求書を直して\n</task>' } }).kind, 'utterance', '<task> で始まる');
	assert.equal(u.classifyUserEntry({ type: 'user', isMeta: true, message: { content: '# スキル展開' } }).kind, 'meta', 'ほかの isMeta は従来どおり発言ではない');
	assert.equal(u.detectUtterance([JSON.stringify(PEER_ENTRY)], true), true, '他セッションからのメッセージしか無い会話も「発言あり」');
	// 利用者がこの機能を話題にして貼った普通の発言は 📨 にしない
	const talk = u.classifyUserEntry({ type: 'user', message: { content: 'メッセージは <cross-session-message from="..."> で届くらしい' } });
	assert.equal(talk.kind, 'utterance');
	assert.ok(!talk.text.startsWith('📨'), talk.text);
});

test('C2 会話一覧: 他セッションからのメッセージだけの会話・<task> で始まりタイトルの無い会話を隠さない', async () => {
	const home = isolateHome();
	const proj = path.join(home, '.claude', 'projects', 'c--w');
	writeJsonl(path.join(proj, 'peer-only.jsonl'), [{ ...PEER_ENTRY, cwd: 'c:/w' }]);
	writeJsonl(path.join(proj, 'task-tag.jsonl'), [
		{ type: 'user', cwd: 'c:/w', timestamp: '2026-12-08T00:00:00.000Z', message: { role: 'user', content: '<task>\n請求書を直して\n</task>' } },
	]);
	const loader = load('utils/sessionLoader');
	const byId = Object.fromEntries((await loader.loadAllSessions(0)).map((s) => [path.basename(s.filePath, '.jsonl'), s]));
	assert.equal(byId['peer-only'].hasUserUtterance, true);
	assert.match(byId['peer-only'].firstMessage, /^📨 cms-ff: /);
	assert.equal(byId['task-tag'].hasUserUtterance, true);
	assert.match(byId['task-tag'].firstMessage, /^<task>/);
});

test('C3 Stop フック: model / context_window を記録し、無くても壊れない（2.1.345）', () => {
	const home = isolateHome();
	const stop = require(path.join(TEMPLATES, 'csm-session-stop.js'));
	const summary = require(path.join(TEMPLATES, 'csm-session-summary.js'));
	for (const fn of [stop.describeModel, summary.describeModel]) {
		assert.equal(fn({ model: 'claude-opus-4-8', context_window: { context_window_size: 1000000 } }), 'claude-opus-4-8・1M');
		assert.equal(fn({ model: { id: 'claude-sonnet-5-5', display_name: 'Sonnet' }, context_window: { context_window_size: 200000 } }), 'claude-sonnet-5-5・200K');
		assert.equal(fn({ model: { display_name: 'Haiku' } }), 'Haiku');
		assert.equal(fn({}), '');
		assert.equal(fn(undefined), '');
		assert.equal(fn({ model: 'x\ny', context_window: { context_window_size: 'big' } }), 'x y');
	}

	// フックとして実行: HISTORY.md の見出しにモデル名が入る
	fs.writeFileSync(path.join(home, '.claude', 'session-manager.json'), JSON.stringify({ agentSessions: { qa: { sessionId: 'sid-1' } } }));
	fs.writeFileSync(path.join(home, '.claude', 'agents', 'qa.md'), '---\nname: qa\nhistoryEnabled: true\n---\n本文');
	fs.mkdirSync(path.join(home, '.claude', 'agents', 'qa'), { recursive: true });
	const history = path.join(home, '.claude', 'agents', 'qa', 'HISTORY.md');
	fs.writeFileSync(history, '# HISTORY\n');
	const transcript = path.join(home, 't.jsonl');
	writeJsonl(transcript, [
		{ type: 'user', message: { role: 'user', content: '最初' } },
		{ type: 'user', message: { role: 'user', content: '調べて' } },
		{ type: 'assistant', message: { role: 'assistant', content: '調べました' } },
	]);
	const run = (input) => execFileSync('node', [path.join(TEMPLATES, 'csm-session-stop.js')], {
		input: JSON.stringify(input), encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home },
	});
	run({ session_id: 'sid-1', transcript_path: transcript, cwd: home, model: 'claude-opus-4-8', context_window: { context_window_size: 1000000 } });
	assert.match(fs.readFileSync(history, 'utf-8'), /セッション終了時自動記録 claude-opus-4-8・1M\)/);
	run({ session_id: 'sid-1', transcript_path: transcript, cwd: home });
	assert.match(fs.readFileSync(history, 'utf-8'), /セッション終了時自動記録\)\n/, 'model が無い古い CC でも記録される');
});

test('C4 エージェント保存: frontmatter が 64KB を超えたら警告（2.1.340）、超えなければ出さない', async () => {
	isolateHome();
	const afm = load('agents/agentFileManager');
	warnings.length = 0;
	await afm.writeAgentFile({ name: 'csm-v069-small', model: 'opus', description: '短い' });
	assert.equal(warnings.length, 0);
	await afm.writeAgentFile({ name: 'csm-v069-huge', model: 'opus', description: 'あ'.repeat(30000) });
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /64KB を超えています/);
	assert.equal(afm.FRONTMATTER_MAX_BYTES, 65536);
});

test('C5 /csm-ask-agent テンプレート v5: mv の確認・フォルダの信頼・respawn・コロン入りタイトルの修正', () => {
	const tpl = fs.readFileSync(path.join(TEMPLATES, 'csm-ask-agent.command.md'), 'utf-8');
	assert.match(tpl, /^<!-- CSM-TEMPLATE-VERSION: 5 -->/);
	assert.match(tpl, /Bash\(mv \*\)/);
	assert.match(tpl, /hasTrustDialogAccepted/);
	assert.match(tpl, /claude respawn/);
	assert.match(tpl, /2\.1\.334 \/ 2\.1\.336/);
});
