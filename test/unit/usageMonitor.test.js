/**
 * 利用率モニター（usageMonitor）の純粋関数テスト — v0.6.5
 *
 * 実行: npm test
 *
 * v0.6.4 で計測モデルを claude-haiku-5-5 に変えたところ、OAuth トークンからの呼び出しが
 * 一律 HTTP 429（利用率ヘッダなし）になり「取得失敗 (429)」のまま沈黙した。
 * ここではヘッダ解析・モデル候補・バックオフ・ウィンドウ間共有の判定を、実際の応答を元にしたケースで確認する。
 * ※ API 呼び出し・ファイル書き込みは行わない（純粋関数のみ）。
 */

'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const Module = require('node:module');

const REPO = path.resolve(__dirname, '..', '..');

// usageMonitor.ts は先頭で vscode を import するので最小限のモック（純粋関数は vscode を使わない）
const origLoad = Module._load.bind(Module);
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') {
		return { workspace: { getConfiguration: () => ({ get: (_k, def) => def }) }, window: {}, StatusBarAlignment: { Left: 1 } };
	}
	return origLoad(request, parent, isMain);
};

const um = require(path.join(REPO, 'out', 'utils', 'usageMonitor'));

// 2026-11-03 に claude-haiku-4-5-20251001 で実測した HTTP 200 のヘッダ
// （5 時間枠が無い。Ultra プランでは 5 時間枠が廃止されているため — v0.6.6 で判明）
const REAL_200_HEADERS = {
	'anthropic-ratelimit-unified-overage-status': 'rejected',
	'anthropic-ratelimit-unified-representative-claim': 'seven_day',
	'anthropic-ratelimit-unified-reset': '1794085200',
	'anthropic-ratelimit-unified-7d-reset': '1794085200',
	'anthropic-ratelimit-unified-7d-status': 'allowed',
	'anthropic-ratelimit-unified-fallback-percentage': '0.5',
	'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
	'anthropic-ratelimit-unified-7d-utilization': '0.09',
	'anthropic-ratelimit-unified-status': 'allowed',
};

test('UM1 HTTP 429 + 利用率ヘッダなし → 計測リクエスト拒否（rejected）。上限到達ではない', () => {
	// v0.6.4 の claude-haiku-5-5 で 10/26〜11/03 に全件返っていた応答（本文: rate_limit_error、ratelimit ヘッダなし）
	const r = um.parseUsageResponse(429, { 'content-type': 'application/json', 'x-should-retry': 'true' });
	assert.equal(r.kind, 'rejected');
	assert.equal(r.data, null);
	assert.equal(r.statusCode, 429);
	assert.match(r.detail, /利用上限ではなく/, '「計測リクエスト拒否」と説明する');
});

test('UM2 HTTP 429 + 利用率ヘッダあり → 上限到達として 100% を返す（取得失敗にしない）', () => {
	const now = Math.floor(Date.now() / 1000);
	const r = um.parseUsageResponse(429, {
		'anthropic-ratelimit-unified-status': 'rejected',
		'anthropic-ratelimit-unified-representative-claim': 'five_hour',
		'anthropic-ratelimit-unified-5h-utilization': '1.02',
		'anthropic-ratelimit-unified-5h-reset': String(now + 3600),
		'anthropic-ratelimit-unified-7d-utilization': '0.4',
		'retry-after': '120',
	});
	assert.equal(r.kind, 'ok');
	assert.equal(r.data.limitReached, true);
	assert.equal(r.data.usage5h, 100, '1 を超える値も 100% で頭打ち');
	assert.equal(r.data.usage7d, 40);
	assert.equal(r.retryAfterSec, 120);
	assert.match(r.detail, /利用上限に到達/);
	assert.match(r.detail, /5時間枠/);
});

