/**
 * v0.6.8 Claude Code 2.1.329〜2.1.333 追従のユニットテスト
 *
 *   S. 同名エージェント定義の食い違い（2.1.330 の話題・プロジェクト側優先）
 *   H. PreSkillShellCommand（2.1.332）: CSM のフック登録が書き込まない・利用者の定義を消さない
 *   U. 中継 isSynthetic（2.1.332）と発言の無いセッション（2.1.330）
 *   W. エージェント定義の書き出し（2.1.333）: LF のみ・YAML として安全な引用
 *
 * ⚠️ 実 ~/.claude を絶対に触らない: HOME と USERPROFILE を一時フォルダに向け、os.homedir() が一致しなければ即中断。
 *
 * 実行: npm run compile && node --test test/unit/cc-2.1.333-compat.test.js
 */

'use strict';

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const REPO = path.resolve(__dirname, '..', '..');
const OUT = path.join(REPO, 'out');

// 実ホーム（差し替え前に控える。読み取りのみ）
const REAL_HOME = path.resolve(os.homedir());
const TEST_MARKER = 'csm-v068-test-marker';
after(() => {
	// 実 ~/.claude/agents にテスト用の定義が紛れ込んでいないこと
	const realAgents = path.join(REAL_HOME, '.claude', 'agents');
	if (fs.existsSync(realAgents)) {
		for (const f of fs.readdirSync(realAgents)) {
			assert.ok(!f.includes(TEST_MARKER), `実 ~/.claude/agents にテストのファイルがある: ${f}`);
		}
	}
});

// ── vscode モック ───────────────────────────────────────────────────────────
const vscodeMock = {
	workspace: {
		workspaceFolders: [],
		getConfiguration: () => ({ get: (_k, def) => def }),
	},
	window: { createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }) },
	OutputChannel: class { appendLine() {} },
};
const origLoad = Module._load.bind(Module);
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') { return vscodeMock; }
	return origLoad(request, parent, isMain);
};

function setupTmpHome() {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-v068-'));
	fs.mkdirSync(path.join(tmpHome, '.claude', 'agents'), { recursive: true });
	return tmpHome;
}

function isolate(tmpHome) {
	process.env.HOME = tmpHome;
	process.env.USERPROFILE = tmpHome;
	if (path.resolve(os.homedir()) !== path.resolve(tmpHome)) {
		throw new Error(`FATAL: home isolation failed (os.homedir()=${os.homedir()}) — 実 ~/.claude 保護のため中断`);
	}
	for (const key of Object.keys(require.cache)) {
		if (key.startsWith(OUT)) { delete require.cache[key]; }
	}
}

const load = (rel) => require(path.join(OUT, rel));
const silent = { appendLine() {} };

// ════════════════════════════════════════════════════════════════════════════
// S. 同名エージェント定義
// ════════════════════════════════════════════════════════════════════════════

test('S1 実行時の定義: リポジトリ内は cwd からルートまで探し、無ければユーザー側', () => {
	const shadow = load('agents/agentDefinitionShadow');
	const home = '/h';
	const files = new Set([
		'/repo/.git',
		'/repo/.claude/agents/a.md',
		'/repo/sub/.claude/agents/a.md',
		'/x/.claude/agents/b.md', // リポジトリの外（ルートより上）
		'/h/.claude/agents/b.md',
		'/h/.claude/agents/c.md',
	].map((p) => path.resolve(p)));
	const exists = (p) => files.has(path.resolve(p));

	// cwd に近い方が勝つ
	assert.equal(shadow.resolveRuntimeDefinition('a', '/repo/sub', home, exists).filePath, path.resolve('/repo/sub/.claude/agents/a.md'));
	assert.equal(shadow.resolveRuntimeDefinition('a', '/repo', home, exists).source, 'project');
	// /x/repo2 のようにリポジトリのルートで止まる → /x/.claude/agents は見ない
	files.add(path.resolve('/x/repo2/.git'));
	const b = shadow.resolveRuntimeDefinition('b', '/x/repo2', home, exists);
	assert.equal(b.source, 'user', 'リポジトリのルートより上のプロジェクト側は使われない');
	// リポジトリの外では祖先をたどる
	assert.equal(shadow.resolveRuntimeDefinition('b', '/x/plain/dir', home, exists).filePath, path.resolve('/x/.claude/agents/b.md'));
	assert.equal(shadow.resolveRuntimeDefinition('zzz', '/x/plain', home, exists), null);
	// ホームの .claude/agents はプロジェクト側として数えない
	assert.ok(!shadow.projectAgentDirsFor('/h/work', home, exists).some((d) => shadow.samePath(d, '/h/.claude/agents')));
});

