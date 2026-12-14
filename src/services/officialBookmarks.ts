// officialBookmarks.ts — Claude Code 公式 VS Code 拡張の「応答ブックマーク」を読み取る（v0.6.9）
//
// 公式拡張（2.1.286〜）は、応答 1 件ずつのブックマークを次の場所に保存している（非公開の内部形式）:
//   <エディタの globalStorage>/anthropic.claude-code/session-bookmarks/<sessionId>.json
//   { "updatedAt": number, "projects"?: string, "bookmarks": [{ "uuid": string, "addedAt": number, "writtenAt"?: number }] }
//   uuid は会話 JSONL の応答エントリの uuid。公式拡張は 1MB を上限に扱っている。
//
// 守ること:
//   - **一切書き込まない**（壊すと公式側のブックマークも消える）。stat / readdir / readFile（読み取り）だけを使う
//   - 形式違い・壊れたファイル・フォルダ無しは黙ってスキップ（通知は出さずログだけ）
//   - フォルダを監視して自動更新（fs.watch + デバウンス、監視できなければポーリング）
//
// vscode 非依存（単体テスト可能）。

import * as fs from 'fs';
import * as path from 'path';

export interface OfficialBookmark {
	uuid: string;
	addedAt: number;
	writtenAt?: number;
}

export interface OfficialBookmarkFile {
	sessionId: string;
	updatedAt: number;
	/** 公式拡張が見ていた ~/.claude/projects（省略されることがある） */
	projects?: string;
	bookmarks: OfficialBookmark[];
}

/** 公式拡張と同じ上限（これより大きいファイルは読まない） */
export const MAX_BOOKMARK_FILE_BYTES = 1024 * 1024;
/** 監視していても低頻度で読み直す間隔（fs.watch が黙って止まる場合への備え） */
const SAFETY_RECHECK_MS = 60_000;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type LogFn = (line: string) => void;

/**
 * 公式ブックマークのフォルダ。CSM の globalStorage（…/globalStorage/ratorin.claude-session-manager）と同じ親にある。
 * VS Code・Cursor・Antigravity など、どのエディタでも同じ求め方でよい。
 */
export function officialBookmarkDir(csmGlobalStoragePath: string): string {
	return path.join(path.dirname(csmGlobalStoragePath), 'anthropic.claude-code', 'session-bookmarks');
}

function isFiniteNumber(v: unknown): v is number {
	return typeof v === 'number' && Number.isFinite(v);
}

/** 1 ファイル分を検証して読む。形式が違えば null（理由は reason に） */
export function parseBookmarkFile(sessionId: string, raw: string): { file: OfficialBookmarkFile | null; reason?: string } {
	if (!SESSION_ID_RE.test(sessionId)) { return { file: null, reason: 'ファイル名がセッション ID の形ではない' }; }
	let data: unknown;
	try { data = JSON.parse(raw); } catch { return { file: null, reason: 'JSON として読めない' }; }
	if (!data || typeof data !== 'object' || Array.isArray(data)) { return { file: null, reason: 'トップレベルがオブジェクトではない' }; }
	const obj = data as Record<string, unknown>;
	if (!isFiniteNumber(obj.updatedAt)) { return { file: null, reason: 'updatedAt が数値ではない' }; }
	if (!Array.isArray(obj.bookmarks)) { return { file: null, reason: 'bookmarks が配列ではない' }; }
	if (obj.projects !== undefined && typeof obj.projects !== 'string') { return { file: null, reason: 'projects が文字列ではない' }; }

	const seen = new Set<string>();
	const bookmarks: OfficialBookmark[] = [];
	for (const b of obj.bookmarks) {
		// 個々の壊れた要素は捨てる（ファイル全体は読む）
		if (!b || typeof b !== 'object') { continue; }
		const e = b as Record<string, unknown>;
		if (typeof e.uuid !== 'string' || !e.uuid || seen.has(e.uuid)) { continue; }
		if (!isFiniteNumber(e.addedAt)) { continue; }
		seen.add(e.uuid);
		bookmarks.push({
			uuid: e.uuid,
			addedAt: e.addedAt,
			...(isFiniteNumber(e.writtenAt) ? { writtenAt: e.writtenAt } : {}),
		});
	}
	return {
		file: {
			sessionId,
			updatedAt: obj.updatedAt,
			...(typeof obj.projects === 'string' ? { projects: obj.projects } : {}),
			bookmarks,
		},
	};
}

