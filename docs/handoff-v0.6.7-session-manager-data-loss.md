# v0.6.7 引き継ぎ書 — session-manager.json が空データで上書きされた件

作成: 2026-11-19 / 対象: CSM v0.6.7

## 1. 症状

`~/.claude/session-manager.json` が **2026-11-12 05:02:59 JST** に約 28KB → **999 バイト**に縮んだ。

| 項目 | 前 | 後 |
|---|---|---|
| bookmarks | 30 | 0 |
| tags | 6 | 0 |
| customNames | 12 | 0 |
| notes | 40 | 0 |
| agentSessions | 91 | 11 |

取締役が 10/1 のバックアップから復元済み。上書き後の状態は `session-manager.json.bak-20261119-before-restore` に退避してある（調査のため読んだだけで、変更していない）。

## 2. 証拠（999 バイトのファイルから分かること）

1. **キーの順番**が `bookmarks, tags, customNames, notes` → `hookSettings` → `agentSessions`。
   - 先頭 4 つは v0.6.6 の `loadData()` が読み込みに失敗したときに返す初期データ `{ bookmarks: [], tags: {}, customNames: {}, notes: {} }` と同じ順番。
   - 次に `hookSettings`（`setHookSetting('desktopNotification', false)` が足すキー）、最後に `agentSessions`（`setAgentSession` が足すキー）。
   - つまり「初期データ → hookSettings を保存 → agentSessions を 1 件ずつ保存」の順に書かれた。
2. **11 件の紐づけすべてに `sessionMode` が無い**。`setAgentSession(name, sid)` を mode 無しで呼び、既存の紐づけが見えていない
   （`existing?.sessionMode` が undefined）と、こうなる。mode 無しで呼ぶのは起動時の自動紐づけ `scanProjectsForAutoLink()`。
3. **紐づいた会話が古い**。例: US24 は `15be3840`（2026-04-20）。これは「1 行目が `agent-setting: US24` の会話のうち最新」。
   正しい `23987cee` は 1 行目が `queue-operation` なので自動紐づけの候補にならない。
   自動紐づけは「1 行目が agent-setting の最新の会話」を選ぶため、この結果と一致する。
4. 同時刻に VS Code のウィンドウが 3 つ起動していた（05:02:56）。

## 3. 書き込んだコード経路（特定結果）

v0.6.6 の `src/models/dataStore.ts`:

```
// 読み込み: どんなエラーも握りつぶして初期データを返し、それを 2 秒キャッシュしていた
async function loadData() {
  try { cachedData = JSON.parse(await readFile(DATA_FILE)); return cachedData; }
  catch (err) { void err; }
  cachedData = { bookmarks: [], tags: {}, customNames: {}, notes: {} };  // ← 読めなかったのに「空」
  return cachedData;
}
// 書き込み: fs.writeFile（truncate してから書く＝書き込み中は空ファイルが見える）
function saveData(data) { writeQueue = writeQueue.then(() => fs.promises.writeFile(DATA_FILE, JSON.stringify(data))) ... }
```

流れ:

1. ウィンドウ A が何かを保存中（`writeFile` が truncate した直後で中身が空）。
2. 同時に起動したウィンドウ B の `activate()` → `syncDesktopNotification()` → `dataStore.setHookSetting('desktopNotification', false)`
   → `loadData()` が空ファイルを読んで `JSON.parse` 失敗 → **初期データ**を返す → `hookSettings` を足して **保存**（ここで全消去）。
3. 続いて `agentWatcher.scanProjectsForAutoLink()` → `dataStore.getAgents()` が空の紐づけを見る → 全エージェントを「未紐づけ」とみなす
   → 1 行目が agent-setting の会話がある 11 エージェントについて `setAgentSession(name, 最新の候補)` → 11 件を保存。

`writeQueue` は同じウィンドウの中だけの直列化で、ウィンドウ間（別プロセス）には効かない。
`load → 変更 → save` の間に別ウィンドウが書くと、その変更も消える（取りこぼし）。

session-manager.json に書くのは次の 3 か所だけ（v0.6.6 時点）:

| 書き手 | 方式 | v0.6.7 |
|---|---|---|
| `src/models/dataStore.ts` `saveData()` | 非アトミック・ロックなし（プロセス内キューのみ） | `mutateData()` に一本化 |
| `src/services/migrationService.ts` `cleanupEmptySessionIds()` | 非アトミック・ロックなし | `dataStore.mutateData()` 経由 |
| Stop フック `session-summary.js`（実体は `~/.claude/scripts/csm/session-summary.js`） | 独自ロック `.summary.lock`・非アトミック | テンプレートを修正（設置は手動。§6） |