test('S2 警告文: 実行時に別のファイルが使われるとき・表示中が使われるとき・cwd 不明のとき', () => {
	const shadow = load('agents/agentDefinitionShadow');
	const displayed = 'c:/xampp/.claude/agents/ponta.md';
	const user = 'C:/Users/u/.claude/agents/ponta.md';

	assert.equal(shadow.buildDefinitionWarning({ displayedPath: displayed, otherPaths: [], runtime: { filePath: displayed, source: 'project' }, runtimeCwd: 'c:/xampp' }), null, '重複なし・実行時も同じなら警告なし');

	const differs = shadow.buildDefinitionWarning({ displayedPath: displayed, otherPaths: [user], runtime: { filePath: user, source: 'user' }, runtimeCwd: 'C:/xampp/Project/oshaberi-nano', cwdSource: 'session' });
	assert.equal(differs.notUsedAtRuntime, true);
	assert.match(differs.message, /ユーザー側/);
	assert.match(differs.message, /編集しても実行時には効きません/);

	const same = shadow.buildDefinitionWarning({ displayedPath: displayed, otherPaths: [user], runtime: { filePath: 'C:\\xampp\\.claude\\agents\\ponta.md', source: 'project' }, runtimeCwd: 'c:/xampp', cwdSource: 'session' });
	assert.equal(same.notUsedAtRuntime, false, '大文字小文字・区切り文字の違いは同じファイル');
	assert.match(same.message, /実行時（cwd: `c:\/xampp`）はプロジェクト側/);

	const unknown = shadow.buildDefinitionWarning({ displayedPath: displayed, otherPaths: [user], runtime: null });
	assert.match(unknown.message, /プロジェクト側.*優先/);
});

test('S3 一覧の読み込みで同名の別定義を duplicatePaths に残し、警告はセッション cwd で判定する', async () => {
	const home = setupTmpHome();
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-v068-ws-'));
	fs.mkdirSync(path.join(ws, '.claude', 'agents'), { recursive: true });
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-v068-repo-'));
	fs.mkdirSync(path.join(repo, '.git'));
	const name = `${TEST_MARKER}-a`;
	fs.writeFileSync(path.join(home, '.claude', 'agents', `${name}.md`), `---\nname: "${name}"\nmodel: opus\n---\nユーザー側\n`);
	fs.writeFileSync(path.join(ws, '.claude', 'agents', `${name}.md`), `---\nname: "${name}"\nmodel: sonnet\n---\nプロジェクト側\n`);

	isolate(home);
	vscodeMock.workspace.workspaceFolders = [{ uri: { fsPath: ws } }];
	try {
		const afm = load('agents/agentFileManager');
		const warnings = load('agents/agentDefinitionWarnings');
		const agents = await afm.getAllAgentsAsConfig();
		const a = agents.find((x) => x.name === name);
		assert.equal(path.resolve(a.ruleFile), path.resolve(ws, '.claude', 'agents', `${name}.md`), 'プロジェクト側を表示');
		assert.deepEqual(a.duplicateRuleFiles.map((p) => path.resolve(p)), [path.resolve(home, '.claude', 'agents', `${name}.md`)]);

		// 紐づけセッションの cwd がリポジトリ（.claude/agents 無し）→ 実行時はユーザー側 → 表示中は使われない
		const w1 = await warnings.getDefinitionWarning({ ...a, sessionId: 'sid-1' }, async () => repo, home);
		assert.equal(w1.notUsedAtRuntime, true);
		// cwd がワークスペース → 表示中のプロジェクト側が使われる
		warnings.clearDefinitionWarningCache();
		const w2 = await warnings.getDefinitionWarning({ ...a, sessionId: 'sid-2' }, async () => ws, home);
		assert.equal(w2.notUsedAtRuntime, false);
		// 紐づけが無ければ workDir で判定
		const w3 = await warnings.getDefinitionWarning({ ...a, sessionId: '', workDir: repo }, async () => undefined, home);
		assert.equal(w3.notUsedAtRuntime, true);
		assert.match(w3.message, /作業フォルダから推定/);
		// 重複が無ければ null
		assert.equal(await warnings.getDefinitionWarning({ ...a, duplicateRuleFiles: [] }, async () => ws, home), null);
	} finally {
		vscodeMock.workspace.workspaceFolders = [];
	}
});

