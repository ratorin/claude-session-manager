// dataSafety.ts — 複数プロセスで共有する JSON ファイル（~/.claude/session-manager.json）の安全な読み書き
//
// v0.6.7: 2026-11-12 05:02:59 JST に session-manager.json が空データで上書きされた事故の再発防止。
//   原因: VS Code 複数ウィンドウの同時起動で、別ウィンドウが書き込み途中（truncate 直後）の
//   ファイルを読み、JSON.parse 失敗を「空データ」として扱ったまま保存した。
//
// ここに置く部品（vscode 非依存・単体テスト可能）:
//   - readJsonStrict     … ENOENT のときだけ「無い」。それ以外の失敗は再試行し、駄目なら例外
//   - withFileLock       … lockfile によるプロセス間ロック（持ち主が死んだ／古すぎるロックは回収）
//   - writeFileAtomic    … 一時ファイルに書いて rename（読み手が途中の内容を見ない）
//   - ensureDailyBackup  … 日次バックアップ（<file>.bak-YYYYMMDD、直近 N 世代）
//   - detectSuspiciousShrink … 既存より極端に小さくなる書き込みの検知（安全弁）

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ─── エラー型 ────────────────────────────────────────────────────────────────

/** ファイルが存在するのに読めなかった（parse 失敗・0 バイト・EBUSY 等）。この状態で保存してはならない */
export class JsonReadError extends Error {
	constructor(
		message: string,
		public readonly filePath: string,
		public readonly attempts: number,
		public readonly lastErrorCode: string,
	) {
		super(message);
		this.name = 'JsonReadError';
	}
}

/** ロックを時間内に取得できなかった */
export class FileLockTimeoutError extends Error {
	constructor(message: string, public readonly lockPath: string, public readonly holder: string) {
		super(message);
		this.name = 'FileLockTimeoutError';
	}
}

/** 縮小検知の安全弁が作動した（保存を中止した） */
export class ShrinkGuardError extends Error {
	constructor(
		message: string,
		public readonly reason: string,
		public readonly before: DataShape,
		public readonly after: DataShape,
	) {
		super(message);
		this.name = 'ShrinkGuardError';
	}
}

// ─── 共通ヘルパー ────────────────────────────────────────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function errorCode(err: unknown): string {
	if (err && typeof err === 'object' && 'code' in err) {
		const code = (err as { code: unknown }).code;
		if (typeof code === 'string') { return code; }
	}
	if (err instanceof SyntaxError) { return 'EPARSE'; }
	return 'EUNKNOWN';
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function randomSuffix(): string {
	return Math.random().toString(36).slice(2, 10);
}

// Windows で他プロセスが開いている・削除処理中のファイルに当たると出るコード（待てば通ることが多い）
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

// ─── 厳格な読み込み ──────────────────────────────────────────────────────────

export type StrictReadResult<T> =
	| { kind: 'missing' }
	| { kind: 'ok'; data: T; raw: string };

export interface StrictReadOptions {
	/** 失敗時の再試行回数（初回は含まない） */
	retries?: number;
	/** 再試行の基本間隔。n 回目は基本間隔 × n だけ待つ */
	retryDelayMs?: number;
	/** 構造チェック。問題があれば理由（文字列）を返す。省略時は「トップレベルがオブジェクト」のみ確認 */
	validate?: (value: unknown) => string | null;
}

/**
 * JSON ファイルを厳格に読む。
 * - ファイルが無い（ENOENT）ときだけ `{ kind: 'missing' }` を返す
 * - parse 失敗・0 バイト・構造不正・EBUSY 等は短い間隔で再試行し、それでも駄目なら JsonReadError を投げる
 *   （書き込み途中のファイルを読んだ場合は、少し待てば読めるようになる）
 */
