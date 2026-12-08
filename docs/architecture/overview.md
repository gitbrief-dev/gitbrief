# アーキテクチャ & 並行開発（Swarm）設計

## 基本原則

1. **縦割りディレクトリ（Vertical Slice）で共有ホットファイルを排除する**
   - 機能単位で Rust・TypeScript の双方を `features/<feature>/` へ閉じ込め、並行作業時のコンフリクトを構造で防ぐ。
2. **IPC 契約を正本にし、型生成を機械化する**
   - Rust 側 `src-tauri/src/contracts/` にすべての Tauri Command 入出力型を集約し、`tauri-specta` 経由で `just gen-types` により `src/generated/bindings.ts` を生成する。
   - JSON 境界および `specta-typescript` の互換性のため、契約型の整数は `u32` / `i32`（BigInt 回避）、日時は ISO-8601 `String` に統一する。

## ディレクトリ構成

```text
gitbrief/
  docker-compose.otel.yml        # 開発専用 LGTMP (Grafana/Loki/Tempo/Prometheus/Pyroscope)
  docs/
    requirements/overview.md     # 背景・課題・ロードマップ
    ui/                          # 確定3画面案 PNG と screens.md
    architecture/overview.md     # 本書
    performance/baseline.md      # LGTMP パフォーマンスベースライン & SLO 正本
  src-tauri/
    Info.plist                   # macOS マイク利用説明 (NSMicrophoneUsageDescription)
    icons/                       # アプリアイコン一式 (SVG / PNG / .icns / .ico)
    src/
      main.rs                    # プロセスの入口。引数の解釈結果に従い、画面を開くのは引数なしのときだけ
      invocation.rs              # 起動引数の解釈（引数なし=画面 / agent-auth / GIT_ASKPASS 応答 / --help・--version / 不明な引数はエラー終了）
      single_instance.rs         # 多重起動の防止（配布ビルドのみ。2 つ目の起動は窓を作る前に終了し、起動済みの画面を手前に出す。開発ビルドと GITBRIEF_ALLOW_MULTIPLE_INSTANCES=1 は対象外。起動済みの側が停止中・終了途中で引き継ぎに応じないと、2 つ目は待ち続けるかエラー終了する）
      memory.rs                  # 省メモリ制御（WebKitGTK・glibc mallopt/malloc_trim・libgit2上限・軽量Tokio・release_idle_memory）
      observability.rs           # ローカルJSONログ（既定・完全オフライン、256行バッファ）+ 任意 OTLP/Pyroscope
      bin/perf_bench.rs          # 1,000コミット・1万行超ファイル合成ベンチマーク
      contracts/                 # IPC 公開型定義 (tauri-specta 正本)
        error.rs                 # AppError
        repo.rs                  # RepoSummary, RefItem (日時/デフォルト/gone), GraphSnapshot, WorkingTreeStatus 等
        cleanup.rs               # RepoCleanupScanResult, 保護理由・ブランチ/リモート/Stash 総合掃除契約型
        diff.rs                  # DiffRequest, FullFileDiff, ModuleDiffStream 等
        ai.rs                    # AiProviderKind, EffortLevel, Briefing/SendFix/Voice 等
        pr_reading.rs            # Issue/PR 2ペイン詳細ビュー契約型（PRコミット一覧・Issue概要・遅延PR本文・遅延ディスカッション）
        agent_auth.rs            # GitHub App Bot 認証・フック設定・Bot Push/PR 契約型
      features/
        repo_graph/              # Git 読み込み・DAG・同期・Stash・Worktree・総合掃除＆保護ガード (cleanup.rs)
        diff_engine/             # 全行/単語 Diff・モジュール連続ストリーム・ミニマップ
        ai_providers/            # AiProvider トレイト + agy / claude / codex アダプター（軽量低エフォートモデル解決含む）
        briefing/                # gh Issue/PR 取得・Issue/PR 2ペイン詳細（遅延PR本文/ディスカッション/コミットDiff解決）・インラインPRコメント/Suggestion投稿・PR/Commit/範囲別ガイド・音声整形
        voice/                   # VoiceAdapter トレイト + whisper-rs + cpal ネイティブ録音 + オンデマンドDL・無音/タイムアウト防御
        agent_auth/              # 個人/組織 GitHub App 鍵管理・短期トークン発行・CLI PreToolUse フック
  packaging/
    apt/                         # APT リポジトリ構築・install.sh・Ubuntu 24.04/26.04 Docker 実機検証
    debian/                      # .deb 正規化 (t64 依存両対応)・desktop / metainfo
  src/
    app/                         # テーマトークン・ロゴ SVG・ErrorBoundary・単一アクティブスレッド・idleMemory・カスタムタイトルバー (WindowChrome)
    generated/bindings.ts        # just gen-types で自動生成 (手編集禁止)
    features/
      graph/                     # Welcome/Clone ハブ + Graph 画面 (縦/横ツリー・範囲選択・優先順/検索/6件切りサイドバー・総合掃除モーダル)
      diff/                      # Diff 画面 (WorkingTree 右サイドバー + 範囲選択/色階層 + Split/Unified + 折り返し + ミニマップ)
      briefing/                  # AI セレクタ + Brief Me (PR/Commit/ファイル粒度 & シナリオ別) + インライン AI/GH カード + Issue/PR 2ペイン詳細・PR完了モーダル
      voice/                     # 下端フローティング音声波形バー + 共通音声整形ボタン (VoiceDictateButton)
```

