<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow ロゴ" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>普段の言葉で伝えるだけ — Antigravity (AGY)・OpenAI Codex・Claude Desktop が自動で連携</strong>
  </p>
  <p>
    分断された <strong>Antigravity (AGY) 会話</strong>・<strong>OpenAI Codex</strong>・<strong>Claude Desktop</strong> をつなぎ、コピペも JSON もプロトコル知識もなしで、タスク引き継ぎ・進捗共有・待機中セッションの自動起動までを自然言語だけで完結させます。
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI ステータス" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="最新リリース" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT ライセンス" /></a>
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="対応エージェント" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="4言語 UI" />
  </p>

  <p>
    <a href="./README.md">English</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.zh-CN.md">简体中文</a> · <strong>日本語</strong>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#使い方普通に話しかけるだけ">使い方</a> ·
    <a href="#実践例特定のセッションと連携するid-を聞いて反対側で指定">セッション ID 例</a> ·
    <a href="#プレビュー-スクリーンショット">スクリーンショット</a> ·
    <a href="#クイックインストール">インストール</a> ·
    <a href="#詳細リファレンス">リファレンス</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App コンソール — 開発・レビュー・テスト各チャンネルと Reasoning Effort 設定" width="100%" />
</p>

---

## 使い方：普通に話しかけるだけ

JSON を書く必要も、ツール名を覚える必要も、通信プロトコルを意識する必要もありません。プラグインを入れたら、**AGY**・**Codex**・**Claude Desktop** に普段の言葉で頼むだけで AI が裏側で連携します。

### ひとこと伝えるだけの日常例

| いま開いている場所 | そのままこう伝えるだけ | 裏側で起きること |
|---|---|---|
| **AGY で** | 「Codex にこの OAuth コールバックを実装させて、終わったら別の review セッションでレビューして。」 | Codex の開発セッションへ実装を依頼し、独立した読み取り専用レビューへ引き継ぎます。 |
| **Codex で** | 「今回の修正要約と変更ファイルを AGY 側へ送って、フロント対応を続けてもらって。」 | AGY へ内容を届け、**待機中の AGY 会話を自動で起こして**作業を再開させます。 |
| **AGY 会話 A で** | 「フロント担当の AGY 会話に API 仕様が確定したと伝えて、UI 更新を頼んで。」 | 別の AGY 会話へ直接連絡し、自動で起動して同期します。 |
| **Claude Desktop で** | 「この設計レビュー結果を Codex の dev に共有して、AGY 側にも通知して。」 | 手動コピペなしで Codex と AGY の両方へ一括共有します。 |
| **どこからでも** | 「ドキュメント作成用に新しい AGY 会話を立ち上げて」／「Hoshi Flow コンソールを開いて」 | 新規会話を自動作成、または 4 言語対応のビジュアルパネルを開きます。 |

モデルや推論強度を指定したいときも言葉で伝えるだけです（例：「Codex の `review` に `6.2astra xhigh` で差分を確認させて」）。

---

### 実践例：特定のセッションと連携する（ID を聞いて、反対側で指定）

複数の会話を開いていて、**ピンポイントで特定の会話**に引き継ぎたいときは 2 ステップで完結します：

#### ステップ 1 — 相手側のチャットでセッション ID を聞く

**Antigravity (AGY)**（または **Codex**）でそのまま聞きます：

> **あなた：** この会話のセッション ID は何？
>
> **AGY：** この会話のセッション ID は `agy:697f3a83`（フル：`agy:697f3a83-154d-4859-806b-5c32d702c962`）です。

*（Codex でも同様に「このセッション ID は？」と聞くと `codex:01a2703a` のように返ります。反対側から「今の AGY／Codex セッション一覧を見せて」と頼んで自動で調べさせることもできます。）*

#### ステップ 2 — 反対側でそのセッション ID を添えて頼むだけ

**Codex**（または **Claude Desktop**・別の **AGY** 会話）へ移って、そのまま伝えます：

> **あなた（Codex で）：** いまの修正内容と変更ファイルを AGY セッション `697f3a83` に送って、フロント側のテスト追加をお願いして。

Hoshi Flow が `agy:697f3a83` へメッセージを届け、**待機中だった AGY 会話を自動で起こして**すぐ作業を始めます。

逆方向も同じようにシンプルです：

> **あなた（AGY で）：** Codex セッション `01a2703a` の続きで残りのユニットテストを仕上げさせて、終わったら `review` に差分チェックさせて。

