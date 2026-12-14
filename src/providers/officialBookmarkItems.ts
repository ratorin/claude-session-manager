// officialBookmarkItems.ts — 「会話ブックマーク」ビューの「Claude Code のブックマーク」まとまり（v0.6.9）
//
// Claude Code 公式拡張の応答ブックマーク（読み取りのみ）を、セッション → 応答 の 2 段で並べる。
// CSM 独自のブックマーク（セッション単位・session-manager.json）とは混ぜない。

import * as vscode from 'vscode';

/** まとまりの見出し */
export class OfficialBookmarkGroupItem extends vscode.TreeItem {
	constructor(public readonly sessionCount: number, public readonly bookmarkCount: number) {
		super('Claude Code のブックマーク', vscode.TreeItemCollapsibleState.Expanded);
		// 安定した id（更新しても開閉状態が保たれる）
		this.id = 'csm.officialBookmarks';
		this.description = `${bookmarkCount} 件`;
		this.iconPath = new vscode.ThemeIcon('bookmark');
		this.contextValue = 'officialBookmarkGroup';
		this.tooltip = new vscode.MarkdownString(
			'Claude Code の VS Code 拡張で応答に付けたブックマークです（読み取り専用）。\n\n' +
			'CSM の会話ブックマーク（会話単位）とは別のものです。追加・削除は Claude Code 側で行います。',
		);
	}
}

/** セッション 1 件分 */
export class OfficialBookmarkSessionItem extends vscode.TreeItem {
	constructor(
		public readonly sessionId: string,
		label: string,
		public readonly count: number,
		public readonly filePath: string | undefined,
	) {
		// 折りたたんで出す: 開いたときだけ会話ファイルを探す（大きな会話を一斉に読まない）
		super(label, vscode.TreeItemCollapsibleState.Collapsed);
		this.id = `csm.officialBookmarks:${sessionId}`;
		this.description = `🔖${count}`;
		this.iconPath = new vscode.ThemeIcon(filePath ? 'comment-discussion' : 'warning');
		this.contextValue = 'officialBookmarkSession';
		this.tooltip = filePath
			? `${label}\n${filePath}`
			: `${label}\n会話ファイルが見つかりません（削除・移動された可能性があります）`;
	}
}

export interface OfficialBookmarkTarget {
	sessionId: string;
	uuid: string;
	filePath?: string;
}

/** ブックマークした応答 1 件 */
export class OfficialBookmarkMessageItem extends vscode.TreeItem {
	constructor(
		public readonly target: OfficialBookmarkTarget,
		found: boolean,
		firstLine: string,
		when: Date | undefined,
	) {
		super(found ? firstLine : '本文が見つかりません', vscode.TreeItemCollapsibleState.None);
		this.id = `csm.officialBookmarks:${target.sessionId}:${target.uuid}`;
		this.description = when ? formatShortDate(when) : '';
		this.iconPath = new vscode.ThemeIcon(found ? 'bookmark' : 'question');
		this.contextValue = 'officialBookmarkMessage';
		// 本文と uuid は外部データなので Markdown にせず、そのままの文字列で出す
		this.tooltip = [
			found ? firstLine : '会話の中に見つかりません（圧縮・巻き戻し・削除など）。',
			when ? `日時: ${when.toLocaleString('ja-JP')}` : '',
			`uuid: ${target.uuid}`,
		].filter(Boolean).join('\n');
		if (target.filePath) {
			this.command = {
				command: 'claudeManager.openOfficialBookmark',
				title: '応答を開く',
				arguments: [target],
			};
		}
	}
}

/** 「12/10 21:58」形式 */
export function formatShortDate(d: Date): string {
	const pad = (n: number): string => String(n).padStart(2, '0');
	return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
