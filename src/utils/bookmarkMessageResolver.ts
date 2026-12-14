// bookmarkMessageResolver.ts — ブックマークの uuid から会話 JSONL の該当エントリ（本文の冒頭・日時）を探す（v0.6.9）
//
// 会話ファイルは 600MB を超えることがあるので、次の工夫で読む量と計算量を抑える:
//   - 探す uuid は Set にし、各行の `"uuid":"…"` の値を取り出して照合する（行 × uuid 数の比較をしない）
//   - 探しているものが全部見つかったらその場で読むのをやめる（エントリの uuid は自分の行が最初に現れる）
//   - 長い 1 行（ツール結果など）は改行が来るまで断片を溜め、1 回だけ結合する
//   - ファイルごとに結果を覚え、見つからなかったものは追記された部分だけを探し直す
//   - 縮んだ・同じ大きさで書き直された（更新日時だけ変わった）ファイルは最初から読み直す
//   - 走査は拡張全体で 1 本ずつ（同時に何本も読んで I/O を詰まらせない・同じファイルを二重に読まない）
// 見つからない（圧縮・巻き戻し・削除など）ときは found=false を返す。
//
// vscode 非依存（単体テスト可能）。

import * as fs from 'fs';
import * as path from 'path';

export interface ResolvedBookmarkMessage {
	found: boolean;
	/** 本文の冒頭 1 行（見つからない・本文が無いときは空） */
	firstLine: string;
	timestamp?: Date;
	role?: 'user' | 'assistant' | 'other';
}

interface CacheEntry {
	size: number;
	mtimeMs: number;
	/** [0, scannedBytes) は、searched のうち未発見のものについて探し終えている */
	scannedBytes: number;
	searched: Set<string>;
	found: Map<string, ResolvedBookmarkMessage>;
}

const MAX_CACHE_FILES = 64;
const FIRST_LINE_MAX = 120;
const UUID_KEY = Buffer.from('"uuid":"');
const QUOTE = 0x22;
const NEWLINE = 0x0a;
const cache = new Map<string, CacheEntry>();
// 走査を 1 本ずつに並べる
let chain: Promise<unknown> = Promise.resolve();

/** テスト用: キャッシュを空にする */
export function clearBookmarkMessageCache(): void {
	cache.clear();
}

function firstLineOf(entry: Record<string, unknown>): string {
	const msg = entry.message as { content?: unknown } | undefined;
	const content = msg?.content;
	const texts: string[] = [];
	const tools: string[] = [];
	if (typeof content === 'string') {
		texts.push(content);
	} else if (Array.isArray(content)) {
		for (const b of content as Array<Record<string, unknown>>) {
			if (b && b.type === 'text' && typeof b.text === 'string') { texts.push(b.text); }
			if (b && b.type === 'tool_use' && typeof b.name === 'string') { tools.push(b.name); }
		}
	}
	const line = texts.join('\n').split('\n').map((l) => l.trim()).find((l) => l.length > 0);
	if (line) { return line.length > FIRST_LINE_MAX ? line.slice(0, FIRST_LINE_MAX) + '…' : line; }
	if (tools.length > 0) { return `（ツール: ${[...new Set(tools)].slice(0, 3).join(', ')}）`; }
	return '（本文なし）';
}

function toResolved(entry: Record<string, unknown>): ResolvedBookmarkMessage {
	const ts = typeof entry.timestamp === 'string' ? new Date(entry.timestamp) : undefined;
	const role = entry.type === 'assistant' ? 'assistant' : entry.type === 'user' ? 'user' : 'other';
	return {
		found: true,
		firstLine: firstLineOf(entry),
		timestamp: ts && !Number.isNaN(ts.getTime()) ? ts : undefined,
		role,
	};
}

