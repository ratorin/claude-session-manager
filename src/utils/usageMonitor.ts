import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as https from 'https';
import * as vscode from 'vscode';

// 利用率データ
export interface UsageData {
	usage5h: number;    // 5時間利用率（%）。応答に 5 時間枠が無いときは -1（0% とは表示しない）。
	                    //   Ultra プランでは 5 時間枠が廃止されヘッダが返らない（v0.6.6 で判明）

	usage7d: number;    // 7日利用率（%）。v0.6.5: 応答に無いときは -1
	reset5h: number;    // 5時間リセット時刻（Unix秒）
	reset7d: number;    // 7日リセット時刻（Unix秒）
	// T2.22: Sonnet 5d / Opus 5d（取得できない場合は -1）
	usageSonnet5d: number;  // Sonnet 5日間利用率（%）
	resetSonnet5d: number;  // Sonnet 5日リセット時刻（Unix秒）
	usageOpus5d: number;    // Opus 5日間利用率（%）
	resetOpus5d: number;    // Opus 5日リセット時刻（Unix秒）
	// v0.5.22: Fable 5d（投機的追加 — ヘッダ非提供時は -1 でグレースフルフォールバック）
	usageFable5d: number;   // Fable 5日間利用率（%、-1 = ヘッダ未提供）
	resetFable5d: number;   // Fable 5日リセット時刻（Unix秒、0 = ヘッダ未提供）
	// 追加分（overage）。取得できない場合は overageUtilization = -1
	overageUtilization: number;  // 追加分の利用率（%）
	overageStatus: string;       // 追加分の状態（allowed 等）
	overageReset: number;        // 追加分リセット時刻（Unix秒）
	fetchedAt: number;  // 取得時刻（ms）
	// v0.6.5
	representativeClaim?: string;  // 制限判定の代表枠（five_hour / seven_day 等。anthropic-ratelimit-unified-representative-claim）
	unifiedStatus?: string;        // allowed / rejected 等（anthropic-ratelimit-unified-status）
	limitReached?: boolean;        // HTTP 429 かつ利用率ヘッダあり ＝ 実際に上限に達している
	model?: string;                // 計測に使ったモデル
}

// ===================================================================
// v0.6.5: 計測モデル
// ===================================================================

/**
 * 利用率の計測に使うモデルの候補（先頭から順に試す）。
 *
 * 利用率は Messages API のレスポンスヘッダ（anthropic-ratelimit-unified-*）からしか取れないため、
 * 1 トークンだけのリクエストを送ってヘッダを読む。どのモデルでもヘッダは同じなので、最小のモデルで足りる。
 *
 * ⚠️ v0.6.4 で claude-haiku-5-5 に切り替えたところ、OAuth トークン（Claude Code 以外のクライアント）からの
 *    呼び出しが一律 HTTP 429（利用率ヘッダなし）になり、利用率が一切取れなくなった（2026-10-26〜11-03）。
 *    同じトークンで claude-haiku-4-5-20251001 / claude-haiku-4-5 は HTTP 200（2026-11-03 実測）。
 *    1 つのモデルに固定すると同種の事故で沈黙するため、候補を並べて
 *    「429/404 かつ利用率ヘッダなし」のときは次の候補に切り替える（成功したモデルを記憶する）。
 */
export const USAGE_PROBE_MODELS: readonly string[] = Object.freeze([
	'claude-haiku-4-5-20251001',
	'claude-haiku-4-5',
	'claude-haiku-5-5', // 2026-11 時点では OAuth から 429。将来受け付けられた場合のための最後の候補
]);

/** 記憶しているモデルを先頭にした試行順を返す（候補外のモデルは無視） */
export function orderProbeModels(remembered: string | undefined, candidates: readonly string[] = USAGE_PROBE_MODELS): string[] {
	if (remembered && candidates.includes(remembered)) {
		return [remembered, ...candidates.filter((m) => m !== remembered)];
	}
	return [...candidates];
}

// ===================================================================
// v0.6.5: レスポンス解析（純粋関数）
// ===================================================================

export type UsageFetchKind =
	| 'ok'         // 利用率を取得できた（HTTP 200、または HTTP 429 でも利用率ヘッダあり＝上限到達）
	| 'rejected'   // HTTP 429/404 かつ利用率ヘッダなし ＝ 計測用リクエストがこのモデルでは拒否された（次の候補へ）
	| 'auth'       // HTTP 401
	| 'forbidden'  // HTTP 403
	| 'no-data'    // HTTP 200 だが利用率ヘッダなし
	| 'error';     // その他の HTTP エラー・ネットワークエラー

export interface ParsedUsageResponse {
	kind: UsageFetchKind;
	statusCode: number;       // 0 = ネットワークエラー
	data: UsageData | null;
	retryAfterSec: number;    // retry-after ヘッダ（無ければ 0）
	detail: string;           // ユーザー向けの説明
}

type HeaderBag = Record<string, string | string[] | undefined>;

function headerValue(headers: HeaderBag, key: string): string | undefined {
	const v = headers[key];
	return Array.isArray(v) ? v[0] : v;
}

function headerNum(headers: HeaderBag, keys: string[]): number {
	for (const k of keys) {
		const v = parseFloat(headerValue(headers, k) ?? '');
		if (!isNaN(v)) { return v; }
	}
	return NaN;
}

/** anthropic-ratelimit-unified-* ヘッダが 1 つでもあるか（ステータスコードに関係なく判定する） */
export function hasUnifiedHeaders(headers: HeaderBag): boolean {
	return Object.keys(headers).some((k) => k.toLowerCase().startsWith('anthropic-ratelimit-unified-'));
}