---

## プレビュー スクリーンショット

| マルチエージェント ワークフロー | ピア通信バス（AGY ↔ AGY・Codex・Claude） |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow ワークフロー コンソール" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow ピア通信バス" width="100%" /> |
| *計画 → 開発 → レビュー → テストの進行を管理し、完了時に次工程へ自動通知。* | *3 ツール間のやり取りを一覧し、ワンクリックで会話へ取り込み・返信。* |

| Antigravity (AGY) 会話間ハブ | 4 言語 UI と接続ステータス |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY 会話一覧" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow 設定画面" width="100%" /> |
| *ローカル AGY 会話の ID や未読件数を確認し、その場から送信・引き継ぎ。* | *日本語 / English / 繁體中文 / 简体中文 の切替と既定 Effort を一元管理。* |

---

## クイックインストール

SHA-256 検証済みの各クライアント向けパッケージは [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases) から入手できます：

### 1. Antigravity (AGY)

1. **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`** をダウンロード。
2. 中の `hoshi-flow/` フォルダを `~/.gemini/config/plugins/hoshi-flow/` へ展開。
3. Antigravity Plugins Manager で **Hoshi Flow** を有効化。
   - MCP コンソール・ライフサイクル フックに加え、待機中 AGY 会話の自動起動と新規会話作成を担う **`hoshi-flow/peer-bus` Sidecar** が同梱されています。

### 2. OpenAI Codex (Desktop / CLI)

1. **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** を展開。
2. インストール スクリプトを実行：
   ```bash
   node install-codex-plugin.mjs
   ```
   `hoshi-flow@hoshimoe-local` が登録され、ライブ中継とオフライン時の AGY 自動起動の両方に対応します。

### 3. Claude Desktop（ワンクリック `.mcpb`）

1. **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`** をダウンロード。
2. `.mcpb` ファイルをダブルクリック（または **Claude Desktop → Settings → Extensions** から追加）。
3. Claude に「Hoshi Flow コンソールを開いて」と伝えるだけで 4 言語対応 UI が開きます。

### 4. ソースからビルドして全 3 プラットフォームへ一括導入

**Node.js 22+** が必要です：

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