// ════════════════════════════════════════════════════════════════════════════
// H. PreSkillShellCommand
// ════════════════════════════════════════════════════════════════════════════

test('H1 CSM のフック登録は PreSkillShellCommand を書き込まず、利用者が書いた定義も消さない', async () => {
	const home = setupTmpHome();
	isolate(home);
	const settingsPath = path.join(home, '.claude', 'settings.json');
	const userDefined = { matcher: '*', hooks: [{ type: 'command', command: 'node my-skill-guard.js' }] };
	fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreSkillShellCommand: [userDefined] } }, null, 2));

	const hookService = load('services/hookService');
	await hookService.ensureSessionAgentInjectHook(REPO, silent);
	await hookService.ensurePreCompactHook(REPO, silent);
	await hookService.ensurePreCompactSummaryHook(REPO, silent);
	await hookService.ensureSessionStopHook(REPO, silent);
	await hookService.ensureRecapCaptureHook(REPO, silent);
	await hookService.ensureGovernanceHook(REPO, silent);
	await hookService.ensureInjectionDetectHook(REPO, silent);
	await hookService.ensureSubagentHooks(silent);
	await hookService.migrateHooksToExecForm(silent);
	await hookService.healForeignOsHookPaths(silent);

	const after1 = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
	assert.deepEqual(after1.hooks.PreSkillShellCommand, [userDefined], '利用者の PreSkillShellCommand はそのまま');
	assert.ok(Object.keys(after1.hooks).length > 1, 'CSM のフックは登録されている（テストが空振りしていない）');
	for (const [event, entries] of Object.entries(after1.hooks)) {
		if (event === 'PreSkillShellCommand') { continue; }
		assert.ok(!JSON.stringify(entries).includes('PreSkillShellCommand'), `${event} に紛れ込んでいない`);
	}

	// CSM フックの一括除去でも利用者の定義は残る
	await hookService.removeAllCsmHooks(silent);
	const after2 = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
	assert.deepEqual(after2.hooks.PreSkillShellCommand, [userDefined]);
});

test('H2 拡張の出力・テンプレートに PreSkillShellCommand を登録するコードが無い', () => {
	const hits = [];
	const walk = (dir) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) { walk(p); } else if (/\.(js|ts|py|sh|md)$/.test(e.name) && fs.readFileSync(p, 'utf-8').includes('PreSkillShellCommand')) { hits.push(p); }
		}
	};
	walk(path.join(REPO, 'src'));
	walk(path.join(REPO, 'templates'));
	assert.deepEqual(hits, [], 'CSM は 2.1.331 以前で起動ダイアログが出るこのイベント名を書かない');
});

// ════════════════════════════════════════════════════════════════════════════
// U. 発言の判定
// ════════════════════════════════════════════════════════════════════════════

