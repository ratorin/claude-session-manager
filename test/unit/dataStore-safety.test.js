/**
 * v0.6.7 session-manager.json データ保護のユニットテスト
 *
 * 2026-11-12 05:02:59 JST、VS Code 複数ウィンドウの同時起動で session-manager.json が
 * 約 28KB → 999 バイト（ブックマーク 30→0 等）に上書きされた事故の再発防止策を検証する。
 *
 * ⚠️ 実 ~/.claude を絶対に触らない:
 *   Windows の os.homedir() は USERPROFILE を見るため HOME と USERPROFILE の両方を一時フォルダに向け、
 *   os.homedir() とモジュールが使うパスが一時フォルダ配下であることを確認してから実行する（違えば即中断）。
 *   最後に実ファイルの更新日時・サイズが変わっていないことも確認する。
 *
 * 実行: npm run compile && node --test test/unit/dataStore-safety.test.js
 */

'use strict';

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { spawn } = require('node:child_process');

// ── 実ホームの確認用（差し替え前に一度だけパスを控える。読み取りのみ） ─────
// 実ファイルは稼働中の VS Code やフックが書き換えることがあるため、更新日時ではなく
// 「このテストが使う目印の ID が入っていないこと」で確認する
const REAL_HOME = path.resolve(os.homedir());
const REAL_CLAUDE_DIR = path.join(REAL_HOME, '.claude');
const REAL_DATA_FILE = path.join(REAL_CLAUDE_DIR, 'session-manager.json');
const TEST_MARKERS = ['-aaaa-bbbb-cccc-', '"win1-', '"win2-', '"par-', '"sess-new"', '"sess-added"', '"sess-after-stale"'];

after(() => {
	let real = '';
	try { real = fs.readFileSync(REAL_DATA_FILE, 'utf-8'); } catch { /* 無ければ書かれていない */ }
	for (const marker of TEST_MARKERS) {
		assert.equal(real.includes(marker), false, `実 ~/.claude/session-manager.json にテストの値（${marker}）が無いこと`);
	}
	const realGuardLog = path.join(REAL_CLAUDE_DIR, 'session-manager.guard.log');
	if (fs.existsSync(realGuardLog)) {
		assert.equal(fs.readFileSync(realGuardLog, 'utf-8').includes(`"pid":${process.pid},`), false, '実ホームにこのテストのエラーログが無いこと');
	}
});

// ── vscode モック ────────────────────────────────────────────────────────────
const vscodeMock = {
	workspace: {
		workspaceFolders: [],
		getConfiguration: () => ({ get: () => '' }),
	},
};
const origLoad = Module._load.bind(Module);
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') { return vscodeMock; }
	return origLoad(request, parent, isMain);
};

const OUT_DIR = path.resolve(__dirname, '../../out');
const TEMPLATE_SUMMARY = path.resolve(__dirname, '../../templates/csm-session-summary.js');

// ── ヘルパー ─────────────────────────────────────────────────────────────────
function setupTmpHome() {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-ds-test-'));
	fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
	return tmpHome;
}

function isolateHome(tmpHome) {
	process.env.HOME = tmpHome;
	process.env.USERPROFILE = tmpHome;
	if (path.resolve(os.homedir()) !== path.resolve(tmpHome)) {
		throw new Error(`FATAL: home isolation failed (os.homedir()=${os.homedir()}) — 実 ~/.claude 保護のため中断`);
	}
	if (path.resolve(tmpHome).startsWith(REAL_HOME + path.sep) && !path.resolve(tmpHome).startsWith(path.resolve(os.tmpdir()))) {
		throw new Error('FATAL: tmpHome が実ホーム配下');
	}
}

function clearOutCache() {
	for (const key of Object.keys(require.cache)) {
		if (key.startsWith(OUT_DIR) || key === TEMPLATE_SUMMARY) { delete require.cache[key]; }
	}
}

/** 一時ホームに向けて dataStore を読み込み直す */
function loadFresh(tmpHome) {
	isolateHome(tmpHome);
	clearOutCache();
	const ds = require(path.join(OUT_DIR, 'models', 'dataStore'));
	const dataFile = path.resolve(ds.getDataFilePath());
	if (!dataFile.startsWith(path.resolve(tmpHome) + path.sep)) {
		throw new Error(`FATAL: dataStore のパスが一時ホーム外 (${dataFile}) — 中断`);
	}
	const lines = [];
	const notified = [];
	ds.setDataStoreReporter({ log: (l) => lines.push(l), notifyError: (m) => notified.push(m) });
	return { ds, dataFile, lines, notified };
}

function loadSafety() {
	return require(path.join(OUT_DIR, 'models', 'dataSafety'));
}