## AI プロバイダ & 音声認識の設計方針

- **`AiProvider` トレイト（`src-tauri/src/features/ai_providers/`）**
  - 既定: `agy` CLI（`agy models`, `--model`, `--effort`, `-p --output-format stream-json`, `--json-schema`, `-r`）
  - 切替: `claude` CLI（`--model`, `--effort`, `-p --output-format stream-json`, `-r`）
  - 切替: `codex` CLI（`codex exec`, `-c model=...`, reasoning effort, `codex exec resume`）
  - `list_ai_providers` は全 3 プロバイダと `agy --version`/`agy models` を `std::thread::scope` 並列 + `run_blocking` で非同期取得し、UI スレッドとアプリ起動をブロックしない。認証状態管理は各公式 CLI に委譲し、アプリ側で秘密トークンを保持しない。
- **`VoiceAdapter` トレイト & ネイティブ録音（`src-tauri/src/features/voice/`）**
  - OS ネイティブマイク録音（`cpal` による CoreAudio / ALSA キャプチャ + `voice://recording-waveform` 配信 + 16kHz モノラル線形リサンプリング）を Rust 側で完結させ、Web Audio はブラウザ実行時のみフォールバックとして残す。
  - モデル準備（`prepare_voice_model`）は singleflight 合流＆非同期ダウンロード進捗（`voice://model-download-progress`）を配信し、既定 `whisper.cpp`（`large-v3-turbo` 量子化モデル）へ渡す。UI 上は「音声認識」と表記し特定エンジン名を露出させない。無音・極短音声の早期判定、スレッド数適正化、タイムアウト中断と UI 復帰を備え、リポジトリ直下 `.cargo/config.toml` およびリリース CI で `GGML_NATIVE=OFF`（ポータブル CPU 命令セット＋`objdump` 禁止命令検査ゲート）を徹底して異機種 CPU での `SIGILL` を構造的に防止する。
  - 録音開始時のアクティブなファイル名・シンボル名を `initial_prompt` へ渡すことで、英語識別子混じりの日本語レビュー発話を高精度に認識する。
- **非同期 IPC と大規模リポジトリ最適化（`src-tauri/src/lib.rs`, `repo_graph/`, `diff_engine/`）**
  - `lib.rs` の全 Tauri コマンドは `pub async fn` + `run_blocking`（`tracing::Span::current()` 引継ぎ）で背景スレッド実行し、GTK/WKWebView メインスレッドを占有しない。
  - `repo_graph/dag.rs` は `commit-graph` 存在時 `git log --stdin --date-order -z` を併用しつつ 32 コミット超または 50ms バジェット超過時の全 blob diff 計算を打ち切り、`diff_engine/git_source.rs` は `file_filter` / `module_filter` 指定時に `DiffOptions::pathspec` 適用＆単一ファイル時 `find_similar` 回避で巨大モノレポ（3.3万コミット/1万ファイル）でも 100ms 未満の応答を実現する（実測に基づき Go 全面移行は不要と判断、Rust+Tauri v2 を継続）。