export async function readJsonStrict<T>(filePath: string, opts: StrictReadOptions = {}): Promise<StrictReadResult<T>> {
	const retries = opts.retries ?? 5;
	const baseDelay = opts.retryDelayMs ?? 40;
	const validate = opts.validate ?? ((v: unknown) => (isPlainObject(v) ? null : 'トップレベルがオブジェクトではない'));
	let lastCode = 'EUNKNOWN';
	let lastMessage = '';
	let missingSeen = false;

	for (let attempt = 0; attempt <= retries; attempt++) {
		if (attempt > 0) { await sleep(baseDelay * attempt); }
		let raw: string;
		try {
			raw = await fs.promises.readFile(filePath, 'utf-8');
		} catch (err) {
			const code = errorCode(err);
			if (code === 'ENOENT') {
				// 一瞬だけ見えないケースに備えて 1 回だけ確認し直す（2 回続けて無ければ本当に無い）
				if (missingSeen || attempt >= retries) { return { kind: 'missing' }; }
				missingSeen = true;
				continue;
			}
			lastCode = code;
			lastMessage = errorMessage(err);
			continue;
		}
		missingSeen = false;
		const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw; // BOM 除去
		if (text.trim() === '') {
			lastCode = 'EEMPTY';
			lastMessage = '中身が空（0 バイト／空白のみ）';
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (err) {
			lastCode = 'EPARSE';
			lastMessage = `JSON として読めない（${errorMessage(err)}・${text.length} 文字）`;
			continue;
		}
		const problem = validate(parsed);
		if (problem) {
			lastCode = 'EINVALID';
			lastMessage = problem;
			continue;
		}
		return { kind: 'ok', data: parsed as T, raw: text };
	}

	throw new JsonReadError(
		`${path.basename(filePath)} を読み込めませんでした（${retries + 1} 回試行・${lastCode}: ${lastMessage}）`,
		filePath,
		retries + 1,
		lastCode,
	);
}

// ─── プロセス間ロック ────────────────────────────────────────────────────────

export interface FileLockOptions {
	/** 取得待ちの上限（ms）。staleMs より長くする（落ちた持ち主のロックを回収できるまで待てるように） */
	timeoutMs?: number;
	/** これより古いロックは持ち主が落ちたとみなして回収する（ms） */
	staleMs?: number;
	/** 中身が空・壊れているロック（作成直後に落ちた等）を回収するまでの時間（ms） */
	emptyStaleMs?: number;
	/** 再試行の間隔（ms、ゆらぎを加える） */
	pollMs?: number;
}

/** ロック保持中に fn へ渡す。書き込み直前に「まだ自分のロックか」を確かめるのに使う */
export interface LockHandle {
	stillHeld(): Promise<boolean>;
}

/** 書き込み直前の確認で、ロックが他者に回収されていた（スリープ等で長く止まっていた） */
export class FileLockLostError extends Error {
	constructor(message: string, public readonly lockPath: string) {
		super(message);
		this.name = 'FileLockLostError';
	}
}

// 回収ガード（.reclaim）が残ったままになったとみなす時間。保持は数 ms
const RECLAIM_GUARD_STALE_MS = 5000;

interface LockSnapshot {
	raw: string;
	mtimeMs: number;
	pid?: number;
	createdAt?: number;
	host?: string;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM = 存在するが権限がない（生きている）。ESRCH = 存在しない
		return errorCode(err) === 'EPERM';
	}
}

async function readLockSnapshot(lockPath: string): Promise<LockSnapshot | null> {
	let raw: string;
	let mtimeMs: number;
	try {
		[raw, mtimeMs] = await Promise.all([
			fs.promises.readFile(lockPath, 'utf-8'),
			fs.promises.stat(lockPath).then((s) => s.mtimeMs),
		]);
	} catch (err) {
		if (errorCode(err) === 'ENOENT') { return null; }
		// 読めない（作成直後で開かれている等）→ 生きているロックとして扱う
		return { raw: '', mtimeMs: Date.now() };
	}
	const snapshot: LockSnapshot = { raw, mtimeMs };
	try {
		const info: unknown = JSON.parse(raw);
		if (isPlainObject(info)) {
			if (typeof info.pid === 'number') { snapshot.pid = info.pid; }
			if (typeof info.createdAt === 'string') {
				const t = Date.parse(info.createdAt);
				if (Number.isFinite(t)) { snapshot.createdAt = t; }
			}
			if (typeof info.host === 'string') { snapshot.host = info.host; }
		}
	} catch { /* 書き込み途中のロック（空）など → mtime で判断する */ }
	return snapshot;
}