/** 事故前の状態に近いデータ（ブックマーク 30・タグ 6・名前 12・メモ 40・紐づけ 20） */
function richData() {
	const ids = Array.from({ length: 40 }, (_, i) => `sess-${String(i).padStart(4, '0')}-aaaa-bbbb-cccc-dddddddddddd`);
	const data = {
		bookmarks: ids.slice(0, 30),
		tags: {},
		customNames: {},
		notes: {},
		agentSessions: {},
		hookSettings: { desktopNotification: false },
	};
	for (let i = 0; i < 6; i++) { data.tags[`tag${i}`] = ids.slice(i, i + 3); }
	for (let i = 0; i < 12; i++) { data.customNames[ids[i]] = `名前 ${i}`; }
	for (const id of ids) { data.notes[id] = `[自動要約]\n作業内容 ${id}\n成果\n残課題`; }
	for (let i = 0; i < 20; i++) {
		data.agentSessions[`agent-${i}`] = { sessionId: ids[i], sessionMode: i % 2 ? 'fixed' : 'disposable', previousSessionIds: [ids[i + 1]] };
	}
	return data;
}

function writeJson(file, data) {
	fs.writeFileSync(file, JSON.stringify(data, null, '\t'), 'utf-8');
}

function listClaudeDir(tmpHome) {
	return fs.readdirSync(path.join(tmpHome, '.claude')).sort();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, timeoutMs = 2000) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (pred()) { return true; }
		await sleep(20);
	}
	return pred();
}

// ── 読み込み: ENOENT のときだけ初期化 ────────────────────────────────────────

test('DS1 ファイルが無い（ENOENT）ときだけ初期データで作成し、一時ファイル・ロックを残さない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	assert.equal(fs.existsSync(dataFile), false);

	await ds.addBookmark('sess-new');

	const data = JSON.parse(fs.readFileSync(dataFile, 'utf-8'));
	assert.deepEqual(data.bookmarks, ['sess-new']);
	assert.deepEqual(data.tags, {});
	assert.deepEqual(listClaudeDir(tmpHome), ['session-manager.json'], '.tmp・.lock・バックアップが残らない（新規作成時はバックアップ元が無い）');
});

test('DS2 途中までしか書かれていないファイル → 保存しない（例外・ファイルは 1 バイトも変わらない・エラーログに残る）', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile, notified } = loadFresh(tmpHome);
	const full = JSON.stringify(richData(), null, '\t');
	const partial = full.slice(0, Math.floor(full.length / 3)); // 書き込み途中の状態
	fs.writeFileSync(dataFile, partial, 'utf-8');

	await assert.rejects(() => ds.addBookmark('sess-x'), (err) => err.name === 'JsonReadError' && err.lastErrorCode === 'EPARSE');

	assert.equal(fs.readFileSync(dataFile, 'utf-8'), partial, 'ファイルが変更されていない');
	assert.ok(notified.length >= 1 && /保存を中止/.test(notified[0]), '利用者に通知される');
	const guardLog = path.join(tmpHome, '.claude', 'session-manager.guard.log');
	assert.ok(await waitFor(() => fs.existsSync(guardLog)), 'エラーログが作られる');
	const entry = JSON.parse(fs.readFileSync(guardLog, 'utf-8').trim().split('\n')[0]);
	assert.equal(entry.kind, 'read-error');
	assert.equal(entry.op, 'addBookmark');
	assert.equal(fs.existsSync(`${dataFile}.lock`), false, 'ロックが解放されている');
});

test('DS3 事故の再現: 0 バイトのファイルで起動時の setHookSetting・自動紐づけが走っても書き込まない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	fs.writeFileSync(dataFile, '', 'utf-8'); // 別ウィンドウが truncate した直後

	await assert.rejects(() => ds.setHookSetting('desktopNotification', false), { name: 'JsonReadError' });
	await assert.rejects(() => ds.setAgentSession('US24', '15be3840-0000-0000-0000-000000000000'), { name: 'JsonReadError' });
	await assert.rejects(() => ds.migrateAgentsToAgentSessions(), { name: 'JsonReadError' });
	assert.equal(await ds.isDataReadable(), false, '自動紐づけの前段チェックは false');

	assert.equal(fs.readFileSync(dataFile, 'utf-8'), '', '0 バイトのまま（空データで上書きしない）');
});

test('DS4 一時的に読めないだけなら再試行で読めて、既存データを保ったまま保存する', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	const original = richData();
	fs.writeFileSync(dataFile, '{"bookmarks": [', 'utf-8');
	setTimeout(() => writeJson(dataFile, original), 60); // 他ウィンドウの書き込みが終わる

	await ds.addBookmark('sess-added');

	const data = JSON.parse(fs.readFileSync(dataFile, 'utf-8'));
	assert.equal(data.bookmarks.length, 31);
	assert.equal(Object.keys(data.notes).length, 40);
	assert.equal(Object.keys(data.agentSessions).length, 20);
	assert.equal(data.agentSessions['agent-1'].sessionMode, 'fixed', 'sessionMode が保たれる');
});

