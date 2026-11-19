import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ManagerData, AgentConfig, TaskLog, AgentSessionBinding, CsmHookSettings } from './types';
import * as agentFileManager from '../agents/agentFileManager';
import {
	readJsonStrict,
	withFileLock,
	writeFileAtomic,
	ensureDailyBackup,
	measureManagerData,
	detectSuspiciousShrink,
	isPlainObject,
	cleanupStaleTempFiles,
	JsonReadError,
	FileLockLostError,
	ShrinkGuardError,
	StrictReadResult,
	LockHandle,
} from './dataSafety';
import { report, reportFailure } from './dataStoreDiagnostics';

// 報告の差し込み口・旧版フック検出は dataStoreDiagnostics.ts（呼び出し側の互換のため再エクスポート）
export { setDataStoreReporter, findLegacySummaryHooks } from './dataStoreDiagnostics';
export type { DataStoreReporter } from './dataStoreDiagnostics';

// グローバルデータファイル（~/.claude/session-manager.json）
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const DATA_FILE = path.join(CLAUDE_DIR, 'session-manager.json');
// プロセス間ロック（VS Code の各ウィンドウ・Stop フックの session-summary.js v0.6.7 版が共通で使う）
const LOCK_FILE = `${DATA_FILE}.lock`;
// 旧版の session-summary.js（~/.claude/scripts/csm/ に入っている v0.6.6 以前のもの）が使うロック。
//   旧版が入れ替わるまでの互換用に、こちらも取ってから書く（取得順は常に LOCK_FILE → これ。デッドロックしない）
const LEGACY_SUMMARY_LOCK_FILE = `${DATA_FILE}.summary.lock`;
// 日次バックアップの保持世代
const BACKUP_KEEP = 7;
// 読み込み失敗時の再試行（書き込み途中のファイルを読んだ場合は少し待てば読める）
const READ_RETRIES = 5;
const READ_RETRY_DELAY_MS = 40;
// ロック: 保持は数十 ms 程度。stale（持ち主が落ちた）判定より長く待つ
const LOCK_STALE_MS = 15000;
const LOCK_TIMEOUT_MS = 20000;
// 旧版フックはロック年齢 5 秒超で回収するため、こちらも短めに待つ
const LEGACY_LOCK_STALE_MS = 6000;
const LEGACY_LOCK_TIMEOUT_MS = 8000;
// 表示用読み込みの失敗ログの間隔（ツリー更新のたびに出さない）
const LOAD_ERROR_LOG_INTERVAL_MS = 30000;

// TTLキャッシュ: 頻繁なファイル読み込みを抑制する（2秒間有効）。表示用の読み込み専用
const CACHE_TTL_MS = 2000;

let cachedData: ManagerData | null = null;
let cachedDataTimestamp = 0;
// 書き込みのたびに進める。読み込み開始時と世代が変わっていたら、その結果はキャッシュしない
//   （書き込み前に読み始めた古い内容が、書き込み後のキャッシュとして復活するのを防ぐ）
let cacheGeneration = 0;
// 同時に呼ばれた表示用読み込みは 1 本にまとめる
let inflightLoad: Promise<ManagerData> | null = null;
let lastLoadErrorLoggedAt = 0;
let tempCleanupDone = false;

// プロセス内の書き込み直列化（ロックは再入不可のため、同じプロセスの変更はここで 1 本に並べる）
let mutationQueue: Promise<unknown> = Promise.resolve();

/** 実際に読み書きしているファイルのパス（診断・テストの隔離確認用） */
export function getDataFilePath(): string {
	return DATA_FILE;
}

// ─── 読み込み ────────────────────────────────────────────────────────────────

function createInitialData(): ManagerData {
	return { bookmarks: [], tags: {}, customNames: {}, notes: {} };
}