function describeLockHolder(snapshot: LockSnapshot | null): string {
	if (!snapshot) { return '不明'; }
	const age = Math.round((Date.now() - (snapshot.createdAt ?? snapshot.mtimeMs)) / 1000);
	return `pid=${snapshot.pid ?? '?'}・${age} 秒前に取得`;
}

function isStaleLock(snapshot: LockSnapshot, staleMs: number, emptyStaleMs: number): boolean {
	const age = Date.now() - (snapshot.createdAt ?? snapshot.mtimeMs);
	if (snapshot.pid === undefined) {
		// 中身が空・壊れている: 作成直後（まだ書いていない）なら新しい。しばらく経っても空なら作成直後に落ちた
		return age > emptyStaleMs;
	}
	const sameHost = !snapshot.host || snapshot.host === os.hostname();
	if (sameHost && !isProcessAlive(snapshot.pid)) { return true; }
	return age > staleMs;
}

/**
 * 持ち主が死んでいる／古すぎるロックを回収する。回収した（またはロックが消えた）ら true。
 * 回収は `<lock>.reclaim` ガードで直列化する。ガード無しだと、同じ古いロックを見た 2 者のうち
 * 片方が回収→取り直した新しいロックを、もう片方が消してしまい排他が破れる。
 */
async function tryReclaimStaleLock(lockPath: string, staleMs: number, emptyStaleMs: number): Promise<boolean> {
	const snapshot = await readLockSnapshot(lockPath);
	if (!snapshot) { return true; }
	if (!isStaleLock(snapshot, staleMs, emptyStaleMs)) { return false; }

	const guardPath = `${lockPath}.reclaim`;
	let guard: fs.promises.FileHandle;
	try {
		guard = await fs.promises.open(guardPath, 'wx');
	} catch (err) {
		if (errorCode(err) === 'EEXIST') {
			// 他者が回収中。ガード自体が古ければ（回収中に落ちた）片付けて次の機会に回す
			try {
				const st = await fs.promises.stat(guardPath);
				if (Date.now() - st.mtimeMs > RECLAIM_GUARD_STALE_MS) { await fs.promises.unlink(guardPath); }
			} catch { /* */ }
		}
		return false;
	}
	try {
		await guard.close();
		// ガードを取ってから改めて確認する（その間に他者が回収して取り直していれば、それは新しいロック）
		const again = await readLockSnapshot(lockPath);
		if (!again) { return true; }
		if (!isStaleLock(again, staleMs, emptyStaleMs)) { return false; }
		try {
			await fs.promises.unlink(lockPath);
		} catch (err) {
			if (errorCode(err) !== 'ENOENT') { return false; }
		}
		return true;
	} finally {
		try { await fs.promises.unlink(guardPath); } catch { /* */ }
	}
}

async function lockHeldBy(lockPath: string, token: string): Promise<boolean> {
	try {
		return (await fs.promises.readFile(lockPath, 'utf-8')).includes(token);
	} catch {
		return false;
	}
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
	// 自分のロックのときだけ消す（古いと判定されて回収され、別プロセスが取り直したロックを消さない）
	if (!(await lockHeldBy(lockPath, token))) { return; }
	try { await fs.promises.unlink(lockPath); } catch { /* 既に無い */ }
}

/**
 * lockfile（`fs.open(lockPath, 'wx')`）でプロセス間の排他を取り、fn を実行する。
 * ロック内容: { pid, createdAt, host, owner, token }（フックスクリプト側と同じ形式・同じファイル名）
 * fn には LockHandle を渡す。書き込みの直前に stillHeld() で所有を確かめること。
 */