test('DS5 表示用の読み込みは失敗しても書き込まず、失敗結果をキャッシュしない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	fs.writeFileSync(dataFile, '{ broken', 'utf-8');

	assert.deepEqual(await ds.getBookmarks(), [], '読めないときの表示は空');
	assert.equal(fs.readFileSync(dataFile, 'utf-8'), '{ broken', '書き込まれていない');

	writeJson(dataFile, richData());
	assert.equal((await ds.getBookmarks()).length, 30, '直後の読み込みで実データが見える（空をキャッシュしていない）');
});

test('DS6 構造が壊れたデータ（bookmarks がオブジェクト等）も「読めない」と扱い保存しない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	const bad = JSON.stringify({ bookmarks: { a: 1 }, notes: {} });
	fs.writeFileSync(dataFile, bad, 'utf-8');

	await assert.rejects(() => ds.setNote('s', 'メモ'), (err) => err.name === 'JsonReadError' && err.lastErrorCode === 'EINVALID');
	assert.equal(fs.readFileSync(dataFile, 'utf-8'), bad);
});

// ── 縮小検知（安全弁） ───────────────────────────────────────────────────────

test('DS7 縮小検知（純粋関数）: 事故の数値では作動し、通常の削除・タスクログ全消去では作動しない', () => {
	const { measureManagerData, detectSuspiciousShrink } = loadSafety();
	const before = measureManagerData(richData());
	const incident = measureManagerData({
		bookmarks: [], tags: {}, customNames: {}, notes: {},
		hookSettings: { desktopNotification: false },
		agentSessions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`a${i}`, { sessionId: `s${i}` }])),
	});
	const reason = detectSuspiciousShrink(before, incident);
	assert.ok(reason && /bookmarks が 30 件 → 0 件/.test(reason) && /notes が 40 件 → 0 件/.test(reason), reason);

	// ブックマーク 1 件削除
	const d1 = richData(); d1.bookmarks.pop();
	assert.equal(detectSuspiciousShrink(before, measureManagerData(d1)), null);
	// セッション 1 件分の後始末（メモ・名前・タグ・紐づけを 1 件ずつ）
	const d2 = richData(); delete d2.notes[d2.bookmarks[0]]; delete d2.customNames[d2.bookmarks[0]]; d2.bookmarks.shift();
	assert.equal(detectSuspiciousShrink(before, measureManagerData(d2)), null);
	// タスクログが大半を占めるファイルで全消去
	const withLogs = richData();
	withLogs.taskLogs = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, summary: 'x'.repeat(400), status: 'completed', createdAt: 0 }));
	const cleared = { ...withLogs, taskLogs: [] };
	assert.equal(detectSuspiciousShrink(measureManagerData(withLogs), measureManagerData(cleared)), null);
	// データが少ないうちは作動しない（2 件 → 0 件）
	assert.equal(detectSuspiciousShrink(measureManagerData({ bookmarks: ['a', 'b'] }), measureManagerData({ bookmarks: [] })), null);
});

test('DS8 縮小検知（結合）: 既存データを大きく減らす書き込みは止まり、ファイルは変わらない。allowShrink なら通る', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile, lines } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const beforeRaw = fs.readFileSync(dataFile, 'utf-8');

	await assert.rejects(
		() => ds.mutateData('test-wipe', (d) => { d.bookmarks = []; d.notes = {}; }),
		(err) => err.name === 'ShrinkGuardError' && /bookmarks が 30 件 → 0 件/.test(err.reason),
	);
	assert.equal(fs.readFileSync(dataFile, 'utf-8'), beforeRaw, 'ファイルが変更されていない');
	assert.ok(lines.some((l) => l.includes('[shrink-guard]')), 'Output に記録される');
	const guardLog = path.join(tmpHome, '.claude', 'session-manager.guard.log');
	assert.ok(await waitFor(() => fs.existsSync(guardLog) && fs.readFileSync(guardLog, 'utf-8').includes('shrink-guard')), 'エラーログに記録される');

	await ds.mutateData('test-intended', (d) => { d.bookmarks = []; }, { allowShrink: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf-8')).bookmarks, []);
});

// ── 変更なしなら書かない ─────────────────────────────────────────────────────

test('DS9 値が変わらない更新（起動時の setHookSetting 等）はファイルに書き込まない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const before = fs.statSync(dataFile).mtimeMs;
	await sleep(30);

	await ds.setHookSetting('desktopNotification', false); // 既に false
	await ds.migrateAgentsToAgentSessions(); // agents[] なし
	await ds.cleanupSessionData('存在しないセッション');

	assert.equal(fs.statSync(dataFile).mtimeMs, before, '更新日時が変わっていない');
	assert.ok(!listClaudeDir(tmpHome).some((n) => n.includes('.bak-')), '書き込みが無いのでバックアップも作られない');
});