npm ci && npm run typecheck && npm run build && npm test
npm run install:plugins
```

*（`hoshi-build` 環境では `hoshi setup && hoshi test && hoshi run install-plugins` でも実行できます。）*

### Codex のアカウント切り替えと更新

AGY ブリッジは待機中に 5 秒ごと、またタスクの送信前に `CODEX_HOME/auth.json` のファイル情報を確認します。変更時にはトークンを読み取らずに Codex 子プロセスを再起動します。処理中の場合は終了後に再送してください。OS のキーチェーンだけを使う場合は手動の再起動が必要です。AGY の起動中に `npm run restart:agy` を実行すると、この MCP サーバーだけを再起動して新しいプロセスとバージョンを確認できます。進行中の処理が中断されることがあります。

`npm run restart:agy -- --auto-update` で自動更新を有効にできます。AGY ブリッジは起動後と 6 時間ごとに GitHub の最新安定版を確認し、GitHub の SHA-256 と照合したうえで既存の AGY、Codex、Claude のランタイムを更新します。AGY はブリッジを再読み込みし、他のプロセスでは次回起動時に反映されます。`~/.hoshi-flow/auto-update.enabled` を削除すると無効になります。

更新時の GitHub 通信にのみ `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` を適用します。

---

## そのまま使える主な機能

- **3 ツール横断＆全プラットフォーム自動起動**：`AGY ↔ Codex ↔ Claude Desktop / Code` に加え、`AGY ↔ AGY`・`Codex ↔ Codex`・`Claude ↔ Claude` も自然言語だけで連携。AGY（同梱 Sidecar／`agentapi`）、Claude（アクティブ待機またはローカル／Claude Desktop 同梱 Claude Code CLI＋フック）、Codex（App Server オンライン／オフライン直結）のすべてで待機中セッションを自動起動します。
- **役割分離（`dev` / `review` / `test`）**：実装（`workspace-write`）とコードレビュー（`read-only`・既定 `gpt-6.2-astra / xhigh`）を独立コンテキストで運用。
- **多段階ワークフローの自動リレー**：`feature_dev`・`bugfix`・`parallel_review` で前工程の成果と変更ファイルをまとめ、次工程へ自動通知。
- **ローカル 4 言語コンソール**：外部通信ゼロで動作する MCP App パネル（日本語 / English / 繁體中文 / 简体中文）。

---

## 詳細リファレンス

<details>
<summary><strong>宛先アドレス・ロール既定値・MCP ツール一覧</strong></summary>

普段は自然言語で頼むだけで AI が以下を自動選択します：

| 宛先 | 対象 | 配信動作 |
|---|---|---|
| `agy:<UUID または前方一致>` | 既存の AGY 会話 | 同梱 `peer-bus` Sidecar／`agentapi` で待機中会話を即時起動。未利用時はライフサイクル フックで自動注入。 |
| `codex:<UUID または前方一致>` | 既存の Codex セッション | ライブ `turn/start`（実行中なら `turn/steer` で途中ガイド）。 |
| `dev` / `review` / `test` | Codex ロール チャンネル | 割当済みセッションへ送信、未割当なら既定設定で新規起動。 |
| `claude:desktop` / `claude:<id>` | Claude Desktop / Code | 待機中ポーリングへ即時配信、またはローカル／Claude Desktop 同梱 Claude Code CLI（`--session-id` / `--resume`）を自動起動し返信を自動返送（フックによるフォールバック付）。 |
| `new:agy` / `new:codex` / `new:claude` | 新規セッション作成 | 新しい AGY 会話、Codex セッション、または Claude セッションを自動起動。 |
| `workflow:<wfId>` / `broadcast` | ワークフロー／全体 | 参加者全員またはアクティブな全ピアへ同期。 |

**Codex ロール既定値**（優先順位：今回指定 → モデル既定 → ロール既定 → 組み込み既定。`6astra`・`6.2astra`・`6.2sol` の短縮指定に対応）：

| ロール | 既定モデル | 既定 Effort | サンドボックス |
|---|---|---|---|
| `dev` | `gpt-6.2-sol` | `high` | `workspace-write` |
| `review` | `gpt-6.2-astra` | `xhigh` | `read-only` |
| `test` | `gpt-6.2-sol` | `high` | `workspace-write` |

**MCP ツール**：
- ピア通信：`send_peer_message`、`get_peer_messages`
- ワークフロー：`create_workflow`、`get_workflow`、`dispatch_workflow_task`、`update_workflow_task`
- セッション＆引継ぎ：`list_sessions`、`send_message`、`get_reply`、`interrupt_session`、`bind_role_session`、`list_agy_conversations`、`list_claude_sessions`、`get_session_context`、`handoff_session`、`archive_session`、`unarchive_session`、`configure_model_defaults`、`respond_codex_request`
- コンソール：`open_bridge_panel`

</details>

<details>
<summary><strong>自動起動の仕組み・セキュリティ・Release CI</strong></summary>

- **AGY 自動起動（`hoshi-flow/peer-bus` Sidecar）**：Antigravity が同梱 Sidecar を自動起動し、`0600` 権限の `~/.hoshi-flow/agy-ls.json` を維持しつつループバック限定＋Bearer 認証の `/wake`・`/create` 経由で `agentapi` / `ConversationService` を実行します。Sidecar 非利用の CLI 環境では Antigravity シェルから `node ~/.gemini/config/plugins/hoshi-flow/dist/hoshi-flow-hook.mjs --sync-ls-env` を 1 回実行して同期できます。
- **セキュリティとプライバシー**：
  - ループバック専用（`127.0.0.1` / `::1` / `localhost`）＋起動毎の 48-hex Bearer トークン（定数時間比較）＋ `0600` 権限（`runtime.json`・`agy-ls.json`）。
  - 機密トークンは `state.json`・ダッシュボード・フック出力へ一切保存しません。
  - 単一バンドル UI（`default-src 'none'`）、外部通信ゼロ。
- **CI と自動リリース**：
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) が `ubuntu-latest` / `windows-latest`（Node 22）で `typecheck`・`build`・`test`・パッケージ検証を実行。
  - [`.github/workflows/release.yml`](./.github/workflows/release.yml) はタグ push（例：`git tag v0.5.1 && git push origin v0.5.1`）で全 7 バンドル（`hoshi-flow-sidecar.mjs`・`hoshi-flow-claude-hook.mjs` 含む）をビルドし、`.zip`・`.mcpb`・`SHA256SUMS.txt` を自動公開します。

</details>

---

## ライセンス

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