/** 行の中の `"uuid":"…"` の値に、探している uuid があるか（JSON として読む前の絞り込み） */
function lineMentionsWanted(line: Buffer, wanted: ReadonlySet<string>): boolean {
	let p = line.indexOf(UUID_KEY);
	while (p !== -1) {
		const s = p + UUID_KEY.length;
		const e = line.indexOf(QUOTE, s);
		if (e === -1) { return false; }
		if (e - s <= 128 && wanted.has(line.toString('latin1', s, e))) { return true; }
		p = line.indexOf(UUID_KEY, e);
	}
	return false;
}

function tryRecord(line: Buffer, wanted: ReadonlySet<string>, found: Map<string, ResolvedBookmarkMessage>): void {
	if (!lineMentionsWanted(line, wanted)) { return; }
	try {
		const entry = JSON.parse(line.toString('utf-8')) as Record<string, unknown>;
		if (typeof entry.uuid === 'string' && wanted.has(entry.uuid) && !found.has(entry.uuid)) {
			found.set(entry.uuid, toResolved(entry));
		}
	} catch { /* 壊れた行・書き込み途中は飛ばす */ }
}

/**
 * [start, end) を行単位で読み、wanted の uuid を持つエントリを集める。
 * 全部見つかったら途中でやめる（complete=false）。最後まで読んだら complete=true で、
 * scannedBytes は最後の完全な行の直後の位置（途中で切れた最終行は次回に回す）。
 */
async function scanRange(
	filePath: string,
	start: number,
	end: number,
	wanted: ReadonlySet<string>,
): Promise<{ found: Map<string, ResolvedBookmarkMessage>; scannedBytes: number; complete: boolean }> {
	const found = new Map<string, ResolvedBookmarkMessage>();
	if (end <= start || wanted.size === 0) { return { found, scannedBytes: Math.max(start, end), complete: true }; }
	const stream = fs.createReadStream(filePath, { start, end: end - 1, highWaterMark: 1 << 20 });
	let pending: Buffer[] = [];
	let chunkStart = start;
	let completeUpTo = start;
	try {
		for await (const chunk of stream as AsyncIterable<Buffer>) {
			let lineStart = 0;
			let nl = chunk.indexOf(NEWLINE);
			while (nl !== -1) {
				const piece = chunk.subarray(lineStart, nl);
				const line = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
				pending = [];
				tryRecord(line, wanted, found);
				completeUpTo = chunkStart + nl + 1;
				lineStart = nl + 1;
				nl = chunk.indexOf(NEWLINE, lineStart);
			}
			if (lineStart < chunk.length) { pending.push(chunk.subarray(lineStart)); }
			chunkStart += chunk.length;
			if (found.size === wanted.size) {
				return { found, scannedBytes: completeUpTo, complete: false };
			}
		}
	} finally {
		stream.destroy();
	}
	// 改行で終わっていない最終行（書き込み中かもしれない）も 1 度は見る
	if (pending.length > 0) { tryRecord(Buffer.concat(pending), wanted, found); }
	return { found, scannedBytes: completeUpTo, complete: true };
}