/** 構造チェック: 既知の項目の型が違う場合は「読めていない」と扱う（保存させない） */
function validateManagerData(value: unknown): string | null {
	if (!isPlainObject(value)) { return 'トップレベルがオブジェクトではない'; }
	const arrayKeys = ['bookmarks', 'taskLogs', 'agents'];
	const objectKeys = ['tags', 'customNames', 'notes', 'agentSessions', 'hookSettings'];
	for (const key of arrayKeys) {
		if (value[key] !== undefined && !Array.isArray(value[key])) { return `${key} が配列ではない`; }
	}
	for (const key of objectKeys) {
		if (value[key] !== undefined && !isPlainObject(value[key])) { return `${key} がオブジェクトではない`; }
	}
	return null;
}

/** 必須項目を補う（既存の値はそのまま） */
function normalizeManagerData(data: ManagerData): ManagerData {
	return {
		...data,
		bookmarks: data.bookmarks ?? [],
		tags: data.tags ?? {},
		customNames: data.customNames ?? {},
		notes: data.notes ?? {},
	};
}

function readDataFile(): Promise<StrictReadResult<ManagerData>> {
	return readJsonStrict<ManagerData>(DATA_FILE, {
		retries: READ_RETRIES,
		retryDelayMs: READ_RETRY_DELAY_MS,
		validate: validateManagerData,
	});
}

/**
 * 表示用の読み込み（TTLキャッシュ付き）。
 * 読めなかった場合は空データを返すが、キャッシュせず、保存にも絶対に使わない
 * （保存は mutateData がロック内で読み直したデータに対してのみ行う）。
 */
async function loadData(): Promise<ManagerData> {
	if (cachedData && (Date.now() - cachedDataTimestamp) < CACHE_TTL_MS) {
		return cachedData;
	}
	if (inflightLoad) { return inflightLoad; }
	inflightLoad = loadDataUncached().finally(() => { inflightLoad = null; });
	return inflightLoad;
}

async function loadDataUncached(): Promise<ManagerData> {
	const generation = cacheGeneration;
	const startedAt = Date.now();
	try {
		const read = await readDataFile();
		const data = read.kind === 'ok' ? normalizeManagerData(read.data) : createInitialData();
		if (generation === cacheGeneration) {
			cachedData = data;
			cachedDataTimestamp = startedAt;
		}
		return data;
	} catch (err) {
		// ツリー更新のたびに呼ばれるため、ログは間引く（通知は report 側で 60 秒に 1 回）
		if (Date.now() - lastLoadErrorLoggedAt >= LOAD_ERROR_LOG_INTERVAL_MS) {
			lastLoadErrorLoggedAt = Date.now();
			if (err instanceof JsonReadError) {
				report('read-error', 'load', `session-manager.json を読み込めません（${err.lastErrorCode}）。表示は空になりますが、ファイルは変更しません`,
					{ code: err.lastErrorCode, attempts: err.attempts, detail: err.message }, true);
			} else {
				report('read-error', 'load', `session-manager.json の読み込みで予期しないエラー: ${String(err)}`, {}, true);
			}
		}
		return createInitialData();
	}
}

/**
 * session-manager.json が今読める状態か（ENOENT は「読める＝空」扱い）。
 * 起動時の自動紐づけなど、既存データを前提に判断する処理の前に確認する。
 */
export async function isDataReadable(): Promise<boolean> {
	try {
		await readDataFile();
		return true;
	} catch (err) {
		if (err instanceof JsonReadError) {
			report('read-error', 'check', `session-manager.json を読み込めません（${err.lastErrorCode}）`,
				{ code: err.lastErrorCode, detail: err.message });
		}
		return false;
	}
}

/** 厳格に読む（読めなければ例外）。migrationService など保存判断の前段で使う */
export async function readDataStrict(): Promise<ManagerData> {
	const read = await readDataFile();
	return read.kind === 'ok' ? normalizeManagerData(read.data) : createInitialData();
}

// ─── 書き込み（唯一の経路） ──────────────────────────────────────────────────

export interface MutateOptions {
	/** 意図的な一括削除のときだけ true（縮小検知の安全弁を外す） */
	allowShrink?: boolean;
}

