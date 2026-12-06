<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow ロゴ" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>Antigravity (AGY)・OpenAI Codex・Claude Desktop を結ぶマルチエージェント ワークフロー統合＆セッション間メッセージング コンソール</strong>
  </p>
  <p>
    孤立した <strong>Antigravity (AGY) 会話同士のメッセージ送受信</strong>、依存関係付き DAG マルチエージェント ワークフロー、そして <strong>Codex / Claude Desktop</strong> 間の双方向タスク配信・独立レビューを一元化 — MCP Apps（<code>SEP-1865</code>）、Claude Desktop ワンクリック拡張（<code>.mcpb</code>）、Antigravity ライフサイクル フック対応。
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI ステータス" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="最新リリース" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT ライセンス" /></a>
    <img src="https://img.shields.io/badge/MCP_Apps-SEP--1865-2563EB" alt="MCP Apps" />
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="対応エージェント" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="4言語 UI" />
  </p>

  <p>
    <a href="./README.md">English</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.zh-CN.md">简体中文</a> · <strong>日本語</strong>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#プレビュー-スクリーンショット">スクリーンショット</a> ·
    <a href="#antigravity-agy-会話間メッセージング">AGY 会話間連携</a> ·
    <a href="#マルチエージェント-ワークフロー協調">ワークフロー</a> ·
    <a href="#クイックインストール">インストール</a> ·
    <a href="#mcp-ツールリファレンス">MCP ツール</a> ·
    <a href="#パッケージングと-release-ci">Release CI</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App コンソール — 開発・レビュー・テスト各チャンネルと Reasoning Effort 設定" width="100%" />
</p>

---

## なぜ Hoshi Flow なのか？

**Antigravity (AGY / Gemini)**・**OpenAI Codex**・**Claude Desktop** はそれぞれ得意分野が異なりますが、標準状態では各ツールや各会話スレッドが完全に分断されています。Antigravity の会話 A から会話 B へ直接メッセージを送ることはできず、Claude Desktop の設計レビュー結果を Codex の開発セッションへそのまま引き継ぐこともできません。

**Hoshi Flow** は、ローカル ループバック保護された **ピア通信バス（Peer Bus）＋ 状態管理付き DAG ワークフロー エンジン ＋ インタラクティブ MCP App コンソール** でこの分断を解消します：

| 課題 | 標準の孤立したチャット | Hoshi Flow 導入後 |
|---|---|---|
| **Antigravity (AGY) 会話間メッセージング** | AGY の各会話スレッドは孤立しており、会話 A から会話 B へ通知・サブタスク委譲できない。 | **`AGY ↔ AGY`** 直接メッセージ送信（`send_peer_message`）＋ **ライフサイクル フック自動注入**（`SessionStart` / `PreInvocation` / `Stop`）。 |
| **エージェント／ツール横断の協調** | Antigravity・Codex Desktop・Claude Desktop 間で手動コピー＆ペーストを繰り返す必要がある。 | 統一 **ピア通信バス**（`agy:<id>`、`codex:<id>`、`dev`/`review`/`test`、`claude:desktop`、`workflow:<wfId>`、`broadcast`）。 |
| **多段階タスクの依存管理と進捗同期** | 実装→レビュー→テストの引き継ぎが手動で、変更ファイルや結論の共有漏れが起きやすい。 | **DAG ワークフロー エンジン**（`feature_dev`、`bugfix`、`parallel_review`、`custom`）が `depends_on` を検証し、上流サマリーを自動添付・下流担当へ自動通知。 |
| **役割分離と独立コードレビュー** | 実装とレビューを同一コンテキストで行うとバイアスや誤編集リスクが生じる。 | 独立した **開発（`dev`）**・**レビュー（`review`、`read-only` / `xhigh`）**・**テスト（`test`）** チャンネルとモデル別・呼び出し別 Effort 上書き。 |
| **Claude Desktop 統合** | JSON 手動編集が必要で、他エージェントと状態や UI を共有できない。 | **ワンクリック `.mcpb` バンドル**により、Claude Desktop 内で 4 言語対応 **Hoshi Flow MCP App UI** をそのまま利用可能（オフライン時は共有ストアへ自動フォールバック）。 |

