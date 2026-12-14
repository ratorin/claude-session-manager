// officialBookmarkCommands.ts — Claude Code 公式の応答ブックマークの読み込み・監視とコマンド（v0.6.9）
//
// ストアは読み取り専用（公式のファイルには一切書き込まない）。変わったら各画面を更新する。

import * as vscode from 'vscode';
import {
	OfficialBookmarkStore,
	officialBookmarkDir,
	setSharedOfficialBookmarkStore,
} from '../services/officialBookmarks';
import { resolveBookmarkMessages } from '../utils/bookmarkMessageResolver';
import { parseSessionQuick } from '../utils/sessionLoader';
import { showSessionPreview, refreshOfficialBookmarkMarks } from '../panels/webviewPanel';
import type { SessionTreeProvider } from '../providers/sessionTreeProvider';
import type { BookmarkTreeProvider } from '../providers/bookmarkTreeProvider';
import type { OfficialBookmarkTarget } from '../providers/officialBookmarkItems';

export interface OfficialBookmarkDeps {
	sessionProvider: SessionTreeProvider;
	bookmarkProvider: BookmarkTreeProvider;
}

/** ストアを作って監視を始め、コマンドを登録する。ストアは共有（会話ビューア・一覧が参照） */
export function setupOfficialBookmarks(context: vscode.ExtensionContext, deps: OfficialBookmarkDeps): OfficialBookmarkStore {
	const channel = vscode.window.createOutputChannel('CSM Bookmarks');
	context.subscriptions.push(channel);
	const log = (line: string): void => channel.appendLine(`[${new Date().toISOString()}] ${line}`);

	const dir = officialBookmarkDir(context.globalStorageUri.fsPath);
	const store = new OfficialBookmarkStore(dir, { log });
	setSharedOfficialBookmarkStore(store);
	context.subscriptions.push({ dispose: () => { store.dispose(); setSharedOfficialBookmarkStore(undefined); } });

	const unsubscribe = store.onDidChange(() => {
		const total = [...store.getAll().values()].reduce((n, f) => n + f.bookmarks.length, 0);
		log(`読み込み: ${store.getAll().size} 会話・${total} 件（${dir}）`);
		deps.bookmarkProvider.refresh();
		deps.sessionProvider.refreshOfficialBookmarkCounts();
		refreshOfficialBookmarkMarks();
	});
	context.subscriptions.push({ dispose: unsubscribe });
	void store.start().catch((err) => log(`開始に失敗しました: ${err}`));

	context.subscriptions.push(
		vscode.commands.registerCommand('claudeManager.openOfficialBookmark', async (target?: OfficialBookmarkTarget) => {
			if (!target?.sessionId || !target.uuid) { return; }
			await openOfficialBookmark(context, deps.sessionProvider, target);
		}),
		vscode.commands.registerCommand('claudeManager.refreshOfficialBookmarks', () => store.reload()),
	);
	return store;
}

async function openOfficialBookmark(
	context: vscode.ExtensionContext,
	sessionProvider: SessionTreeProvider,
	target: OfficialBookmarkTarget,
): Promise<void> {
	let session = sessionProvider.getAllParentSessions().find((s) => s.id === target.sessionId);
	if (!session && target.filePath) {
		// 一覧に出ていない会話（件数上限の外など）は先頭・末尾だけ読んで開く
		session = (await parseSessionQuick(target.filePath)) ?? undefined;
	}
	if (!session) {
		void vscode.window.showWarningMessage('この会話のファイルが見つかりません（削除・移動された可能性があります）');
		return;
	}
	const showThinking = vscode.workspace.getConfiguration('claudeManager').get<boolean>('preview.showThinkingBlocks', false);
	sessionProvider.setActiveSession(session.id);

	// 本文が会話に残っているかを先に確かめる（残っていなければ強調せずに開き、その旨を伝える）
	const resolved = await resolveBookmarkMessages(session.filePath, [target.uuid]).catch(() => undefined);
	if (!resolved?.get(target.uuid)?.found) {
		void vscode.window.showInformationMessage('ブックマークした応答の本文が見つかりません（圧縮・巻き戻し・削除などで会話から消えた可能性があります）');
		await showSessionPreview(session, context, showThinking);
		return;
	}
	await showSessionPreview(session, context, showThinking, { focusUuid: target.uuid });
}