// API は 0〜1 の小数（例: 0.91 = 91%）。まれに 1 を超える値が返るので 100% で頭打ちにする
//   （CC 2.1.299 で /usage の「100% 超」表示が修正されたのと同じ対処）
function toPct(raw: number, whenMissing: number): number {
	return isNaN(raw) ? whenMissing : Math.min(100, Math.round(raw * 1000) / 10);
}

/** 代表枠（representative-claim）の名前 → 上限到達時に 100% にする UsageData の項目 */
const CLAIM_TO_USAGE_FIELD: Record<string, 'usage5h' | 'usage7d'> = {
	five_hour: 'usage5h',
	seven_day: 'usage7d',
};

/** 代表枠名の日本語表示 */
export function claimLabel(claim: string | undefined): string {
	switch (claim) {
		case 'five_hour': return '5時間枠';
		case 'seven_day': return '7日間枠';
		case undefined: case '': return '不明';
		default: return claim;
	}
}

/**
 * 利用率計測リクエストの応答を解釈する。
 *
 * - 利用率ヘッダ（anthropic-ratelimit-unified-*）は**ステータスコードに関係なく**読む。
 *   HTTP 429 でもヘッダがあれば「実際に上限に達した」ので『取得失敗』ではなく利用率（100%）を返す。
 * - HTTP 429/404 でヘッダが無いのは「計測用リクエストそのものが拒否された」状態（kind = 'rejected'）。
 *   呼び出し側は次の候補モデルで試す。
 */
export function parseUsageResponse(statusCode: number, headers: HeaderBag, now: number = Date.now()): ParsedUsageResponse {
	const retryAfterRaw = parseFloat(headerValue(headers, 'retry-after') ?? '');
	const retryAfterSec = isNaN(retryAfterRaw) || retryAfterRaw < 0 ? 0 : retryAfterRaw;
	const unified = hasUnifiedHeaders(headers);
	const base = { statusCode, retryAfterSec };

	if (statusCode === 401) {
		return { ...base, kind: 'auth', data: null, detail: 'HTTP 401: トークン期限切れの可能性。Claude Code を一度起動して再認証してください' };
	}
	if (statusCode === 403) {
		return { ...base, kind: 'forbidden', data: null, detail: 'HTTP 403: アクセス拒否' };
	}
	if ((statusCode === 429 || statusCode === 404) && !unified) {
		return {
			...base, kind: 'rejected', data: null,
			detail: statusCode === 404
				? 'HTTP 404: 計測に使うモデルが見つかりません'
				: 'HTTP 429（利用率ヘッダなし）: 利用上限ではなく、計測用リクエストが拒否されています',
		};
	}
	if (statusCode !== 200 && !(statusCode === 429 && unified)) {
		return { ...base, kind: 'error', data: null, detail: `HTTP ${statusCode}` };
	}
	if (!unified) {
		return { ...base, kind: 'no-data', data: null, detail: 'レスポンスヘッダーに利用率情報なし' };
	}

	const limitReached = statusCode === 429;

	const raw5h = headerNum(headers, ['anthropic-ratelimit-unified-5h-utilization']);
	const raw7d = headerNum(headers, ['anthropic-ratelimit-unified-7d-utilization']);
	const reset5h = headerNum(headers, ['anthropic-ratelimit-unified-5h-reset']);
	const reset7d = headerNum(headers, ['anthropic-ratelimit-unified-7d-reset']);
	// T2.22: Sonnet 5d / Opus 5d — 複数の候補ヘッダを試みる
	const rawSonnet5d   = headerNum(headers, ['anthropic-ratelimit-claude-sonnet-5d-utilization', 'anthropic-ratelimit-sonnet-5d-utilization', 'anthropic-ratelimit-unified-sonnet-5d-utilization']);
	const rawOpus5d     = headerNum(headers, ['anthropic-ratelimit-claude-opus-5d-utilization',   'anthropic-ratelimit-opus-5d-utilization',   'anthropic-ratelimit-unified-opus-5d-utilization']);
	const resetSonnet5d = headerNum(headers, ['anthropic-ratelimit-claude-sonnet-5d-reset',       'anthropic-ratelimit-sonnet-5d-reset',       'anthropic-ratelimit-unified-sonnet-5d-reset']);
	const resetOpus5d   = headerNum(headers, ['anthropic-ratelimit-claude-opus-5d-reset',         'anthropic-ratelimit-opus-5d-reset',         'anthropic-ratelimit-unified-opus-5d-reset']);
	// v0.5.22: Fable 5d を投機的に取得（ヘッダ非提供時は -1 でグレースフルフォールバック）
	const rawFable5d    = headerNum(headers, ['anthropic-ratelimit-claude-fable-5d-utilization', 'anthropic-ratelimit-fable-5d-utilization', 'anthropic-ratelimit-unified-fable-5d-utilization']);
	const resetFable5d  = headerNum(headers, ['anthropic-ratelimit-claude-fable-5d-reset',        'anthropic-ratelimit-fable-5d-reset',        'anthropic-ratelimit-unified-fable-5d-reset']);
	// 追加分（overage）: 利用率 / 状態 / リセット
	const rawOverage   = headerNum(headers, ['anthropic-ratelimit-unified-overage-utilization']);
	const resetOverage = headerNum(headers, ['anthropic-ratelimit-unified-overage-reset']);
	const overageStatus = headerValue(headers, 'anthropic-ratelimit-unified-overage-status') || '';
	const representativeClaim = headerValue(headers, 'anthropic-ratelimit-unified-representative-claim') || '';
	const unifiedStatus = headerValue(headers, 'anthropic-ratelimit-unified-status') || '';

	const data: UsageData = {
		usage5h: toPct(raw5h, -1),
		usage7d: toPct(raw7d, -1),
		reset5h: isNaN(reset5h) ? 0 : reset5h,
		reset7d: isNaN(reset7d) ? 0 : reset7d,
		usageSonnet5d: toPct(rawSonnet5d, -1),
		resetSonnet5d: isNaN(resetSonnet5d) ? 0 : resetSonnet5d,
		usageOpus5d: toPct(rawOpus5d, -1),
		resetOpus5d: isNaN(resetOpus5d) ? 0 : resetOpus5d,
		usageFable5d: toPct(rawFable5d, -1),
		resetFable5d: isNaN(resetFable5d) ? 0 : resetFable5d,
		overageUtilization: toPct(rawOverage, -1),
		overageStatus,
		overageReset: isNaN(resetOverage) ? 0 : resetOverage,
		fetchedAt: now,
		representativeClaim: representativeClaim || undefined,
		unifiedStatus: unifiedStatus || undefined,
		limitReached,
	};

	const windows = [data.usage5h, data.usage7d, data.usageSonnet5d, data.usageOpus5d, data.usageFable5d];
	if (!limitReached && windows.every((u) => u < 0)) {
		return { ...base, kind: 'no-data', data: null, detail: 'レスポンスヘッダーに利用率情報なし' };
	}

	// 上限到達（429 + ヘッダ）なのにどの枠も 100% 未満なら、代表枠を 100% とみなす。
	// 代表枠が不明なら、応答にある 5 時間枠 → 無ければ 7 日枠。
	// v0.6.6: 5 時間枠が応答に無いとき（Ultra プランでは 5 時間枠そのものが廃止）は、存在しない 5 時間枠を
	//   100% にせず 7 日枠に倒す（旧: 5h・7d とも無いと 5h を 100% にしていた）。
	if (limitReached && Math.max(...windows) < 100) {
		const field = CLAIM_TO_USAGE_FIELD[representativeClaim] ?? (data.usage5h >= 0 ? 'usage5h' : 'usage7d');
		data[field] = 100;
	}

	return {
		...base, kind: 'ok', data,
		detail: limitReached ? `HTTP 429: 利用上限に到達（代表枠: ${claimLabel(representativeClaim)}）` : '',
	};
}