---

## プレビュー スクリーンショット

| 状態管理付きマルチエージェント ワークフロー（DAG） | ピア通信バス（AGY ↔ AGY・Codex・Claude Desktop） |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow マルチエージェント DAG ワークフロー — 依存管理・進捗バー・タスク配信" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow ピア通信バス — AGY 会話間・Claude Desktop・Codex 間のメッセージ送受信" width="100%" /> |
| *タスク依存（`depends_on`）、進捗バー、ワンクリック配信、ワークフロー参加者への一斉進捗同期を統合管理。* | *`agy:<id>`・`codex:<id>`・`claude:desktop`・`workflow:<id>` 宛に送信し、受信メッセージを現在の会話へワンクリック転送。* |

| Antigravity (AGY) 会話間ハブ（ライトテーマ） | 4 言語切替・3 プラットフォーム状態＆Effort 規定値 |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY 会話一覧 — 未読ピア件数・インライン AGY 会話間送信・ワンクリック引継ぎ" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow 設定画面 — 4 言語 UI・AGY / Codex / Claude Desktop 接続状態・モデル別 Effort" width="100%" /> |
| *ローカル AGY 会話 ID、未読ピア通知、カード内インライン送信ボックスから別 AGY 会話へ即座に連絡可能。* | *日本語 / English / 繁體中文 / 简体中文 の永続切替、3 エージェントの稼働状態、モデル別既定 Effort を一元設定。* |

---

## Antigravity (AGY) 会話間メッセージング

Antigravity は標準では別々の会話スレッド間で直接通信できません。Hoshi Flow を導入すると、例えば「バックエンド設計 AGY 会話」と「フロントエンド実装 AGY 会話」を並行起動し、仕様・進捗・サブタスクを自動で受け渡せます：

```mermaid
sequenceDiagram
  autonumber
  participant A as AGY 会話 A (agy:20b00001)
  participant HF as Hoshi Flow MCP Server
  participant ST as 共有ストア (~/.hoshi-flow/state.json)
  participant HK as AGY ライフサイクル フック (hooks.json)
  participant B as AGY 会話 B (agy:20b00002)

  A->>HF: send_peer_message(from="agy:20b00001", to="agy:20b00002", kind="task", ...)
  HF->>ST: ピアメッセージ #19 を記録（queued）＋ピア登録
  Note over B,HK: 会話 B の次回 PreInvocation（緊急タスク時は保護付き Stop）
  HK->>ST: ロック不要の高速判定 → アトミック取得（delivered_hook）
  HK-->>B: systemMessage として 1 回のみ自動注入
  B->>HF: send_peer_message(from="agy:20b00002", to="agy:20b00001", kind="reply", ...)
  HF->>ST: 返信 #20 を記録 → 待機中の会話 A へ即通知
```

### 自動配信ライフサイクル フックの仕組み

Antigravity プラグインには `hooks.json` と `dist/hoshi-flow-hook.mjs` が同梱されています：

1. **`SessionStart`**：新規 AGY 会話を `agy:<conversationId>` として自動登録し、自身のピア ID と未配信メッセージを注入します。
2. **`PreInvocation`**：モデル呼び出し前に高速な読み取り専用チェックを実行。新着がある場合のみアトミックに取得して注入するため、**重複配信なし・通常ターンのオーバーヘッド極小**です。
3. **`Stop`（厳格なループ防止ガード付き）**：`!continuationActive && terminationReason === "NO_TOOL_CALL"` かつ高優先／`task`／`blocker` 直宛メッセージが届いた場合のみ 1 回だけ継続を促し、ユーザーキャンセル（`USER_CANCELED`）やエラー時には一切介入しません。

### AGY ↔ AGY 実行例

```json
{
  "tool": "send_peer_message",
  "arguments": {
    "from_session": "agy:20b00001-0000-4000-8000-000000000001",
    "to": "agy:20b00002-0000-4000-8000-000000000002",
    "kind": "task",
    "priority": "high",
    "title": "確定した PKCE Token API を /auth/callback へ接続",
    "message": "Codex 開発セッション側で PKCE 検証と Refresh Token ローテーションを実装済みです。添付スキーマに沿ってフロント側コールバックを更新し、テスト完了後に返信してください。",
    "files": ["src/auth/pkce.ts", "openapi/auth.yaml"]
  }
}
```