test('U1 user 行の分類: 発言・中継・isMeta・引数なしコマンド・ローカル出力・通知・IDE 付帯情報', () => {
	const u = load('utils/userUtterance');
	const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });

	assert.equal(u.classifyUserEntry(user('こんにちは')).kind, 'utterance');
	assert.equal(u.classifyUserEntry(user('中継', { isSynthetic: true })).kind, 'synthetic', 'トップレベルの isSynthetic');
	assert.equal(u.classifyUserEntry({ type: 'user', message: { role: 'user', content: 'x', isSynthetic: true } }).kind, 'synthetic', 'message 内の isSynthetic');
	assert.equal(u.classifyUserEntry(user('# スキル展開', { isMeta: true })).kind, 'meta');
	assert.equal(u.classifyUserEntry(user('要約', { isCompactSummary: true })).kind, 'compact-summary');
	assert.equal(u.classifyUserEntry(user([{ type: 'tool_result', content: 'ok' }])).kind, 'tool-result');
	assert.equal(u.classifyUserEntry(user('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>')).kind, 'command', '/model だけ');
	const withArgs = u.classifyUserEntry(user('<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>5m 確認</command-args>'));
	assert.deepEqual(withArgs, { kind: 'utterance', text: '/loop 5m 確認' }, '引数つきコマンドは発言');
	assert.equal(u.classifyUserEntry(user('<local-command-stdout>Set model</local-command-stdout>')).kind, 'local-command');
	assert.equal(u.classifyUserEntry(user('<task-notification>\n<task-id>x</task-id>')).kind, 'notification');
	assert.equal(u.classifyUserEntry(user([{ type: 'text', text: '<ide_opened_file>The user opened a.md</ide_opened_file>' }])).kind, 'empty', 'IDE の付帯情報だけ');
	assert.deepEqual(u.classifyUserEntry(user([{ type: 'text', text: '<ide_opened_file>a.md</ide_opened_file>' }, { type: 'text', text: '直して' }])), { kind: 'utterance', text: '直して' });
	assert.equal(u.classifyUserEntry(user('<pasted_content id="x">\nログ\n</pasted_content>')).kind, 'utterance', '貼り付けは発言');
	assert.deepEqual(u.classifyUserEntry(user([{ type: 'image', source: { type: 'base64', data: 'xx' } }])), { kind: 'utterance', text: '[画像]' }, '画像だけ送った場合も発言');
	assert.deepEqual(u.classifyUserEntry(user([{ type: 'document', source: {} }])), { kind: 'utterance', text: '[document]' });
	assert.equal(u.classifyUserEntry({ type: 'assistant' }).kind, 'not-user');
});