export async function withFileLock<T>(lockPath: string, fn: (lock: LockHandle) => Promise<T>, opts: FileLockOptions = {}): Promise<T> {
	const staleMs = opts.staleMs ?? 15000;
	const timeoutMs = opts.timeoutMs ?? staleMs + 5000;
	const emptyStaleMs = opts.emptyStaleMs ?? 3000;
	const pollMs = opts.pollMs ?? 25;
	const deadline = Date.now() + timeoutMs;
	const token = `${process.pid}-${Date.now()}-${randomSuffix()}`;
	const body = JSON.stringify({
		pid: process.pid,
		createdAt: new Date().toISOString(),
		host: os.hostname(),
		owner: 'csm-extension',
		token,
	});

	await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
	for (;;) {
		let handle: fs.promises.FileHandle | undefined;
		try {
			handle = await fs.promises.open(lockPath, 'wx');
			await handle.writeFile(body, 'utf-8');
			await handle.close();
			handle = undefined;
			break;
		} catch (err) {
			if (handle) {
				// 作成はできたが書けなかった → 自分のロックとして片付けてから投げる
				try { await handle.close(); } catch { /* */ }
				try { await fs.promises.unlink(lockPath); } catch { /* */ }
				throw err;
			}
			const code = errorCode(err);
			if (code !== 'EEXIST' && !TRANSIENT_FS_CODES.has(code)) { throw err; }
			if (code === 'EEXIST' && await tryReclaimStaleLock(lockPath, staleMs, emptyStaleMs)) { continue; }
			if (Date.now() >= deadline) {
				const holder = describeLockHolder(await readLockSnapshot(lockPath));
				throw new FileLockTimeoutError(
					`${path.basename(lockPath)} を ${Math.round(timeoutMs / 1000)} 秒以内に取得できませんでした（保持者: ${holder}）`,
					lockPath,
					holder,
				);
			}
			await sleep(pollMs + Math.floor(Math.random() * pollMs));
		}
	}

	try {
		return await fn({ stillHeld: () => lockHeldBy(lockPath, token) });
	} finally {
		await releaseLock(lockPath, token);
	}
}

// ─── アトミック書き込み ──────────────────────────────────────────────────────

/**
 * 一時ファイル（同じフォルダ）に書いて fsync し、rename で置き換える。
 * 読み手は「古い内容」か「新しい内容」のどちらかしか見ない（途中の空ファイルを見ない）。
 * Windows では他プロセスが開いていると rename が EPERM/EBUSY になるので数回待って再試行する。
 */
