# GitBrief 要件概要

## 背景と課題

1. **見やすい Diff を備えた OSS Git クライアントが不足している**
   - GitKraken は履歴グラフの視認性と「ファイル全体をカットせずに見渡せる Diff」で優れていたが、有償化により気軽に使い続けづらくなった。
   - 既存の多くの OSS ツールや Web UI では、Diff が hunk（変更前後数行）で切り抜かれて折りたたまれてしまい、関数・クラス・モジュール全体の文脈を追いながら精読できない。
2. **履歴の読み方によって最適なツリーの向きが異なる**
   - 日常のコミット確認では GitKraken のような縦向き一覧が見やすい一方、複数ブランチの並行開発やマージ構造を俯瞰するときは GitHub Network Graph のような横向きタイムラインが直感的である。両方を自在に切り替えられるツールがない。
3. **AI コーディング時代のレビュー体験が分断されている**
   - AI がコードを書く機会が増えた今、人間が求めているのは「AI によるダメ出し」ではなく、**「実装担当である AI が、最終責任者である自分に向けて Issue / PR の意図から差分までを分かりやすくブリーフィング（説明）してくれる体験」**と、**「カットなし Diff を見ながら音声で気軽に質問・設計指摘を返し、そのまま修正へ繋げられる体験」**である。

## GitBrief が提供するコア価値

### 1. 縦／横切替コミットツリー（Graph 画面）
- 開閉式左サイドバー（`REPOS & REFS`: Local / Remote / PR & Issues / Tags / Stashes / Worktrees）を備える。
- **縦ツリー（GitKraken 風）** と **横ツリー（GitHub Network 風）** をワンクリックで切り替えられる。
- 単一コミット選択および 2 点間範囲比較（例：`main..HEAD`）から Diff 画面へシームレスに遷移する。

### 2. フルスクリーン・カットなしモジュール Diff（Diff 画面）
- Graph 画面とは別画面に分離し、開閉式左サイドバー（`MODULES`）を閉じれば縦横 100% を Split / Unified Diff に充てられる。
- 既定は **全行省略なし（`FULL MODULE · 0 LINES HIDDEN`）** とし、ディレクトリ（モジュール）単位で配下の変更ファイルを 1 本の連続ストリームとして表示できる。
- 右端の変更ミニマップと変更ブロックジャンプ（`↑` / `↓`）、行内の単語単位ハイライトにより、長大なモジュールでも迷子にならない。

### 3. AI レビュー提出ブリーフィング & 音声対話
- **1 ボタン段階レビュー案内（`Brief Me`）**: 設定ポップオーバーから案内範囲（PR全体・ファイル単位・変更箇所ごと）と省トークン生成方式（既定：`on_demand` 都度生成 / 任意：`eager_all` 一括生成）を選び、業務言語で「誰のどんな困りごとを解決するか」「全体アプローチ」「追うべきファイル順序」「ファイル責務・入口からの経路」「変更箇所ごとの業務上の理由」を段階的にガイドする。
- レビュー責任者は関連 Issue の目的・完了条件と PR の変更・確認結果を同じ画面で照合し、必要なときに業務の言葉による要約から原文へ戻れる。判断後のレビュー提出では既存の音声入力・引用と自己 PR の承認制限を適用する。
- **PR レビュー提出・完了 & Worktree 掃除**: アプリ内からワンクリック `LGTM (Approve)`、`Approve / Request Changes / Comment`（会話引用挿入つき）、`Merge`（Merge/Squash/Rebase + ブランチ削除）、`Close PR` を実行でき、完了直後の案内や左サイドバーから不要な Worktree を安全ガード付きで掃除できる。
- **サブスク認証済み公式 CLI の切替**:
  - 既定プロバイダ: **`agy`（Antigravity CLI / Gemini）**
  - 切替プロバイダ: **`claude`（Claude Code CLI）**、**`codex`（Codex CLI）**
  - モデル選択（`agy models` による動的取得含む）およびエフォートレベル（`low` / `medium` / `high` / `xhigh` / `max`）を UI から切り替えられる。
- **ローカル音声認識（Rust ネイティブ録音 `cpal` + ローカル推論）**:
  - OS ネイティブ録音（CoreAudio / ALSA `cpal`）で 16kHz モノラル録音＆リアルタイム波形をストリーミングし、`whisper.cpp` ローカル推論（既定モデル：`large-v3-turbo` 量子化版）でオフライン文字起こしする（UI 表示上は「音声認識」で統一）。
  - 認識時に現在表示中のファイル名・関数名などを `initial_prompt` へ注入し、技術識別子の認識精度を高める。
  - `VoiceAdapter` 抽象化により将来の音声エンジン追加にも備える。

