import * as vscode from 'vscode';
import { SessionTreeProvider, SessionDecorationProvider } from './providers/sessionTreeProvider';
import { BookmarkTreeProvider } from './providers/bookmarkTreeProvider';
import { setupOfficialBookmarks } from './commands/officialBookmarkCommands';
import { getSharedOfficialBookmarkStore } from './services/officialBookmarks';
import { registerSessionFloatCommands } from './panels/sessionFloatPanel';
import { TagTreeProvider } from './providers/tagTreeProvider';
import { MemoryTreeProvider } from './providers/memoryTreeProvider';
import { AgentTreeProvider, AgentDecorationProvider } from './providers/agentTreeProvider';
import { AgentLiveTreeProvider } from './providers/agentLiveTreeProvider';
import { AgentFavoritesTreeProvider } from './providers/agentFavoritesTreeProvider';
import { OrchestrationTreeProvider } from './providers/orchestrationTreeProvider';
import { shouldShowInOrgChart } from './utils/agentUtils';
import { AgentWatcher } from './watchers/agentWatcher';
import { TaskTracker } from './watchers/taskTracker';
import { UsageMonitor } from './utils/usageMonitor';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionBackupManager, computeProtectedSids } from './services/sessionBackupService';
import { showBackupManagerPanel } from './panels/backupManagerPanel';
import * as dataStore from './models/dataStore';
import { SessionServiceDeps } from './services/sessionService';
import { registerSessionCommands } from './commands/sessionCommands';
import { registerAgentCommands } from './commands/agentCommands';
import { registerMigrationCommands } from './commands/migrationCommands';
import { registerOrgChartCommands } from './commands/orgChartCommands';
import { registerUtilityCommands } from './commands/utilityCommands';
import { openSessionInClaudeSmart } from './commands/openInClaudeHelper';
import { getConfig, getLocaleConfig, getAutoTranslateConfig } from './utils/config';
import { ensurePreCompactHook, ensurePreCompactSummaryHook, ensureGovernanceHook, ensureSessionAgentInjectHook, removeSessionAgentInjectHook, ensureSessionStopHook, ensureRecapCaptureHook, ensureInjectionDetectHook, migrateHooksToExecForm, healForeignOsHookPaths, removeAllCsmHooks } from './services/hookService';
import { runV04Migration, runV05Migration } from './services/migrationService';
import { initErrorReporter, logError } from './utils/errorReporter';
import { MainTabPanel } from './panels/mainTabPanel';
import { HelpFeedbackProvider } from './providers/helpFeedbackProvider';
import { setLocale, setAutoTranslate } from './services/i18nService';
import { AgentToolRunTracker, AgentToolRun, findEphemeralTranscript } from './services/agentToolRunService';
import { findOutdatedAskAgentTemplates } from './commands/migrationCommands';
// v0.5.22: ClaudeAgentsService は撤去。
//   ※ 撤去理由だった「claude agents --json は TTY 必須」は CC 2.1.2xx 現在は誤り（非 TTY でも可）。
//     ただし sessions/*.json の方が情報が多く低コストなため主データ源は据え置き。詳細は liveAgentTypes.ts。