/** ファイルが無いとき、バックアップが残っていれば（消えた・別ドライブ等の可能性）知らせる */
async function warnIfMissingWithBackups(op: string): Promise<void> {
	try {
		const base = path.basename(DATA_FILE);
		const backups = (await fs.promises.readdir(CLAUDE_DIR)).filter((n) => n.startsWith(`${base}.bak`));
		if (backups.length > 0) {
			report('read-error', op,
				`session-manager.json が見つからないため新規作成します。バックアップが ${backups.length} 件あります（意図しない場合は ~/.claude/${backups.sort().reverse()[0]} などから復元してください）`,
				{ backups: backups.length }, true);
			return;
		}
	} catch { /* フォルダが無い等 */ }
	report('info', op, 'session-manager.json が無いため新規作成します');
}

async function mutateUnderLock<R>(op: string, mutator: (data: ManagerData) => R, opts: MutateOptions, lock: LockHandle): Promise<R> {
	if (!tempCleanupDone) {
		tempCleanupDone = true;
		const removed = await cleanupStaleTempFiles(DATA_FILE);
		if (removed.length > 0) { report('info', op, `異常終了で残った一時ファイル ${removed.length} 件を片付けました`); }
	}

	// ロック内で必ず読み直す（キャッシュや表示用データを土台にしない）。読めなければ例外 → 保存しない
	const read = await readDataFile();
	// 縮小検知の「変更前」は mutator を呼ぶ前に測る
	const beforeShape = read.kind === 'ok' ? measureManagerData(read.data) : null;
	// mutator に渡すのはこの呼び出し専用に作り直した下書き（read.data とも共有しない）
	const draft = read.kind === 'ok'
		? normalizeManagerData(JSON.parse(read.raw) as ManagerData)
		: createInitialData();
	const beforeJson = JSON.stringify(draft, null, '\t');
	const result = mutator(draft);
	if (result instanceof Promise) {
		throw new Error(`mutateData(${op}): mutator は同期関数にしてください（ロック保持時間を短く保つため）`);
	}
	const afterJson = JSON.stringify(draft, null, '\t');

	// 変更が無ければ書かない（起動時の設定同期などで毎回書き込まない）
	if (afterJson === beforeJson) { return result; }

	if (read.kind === 'ok' && beforeShape) {
		if (!opts.allowShrink) {
			const after = measureManagerData(draft);
			const reason = detectSuspiciousShrink(beforeShape, after);
			if (reason) {
				throw new ShrinkGuardError(`縮小検知: ${reason}`, reason, beforeShape, after);
			}
		}
		try {
			const backup = await ensureDailyBackup(DATA_FILE, read.raw, { keep: BACKUP_KEEP });
			if (backup.created) {
				report('backup', op, `日次バックアップを作成: ${path.basename(backup.created)}` +
					(backup.removed.length > 0 ? `（古い ${backup.removed.length} 件を削除）` : ''));
			}
			if (backup.shrinkWarning) {
				report('shrink-guard', op,
					`直近のバックアップより大きく減っています（${backup.shrinkWarning}）。意図しない場合は ~/.claude/session-manager.json.bak-* から復元してください。古いバックアップは削除せず残しています`,
					{ warning: backup.shrinkWarning }, true);
			}
		} catch (err) {
			// バックアップ失敗は保存を止めない（記録だけ残す）
			report('write-error', op, `日次バックアップの作成に失敗: ${err instanceof Error ? err.message : String(err)}`);
		}
	} else {
		await warnIfMissingWithBackups(op);
	}

	// 書き込み直前に、まだ自分がロックを持っているか確かめる（長く止まっている間に回収されていたら書かない）
	if (!(await lock.stillHeld())) {
		throw new FileLockLostError('ロックを失ったため書き込みを中止', LOCK_FILE);
	}
	await writeFileAtomic(DATA_FILE, afterJson);
	cacheGeneration++;
	cachedData = null;
	cachedDataTimestamp = 0;
	return result;
}

