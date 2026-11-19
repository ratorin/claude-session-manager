// dataStoreDiagnostics.ts — session-manager.json の保存中止・異常の報告と、旧版 Stop フックの検出
// v0.6.7: dataStore.ts から分離（vscode 非依存。Output チャンネル等は extension.ts から差し込む）

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
	appendJsonLine,
	describeShape,
	JsonReadError,
	FileLockTimeoutError,
	FileLockLostError,
	ShrinkGuardError,
} from './dataSafety';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const DATA_FILE = path.join(CLAUDE_DIR, 'session-manager.json');
// 読み込み失敗・ロック待ち切れ・縮小検知の記録（JSON Lines）
const GUARD_LOG_FILE = path.join(CLAUDE_DIR, 'session-manager.guard.log');
// エラー通知（ポップアップ）の最短間隔
const NOTIFY_INTERVAL_MS = 60000;

export interface DataStoreReporter {
	/** Output チャンネル等への 1 行ログ */
	log(line: string): void;
	/** 利用者への通知（ポップアップ）。頻度はこちらで間引く */
	notifyError?(message: string): void;
}

export type ReportKind = 'read-error' | 'lock-timeout' | 'shrink-guard' | 'write-error' | 'backup' | 'info';

let reporter: DataStoreReporter = { log: () => { /* 未設定 */ } };
let lastNotifiedAt = 0;

/** extension.ts から Output チャンネルと通知方法を差し込む */
export function setDataStoreReporter(next: DataStoreReporter): void {
	reporter = next;
}

/**
 * Output に 1 行出し、info / backup 以外はエラーログ（JSON Lines）にも残す。
 * notify=true なら利用者に通知する（60 秒に 1 回まで）。
 */
export function report(kind: ReportKind, op: string, message: string, extra: Record<string, unknown> = {}, notify = false): void {
	const at = new Date().toISOString();
	try { reporter.log(`[${at}] [${kind}] ${op}: ${message}`); } catch { /* ログ失敗で処理を止めない */ }
	if (kind !== 'info' && kind !== 'backup') {
		void appendJsonLine(GUARD_LOG_FILE, { at, pid: process.pid, kind, op, message, file: DATA_FILE, ...extra })
			.catch(() => { /* ログ失敗で処理を止めない */ });
	}
	const now = Date.now();
	if (notify && reporter.notifyError && now - lastNotifiedAt >= NOTIFY_INTERVAL_MS) {
		lastNotifiedAt = now;
		try { reporter.notifyError(`CSM: ${message}`); } catch { /* */ }
	}
}

/** 保存を中止した理由を、エラーの種類に応じた文言で報告する */
export function reportFailure(op: string, err: unknown): void {
	if (err instanceof ShrinkGuardError) {
		report('shrink-guard', op,
			`保存を中止しました（データが極端に減る書き込みを検知: ${err.reason}）。session-manager.json は変更していません`,
			{ reason: err.reason, before: err.before, after: err.after }, true);
		reporter.log(`    変更前: ${describeShape(err.before)}`);
		reporter.log(`    変更後: ${describeShape(err.after)}`);
	} else if (err instanceof JsonReadError) {
		report('read-error', op,
			`session-manager.json を読み込めないため保存を中止しました（${err.lastErrorCode}）。ファイルは変更していません`,
			{ code: err.lastErrorCode, attempts: err.attempts, detail: err.message }, true);
	} else if (err instanceof FileLockTimeoutError) {
		report('lock-timeout', op,
			`session-manager.json のロックを取得できないため保存を中止しました（${err.holder}）`,
			{ holder: err.holder, lock: err.lockPath }, true);
	} else if (err instanceof FileLockLostError) {
		report('lock-timeout', op,
			'処理中にロックが他のプロセスへ移ったため保存を中止しました（スリープ復帰直後など）。もう一度操作してください',
			{ lock: err.lockPath }, true);
	} else {
		report('write-error', op,
			`session-manager.json の保存に失敗しました（${err instanceof Error ? err.message : String(err)}）`,
			{}, true);
	}
}

// ─── 旧版 Stop フックの検出 ──────────────────────────────────────────────────

/** v0.6.7 版の Stop フック（templates/csm-session-summary.js）の版数 */
const SUMMARY_HOOK_MIN_VERSION: readonly [number, number, number] = [0, 6, 7];

function isOlderVersion(v: readonly number[], min: readonly number[]): boolean {
	for (let i = 0; i < 3; i++) {
		if (v[i] !== min[i]) { return v[i] < min[i]; }
	}
	return false;
}

/**
 * 旧版（v0.6.6 以前）の session-summary.js が設置されていないか調べる（読み取りのみ・変更はしない）。
 * 旧版は拡張と別のロック・非アトミック書き込みで notes を書くため、入れ替えを促す。
 * ~/.claude/scripts/csm/ は ECC 側の管理領域なので CSM からは上書きしない。
 */
export async function findLegacySummaryHooks(): Promise<string[]> {
	const candidates = [
		path.join(CLAUDE_DIR, 'scripts', 'csm', 'session-summary.js'),
		path.join(CLAUDE_DIR, 'hooks', 'csm-session-summary.js'),
	];
	const legacy: string[] = [];
	for (const file of candidates) {
		let head: string;
		try {
			head = (await fs.promises.readFile(file, 'utf-8')).slice(0, 400);
		} catch {
			continue; // 無い
		}
		const m = head.match(/CSM-VERSION:\s*(\d+)\.(\d+)\.(\d+)/);
		const version = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
		if (isOlderVersion(version, SUMMARY_HOOK_MIN_VERSION)) { legacy.push(file); }
	}
	return legacy;
}