async function resolveNow(filePath: string, uuids: readonly string[]): Promise<Map<string, ResolvedBookmarkMessage>> {
	const result = new Map<string, ResolvedBookmarkMessage>();
	const notFound: ResolvedBookmarkMessage = { found: false, firstLine: '' };
	let st: fs.Stats;
	try {
		st = await fs.promises.stat(filePath);
	} catch {
		for (const u of uuids) { result.set(u, notFound); }
		return result;
	}

	let entry = cache.get(filePath);
	// 縮んだ・同じ大きさで書き直された（追記なら大きくなる）ファイルは最初から
	if (entry && (st.size < entry.size || (st.size === entry.size && st.mtimeMs !== entry.mtimeMs))) { entry = undefined; }
	if (!entry) {
		entry = { size: 0, mtimeMs: 0, scannedBytes: 0, searched: new Set(), found: new Map() };
	}
	const e = entry;
	const missingSearched = (): string[] => [...e.searched].filter((u) => !e.found.has(u));
	const neverSearched = uuids.filter((u) => !e.searched.has(u));

	if (neverSearched.length > 0) {
		// 初めての uuid がある → 先頭から、未発見のもの全部をまとめて探す
		const wanted = new Set([...neverSearched, ...missingSearched()]);
		const scan = await scanRange(filePath, 0, st.size, wanted);
		for (const [u, r] of scan.found) { e.found.set(u, r); }
		for (const u of wanted) { e.searched.add(u); }
		// 途中でやめた場合は未発見が無いので、位置は不変条件に関係しない
		e.scannedBytes = scan.complete ? scan.scannedBytes : Math.max(e.scannedBytes, scan.scannedBytes);
	} else if (uuids.some((u) => !e.found.has(u)) && st.size > e.scannedBytes) {
		// 前回見つからなかったもの → 追記された部分だけ（今回の要求に無い未発見分も一緒に探して不変条件を保つ）
		const wanted = new Set(missingSearched());
		const scan = await scanRange(filePath, e.scannedBytes, st.size, wanted);
		for (const [u, r] of scan.found) { e.found.set(u, r); }
		if (scan.complete) { e.scannedBytes = scan.scannedBytes; }
	}
	e.size = st.size;
	e.mtimeMs = st.mtimeMs;

	// LRU っぽく末尾へ（古いものから捨てる）
	cache.delete(filePath);
	cache.set(filePath, e);
	while (cache.size > MAX_CACHE_FILES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) { break; }
		cache.delete(oldest);
	}

	for (const u of uuids) { result.set(u, e.found.get(u) ?? notFound); }
	return result;
}

/** 会話ファイル内で uuid を探す。結果は uuid → 解決結果（見つからなければ found=false）。走査は 1 本ずつ */
export function resolveBookmarkMessages(
	filePath: string,
	uuids: readonly string[],
): Promise<Map<string, ResolvedBookmarkMessage>> {
	const run = (): Promise<Map<string, ResolvedBookmarkMessage>> => resolveNow(filePath, uuids);
	const next = chain.then(run, run);
	chain = next.catch(() => undefined);
	return next;
}

/**
 * 公式ブックマークの `projects`（外部データ）として使ってよいフォルダか。
 * 絶対パスで、ネットワーク共有（\\server\share・//server/share）ではないものだけ
 * （UNC を読みに行くと Windows が認証情報を送ってしまうため）。
 */
export function isSafeProjectsDir(dir: string): boolean {
	if (!dir || /^(\\\\|\/\/)/.test(dir)) { return false; }
	return path.isAbsolute(dir);
}

async function exists(p: string): Promise<boolean> {
	try { await fs.promises.access(p); return true; } catch { return false; }
}

// sessionId → 会話ファイル（見つかったものだけ覚える）
const sessionFileCache = new Map<string, string>();

/**
 * `<projects>/<任意のフォルダ>/<sessionId>.jsonl` を探す。
 * projectsDirs は公式ブックマークの `projects` と ~/.claude/projects など（重複・安全でないものは除く）。
 */
export async function findSessionJsonl(sessionId: string, projectsDirs: readonly string[]): Promise<string | undefined> {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) { return undefined; }
	const cached = sessionFileCache.get(sessionId);
	if (cached && await exists(cached)) { return cached; }
	const seen = new Set<string>();
	for (const dir of projectsDirs) {
		if (!isSafeProjectsDir(dir)) { continue; }
		const key = path.resolve(dir).toLowerCase();
		if (seen.has(key)) { continue; }
		seen.add(key);
		let subdirs: fs.Dirent[];
		try { subdirs = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
		for (const d of subdirs) {
			if (!d.isDirectory()) { continue; }
			const candidate = path.join(dir, d.name, `${sessionId}.jsonl`);
			if (await exists(candidate)) {
				sessionFileCache.set(sessionId, candidate);
				return candidate;
			}
		}
	}
	return undefined;
}