// ===================================================================
// v0.6.5: バックオフ / ウィンドウ間共有（純粋関数）
// ===================================================================

/** 連続失敗時の最大待ち（retry-after が無い場合） */
export const USAGE_MAX_BACKOFF_MS = 60 * 60 * 1000;
/** retry-after を尊重するときの上限（極端に長い値で永久に止まらないように） */
export const USAGE_MAX_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * 次に API を呼んでよいまでの待ち時間（ms）。
 * - retry-after があればそれを尊重（通常の更新間隔より短くはしない、上限 6 時間）
 * - 無ければ 更新間隔 × 2^(連続失敗回数-1)、上限 1 時間（5 分 → 10 → 20 → 40 → 60 → 60 …）
 */
export function computeBackoffMs(consecutiveFailures: number, baseIntervalMs: number, retryAfterSec = 0): number {
	if (retryAfterSec > 0) {
		return Math.min(Math.max(retryAfterSec * 1000, baseIntervalMs), USAGE_MAX_RETRY_AFTER_MS);
	}
	if (consecutiveFailures <= 0) { return baseIntervalMs; }
	const factor = Math.pow(2, Math.min(consecutiveFailures - 1, 20));
	return Math.min(baseIntervalMs * factor, Math.max(USAGE_MAX_BACKOFF_MS, baseIntervalMs));
}

/** 全ウィンドウで共有する計測結果（拡張の globalStorage に JSON で置く） */
export interface UsageCache {
	version: 1;
	lastAttemptAt: number;        // 最後に API を呼んだ時刻（ms）
	nextAllowedAt: number;        // これより前は API を呼ばない（バックオフ。0 = 制限なし）
	consecutiveFailures: number;  // 連続失敗回数
	model?: string;               // 最後に成功した計測モデル
	triedModels?: string[];       // 最後の取得で試したモデル
	result?: ParsedUsageResponse; // 最後の結果（他のウィンドウはこれを表示する）
}

export type FetchDecision = 'fetch' | 'use-cache' | 'backoff';

/**
 * API を呼ぶか、共有結果を使うかを決める。
 * - 手動更新（force）は常に呼ぶ
 * - バックオフ中は呼ばない
 * - 他のウィンドウが更新間隔内に取得済みなら、その結果を使う（3 ウィンドウ開いても呼び出しは間隔あたり約 1 回）
 */
export function decideFetch(cache: UsageCache | null, now: number, minGapMs: number, force: boolean): FetchDecision {
	if (force || !cache) { return 'fetch'; }
	if (cache.nextAllowedAt > 0 && now < cache.nextAllowedAt) { return 'backoff'; }
	if (cache.result && now - cache.lastAttemptAt < minGapMs) { return 'use-cache'; }
	return 'fetch';
}

// ===================================================================
// 表示
// ===================================================================

/**
 * リセット時刻を時計表示に（CC 2.1.312 の「Resets at 3:10 PM」表示に合わせる）。
 * 今日なら "15:10"、別の日なら "11/5 15:10"。0 なら ''。
 */