test('UM3 HTTP 200（2026-11-03 実測ヘッダ）: 5 時間枠なし → 5h は -1（不明）、7d は 9%', () => {
	const r = um.parseUsageResponse(200, REAL_200_HEADERS);
	assert.equal(r.kind, 'ok');
	assert.equal(r.data.usage5h, -1, '応答に無い 5 時間枠を 0% にしない');
	assert.equal(r.data.usage7d, 9);
	assert.equal(r.data.reset7d, 1794085200);
	assert.equal(r.data.representativeClaim, 'seven_day');
	assert.equal(r.data.unifiedStatus, 'allowed');
	assert.equal(r.data.overageStatus, 'rejected');
	assert.equal(r.data.overageUtilization, -1);
	assert.equal(r.data.limitReached, false);
});

test('UM4 HTTP 200: 5 時間枠・7 日枠ともにある通常ケース', () => {
	const r = um.parseUsageResponse(200, {
		'anthropic-ratelimit-unified-5h-utilization': '0.21',
		'anthropic-ratelimit-unified-5h-reset': '1794000000',
		'anthropic-ratelimit-unified-7d-utilization': '0.14',
		'anthropic-ratelimit-unified-7d-reset': '1794085200',
	});
	assert.equal(r.kind, 'ok');
	assert.equal(r.data.usage5h, 21);
	assert.equal(r.data.usage7d, 14);
	assert.equal(r.data.reset5h, 1794000000);
});

test('UM5 その他のステータス: 401=auth / 403=forbidden / 404(ヘッダなし)=rejected / 200(ヘッダなし)=no-data / 500・529=error', () => {
	assert.equal(um.parseUsageResponse(401, {}).kind, 'auth');
	assert.equal(um.parseUsageResponse(403, {}).kind, 'forbidden');
	assert.equal(um.parseUsageResponse(404, {}).kind, 'rejected', '退役モデル（404）も次の候補へ');
	assert.equal(um.parseUsageResponse(200, { 'content-type': 'application/json' }).kind, 'no-data');
	assert.equal(um.parseUsageResponse(500, {}).kind, 'error');
	assert.equal(um.parseUsageResponse(529, {}).kind, 'error');
	// 200 で unified ヘッダはあるが利用率が 1 つも無い → no-data
	assert.equal(um.parseUsageResponse(200, { 'anthropic-ratelimit-unified-status': 'allowed' }).kind, 'no-data');
});

test('UM6 HTTP 429 + ヘッダあり・利用率値なし → 代表枠を 100% とみなす', () => {
	const r = um.parseUsageResponse(429, {
		'anthropic-ratelimit-unified-status': 'rejected',
		'anthropic-ratelimit-unified-representative-claim': 'seven_day',
	});
	assert.equal(r.kind, 'ok');
	assert.equal(r.data.limitReached, true);
	assert.equal(r.data.usage7d, 100, '代表枠（7日間枠）が 100%');
	assert.equal(r.data.usage5h, -1);
});

test('UM7 計測モデル候補: 先頭は claude-haiku-4-5-20251001、記憶したモデルを優先', () => {
	assert.equal(um.USAGE_PROBE_MODELS[0], 'claude-haiku-4-5-20251001', 'v0.6.4 で事故った haiku-5-5 を先頭にしない');
	assert.ok(um.USAGE_PROBE_MODELS.length >= 2, '1 モデル固定にしない（同種事故で沈黙しないため）');
	assert.deepEqual(um.orderProbeModels(undefined), [...um.USAGE_PROBE_MODELS]);
	const order = um.orderProbeModels('claude-haiku-4-5');
	assert.equal(order[0], 'claude-haiku-4-5', '記憶したモデルが先頭');
	assert.equal(new Set(order).size, um.USAGE_PROBE_MODELS.length, '重複しない');
	assert.deepEqual(um.orderProbeModels('claude-unknown-model'), [...um.USAGE_PROBE_MODELS], '候補外は無視');
});