/** フォルダ内の全ファイルを読む。フォルダが無ければ空。読めないファイルはログだけ残して飛ばす */
export async function readAllBookmarkFiles(dir: string, log: LogFn = () => { /* */ }): Promise<Map<string, OfficialBookmarkFile>> {
	return (await readAllBookmarkFilesDetailed(dir, log)).files;
}

/**
 * readAllBookmarkFiles の詳細版。読めなかった（壊れていた・一時的に開けなかった）ファイルのセッション ID も返す。
 * 公式拡張が書き込んでいる最中に読むと JSON が壊れて見えることがあるので、呼び出し側は前回の内容を保てる。
 */
export async function readAllBookmarkFilesDetailed(
	dir: string,
	log: LogFn = () => { /* */ },
): Promise<{ files: Map<string, OfficialBookmarkFile>; failed: Set<string>; dirMissing: boolean }> {
	const result = new Map<string, OfficialBookmarkFile>();
	const failed = new Set<string>();
	let names: string[];
	try {
		names = await fs.promises.readdir(dir);
	} catch (err) {
		const code = (err as { code?: string }).code;
		if (code !== 'ENOENT') { log(`公式ブックマークのフォルダを読めません（${code ?? err}）: ${dir}`); }
		return { files: result, failed, dirMissing: code === 'ENOENT' };
	}
	for (const name of names) {
		if (!name.endsWith('.json')) { continue; }
		const sessionId = name.slice(0, -5);
		const full = path.join(dir, name);
		try {
			const st = await fs.promises.stat(full);
			if (!st.isFile()) { continue; }
			if (st.size > MAX_BOOKMARK_FILE_BYTES) { log(`大きすぎるため読み飛ばしました（${st.size} バイト）: ${name}`); continue; }
			const raw = await fs.promises.readFile(full, 'utf-8');
			const { file, reason } = parseBookmarkFile(sessionId, raw);
			if (!file) {
				log(`形式が違うため読み飛ばしました（${reason}）: ${name}`);
				failed.add(sessionId);
				continue;
			}
			if (file.bookmarks.length > 0) { result.set(sessionId, file); }
		} catch (err) {
			const code = (err as { code?: string }).code;
			log(`読み込みに失敗したため読み飛ばしました（${code ?? err}）: ${name}`);
			if (code !== 'ENOENT') { failed.add(sessionId); } // 消えたファイルは「無い」が正しい
		}
	}
	return { files: result, failed, dirMissing: false };
}

/** 内容の変化を判定するための要約（更新日時と uuid の並び） */
function signatureOf(files: Map<string, OfficialBookmarkFile>): string {
	return [...files.values()]
		.map((f) => `${f.sessionId}:${f.bookmarks.map((b) => b.uuid).join(',')}`)
		.sort()
		.join('|');
}

export interface OfficialBookmarkStoreOptions {
	/** 変更通知をまとめる時間（ms） */
	debounceMs?: number;
	/** fs.watch が使えないとき・フォルダがまだ無いときの確認間隔（ms） */
	pollMs?: number;
	log?: LogFn;
}

/**
 * 公式ブックマークの読み取り専用ストア。start() で読み込みと監視を始める。
 * 内容が変わったときだけ onChange を呼ぶ。
 */
export class OfficialBookmarkStore {
	private files = new Map<string, OfficialBookmarkFile>();
	private signature = '';
	private watcher: fs.FSWatcher | undefined;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private debounceTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private loading: Promise<void> | undefined;
	// 読み込み中にもう一度読む必要が出たら立てる（終わってから 1 回だけ読み直す）
	private dirty = false;
	// fs.watch が黙って止まる場合（フォルダの削除・作り直し等）に備えた低頻度の確認
	private safetyTimer: ReturnType<typeof setInterval> | undefined;
	private readonly debounceMs: number;
	private readonly pollMs: number;
	private readonly log: LogFn;
	private readonly listeners = new Set<() => void>();

	constructor(public readonly dir: string, opts: OfficialBookmarkStoreOptions = {}) {
		this.debounceMs = opts.debounceMs ?? 300;
		this.pollMs = opts.pollMs ?? 15000;
		this.log = opts.log ?? (() => { /* */ });
	}