---

## マルチエージェント ワークフロー協調

Hoshi Flow は **Antigravity (AGY)**・**OpenAI Codex**・**Claude Desktop** を単一のピア通信バスと DAG ワークフロー エンジンで統合します：

```mermaid
flowchart LR
  subgraph AGY["Antigravity (AGY / Gemini)"]
    AGY1["AGY 会話 A<br/>(オーケストレーター)"]
    AGY2["AGY 会話 B<br/>(並行ワーカー)"]
  end

  subgraph CLAUDE["Claude Desktop"]
    CD["Claude Desktop<br/>(claude:desktop ＋ 埋込 MCP App UI)"]
  end

  subgraph HUB["Hoshi Flow ローカルハブ (~/.hoshi-flow)"]
    BUS["ピア通信バス ＋ DAG ワークフロー エンジン<br/>Loopback HTTP MCP (Bearer 認証)"]
  end

  subgraph CODEX["OpenAI Codex App Server"]
    DEV["開発ロール dev<br/>(workspace-write)"]
    REV["レビューロール review<br/>(read-only · xhigh)"]
    TST["テストロール test<br/>(workspace-write)"]
  end

  AGY1 <-->|"stdio MCP ＋ Hooks"| HUB
  AGY2 <-->|"ライフサイクル Hooks"| HUB
  CD <-->|"MCPB (.mcpb) ＋ MCP App UI"| HUB
  HUB <-->|"App Server JSON-RPC ＋ dynamicTools"| DEV
  HUB <-->|"review/start ＋ dynamicTools"| REV
  HUB <-->|"turn/start ＋ turn/steer"| TST
```

### ピア宛先チートシート

| 宛先アドレス（`to`） | 送信先 | 配信動作 |
|---|---|---|
| `agy:<UUID または前方一致>` | 既存の Antigravity 会話 | キュー登録 → ライフサイクル フックで対象会話へ自動注入 |
| `codex:<UUID または前方一致>` | 既存の Codex セッション | ライブ `turn/start`（実行中なら自動的に `turn/steer` でガイド） |
| `dev` / `review` / `test` | Codex ロール チャンネル | 割当済みセッションへ配信、未割当なら既定モデル／Effort／サンドボックスで新規起動 |
| `claude:desktop` / `claude:<id>` | Claude Desktop ピア | ピアバスへ登録 → `get_peer_messages` 長期ポーリングまたは埋込 MCP App で確認 |
| `workflow:<wfId>` | ワークフロー チャンネル | 参加者全員へ進捗をブロードキャストしワークフロー画面へ反映 |
| `broadcast` | 全アクティブ ピア | 全セッションへ配信（受信者ごとに独立した既読管理） |
| `new:codex` / `new:agy` | 新規セッション作成 | 新規 Codex セッションを即時起動（AGY 向けは `launchPayload` を返却） |

---

## クイックインストール

検証済みプラグイン パッケージは [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases) からダウンロードできます：

### 1. Claude Desktop（ワンクリック `.mcpb` バンドル）

1. [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases) から **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`** をダウンロード。
2. `.mcpb` ファイルをダブルクリック（または **Claude Desktop → Settings → Extensions** から追加）してワンクリック導入。
3. 任意で **Claude Peer ID**（既定 `claude:desktop`）を設定可能。**Shared Data Directory** を空欄にすると `~/.hoshi-flow` を Antigravity／Codex と自動共有します。
4. Claude に「Hoshi Flow コンソールを開いて」（`open_bridge_panel`）と伝えると、4 言語対応 MCP App UI がチャット内に直接表示されます。

### 2. Antigravity (AGY)

1. **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`** をダウンロード。
2. 含まれる `hoshi-flow/` フォルダを `~/.gemini/config/plugins/hoshi-flow/` へ展開（`hooks.json`・`dist/hoshi-flow-hook.mjs`・MCP App UI 同梱）。
3. Antigravity Plugins Manager で **Hoshi Flow** を有効化。

### 3. OpenAI Codex (Desktop / CLI)