test('UM8 バックオフ: 間隔を倍々で延ばし上限 1 時間 / retry-after は尊重（上限 6 時間）', () => {
	const base = 5 * 60 * 1000;
	assert.equal(um.computeBackoffMs(1, base), base, '1 回目の失敗は通常の間隔');
	assert.equal(um.computeBackoffMs(2, base), base * 2);
	assert.equal(um.computeBackoffMs(3, base), base * 4);
	assert.equal(um.computeBackoffMs(10, base), um.USAGE_MAX_BACKOFF_MS, '上限 1 時間');
	assert.equal(um.computeBackoffMs(1, base, 900), 900 * 1000, 'retry-after を尊重');
	assert.equal(um.computeBackoffMs(1, base, 30), base, 'retry-after が通常間隔より短いときは通常間隔');
	assert.equal(um.computeBackoffMs(1, base, 999999), um.USAGE_MAX_RETRY_AFTER_MS, 'retry-after の上限');
});

test('UM9 ウィンドウ間共有の判定: 手動更新は常に取得、バックオフ中は待機、間隔内は共有結果を使う', () => {
	const now = 1_800_000_000_000;
	const gap = 285_000;
	const ok = { kind: 'ok', statusCode: 200, data: null, retryAfterSec: 0, detail: '' };
	assert.equal(um.decideFetch(null, now, gap, false), 'fetch', '共有結果なし → 取得');
	assert.equal(um.decideFetch({ version: 1, lastAttemptAt: now - 10_000, nextAllowedAt: 0, consecutiveFailures: 0, result: ok }, now, gap, false), 'use-cache', '他ウィンドウが直近に取得済み');
	assert.equal(um.decideFetch({ version: 1, lastAttemptAt: now - 10_000, nextAllowedAt: 0, consecutiveFailures: 0, result: ok }, now, gap, true), 'fetch', '手動更新は常に取得');
	assert.equal(um.decideFetch({ version: 1, lastAttemptAt: now - 600_000, nextAllowedAt: now + 60_000, consecutiveFailures: 3, result: ok }, now, gap, false), 'backoff');
	assert.equal(um.decideFetch({ version: 1, lastAttemptAt: now - 600_000, nextAllowedAt: 0, consecutiveFailures: 0, result: ok }, now, gap, false), 'fetch', '間隔を過ぎた');
	assert.equal(um.decideFetch({ version: 1, lastAttemptAt: now - 10_000, nextAllowedAt: 0, consecutiveFailures: 0 }, now, gap, false), 'fetch', '結果が無い共有データは使わない');
});

test('UM10 表示: 5 時間枠が不明のときは 0% と出さず「7d」ラベルで 7 日枠を出す', () => {
	const r = um.parseUsageResponse(200, REAL_200_HEADERS);
	const full = um.formatUsageText(r.data, true, 'full');
	assert.match(full, /^7d 9% /, '7 日枠をラベル付きで表示');
	assert.doesNotMatch(full, /(^|\s)0%/, '0% を表示しない');
	const compact = um.formatUsageText(r.data, true, 'compact');
	assert.equal(compact, '7d 9%');
	// 何も無いときは —
	const empty = { ...r.data, usage7d: -1 };
	assert.equal(um.formatUsageText(empty, true, 'full'), '—');
});

test('UM11 リセット時刻の時計表示（CC 2.1.312 の「Resets at 3:10 PM」に合わせる）', () => {
	const now = new Date(2026, 10, 3, 10, 0, 0); // ローカル時刻 11/3 10:00
	const sameDay = Math.floor(new Date(2026, 10, 3, 15, 10, 0).getTime() / 1000);
	const otherDay = Math.floor(new Date(2026, 10, 5, 9, 5, 0).getTime() / 1000);
	assert.equal(um.formatResetClock(sameDay, now), '15:10');
	assert.equal(um.formatResetClock(otherDay, now), '11/5 09:05');
	assert.equal(um.formatResetClock(0, now), '');
});