/**
 * session-manager.json を変更する唯一の経路。
 *   1. プロセス内で直列化 → 2. プロセス間ロック（＋旧版フック互換ロック）→ 3. 厳格に読み直す（ENOENT のみ初期データ、それ以外は例外）
 *   → 4. mutator で変更 → 5. 変更なしなら書かない → 6. 縮小検知 → 7. 日次バックアップ → 8. 所有確認 → 9. アトミック書き込み
 * 失敗時は Output・エラーログ・通知で報告して例外を投げる（ファイルは変更しない）。
 * mutator は同期関数で、渡された data だけを変更すること。
 */
export function mutateData<R>(op: string, mutator: (data: ManagerData) => R, opts: MutateOptions = {}): Promise<R> {
	const run = (): Promise<R> => withFileLock(LOCK_FILE,
		(lock) => withFileLock(LEGACY_SUMMARY_LOCK_FILE, () => mutateUnderLock(op, mutator, opts, lock), {
			timeoutMs: LEGACY_LOCK_TIMEOUT_MS,
			staleMs: LEGACY_LOCK_STALE_MS,
		}),
		{ timeoutMs: LOCK_TIMEOUT_MS, staleMs: LOCK_STALE_MS });
	const result = mutationQueue.then(run, run);
	mutationQueue = result.catch(() => undefined);
	return result.catch((err: unknown) => {
		reportFailure(op, err);
		throw err;
	});
}

// ─── ブックマーク ────────────────────────────────────────────────────────────

export async function isBookmarked(sessionId: string): Promise<boolean> {
	return (await loadData()).bookmarks.includes(sessionId);
}

export async function addBookmark(sessionId: string): Promise<void> {
	await mutateData('addBookmark', (data) => {
		if (!data.bookmarks.includes(sessionId)) {
			data.bookmarks = [...data.bookmarks, sessionId];
		}
	});
}

export async function removeBookmark(sessionId: string): Promise<void> {
	await mutateData('removeBookmark', (data) => {
		data.bookmarks = data.bookmarks.filter((id) => id !== sessionId);
	});
}

export async function getBookmarks(): Promise<string[]> {
	return (await loadData()).bookmarks;
}

// ─── タグ ────────────────────────────────────────────────────────────────────

export async function addTag(tagName: string, sessionId: string): Promise<void> {
	await mutateData('addTag', (data) => {
		const current = data.tags[tagName] ?? [];
		if (!current.includes(sessionId)) {
			data.tags = { ...data.tags, [tagName]: [...current, sessionId] };
		}
	});
}

export async function removeTagFromSession(tagName: string, sessionId: string): Promise<void> {
	await mutateData('removeTagFromSession', (data) => {
		const current = data.tags[tagName];
		if (!current) { return; }
		const rest = current.filter((id) => id !== sessionId);
		const tags = { ...data.tags };
		if (rest.length === 0) {
			delete tags[tagName];
		} else {
			tags[tagName] = rest;
		}
		data.tags = tags;
	});
}

export async function getAllTags(): Promise<Record<string, string[]>> {
	return (await loadData()).tags;
}

export async function getTagsForSession(sessionId: string): Promise<string[]> {
	const data = await loadData();
	const tags: string[] = [];
	for (const [tag, ids] of Object.entries(data.tags)) {
		if (ids.includes(sessionId)) {
			tags.push(tag);
		}
	}
	return tags;
}

// ─── カスタム名 ──────────────────────────────────────────────────────────────

export async function setCustomName(sessionId: string, name: string): Promise<void> {
	await mutateData('setCustomName', (data) => {
		data.customNames = { ...data.customNames, [sessionId]: name };
	});
}

export async function getCustomName(sessionId: string): Promise<string | undefined> {
	return (await loadData()).customNames[sessionId];
}

export async function getAllCustomNames(): Promise<Record<string, string>> {
	return (await loadData()).customNames;
}

// ─── メモ ────────────────────────────────────────────────────────────────────