// ── アトミック書き込み ───────────────────────────────────────────────────────

test('DS10 アトミック書き込み: 一時ファイルを残さず置き換え、書き込み中も読み手は常に完全な JSON を読める', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());

	let reads = 0;
	let bad = 0;
	let stop = false;
	const reader = (async () => {
		while (!stop) {
			try { JSON.parse(fs.readFileSync(dataFile, 'utf-8')); } catch { bad++; }
			reads++;
			await sleep(0);
		}
	})();
	for (let i = 0; i < 40; i++) {
		await ds.setNote(`note-${i}`, '本文'.repeat(50));
	}
	stop = true;
	await reader;

	assert.equal(bad, 0, `途中の内容を読んだ回数（${reads} 回中）`);
	const names = listClaudeDir(tmpHome);
	assert.ok(!names.some((n) => n.includes('.tmp-')), `一時ファイルが残っていない: ${names}`);
	assert.equal(Object.keys(JSON.parse(fs.readFileSync(dataFile, 'utf-8')).notes).length, 80);
});

test('DS11 writeFileAtomic 単体: 新規作成・上書きとも内容が正しく、一時ファイルが残らない', async () => {
	const { writeFileAtomic } = loadSafety();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-atomic-'));
	const file = path.join(dir, 'a.json');
	await writeFileAtomic(file, '{"v":1}');
	await writeFileAtomic(file, '{"v":2}');
	assert.equal(fs.readFileSync(file, 'utf-8'), '{"v":2}');
	assert.deepEqual(fs.readdirSync(dir), ['a.json']);
});

// ── 日次バックアップ ─────────────────────────────────────────────────────────

test('DS12 日次バックアップ: その日最初の書き込みで変更前の内容を .bak-YYYYMMDD に残し、同じ日は上書きしない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	const { formatLocalYmd } = loadSafety();
	writeJson(dataFile, richData());
	const originalRaw = fs.readFileSync(dataFile, 'utf-8');

	await ds.addBookmark('sess-1');
	await ds.addBookmark('sess-2');

	const backup = `${dataFile}.bak-${formatLocalYmd(new Date())}`;
	assert.ok(fs.existsSync(backup), 'バックアップが作られる');
	assert.equal(fs.readFileSync(backup, 'utf-8'), originalRaw, 'その日最初の変更前の内容');
	assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf-8')).bookmarks.length, 32);
});

test('DS13 日次バックアップの世代管理: 自動バックアップだけを 7 世代に減らし、手動バックアップには触れない', async () => {
	const { ensureDailyBackup, isDailyBackupName } = loadSafety();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-bak-'));
	const file = path.join(dir, 'session-manager.json');
	fs.writeFileSync(file, '{}');
	const manual = [
		'session-manager.json.bak-20261001-155004-forest-bind-d8c17163',
		'session-manager.json.bak-20261119-before-restore',
		'session-manager.json.bak.1778637191',
		'session-manager.json.bak-1778637191',
		'session-manager.json.backup-20260509-pre-oshaberi-nano',
	];
	for (const m of manual) { fs.writeFileSync(path.join(dir, m), 'manual'); }
	const oldDaily = ['20261101', '20261102', '20261103', '20261104', '20261105', '20261106', '20261107', '20261108', '20261109'];
	for (const d of oldDaily) { fs.writeFileSync(path.join(dir, `session-manager.json.bak-${d}`), d); }

	const res = await ensureDailyBackup(file, '{"today":true}', { now: new Date(2026, 10, 19, 5, 3), keep: 7 });

	assert.equal(path.basename(res.created), 'session-manager.json.bak-20261119');
	const daily = fs.readdirSync(dir).filter((n) => isDailyBackupName(n, 'session-manager.json')).sort();
	assert.deepEqual(daily, ['20261104', '20261105', '20261106', '20261107', '20261108', '20261109', '20261119'].map((d) => `session-manager.json.bak-${d}`));
	for (const m of manual) { assert.ok(fs.existsSync(path.join(dir, m)), `手動バックアップが残る: ${m}`); }
	assert.equal(res.removed.length, 3);

	// 同じ日の 2 回目は作らない
	const again = await ensureDailyBackup(file, '{"second":true}', { now: new Date(2026, 10, 19, 23, 0), keep: 7 });
	assert.equal(again.created, null);
	assert.equal(fs.readFileSync(path.join(dir, 'session-manager.json.bak-20261119'), 'utf-8'), '{"today":true}');
});

// ── プロセス間ロック ─────────────────────────────────────────────────────────

async function deadPid() {
	const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
	const pid = child.pid;
	await new Promise((r) => child.on('exit', r));
	return pid;
}