test('UM12 ヘッダ値が配列で来ても読める', () => {
	const r = um.parseUsageResponse(200, {
		'anthropic-ratelimit-unified-5h-utilization': ['0.5'],
		'anthropic-ratelimit-unified-7d-utilization': ['0.25'],
	});
	assert.equal(r.kind, 'ok');
	assert.equal(r.data.usage5h, 50);
	assert.equal(r.data.usage7d, 25);
});

test('UM13 x-should-retry: true が付いた 429 でも、利用率ヘッダが無ければ拒否扱い（実測どおり）', () => {
	// 2026-11-03 実測: claude-haiku-5-5 の 429 は x-should-retry=true だが何度送っても同じ応答
	assert.equal(um.hasUnifiedHeaders({ 'x-should-retry': 'true' }), false);
	assert.equal(um.parseUsageResponse(429, { 'x-should-retry': 'true' }).kind, 'rejected');
	assert.equal(um.hasUnifiedHeaders(REAL_200_HEADERS), true);
	assert.equal(um.claimLabel('five_hour'), '5時間枠');
	assert.equal(um.claimLabel('seven_day'), '7日間枠');
	assert.equal(um.claimLabel(undefined), '不明');
});

test('UM14 v0.6.6 5 時間枠のツールチップ: ヘッダ無しは「Ultra では廃止」、ヘッダありは従来どおり利用率', () => {
	const absent = um.parseUsageResponse(200, REAL_200_HEADERS);
	const text = um.describeFiveHourWindow(absent.data.usage5h, absent.data.reset5h);
	assert.equal(text, um.FIVE_HOUR_ABSENT_TEXT);
	assert.match(text, /Ultra/);
	assert.match(text, /廃止/);
	assert.doesNotMatch(text, /情報なし|データなし/, '取得漏れではなくプラン仕様で無いことが分かる文言');
	// 他のプラン（ヘッダあり）は従来どおり
	const now = Math.floor(Date.now() / 1000);
	assert.match(um.describeFiveHourWindow(21, now + 3600), /^21%（リセット \d{2}:\d{2}・あと /);
	assert.equal(um.describeFiveHourWindow(0, 0), '0%', '0% は「無し」と区別して 0% のまま');
});

test('UM15 v0.6.6 5 時間枠が無いときは警告色の判定対象から外れる', () => {
	const absent = um.parseUsageResponse(200, REAL_200_HEADERS).data;
	assert.deepEqual(um.alertUsages(absent, true), [9], '7 日枠だけ（-1 の 5 時間枠を含めない）');
	const both = { ...absent, usage5h: 85 };
	assert.deepEqual(um.alertUsages(both, true), [85, 9], 'ヘッダがあれば 5 時間枠も対象');
	const with5d = { ...absent, usageOpus5d: 40 };
	assert.deepEqual(um.alertUsages(with5d, true), [9, 40]);
	assert.deepEqual(um.alertUsages(with5d, false), [9], 'show5d=false なら 5d 列は対象外');
	// max-only 表示も存在しない 5 時間枠を選ばない
	assert.match(um.formatUsageText(absent, true, 'max-only'), /^7d 9% /);
});

test('UM16 v0.6.6 上限到達（429）で代表枠も利用率も無いときは、存在しない 5 時間枠ではなく 7 日枠を 100% にする', () => {
	const r = um.parseUsageResponse(429, { 'anthropic-ratelimit-unified-status': 'rejected' });
	assert.equal(r.kind, 'ok');
	assert.equal(r.data.limitReached, true);
	assert.equal(r.data.usage7d, 100, '7 日枠（全プランにある）を 100%');
	assert.equal(r.data.usage5h, -1, '応答に無い 5 時間枠は -1 のまま');
	// 5 時間枠が応答にあるプランでは従来どおり 5 時間枠を 100% に
	const r2 = um.parseUsageResponse(429, {
		'anthropic-ratelimit-unified-status': 'rejected',
		'anthropic-ratelimit-unified-5h-utilization': '0.8',
	});
	assert.equal(r2.data.usage5h, 100);
});