他のフック（`csm-session-stop.js`、`csm-precompact*.js`、`csm-session-agent-inject.js`、`csm-recap-capture.js`）、
`csm-ask-agent.py`、`todo-flush.js`、`c:/xampp/.claude/hooks/csm-session-record.sh` は読むだけ（確認済み）。

## 4. 修正内容

### 4.1 `src/models/dataSafety.ts`（新規・vscode 非依存）

| 部品 | 内容 |
|---|---|
| `readJsonStrict` | ENOENT のときだけ「無い」。parse 失敗・0 バイト・構造不正・EBUSY 等は 40ms × n で 5 回まで読み直し、駄目なら `JsonReadError` |
| `withFileLock` | `fs.open(lock, 'wx')`。中身は `{pid, createdAt, host, owner, token}`。持ち主のプロセスが無い／15 秒より古い／空のまま 3 秒経ったロックは回収。回収は `<lock>.reclaim` ガードで直列化。解放は自分のトークンのときだけ。`stillHeld()` で書き込み直前に所有を確認 |
| `writeFileAtomic` | 同じフォルダの `<file>.tmp-<pid>-...` に書いて fsync → rename。Windows の EPERM/EBUSY は最大 12 回再試行。失敗時は自分の一時ファイルだけ消す |
| `ensureDailyBackup` | その日最初の書き込みで `<file>.bak-YYYYMMDD`（ローカル日付）を作り、7 世代残す。名前が `.bak-` + 8 桁ちょうどのものだけ消す。直近のバックアップより極端に減っていたら警告を返し、古い世代を消さない |
| `detectSuspiciousShrink` | bookmarks / tags / customNames / notes / agentSessions のどれかが 3 件以上 → 0 件、合計 10 件以上が半分未満、または（taskLogs・旧 agents[] を除いた）サイズ 4KB 以上が 30% 未満になる書き込みを異常とみなす |
| `cleanupStaleTempFiles` | 1 時間より古い `<file>.tmp-*` を片付ける |

### 4.2 `src/models/dataStore.ts`

- 書き込みは **`mutateData(op, mutator, opts)` だけ**。流れ: プロセス内で直列化 → `session-manager.json.lock` → 旧版フック互換の `session-manager.json.summary.lock`
  → ロック内で厳格に読み直す → mutator（同期関数のみ）→ 変化が無ければ書かない → 縮小検知 → 日次バックアップ → 所有確認 → アトミック書き込み。
- 表示用の `loadData()` は読めなければ空を返すが、**キャッシュせず、保存にも使わない**。同時呼び出しは 1 本にまとめ、失敗ログは 30 秒に 1 回。
  書き込みの前に読み始めた古い内容がキャッシュに戻らないよう世代番号で防ぐ。
- 失敗は `setDataStoreReporter()` で差し込んだ Output「CSM Data Store」とポップアップ（60 秒に 1 回）、`~/.claude/session-manager.guard.log`（JSON Lines、512KB で `.old` に回す）に出す。
- `setAgentSession` の「既に紐づいているか」の判定はロック内で読み直したデータで行う。
- `cleanupSessionData` は 1 セッション分しか消さない作りなので縮小検知を外している（そのセッション専用のタグが 3 つ以上あると誤検知するため）。
- `isDataReadable()` / `readDataStrict()` / `findLegacySummaryHooks()` / `getDataFilePath()` を追加。
- 報告（Output・エラーログ・通知の間引き）と旧版フック検出は `src/models/dataStoreDiagnostics.ts` に分けた（`dataStore` から再エクスポート）。
- 使われていなかった `loadLocalData` / `saveLocalData`（同じ危険な書き方）を削除。

### 4.3 呼び出し側

| 場所 | 変更 |
|---|---|
| `extension.ts` | Output「CSM Data Store」とポップアップを `setDataStoreReporter` で接続。旧版 session-summary.js の検出。起動時の保存失敗は握りつぶさず dataStore が報告 |
| `watchers/agentWatcher.ts` `scanProjectsForAutoLink` | 先頭で `isDataReadable()` を確認し、読めなければ何もしない |
| `services/migrationService.ts` `cleanupEmptySessionIds` | 厳格読み込み → 会話ファイルの実在確認はロックの外 → ロック内で「確認した時と同じ sessionId のままの紐づけ」だけ外す。会話フォルダが読めないときは何もしない（旧版は全部外し得た） |
| `commands/sessionCommands.ts` | ブックマーク・タグ・名前変更を await し、失敗時は「追加しました」を出さない。「タグを付ける」で既存タグが候補に出なかったのを修正（Promise の await 漏れ） |
| `panels/webviewPanel.ts` / `mainTabPanel.ts` / `agentPreviewPanel.ts` / `commands/utilityCommands.ts` / `watchers/taskTracker.ts` | 保存失敗で未処理の例外にならないよう catch（通知は dataStore が出す） |