test('DS14 持ち主が終了済みのロック（stale）は回収して保存できる', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const pid = await deadPid();
	fs.writeFileSync(`${dataFile}.lock`, JSON.stringify({ pid, createdAt: new Date().toISOString(), host: os.hostname() }));

	await ds.addBookmark('sess-after-stale');

	assert.ok(JSON.parse(fs.readFileSync(dataFile, 'utf-8')).bookmarks.includes('sess-after-stale'));
	assert.equal(fs.existsSync(`${dataFile}.lock`), false);
});

test('DS15 古すぎるロック（持ち主が生きていても staleMs 超え）は回収する', async () => {
	const { withFileLock } = loadSafety();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-lock-'));
	const lock = path.join(dir, 'x.lock');
	fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: new Date(Date.now() - 60000).toISOString(), host: os.hostname() }));
	const v = await withFileLock(lock, async () => 42, { timeoutMs: 1000, staleMs: 15000 });
	assert.equal(v, 42);
	assert.equal(fs.existsSync(lock), false);
});

test('DS16 生きているロックは解放まで待ち、時間切れなら FileLockTimeoutError（保存しない）', async () => {
	const { withFileLock } = loadSafety();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-lock-'));
	const lock = path.join(dir, 'x.lock');
	const live = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), host: os.hostname(), token: 'other' });

	// 解放まで待つ
	fs.writeFileSync(lock, live);
	setTimeout(() => fs.unlinkSync(lock), 200);
	const t0 = Date.now();
	await withFileLock(lock, async () => undefined, { timeoutMs: 3000 });
	assert.ok(Date.now() - t0 >= 150, '解放されるまで待った');

	// 作成直後で中身がまだ空のロックも「生きている」扱い（消さない）
	fs.writeFileSync(lock, '');
	let ran = false;
	await assert.rejects(
		() => withFileLock(lock, async () => { ran = true; }, { timeoutMs: 200 }),
		{ name: 'FileLockTimeoutError' },
	);
	assert.equal(ran, false);
	assert.ok(fs.existsSync(lock), '他者のロックは消さない');
});

test('DS17 同じプロセス内の同時変更（20 件並列）でも取りこぼさない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());

	await Promise.all(Array.from({ length: 20 }, (_, i) => ds.addBookmark(`par-${i}`)));

	const data = JSON.parse(fs.readFileSync(dataFile, 'utf-8'));
	for (let i = 0; i < 20; i++) { assert.ok(data.bookmarks.includes(`par-${i}`), `par-${i}`); }
	assert.equal(data.bookmarks.length, 50);
});

test('DS18 別プロセス（VS Code の別ウィンドウ相当）2 つが同時に書いても取りこぼさない', async () => {
	const tmpHome = setupTmpHome();
	isolateHome(tmpHome);
	const dataFile = path.join(tmpHome, '.claude', 'session-manager.json');
	writeJson(dataFile, richData());

	const workerCode = `
		const os = require('os'); const path = require('path'); const Module = require('module');
		if (path.resolve(os.homedir()) !== path.resolve(process.env.CSM_TEST_HOME)) { process.exit(2); }
		const orig = Module._load.bind(Module);
		Module._load = (r, p, m) => r === 'vscode' ? { workspace: { workspaceFolders: [], getConfiguration: () => ({ get: () => '' }) } } : orig(r, p, m);
		const ds = require(process.env.CSM_OUT + '/models/dataStore');
		if (!path.resolve(ds.getDataFilePath()).startsWith(path.resolve(process.env.CSM_TEST_HOME))) { process.exit(3); }
		(async () => {
			for (let i = 0; i < 15; i++) { await ds.addBookmark(process.env.CSM_PREFIX + i); }
		})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
	`;
	const run = (prefix) => new Promise((resolve) => {
		const child = spawn(process.execPath, ['-e', workerCode], {
			env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, CSM_TEST_HOME: tmpHome, CSM_OUT: OUT_DIR, CSM_PREFIX: prefix },
			stdio: ['ignore', 'ignore', 'pipe'],
		});
		let err = '';
		child.stderr.on('data', (d) => { err += d; });
		child.on('exit', (code) => resolve({ code, err }));
	});

	const [a, b] = await Promise.all([run('win1-'), run('win2-')]);
	assert.equal(a.code, 0, a.err);
	assert.equal(b.code, 0, b.err);

	const data = JSON.parse(fs.readFileSync(dataFile, 'utf-8'));
	for (let i = 0; i < 15; i++) {
		assert.ok(data.bookmarks.includes(`win1-${i}`), `win1-${i}`);
		assert.ok(data.bookmarks.includes(`win2-${i}`), `win2-${i}`);
	}
	assert.equal(data.bookmarks.length, 60);
	assert.equal(Object.keys(data.notes).length, 40, '既存のメモが残る');
	assert.equal(fs.existsSync(`${dataFile}.lock`), false);
});