- **常駐メモリ制御とアイドル解放（`src-tauri/src/memory.rs`・v0.4.1〜v0.5.0）**
  - **Linux WebKitGTK 4.1 ランタイム制御**: ウィンドウ生成前（`tauri.conf.json` で `"create": false` とし `lib.rs` の `.setup()` 内で OS 別タイトルバー設定とともに生成）に `WebsiteDataManager::set_memory_pressure_settings`（上限 96 MiB・`conservative=0.5`・`strict=0.75`・`poll=2.0s`・`kill=0.0`）を適用し、WebView には `CacheModel::DocumentViewer`・`HardwareAccelerationPolicy::Never`・ページキャッシュ/WebGL/オフラインキャッシュ無効化を設定する。環境変数既定値として CPU 描画強制（`WEBKIT_DISABLE_COMPOSITING_MODE=1`, `WEBKIT_SKIA_ENABLE_CPU_RENDERING=1`, `WEBKIT_SKIA_CPU_PAINTING_THREADS=1`）を維持しつつ、Diff スクロール応答性と省メモリを両立するため JSC は **Baseline JIT のみ有効化**（`JSC_useJIT=1`, `JSC_useDFGJIT=0`, `JSC_useFTLJIT=0`, `JSC_forceRAMSize=67108864`, `JSC_criticalGCMemoryThreshold=0.5`, `JSC_useWasm=0`, `JSC_numberOfGCMarkers=2`）を未設定時のみ適用し、WebKit 標準の bMalloc/libpas 周期スカベンジャを阻害する `Malloc=1` および常時ビジースピンを引き起こす `JSC_libpasScavengeContinuously=1` は設定しない。
  - **glibc アロケータ制御と OS 返却**: Linux glibc 環境では起動前に `mallopt`（`M_ARENA_MAX=2`, `M_MMAP_THRESHOLD=16 KiB`, `M_TRIM_THRESHOLD=16 KiB`, `M_TOP_PAD=32 KiB`）を適用し、重いバックエンドコマンド完了後にスロットル（500 ms）＋単一フライト末尾（600 ms 後）の `malloc_trim(0)` で解放済みヒープページを OS へ返却する。
  - **libgit2 上限と軽量ランタイム**: `git2::opts` をプロセス起動時に 1 回だけ制限（オブジェクトキャッシュ 4 MiB・Blob 非キャッシュ・Tree 128 KiB・packfile mmap 窓 1 MiB / 上限 16 MiB / 32 ファイル）し、GUI 用 Tokio ランタイムはワーカー 2 スレッド・blocking 上限 8・keep-alive 10 秒へ絞り込んで arena 増殖を防ぐ。`tracing_appender` の非同期バッファも 256 行へ縮小する。
  - **バックエンド機能別の常駐ゼロ化と IPC 圧縮**: Whisper 推論コンテキストは 60 秒アイドルで自動解放、`ReqwestGitHubAppApi` は都度生成のエフェメラルクライアント（`pool_max_idle_per_host(0)`）として接続プール常駐を廃止。Diff 生成はファイル単位ストリーミング（`for_each_changed_file`）＋`Context` 行の重複 `right_text` 省略、`get_graph_snapshot` は一覧で使わない `message_body` を空文字化して IPC/JS ヒープ負荷を抑える。
  - **明示的解放コマンド（`release_idle_memory`）とフロントエンド連携**: 画面遷移・リポジトリ切替・重いモーダル閉鎖・Diff 絞り込み・非表示化の直後に、フロントエンド側（`src/app/idleMemory.ts`）が次フレームの単発 `alternate` Fiber フラッシュ（1 回限り・ループ/常時タイマーなし）で React 内部の前世代参照を上書き解放したうえで、500 ms 後に生成済み IPC 契約 `commands.releaseIdleMemory` を呼び出し、Whisper キャッシュ／ダウンロード待機状態／期限切れ認証キャッシュの解放、WebKit キャッシュクリア、`malloc_trim(0)` を一括実行する。
  - **リリースビルド方針**: `[profile.release]` は `lto = "thin"`, `codegen-units = 1` を設定してコードサイズと実行時 `File PSS` を削減する一方、`--release --features profiling`（Pyroscope CPU Flamegraph）のシンボル解決を損なわないよう無条件 `strip` は入れない。