export async function setNote(sessionId: string, note: string): Promise<void> {
	await mutateData('setNote', (data) => {
		const notes = { ...data.notes };
		if (note) {
			notes[sessionId] = note;
		} else {
			delete notes[sessionId];
		}
		data.notes = notes;
	});
}

export async function getNote(sessionId: string): Promise<string> {
	const data = await loadData();
	return data.notes?.[sessionId] || '';
}

// v0.5.32: 全メモ（sessionId → note）。バックアップ保護判定でメモ付きセッションを守るのに使う。
export async function getAllNotes(): Promise<Record<string, string>> {
	return (await loadData()).notes || {};
}

// ─── エージェント（agents/*.md が Single Source of Truth、セッション紐づけのみ session-manager.json） ──

/** データからセッション紐づけを取り出す（新形式 agentSessions を優先、無ければ旧形式 agents[] から変換） */
function resolveAgentSessionBindings(data: ManagerData): Record<string, AgentSessionBinding> {
	if (data.agentSessions) {
		return data.agentSessions;
	}
	const bindings: Record<string, AgentSessionBinding> = {};
	if (data.agents) {
		for (const a of data.agents) {
			if (a.sessionId || a.previousSessionIds) {
				bindings[a.name] = {
					sessionId: a.sessionId || '',
					previousSessionIds: a.previousSessionIds,
					sessionMode: a.sessionMode,
				};
			}
		}
	}
	return bindings;
}

// セッション紐づけ情報を取得（表示用）
async function getAgentSessionBindings(): Promise<Record<string, AgentSessionBinding>> {
	return resolveAgentSessionBindings(await loadData());
}

// セッション紐づけ情報を保存
async function saveAgentSessionBinding(name: string, binding: AgentSessionBinding): Promise<void> {
	await mutateData('saveAgentSessionBinding', (data) => {
		data.agentSessions = { ...(data.agentSessions ?? {}), [name]: binding };
	});
}

// セッション紐づけ情報を削除
async function removeAgentSessionBinding(name: string): Promise<void> {
	await mutateData('removeAgentSessionBinding', (data) => {
		if (data.agentSessions && name in data.agentSessions) {
			const rest = { ...data.agentSessions };
			delete rest[name];
			data.agentSessions = rest;
		}
		// 旧形式からも削除
		if (data.agents) {
			data.agents = data.agents.filter(a => a.name !== name);
		}
	});
}

// マージ済みエージェント一覧を取得（agents/*.md + セッション紐づけ）
export async function getAgents(): Promise<AgentConfig[]> {
	const bindings = await getAgentSessionBindings();

	// セッションID/previousSessionIds マップを構築
	const sessionIdMap = new Map<string, string>();
	const prevIdsMap = new Map<string, string[]>();
	const sessionModeMap = new Map<string, 'fixed' | 'disposable'>();
	for (const [name, b] of Object.entries(bindings)) {
		if (b.sessionId) { sessionIdMap.set(name, b.sessionId); }
		if (b.previousSessionIds) { prevIdsMap.set(name, b.previousSessionIds); }
		if (b.sessionMode) { sessionModeMap.set(name, b.sessionMode); }
	}

	const configs = await agentFileManager.getAllAgentsAsConfig(sessionIdMap, prevIdsMap);
	// sessionMode を補完
	for (const c of configs) {
		const mode = sessionModeMap.get(c.name);
		if (mode) { c.sessionMode = mode; }
	}
	return configs;
}

// エージェントを追加（agents/*.md + セッション紐づけ）
export async function addAgent(agent: AgentConfig, body?: string): Promise<void> {
	// 1. agents/*.md にエージェント定義を書き込み（bodyがあればルール本文として保存）
	try {
		await agentFileManager.saveAgentConfig(agent, body);
	} catch {
		// agents/*.md への書き込みが失敗してもセッション紐づけは保存する
	}

	// 2. セッション紐づけ情報を session-manager.json に保存
	await saveAgentSessionBinding(agent.name, {
		sessionId: agent.sessionId || '',
		previousSessionIds: agent.previousSessionIds,
		sessionMode: agent.sessionMode,
	});

	agentFileManager.invalidateCache();
}