// ── setAgentSession（事故で古い紐づけが書かれた経路） ────────────────────────

test('DS19 setAgentSession: 既存の紐づけと sessionMode はロック内で読み直した値で守られる', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	const data = richData();
	data.agentSessions.US24 = { sessionId: '23987cee-0000-0000-0000-000000000000', sessionMode: 'fixed' };
	writeJson(dataFile, data);

	const linked = await ds.setAgentSession('US24', '15be3840-0000-0000-0000-000000000000');

	assert.equal(linked, false, '既に紐づいているので上書きしない');
	const saved = JSON.parse(fs.readFileSync(dataFile, 'utf-8')).agentSessions.US24;
	assert.deepEqual(saved, { sessionId: '23987cee-0000-0000-0000-000000000000', sessionMode: 'fixed' });

	// 未紐づけ（空）なら紐づけ、sessionMode は既存を引き継ぐ
	await ds.mutateData('t', (d) => { d.agentSessions.US24 = { sessionId: '', sessionMode: 'fixed' }; });
	assert.equal(await ds.setAgentSession('US24', 'new-sid'), true);
	assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf-8')).agentSessions.US24, { sessionId: 'new-sid', sessionMode: 'fixed' });
});

// ── Stop フック（templates/csm-session-summary.js） ──────────────────────────

function loadSummaryHook(tmpHome) {
	isolateHome(tmpHome);
	clearOutCache();
	const hook = require(TEMPLATE_SUMMARY);
	if (!path.resolve(hook.DATA_FILE).startsWith(path.resolve(tmpHome) + path.sep)) {
		throw new Error(`FATAL: フックのパスが一時ホーム外 (${hook.DATA_FILE})`);
	}
	return hook;
}

test('DS20 Stop フック: 拡張と同じロックファイルを使い、読めないファイルは例外・無ければ null', () => {
	const tmpHome = setupTmpHome();
	const hook = loadSummaryHook(tmpHome);
	const { ds } = loadFresh(tmpHome);
	assert.equal(path.resolve(hook.LOCK_FILE), path.resolve(`${ds.getDataFilePath()}.lock`), 'ロックファイルが共通');

	assert.equal(hook.readDataStrictSync(), null, 'ENOENT → null（書かない）');
	fs.writeFileSync(hook.DATA_FILE, '{"notes": {', 'utf-8');
	assert.throws(() => hook.readDataStrictSync(), /読み込めません/);
	fs.writeFileSync(hook.DATA_FILE, '', 'utf-8');
	assert.throws(() => hook.readDataStrictSync(), /EEMPTY/);
});

test('DS21 Stop フック: アトミック書き込み・stale ロック回収・縮小チェック', async () => {
	const tmpHome = setupTmpHome();
	const hook = loadSummaryHook(tmpHome);
	writeJson(hook.DATA_FILE, richData());

	hook.writeFileAtomicSync(hook.DATA_FILE, JSON.stringify({ ...richData(), extra: 1 }));
	assert.equal(JSON.parse(fs.readFileSync(hook.DATA_FILE, 'utf-8')).extra, 1);
	assert.ok(!listClaudeDir(tmpHome).some((n) => n.includes('.tmp-')));

	const pid = await deadPid();
	fs.writeFileSync(hook.LOCK_FILE, JSON.stringify({ pid, createdAt: new Date().toISOString() }));
	const token = hook.acquireLockSync(hook.LOCK_FILE);
	assert.ok(token, '終了済みプロセスのロックは回収して取得できる');
	hook.releaseLock(hook.LOCK_FILE, 'other-token');
	assert.ok(fs.existsSync(hook.LOCK_FILE), '他人のトークンでは消さない');
	hook.releaseLock(hook.LOCK_FILE, token);
	assert.equal(fs.existsSync(hook.LOCK_FILE), false);

	const before = hook.shapeOf(richData());
	assert.deepEqual(hook.findShrunkSections(before, hook.shapeOf({ ...richData(), bookmarks: [] })), ['bookmarks']);
	const added = richData(); added.notes['new'] = 'x';
	assert.deepEqual(hook.findShrunkSections(before, hook.shapeOf(added)), []);
});

