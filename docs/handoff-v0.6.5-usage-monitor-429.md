# v0.6.5 引き継ぎ書 — 利用制限モニター「取得失敗 (429)」

作成: 2026-11-03 / 対象: CSM v0.6.5

## 1. 症状

v0.6.4 を入れた後、ステータスバーの利用制限が「取得失敗 (429)」のまま更新されなくなった。

## 2. 証拠

| 項目 | 内容 |
|---|---|
| 最後の HTTP 200 | 2026-10-26 17:34 JST（v0.6.4 適用前） |
| 最初の HTTP 429 | 2026-10-26 17:54 JST（v0.6.4 適用後の VS Code 再起動直後） |
| 以降 | 10/26〜11/03 の全リクエストが 429（例: 10/31 起動の window1 は 694 件中 200 が 0 件） |
| 429 の本文 | `{"type":"error","error":{"type":"rate_limit_error","message":"Error"}}` |
| 429 のヘッダ | `anthropic-ratelimit-*` は一切なし。`x-should-retry: true`（何度送っても同じ） |

ログの場所: `%APPDATA%\Code\logs\<起動日時>\window*\exthost\output_logging_*\4-CSM Usage Monitor.log`

### 同じ OAuth トークンでの実測（2026-11-03、拡張と同じ 1 トークンのリクエスト）

| モデル | 結果 |
|---|---|
| `claude-haiku-5-5`（v0.6.4 の計測モデル） | **HTTP 429**・利用率ヘッダ 0 件 |
| `claude-haiku-4-5-20251001`（v0.6.3 までの計測モデル） | **HTTP 200**・利用率ヘッダ 9 件 |
| `claude-haiku-4-5` | **HTTP 200**・利用率ヘッダ 9 件 |

→ 原因は v0.6.4（0bd79ea）で計測モデルを Haiku 5.5 に変えたこと。利用上限に達した 429 ではない
（OAuth + Claude Code 以外のクライアントからの Haiku 5.5 呼び出しが一律拒否されている）。

### 200 応答で見つかったもう一つの変化

200 の応答に `anthropic-ratelimit-unified-5h-utilization` が **無かった**（10/19〜26 には `5h raw: 0.21` 等で存在）。
代わりに `representative-claim: seven_day` が返っている。

> **v0.6.6 で原因が判明**: Ultra プランでは 5 時間枠（5 時間ごとのリセット）が廃止された。
> 当初「直近 5 時間の利用状況によって返らない」と推測したが誤り。10/19〜26 に 5h があったのは廃止前だったため。
> 5 時間枠がある他のプランでは引き続き返る想定なので、ヘッダがあれば従来どおり表示する。
v0.6.4 まではこれを「5 時間 0%」と表示していた。

```
anthropic-ratelimit-unified-status = allowed
anthropic-ratelimit-unified-representative-claim = seven_day
anthropic-ratelimit-unified-7d-utilization = 0.09
anthropic-ratelimit-unified-7d-reset = 1794085200
anthropic-ratelimit-unified-7d-status = allowed
anthropic-ratelimit-unified-reset = 1794085200
anthropic-ratelimit-unified-fallback-percentage = 0.5
anthropic-ratelimit-unified-overage-status = rejected
anthropic-ratelimit-unified-overage-disabled-reason = org_level_disabled
```

## 3. 修正（src/utils/usageMonitor.ts）

| 対策 | 内容 |
|---|---|
| 計測モデルの候補化 | `USAGE_PROBE_MODELS = [claude-haiku-4-5-20251001, claude-haiku-4-5, claude-haiku-5-5]`。429/404 かつ利用率ヘッダなしなら次の候補へ。成功モデルを記憶し次回は先頭で試す |
| ヘッダ解析の純粋関数化 | `parseUsageResponse(statusCode, headers)`。ステータスに関係なく `anthropic-ratelimit-unified-*` を読む。429 + ヘッダあり → 上限到達として 100%（`kind: 'ok'`, `limitReached: true`）。429/404 + ヘッダなし → `kind: 'rejected'` |
| 表示の区別 | 上限到達: 通常表示 + 赤背景 + 「⛔ 利用上限に到達」。計測拒否: 「計測拒否 (429)」+「利用上限に達したわけではありません」+ 試したモデル |
| バックオフ | `computeBackoffMs`。連続失敗で 更新間隔 × 2^(n-1)、上限 1 時間。`retry-after` があれば尊重（上限 6 時間）。手動更新は無視して即時取得 |
| ウィンドウ間共有 | 拡張の globalStorage に `usage-cache.json`。`decideFetch` で、他ウィンドウが更新間隔内に取得済みならその結果を使う。バックオフ状態も共有 |
| 5 時間枠の欠落 | `-1`（不明）として扱い、ステータスバーでは出さない（7 日枠に `7d` ラベル）。ツールチップは v0.6.6 から「なし（Ultra プランでは 5 時間枠が廃止されています）」。警告色・通知の対象外 |
| リセット時刻 | ツールチップに時計表示（CC 2.1.312 の「Resets at 3:10 PM」に合わせる） |

テスト: `test/unit/usageMonitor.test.js`（UM1〜UM13）。本番ログの 429 と 11/3 実測の 200 ヘッダをそのままケースにしている。

## 4. インストール後の確認手順

1. VS Code を**すべてのウィンドウで**再読み込みする（`Ctrl+Shift+P` →「Developer: Reload Window」）。
   古い版のウィンドウが残っていると、そのウィンドウは 429 を出し続ける。
2. `Ctrl+Shift+U` で Output パネルを開き、右上のドロップダウンで **「CSM Usage Monitor」** を選ぶ。
3. 次のような行が出ていれば成功:
   ```
   [2026-11-03T...Z] model=claude-haiku-4-5-20251001 HTTP 200
     ratelimit headers: anthropic-ratelimit-unified-...
     5h: -1%, 7d: 10%, ... 代表枠: seven_day
   ```
   （5h が -1 なのは「応答に 5 時間枠が無い」= Ultra プランでは 5 時間枠が廃止されているためで、異常ではない）
4. 他のウィンドウでは API を呼ばずに共有結果を使うので、次の行になる（正常）:
   ```
   [...] 他のウィンドウの取得結果を使用（HH:MM 取得）
   ```
   そのウィンドウで HTTP を確認したいときは、ステータスバーの利用率 → 「利用率を再取得」（または コマンド「Claude: 利用制限を更新」）で即時取得する。
5. ステータスバーが `$(dashboard) 7d 10% 4d21h` のような表示になり、ツールチップに「最終取得 HH:MM・計測モデル claude-haiku-4-5-20251001」が出ることを確認。

### うまくいかないとき

| 表示 | 意味 | 対処 |
|---|---|---|
| `計測拒否 (429)` | 全候補モデルで計測用リクエストが拒否された（上限ではない） | Output に `model=... HTTP 429` が候補の数だけ並ぶ。新しいモデル ID を `USAGE_PROBE_MODELS` に追加する |
| `認証切れ (401)` | OAuth トークン期限切れ | Claude Code を一度起動して再認証 |
| ⛔ 利用上限に到達 | 本当に上限（429 + 利用率ヘッダ） | リセット時刻まで待つ |
| `バックオフ中のため API を呼びません` | 失敗が続いて間隔を延ばしている | 手動更新で即時に試せる |

## 5. 公開

Marketplace への公開は未実施（取締役判断）。