export async function writeFileAtomic(filePath: string, content: string, opts: { renameRetries?: number } = {}): Promise<void> {
	await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomSuffix()}`;
	const renameRetries = opts.renameRetries ?? 12;
	try {
		const handle = await fs.promises.open(tmpPath, 'wx');
		try {
			await handle.writeFile(content, 'utf-8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		for (let attempt = 0; ; attempt++) {
			try {
				await fs.promises.rename(tmpPath, filePath);
				return;
			} catch (err) {
				if (!TRANSIENT_FS_CODES.has(errorCode(err)) || attempt >= renameRetries) { throw err; }
				await sleep(20 * (attempt + 1));
			}
		}
	} catch (err) {
		// 自分が作った一時ファイルだけを片付ける（本体には触れない）
		try { await fs.promises.unlink(tmpPath); } catch { /* 無ければよい */ }
		throw err;
	}
}

// ─── 日次バックアップ ────────────────────────────────────────────────────────

/** ローカル日付の YYYYMMDD（日本では JST） */
export function formatLocalYmd(date: Date): string {
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, '0');
	const d = String(date.getDate()).padStart(2, '0');
	return `${y}${m}${d}`;
}

export function dailyBackupPath(filePath: string, date: Date): string {
	return `${filePath}.bak-${formatLocalYmd(date)}`;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 日次バックアップの対象ファイル名か。`<base>.bak-YYYYMMDD` ちょうどのものだけ（8 桁で終わる）。
 * 手動バックアップ（例: `.bak-20261001-155004-forest-bind`、`.bak-20261119-before-restore`、`.bak.1778637191`）は対象外。
 */
export function isDailyBackupName(fileName: string, baseName: string): boolean {
	return new RegExp(`^${escapeRegExp(baseName)}\\.bak-\\d{8}$`).test(fileName);
}

export interface DailyBackupResult {
	created: string | null;
	removed: string[];
	/** 直近の日次バックアップより大きく減っていたときの説明（このときは古い世代を削除しない） */
	shrinkWarning: string | null;
}

/** 直近（今日以外で最新）の日次バックアップと比べて、今の内容が極端に減っていないか */
async function compareWithNewestBackup(dir: string, previousNames: string[], raw: string): Promise<string | null> {
	const newest = previousNames[0];
	if (!newest) { return null; }
	try {
		const backupData: unknown = JSON.parse(await fs.promises.readFile(path.join(dir, newest), 'utf-8'));
		const reason = detectSuspiciousShrink(measureManagerData(backupData), measureManagerData(JSON.parse(raw)));
		return reason ? `${newest} と比べて ${reason}` : null;
	} catch {
		return null; // 比較できないバックアップは判断に使わない
	}
}

/**
 * その日のバックアップが無ければ raw（直前に厳格に読めた内容）で作り、古い日次バックアップを keep 世代まで減らす。
 * - 削除するのは isDailyBackupName に一致する自動バックアップだけ。今日の分は必ず残す
 * - 直近のバックアップより極端に減っている（=減った状態を保存しようとしている）ときは、元に戻せるよう古い世代を一切消さない
 */
export async function ensureDailyBackup(
	filePath: string,
	raw: string,
	opts: { now?: Date; keep?: number } = {},
): Promise<DailyBackupResult> {
	const now = opts.now ?? new Date();
	const keep = Math.max(1, opts.keep ?? 7);
	const target = dailyBackupPath(filePath, now);
	try {
		await fs.promises.access(target);
		return { created: null, removed: [], shrinkWarning: null };
	} catch { /* 今日の分はまだ無い */ }

	await writeFileAtomic(target, raw);

	const dir = path.dirname(filePath);
	const base = path.basename(filePath);
	const targetName = path.basename(target);
	const previous = (await fs.promises.readdir(dir))
		.filter((name) => isDailyBackupName(name, base) && name !== targetName)
		.sort()
		.reverse(); // 新しい日付が先頭（時計が進んでいた日付のファイルがあっても今日の分は消さない）

	const shrinkWarning = await compareWithNewestBackup(dir, previous, raw);
	const removed: string[] = [];
	if (!shrinkWarning) {
		for (const name of previous.slice(keep - 1)) {
			const full = path.join(dir, name);
			try {
				await fs.promises.unlink(full);
				removed.push(full);
			} catch { /* 個別の削除失敗は次回に回す */ }
		}
	}
	return { created: target, removed, shrinkWarning };
}

/**
 * 異常終了で残った自分たちの一時ファイル（`<file>.tmp-*`）のうち、古いものを片付ける。
 * 書き込み中の他プロセスの一時ファイルを消さないよう、olderThanMs より古いものだけ。
 */
export async function cleanupStaleTempFiles(filePath: string, olderThanMs = 60 * 60 * 1000): Promise<string[]> {
	const dir = path.dirname(filePath);
	const prefix = `${path.basename(filePath)}.tmp-`;
	const removed: string[] = [];
	let names: string[];
	try {
		names = await fs.promises.readdir(dir);
	} catch {
		return removed;
	}
	for (const name of names) {
		if (!name.startsWith(prefix)) { continue; }
		const full = path.join(dir, name);
		try {
			const st = await fs.promises.stat(full);
			if (Date.now() - st.mtimeMs > olderThanMs) {
				await fs.promises.unlink(full);
				removed.push(full);
			}
		} catch { /* 他者が片付けた等 */ }
	}
	return removed;
}

// ─── 縮小検知（安全弁） ──────────────────────────────────────────────────────

/**
 * 守るべきデータの件数とサイズ。
 * taskLogs は一括削除（クリア）が正規操作、agents[] は旧形式で agentSessions への移行時に消すので含めない
 */
export interface DataShape {
	bookmarks: number;
	tags: number;
	customNames: number;
	notes: number;
	agentSessions: number;
	/** taskLogs・agents を除いた JSON の文字数 */
	protectedBytes: number;
}

const PROTECTED_SECTIONS = ['bookmarks', 'tags', 'customNames', 'notes', 'agentSessions'] as const;

// 1 回の書き込みで「N 件以上あった区分が 0 件になる」のは異常とみなす
const SECTION_MIN_BEFORE = 3;
// 保護対象の合計件数がこれ以上あるとき、半分未満に減る書き込みは異常
const TOTAL_MIN_BEFORE = 10;
const TOTAL_MIN_RATIO = 0.5;
// 保護対象のサイズがこれ以上あるとき、30% 未満に縮む書き込みは異常
const BYTES_MIN_BEFORE = 4096;
const BYTES_MIN_RATIO = 0.3;

function countEntries(value: unknown): number {
	if (Array.isArray(value)) { return value.length; }
	if (isPlainObject(value)) { return Object.keys(value).length; }
	return 0;
}

export function measureManagerData(data: unknown): DataShape {
	const obj = isPlainObject(data) ? data : {};
	const guarded: Record<string, unknown> = { ...obj };
	delete guarded.taskLogs;
	delete guarded.agents;
	return {
		bookmarks: countEntries(obj.bookmarks),
		tags: countEntries(obj.tags),
		customNames: countEntries(obj.customNames),
		notes: countEntries(obj.notes),
		agentSessions: countEntries(obj.agentSessions),
		protectedBytes: JSON.stringify(guarded, null, '\t').length,
	};
}

export function describeShape(shape: DataShape): string {
	return `bookmarks ${shape.bookmarks} / tags ${shape.tags} / customNames ${shape.customNames} / notes ${shape.notes} / agentSessions ${shape.agentSessions} / ${shape.protectedBytes} 文字`;
}

/**
 * 既存（before）より極端に小さくなる書き込み（after）なら理由を返す。問題なければ null。
 * 通常の操作（ブックマーク 1 件削除・エージェント 1 件削除・タスクログ全消去など）では作動しない。
 */
export function detectSuspiciousShrink(before: DataShape, after: DataShape): string | null {
	const reasons: string[] = [];
	for (const key of PROTECTED_SECTIONS) {
		if (before[key] >= SECTION_MIN_BEFORE && after[key] === 0) {
			reasons.push(`${key} が ${before[key]} 件 → 0 件`);
		}
	}
	const totalBefore = PROTECTED_SECTIONS.reduce((sum, key) => sum + before[key], 0);
	const totalAfter = PROTECTED_SECTIONS.reduce((sum, key) => sum + after[key], 0);
	if (totalBefore >= TOTAL_MIN_BEFORE && totalAfter < totalBefore * TOTAL_MIN_RATIO) {
		reasons.push(`保護対象の合計が ${totalBefore} 件 → ${totalAfter} 件`);
	}
	if (before.protectedBytes >= BYTES_MIN_BEFORE && after.protectedBytes < before.protectedBytes * BYTES_MIN_RATIO) {
		reasons.push(`サイズが ${before.protectedBytes} → ${after.protectedBytes} 文字`);
	}
	return reasons.length > 0 ? reasons.join('、') : null;
}

// ─── エラーログ（JSON Lines） ────────────────────────────────────────────────

/** 1 行 1 JSON で追記する。maxBytes を超えたら `<log>.old` に回して新しく始める */
export async function appendJsonLine(logPath: string, entry: Record<string, unknown>, maxBytes = 512 * 1024): Promise<void> {
	await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
	try {
		const st = await fs.promises.stat(logPath);
		if (st.size > maxBytes) {
			await fs.promises.rename(logPath, `${logPath}.old`);
		}
	} catch { /* 無ければ新規 */ }
	await fs.promises.appendFile(logPath, JSON.stringify(entry) + '\n', 'utf-8');
}