test('DS22 Stop フックが拡張のロック保持中は待つ（同じロックで排他される）', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const safety = loadSafety();

	// 拡張側がロックを持っている間に、別プロセスのフックがロックを取ろうとする
	const hookCode = `
		const path = require('path'); const os = require('os');
		if (path.resolve(os.homedir()) !== path.resolve(process.env.CSM_TEST_HOME)) { process.exit(2); }
		const hook = require(process.env.CSM_HOOK);
		const t0 = Date.now();
		const token = hook.acquireLockSync(hook.LOCK_FILE);
		if (!token) { process.exit(4); }
		hook.releaseLock(hook.LOCK_FILE, token);
		process.stdout.write(String(Date.now() - t0));
	`;
	let out = '';
	let exited;
	await safety.withFileLock(`${dataFile}.lock`, async () => {
		const child = spawn(process.execPath, ['-e', hookCode], {
			env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, CSM_TEST_HOME: tmpHome, CSM_HOOK: TEMPLATE_SUMMARY },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		child.stdout.on('data', (d) => { out += d; });
		exited = new Promise((r) => child.on('exit', r));
		await sleep(400); // この間フックは待たされる。withFileLock を抜けるとロックが外れ、フックが取得する
	});
	const code = await exited;
	assert.equal(code, 0);
	const waited = Number(out);
	assert.ok(waited >= 250, `フックはロック解放まで待った（${waited}ms）`);
	assert.ok(await ds.isDataReadable());
});

// ── レビュー指摘への対応（v0.6.7） ───────────────────────────────────────────

test('DS23 古いロックを複数が同時に回収しようとしても、同時に 2 者がロックを持たない（.reclaim ガード）', async () => {
	const { withFileLock } = loadSafety();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-lock-'));
	const lock = path.join(dir, 'x.lock');
	const pid = await deadPid();
	for (let round = 0; round < 5; round++) {
		fs.writeFileSync(lock, JSON.stringify({ pid, createdAt: new Date().toISOString(), host: os.hostname() }));
		let active = 0;
		let maxActive = 0;
		await Promise.all(Array.from({ length: 8 }, () => withFileLock(lock, async () => {
			active++;
			maxActive = Math.max(maxActive, active);
			await sleep(10);
			active--;
		}, { timeoutMs: 5000, pollMs: 5 })));
		assert.equal(maxActive, 1, `round ${round}: 同時保持数`);
		assert.equal(fs.existsSync(lock), false);
		assert.equal(fs.existsSync(`${lock}.reclaim`), false, '回収ガードが残らない');
	}
});

test('DS24 mutator がその場で配列を空にしても（in-place）縮小検知が働く', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const beforeRaw = fs.readFileSync(dataFile, 'utf-8');

	await assert.rejects(() => ds.mutateData('inplace', (d) => {
		d.bookmarks.length = 0;
		for (const k of Object.keys(d.notes)) { delete d.notes[k]; }
	}), { name: 'ShrinkGuardError' });
	assert.equal(fs.readFileSync(dataFile, 'utf-8'), beforeRaw);
});

test('DS25 縮小検知の誤検知がない: 大きな旧形式 agents[] の移行・そのセッション専用タグ 3 つのセッション削除', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	const legacy = {
		bookmarks: ['s1'], tags: {}, customNames: {}, notes: {},
		agents: Array.from({ length: 40 }, (_, i) => ({ name: `old-${i}`, role: 'x'.repeat(300), sessionId: i < 2 ? `sid-${i}` : '' })),
	};
	writeJson(dataFile, legacy);
	assert.equal(await ds.migrateAgentsToAgentSessions(), true);
	const migrated = JSON.parse(fs.readFileSync(dataFile, 'utf-8'));
	assert.equal(migrated.agents, undefined);
	assert.deepEqual(Object.keys(migrated.agentSessions).sort(), ['old-0', 'old-1']);

	writeJson(dataFile, { bookmarks: ['only'], tags: { a: ['only'], b: ['only'], c: ['only'] }, customNames: {}, notes: { only: 'm' } });
	await ds.cleanupSessionData('only');
	const cleaned = JSON.parse(fs.readFileSync(dataFile, 'utf-8'));
	assert.deepEqual(cleaned.tags, {});
	assert.deepEqual(cleaned.bookmarks, []);
});

test('DS26 旧版フックのロック（.summary.lock）が取られている間は、拡張も書き込みを待つ', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const legacyLock = `${dataFile}.summary.lock`;
	// 旧版フックの形式（pid と createdAt のみ）
	fs.writeFileSync(legacyLock, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
	setTimeout(() => fs.unlinkSync(legacyLock), 300);

	const t0 = Date.now();
	await ds.addBookmark('after-legacy');
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 250, `旧版フックの書き込みが終わるまで待った（${elapsed}ms）`);
	assert.ok(JSON.parse(fs.readFileSync(dataFile, 'utf-8')).bookmarks.includes('after-legacy'));
	assert.equal(fs.existsSync(legacyLock), false, '拡張が取った互換ロックも解放されている');
});