	/** 変更の購読。戻り値を呼ぶと解除 */
	onDidChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	async start(): Promise<void> {
		// 監視を先に始める（読み込み中の変更を取りこぼさない）
		this.startWatching();
		this.safetyTimer = setInterval(() => { void this.reload(); }, SAFETY_RECHECK_MS);
		(this.safetyTimer as { unref?: () => void }).unref?.();
		await this.reload();
	}

	/** 全ファイルを読み直す。内容が変わっていれば通知する。読み込み中に呼ばれたら、終わってからもう 1 回読む */
	reload(): Promise<void> {
		if (this.loading) {
			this.dirty = true;
			return this.loading;
		}
		this.loading = (async () => {
			try {
				do {
					this.dirty = false;
					const { files: next, failed } = await readAllBookmarkFilesDetailed(this.dir, this.log);
					if (this.disposed) { return; }
					// 読めなかったファイル（書き込み途中・一時的なロック）は前回の内容を保つ（一瞬消えて戻るのを防ぐ）
					for (const sid of failed) {
						const prev = this.files.get(sid);
						if (prev && !next.has(sid)) { next.set(sid, prev); }
					}
					const sig = signatureOf(next);
					this.files = next;
					if (sig !== this.signature) {
						this.signature = sig;
						for (const l of this.listeners) {
							try { l(); } catch { /* 購読側の失敗で止めない */ }
						}
					}
				} while (this.dirty && !this.disposed);
			} finally {
				this.loading = undefined;
			}
		})();
		return this.loading;
	}

	private scheduleReload(): void {
		if (this.disposed) { return; }
		if (this.debounceTimer) { clearTimeout(this.debounceTimer); }
		this.debounceTimer = setTimeout(() => { void this.reload(); }, this.debounceMs);
	}

	private startWatching(): void {
		if (this.disposed) { return; }
		try {
			this.watcher = fs.watch(this.dir, { persistent: false }, () => this.scheduleReload());
			this.watcher.on('error', (err) => {
				this.log(`フォルダの監視が止まりました（${(err as { code?: string }).code ?? err}）。ポーリングに切り替えます`);
				this.watcher?.close();
				this.watcher = undefined;
				this.startPolling();
			});
		} catch (err) {
			// フォルダがまだ無い（公式拡張でブックマークを使ったことが無い）等 → できるまでポーリング
			const code = (err as { code?: string }).code;
			if (code !== 'ENOENT') { this.log(`フォルダを監視できません（${code ?? err}）。ポーリングにします`); }
			this.startPolling();
		}
	}

	private startPolling(): void {
		if (this.pollTimer || this.disposed) { return; }
		this.pollTimer = setInterval(() => {
			void this.reload().then(() => {
				// フォルダができたら監視に切り替える
				if (!this.watcher && fs.existsSync(this.dir)) {
					if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined; }
					this.startWatching();
				}
			});
		}, this.pollMs);
		const t = this.pollTimer as { unref?: () => void };
		t.unref?.();
	}

	/** セッション ID → ブックマーク（コピーを返す） */
	getAll(): Map<string, OfficialBookmarkFile> {
		return new Map(this.files);
	}

	getForSession(sessionId: string): OfficialBookmark[] {
		return [...(this.files.get(sessionId)?.bookmarks ?? [])];
	}

	getUuidsForSession(sessionId: string): Set<string> {
		return new Set(this.getForSession(sessionId).map((b) => b.uuid));
	}

	countForSession(sessionId: string): number {
		return this.files.get(sessionId)?.bookmarks.length ?? 0;
	}

	dispose(): void {
		this.disposed = true;
		this.listeners.clear();
		if (this.debounceTimer) { clearTimeout(this.debounceTimer); }
		if (this.pollTimer) { clearInterval(this.pollTimer); }
		if (this.safetyTimer) { clearInterval(this.safetyTimer); }
		this.watcher?.close();
		this.watcher = undefined;
	}
}

// 拡張全体で 1 つだけ使う（会話ビューア・一覧から参照する）
let sharedStore: OfficialBookmarkStore | undefined;

export function setSharedOfficialBookmarkStore(store: OfficialBookmarkStore | undefined): void {
	sharedStore = store;
}

export function getSharedOfficialBookmarkStore(): OfficialBookmarkStore | undefined {
	return sharedStore;
}
