// userUtterance.ts — 会話ファイル（JSONL）の user 行が「利用者本人の発言」かどうかを判定する（v0.6.8）
//
// 背景（Claude Code）:
//   - 2.1.330: `/model` などの画面を開いただけで抜けたセッションは `/resume` に出なくなった
//   - 2.1.332: SDK / `claude -p` の途中で中継されたテキストに `isSynthetic: true` が付くようになった
// CSM の一覧・プレビュー・会話ビューアでも同じ基準で「発言」を扱う。
//
// 「発言ではない」と確実に分かるものだけを除き、迷うもの（貼り付け・IDE の付帯情報付きの文など）は発言として数える。
// 隠しすぎて本物のセッションが一覧から消える方が害が大きいため。
//
// vscode 非依存（単体テスト可能）。

export type UserEntryKind =
	| 'utterance'        // 利用者の発言
	| 'synthetic'        // isSynthetic: true（SDK / -p の中継テキスト）
	| 'meta'             // isMeta: true（スキル展開・コマンドの注記など）
	| 'compact-summary'  // コンパクション後の要約
	| 'tool-result'      // ツール結果だけ
	| 'command'          // 引数なしのスラッシュコマンド（/model など画面を開いただけ）
	| 'local-command'    // ローカルコマンドの出力・注意書き
	| 'notification'     // バックグラウンドタスク等の通知
	| 'empty'            // 中身なし（IDE の付帯情報だけ等）
	| 'not-user';        // user 行ではない

interface Block { type?: unknown; text?: unknown }

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** isSynthetic はトップレベル・message の中のどちらにも付き得る（実例未確認のため両方を見る） */
export function isSyntheticEntry(entry: Record<string, unknown>): boolean {
	if (entry.isSynthetic === true) { return true; }
	const msg = entry.message;
	return isRecord(msg) && msg.isSynthetic === true;
}

function textBlocks(content: unknown): { text: string; hasToolResult: boolean; attachment?: string } {
	if (typeof content === 'string') { return { text: content, hasToolResult: false }; }
	if (!Array.isArray(content)) { return { text: '', hasToolResult: false }; }
	const texts: string[] = [];
	let hasToolResult = false;
	let attachment: string | undefined;
	for (const b of content as Block[]) {
		if (!isRecord(b)) { continue; }
		if (b.type === 'text' && typeof b.text === 'string') { texts.push(b.text); }
		else if (b.type === 'tool_result') { hasToolResult = true; }
		// 画像・PDF など文字以外の添付も利用者の発言（スクリーンショットだけ送った場合など）
		else if (typeof b.type === 'string' && !attachment) { attachment = b.type === 'image' ? '[画像]' : `[${b.type}]`; }
	}
	return { text: texts.join('\n'), hasToolResult, attachment };
}

// 利用者が書いたものではない付帯情報（取り除いてから中身を見る）
const INJECTED_TAGS = ['ide_opened_file', 'ide_selection', 'ide_diagnostics', 'system-reminder'];

function stripInjected(text: string): string {
	let out = text;
	for (const tag of INJECTED_TAGS) {
		out = out.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '');
	}
	return out.trim();
}

function tagContent(text: string, tag: string): string | undefined {
	const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
	return m ? m[1].trim() : undefined;
}

export interface UserEntryClassification {
	kind: UserEntryKind;
	/** kind=utterance のときの表示用テキスト（コマンドは「/name 引数」に整形） */
	text: string;
}

/**
 * v0.6.9: 他のセッションから届いたメッセージ（SendMessage）か。
 * 実データでは `type:"user"`・`isMeta:true`・`origin:{kind:"peer", name, body, …}` の形で、本文は
 * 「Another Claude session sent a message:\n<cross-session-message from=…>」。
 * isMeta が付いているが、会話の中身なので発言として数える（CC 2.1.339 で直った「一覧から消える」と同じ誤りを避ける）。
 */