// エージェントを削除
export async function removeAgent(name: string): Promise<void> {
	// agents/*.md から削除
	await agentFileManager.deleteAgentFile(name);
	// セッション紐づけを削除
	await removeAgentSessionBinding(name);
	agentFileManager.invalidateCache();
}

// エージェントをスコープ間で移動（agents/*.md のファイル移動）
export async function moveAgentScope(name: string, targetScope: 'global' | 'project'): Promise<boolean> {
	const existing = await agentFileManager.getAgentByName(name);
	if (!existing) { return false; }
	if (existing.scope === targetScope) { return false; }

	// 旧パスを記録
	const oldFilePath = existing.filePath;
	const oldDir = oldFilePath ? path.dirname(oldFilePath) : '';
	const oldSubFolder = oldDir ? path.join(oldDir, name) : '';

	// 新スコープにファイルを作成
	const def: Parameters<typeof agentFileManager.writeAgentFile>[0] = {
		...existing,
		scope: targetScope,
	};
	const newFilePath = await agentFileManager.writeAgentFile(def);

	// サブフォルダ（TODO.md/HISTORY.md）を移動
	const newDir = path.dirname(newFilePath);
	const newSubFolder = path.join(newDir, name);
	if (oldSubFolder) {
		try {
			await fs.promises.access(oldSubFolder);
			await fs.promises.mkdir(newSubFolder, { recursive: true });
			const files = await fs.promises.readdir(oldSubFolder);
			for (const file of files) {
				const src = path.join(oldSubFolder, file);
				const dest = path.join(newSubFolder, file);
				try {
					await fs.promises.access(dest);
					// 既に存在する場合はマージ（末尾に追記）
					const srcContent = await fs.promises.readFile(src, 'utf-8');
					await fs.promises.appendFile(dest, '\n' + srcContent, 'utf-8');
				} catch {
					await fs.promises.copyFile(src, dest);
				}
			}
			// 旧サブフォルダを.trashに移動
			const trashDir = path.join(oldDir, '.trash');
			await fs.promises.mkdir(trashDir, { recursive: true });
			await fs.promises.rename(oldSubFolder, path.join(trashDir, `${name}.${Date.now()}`));
		} catch { /* サブフォルダが存在しない場合は無視 */ }
	}

	// 旧スコープのファイルを削除
	await agentFileManager.deleteAgentFile(name);
	agentFileManager.invalidateCache();
	return true;
}

export async function getAgentBySessionId(sessionId: string): Promise<AgentConfig | undefined> {
	return (await getAgents()).find((a) => a.sessionId === sessionId);
}

// ─── ルールフォルダ（優先度: session-manager.json > VS Code設定 > ハードコードデフォルト） ──

export async function getRuleFolder(): Promise<string> {
	const fromData = (await loadData()).ruleFolder;
	if (fromData) { return fromData; }
	const fromConfig = vscode.workspace.getConfiguration('claudeManager').get<string>('defaultRuleFolder', '');
	if (fromConfig) { return fromConfig; }
	return '';
}

// スコープ別ルールフォルダ取得
export async function getRuleFolderForScope(scope?: 'global' | 'project'): Promise<string> {
	if (scope === 'global') {
		return path.join(os.homedir(), '.claude', 'agents');
	}
	if (scope === 'project') {
		const workspaceFolders = vscode.workspace.workspaceFolders;
		if (workspaceFolders && workspaceFolders.length > 0) {
			return path.join(workspaceFolders[0].uri.fsPath, '.claude', 'agents');
		}
	}
	const legacy = await getRuleFolder();
	if (legacy) { return legacy; }
	const workspaceFolders = vscode.workspace.workspaceFolders;
	if (workspaceFolders && workspaceFolders.length > 0) {
		return path.join(workspaceFolders[0].uri.fsPath, '.claude', 'agents');
	}
	return path.join(os.homedir(), '.claude', 'agents');
}