test('U4 レビュー対応: cwd が取れなかった結果は成功扱いで覚えない・workDir は ~ を展開し相対パスは使わない', async () => {
	const home = setupTmpHome();
	isolate(home);
	const warnings = load('agents/agentDefinitionWarnings');
	const repo = path.join(home, 'repo');
	fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
	const name = `${TEST_MARKER}-u4`;
	const userFile = path.join(home, '.claude', 'agents', `${name}.md`);
	fs.writeFileSync(userFile, '---\nname: x\n---\n');
	const projectFile = path.join(home, 'elsewhere', '.claude', 'agents', `${name}.md`);
	const agent = { name, ruleFile: projectFile, duplicateRuleFiles: [userFile], sessionId: '' };

	// ~ を展開した workDir（リポジトリ）→ 実行時はユーザー側
	const w1 = await warnings.getDefinitionWarning({ ...agent, workDir: '~/repo' }, async () => undefined, home);
	assert.equal(w1.notUsedAtRuntime, true);
	// 相対パスの workDir はプロセスの cwd 基準になってしまうので使わない（汎用の警告）
	const w2 = await warnings.getDefinitionWarning({ ...agent, workDir: 'relative/dir' }, async () => undefined, home);
	assert.match(w2.message, /起動フォルダで決まり/);

	// セッション cwd: 取れなかった後に取れるようになったら（キャッシュを空にした後）使われる
	warnings.clearDefinitionWarningCache();
	let calls = 0;
	const resolver = async () => { calls++; return calls === 1 ? undefined : repo; };
	await warnings.getDefinitionWarning({ ...agent, sessionId: 'sid-u4' }, resolver, home);
	await warnings.getDefinitionWarning({ ...agent, sessionId: 'sid-u4' }, resolver, home);
	assert.equal(calls, 1, '取れなかった結果は短時間だけ覚える（連続呼び出しで読み直さない）');
	warnings.clearDefinitionWarningCache();
	const w3 = await warnings.getDefinitionWarning({ ...agent, sessionId: 'sid-u4' }, resolver, home);
	assert.equal(calls, 2);
	assert.match(w3.message, /cwd: `[^`]*repo`/);
});

test('U2 発言の有無: 全体を読んだときだけ「無い」と確定し、隠すのは保護対象の無いものだけ', () => {
	const u = load('utils/userUtterance');
	const line = (o) => JSON.stringify(o);
	const cmd = line({ type: 'user', message: { content: '<command-name>/model</command-name>' } });
	const real = line({ type: 'user', message: { content: '実際の依頼' } });
	assert.equal(u.detectUtterance([cmd], true), false);
	assert.equal(u.detectUtterance([cmd], false), undefined, '一部しか読んでいなければ不明');
	assert.equal(u.detectUtterance([cmd, real], false), true);

	const base = { hasUserUtterance: false, isBookmarked: false, hasTag: false, hasCustomName: false, hasNote: false, isAgentBound: false, isLive: false };
	assert.equal(u.shouldHideEmptySession(base), true);
	for (const k of ['isBookmarked', 'hasTag', 'hasCustomName', 'hasNote', 'isAgentBound', 'isLive']) {
		assert.equal(u.shouldHideEmptySession({ ...base, [k]: true }), false, `${k} があれば表示`);
	}
	assert.equal(u.shouldHideEmptySession({ ...base, hasUserUtterance: undefined }), false, '不明は隠さない');
	assert.equal(u.shouldHideEmptySession({ ...base, hasUserUtterance: true }), false);
});

function writeSession(home, project, id, entries) {
	const dir = path.join(home, '.claude', 'projects', project);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${id}.jsonl`);
	fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
	return file;
}

