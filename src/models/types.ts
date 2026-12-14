// 会話メッセージの型定義
export interface SessionMessage {
	type: 'user' | 'assistant' | 'file-history-snapshot' | 'queue-operation';
	uuid: string;
	parentUuid: string | null;
	timestamp: string;
	sessionId: string;
	cwd?: string;
	message?: {
		role: 'user' | 'assistant';
		content: string | ContentBlock[];
		model?: string;
	};
	userType?: string;
	gitBranch?: string;
	version?: string;
}

export interface ContentBlock {
	type: 'text' | 'thinking' | 'tool_use' | 'tool_result';
	text?: string;
	name?: string;
	input?: Record<string, unknown>;
}

// セッションメタデータ
/**
 * `~/.claude/sessions/<pid>.json` 全体のスキーマ（実物ベース、CC 2.1.220 で確認）。
 *
 * v0.5.22 レビュー修正 L3: agentWatcher が扱う "リッチメタ部分" は
 * `services/liveAgentTypes.SessionJsonMeta` に一本化した。本型はより網羅的な全体像を示す
 * ドキュメント兼テスト用の型（実コードで生成される shape と揃える）。
 */
export interface SessionMeta {
	pid: number;
	sessionId: string;
	cwd: string;
	startedAt: number;
	kind: string;
	entrypoint: string;
	// v0.5.22: CC 2.1.20x で確認された追加フィールド（sessions/*.json 実物・取締役側検証）
	version?: string;        // CC ランタイムのバージョン（例: "2.1.220"）
	peerProtocol?: number;   // ピアプロトコルバージョン（例: 1）
	name?: string;           // CC が付与するセッション表示名（例: "xampp-bc"）
	nameSource?: string;     // name の由来（例: "derived" / "user" 等）
	// v0.5.32: CC 2.1.220 で確認された追加フィールド。
	procStart?: string;      // プロセス生成識別子（大きな数値の文字列。例: "639205868972991280"）
	agent?: string;          // --agent 起動セッションのエージェント名（CC 2.1.220 時点では未付与。将来 CC が付与したら自動追従）
}

// 会話の解析済みデータ
export interface ParsedSession {
	id: string;
	filePath: string;
	project: string;
	firstMessage: string;
	lastTimestamp: Date;
	firstTimestamp: Date;
	fileSize: number;  // バイト単位のファイルサイズ
	model?: string;
	gitBranch?: string;
	claudeTitle?: string;  // Claude Codeの /rename で設定された名前
	customName?: string;   // Session Managerで設定した名前
	// v0.5.15: セッション作成時の実 cwd（JSONL 内の cwd フィールドから抽出）。
	//   `--resume` は作成時と同じ cwd でないと "No conversation found" で失敗する
	//   （実証済み既知問題）ため、生値を保持しておいて Claude 再開時にそのまま cwd 指定する。
	cwd?: string;
	messages: SimpleMessage[];
	// サブエージェント関連
	isSidechain?: boolean;       // subagents/ 配下の子エージェントか
	// v0.6.8: 利用者の発言が 1 件でもあるか（/model を開いただけ等は false）。
	//   大きいファイルで先頭・末尾にしか読んでおらず見つからない場合は undefined（不明＝隠さない）
	hasUserUtterance?: boolean;
	// v0.6.9: Claude Code 公式拡張で応答に付けたブックマークの件数（読み取りのみ・CSM のブックマークとは別）
	officialBookmarkCount?: number;
	agentId?: string;            // agent固有ID（agent-a{HASH}）
	agentType?: string;          // Explore, general-purpose, Plan, claude-code-guide
	agentDescription?: string;   // meta.jsonのdescription
	parentSessionId?: string;    // 親セッションのファイル名ベースID
}

export interface SimpleMessage {
	role: 'user' | 'assistant' | 'system';
	content: string;
	timestamp: Date;
	model?: string;
	// v0.5.20: JSONL 内の uuid（全文再取得用）
	uuid?: string;
	// v0.5.20: content の元バイト長（切り詰め判定用）
	fullBytes?: number;
	// v0.6.8: SDK / claude -p の途中で中継されたテキスト（isSynthetic: true）。利用者本人の発言ではない
	relayed?: boolean;
}

// メモリファイルの型
export interface MemoryFile {
	filePath: string;
	fileName: string;
	name: string;
	description: string;
	type: 'user' | 'feedback' | 'project' | 'reference';
	content: string;
	sizeBytes: number;
}

