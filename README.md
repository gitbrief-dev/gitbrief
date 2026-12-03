# GitBrief

**縦／横切替 Git ツリー × フルスクリーン・カットなしモジュール Diff × AI レビュー提出ブリーフィング & 音声対話** を備えた OSS デスクトップ Git クライアント（Tauri v2 / MIT）。

## 解決したいこと

1. **履歴ツリーの向きを状況に応じて切り替えられる**
   - GitKraken 風の **縦ツリー**（一覧スキャン向け）と、GitHub Network Graph 風の **横ツリー**（並行ブランチ・マージ構造の俯瞰向け）を 1 クリックで切り替えられます。
2. **モジュール全体を 1 行もカットせず見渡せる Diff**
   - 従来の hunk 省略（前後 3 行以外を折りたたむ）や大ファイル省略を行わず、**全行表示（`0 lines hidden`）＋ディレクトリ（モジュール）単位の連続表示**、変更ミニマップ、変更ブロックジャンプを提供します。
   - Graph 画面と Diff 画面を分離し、両方に開閉式左サイドバーを置くことで、Diff 閲覧時は縦横フルスクリーンに集中できます。
3. **AI が「レビュー責任者である自分へ」変更を説明し、音声で対話できる**
   - 1 ボタン（`Brief Me`）で Issue / PR と差分から「レビュー提出用の説明（目的・変更点・確認ポイント）」を生成します。
   - コード行へアンカー（単一行または複数行範囲）を打ち、ローカル音声認識で質問・レビュー指摘や GitHub コメント／修正提案を行い、そのままエージェントへ修正指示を返せます。
   - 手元のサブスクリプション認証済み公式 CLI（既定: `agy` / 切替: `claude`, `codex`）とモデル・エフォートレベル（`low`〜`max`）を選択できます。
4. **個人 Agent Bot と 3 大 AI CLI フックで自己 Approve 問題を解決（v0.3.0）**
   - 1 クリック GitHub App Manifest で自分専用の Agent Bot (`<slug>[bot]`) を作成・全リポジトリへ導入し、秘密鍵（`.pem`）は OS キーチェーン（または `0600` 制限ファイル）に隔離したまま、数日に及ぶ長期タスクでも短期トークンを自動再発行します。
   - **Gemini / Antigravity (`agy`・Swarm・Teamwork)**・**Claude Code (`claude`)**・**OpenAI Codex CLI (`codex`)** の `PreToolUse` フックを統合管理し、`git push` / `gh pr create` を Bot 名義で自動実行（または厳格ブロック＋GUI 送信）することで、人間レビュー者が安全に `LGTM (Approve)` できます。
   - もし自分が作成した PR を開いた場合は、自己 PR 検知ガードにより `Approve` を自動無効化し、「確認済みコメントを投稿して Merge」と Agent Bot 設定導線を案内します。

## 画面案

| Graph 画面（縦ツリー） | Graph 画面（横ツリー） |
| :---: | :---: |
| ![Graph 縦ツリー](docs/ui/gitbrief-graph-vertical.png) | ![Graph 横ツリー](docs/ui/gitbrief-graph-horizontal.png) |

| Diff 画面（フルスクリーン・カットなし Split Diff ＋ 音声レビュー） |
| :---: |
| ![フルスクリーン Diff](docs/ui/gitbrief-diff-fullscreen.png) |

## 技術スタック

- **デスクトップ / バックエンド**: Tauri v2 (Rust), `git2`, `similar`, `tauri-specta`
- **フロントエンド**: React 19, TypeScript, Vite, Tailwind CSS v4, `@tanstack/react-virtual`
- **ローカル自動化**: `just`, `lefthook`, `biome`, `vitest`, `mise.toml`
- **優先対象 OS**: Linux (Ubuntu 24.04 LTS / 26.04 LTS) / macOS

## インストール（v0.5.1 / Ubuntu 24.04 & 26.04 APT 対応）

```bash
# APT リポジトリ登録 + gitbrief インストール（Ubuntu 24.04 / 26.04 amd64・arm64）
curl -fsSL https://gitbrief-dev.github.io/gitbrief/install.sh | bash
```

GitHub Releases の `.deb` を直接導入する場合やローカル Docker 検証手順は [packaging/apt/README.md](packaging/apt/README.md) を参照してください。

## 開発の始め方

```bash
# 依存パッケージをインストール
pnpm install

# Git hooks を有効化（任意）
lefthook install

# 型生成・Lint・型チェック・テスト・ビルドを一括実行
just check

# Tauri デスクトップアプリを開発モードで起動
just dev
```

開発ルール・ブランチ運用・アーキテクチャ境界は [CONTRIBUTING.md](CONTRIBUTING.md) および [docs/architecture/overview.md](docs/architecture/overview.md) を参照してください。