test('U3 会話一覧の読み込み: 発言の有無・最初の発言・中継の印（実ファイル形式）', async () => {
	const home = setupTmpHome();
	const ts = (m) => `2026-12-01T00:0${m}:00.000Z`;
	const base = { cwd: 'c:/w', sessionId: '' };
	writeSession(home, 'c--w', 'empty-model', [
		{ type: 'file-history-snapshot', snapshot: { timestamp: ts(0) } },
		{ ...base, type: 'user', timestamp: ts(1), message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>' } },
		{ ...base, type: 'user', timestamp: ts(2), message: { role: 'user', content: '<local-command-stdout>Set model to opus</local-command-stdout>' } },
	]);
	writeSession(home, 'c--w', 'relay', [
		{ ...base, type: 'queue-operation', operation: 'enqueue', timestamp: ts(0), content: '<task-notification>bg</task-notification>' },
		{ ...base, type: 'user', timestamp: ts(1), isSynthetic: true, uuid: 'u1', message: { role: 'user', content: '中継されたテキスト' } },
		{ ...base, type: 'user', timestamp: ts(2), uuid: 'u2', message: { role: 'user', content: '本人の依頼' } },
		{ ...base, type: 'assistant', timestamp: ts(3), uuid: 'u3', message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'はい' }] } },
	]);
	writeSession(home, 'c--w', 'skill', [
		{ ...base, type: 'user', timestamp: ts(1), message: { role: 'user', content: '<command-message>csm-ask-agent</command-message>\n<command-name>/csm-ask-agent</command-name>\n<command-args>qa "レビューして"</command-args>' } },
		{ ...base, type: 'user', timestamp: ts(1), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: '# エージェントに指示を送って結果を受け取る' }] } },
	]);
	// 大きいファイル: 発言は真ん中だけ（先頭 32KB・末尾 32KB には無い）→ 不明扱いで隠さない
	const filler = (m) => ({ ...base, type: 'user', timestamp: ts(m), message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(2000) }] } });
	writeSession(home, 'c--w', 'big', [
		...Array.from({ length: 30 }, () => filler(1)),
		{ ...base, type: 'user', timestamp: ts(2), message: { role: 'user', content: '真ん中の依頼' } },
		...Array.from({ length: 30 }, () => filler(3)),
	]);

	isolate(home);
	const loader = load('utils/sessionLoader');
	const sessions = await loader.loadAllSessions(0);
	const byId = Object.fromEntries(sessions.map((s) => [path.basename(s.filePath, '.jsonl'), s]));

	assert.equal(byId['empty-model'].hasUserUtterance, false, '/model を開いただけ');
	assert.equal(byId['empty-model'].firstMessage, '(内容なし)');
	assert.equal(byId.relay.hasUserUtterance, true);
	assert.equal(byId.relay.firstMessage, '本人の依頼', '中継テキストと通知は最初の発言にしない');
	assert.equal(byId.skill.firstMessage, '/csm-ask-agent qa "レビューして"', 'スキル展開（isMeta）ではなく入力したコマンド');
	assert.ok(fs.statSync(byId.big.filePath).size > 65536);
	assert.equal(byId.big.hasUserUtterance, undefined, '全体を読んでいない大きいファイルは不明（隠さない）');

	const full = await loader.loadSessionFull(byId.relay.filePath);
	const relayed = full.messages.filter((m) => m.relayed);
	assert.equal(relayed.length, 1);
	assert.equal(relayed[0].content, '中継されたテキスト');
	assert.ok(!full.messages.find((m) => m.content === '本人の依頼').relayed);
});

// ════════════════════════════════════════════════════════════════════════════
// W. エージェント定義の書き出し
// ════════════════════════════════════════════════════════════════════════════