### 4.4 Stop フック `templates/csm-session-summary.js`

- `// CSM-VERSION: 0.6.7` を追加（拡張が旧版の設置を検出するため）。
- ロックを拡張と共通の `session-manager.json.lock`・同じ形式・同じ回収ガードに変更。
- 読めなければ（ENOENT 含む）書かない。拡張と同じ構造チェック。一時ファイル経由で書く。どの区分も減る書き込みは中止。書き込み直前に所有を確認。
- 実際に設置されている `~/.claude/scripts/csm/session-summary.js` と同じ ECC 用フラグ（`ECC_SUMMARY_SUBPROCESS=1`）を含めた。
- `require.main === module` のときだけ実行（テストから関数を読み込めるように）。

## 5. テスト

`test/unit/dataStore-safety.test.js`（DS1〜DS33）と `test/unit/agent-hooks-qa.test.js`（C2b・C2c: `agent_id` 付きのフック入力）。`npm test` で全 230 件パス。

- **実 `~/.claude` は触らない**: `HOME` と `USERPROFILE` の両方を一時フォルダに向け、`os.homedir()` と `getDataFilePath()` が一時フォルダ配下でなければ即中断。
  子プロセス（DS18・DS22）でも確認。最後に実ファイルへテスト用の値が混入していないか確認。
- 実行の前後で実ファイルのハッシュと更新日時が変わっていないことも別途確認した（27888 バイト・bookmarks 30 / tags 6 / customNames 12 / notes 40 / agentSessions 91 のまま）。
- 主なケース: 途中までのファイル・0 バイト・構造不正で保存しない（DS2・DS3・DS6）／事故の再現（DS3）／一時的に読めないだけなら再試行で成功（DS4）／
  縮小検知（DS7・DS8・DS24・DS25）／変化なしで書かない（DS9）／アトミック（DS10・DS11）／日次バックアップと世代管理（DS12・DS13・DS27）／
  ロック回収・待機・時間切れ・回収競合（DS14〜DS16・DS23・DS31）／同一プロセス 20 並列・別プロセス 2 つで取りこぼし無し（DS17・DS18）／
  フックと拡張の排他（DS20〜DS22・DS26・DS33）／旧版フック検出（DS30）。

## 6. 取締役にお願いしたいこと

1. **VS Code を完全に終了してから** v0.6.7 を入れる（または全ウィンドウを再読み込み）。
   v0.6.6 のままのウィンドウが 1 つでも残っていると、そのウィンドウは今回と同じ壊し方をし得る。
2. **Stop フックの入れ替え**（CSM は ECC 側の `~/.claude/scripts/csm/` を自動では上書きしない）:
   ```bash
   cp ~/.claude/scripts/csm/session-summary.js ~/.claude/scripts/csm/session-summary.js.bak-20261119-pre-v067
   cp "<拡張機能フォルダ>/templates/csm-session-summary.js" ~/.claude/scripts/csm/session-summary.js
   ```
   旧版との差は、今回の安全化と `require.main` の判定だけ（ECC 用フラグは同じ）。
   入れ替えるまでの間も、拡張側が旧版のロック（`.summary.lock`）を併せて取るので同時には書かない。
   入れ替え前は Output「CSM Data Store」に案内が出る。
3. `/csm-ask-agent` のテンプレートが版 4 になった。起動時の案内から更新する。

## 7. 確認手順

1. `Ctrl+Shift+U` → Output のドロップダウンで「CSM Data Store」。普段は何も出ない（書き込み時に日次バックアップを作った行が出る程度）。
2. その日最初の保存（ブックマーク等）のあと `~/.claude/session-manager.json.bak-YYYYMMDD` ができていること。
3. `~/.claude/session-manager.guard.log` は、何かを止めたときだけ作られる。中身の `kind` が `read-error` / `lock-timeout` / `shrink-guard` / `write-error`。

## 8. 残っている限界

- **中身として正しいが空に近いファイル**（今回の 999 バイトの状態そのもの）は、それだけでは異常と判定できない。
  直近の日次バックアップより大きく減っていれば警告し、古いバックアップを消さないようにしたが、保存自体は止めない。
- ロックにハートビートは無い。15 秒以上止まった持ち主（スリープ等）のロックは回収される。書き込み直前の所有確認で防ぐが、確認から rename までの数 ms は残る。
- Python の読み手（`csm-ask-agent.py` 等）がファイルを開いている間は Windows で rename が EPERM になる。最大 12 回（合計約 1.5 秒）再試行する。
- `session-manager.guard.log` の追記はロック無し（ログなので欠けても実害は小さい）。
- 互換ロック（`.summary.lock`）は旧版フックが無くなったら外してよい（v0.7 以降で検討）。