// エージェント設定
export interface AgentConfig {
	name: string;                // エージェント名（CLI用・英数字）
	displayName?: string;        // 日本語表示名（UI表示用）
	sessionId: string;           // 紐づけセッションID
	role: string;                // 役割（例: デバッグ・品質確認）
	description?: string;        // 英語 description（CC の自動委譲判定用。role とは別項目）
	displayRole?: string;        // 日本語役割説明（UI表示用）
	displayDescription?: string; // 日本語説明（UI表示用）
	// v0.5.14: fable / fable-1m を第一級モデルとして追加（Fable 5 解禁）
	model: 'fable' | 'fable-1m' | 'opus' | 'opus-1m' | 'sonnet' | 'sonnet-1m' | 'haiku'; // -1m = 1M 長文コンテキスト対応（opus-1m: Opus 4.8 + 1M）
	sessionMode?: 'fixed' | 'disposable'; // セッション運用（固定 / 使い捨て）
	ruleFile?: string;           // ルールファイルパス
	duplicateRuleFiles?: string[]; // v0.6.8: 同名の別定義のファイルパス（実行時の食い違い警告用・保存はしない）
	parentAgent?: string;        // 親エージェント名（班の場合）
	allowedTools?: string[];     // 許可ツール一覧
	workDir?: string;            // 作業ディレクトリ
	scope?: 'global' | 'project'; // ルールファイルのスコープ
	previousSessionIds?: string[]; // 過去のセッションID（直近5件）
	status?: 'active' | 'idle' | 'archived';
	// Phase 1b: モデル制御
	effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; // 推論努力レベル（xhigh: v2.1.111+, max: 全モデル可・コスト大につき上位モデル推奨。Opus 系既定=high）
	thinkingEnabled?: boolean;   // Extended Thinking 有効/無効
	permissionMode?: string;     // 権限モード（acceptEdits, auto, plan, default, bypassPermissions）
	// CC subagent frontmatter (2.1.15x+)
	isolation?: string;          // worktree 隔離（現行は 'worktree' のみ。'' / 未指定 = 隔離なし）
	background?: boolean;        // バックグラウンド実行
	maxTurns?: number;           // 最大ターン数（暴走/コスト制御・1以上。未指定=無制限）
	// 記録機能
	historyEnabled?: boolean;    // HISTORY自動追記（デフォルト: false）
	historyScope?: 'global' | 'project';  // HISTORY保存先スコープ上書き（未指定=.md実在スコープ）
	todoEnabled?: boolean;       // TODO管理（デフォルト: false）
	// 表示制御
	showInOrgChart?: boolean;    // 組織図に表示するか（デフォルト: false → グローバル）
	// Phase 2-1: 名前ベース resume（Claude Code v2.1.101+）
	// sessionId が空の場合に --resume <name> を使用するフラグ（CSM が sessionId を管理できない場合のフォールバック）
	useNameResume?: boolean;
	// v0.5.0 Sprint 3 T3.11〜T3.15: 組織構築サービス拡張
	guarded?: boolean;           // システムエージェント保護フラグ（削除不可）
	projectIds?: string[];       // 所属プロジェクトID一覧（project スコープ時）
}

// agentWatcher のイベントデータ
export interface AgentWatcherState {
	agentName: string;
	sessionId: string;
	isLive: boolean;
	activeSubagentIds: string[];
	actualModel?: string;       // JSONLから読み取った実際のモデル名
	modelMismatch?: boolean;    // 設定モデルと実モデルが不一致
	// v0.5.22: sessions/*.json から取得した公式メタ（P0: T6-1.3〜1.5）
	sessionKind?: string;       // 'interactive' | 'background' 等（CC 公式 kind）
	sessionEntrypoint?: string; // 'claude-vscode' | 'claude' 等
	sessionVersion?: string;    // CC ランタイムのバージョン
	sessionName?: string;       // CC 付与のセッション表示名
	sessionNameSource?: string; // 'derived' | 'user' 等
	sessionAgent?: string;      // --agent 起動時の agent フィールド
	// v0.6.4: 公式 status（'busy' | 'idle'）と変化時刻。一覧の [応答中]/[N分] 表示に使う
	sessionStatus?: string;
	sessionStatusUpdatedAt?: number;
}

// サブエージェント情報
export interface SubagentInfo {
	toolUseId: string;
	name: string;           // Task or Agent
	description?: string;
	startedAt: number;      // タイムスタンプ
}

// ローカル（プロジェクト固有）永続データ
export interface LocalManagerData {
	agents?: AgentConfig[];  // プロジェクト固有エージェント
}

// タスク状態
export type TaskStatus = 'pending' | 'running' | 'stalled' | 'completed' | 'error';

// タスクログ
export interface TaskLog {
	id: string;               // ユニークID
	agentName: string;        // エージェント名
	sessionId: string;        // エージェントのセッションID
	summary: string;          // タスク概要（最大200文字）
	outputFile?: string;      // 出力先ファイルパス
	status: TaskStatus;       // 現在の状態
	createdAt: number;        // 作成タイムスタンプ（ms）
	completedAt?: number;     // 完了タイムスタンプ（ms）
	toolUseId?: string;       // 自動検出時の tool_use ID
	notifiedStatus?: TaskStatus; // 最後に通知した状態
	lastNotifiedAt?: number;  // 最後に通知した時刻
}

// エージェントのセッション紐づけ情報（session-manager.json に保持）
export interface AgentSessionBinding {
	sessionId: string;
	previousSessionIds?: string[];
	sessionMode?: 'fixed' | 'disposable';
}

/** CSM フック設定（hook スクリプトが session-manager.json から読み取る） */
export interface CsmHookSettings {
	desktopNotification?: boolean; // Stop hook: terminalSequence でベル通知を発火 (default: false)
}

// 拡張機能の永続データ（グローバル）
export interface ManagerData {
	bookmarks: string[]; // セッションIDの配列
	tags: Record<string, string[]>; // タグ名 → セッションIDの配列
	customNames: Record<string, string>; // セッションID → カスタム名
	notes: Record<string, string>; // セッションID → メモ
	agents?: AgentConfig[]; // レガシー（後方互換・読み取り専用）— 新規書き込み禁止
	agentSessions?: Record<string, AgentSessionBinding>; // エージェント名 → セッション紐づけ（Phase 3+）
	ruleFolder?: string; // ルールフォルダパス（例: ~/.claude/agents）
	taskLogs?: TaskLog[]; // タスクログ
	hookSettings?: CsmHookSettings; // フック動作設定（hook スクリプトが直接読む）
}
