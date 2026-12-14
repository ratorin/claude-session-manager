// sessionFloatData.ts — 会話一覧のフロート表示に渡すデータを組み立てる（v0.6.9・vscode 非依存）
//
// 会話一覧（SessionTreeProvider）が読み込み済みのデータをそのまま使い、ファイルは読み直さない。

export interface FloatSessionInput {
	id: string;
	project: string;
	firstMessage: string;
	customName?: string;
	claudeTitle?: string;
	lastTimestamp: Date;
	model?: string;
	officialBookmarkCount?: number;
}

export interface FloatRow {
	id: string;
	name: string;
	lastMs: number;
	live: boolean;
	/** 稼働中のときの公式 status（busy / idle 等） */
	status?: string;
	bookmarked: boolean;
	tags: string[];
	hasCustomName: boolean;
	officialCount: number;
	agent?: string;
	model?: string;
}

export interface FloatGroup {
	project: string;
	label: string;
	rows: FloatRow[];
}

export interface FloatBuildInput {
	sessions: readonly FloatSessionInput[];
	liveIds: ReadonlySet<string>;
	bookmarks: ReadonlySet<string>;
	tags: Readonly<Record<string, readonly string[]>>;
	/** sessionId → エージェント名 */
	agentBySession: ReadonlyMap<string, string>;
	statusOf?: (sessionId: string) => { status?: string } | undefined;
}

/** プロジェクトのフォルダ名（末尾）を見出しにする */
export function projectLabel(project: string): string {
	const trimmed = (project || '').replace(/[\\/]+$/, '');
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1] : '(不明)';
}

/** プロジェクトごとにまとめる。まとまりも中身も新しい順 */
export function buildFloatGroups(input: FloatBuildInput): FloatGroup[] {
	const tagsBySession = new Map<string, string[]>();
	for (const [tag, ids] of Object.entries(input.tags)) {
		for (const id of ids) {
			const list = tagsBySession.get(id) ?? [];
			list.push(tag);
			tagsBySession.set(id, list);
		}
	}

	const groups = new Map<string, FloatGroup>();
	for (const s of input.sessions) {
		const key = (s.project || '').replace(/\\/g, '/').toLowerCase();
		const live = input.liveIds.has(s.id);
		const row: FloatRow = {
			id: s.id,
			name: s.customName || s.claudeTitle || s.firstMessage || s.id.substring(0, 8),
			lastMs: s.lastTimestamp.getTime(),
			live,
			status: live ? input.statusOf?.(s.id)?.status : undefined,
			bookmarked: input.bookmarks.has(s.id),
			tags: (tagsBySession.get(s.id) ?? []).slice().sort(),
			hasCustomName: !!s.customName,
			officialCount: s.officialBookmarkCount ?? 0,
			agent: input.agentBySession.get(s.id),
			model: s.model,
		};
		const g = groups.get(key) ?? { project: s.project, label: projectLabel(s.project), rows: [] };
		g.rows.push(row);
		groups.set(key, g);
	}
	const latest = (g: FloatGroup): number => Math.max(...g.rows.map((r) => r.lastMs));
	for (const g of groups.values()) { g.rows.sort((a, b) => b.lastMs - a.lastMs); }
	return [...groups.values()].sort((a, b) => latest(b) - latest(a));
}

export interface FloatWindowCommands {
	move: boolean;
	compact: boolean;
	alwaysOnTop: boolean;
}

export const FLOAT_COMMANDS = {
	move: 'workbench.action.moveEditorToNewWindow',
	compact: 'workbench.action.enableCompactAuxiliaryWindow',
	alwaysOnTop: 'workbench.action.enableWindowAlwaysOnTop',
} as const;

/**
 * 使えるコマンドと設定から、別ウィンドウ化・コンパクト・最前面のどれを実行するかを決める。
 * 別ウィンドウにできない（古い VS Code・一部のフォーク）ときは普通のタブのまま（どれも実行しない）。
 */
export function planFloatWindow(
	available: ReadonlySet<string>,
	settings: { newWindow: boolean; compact: boolean; alwaysOnTop: boolean },
): FloatWindowCommands {
	const move = settings.newWindow && available.has(FLOAT_COMMANDS.move);
	return {
		move,
		compact: move && settings.compact && available.has(FLOAT_COMMANDS.compact),
		alwaysOnTop: move && settings.alwaysOnTop && available.has(FLOAT_COMMANDS.alwaysOnTop),
	};
}