export function activate(context: vscode.ExtensionContext) {
	// パッケージバージョン取得
	const currentVersion: string = context.extension.packageJSON?.version ?? '0.0.0';

	// エラーレポータ初期化（ローカルログ蓄積）
	initErrorReporter(currentVersion);

	// i18n: ロケールと自動翻訳フラグを設定値から初期化
	setLocale(getLocaleConfig());
	setAutoTranslate(getAutoTranslateConfig());

	// プロセス全体の未捕捉エラーを拾う
	process.on('unhandledRejection', (reason) => {
		void logError('error', 'unhandledRejection', reason);
	});
	process.on('uncaughtException', (err) => {
		void logError('error', 'uncaughtException', err);
	});

	// v0.6.7: session-manager.json の読み書き失敗・縮小検知を Output とポップアップで知らせる
	//   （読めないときは保存を中止する。詳細は ~/.claude/session-manager.guard.log にも残る）
	const dataStoreChannel = vscode.window.createOutputChannel('CSM Data Store');
	context.subscriptions.push(dataStoreChannel);
	dataStore.setDataStoreReporter({
		log: (line) => dataStoreChannel.appendLine(line),
		notifyError: (message) => {
			void vscode.window.showErrorMessage(message, '詳細を表示').then((choice) => {
				if (choice) { dataStoreChannel.show(true); }
			});
		},
	});

	// 旧版の Stop フック（session-summary.js）が残っていれば知らせる（CSM からは上書きしない）
	dataStore.findLegacySummaryHooks().then((files) => {
		for (const file of files) {
			dataStoreChannel.appendLine(
				`[${new Date().toISOString()}] [warn] 旧版の session-summary.js が設置されています: ${file}\n` +
				`    拡張と別のロック・非アトミック書き込みで notes を書くため、拡張機能フォルダの templates/csm-session-summary.js（v0.6.7）で置き換えてください。\n` +
				'    置き換えるまでの間も、拡張側が旧版のロック（session-manager.json.summary.lock）を併せて取るので同時書き込みは起きません');
		}
	}).catch(() => { /* 調査失敗は無視 */ });

	// session-manager.json マイグレーション: agents[] → agentSessions（一度だけ実行）
	dataStore.migrateAgentsToAgentSessions().catch(() => {
		// 失敗は dataStore が報告済み。読めないデータでは保存しない
	});

	// /csm-ask-agent のインストール状態はエージェントツリーのバナーで表示

	// v0.4.x マイグレーション（バージョン追跡＋バックスラッシュ自動修正）
	const extensionOutputChannelEarly = vscode.window.createOutputChannel('CSM Hook Setup');
	// dispose漏れ防止: Extension Host 共有プロセスでリークしないよう subscriptions に登録
	context.subscriptions.push(extensionOutputChannelEarly);
	runV04Migration(context, currentVersion, extensionOutputChannelEarly).catch(() => {
		// マイグレーション失敗は致命的ではない
	});
	runV05Migration(context, currentVersion, extensionOutputChannelEarly).catch(() => {
		// マイグレーション失敗は致命的ではない
	});

	// クロス OS パス self-heal: Windows ホストで書かれた C:/... の CSM hook を
	// 現在 OS の ~/.claude 配下へ修復する（VMware 共有 settings.json 対策）。
	// migrate/ensure より先に enqueue することで、後続の冪等判定が正しいパスを見る。
	healForeignOsHookPaths(extensionOutputChannelEarly).catch(() => {
		// パス修復失敗は致命的ではない
	});

	// 既存 hook を exec-form (args[]) に一括マイグレーション（Claude Code 2.1.139+）
	migrateHooksToExecForm(extensionOutputChannelEarly).catch(() => {
		// マイグレーション失敗は致命的ではない
	});

	// PreCompact hook の自動デプロイ（テンプレート→~/.claude/hooks/ + settings.json登録）
	ensurePreCompactHook(context.extensionPath, extensionOutputChannelEarly).catch(() => {
		// hook登録失敗は致命的ではない
	});
	// PreCompact Summary hook の自動デプロイ（全セッション対象・CSM_SUMMARY生成で文脈保持強化）
	ensurePreCompactSummaryHook(context.extensionPath, extensionOutputChannelEarly).catch(() => {
		// hook登録失敗は致命的ではない
	});
	// Stop hook の自動デプロイ（セッション終了時のHISTORY.md追記）
	ensureSessionStopHook(context.extensionPath, extensionOutputChannelEarly).catch(() => {
		// hook登録失敗は致命的ではない
	});
	// Recap Capture hook の自動デプロイ（/recap 結果を HISTORY.md へ自動追記）
	ensureRecapCaptureHook(context.extensionPath, extensionOutputChannelEarly).catch(() => {
		// hook登録失敗は致命的ではない
	});
	// Governance Capture hookの自動デプロイ（JSONL記録）
	ensureGovernanceHook(context.extensionPath, extensionOutputChannelEarly).catch(() => {
		// hook登録失敗は致命的ではない
	});
	// Injection Detect hookの自動デプロイ（WebFetch/WebSearch のプロンプトインジェクション検知）
	ensureInjectionDetectHook(context.extensionPath, extensionOutputChannelEarly).catch(() => {
		// hook登録失敗は致命的ではない
	});

	// desktopNotification 設定を session-manager.json に同期（hook スクリプトが読む）
	const syncDesktopNotification = (): void => {
		const enabled = vscode.workspace.getConfiguration('claudeManager.hooks').get<boolean>('desktopNotification.enabled', false);
		// 値が同じなら書き込まない。読めないときは保存しない（v0.6.7）
		dataStore.setHookSetting('desktopNotification', enabled).catch(() => { /* dataStore が報告済み */ });
	};
	syncDesktopNotification();
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('claudeManager.hooks.desktopNotification.enabled')) {
				syncDesktopNotification();
			}
		})
	);

	// TreeViewプロバイダーを作成
	const sessionProvider = new SessionTreeProvider();
	const bookmarkProvider = new BookmarkTreeProvider(
		() => sessionProvider.getAllParentSessions(),
		sessionProvider,
		() => getSharedOfficialBookmarkStore(),
	);
	// v0.6.9: Claude Code 公式の応答ブックマーク（読み取りのみ）を読み込み・監視する
	setupOfficialBookmarks(context, { sessionProvider, bookmarkProvider });
	const tagProvider = new TagTreeProvider(() => sessionProvider.getSessions());
	const memoryProvider = new MemoryTreeProvider();
	const sessionDecoProvider = new SessionDecorationProvider();
	// AgentWatcher: PIDベース監視 + サブエージェント検出を統合
	const agentWatcher = new AgentWatcher();
	context.subscriptions.push(agentWatcher);
	// v0.6.9: 会話一覧のフロート表示（データは sessionProvider と agentWatcher の結果を使い回す）
	registerSessionFloatCommands(context, sessionProvider, (sid) => agentWatcher.getSessionStatus(sid));

	// T2.16: claudeManager.agents.showOtherProjects 設定から初期状態を読み込む
	const showOtherProjectsInit = vscode.workspace.getConfiguration('claudeManager').get<boolean>('agents.showOtherProjects', true);
	const agentProvider = new AgentTreeProvider(
		() => sessionProvider.getSessions(),
		(id) => agentWatcher.isLive(id),
		() => agentWatcher.getActiveAgentNames(),
		(sessionId) => agentWatcher.getSessionMtime(sessionId),
	);
	agentProvider.setHideOtherProjects(!showOtherProjectsInit);

	// ライブ状態ビュー専用プロバイダ
	const agentLiveProvider = new AgentLiveTreeProvider();

	// お気に入りビュー専用プロバイダ
	const agentFavoritesProvider = new AgentFavoritesTreeProvider(
		() => sessionProvider.getSessions(),
		(id) => agentWatcher.isLive(id),
		() => agentWatcher.getActiveAgentNames()
	);

	// オーケストレーション可視化ビュープロバイダ
	const orchestrationProvider = new OrchestrationTreeProvider();

	// TreeDataProviderのEventEmitter解放を追跡
	context.subscriptions.push(sessionProvider, bookmarkProvider, tagProvider, memoryProvider, agentProvider, agentLiveProvider, agentFavoritesProvider, orchestrationProvider);

	// デコレーションプロバイダーを登録
	context.subscriptions.push(vscode.window.registerFileDecorationProvider(sessionDecoProvider));
	const agentDecoProvider = new AgentDecorationProvider();
	context.subscriptions.push(vscode.window.registerFileDecorationProvider(agentDecoProvider));

	// セッションロード完了時にブックマーク・タグを自動リフレッシュ
	sessionProvider.onDidRefresh(() => {
		bookmarkProvider.refresh();
		tagProvider.refresh();
	});

	// ステータスバーにエージェント稼働状況表示
	const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	statusBarItem.command = 'claudeManager.openOrgChart';
	statusBarItem.tooltip = '組織図を開く';
	context.subscriptions.push(statusBarItem);

	// AgentWatcher の状態変更時にステータスバー＋ツリーを更新
	function updateStatusBar(): void {
		dataStore.getAgents().then((agents) => {
			try {
				// 組織図エージェントのみカウント（showInOrgChart: true）
				const orgAgents = agents.filter((a) => shouldShowInOrgChart(a));
				const orgCount = orgAgents.length;

				if (!agentWatcher.isEnabled()) {
					// 監視無効時は静的表示のみ
					statusBarItem.text = `👥 ${orgCount}`;
					statusBarItem.tooltip = 'エージェント監視: OFF（設定で有効化できます）';
					statusBarItem.backgroundColor = undefined;
					statusBarItem.show();
					return;
				}

				const activeNames = agentWatcher.getActiveAgentNames();
				// 組織図エージェントの中でアクティブなもののみカウント
				const orgAgentNames = new Set(orgAgents.map((a) => a.name));
				const activeOrgNames = [...activeNames].filter((n) => orgAgentNames.has(n));
				const activeCount = activeOrgNames.length;

				if (activeCount === 0) {
					statusBarItem.text = `👥 ${orgCount}`;
					statusBarItem.tooltip = `動作中のエージェントなし（組織図: ${orgCount}件）`;
					statusBarItem.backgroundColor = undefined;
				} else {
					statusBarItem.text = `🟢 ${activeCount} 👥 ${orgCount}`;
					statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
					// 和名があれば「和名（英語名）」形式で表示
					const displayNameMap = new Map(orgAgents.map((a) => [a.name, a.displayName]));
					const nameList = activeOrgNames.map((n) => {
						const dn = displayNameMap.get(n);
						return dn ? `▶ ${dn}（${n}）` : `▶ ${n}`;
					}).join('\n');
					statusBarItem.tooltip = `動作中: ${activeCount}件 / 組織図: ${orgCount}件\n${nameList}`;
				}
				statusBarItem.show();
			} catch {
				statusBarItem.text = `👥 ?`;
				statusBarItem.backgroundColor = undefined;
				statusBarItem.show();
			}
		}).catch(() => {
			statusBarItem.text = `👥 ?`;
			statusBarItem.show();
		});
	}

	// TaskTracker: AgentWatcher に便乗してタスク状態を評価
	const taskTracker = new TaskTracker(agentWatcher);
	context.subscriptions.push(taskTracker);

	// TaskTracker → AgentTreeProvider 連携
	agentProvider.setTaskProvider((agentName) => taskTracker.getVisibleTasksForAgent(agentName));

	// v0.6.0 R3/R4/R5: Agent ツール経由の「一時実行」を可視化する
	//   docs/agent-invocation-architecture.md 参照。
	//   親セッション JSONL は数百 MB になりうるので走査は必ず非同期＋増分で行い、
	//   TreeProvider へは集計済みのメモリ結果だけを同期参照させる。
	const agentToolRunTracker = new AgentToolRunTracker();
	agentProvider.setEphemeralRunProvider((agentName) => agentToolRunTracker.getRuns(agentName));
	agentProvider.setSessionBytesProvider((sessionId) => agentToolRunTracker.getSessionBytes(sessionId));

	// 走査対象は「エージェントに紐づいたセッション」= 依頼を出す側の親セッション。
	// 全セッションを舐めると数 GB になるため、対象を紐づけ済みに限定する。
	const refreshAgentToolRuns = async (): Promise<void> => {
		try {
			const agents = await dataStore.getAgents();
			const sessionIds = agents.map((a) => a.sessionId).filter((id): id is string => !!id);
			if (sessionIds.length === 0) { return; }
			const changed = await agentToolRunTracker.refresh(sessionIds);
			if (changed) { agentProvider.refresh(); }
		} catch (e) {
			void logError('warn', 'refreshAgentToolRuns', e);
		}
	};
	// v0.6.0: /csm-ask-agent テンプレートの更新チェック。
	//   インストール時に「既存はスキップ」していたため、修正が届かないまま
	//   古いスクリプトが動き続ける事故があった。起動時に一度だけ通知する。
	const askAgentTemplateTimer = setTimeout(() => {
		void (async () => {
			try {
				const outdated = await findOutdatedAskAgentTemplates(context.extensionPath);
				if (outdated.length === 0) { return; }
				const choice = await vscode.window.showInformationMessage(
					`/csm-ask-agent のスクリプトが古いままです（${outdated.length}ファイル）。更新すると紐づけ解決の不具合が直ります。`,
					'更新する', '後で',
				);
				if (choice === '更新する') {
					await vscode.commands.executeCommand('claudeManager.updateCsmAskAgentTemplates');
				}
			} catch (e) {
				void logError('warn', 'askAgentTemplateCheck', e);
			}
		})();
	}, 12000);
	context.subscriptions.push({ dispose: () => clearTimeout(askAgentTemplateTimer) });

	// 初回は起動直後の負荷を避けて少し遅らせる
	const agentToolRunInitialTimer = setTimeout(() => { void refreshAgentToolRuns(); }, 8000);
	const agentToolRunPollTimer = setInterval(() => { void refreshAgentToolRuns(); }, 5 * 60 * 1000);
	context.subscriptions.push({
		dispose: () => {
			clearTimeout(agentToolRunInitialTimer);
			clearInterval(agentToolRunPollTimer);
		},
	});

	// AgentWatcher のイベントでステータスバー＋ツリーをリフレッシュ
	agentWatcher.onDidChange(() => {
		updateStatusBar();
		// モデル不一致情報をagentProviderに連携してからリフレッシュ
		agentProvider.setWatcherStates(agentWatcher.getStates());
		agentProvider.refresh();
		agentFavoritesProvider.setWatcherStates(agentWatcher.getStates());
		agentFavoritesProvider.refresh();
		// ライブ状態ビューをリフレッシュ（agentWatcher ベースに切替済み）
		agentLiveProvider.refresh();
		// ライブセッション情報をsessionTreeProviderに連携（H-3: 二重ポーリング統合）
		sessionProvider.setLiveSessionIds(agentWatcher.getLiveSessionIds());
		// タスク状態を評価（通知含む）
		taskTracker.evaluate().then(() => {
			dataStore.getTaskLogs().then(logs => taskTracker.notify(logs)).catch(() => {/* ignore */});
		}).catch(() => {/* ignore */});
	});

	// TaskTracker の状態変更時にツリーをリフレッシュ
	taskTracker.onDidChange(() => {
		agentProvider.refresh();
	});

	// 設定からデフォルトのソート/グループモードを適用
	const initialSortMode = getConfig<string>('defaultSortMode', 'updated-desc');
	const initialGroupMode = getConfig<string>('defaultGroupMode', 'date');
	sessionProvider.setSortMode(initialSortMode as 'updated-desc' | 'updated-asc' | 'created-desc' | 'created-asc' | 'name' | 'count' | 'model');
	sessionProvider.setGroupMode(initialGroupMode as 'date' | 'tag' | 'agent' | 'flat');

	// v0.5.22: ClaudeAgentsService（claude agents --json 依存）を撤去。
	//   agentWatcher の PID + sessions/*.json 監視がライブデータソース。
	//   （注: `claude agents --json` は現在 非 TTY でも利用可。経緯は liveAgentTypes.ts のコメント参照）
	agentLiveProvider.setAgentWatcher(agentWatcher);
	orchestrationProvider.setAgentWatcher(agentWatcher);

	// AgentWatcher を起動
	agentWatcher.start();

	// 起動時スキャン: 過去の JSONL から未紐づけエージェントを一括自動紐づけ
	agentWatcher.scanProjectsForAutoLink().catch(() => {
		// スキャン失敗は致命的ではない
	});

	// --- 利用率モニター ---
	// v0.6.5: 計測結果を globalStorage に置いて全ウィンドウで共有する（3 ウィンドウ開いても API 呼び出しは間隔あたり約 1 回）
	const usageMonitor = new UsageMonitor(context.globalStorageUri.fsPath);
	context.subscriptions.push(usageMonitor);

	// 利用率モニターの起動（設定に応じて）
	function startUsageMonitorIfEnabled(): void {
		const enabled = getConfig<boolean>('enableUsageMonitor', false);
		if (enabled) {
			const interval = getConfig<number>('usageMonitorInterval', 300);
			usageMonitor.start(interval);
		} else {
			usageMonitor.stop();
		}
	}
	startUsageMonitorIfEnabled();

	// --- セッションバックアップ（リンク切れ対策） ---
	// 紐づけ済みセッションの会話ログを CSM 管理フォルダへ増分バックアップし、
	// Claude Code の自動削除（cleanupPeriodDays）等で消えても復元できるようにする。
	const sessionBackupLog = vscode.window.createOutputChannel('CSM Session Backup');
	context.subscriptions.push(sessionBackupLog);
	// 「保護対象」sessionId（紐づけ・お気に入り・タグ・カスタム名・メモ）を集約する
	const gatherProtectedSids = async (): Promise<Set<string>> => {
		const [agents, bookmarks, tags, customNames, notes] = await Promise.all([
			dataStore.getAgents(),
			dataStore.getBookmarks(),
			dataStore.getAllTags(),
			dataStore.getAllCustomNames(),
			dataStore.getAllNotes(),
		]);
		return computeProtectedSids({
			agentSids: agents.flatMap((a) => [a.sessionId || '', ...(a.previousSessionIds || [])]),
			bookmarks,
			tagSids: Object.values(tags).flat(),
			customNameSids: Object.keys(customNames),
			noteSids: Object.keys(notes),
		});
	};
	const sessionBackupManager = new SessionBackupManager(
		async () => (await dataStore.getAgents()).map((a) => a.sessionId || '').filter(Boolean),
		gatherProtectedSids,
		sessionBackupLog,
	);
	context.subscriptions.push(sessionBackupManager);
	function startSessionBackupIfEnabled(): void {
		const enabled = getConfig<boolean>('sessionBackup.enabled', true);
		if (enabled) {
			const interval = getConfig<number>('sessionBackup.intervalMinutes', 60);
			const maxMB = getConfig<number>('sessionBackup.maxFileSizeMB', 100);
			const cleanupEnabled = getConfig<boolean>('sessionBackup.autoCleanupOrphaned', false);
			const cleanupDays = getConfig<number>('sessionBackup.autoCleanupDays', 180);
			sessionBackupManager.start(interval, maxMB, {
				enabled: cleanupEnabled,
				olderThanDays: cleanupDays > 0 ? cleanupDays : null,
			});
		} else {
			sessionBackupManager.stop();
		}
	}
	startSessionBackupIfEnabled();

	// バックアップ管理画面を開くコマンド
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.manageSessionBackups', () => showBackupManagerPanel(context)),
	);

	// 保持期間（cleanupPeriodDays）が短い場合の一度きりの注意喚起（知らずに紐づけが消えるのを防ぐ）
	void maybeWarnAboutCleanupPeriod(context, sessionBackupLog);

	// CSM hook 全除去コマンド（アンインストール前の手動クリーンアップ・B案）
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.removeAllHooks', async () => {
			const choice = await vscode.window.showWarningMessage(
				'CSM が登録したすべての hook を ~/.claude/settings.json から削除し、'
				+ '~/.claude/hooks/csm-*.js を .trash/ へ退避します。\n\n'
				+ '※ CSM を有効なまま実行すると次回起動時に再登録されます。'
				+ 'アンインストール直前の最終クリーンアップとしてお使いください。',
				{ modal: true },
				'削除する'
			);
			if (choice !== '削除する') { return; }
			try {
				const { removed, trashed } = await removeAllCsmHooks(extensionOutputChannelEarly);
				vscode.window.showInformationMessage(
					`CSM hook を削除しました（settings: ${removed} 件 / スクリプト ${trashed} 件を .trash/ へ退避）。`
				);
			} catch (err) {
				vscode.window.showErrorMessage(`CSM hook の削除に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
			}
		})
	);

	// 利用率手動更新コマンド
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.refreshUsage', async () => {
			const enabled = getConfig<boolean>('enableUsageMonitor', false);
			if (!enabled) {
				vscode.window.showWarningMessage('利用制限モニターが無効です。設定から claudeManager.enableUsageMonitor を有効にしてください');
				return;
			}
			await usageMonitor.refresh();
			vscode.window.showInformationMessage('利用制限を更新しました');
		})
	);

	// 利用率メニュー（StatusBarクリック時）
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.openUsageMenu', async () => {
			// v0.5.17 §4-2: 現在のステータスバースタイルを取得
			const cfgUsage = vscode.workspace.getConfiguration('claudeManager.usage');
			const currentStyle = cfgUsage.get<string>('statusBarStyle', 'full');
			const styleLabels: Record<string, string> = {
				full: 'フル表示（%＋リセット時刻）',
				compact: 'コンパクト表示（%のみ）',
				'max-only': '最逼迫のみ（1枠のみ表示）',
			};
			const items: vscode.QuickPickItem[] = [
				{
					label: '$(browser) Claude Code を開く',
					description: 'Account & Usage はサイドバーから参照',
					detail: 'Claude Code パネルをサイドバーに表示します',
				},
				{
					label: '$(link-external) claude.ai/settings/usage をブラウザで開く',
					description: '使用量ページをブラウザで表示',
					detail: 'https://claude.ai/settings/usage',
				},
				{
					label: '$(refresh) 利用率を再取得',
					description: '最新の利用率データを取得します',
				},
				{
					label: '$(list-selection) 表示スタイルを切替',
					description: `現在: ${styleLabels[currentStyle] || currentStyle}`,
					detail: 'full / compact / max-only を選択します',
				},
			];

			const selected = await vscode.window.showQuickPick(items, {
				placeHolder: 'Claude 利用率 — 操作を選択',
				title: 'Claude 利用状況',
			});

			if (!selected) { return; }

			if (selected.label.startsWith('$(browser)')) {
				// Claude Code パネルを開く（fallback あり）
				try {
					await vscode.commands.executeCommand('claude-vscode.sidebar.open');
				} catch {
					try {
						await vscode.commands.executeCommand('claude-vscode.editor.open');
					} catch {
						vscode.window.showWarningMessage('Claude Code 拡張が見つかりません。拡張機能マーケットプレースからインストールしてください。');
					}
				}
			} else if (selected.label.startsWith('$(link-external)')) {
				// claude.ai をブラウザで開く
				const primaryUrl = vscode.Uri.parse('https://claude.ai/settings/usage');
				await vscode.env.openExternal(primaryUrl);
			} else if (selected.label.startsWith('$(refresh)')) {
				// 利用率を再取得
				const enabled = getConfig<boolean>('enableUsageMonitor', false);
				if (!enabled) {
					vscode.window.showWarningMessage('利用制限モニターが無効です。設定から claudeManager.enableUsageMonitor を有効にしてください');
					return;
				}
				await usageMonitor.refresh();
				vscode.window.showInformationMessage('利用制限を更新しました');
			} else if (selected.label.startsWith('$(list-selection)')) {
				// v0.5.17 §4-2: ステータスバースタイル切替
				const styleItems: (vscode.QuickPickItem & { value: string })[] = [
					{ label: 'フル表示', description: '5% 4.5h / 7% 7d / S 3% 5d20h / O 20% 5d10h', value: 'full' },
					{ label: 'コンパクト', description: '5% / 7% / S 3% / O 20%', value: 'compact' },
					{ label: '最逼迫のみ', description: '最も利用率が高い1枠のみ', value: 'max-only' },
				];
				for (const s of styleItems) { if (s.value === currentStyle) { s.label = `$(check) ${s.label}`; } }
				const chosen = await vscode.window.showQuickPick(styleItems, {
					placeHolder: 'ステータスバー表示スタイルを選択',
					title: 'Claude 利用率 — 表示スタイル',
				});
				if (chosen) {
					await cfgUsage.update('statusBarStyle', chosen.value, vscode.ConfigurationTarget.Global);
					// v0.6.5: 表示の切替だけなので API は呼ばず、最後の結果で描き直す
					await usageMonitor.rerender();
					vscode.window.showInformationMessage(`表示スタイルを「${styleLabels[chosen.value]}」に切替しました`);
				}
			}
		})
	);

	// 設定変更時に AgentWatcher / UsageMonitor を再起動
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
		if (
			e.affectsConfiguration('claudeManager.enableAgentMonitor') ||
			e.affectsConfiguration('claudeManager.agentMonitorInterval') ||
			e.affectsConfiguration('claudeManager.detectionMode') ||
			e.affectsConfiguration('claudeSessionManager.detectionMode')
		) {
			const wasEnabled = agentWatcher.isEnabled();
			agentWatcher.restart();
			sessionProvider.restartPolling();
			updateStatusBar();
			// H-4: 監視ONからOFF切替時にrunning/stalledをpendingにリセット
			if (wasEnabled && !agentWatcher.isEnabled()) {
				taskTracker.resetOnMonitorDisabled();
			}
		}
		if (e.affectsConfiguration('claudeManager.enableUsageMonitor') || e.affectsConfiguration('claudeManager.usageMonitorInterval')) {
			startUsageMonitorIfEnabled();
		}
		if (
			e.affectsConfiguration('claudeManager.sessionBackup.enabled') ||
			e.affectsConfiguration('claudeManager.sessionBackup.intervalMinutes') ||
			e.affectsConfiguration('claudeManager.sessionBackup.maxFileSizeMB') ||
			e.affectsConfiguration('claudeManager.sessionBackup.autoCleanupOrphaned') ||
			e.affectsConfiguration('claudeManager.sessionBackup.autoCleanupDays')
		) {
			startSessionBackupIfEnabled();
		}
		// v0.5.17 §4-2: ステータスバースタイル / show5dColumns の変更は即時反映
		if (
			e.affectsConfiguration('claudeManager.usage.statusBarStyle') ||
			e.affectsConfiguration('claudeManager.usage.show5dColumns')
		) {
			// v0.6.5: 表示設定の変更では API を呼ばない（最後の結果で描き直す）
			void usageMonitor.rerender();
		}
		// v0.5.17 §4-6 / §4-12: セッション表示・タブバー・description 設定の変更を反映
		if (
			e.affectsConfiguration('claudeManager.sessions.descriptionFields') ||
			e.affectsConfiguration('claudeManager.sessions.expandRecentDateGroupsOnly') ||
			e.affectsConfiguration('claudeManager.sessions.showFileSize') ||
			e.affectsConfiguration('claudeManager.sessions.hideEmptySessions') ||
			e.affectsConfiguration('claudeManager.ui.showTabBar')
		) {
			sessionProvider.refresh();
		}
		// v0.5.18 §4-4 §4-8: agents 表示設定の変更を反映
		if (
			e.affectsConfiguration('claudeManager.agents.expandMode') ||
			e.affectsConfiguration('claudeManager.agents.activeOnly') ||
			e.affectsConfiguration('claudeManager.agents.defaultGroupMode')
		) {
			const cfg2 = vscode.workspace.getConfiguration('claudeManager');
			const gm = cfg2.get<string>('agents.defaultGroupMode', 'org');
			if (gm === 'org' || gm === 'model' || gm === 'status' || gm === 'flat') {
				agentProvider.setGroupMode(gm);
			}
			agentProvider.setActiveOnly(cfg2.get<boolean>('agents.activeOnly', false));
			agentProvider.refresh();
		}
		if (e.affectsConfiguration('claudeManager.locale')) {
			setLocale(getLocaleConfig());
		}
		if (e.affectsConfiguration('claudeManager.locale.autoTranslate')) {
			setAutoTranslate(getAutoTranslateConfig());
		}
	}));

	// ウェルカム画面の表示制御用コンテキストキーを更新
	function updateHasAgentsContext(): void {
		dataStore.getAgents().then(agents => {
			vscode.commands.executeCommand('setContext', 'claudeManager.hasAgents', agents.length > 0);
		}).catch(() => {/* ignore */});
	}


	// OutputChannel（エラーログ出力用）— 起動時に即作成
	const extensionOutputChannel = vscode.window.createOutputChannel('CSM Session Manager');
	context.subscriptions.push(extensionOutputChannel);
	function getExtensionOutputChannel(): vscode.OutputChannel {
		return extensionOutputChannel;
	}

	// SessionService 依存オブジェクト（activate内クロージャ変数を注入）
	const sessionServiceDeps: SessionServiceDeps = {
		outputChannel: extensionOutputChannel,
		agentWatcher,
	};

	// 全ビューをリフレッシュするヘルパー
	function refreshAll(): void {
		sessionProvider.refresh();
		bookmarkProvider.refresh();
		tagProvider.refresh();
		agentProvider.refresh();
		agentFavoritesProvider.refresh();
		sessionDecoProvider.refresh();
		// agentWatcher.scheduleUpdate() → onDidChange → updateStatusBar() の順で実行
		// updateStatusBar()を直接呼ぶとstates再構築前の古いデータを表示するため、
		// onDidChangeイベント経由に統一する
		agentWatcher.scheduleUpdate();
		// 監視無効時はonDidChangeが発火しないため直接更新
		if (!agentWatcher.isEnabled()) {
			updateStatusBar();
		}
		updateHasAgentsContext();
	}

	// TreeViewを登録（Disposableをsubscriptionsに追跡）
	const claudeAgentsTreeView = vscode.window.createTreeView('claudeAgents', {
		treeDataProvider: agentProvider,
		dragAndDropController: agentProvider,
		canSelectMany: false,
	});
	const claudeAgentsLiveTreeView = vscode.window.createTreeView('claudeAgentsLive', {
		treeDataProvider: agentLiveProvider,
	});
	const claudeOrchestrationTreeView = vscode.window.createTreeView('claudeOrchestration', {
		treeDataProvider: orchestrationProvider,
	});

	// v0.5.18 §4-4: TreeView.badge — 稼働中エージェント数を claudeAgents / claudeAgentsLive のビューアイコンに表示
	const applyBadge = (view: vscode.TreeView<unknown>, badge: { count: number; total: number }): void => {
		if (badge.count > 0) {
			view.badge = {
				value: badge.count,
				tooltip: `${badge.count} 件のエージェントが稼働中（登録 ${badge.total} 件中）`,
			};
		} else {
			view.badge = undefined;
		}
	};
	context.subscriptions.push(agentProvider.onDidChangeBadge((badge) => {
		applyBadge(claudeAgentsTreeView, badge);
		applyBadge(claudeAgentsLiveTreeView, badge);
	}));
	// 初期値を反映
	applyBadge(claudeAgentsTreeView, agentProvider.getLastBadge());
	applyBadge(claudeAgentsLiveTreeView, agentProvider.getLastBadge());

	// v0.5.18 §4-4 §4-8: 起動時に defaultGroupMode / activeOnly を反映
	{
		const cfg0 = vscode.workspace.getConfiguration('claudeManager');
		const gm = cfg0.get<string>('agents.defaultGroupMode', 'org');
		if (gm === 'model' || gm === 'status' || gm === 'flat') {
			agentProvider.setGroupMode(gm);
		}
		if (cfg0.get<boolean>('agents.activeOnly', false)) {
			agentProvider.setActiveOnly(true);
		}
	}
	context.subscriptions.push(
		vscode.window.createTreeView('claudeSessions', { treeDataProvider: sessionProvider }),
		vscode.window.createTreeView('claudeBookmarks', { treeDataProvider: bookmarkProvider }),
		vscode.window.createTreeView('claudeTags', { treeDataProvider: tagProvider }),
		vscode.window.createTreeView('claudeMemory', { treeDataProvider: memoryProvider }),
		vscode.window.createTreeView('claudeAgentsFavorites', { treeDataProvider: agentFavoritesProvider }),
		claudeAgentsTreeView,
		claudeAgentsLiveTreeView,
		claudeOrchestrationTreeView,
	);

	// T1.10: claudeMain WebviewView Container（プロジェクト用 WebView）を登録
	const mainTabPanel = new MainTabPanel(context.extensionUri);
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(MainTabPanel.viewType, mainTabPanel, {
			webviewOptions: { retainContextWhenHidden: true },
		})
	);

	// T1.13: claudeHelp — Help & Feedback ビュー登録
	const extensionVersion = context.extension.packageJSON.version as string ?? '0.0.0';
	const helpFeedbackProvider = new HelpFeedbackProvider(extensionVersion);
	context.subscriptions.push(
		vscode.window.createTreeView('claudeHelp', { treeDataProvider: helpFeedbackProvider })
	);

	// セッション・メモリ関連コマンド登録
	registerSessionCommands(context, {
		sessionProvider, bookmarkProvider, tagProvider, memoryProvider, refreshAll,
	});

	// エージェント管理コマンド登録
	registerAgentCommands(context, {
		sessionProvider, agentProvider, agentWatcher, sessionServiceDeps,
		refreshAll, getExtensionOutputChannel, updateStatusBar, extensionOutputChannel,
		claudeAgentsTreeView, // v0.5.17 §4-1: searchAgents で reveal に使用
	});

	// 組織図・ディレクター関連コマンド登録
	registerOrgChartCommands(context, {
		sessionProvider, bookmarkProvider, tagProvider,
		refreshAll, getExtensionOutputChannel, extensionOutputChannel,
	});

	// マイグレーション・インストール関連コマンド登録
	registerMigrationCommands(context, {
		refreshAll, getExtensionOutputChannel, extensionOutputChannel,
	});

	// ユーティリティコマンド登録
	registerUtilityCommands(context, {
		sessionProvider, bookmarkProvider, memoryProvider, refreshAll,
	});

	// ライブ状態の手動リフレッシュコマンド（agentWatcher ベース）
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.refreshLiveAgents', () => {
			agentWatcher.scheduleUpdate();
			vscode.window.showInformationMessage('ライブ状態を更新しました');
		})
	);

	// v0.5.22: ClaudeAgentsService 撤去に伴い、可視性通知は agentLiveProvider 側で no-op 実装済み。
	//   agentWatcher は可視性に依存しない常時監視なので、tab 可視性通知は将来的な拡張のため残置。
	context.subscriptions.push(
		claudeAgentsLiveTreeView.onDidChangeVisibility(e => {
			agentLiveProvider.notifyTabVisible(e.visible);
		})
	);
	// 起動時: TreeView が既に可視なら即座にポーリング開始
	if (claudeAgentsLiveTreeView.visible) {
		agentLiveProvider.notifyTabVisible(true);
	}

	// T7 オーケストレーション: ビューの可視性変化でポーリング制御
	context.subscriptions.push(
		claudeOrchestrationTreeView.onDidChangeVisibility(e => {
			orchestrationProvider.setVisible(e.visible);
		})
	);
	if (claudeOrchestrationTreeView.visible) {
		orchestrationProvider.setVisible(true);
	}

	// T7.6: オーケストレーション専用コマンド
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.refreshOrchestration', () => {
			orchestrationProvider.refresh();
			vscode.window.showInformationMessage('オーケストレーション状態を更新しました');
		}),
		// v0.5.29: 共通ヘルパー経由。orchestration session は cwd を既に持っているので直渡し。
		// v0.6.0 R3: 一時実行（Agent ツール経由）の行をクリックしたとき。
		//   一時実行そのものは永続セッションを持たないので、
		//   トランスクリプトが一時領域に残っていればそれを、無ければ呼び出し元セッションを開く。
		vscode.commands.registerCommand('claudeManager.openEphemeralRunSource', async (run: AgentToolRun) => {
			if (!run) { return; }
			const transcript = await findEphemeralTranscript(run.parentSessionId, run.agentName);
			if (transcript) {
				const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(transcript));
				await vscode.window.showTextDocument(doc, { preview: true });
				return;
			}
			const choice = await vscode.window.showInformationMessage(
				`「${run.description || run.agentName}」は Agent ツール経由の一時実行です。`
				+ '会話は使い捨てで、一時領域からも既に削除されています。',
				'呼び出し元セッションを開く',
			);
			if (choice && run.parentSessionId) {
				await openSessionInClaudeSmart({ sessionId: run.parentSessionId });
			}
		}),
		vscode.commands.registerCommand('claudeManager.openSessionInOrchestration', async (session: import('./services/orchestrationViewModel').OrchestrationSession) => {
			if (session.sessionId) {
				await openSessionInClaudeSmart({
					sessionId: session.sessionId,
					sessionCwd: session.cwd,
				});
			}
		}),
		vscode.commands.registerCommand('claudeManager.copyOrchestrationSessionId', async (item: import('./providers/orchestrationTreeProvider').SessionItem) => {
			const sid = item.session.sessionId;
			if (sid) {
				await vscode.env.clipboard.writeText(sid);
				vscode.window.showInformationMessage(`セッション ID をコピーしました: ${sid.substring(0, 8)}…`);
			}
		}),
		// v0.5.29: 共通ヘルパー経由。orchestration session の cwd を渡す。
		vscode.commands.registerCommand('claudeManager.openOrchestrationSessionInClaude', async (item: import('./providers/orchestrationTreeProvider').SessionItem) => {
			const sid = item.session.sessionId;
			if (sid) {
				await openSessionInClaudeSmart({
					sessionId: sid,
					sessionCwd: item.session.cwd,
				});
			}
		}),
	);

	// TASK-7: /goal コマンド連動 PoC — CSM タスクログを目標として表示
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.showGoals', async () => {
			const logs = await dataStore.getTaskLogs();
			const running = logs.filter(l => l.status === 'running' || l.status === 'pending');
			if (running.length === 0) {
				vscode.window.showInformationMessage('現在実行中のタスク目標はありません');
				return;
			}
			// タスクの要約を改行区切りでクリップボードにコピー（/goal コマンドへの貼り付け用）
			const goalText = running
				.map((l, i) => `${i + 1}. [${l.agentName}] ${l.summary}`)
				.join('\n');
			await vscode.env.clipboard.writeText(goalText);
			vscode.window.showInformationMessage(
				`${running.length} 件の目標をクリップボードにコピーしました。Claude Code で /goal を実行して貼り付けてください。`
			);
		})
	);

	// エージェントフィルター: 他プロジェクトのエージェントを非表示/表示切り替え (T2.16: 設定に永続化)
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.toggleAgentFilter', () => {
			const currentHide = agentProvider.getHideOtherProjects();
			const newHide = !currentHide;
			agentProvider.setHideOtherProjects(newHide);
			// 設定に永続化（グローバル）
			vscode.workspace.getConfiguration('claudeManager').update('agents.showOtherProjects', !newHide, vscode.ConfigurationTarget.Global).then(undefined, () => { /* 無視 */ });
			vscode.window.showInformationMessage(`他プロジェクトのエージェント: ${newHide ? '非表示' : '表示（灰色）'}`);
		})
	);

	// エージェント役割自動認識の有効化（バナーからのボタン）
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.enableSessionAgentInject', async () => {
			// v0.5.34: settings.json を書き換える操作なので、事前に内容を明示して確認する
			const ok = await vscode.window.showInformationMessage(
				'エージェント役割自動認識を有効化します。\n\n'
				+ '・~/.claude/settings.json に SessionStart フックを追加します\n'
				+ '・~/.claude/hooks/csm-session-agent-inject.js を配置します\n'
				+ '効果は次回セッション開始時からです。後から「無効化」で解除できます。',
				{ modal: true },
				'有効化する',
			);
			if (ok !== '有効化する') { return; }
			const installed = await ensureSessionAgentInjectHook(context.extensionPath, extensionOutputChannel);
			agentProvider.refresh();
			if (installed) {
				vscode.window.showInformationMessage('エージェント役割自動認識を有効化しました。次回セッション開始時から動作します。');
			} else {
				vscode.window.showWarningMessage('有効化に失敗しました。詳細は Output「CSM Session Manager」を確認してください。');
			}
		})
	);

	// v0.5.34: エージェント役割自動認識の無効化（SessionStart フックを削除）
	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.disableSessionAgentInject', async () => {
			const ok = await vscode.window.showWarningMessage(
				'エージェント役割自動認識を無効化します。\n\n'
				+ '~/.claude/settings.json から SessionStart フックを削除します（フックスクリプト本体は残ります）。',
				{ modal: true },
				'無効化する',
			);
			if (ok !== '無効化する') { return; }
			const removed = await removeSessionAgentInjectHook(extensionOutputChannel);
			agentProvider.refresh();
			vscode.window.showInformationMessage(
				removed
					? 'エージェント役割自動認識を無効化しました。'
					: '有効化されていませんでした（変更なし）。',
			);
		})
	);

	// タスクログ自動クリーンアップ（起動時）
	dataStore.cleanupTaskLogs().catch(() => { /* dataStore が報告済み */ });

	// 初回読み込み＆監視開始
	updateHasAgentsContext();
	// セッションフィルターの初期状態を設定
	const initialFilterMode = getConfig<string>('sessionFilterMode', 'all');
	sessionProvider.setProjectFilter(initialFilterMode === 'project');
	sessionProvider.refresh();
	sessionProvider.startWatching();

	context.subscriptions.push({
		dispose: () => sessionProvider.stopWatching(),
	});
}

export function deactivate() {}

// ─── 保持期間（cleanupPeriodDays）の注意喚起 ──────────────────────────────────
//
// Claude Code は ~/.claude/settings.json の cleanupPeriodDays（既定 30 日）で古い会話ログを
// 自動削除する。この設定の存在を知らないユーザーが多く、気づかぬうちにエージェントの
// セッション紐づけが切れてしまう。短い（未設定 or 90 日未満）場合に一度だけ案内し、
// ワンクリックで延長できるようにする。CSM のセッションバックアップと合わせて二重に守る。

const CLEANUP_WARN_THRESHOLD_DAYS = 90;
const CLEANUP_RECOMMENDED_DAYS = 3650;
const CLEANUP_WARN_DISMISS_KEY = 'csm.cleanupPeriodWarnDismissed';

async function maybeWarnAboutCleanupPeriod(
	context: vscode.ExtensionContext,
	log: vscode.OutputChannel,
): Promise<void> {
	try {
		// ユーザー設定 or CSM 設定で無効化されていれば何もしない
		if (!vscode.workspace.getConfiguration('claudeManager').get<boolean>('sessionBackup.warnShortCleanupPeriod', true)) { return; }
		if (context.globalState.get<boolean>(CLEANUP_WARN_DISMISS_KEY, false)) { return; }

		const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
		let raw: string;
		try {
			raw = await fs.promises.readFile(settingsPath, 'utf-8');
		} catch {
			return; // settings.json が無い（＝既定 30 日だが、書き込みリスクを避けて案内のみ後述）
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return; // JSONC 等でパースできない場合は触らない
		}
		const current = typeof parsed.cleanupPeriodDays === 'number' ? parsed.cleanupPeriodDays : 30;
		if (current >= CLEANUP_WARN_THRESHOLD_DAYS) { return; } // 十分長い

		const choice = await vscode.window.showInformationMessage(
			`Claude Code は既定で ${current} 日を過ぎた会話ログを自動削除し、エージェントの`
			+ `セッション紐づけが切れます（cleanupPeriodDays）。保持期間を延ばしますか？`
			+ `（CSM はバックアップも自動取得しています）`,
			`延ばす（${CLEANUP_RECOMMENDED_DAYS}日）`,
			'今後表示しない',
		);
		if (choice === `延ばす（${CLEANUP_RECOMMENDED_DAYS}日）`) {
			try {
				const next = { ...parsed, cleanupPeriodDays: CLEANUP_RECOMMENDED_DAYS };
				await fs.promises.writeFile(settingsPath, JSON.stringify(next, null, 2) + '\n', 'utf-8');
				log.appendLine(`[${new Date().toISOString()}] cleanupPeriodDays を ${current} → ${CLEANUP_RECOMMENDED_DAYS} に更新`);
				vscode.window.showInformationMessage(`会話ログの保持期間を ${CLEANUP_RECOMMENDED_DAYS} 日に延ばしました。`);
			} catch (err) {
				vscode.window.showWarningMessage(`設定の更新に失敗しました（${err instanceof Error ? err.message : String(err)}）。~/.claude/settings.json の cleanupPeriodDays を手動で設定してください。`);
			}
		} else if (choice === '今後表示しない') {
			await context.globalState.update(CLEANUP_WARN_DISMISS_KEY, true);
		}
	} catch {
		// 案内は best-effort。失敗しても無視。
	}
}