export async function setRuleFolder(folder: string): Promise<void> {
	await mutateData('setRuleFolder', (data) => {
		data.ruleFolder = folder;
	});
}

// ─── タスクログ ──────────────────────────────────────────────────────────────

const TASK_LOG_MAX = 100;

export async function getTaskLogs(): Promise<TaskLog[]> {
	return (await loadData()).taskLogs || [];
}

export async function addTaskLog(log: TaskLog): Promise<void> {
	const entry: TaskLog = { ...log, summary: log.summary.slice(0, 200) };
	await mutateData('addTaskLog', (data) => {
		const logs = [...(data.taskLogs ?? [])];
		if (logs.length >= TASK_LOG_MAX) {
			const oldIdx = logs.findIndex(t => t.status === 'completed' || t.status === 'error');
			logs.splice(oldIdx >= 0 ? oldIdx : 0, 1);
		}
		logs.push(entry);
		data.taskLogs = logs;
	});
}

export async function updateTaskLog(id: string, updates: Partial<TaskLog>): Promise<void> {
	await mutateData('updateTaskLog', (data) => {
		if (!data.taskLogs) { return; }
		data.taskLogs = data.taskLogs.map(t => (t.id === id ? { ...t, ...updates } : t));
	});
}

export async function removeTaskLog(id: string): Promise<void> {
	await mutateData('removeTaskLog', (data) => {
		if (!data.taskLogs) { return; }
		data.taskLogs = data.taskLogs.filter(t => t.id !== id);
	});
}

export async function clearTaskLogs(): Promise<void> {
	await mutateData('clearTaskLogs', (data) => {
		data.taskLogs = [];
	});
}

export async function cleanupTaskLogs(): Promise<void> {
	const now = Date.now();
	const COMPLETED_TTL = 72 * 60 * 60 * 1000;
	const ACTIVE_TTL = 168 * 60 * 60 * 1000;
	await mutateData('cleanupTaskLogs', (data) => {
		if (!data.taskLogs || data.taskLogs.length === 0) { return; }
		data.taskLogs = data.taskLogs.filter(t => {
			const age = now - t.createdAt;
			if (t.status === 'completed' || t.status === 'error') {
				return age < COMPLETED_TTL;
			}
			return age < ACTIVE_TTL;
		});
	});
}

export async function batchUpdateTaskLogs(updates: {id: string; changes: Partial<TaskLog>}[]): Promise<boolean> {
	return mutateData('batchUpdateTaskLogs', (data) => {
		if (!data.taskLogs) { return false; }
		const changesById = new Map<string, Partial<TaskLog>>();
		for (const { id, changes } of updates) {
			changesById.set(id, { ...(changesById.get(id) ?? {}), ...changes });
		}
		let changed = false;
		data.taskLogs = data.taskLogs.map(t => {
			const changes = changesById.get(t.id);
			if (!changes) { return t; }
			changed = true;
			return { ...t, ...changes };
		});
		return changed;
	});
}

// 1 セッション分の参照だけを消す（mutator の作りで範囲が限定される）。
// そのセッションだけに付いたタグが 3 つ以上あると「tags が N 件 → 0 件」に見えるため、縮小検知は外す
export async function cleanupSessionData(sessionId: string): Promise<void> {
	await mutateData('cleanupSessionData', (data) => {
		data.bookmarks = data.bookmarks.filter((id) => id !== sessionId);
		const tags: Record<string, string[]> = {};
		for (const [tag, ids] of Object.entries(data.tags)) {
			const rest = ids.filter((id) => id !== sessionId);
			if (rest.length > 0) { tags[tag] = rest; }
		}
		data.tags = tags;
		const customNames = { ...data.customNames };
		delete customNames[sessionId];
		data.customNames = customNames;
		const notes = { ...data.notes };
		delete notes[sessionId];
		data.notes = notes;
		// agentSessions からセッション紐づけを解除
		if (data.agentSessions) {
			const bindings: Record<string, AgentSessionBinding> = {};
			for (const [name, binding] of Object.entries(data.agentSessions)) {
				bindings[name] = binding.sessionId === sessionId ? { ...binding, sessionId: '' } : binding;
			}
			data.agentSessions = bindings;
		}
		// 旧形式（agents[]）からも解除
		if (data.agents) {
			data.agents = data.agents.map(a => (a.sessionId === sessionId ? { ...a, sessionId: '' } : a));
		}
	}, { allowShrink: true });
}