1. **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** を展開。
2. 同梱のクロスプラットフォーム スクリプトを実行：
   ```bash
   node install-codex-plugin.mjs
   ```

### 4. ソースからビルド＆全 3 プラットフォーム一括導入（`hoshi-build` / `npm`）

**Node.js 22+** が必要です：

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

hoshi setup                    # 依存関係をインストール（npm ci）
hoshi test                     # チェック・ビルド・テストを一括実行（typecheck / build / test）
hoshi run install-plugins      # Antigravity・Codex・Claude Desktop を一括導入
hoshi run package-plugins      # release/*.zip・release/*.mcpb・SHA256SUMS.txt を生成
hoshi run smoke                # 実機 Codex App Server E2E スモークテスト
```

---

## MCP ツールリファレンス

Effort の解決優先順位：**今回指定 `effort`** → **モデル既定（`configure_model_defaults`）** → **ロール既定** → **組み込み既定**。モデル短縮名（`6astra` → `gpt-6-astra`、`6.2astra` → `gpt-6.2-astra`、`6.2sol` → `gpt-6.2-sol`）に対応しています。

| カテゴリ | 主なツール | AGY | Claude Desktop | Codex |
|---|---|:---:|:---:|:---:|
| **ピア通信バス** | `send_peer_message`, `get_peer_messages` | Eager | 対応（ライブ＋単独） | 対応（ライブ＋オフライン） |
| **DAG ワークフロー** | `create_workflow`, `get_workflow`, `update_workflow_task`, `dispatch_workflow_task` | 対応 | 対応（ライブ＋単独） | 対応（ライブ＋オフライン） |
| **MCP App コンソール** | `open_bridge_panel`, `app_get_dashboard_state`, `app_get_session_transcript`, `app_set_ui_preferences` | サイドペイン＋全画面 | チャット埋込 UI | — |
| **Codex 配信・ガイド** | `list_sessions`, `send_message`, `get_reply`, `interrupt_session`, `bind_role_session` | 対応 | 対応（ハブ経由） | `list_bridge_sessions` |
| **セッション横断引継ぎ** | `list_agy_conversations`, `get_session_context`, `handoff_session` | 対応 | 対応（ローカル AGY 含む） | 対応（ローカル AGY 含む） |
| **アーカイブ＆Effort** | `archive_session`, `unarchive_session`, `configure_model_defaults`, `respond_codex_request`, `get_bridge_inbox` | 対応 | 対応 | アーカイブ／復元 |

---

## パッケージングと Release CI

- **継続的インテグレーション（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）**：`main` への push および PR ごとに `ubuntu-latest` と `windows-latest`（Node 22）で `typecheck`・`build`・`test`・プラグイン打包・`SHA256SUMS.txt` 検証を自動実行します。
- **自動リリース（[`.github/workflows/release.yml`](./.github/workflows/release.yml)）**：セマンティックバージョン タグ（例：`git tag v0.4.1 && git push origin v0.4.1`）の push または `workflow_dispatch` で以下を自動生成・公開します：
  - `hoshi-flow-v<ver>-claude-desktop.mcpb`
  - `hoshi-flow-v<ver>-antigravity-plugin.zip`
  - `hoshi-flow-v<ver>-codex-plugin.zip`
  - `SHA256SUMS.txt`

---

## セキュリティとプライバシー設計

- **Loopback 限定バインド**：逆方向 HTTP MCP は `127.0.0.1` / `::1` / `localhost` のみを許可し、起動ごとに 48-hex ランダム Bearer トークンを定数時間比較で検証、`runtime.json` は `0600` 権限で保存します。
- **機密情報の非永続化**：Antigravity フックは `~/.hoshi-flow/state.json` のみを読み書きし、CSRF トークンは一切保存せず、例外発生時は `{}` を返して安全にフォールバックします。
- **厳格な CSP 準拠 UI**：全スクリプト・CSS・インライン SVG を単一 HTML へバンドルし外部通信ゼロ（`default-src 'none'`）。
- **自動クリーンアップ**：期限切れの承認待ちリクエストは自動失効し、セッション／ワークフローのアーカイブ時に関連する保留リクエスト・未読カウント・`workflowIds` を自動的に整理します。

## ライセンス

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