test('DS27 直近の日次バックアップより大きく減っていたら警告し、古いバックアップを消さない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile, notified, lines } = loadFresh(tmpHome);
	const rich = JSON.stringify(richData(), null, '\t');
	const olds = ['20261101', '20261102', '20261103', '20261104', '20261105', '20261106', '20261107', '20261108', '20261109'];
	for (const d of olds) { fs.writeFileSync(`${dataFile}.bak-${d}`, rich); }
	// 事故後の 999 バイト相当の状態（読めるが中身が消えている）
	writeJson(dataFile, {
		bookmarks: [], tags: {}, customNames: {}, notes: {},
		hookSettings: { desktopNotification: false },
		agentSessions: { US24: { sessionId: 'x' } },
	});

	await ds.addBookmark('first-after-incident');

	assert.ok(notified.some((m) => /直近のバックアップより大きく減っています/.test(m)), notified.join('\n'));
	assert.ok(lines.some((l) => l.includes('bak-20261109')), 'どのバックアップと比べたか分かる');
	for (const d of olds) { assert.ok(fs.existsSync(`${dataFile}.bak-${d}`), `残っている: ${d}`); }
});

test('DS28 非同期の mutator は拒否し、書き込まない', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const beforeRaw = fs.readFileSync(dataFile, 'utf-8');
	await assert.rejects(() => ds.mutateData('async', async (d) => { d.bookmarks.push('x'); }), /同期関数/);
	assert.equal(fs.readFileSync(dataFile, 'utf-8'), beforeRaw);
});

test('DS29 ファイルが無いのにバックアップが残っているときは、新規作成しつつ警告する', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile, notified } = loadFresh(tmpHome);
	fs.writeFileSync(`${dataFile}.bak-20261118`, JSON.stringify(richData()));

	await ds.addBookmark('fresh');

	assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf-8')).bookmarks, ['fresh']);
	assert.ok(notified.some((m) => /見つからないため新規作成/.test(m) && /bak-20261118/.test(m)), notified.join('\n'));
});

test('DS30 旧版の session-summary.js を検出する（v0.6.7 テンプレートは対象外）', async () => {
	const tmpHome = setupTmpHome();
	const { ds } = loadFresh(tmpHome);
	const csmDir = path.join(tmpHome, '.claude', 'scripts', 'csm');
	fs.mkdirSync(csmDir, { recursive: true });
	const installed = path.join(csmDir, 'session-summary.js');

	assert.deepEqual(await ds.findLegacySummaryHooks(), [], '無ければ何もしない');
	fs.writeFileSync(installed, '#!/usr/bin/env node\n/**\n * CSM session-summary.js — Stop フック用スクリプト\n */\n');
	assert.deepEqual(await ds.findLegacySummaryHooks(), [installed], '版数の無い旧版を検出');
	fs.copyFileSync(TEMPLATE_SUMMARY, installed);
	assert.deepEqual(await ds.findLegacySummaryHooks(), [], 'v0.6.7 テンプレートなら対象外');
});

test('DS31 ロック保持中に他者へ移っていたら stillHeld() が false になる（書き込み前の所有確認）', async () => {
	const { withFileLock } = loadSafety();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-lock-'));
	const lock = path.join(dir, 'x.lock');
	await withFileLock(lock, async (handle) => {
		assert.equal(await handle.stillHeld(), true);
		fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), token: 'someone-else' }));
		assert.equal(await handle.stillHeld(), false);
	});
	assert.ok(fs.existsSync(lock), '他者のロックは解放時に消さない');
});

test('DS32 異常終了で残った古い一時ファイルは最初の書き込み時に片付け、新しいものは残す', async () => {
	const tmpHome = setupTmpHome();
	const { ds, dataFile } = loadFresh(tmpHome);
	writeJson(dataFile, richData());
	const oldTmp = `${dataFile}.tmp-1234-1-old`;
	const freshTmp = `${dataFile}.tmp-5678-2-fresh`;
	fs.writeFileSync(oldTmp, '{');
	fs.writeFileSync(freshTmp, '{');
	const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
	fs.utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);

	await ds.addBookmark('x');

	assert.equal(fs.existsSync(oldTmp), false, '古い一時ファイルは片付ける');
	assert.equal(fs.existsSync(freshTmp), true, '書き込み中かもしれない新しい一時ファイルは残す');
});

test('DS33 Stop フック: 拡張と同じ構造チェック（bookmarks がオブジェクト等は読めない扱い）', () => {
	const tmpHome = setupTmpHome();
	const hook = loadSummaryHook(tmpHome);
	assert.equal(hook.validateManagerData({ bookmarks: [], notes: {} }), null);
	assert.match(hook.validateManagerData({ bookmarks: {} }), /bookmarks/);
	assert.match(hook.validateManagerData({ notes: [] }), /notes/);
	fs.writeFileSync(hook.DATA_FILE, JSON.stringify({ bookmarks: { a: 1 } }), 'utf-8');
	assert.throws(() => hook.readDataStrictSync(), /EINVALID/);
});