test('W1 書き出しは LF のみ・コロン/引用符/改行/glob/バックスラッシュを含む値も読み戻して一致・保存を繰り返しても変わらない', async () => {
	const home = setupTmpHome();
	isolate(home);
	const afm = load('agents/agentFileManager');
	const name = `${TEST_MARKER}-w1`;
	const tricky = {
		description: 'Use for: reviews "quoted" and src/**/*.ts globs # not a comment',
		role: '"あなたは「統合風水戦略コンサルタント」です。',
		displayName: 'key: value\n2 行目\tタブ',
		workDir: 'c:\\GDrive\\fusui',
		parentAgent: 'director',
	};
	// 既存ファイルは CRLF・管理外キー付き
	const file = path.join(home, '.claude', 'agents', `${name}.md`);
	fs.writeFileSync(file, `---\r\nname: "${name}"\r\nomitClaudeMd: true\r\npaths: src/**/*.ts\r\n---\r\n本文1行目\r\n本文2行目\r\n`);

	await afm.writeAgentFile({ name, model: 'opus', permissionMode: 'acceptEdits', ...tricky });
	const first = fs.readFileSync(file, 'utf-8');
	assert.ok(!first.includes('\r'), 'CR を含まない（LF のみ）');
	assert.match(first, /^omitClaudeMd: true$/m, '管理外キーは残る');
	assert.match(first, /^description: "Use for: reviews \\"quoted\\" and src\/\*\*\/\*\.ts globs # not a comment"$/m, 'コロン・# ・glob は引用符の中');
	assert.match(first, /^role: "\\"あなたは「統合風水戦略コンサルタント」です。"$/m, '先頭の " は 1 回だけエスケープ');
	assert.match(first, /本文1行目\n本文2行目\n$/);

	afm.invalidateCache();
	const def = await afm.getAgentByName(name);
	for (const [k, v] of Object.entries(tricky)) {
		assert.equal(def[k], v, `${k} が読み戻しで一致`);
	}
	// 読んだものを保存し直してもエスケープが増えない。
	//   （1 回目の読み直しで既定値 historyEnabled/todoEnabled/status の行が足されるのは従来どおり。2 回目以降は完全に同じ）
	const valueLines = (text) => text.split('\n').filter((l) => /^(description|role|displayName|workDir|parentAgent):/.test(l));
	await afm.writeAgentFile({ ...def, body: undefined });
	const second = fs.readFileSync(file, 'utf-8');
	assert.deepEqual(valueLines(second), valueLines(first), '値の行は 1 回目と同じ');
	afm.invalidateCache();
	await afm.writeAgentFile({ ...(await afm.getAgentByName(name)), body: undefined });
	assert.equal(fs.readFileSync(file, 'utf-8'), second, '保存を繰り返しても内容が変わらない');
});

test('W2 普段は引用符なしの値も、記号を含めば引用符で囲む（permissionMode / memory など）', () => {
	isolate(setupTmpHome());
	const afm = load('agents/agentFileManager');
	assert.equal(afm.yamlScalar('acceptEdits'), 'acceptEdits');
	assert.equal(afm.yamlScalar('opus[1m]'), 'opus[1m]');
	assert.equal(afm.yamlScalar('claude-opus-4-6'), 'claude-opus-4-6');
	assert.equal(afm.yamlScalar('a: b'), '"a: b"');
	assert.equal(afm.yamlScalar('*glob'), '"*glob"');
	assert.equal(afm.toLf('a\r\nb\rc\n'), 'a\nb\nc\n');
});

test('W3 読み込み: 複数行の引用符つき値・折り畳み（>）・シングルクォートの \'\' を正しく読む', () => {
	isolate(setupTmpHome());
	const fm = load('utils/frontmatterUtils');
	const parsed = fm.parseFrontmatterExtended([
		'---',
		'name: a',
		'description: "あなたは「統合風水戦略コンサルタント」です。',
		'  続きの行"',
		'role: >',
		'  折り畳み',
		'  される',
		'',
		'  段落',
		"displayName: 'it''s'",
		'workDir: "c:\\\\GDrive\\\\fusui"',
		'broken: "閉じていない',
		'model: opus',
		'commented: "値" # コメント',
		'broken2: "インデントの無い行で打ち切る',
		'not-indented line"',
		'effort: high',
		'---',
		'本文',
	].join('\r\n'));
	assert.equal(parsed.data.commented, '値', '閉じた引用符の後ろのコメントは除く');
	assert.equal(parsed.data.broken2, '"インデントの無い行で打ち切る', '続きの行はインデント付きだけ');
	assert.equal(parsed.data.effort, 'high');
	assert.equal(parsed.data.description, 'あなたは「統合風水戦略コンサルタント」です。 続きの行', '先頭の引用符が値に残らない');
	assert.equal(parsed.data.role, '折り畳み される\n段落');
	assert.equal(parsed.data.displayName, "it's");
	assert.equal(parsed.data.workDir, 'c:\\GDrive\\fusui');
	assert.equal(parsed.data.broken, '"閉じていない', '閉じていない値は従来どおり（次のキーを飲み込まない）');
	assert.equal(parsed.data.model, 'opus');
});

test('W4 旧形式からの移行で使う generateFrontmatter も文字列を引用符で囲む', () => {
	isolate(setupTmpHome());
	const fm = load('utils/frontmatterUtils');
	const out = fm.generateFrontmatter({ name: 'x', model: 'opus', role: 'レビュー: 品質', parentAgent: 'director', sessionId: '' }, '説明');
	assert.match(out, /^role: "レビュー: 品質"$/m);
	const back = fm.parseFrontmatterExtended(out + '\n本文');
	assert.equal(back.data.role, 'レビュー: 品質');
});
