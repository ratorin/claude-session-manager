import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { ParsedSession } from '../models/types';
import * as dataStore from '../models/dataStore';
import { SessionItem, SessionTreeProvider } from './sessionTreeProvider';
import { OfficialBookmarkStore } from '../services/officialBookmarks';
import { resolveBookmarkMessages, findSessionJsonl } from '../utils/bookmarkMessageResolver';
import { OfficialBookmarkGroupItem, OfficialBookmarkSessionItem, OfficialBookmarkMessageItem } from './officialBookmarkItems';

// v0.6.9: CSM 独自のブックマーク（SessionItem）と、Claude Code 公式の応答ブックマーク（Official*）を同じビューに並べる
export type BookmarkNode = SessionItem | OfficialBookmarkGroupItem | OfficialBookmarkSessionItem | OfficialBookmarkMessageItem;

export class BookmarkTreeProvider implements vscode.TreeDataProvider<BookmarkNode>, vscode.Disposable {
	private _onDidChangeTreeData = new vscode.EventEmitter<BookmarkNode | undefined>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	// プロジェクトフィルター: true ならプロジェクト関連のブックマークのみ表示
	private projectFilterEnabled = false;

	dispose(): void {
		this._onDidChangeTreeData.dispose();
	}

	constructor(
		private getAllSessions: () => ParsedSession[],
		private sessionProvider: SessionTreeProvider,
		// v0.6.9: 公式ブックマーク（無ければまとまりを出さない）
		private getOfficialStore: () => OfficialBookmarkStore | undefined = () => undefined,
	) {}

	setProjectFilter(enabled: boolean): void {
		this.projectFilterEnabled = enabled;
		this._onDidChangeTreeData.fire(undefined);
	}

	isProjectFilterEnabled(): boolean {
		return this.projectFilterEnabled;
	}

	refresh(): void {
		this._onDidChangeTreeData.fire(undefined);
	}

	getTreeItem(element: BookmarkNode): vscode.TreeItem {
		return element;
	}

	async getChildren(element?: BookmarkNode): Promise<BookmarkNode[]> {
		if (element instanceof OfficialBookmarkGroupItem) { return this.getOfficialSessionItems(); }
		if (element instanceof OfficialBookmarkSessionItem) { return this.getOfficialMessageItems(element); }
		if (element) {
			return [];
		}

		const bookmarks = await dataStore.getBookmarks();
		// フィルター前の全親セッションからブックマークを検索
		let sessions = this.getAllSessions();

		// プロジェクトフィルター適用
		if (this.projectFilterEnabled) {
			const currentProject = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath?.toLowerCase() || '';
			if (currentProject) {
				const baseName = path.basename(currentProject).toLowerCase();
				sessions = sessions.filter((s) =>
					s.project.toLowerCase().includes(baseName) ||
					currentProject.includes(s.project.toLowerCase().replace(/\\/g, '/'))
				);
			}
		}

		const items: BookmarkNode[] = [];
		for (const id of bookmarks) {
			const session = sessions.find((s) => s.id === id);
			if (!session) { continue; }
			const tags = await dataStore.getTagsForSession(session.id);
			const isPreviewing = session.id === this.sessionProvider.getActiveSessionId();
			const isLive = this.sessionProvider.isLiveSession(session.id);
			items.push(new SessionItem(session, true, tags, isPreviewing, isLive, true));
		}

		// v0.6.9: Claude Code 公式の応答ブックマーク（あるときだけ）
		const official = this.getOfficialStore()?.getAll();
		if (official && official.size > 0) {
			const total = [...official.values()].reduce((n, f) => n + f.bookmarks.length, 0);
			items.push(new OfficialBookmarkGroupItem(official.size, total));
		}
		return items;
	}

	/** セッション名: CSM のカスタム名 → Claude Code のタイトル → 最初の発言 → ID */
	private sessionLabel(sessionId: string): { label: string; session?: ParsedSession } {
		const session = this.getAllSessions().find((s) => s.id === sessionId);
		if (!session) { return { label: `会話 ${sessionId.substring(0, 8)}（一覧外）` }; }
		const raw = session.customName || session.claudeTitle || session.firstMessage || sessionId.substring(0, 8);
		// 1 行目だけ・長すぎるものは切る（最初の発言は改行や長文を含む）
		const firstLine = raw.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? raw;
		return { label: firstLine.length > 80 ? firstLine.slice(0, 80) + '…' : firstLine, session };
	}

	private async getOfficialSessionItems(): Promise<BookmarkNode[]> {
		const official = this.getOfficialStore()?.getAll();
		if (!official) { return []; }
		const items: OfficialBookmarkSessionItem[] = [];
		for (const file of official.values()) {
			const { label, session } = this.sessionLabel(file.sessionId);
			const filePath = session?.filePath
				?? await findSessionJsonl(file.sessionId, [file.projects ?? '', path.join(os.homedir(), '.claude', 'projects')]);
			items.push(new OfficialBookmarkSessionItem(file.sessionId, label, file.bookmarks.length, filePath));
		}
		// 最後にブックマークした順
		const lastAdded = (id: string): number => Math.max(0, ...(official.get(id)?.bookmarks.map((b) => b.addedAt) ?? [0]));
		return items.sort((a, b) => lastAdded(b.sessionId) - lastAdded(a.sessionId));
	}

	private async getOfficialMessageItems(parent: OfficialBookmarkSessionItem): Promise<BookmarkNode[]> {
		const bookmarks = this.getOfficialStore()?.getForSession(parent.sessionId) ?? [];
		if (bookmarks.length === 0) { return []; }
		const resolved = parent.filePath
			? await resolveBookmarkMessages(parent.filePath, bookmarks.map((b) => b.uuid)).catch(() => undefined)
			: undefined;
		// 会話の中の順（書かれた時刻）で並べる。分からなければ付けた順
		const ordered = [...bookmarks].sort((a, b) => {
			const ta = resolved?.get(a.uuid)?.timestamp?.getTime() ?? a.writtenAt ?? a.addedAt;
			const tb = resolved?.get(b.uuid)?.timestamp?.getTime() ?? b.writtenAt ?? b.addedAt;
			return ta - tb;
		});
		return ordered.map((b) => {
			const r = resolved?.get(b.uuid);
			const when = r?.timestamp ?? new Date(b.writtenAt ?? b.addedAt);
			return new OfficialBookmarkMessageItem(
				{ sessionId: parent.sessionId, uuid: b.uuid, filePath: parent.filePath },
				r?.found ?? false,
				r?.firstLine ?? '',
				when,
			);
		});
	}
}
