// agentDefinitionShadow.ts — 同名のエージェント定義が複数の場所にあるとき、実行時にどれが使われるかを求める
//
// v0.6.8: c:\xampp\.claude\agents と ~/.claude/agents の両方に同名・別内容の定義があり、
//   CSM で表示・編集しているファイルと、Claude Code が実行時に読むファイルが食い違うことがあった。
//
// Claude Code の解決規則（公式ドキュメント「Choose the subagent scope」2.1.333 時点）:
//   - 優先度: managed > --agents > プロジェクト `.claude/agents/` > ユーザー `~/.claude/agents/` > プラグイン
//   - プロジェクト側は「起動 cwd からリポジトリのルートまで」上にたどって探し、同名なら cwd に近い方を使う
// リポジトリ外（.git が見つからない）ときのたどり方は公式に記載が無いため、
// csm-ask-agent.py と同じく祖先をたどる（ホームの `.claude` はユーザー側なので除く）と仮定する。
//
// vscode 非依存（単体テスト可能）。ファイルの存在確認は差し替え可能。

import * as fs from 'fs';
import * as path from 'path';

export type ExistsFn = (p: string) => boolean;

const defaultExists: ExistsFn = (p) => {
	try { return fs.existsSync(p); } catch { return false; }
};

/** パスの比較用（Windows では大文字小文字・区切り文字の違いを吸収。他の OS は大文字小文字を区別する） */
export function normalizeForCompare(p: string): string {
	const s = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
	return process.platform === 'win32' ? s.toLowerCase() : s;
}

export function samePath(a: string, b: string): boolean {
	return normalizeForCompare(a) === normalizeForCompare(b);
}

/** start から上にたどって最初に `.git` を持つフォルダ（リポジトリのルート）。無ければ undefined */
export function findRepoRoot(start: string, exists: ExistsFn = defaultExists): string | undefined {
	let cur = path.resolve(start);
	for (;;) {
		if (exists(path.join(cur, '.git'))) { return cur; }
		const parent = path.dirname(cur);
		if (parent === cur) { return undefined; }
		cur = parent;
	}
}

/**
 * cwd で起動したとき Claude Code がプロジェクト側として探す `.claude/agents` を、近い順に返す。
 * - リポジトリ内: cwd からリポジトリのルートまで
 * - リポジトリ外: cwd から祖先へ（ホームフォルダの `.claude` はユーザー側なので含めない）
 */
export function projectAgentDirsFor(cwd: string, homeDir: string, exists: ExistsFn = defaultExists): string[] {
	const dirs: string[] = [];
	const repoRoot = findRepoRoot(cwd, exists);
	const userAgentsDir = path.join(homeDir, '.claude', 'agents');
	let cur = path.resolve(cwd);
	for (;;) {
		const candidate = path.join(cur, '.claude', 'agents');
		if (!samePath(candidate, userAgentsDir)) { dirs.push(candidate); }
		if (repoRoot && samePath(cur, repoRoot)) { break; }
		const parent = path.dirname(cur);
		if (parent === cur) { break; }
		cur = parent;
	}
	return dirs;
}

export interface RuntimeDefinition {
	filePath: string;
	source: 'project' | 'user';
}

/**
 * cwd で `claude --agent <name>` を起動したとき使われる定義ファイル。
 * ファイル名 `<name>.md`（CSM の作る形）で探す。見つからなければ null。
 */
export function resolveRuntimeDefinition(
	name: string,
	cwd: string,
	homeDir: string,
	exists: ExistsFn = defaultExists,
): RuntimeDefinition | null {
	for (const dir of projectAgentDirsFor(cwd, homeDir, exists)) {
		const file = path.join(dir, `${name}.md`);
		if (exists(file)) { return { filePath: file, source: 'project' }; }
	}
	const userFile = path.join(homeDir, '.claude', 'agents', `${name}.md`);
	if (exists(userFile)) { return { filePath: userFile, source: 'user' }; }
	return null;
}

export interface DefinitionWarningInput {
	/** CSM が表示・編集している定義 */
	displayedPath: string;
	/** 同名の別の定義（CSM が見つけたもの） */
	otherPaths: readonly string[];
	/** 実行時の cwd（紐づけセッションの cwd、無ければ workDir）。不明なら undefined */
	runtimeCwd?: string;
	/** runtimeCwd の出どころ */
	cwdSource?: 'session' | 'workDir';
	/** 実行時に使われる定義（runtimeCwd から求めたもの） */
	runtime: RuntimeDefinition | null;
}

export interface DefinitionWarning {
	/** 一覧の行に付ける短い印 */
	badge: string;
	/** ツールチップ・編集画面に出す説明 */
	message: string;
	/** 表示中のファイルが実行時に使われない（編集しても効かない）とき true */
	notUsedAtRuntime: boolean;
}

function sideLabel(source: 'project' | 'user'): string {
	return source === 'project' ? 'プロジェクト側' : 'ユーザー側';
}

/**
 * 同名定義の警告文を作る。同名の別定義が無く、実行時も表示中と同じなら null。
 */
export function buildDefinitionWarning(input: DefinitionWarningInput): DefinitionWarning | null {
	const others = input.otherPaths.filter((p) => !samePath(p, input.displayedPath));
	const runtimeDiffers = !!input.runtime && !samePath(input.runtime.filePath, input.displayedPath);
	if (others.length === 0 && !runtimeDiffers) { return null; }

	const otherList = others.map((p) => `\`${p}\``).join('、');
	const cwdText = input.runtimeCwd
		? `（cwd: \`${input.runtimeCwd}\`${input.cwdSource === 'workDir' ? '・作業フォルダから推定' : ''}）`
		: '';

	if (!input.runtime || !input.runtimeCwd) {
		return {
			badge: '⚠ 定義が複数',
			message: `同じ名前の定義が他にもあります: ${otherList}。実行時にどれが使われるかは起動フォルダで決まり、` +
				'プロジェクト側（`.claude/agents`）がユーザー側（`~/.claude/agents`）より優先されます。',
			notUsedAtRuntime: false,
		};
	}

	if (runtimeDiffers) {
		return {
			badge: '⚠ 実行時は別の定義',
			message: `実行時${cwdText}は${sideLabel(input.runtime.source)} \`${input.runtime.filePath}\` が使われます。` +
				`ここで表示・編集しているのは \`${input.displayedPath}\` なので、編集しても実行時には効きません。`,
			notUsedAtRuntime: true,
		};
	}

	return {
		badge: '⚠ 定義が複数',
		message: `実行時${cwdText}は${sideLabel(input.runtime.source)}（ここで表示中の \`${input.displayedPath}\`）が使われます。` +
			`同じ名前の定義が ${otherList} にもありますが、そちらは使われません。`,
		notUsedAtRuntime: false,
	};
}