export function formatResetClock(resetUnixSec: number, now: Date = new Date()): string {
	if (!resetUnixSec) { return ''; }
	const d = new Date(resetUnixSec * 1000);
	const hh = String(d.getHours()).padStart(2, '0');
	const mm = String(d.getMinutes()).padStart(2, '0');
	return d.toDateString() === now.toDateString() ? `${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

// リセットまでの残り時間を人間が読める形式に変換
function formatTimeRemaining(resetUnixSec: number): string {
	if (!resetUnixSec) { return '?'; }
	const nowSec = Date.now() / 1000;
	const diffSec = Math.max(0, resetUnixSec - nowSec);
	const days = Math.floor(diffSec / 86400);
	const hours = Math.floor((diffSec % 86400) / 3600);
	const minutes = Math.floor((diffSec % 3600) / 60);

	if (days > 0) {
		return `${days}d${hours}h`;
	}
	if (hours > 0) {
		const m = minutes > 0 ? `.${Math.floor(minutes / 6)}` : '';
		return `${hours}${m}h`;
	}
	return `${minutes}m`;
}

/** ツールチップ用: 「21%（リセット 15:10・あと 2.3h）」 */
function describeWindow(usage: number, reset: number): string {
	if (usage < 0) { return '—（今回の応答に情報なし）'; }
	if (!reset) { return `${fmtPct(usage)}%`; }
	return `${fmtPct(usage)}%（リセット ${formatResetClock(reset)}・あと ${formatTimeRemaining(reset)}）`;
}

/**
 * v0.6.6: 5 時間枠のツールチップ文言。
 * Ultra プランでは 5 時間枠（5 時間ごとのリセット）が廃止され、API も 5 時間枠のヘッダを返さない。
 * 他のプランでは返るので、ヘッダがあれば従来どおり利用率とリセット時刻を出す。
 * ※ プランはここでは判定しない（認証ファイルの区分名と「Ultra」の対応が確かでないため）。
 */
export const FIVE_HOUR_ABSENT_TEXT = 'なし（Ultra プランでは 5 時間枠が廃止されています）';
export function describeFiveHourWindow(usage: number, reset: number): string {
	return usage < 0 ? FIVE_HOUR_ABSENT_TEXT : describeWindow(usage, reset);
}

/**
 * 警告色（80% / 95%）の判定に使う利用率の一覧。
 * 応答に無い枠（-1。Ultra の 5 時間枠など）は含めない。
 */
export function alertUsages(data: UsageData, show5d: boolean): number[] {
	const list = [data.usage5h, data.usage7d].filter((u) => u >= 0);
	if (show5d) {
		for (const c of USAGE_MULTIDAY_COLUMNS) {
			const u = c.getUsage(data);
			if (u >= 0) { list.push(u); }
		}
	}
	return list;
}

// パーセント値をフォーマット（整数なら小数点なし、小数なら1桁）
function fmtPct(v: number): string {
	return v % 1 === 0 ? `${v}` : v.toFixed(1);
}

// v0.5.17 §4-2: 5d 列を配列駆動化（Fable 5d 枠が将来追加される場合、この配列に 1 行足すだけで済む）。
// v0.5.22: fable-5d 列を投機的に追加。ヘッダ非提供時は getUsage が -1 を返し、既存の
//   >=0 判定で自動的に非表示（グレースフルフォールバック）。
// 各列は `getUsage(data)` / `getReset(data)` / `label`（表示上の 1 文字）で自己完結する。
interface UsageMultiDayColumn {
	key: 'sonnet-5d' | 'opus-5d' | 'fable-5d';
	label: string;                     // ステータスバー用の 1 文字（S/O/F 等）
	longLabel: string;                 // tooltip 用の日本語ラベル
	getUsage(data: UsageData): number; // <0 なら「データなし」
	getReset(data: UsageData): number; // Unix 秒
}
export const USAGE_MULTIDAY_COLUMNS: readonly UsageMultiDayColumn[] = [
	{ key: 'sonnet-5d', label: 'S', longLabel: 'Sonnet 5日',
		getUsage: (d) => d.usageSonnet5d, getReset: (d) => d.resetSonnet5d },
	{ key: 'opus-5d', label: 'O', longLabel: 'Opus 5日',
		getUsage: (d) => d.usageOpus5d,   getReset: (d) => d.resetOpus5d },
	{ key: 'fable-5d', label: 'F', longLabel: 'Fable 5日',
		getUsage: (d) => d.usageFable5d,  getReset: (d) => d.resetFable5d },
];

export type StatusBarStyle = 'full' | 'compact' | 'max-only';

/**
 * 利用率の表示テキストを生成（T2.23 / v0.5.17 §4-2）
 * show5d=true:  "5% 4.5h / S 3% 5d20h / O 20% 5d10h"
 * show5d=false: "5% 4.5h / 7% 7d"
 * v0.6.5: 5 時間枠が応答に無い（-1。Ultra プランでは 5 時間枠が廃止）ときはその枠を出さず、7 日枠に「7d」ラベルを付ける
 *         例: "7d 9% 6d10h"（0% と誤表示しない）
 * style:
 *   - 'full'     : 現状維持（%表記 + リセット時刻）
 *   - 'compact'  : リセット時刻を省略し % のみ  例: "5% / 7% / S 3% / O 20%"
 *   - 'max-only' : 最も逼迫している1枠のみ表示 例: "O 20% 5d10h"
 */
export function formatUsageText(data: UsageData, show5d = true, style: StatusBarStyle = 'full'): string {
	// 内部型: 1 セグメントぶんの情報
	interface Seg { label: string; usage: number; reset: number; }
	const segs: Seg[] = [];
	const has5h = data.usage5h >= 0;
	if (has5h) {
		segs.push({ label: '', usage: data.usage5h, reset: data.reset5h }); // 5h は無ラベル（base）
	}
	// 5d 有無で残りセグメントを追加
	const activeCols = show5d
		? USAGE_MULTIDAY_COLUMNS.filter((c) => c.getUsage(data) >= 0)
		: [];
	if (activeCols.length === 0) {
		// 従来フォーマット: 5h / 7d（5h が無いときは 7d にラベルを付けて区別）
		if (data.usage7d >= 0) {
			segs.push({ label: has5h ? '' : '7d', usage: data.usage7d, reset: data.reset7d });
		}
	} else {
		for (const c of activeCols) {
			segs.push({ label: c.label, usage: c.getUsage(data), reset: c.getReset(data) });
		}
	}
	if (segs.length === 0) { return '—'; }

	function fmtSeg(s: Seg): string {
		const labelPrefix = s.label ? `${s.label} ` : '';
		if (style === 'compact') {
			return `${labelPrefix}${fmtPct(s.usage)}%`;
		}
		return `${labelPrefix}${fmtPct(s.usage)}% ${formatTimeRemaining(s.reset)}`;
	}

	if (style === 'max-only') {
		// 最逼迫の 1 枠のみ（同率のときは配列順で先勝ち）
		let top = segs[0];
		for (const s of segs) { if (s.usage > top.usage) { top = s; } }
		return fmtSeg(top);
	}

	return segs.map(fmtSeg).join(' / ');
}

/**
 * 追加分（overage）のステータスバー用テキスト。データが無ければ '' を返す。
 * 例: "追加 0%"（API は利用率%のみ提供、ドル金額は無し）
 */
export function formatOverageText(data: UsageData): string {
	if (typeof data.overageUtilization !== 'number' || data.overageUtilization < 0) { return ''; }
	return `追加 ${fmtPct(data.overageUtilization)}%`;
}

// ===================================================================
// API 呼び出し
// ===================================================================

// credentials.json からアクセストークンを取得
async function getAccessToken(): Promise<string | null> {
	const credPath = path.join(os.homedir(), '.claude', '.credentials.json');
	try {
		const raw = await fs.promises.readFile(credPath, 'utf-8');
		const data = JSON.parse(raw);
		return data?.claudeAiOauth?.accessToken || null;
	} catch {
		return null;
	}
}

// OutputChannel（デバッグ情報出力用）
let outputChannel: vscode.OutputChannel | undefined;
function getOutputChannel(): vscode.OutputChannel {
	if (!outputChannel) {
		outputChannel = vscode.window.createOutputChannel('CSM Usage Monitor');
	}
	return outputChannel;
}

interface RawUsageResponse {
	statusCode: number;
	headers: HeaderBag;
	networkError?: string;
}

// 1 トークンだけのリクエストを送り、ステータスとヘッダを返す
function requestUsage(accessToken: string, model: string): Promise<RawUsageResponse> {
	return new Promise((resolve) => {
		const body = JSON.stringify({
			model,
			max_tokens: 1,
			messages: [{ role: 'user', content: '.' }],
		});

		const options: https.RequestOptions = {
			hostname: 'api.anthropic.com',
			port: 443,
			path: '/v1/messages',
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'anthropic-version': '2023-06-01',
				'anthropic-beta': 'oauth-2025-04-20',
				'Authorization': `Bearer ${accessToken}`,
				'Content-Length': Buffer.byteLength(body),
			},
			timeout: 15000,
		};

		const log = getOutputChannel();

		const req = https.request(options, (res) => {
			const chunks: string[] = [];
			res.on('data', (chunk) => { chunks.push(chunk.toString()); });
			res.on('end', () => {
				const statusCode = res.statusCode || 0;
				log.appendLine(`[${new Date().toISOString()}] model=${model} HTTP ${statusCode}`);
				// レスポンスヘッダーのキー一覧をログ出力（ratelimitヘッダー有無の確認用）
				const ratelimitHeaders = Object.keys(res.headers).filter((h) => h.includes('ratelimit'));
				log.appendLine(`  ratelimit headers: ${ratelimitHeaders.length > 0 ? ratelimitHeaders.join(', ') : '(none)'}`);
				if (statusCode !== 200) {
					log.appendLine(`  error body: ${chunks.join('').substring(0, 500)}`);
					const retryAfter = res.headers['retry-after'];
					if (retryAfter) { log.appendLine(`  retry-after: ${retryAfter}`); }
				}
				resolve({ statusCode, headers: res.headers });
			});
		});

		req.on('error', (err) => {
			log.appendLine(`[${new Date().toISOString()}] model=${model} Network error: ${err.message}`);
			resolve({ statusCode: 0, headers: {}, networkError: `ネットワークエラー: ${err.message}` });
		});
		req.on('timeout', () => {
			log.appendLine(`[${new Date().toISOString()}] model=${model} Request timeout`);
			req.destroy();
			resolve({ statusCode: 0, headers: {}, networkError: 'タイムアウト (15秒)' });
		});
		req.write(body);
		req.end();
	});
}

// ===================================================================
// 利用率監視クラス
// ===================================================================

const CACHE_FILE_NAME = 'usage-cache.json';

export class UsageMonitor implements vscode.Disposable {
	private timer: ReturnType<typeof setInterval> | undefined;
	private statusBarItem: vscode.StatusBarItem;
	private lastData: UsageData | null = null;
	private fetching = false;
	private intervalMs = 300 * 1000;
	private memoryCache: UsageCache | null = null; // 共有ファイルが使えない環境用

	// 通知済みフラグ（閾値ごと・リセットされるまで再通知しない）
	private notified5h90 = false;
	private notified5h100 = false;
	private notified7d90 = false;
	private notified7d100 = false;
	// v0.5.16 L-13: Sonnet/Opus 5日枠の通知フラグ（旧: 100%到達しても通知なしで沈黙）
	// v0.5.22: 5d 列ごとの通知フラグを配列駆動化（USAGE_MULTIDAY_COLUMNS の key で管理）
	private notified5dFlags: Record<string, { at90: boolean; at100: boolean }> = {};

	/**
	 * @param sharedStorageDir 全ウィンドウで共有する計測結果の置き場所（拡張の globalStorageUri）。
	 *        省略時はウィンドウ内メモリだけで管理する（v0.6.4 までと同じく各ウィンドウが個別に取得）。
	 */
	constructor(private readonly sharedStorageDir?: string) {
		this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
		this.statusBarItem.command = 'claudeManager.openUsageMenu';
	}

	// 監視を開始/再起動
	start(intervalSec: number): void {
		this.stop();
		this.intervalMs = Math.max(60, intervalSec) * 1000;
		this.statusBarItem.text = '$(loading~spin) 利用率取得中...';
		this.statusBarItem.tooltip = 'Claude Code 利用制限（クリックでメニュー表示）';
		this.statusBarItem.show();
		// 初回は共有結果があればそれを使う（他のウィンドウが取得済みなら API を呼ばない）
		void this.fetchAndUpdate(false);
		this.timer = setInterval(() => { void this.fetchAndUpdate(false); }, this.intervalMs);
	}

	// 監視を停止
	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		this.statusBarItem.hide();
		this.lastData = null;
		this.resetNotificationFlags();
	}

	// 通知フラグをリセット
	private resetNotificationFlags(): void {
		this.notified5h90 = false;
		this.notified5h100 = false;
		this.notified7d90 = false;
		this.notified7d100 = false;
		// v0.5.16 L-13
		this.notified5dFlags = {};
	}

	/** 手動更新: バックオフ・共有結果を無視して API を呼ぶ */
	async refresh(): Promise<void> {
		await this.fetchAndUpdate(true);
	}

	/** 表示設定の変更時: API を呼ばずに最後の結果で描き直す */
	async rerender(): Promise<void> {
		const cache = await this.readCache();
		if (cache?.result) {
			this.render(cache, true);
		} else {
			await this.fetchAndUpdate(false);
		}
	}

	// 最新データを取得
	getLastData(): UsageData | null {
		return this.lastData;
	}

	// --- 共有キャッシュ ---

	private cachePath(): string | undefined {
		return this.sharedStorageDir ? path.join(this.sharedStorageDir, CACHE_FILE_NAME) : undefined;
	}

	private async readCache(): Promise<UsageCache | null> {
		const p = this.cachePath();
		if (!p) { return this.memoryCache; }
		try {
			const parsed = JSON.parse(await fs.promises.readFile(p, 'utf-8')) as UsageCache;
			return parsed && parsed.version === 1 ? parsed : null;
		} catch {
			return this.memoryCache;
		}
	}

	private async writeCache(cache: UsageCache): Promise<void> {
		this.memoryCache = cache;
		const p = this.cachePath();
		if (!p) { return; }
		try {
			await fs.promises.mkdir(path.dirname(p), { recursive: true });
			// 他のウィンドウが書きかけの JSON を読まないよう、一時ファイルに書いてから置き換える
			const tmp = `${p}.${process.pid}.tmp`;
			await fs.promises.writeFile(tmp, JSON.stringify(cache), 'utf-8');
			try {
				await fs.promises.rename(tmp, p);
			} catch {
				await fs.promises.writeFile(p, JSON.stringify(cache), 'utf-8');
				await fs.promises.unlink(tmp).catch(() => { /* 無視 */ });
			}
		} catch (err) {
			getOutputChannel().appendLine(`  共有キャッシュの書き込みに失敗: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// --- 取得 ---

	/** 候補モデルを順に試す。'rejected'（429/404 かつヘッダなし）のときだけ次の候補へ */
	private async fetchWithFallback(token: string, remembered?: string): Promise<{ parsed: ParsedUsageResponse; model?: string; tried: string[] }> {
		const tried: string[] = [];
		let last: ParsedUsageResponse | undefined;
		for (const model of orderProbeModels(remembered)) {
			tried.push(model);
			const raw = await requestUsage(token, model);
			if (raw.networkError) {
				// ネットワーク起因はモデルを変えても同じなので打ち切る
				return { parsed: { kind: 'error', statusCode: 0, data: null, retryAfterSec: 0, detail: raw.networkError }, tried };
			}
			const parsed = parseUsageResponse(raw.statusCode, raw.headers);
			if (parsed.kind === 'rejected') {
				getOutputChannel().appendLine(`  → ${model} では計測リクエストが拒否されたため次の候補を試します`);
				last = parsed;
				continue;
			}
			if (parsed.data) {
				parsed.data.model = model;
				const d = parsed.data;
				getOutputChannel().appendLine(`  5h: ${d.usage5h}%, 7d: ${d.usage7d}%, S5d: ${d.usageSonnet5d}%, O5d: ${d.usageOpus5d}%, F5d: ${d.usageFable5d}%, 追加: ${d.overageUtilization}% (${d.overageStatus}), 代表枠: ${d.representativeClaim ?? '-'}${d.limitReached ? '（上限到達）' : ''}`);
			}
			return { parsed, model: parsed.kind === 'ok' ? model : undefined, tried };
		}
		const fallback: ParsedUsageResponse = last ?? { kind: 'error', statusCode: 0, data: null, retryAfterSec: 0, detail: '計測モデルの候補がありません' };
		return { parsed: fallback, tried };
	}

	private async fetchAndUpdate(force: boolean): Promise<void> {
		if (this.fetching) { return; }
		this.fetching = true;
		try {
			const now = Date.now();
			const cache = await this.readCache();
			// 他のウィンドウとタイマーがずれても間隔内に 1 回で済むよう、少し短めの間隔で判定する
			const minGapMs = Math.max(30_000, this.intervalMs - 15_000);
			const decision = decideFetch(cache, now, minGapMs, force);
			if (decision !== 'fetch' && cache) {
				getOutputChannel().appendLine(`[${new Date(now).toISOString()}] ${decision === 'backoff'
					? `バックオフ中のため API を呼びません（次回 ${formatResetClock(cache.nextAllowedAt / 1000)}・連続失敗 ${cache.consecutiveFailures} 回）`
					: `他のウィンドウの取得結果を使用（${formatResetClock(cache.lastAttemptAt / 1000)} 取得）`}`);
				this.render(cache, true);
				return;
			}

			const token = await getAccessToken();
			if (!token) {
				this.statusBarItem.text = '$(warning) 認証なし';
				this.statusBarItem.tooltip = '~/.claude/.credentials.json が見つかりません';
				this.statusBarItem.backgroundColor = undefined;
				return;
			}

			// 他のウィンドウが同時に取得しないよう、先に取得時刻だけ書いておく
			if (cache) { await this.writeCache({ ...cache, lastAttemptAt: now }); }

			const { parsed, model, tried } = await this.fetchWithFallback(token, cache?.model);
			const failed = parsed.kind !== 'ok';
			const consecutiveFailures = failed ? (cache?.consecutiveFailures ?? 0) + 1 : 0;
			let nextAllowedAt = 0;
			if (failed) {
				nextAllowedAt = now + computeBackoffMs(consecutiveFailures, this.intervalMs, parsed.retryAfterSec);
			} else if (parsed.retryAfterSec > 0) {
				// 上限到達で retry-after が付いたときもそれに従う
				nextAllowedAt = now + computeBackoffMs(0, this.intervalMs, parsed.retryAfterSec);
			}
			if (failed) {
				getOutputChannel().appendLine(`  取得失敗（${parsed.detail}）。連続 ${consecutiveFailures} 回 → 次回 ${formatResetClock(nextAllowedAt / 1000)} まで待ちます`);
			}
			const next: UsageCache = {
				version: 1,
				lastAttemptAt: now,
				nextAllowedAt,
				consecutiveFailures,
				model: model ?? cache?.model,
				triedModels: tried,
				result: parsed,
			};
			await this.writeCache(next);
			this.render(next, false);
		} finally {
			this.fetching = false;
		}
	}

	// --- 描画 ---

	private render(cache: UsageCache, fromCache: boolean): void {
		const r = cache.result;
		if (!r) { return; }
		const now = Date.now();
		const retryLine = cache.nextAllowedAt > now
			? `次回の再試行: ${formatResetClock(cache.nextAllowedAt / 1000)}${cache.consecutiveFailures > 1 ? `（${cache.consecutiveFailures} 回連続で失敗したため間隔を延ばしています）` : ''}`
			: '次の更新で再試行します';
		const fetchedLine = `最終取得: ${formatResetClock(cache.lastAttemptAt / 1000)}${fromCache ? '（他のウィンドウと共有）' : ''}${cache.model ? `・計測モデル ${cache.model}` : ''}`;
		const outputNote = '※ Output パネル「CSM Usage Monitor」で詳細を確認できます';

		if (r.kind !== 'ok' || !r.data) {
			const code = r.statusCode ? ` (${r.statusCode})` : '';
			const lines = ['Claude Code 利用制限（クリックでメニュー表示）', ''];
			if (r.kind === 'rejected') {
				this.statusBarItem.text = `$(warning) 計測拒否${code}`;
				lines.push(
					`計測リクエストが拒否されました（HTTP ${r.statusCode}・利用率ヘッダなし）`,
					'利用上限に達したわけではありません。利用率の計測に使うモデルでの呼び出しが受け付けられていません。',
				);
				if (cache.triedModels?.length) { lines.push(`試したモデル: ${cache.triedModels.join(', ')}`); }
			} else if (r.kind === 'auth') {
				this.statusBarItem.text = `$(warning) 認証切れ${code}`;
				lines.push(r.detail);
			} else {
				this.statusBarItem.text = `$(warning) 取得失敗${code}`;
				lines.push(`API 利用率の取得に失敗: ${r.detail}`);
			}
			lines.push('', retryLine, `最終試行: ${formatResetClock(cache.lastAttemptAt / 1000)}${fromCache ? '（他のウィンドウと共有）' : ''}`, '', outputNote);
			this.statusBarItem.tooltip = lines.join('\n');
			this.statusBarItem.backgroundColor = undefined;
			return;
		}

		const data = r.data;
		this.lastData = data;
		// T2.23: show5dColumns 設定を読んで表示フォーマットを切り替え
		const cfg = vscode.workspace.getConfiguration('claudeManager');
		const show5d = cfg.get<boolean>('usage.show5dColumns', true);
		// v0.5.17 §4-2: 表示スタイル（full/compact/max-only）
		const style = cfg.get<StatusBarStyle>('usage.statusBarStyle', 'full');
		// 追加分（overage）は使用量とは別セグメントで併記
		const overageText = formatOverageText(data);
		this.statusBarItem.text = `$(dashboard) ${formatUsageText(data, show5d, style)}${overageText ? ` ｜ ${overageText}` : ''}`;

		// 警告色の判定（5h / 7d / 5d の最大値で判定。応答に無い枠 = -1 は除外）
		const candidates = alertUsages(data, show5d);
		const maxUsage = candidates.length > 0 ? Math.max(...candidates) : 0;
		if (data.limitReached || maxUsage >= 95) {
			this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
		} else if (maxUsage >= 80) {
			this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else {
			this.statusBarItem.backgroundColor = undefined;
		}

		const tooltipLines = ['Claude Code 利用制限（クリックでメニュー表示）', ''];
		if (data.limitReached) {
			tooltipLines.push(`⛔ 利用上限に到達しています（HTTP 429・代表枠: ${claimLabel(data.representativeClaim)}）`, '');
		}
		tooltipLines.push(
			`5時間枠: ${describeFiveHourWindow(data.usage5h, data.reset5h)}`,
			`7日間枠: ${describeWindow(data.usage7d, data.reset7d)}`,
		);
		// v0.5.17 §4-2: 5d 列を USAGE_MULTIDAY_COLUMNS 経由に統一（Fable 5d 等が追加された際も自動対応）
		if (show5d) {
			for (const c of USAGE_MULTIDAY_COLUMNS) {
				const u = c.getUsage(data);
				if (u >= 0) {
					tooltipLines.push(`${c.longLabel}: ${describeWindow(u, c.getReset(data))}`);
				}
			}
		}
		if (data.representativeClaim && !data.limitReached) {
			tooltipLines.push(`判定の代表枠: ${claimLabel(data.representativeClaim)}`);
		}
		if (data.overageUtilization >= 0) {
			const ro = data.overageReset ? `・リセット ${formatResetClock(data.overageReset)}` : '';
			tooltipLines.push('');
			tooltipLines.push(`追加分(overage): ${fmtPct(data.overageUtilization)}% 使用 / ${data.overageStatus || '不明'}${ro}`);
			tooltipLines.push('※ ドル残高は claude.ai/settings/usage で確認（APIは%のみ提供）');
		} else if (data.overageStatus) {
			tooltipLines.push('', `追加分(overage): ${data.overageStatus}`);
		}
		tooltipLines.push('', fetchedLine);
		this.statusBarItem.tooltip = tooltipLines.join('\n');

		// 閾値通知（90% / 100%）。-1（不明）の枠は通知判定しない
		if (data.usage5h >= 0) {
			this.checkAndNotify(data.usage5h, formatTimeRemaining(data.reset5h), '5時間枠',
				() => this.notified5h90, (v) => { this.notified5h90 = v; },
				() => this.notified5h100, (v) => { this.notified5h100 = v; });
		}
		if (data.usage7d >= 0) {
			this.checkAndNotify(data.usage7d, formatTimeRemaining(data.reset7d), '7日間枠',
				() => this.notified7d90, (v) => { this.notified7d90 = v; },
				() => this.notified7d100, (v) => { this.notified7d100 = v; });
		}
		// v0.5.16 L-13 → v0.5.22 で配列駆動化: USAGE_MULTIDAY_COLUMNS の各列で通知
		//   （>=0 のときのみ = ヘッダ提供時のみ）。show5d 設定に関わらず 100% 到達は通知する（沈黙リスク回避）。
		for (const col of USAGE_MULTIDAY_COLUMNS) {
			const usage = col.getUsage(data);
			if (usage < 0) { continue; }
			if (!this.notified5dFlags[col.key]) {
				this.notified5dFlags[col.key] = { at90: false, at100: false };
			}
			const flags = this.notified5dFlags[col.key];
			this.checkAndNotify(usage, formatTimeRemaining(col.getReset(data)), col.longLabel,
				() => flags.at90, (v) => { flags.at90 = v; },
				() => flags.at100, (v) => { flags.at100 = v; });
		}
	}

	// 閾値チェック＆通知（90%と100%、リセットされるまで再通知しない）
	private checkAndNotify(
		usage: number,
		resetStr: string,
		label: string,
		get90: () => boolean, set90: (v: boolean) => void,
		get100: () => boolean, set100: (v: boolean) => void,
	): void {
		if (usage >= 100) {
			if (!get100()) {
				set100(true);
				vscode.window.showErrorMessage(`利用制限に達しました（${label}: ${fmtPct(usage)}%）。リセットまで ${resetStr}`);
			}
		} else if (usage >= 90) {
			if (!get90()) {
				set90(true);
				vscode.window.showWarningMessage(`利用制限90%に達しました（${label}: ${fmtPct(usage)}%）。リセットまで ${resetStr}`);
			}
		} else {
			// 90%未満に下がったらフラグをリセット（次回の90%到達で再通知可能に）
			set90(false);
			set100(false);
		}
	}

	dispose(): void {
		this.stop();
		this.statusBarItem.dispose();
		if (outputChannel) {
			outputChannel.dispose();
			outputChannel = undefined;
		}
	}
}