/**
 * agents[] → agentSessions マイグレーション
 * activate() 時に一度だけ実行し、旧形式 agents[] を agentSessions に変換して agents[] を除去する
 * （agents[] が無ければ何も書かない）
 */
export async function migrateAgentsToAgentSessions(): Promise<boolean> {
	return mutateData('migrateAgentsToAgentSessions', (data) => {
		if (!data.agents || data.agents.length === 0) {
			return false;
		}
		// agents[] から agentSessions に変換（既存の agentSessions を上書きしない）
		const sessions: Record<string, AgentSessionBinding> = { ...(data.agentSessions ?? {}) };
		let migrated = 0;
		for (const agent of data.agents) {
			if (!sessions[agent.name] && (agent.sessionId || agent.previousSessionIds)) {
				sessions[agent.name] = {
					sessionId: agent.sessionId || '',
					previousSessionIds: agent.previousSessionIds,
					sessionMode: agent.sessionMode,
				};
				migrated++;
			}
		}
		data.agentSessions = sessions;
		// 旧形式を除去
		delete data.agents;
		return migrated > 0;
	});
}

/**
 * エージェントのセッションIDを自動紐づけ（未紐づけの場合のみ）
 * 既に sessionId が設定されている場合は何もしない（ユーザー操作を尊重）
 * v0.6.7: 既存の紐づけ確認はロック内で読み直したデータで行う（表示用キャッシュ・空の代用データで判断しない）
 *
 * @param force - true の場合、既存 sessionId ガードをバイパスして上書きする
 * @param outputChannel - スキップ時のログ出力先（省略可）
 * @returns true = 紐づけ成功、false = スキップ（既にリンク済み or バインディング新規作成不要）
 */
export async function setAgentSession(
	name: string,
	sessionId: string,
	mode?: 'fixed' | 'disposable',
	force?: boolean,
	outputChannel?: vscode.OutputChannel
): Promise<boolean> {
	let keptSessionId: string | undefined;
	const linked = await mutateData('setAgentSession', (data) => {
		const existing = resolveAgentSessionBindings(data)[name];
		// ガード: sessionId が既に設定されている場合はスキップ（ユーザー操作を尊重）
		if (!force && existing && existing.sessionId && existing.sessionId !== 'unlinked') {
			keptSessionId = existing.sessionId;
			return false;
		}
		data.agentSessions = {
			...(data.agentSessions ?? {}),
			[name]: {
				sessionId,
				previousSessionIds: existing?.previousSessionIds,
				sessionMode: mode ?? existing?.sessionMode,
			},
		};
		return true;
	});
	if (!linked && keptSessionId) {
		outputChannel?.appendLine(`[CSM] 既存 sessionId ${keptSessionId} を保持 (force=false)`);
	}
	return linked;
}

// ─── フック設定 ───────────────────────────────────────────────────────────────

/** hookSettings の指定キーを更新する（hook スクリプトが session-manager.json から直接読む）。値が同じなら書かない */
export async function setHookSetting<K extends keyof CsmHookSettings>(
	key: K,
	value: CsmHookSettings[K]
): Promise<void> {
	await mutateData('setHookSetting', (data) => {
		data.hookSettings = { ...data.hookSettings, [key]: value };
	});
}

/** hookSettings を取得する */
export async function getHookSettings(): Promise<CsmHookSettings> {
	const data = await loadData();
	return data.hookSettings ?? {};
}