export function peerMessageText(entry: Record<string, unknown>): string | undefined {
	const origin = entry.origin;
	if (isRecord(origin) && origin.kind === 'peer') {
		const from = typeof origin.name === 'string' && origin.name ? origin.name : '他のセッション';
		const body = typeof origin.body === 'string' ? origin.body : '';
		const first = body.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
		return `📨 ${from}: ${first}`.trim();
	}
	const msg = isRecord(entry.message) ? entry.message : {};
	const { text } = textBlocks(msg.content);
	// origin が無い形への備え。利用者がこの機能を話題にして貼った発言を誤って 📨 にしないよう、
	// isMeta が付いているか、本文が Claude Code の定型文で始まるときだけ
	const looksRelayed = entry.isMeta === true || /^\s*Another Claude session sent a message/.test(text);
	if (looksRelayed && text.includes('<cross-session-message')) {
		const inner = text.replace(/^[\s\S]*?<cross-session-message[^>]*>/, '').replace(/<\/cross-session-message>[\s\S]*$/, '');
		const first = inner.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
		return `📨 ${first}`.trim();
	}
	return undefined;
}

/** JSONL の 1 行（パース済み）を分類する */
export function classifyUserEntry(entry: Record<string, unknown>): UserEntryClassification {
	if (entry.type !== 'user') { return { kind: 'not-user', text: '' }; }
	if (isSyntheticEntry(entry)) { return { kind: 'synthetic', text: '' }; }
	const peer = peerMessageText(entry);
	if (peer !== undefined) { return { kind: 'utterance', text: peer }; }
	if (entry.isMeta === true) { return { kind: 'meta', text: '' }; }
	if (entry.isCompactSummary === true) { return { kind: 'compact-summary', text: '' }; }

	const msg = isRecord(entry.message) ? entry.message : {};
	const { text: raw, hasToolResult, attachment } = textBlocks(msg.content);
	const text = stripInjected(raw);
	if (!text) {
		if (attachment) { return { kind: 'utterance', text: attachment }; }
		return { kind: hasToolResult ? 'tool-result' : 'empty', text: '' };
	}

	// スラッシュコマンド: 引数があれば発言（/loop … や /csm-ask-agent …）、無ければ画面を開いただけ
	if (/^<command-(name|message)>/.test(text)) {
		const name = tagContent(text, 'command-name') ?? '';
		const args = tagContent(text, 'command-args') ?? '';
		if (!args) { return { kind: 'command', text: '' }; }
		const label = name.startsWith('/') ? name : `/${name}`;
		return { kind: 'utterance', text: `${label} ${args}`.trim() };
	}
	if (/^<local-command-(stdout|stderr|caveat)>/.test(text)) { return { kind: 'local-command', text: '' }; }
	if (/^<task-notification>/.test(text)) { return { kind: 'notification', text: '' }; }
	return { kind: 'utterance', text };
}

/** 発言として数えるか */
export function isUserUtterance(entry: Record<string, unknown>): boolean {
	return classifyUserEntry(entry).kind === 'utterance';
}

/**
 * JSONL の行の並びに発言があるか。
 * - 1 件でもあれば true
 * - ファイル全体を読んだ（complete=true）のに無ければ false
 * - 一部しか読んでいない（大きいファイル）で見つからなければ undefined（不明 → 隠さない）
 */
export function detectUtterance(lines: readonly string[], complete: boolean): boolean | undefined {
	for (const line of lines) {
		if (!line.includes('"user"')) { continue; }
		let parsed: unknown;
		try { parsed = JSON.parse(line); } catch { continue; }
		if (isRecord(parsed) && isUserUtterance(parsed)) { return true; }
	}
	return complete ? false : undefined;
}

export interface SessionVisibilityInput {
	hasUserUtterance?: boolean;
	isBookmarked: boolean;
	hasTag: boolean;
	hasCustomName: boolean;
	hasNote: boolean;
	isAgentBound: boolean;
	isLive: boolean;
}

/**
 * 「発言の無いセッションを隠す」設定のときに隠すか。
 * 発言が無いと確定していて、ブックマーク・タグ・名前・メモ・紐づけ・稼働中のどれにも当たらないものだけ隠す。
 */
export function shouldHideEmptySession(input: SessionVisibilityInput): boolean {
	if (input.hasUserUtterance !== false) { return false; }
	return !(input.isBookmarked || input.hasTag || input.hasCustomName || input.hasNote || input.isAgentBound || input.isLive);
}