## 対象プラットフォームと配布

- **ライセンス**: MIT（Public OSS）
- **優先対象 OS**: Linux (Ubuntu 24.04 LTS / 26.04 LTS) / macOS（Windows は後続で CI 確認から段階対応）
- **ランタイム / 配布**: Tauri v2 デスクトップアプリケーション（`.deb` / APT リポジトリ、macOS `.dmg`）

## 開発ロードマップ（フェーズ分割）

- **Phase 0（完了）**: リポジトリ保護・テンプレート・要件/画面案/設計文書・`just`/`lefthook`/CI・Tauri v2 起動骨格・IPC 契約（`tauri-specta`）の確定
- **Phase 1（完了）**: LGTMP 観測基盤＋コア Git クライアント完成（`git2` DAG・縦/横ツリー UI・`similar` 全行/単語 Diff・ミニマップ・フルスクリーン Diff UI・SLO 確定）
- **Phase 2（完了）**: AI ブリーフィング & 音声レビュー完成（`agy`/`claude`/`codex` CLI アダプター・Issue/PR 連携・ローカル音声認識・インライン音声スレッド・`Send Fix to Agent`）
- **Phase 3 / v0.1.0（完了）**: Welcome/Clone/Recent ハブ、ステージング・アンステージ・破棄・コミット/Amend・Checkout/Branch/Tag/Stash・Fetch/Pull/Push（ahead/behind）、PR 差分解決、Diff 行インラインコメント起動・折り返し・パスコピー、アプリアイコン・macOS マイク権限、Ubuntu 24.04 / 26.04 両対応 APT パッケージ配信（ダミー出力全廃）
- **Phase 4 / v0.2.0（Issue #8・完了）**: 全 Tauri Command の非同期化 (`spawn_blocking`) による OS 応答停止ダイアログ根絶・Pull/gh 分離、Rust `cpal` ネイティブ録音＆波形配信と UI 上の特定エンジン名非露出、Diff 初期単一ファイル表示＋Working Tree 右サイドバー（既定閉じ）、コード範囲選択＆黄/緑/赤配色階層・インライン窓内の AI ⇄ GitHub PR コメント/Suggestion 即時切替・各種入力欄の軽量低エフォート音声整形入力、4 段階ガイド付き「指差し確認」レビュー（ファイル単位／PR 単位・スカッシュ自動フォールバック／コミット単位）＋横向きグラフ初期未選択化・2 点範囲選択・前回タグ自動比較による範囲キャッチアップ/リリース要約、PR レビュー/Merge/Close ＆ Worktree 安全掃除、実大規模リポジトリ最適化
- **Phase 5 / v0.3.0（Issue #10・完了）**: AI 時代の自己 PR / 自己 Approve デッドロック解消（「パターン A＋案 2＋自己 PR ガード」）。GitHub App Manifest 1 クリック作成＆ All repositories 対応、OS キーチェーン / `0600` フォールバック秘密鍵保護・短期 Installation Token 自動再発行（3 日超の長期タスク・アプリ終了後も継続）、3 大 AI CLI（Gemini / Antigravity `agy`・Swarm・Teamwork / Claude Code `claude` / OpenAI Codex CLI `codex`）向け `PreToolUse` フック統合・Tauri/GTK 初期化前ヘッドレス `gitbrief agent-auth` 分岐・`auto_rewrite` / `block_ai_push` ポリシー、アプリ内 Bot Push / Bot PR 作成（音声整形対応）、PR 作成者判定による Bot 作成 PR の Approve 解禁＆自己 PR 時 Approve 無効化＋「確認済みコメントを投稿して Merge」安全ガード

モードとモデルの組み合わせは、実行に使用する公式 CLI が返すモデル候補と対応強度に合わせる。Bot のインストール確認は OS の既定ブラウザで行う。

個人と Organization は、それぞれの所有する非公開 GitHub App を同じ端末から利用できる。組織名は所属一覧から選び、登録・再開・管理を同じ設定画面から行う。組織の追加や連携解除は、その組織の App と鍵を対象にする。

組織が運用する同じ GitHub App を、Mac と Linux のそれぞれで選んで利用できる。利用者は設定サイドバーの「共通 Bot」から組織と App を選び、管理者がこの端末用に発行した鍵を登録する。

リモートでの push・マージは、端末ごとの自動Fetch間隔（既定1分、0分で無効、最大60分）で履歴に反映する。レビューや編集中のローカルファイルを保ったまま、取り込みは利用者が選択する。
