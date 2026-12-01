// agentDefinitionWarnings.ts — エージェント一覧・編集画面に出す「同名定義」警告を求める（v0.6.8）
//
// 判定の中身は agentDefinitionShadow.ts（vscode 非依存）。ここでは実行時 cwd の取得とキャッシュだけを行う。
// 一覧の表示を遅くしないため、同名の別定義が見つかったエージェントだけを対象にする。

import * as os from 'os';
import * as path from 'path';
import { AgentConfig } from '../models/types';
import { translateWorkDirPath } from '../utils/agentUtils';
import { resolveRuntimeDefinition, buildDefinitionWarning, DefinitionWarning } from './agentDefinitionShadow';

export type SessionCwdResolver = (sessionId: string) => Promise<string | undefined>;

// sessionId → 起動 cwd。取れたものはセッションの cwd が変わらないのでずっと覚えておく。
// 取れなかったもの（会話ファイルがまだ無い・一時的な読み込み失敗）は、後で作られることがあるので短時間だけ覚える
const sessionCwdCache = new Map<string, string>();
const sessionCwdMisses = new Map<string, number>();
const MISS_TTL_MS = 60_000;

async function cachedSessionCwd(sessionId: string, resolver: SessionCwdResolver): Promise<string | undefined> {
	const hit = sessionCwdCache.get(sessionId);
	if (hit) { return hit; }
	const missedAt = sessionCwdMisses.get(sessionId);
	if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) { return undefined; }
	let cwd: string | undefined;
	try { cwd = await resolver(sessionId); } catch { cwd = undefined; }
	if (cwd) {
		sessionCwdCache.set(sessionId, cwd);
		sessionCwdMisses.delete(sessionId);
	} else {
		sessionCwdMisses.set(sessionId, Date.now());
	}
	return cwd;
}

/** workDir を実在パスの形にそろえる（`\\` の重複・`~`）。展開できない相対パスは使わない */
function normalizeWorkDir(workDir: string, homeDir: string): string | undefined {
	let p = translateWorkDirPath(workDir.trim());
	if (p === '~' || p.startsWith('~/')) { p = path.join(homeDir, p.slice(1)); }
	return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? p : undefined;
}

/**
 * 1 件分の警告。同名の別定義が無ければ null。
 * 実行時 cwd は「紐づけセッションの cwd」→ 無ければ「作業フォルダ（workDir）」。
 * （`/csm-ask-agent` は紐づけがあればセッション cwd で、無ければ workDir で起動するため）
 */
export async function getDefinitionWarning(
	agent: AgentConfig,
	resolver: SessionCwdResolver,
	homeDir: string = os.homedir(),
): Promise<DefinitionWarning | null> {
	const others = agent.duplicateRuleFiles ?? [];
	if (!agent.ruleFile || others.length === 0) { return null; }

	let runtimeCwd: string | undefined;
	let cwdSource: 'session' | 'workDir' | undefined;
	if (agent.sessionId) {
		runtimeCwd = await cachedSessionCwd(agent.sessionId, resolver);
		if (runtimeCwd) { cwdSource = 'session'; }
	}
	if (!runtimeCwd && agent.workDir) {
		runtimeCwd = normalizeWorkDir(agent.workDir, homeDir);
		if (runtimeCwd) { cwdSource = 'workDir'; }
	}
	const runtime = runtimeCwd ? resolveRuntimeDefinition(agent.name, runtimeCwd, homeDir) : null;
	return buildDefinitionWarning({
		displayedPath: agent.ruleFile,
		otherPaths: others,
		runtimeCwd,
		cwdSource,
		runtime,
	});
}

/** 複数件まとめて（同名の別定義があるものだけ）。名前 → 警告 */
export async function getDefinitionWarnings(
	agents: readonly AgentConfig[],
	resolver: SessionCwdResolver,
): Promise<Map<string, DefinitionWarning>> {
	const result = new Map<string, DefinitionWarning>();
	const targets = agents.filter((a) => (a.duplicateRuleFiles?.length ?? 0) > 0);
	await Promise.all(targets.map(async (a) => {
		const w = await getDefinitionWarning(a, resolver);
		if (w) { result.set(a.name, w); }
	}));
	return result;
}

/** テスト用: キャッシュを空にする */
export function clearDefinitionWarningCache(): void {
	sessionCwdCache.clear();
	sessionCwdMisses.clear();
}