## Swarm 並行開発ワーカー分割ガイド

Phase 0 のマージ後、各ワーカーは以下の所有境界に従って並列実行する（`contracts/` の変更が必要な場合は単独の先行 PR として合意してから再生成する）。

### Phase 1（コア Git クライアント）— 4 ワーカー並列
| ワーカー | 所有ディレクトリ | 担当内容 |
| :--- | :--- | :--- |
| **Worker A (`repo-graph-be`)** | `src-tauri/src/features/repo_graph/` | `git2` による Ref / Branch / Tag / Stash / Worktree 取得、DAG トポロジカル整列、レーン割り当て、`get_graph_snapshot`・`get_commit_detail` 実装 |
| **Worker B (`diff-engine-be`)** | `src-tauri/src/features/diff_engine/` | `git2` Blob 全量取得、`similar` による行・単語 Diff、Split 行揃え、モジュール連続ストリーム＆ミニマップ座標算出（`get_module_diff` 実装） |
| **Worker C (`graph-ui`)** | `src/features/graph/` | 開閉式 `REPOS & REFS` 左サイドバー、縦ツリー（GitKraken 風）↔ 横ツリー（GitHub 風）SVG 描画、右コミットインスペクタ、`Open Full Diff` 遷移 |
| **Worker D (`diff-ui`)** | `src/features/diff/` | 開閉式 `MODULES` 左サイドバー、`@tanstack/react-virtual` によるカットなし全行 Split / Unified Diff、右端インタラクティブミニマップ、変更ジャンプ |

### Phase 2（AI ブリーフィング & 音声レビュー）— 3 ワーカー並列
| ワーカー | 所有ディレクトリ | 担当内容 |
| :--- | :--- | :--- |
| **Worker E (`ai-providers-be`)** | `src-tauri/src/features/ai_providers/` | `agy`（既定）/ `claude` / `codex` CLI アダプター、認証状態・利用可能モデル動的取得、`effort` マッピング、ストリーミング実行 |
| **Worker F (`briefing-voice-be`)** | `src-tauri/src/features/briefing/`, `src-tauri/src/features/voice/` | `gh` CLI 経由の Issue/PR コンテキスト取得、`Brief Me` 構造化プロンプト生成、ローカル `whisper.cpp` 音声文字起こし |
| **Worker G (`briefing-voice-ui`)** | `src/features/briefing/`, `src/features/voice/` | プロバイダ／モデル／エフォート切替ポップオーバー、`Brief Me` オーバーレイ、Diff インライン音声スレッドカード、下端フローティング音声波形バー、`Send Fix to Agent` 導線 |
| **Agent Bot 基盤 (`agent-auth-be`)** | `src-tauri/src/contracts/agent_auth.rs`, `src-tauri/src/features/agent_auth/`, `src-tauri/src/main.rs`, `src-tauri/src/invocation.rs` | 個人 GitHub App Manifest / RS256 JWT / 短期 Installation Token 自動再発行、OS キーチェーン／`0600` 鍵管理、3 大 AI CLI（`agy`・`claude`・`codex`）`PreToolUse` フック導入＆シェル誤捕捉防止パーサ、Tauri/GTK 起動前ヘッドレス `agent-auth` / `GIT_ASKPASS` 分岐、Bot 名義 Push / PR 作成 |
| **Bot UI & PR 自己ガード (`agent-bot-ui`, `briefing-pr-ui`, `graph-wt-bot-ui`)** | `src/features/agent_auth/`, `src/features/briefing/`, `src/features/graph/`, `src/features/diff/` | `AgentBotSetupModal`, `CreateBotPrModal`, `PrCompletionModal` 自己 PR 検知＆「確認済みコメントを投稿して Merge」・PR 切替リセット、Graph/WorkingTree Bot 導線、Shared Topbar レスポンシブ折返し対応 |
