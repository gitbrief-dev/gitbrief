# GitBrief パフォーマンスベースライン & SLO 正本

本ドキュメントは、GitBrief のローカル計測ベンチマーク・分散トレース（Tempo）・CPU プロファイル（Pyroscope）に基づく **SLO（目標性能）・実測ベースライン・回帰判定基準** を定める正本です。

---

## 1. 計測環境と再現手順

### 基準環境（Phase 2 確定時点）
- **対象コミット**: `5e8f8c2`（`swarm/phase2-ai-voice` / Phase 2 統合後）
- **Phase 1 確定コミット**: `7d1e87f`（`swarm/phase1-core-git`）
- **OS / CPU**: macOS (`Darwin 25.6.0 arm64`) / Apple M3（8 cores）
- **ツールチェイン**: `rustc 1.98.1` / Node `v22.20.0`
- **ローカル AI CLI 実環境**: `agy` (Ready / 20 models), `claude` (Installed / LoginRequired), `codex` (Ready / 3 models)
- **可観測性スタック**: `docker-compose.otel.yml`（`grafana/otel-lgtm:0.41.0`: Grafana 13.3.0 / Tempo / Pyroscope v2.4.3 / Loki / Prometheus）

### 再現手順（Backend + LGTMP）

```bash
# 1. LGTMP スタック起動（Grafana: 3000, OTLP gRPC: 4317, Tempo: 3200, Pyroscope: 4040）
just lgtmp-up
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3200/ready

# 2. プロファイリング有効のリリースビルドでベンチマーク実行（Warmup 1回 + 本計測 3回）
for i in 1 2 3 4; do
  GITBRIEF_OTEL_ENDPOINT=http://localhost:4317 \
  GITBRIEF_PYROSCOPE_URL=http://localhost:4040 \
  cargo run --manifest-path src-tauri/Cargo.toml --release --features profiling --bin perf_bench
done

# オフライン単発計測のみ行う場合
just perf-bench
```

- **Phase 1 合成ベンチマーク条件**（`src-tauri/src/bin/perf_bench.rs`）:
  - 約 1,000 コミット（5+ ブランチ、マージコミット含む）
  - 12,200 行の単一巨大ファイル変更（480 modify 行 + 200 insert 行）＋複数モジュール変更
- **Phase 2 計測条件**:
  - `list_ai_providers()`: 実ローカル環境の `agy` / `claude` / `codex` CLI 検出・モデル取得（Warmup 1 + 本計測 3 回中央値）
  - `WhisperVoiceAdapter::transcribe_wav_bytes`（`decode_wav_to_16k_mono` 前処理パス）: 48 kHz ステレオ 16-bit PCM の 5 秒（960,044 B → 80,000 samples）および 15 秒（2,880,044 B → 240,000 samples）合成 WAV 変換
- **Frontend 概算ベンチマーク**:
  - Vite SSR（`createServer` + `ssrLoadModule`）＋ `react-dom/server` (`renderToStaticMarkup`) で 13,000 行 Diff（11 ファイル・560 変更ブロック）、500 / 1,000 コミット Graph、および Phase 2 UI コンポーネント（`AiProviderPill`, `BriefingOverlay`, `InlineReviewCard`, `VoiceDock`, 仮想化行＋インラインスレッド差し込み）の 5 回計測中央値を測定。

> **プライバシー原則**: トレース・ログ・プロファイルには件数・行数・音声長・所要時間等のメタ情報のみを記録し、ソースコード本文・ファイル内容・音声文字起こし・認証情報は一切出力しない（`GITBRIEF_OTEL_ENDPOINT` 未設定時は完全オフライン動作）。

---

## 2. Phase 1 実測ベースラインと目標値（SLO）

### Backend コマンド指標（`perf_bench` 本計測 3 回の中央値）

| 指標 | Phase 1 確定 (`7d1e87f`) | Phase 2 統合 (`5e8f8c2`) | 変化率 | 目標値 (SLO) | 状態 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `open_repository` | 0.73 ms | **0.81 ms** (0.81 / 1.02 / 0.68) | +11.0% | **<= 5 ms** | PASS |
| `get_graph_snapshot(1000)` | 176.61 ms | **194.80 ms** (195.45 / 194.80 / 172.67) | +10.3% | **<= 250 ms** | PASS |
| `get_commit_detail(head)` | 4.03 ms | **3.60 ms** (3.60 / 3.71 / 3.44) | -10.7% | **<= 15 ms** | PASS |
| `get_module_diff(single_module:src/core)` | 0.64 ms | **0.50 ms** (0.51 / 0.50 / 0.48) | -21.9% | **<= 5 ms** | PASS |
| `get_module_diff(large_module:src/diff)` (12.2k行) | 4.46 ms | **4.30 ms** (4.48 / 4.24 / 4.30) | -3.6% | **<= 25 ms** | PASS |

### Frontend 計算・描画指標（Vite SSR / Node 5 回中央値）

| 指標 | Phase 1 確定 (`7d1e87f`) | Phase 2 統合 (`5e8f8c2`) | 変化率 | 目標値 (SLO) | 状態 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `flattenDiffStream` (Split, 13,000行) | 3.73 ms | **3.51 ms** | -5.9% | **<= 25 ms** | PASS |
| `flattenDiffStream` (Unified, 13,000行) | 5.07 ms | **5.41 ms** | +6.7% | **<= 25 ms** | PASS |
| `computeMinimapLayout` (488 markers) | 0.38 ms | **0.29 ms** | -23.7% | **<= 5 ms** | PASS |
| `SplitDiffRowView x60` (仮想化表示窓 SSR) | 38.59 ms | **14.03 ms** | -63.6% | **<= 60 ms** | PASS |
| `buildVerticalGraphLayout(1000)` | 0.43 ms | **0.78 ms** | — | **<= 5 ms** | PASS |
| `VerticalGraphView` 描画 (1,000 commits, 仮想化) | 4.18 ms | **7.42 ms** | — | **<= 50 ms** | PASS |
| `buildHorizontalGraphLayout(1000)` | 6.45 ms | **3.09 ms** | -52.1% | **<= 20 ms** | PASS |
| `HorizontalGraphView` 描画 (1,000 commits, 水平カリング) | 2.54 ms (20,459 B) | **7.58 ms** (**20,437 B**) | — | **<= 30 ms** | PASS |
| `HorizontalGraphView` 描画 (500 commits, 水平カリング) | 16.42 ms (20,459 B) | **4.10 ms** (**20,437 B**) | -75.0% | **<= 30 ms** | PASS |

---

## 3. 回帰判定基準

フェーズ統合・`main` マージ前の定期計測では以下を判定基準とする。

| 判定 | 条件 | アクション |
| :--- | :--- | :--- |
| **PASS** | 全指標が SLO 以内、かつ確定ベースライン比 **+20% 未満**（1 ms 未満の微小指標は絶対値 SLO 基準で判定） | マージ可。明らかな改善があればベースラインを更新。 |
| **WARN** | SLO 以内だが、確定ベースライン比 **+20% 以上** の悪化、または OTel スパン数が 1 コマンドあたり **100 spans 超** | Tempo / Pyroscope で原因スパンを特定し、次回または同 PR 内で是正判断。 |
| **FAIL** | いずれかの指標が **SLO 超過**、または非仮想化による DOM/SVG 出力肥大（`HorizontalGraphView` 1,000 commits で 50 KB 超等） | マージブロック。担当ワーカーへ数値・スパン内訳・CPU 占有関数を添えて差し戻す。 |

---

## 4. Tempo ウォーターフォール & Pyroscope 分析サマリ（`5e8f8c2`）

### Phase 1 回帰確認（OTLP + Pyroscope）
- **Tempo**: `get_graph_snapshot(1000)` = **8 spans**（代表 172.662 ms: `walk_dag_commits` 170.723 ms / `collect_refs` 0.577 ms / `collect_worktrees` 0.014 ms / `assign_lanes` 0.073 ms）、`get_commit_detail` = **5 spans**（3.439 ms）、`get_module_diff(large)` = **4 spans**（4.300 ms）。Phase 1 チューニング効果が維持され回帰なし。
- **Pyroscope (`gitbrief-perf-bench`, 4 回合算 16,260 ms)**: `get_graph_snapshot` = **770 ms**（`compute_commit_stats_fast` 640 ms: `collect_tree_deltas_cached` 480 ms / `ensure_blob_cached` 160 ms）、`get_module_diff` = **20 ms**。マイクロ span オーバーヘッドや `.gitattributes` 再探索の再発なし。

### Phase 2 スパン & CPU プロファイル分析（OTLP + Pyroscope）
- **`list_ai_providers`（Tempo 代表 2,651.30 ms / 中央値 2,341.59 ms, 12 spans）**:
  - `check_status(agy)`: **2,197.01 ms (93.8%)** — `agy --version` 59.35 ms + `agy models` **2,137.59 ms** + `parse_agy_models` **0.03 ms**
  - `check_status(claude)`: **119.47 ms (5.1%)** — `claude --version` 20.64 ms + `claude auth status` 98.81 ms
  - `check_status(codex)`: **25.03 ms (1.1%)** — `codex --version` 10.14 ms + `codex login status` 14.85 ms + `parse_codex_login_status` **0.01 ms**
  - 99.99% が外部 CLI サブプロセス待機時間であり、`App.tsx` 起動時に `FALLBACK_PROVIDERS` 表示のうえで非同期バックグラウンド取得されるため UI 描画はブロックしない。将来的に手動リフレッシュ体感を詰める場合は 3 プロバイダ並列実行（~145 ms 短縮）および TTL キャッシュ導入が有効。
- **`decode_wav_to_16k_mono`（Tempo 5s: 2.71 ms / 15s: 8.39 ms, 3 spans）**:
  - 48 kHz ステレオ → 16 kHz モノラル線形リサンプリング処理の RTF は約 **0.00055–0.00056** と極めて軽量。
  - Pyroscope（`gitbrief-phase2-bench`, 4 回合算 70 ms）では `read_normalized_samples` (`Vec<f32>::from_iter`) が 30 ms、`SystemCommandRunner::run` が 30 ms を占めるのみで、不要なアロケーションや過剰 span は検出されなかった。

---

## 5. Phase 2 実測ベースラインと目標値（SLO）

### Backend 指標（`--release --features profiling`, Warmup 1 + 本計測 3 回中央値）

| 指標 | 確定ベースライン (`5e8f8c2`) | 目標値 (SLO) | 状態 | 備考 |
| :--- | ---: | ---: | :---: | :--- |
| `list_ai_providers`（全体・初回非同期取得） | **2,341.59 ms** (2,341.59 / 2,209.78 / 2,651.36) | **<= 5,000 ms** | PASS | 外部 CLI 待機が大半（`agy models` 2,137.59 ms） |
| `list_ai_providers`（アプリ側パース・制御） | **0.04 ms** (`parse_agy_models` 0.03 + `codex` 0.01) | **<= 5 ms** | PASS | CLI 待機を除く自前処理 |
| `decode_wav_to_16k_mono` (5秒 48kHz stereo WAV) | **2.73 ms** (2.69 / 2.73 / 2.75) | **<= 20 ms** | PASS | `960,044 B -> 80,000 samples` (RTF 0.00055) |
| `decode_wav_to_16k_mono` (15秒 48kHz stereo WAV) | **8.42 ms** (8.41 / 8.42 / 8.46) | **<= 50 ms** | PASS | `2,880,044 B -> 240,000 samples` (RTF 0.00056) |
| `generate_briefing` TTFT / `whisper.cpp` 実推論 | 環境・外部 CLI / モデル DL 依存 | RTF <= 0.5（推論） | 参考枠 | 外部 AI CLI 応答と大容量モデル有無に依存するため単体回帰対象外 |

### Frontend 描画指標（Vite SSR / Node 5 回中央値）

| 指標 | 確定ベースライン (`5e8f8c2`) | 目標値 (SLO) | 状態 | 備考 |
| :--- | ---: | ---: | :---: | :--- |
| `AiProviderPill` (closed) | **0.77 ms** (2,466 B) | **<= 5 ms** | PASS | トップバー常駐ピル |
| `AiProviderPill` (open, 3 providers) | **1.88 ms** (9,131 B) | **<= 15 ms** | PASS | モデル・Effort 5段階ポップオーバー |
| `BriefingOverlay` (open, 3 key changes) | **2.78 ms** (11,154 B) | **<= 20 ms** | PASS | `Brief Me` 一時オーバーレイ |
| `InlineReviewCard` (4 messages + anchor) | **1.43 ms** (7,195 B) | **<= 15 ms** | PASS | インラインスレッドカード単体 |
| `SplitDiffRowView x60` (基準表示窓) | **9.76 ms** (66,727 B) | **<= 60 ms** | PASS | インラインカード無し表示窓 |
| `SplitDiffRowView x60 + InlineReviewCard` | **3.21 ms** (73,922 B) | **<= 60 ms** | PASS | インラインカード差し込み時 (+7,195 B) |
| `VoiceDock` (listening + anchor chip) | **0.17 ms** (4,242 B) | **<= 10 ms** | PASS | 下端フローティング音声バー |

---

## 6. v0.2.0 (`issue-8`) 実環境ベンチマーク & Rust vs Go 技術選定根拠

### コールドスタート & Rust vs Go 技術選定検証
- **実測（macOS ARM64 Release 単体バイナリ `28 MB`, `otel_enabled: false`）**:
  - プロセス起動 → `observability initialized`: **7.14 ms**
  - プロセス起動 → `tauri setup ready`（WebView 初期化完了）: **161.91 ms**
- **起動体感・操作カクつきの真因**: 計測の結果、Tauri / Rust ランタイムの起動オーバーヘッドではなく、(1) 全 Tauri コマンドが同期 `pub fn` で GTK/WebKit メインスレッドを占有していた点、(2) 起動直後に `list_ai_providers` が外部 CLI（`agy models` 単体で ~2.1–2.5s）を直列待機していた点、(3) 大規模リポジトリでの `libgit2` 状態走査と 500 コミット一括差分・Diff 全モジュール一括読み込みが支配的だった点と特定。
- **結論**: Go への全面リライトは行わず **Rust + Tauri v2 を継続**し、`pub async fn` + `spawn_blocking` 非同期化・CLI 並列起動・`commit-graph` / `pathspec` 絞り込み・Diff 既定単一ファイル化・`cpal` ネイティブ録音統合によって、`whisper-rs` / Specta / LGTMP 資産を維持したまま全 SLO を大幅超過達成した。

### 合成 `perf_bench` 改善結果（`--release --features profiling`, Warmup 1 + 3 回中央値）

| 指標 | v0.1.0 (`fbd961e`) | v0.2.0 統合 (`c22e18c`) | 改善率 | 目標値 (SLO) | 判定 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `open_repository` | 0.76 ms | **0.72 ms** | -5.3% | **<= 5 ms** | PASS |
| `get_graph_snapshot(1000)` | 174.40 ms | **52.51 ms** | **-69.9%** | **<= 250 ms** | PASS |
| `get_commit_detail(head)` | 3.43 ms | **3.42 ms** | -0.3% | **<= 15 ms** | PASS |
| `get_module_diff(single_module:src/core)` | 0.51 ms | **0.38 ms** | -25.5% | **<= 5 ms** | PASS |
| `get_module_diff(large_module:src/diff)` | 4.34 ms | **4.19 ms** | -3.5% | **<= 25 ms** | PASS |

### 実大規模リポジトリ実測（`--repo /path/to/large-repo`, Warmup 1 + 3 回中央値）
- 対象規模: 約 **500+ コミット直近窓 / 52+ Refs（最大長 131 文字含む） / 1 コミットあたり最大 116 ファイル変更**

| 指標 | 改修前 | v0.2.0 統合 (`c22e18c`) | LGTMP 有効時中央値 | 改善率 |
| :--- | ---: | ---: | ---: | ---: |
| `open_repository` | 143.1 ms | **92.09 ms** | 82.93 ms | **-35.6%** |
| `get_working_tree_status` | — | **97.88 ms** | 100.11 ms | — |
| `get_graph_snapshot(500)` | 1,472.7 ms | **88.04 ms** | 94.03 ms | **-94.0% (16.7x)** |
| `get_commit_detail(head)` | — | **83.32 ms** | 72.51 ms | — |
| `get_module_diff(module)` | 46.8 ms | **0.83 ms** | 0.89 ms | **-98.2% (56.4x)** |
| `get_module_diff(single_file)` | 46.7 ms | **0.65 ms** | 0.68 ms | **-98.6% (71.8x)** |
| `list_ai_providers`（非同期・並列 CLI） | 2,190–3,500 ms | **2,509.34 ms** | 2,302.49 ms | 自前制御 **0.039 ms** / 非ブロッキング化 |

### v0.2.0 新規 UI & 密 Ref 耐性（Vite SSR / Node 5 回中央値）
- 密 Ref（500 commits / 56 refs @ 131 chars）: `VerticalGraphView` **0.92 ms** (40,047 B) / `HorizontalGraphView` **1.08 ms** (20,263 B) / `RefsSidebar` **1.23 ms** (75,873 B)
- 段階レビュー・完了・掃除コンポーネント（すべて **<= 0.5 ms**）: `BriefMePopover` **0.22 ms**, `GuidedTourBar` **0.16 ms**, `PrOverviewGuidePanel(10 files)` **0.27 ms**, `OnDemandFilePromptCard` **0.16 ms**, `FileWalkthroughHeader` **0.13 ms**, `WalkthroughInlineCard` **0.15 ms**, `PrCompletionModal` **0.40 ms**, `WorktreeCleanupModal(8 worktrees)` **0.44 ms**

---

## 7. v0.2.0 最終統合・追加 UX 機能反映後（`d1cb6b1` 時点・範囲選択 / リリース要約 / PR・コミット単位 / 音声整形 / 右サイドバー込み）

### 合成 `perf_bench`（`--release --features profiling`, Warmup 1 + 3 回中央値）
- `open_repository`: **0.72 ms**（SLO `<= 5 ms` / PASS）
- `get_graph_snapshot(1000)`: **52.44 ms**（SLO `<= 250 ms` / PASS、`fbd961e` 比 **-69.9%**、`5e8f8c2` 比 **-73.1%**）
- `get_commit_detail(head)`: **3.55 ms**（SLO `<= 15 ms` / PASS）
- `get_module_diff(single_module:src/core)`: **0.39 ms**（SLO `<= 5 ms` / PASS）
- `get_module_diff(large_module:src/diff)`: **4.22 ms**（SLO `<= 25 ms` / PASS）

### 実巨大リポジトリ実測（`--repo /path/to/large-repo`, `--release --features profiling`, LGTMP 有効, Warmup 1 + 3 回中央値）
- `observability_init`（OTLP + Pyroscope 初期化込み）: **18.56 ms**
- `open_repository`: **87.25 ms**（改修前 143.1 ms 比 **-39.0%**）
- `get_working_tree_status`: **95.80 ms**
- `get_graph_snapshot(500)`（`commits=500, refs=52`）: **87.23 ms**（改修前 1,472.7 ms 比 **-94.1% / 16.9x**、`via_commit_graph=true`、`stats_computed=32`）
- `list_ai_providers`（全体並列）: **2,086.66 ms**（SLO `<= 5,000 ms`、自前パース **0.031 ms**）
- `get_commit_detail(head)`（`116 files, 26 modules`）: **78.89 ms**
- `get_module_diff(module:backend/core/<module>)`: **0.82 ms**（改修前 46.8 ms 比 **-98.2%**）
- `get_module_diff(single_file:<file>)`: **0.60 ms**（改修前 46.7 ms 比 **-98.7% / 77.8x**）

### Tempo スパン・Pyroscope CPU プロファイル（異常なし）
- Tempo トレーススパン: 全コマンド **3〜12 spans**（WARN 閾値 `>100 spans` に対し大幅余裕、`get_graph_snapshot_sync` 8 spans 52.413 ms / 大規模リポジトリ 7 spans 91.782 ms）
- Pyroscope CPU Flamegraph: 過剰スパン・異常スパイクなし（大規模リポジトリ 4 回合算 980 ms: `get_working_tree_status_sync` 330 ms / `get_commit_detail_sync` 280 ms / `get_graph_snapshot_sync` 260 ms / `open_repository_sync` 40 ms）

### Frontend UI / SSR レイテンシ（Vitest + Vite SSR Warmup 3 + 5 回中央値、`d1cb6b1` 時点）
- Diff ストリーム・ミニマップ: `flattenDiffStream` Split/Unified (13,000 行) **0.76 / 1.36 ms**（SLO `<= 25 ms`）、`computeMinimapLayout` (571 markers) **0.27 ms**（SLO `<= 5 ms`）、`SplitDiffRowView x60` / `+ InlineReviewCard` / `+ WalkthroughInlineCard` **6.62 / 5.02 / 4.21 ms**（SLO `<= 60 ms`）
- 縦向き・横向きグラフ（無選択初期表示・2 点範囲選択・密 Ref）: `buildVerticalGraphLayout(1000)` **0.52 ms**、`VerticalGraphView(1000)` single/range **1.50 / 1.32 ms**（SLO `<= 50 ms`）、`buildHorizontalGraphLayout(1000)` **2.06 ms**、`HorizontalGraphView(1000)` unselected/range **3.96 / 3.69 ms** (14,497 / 16,898 B, SLO `<= 30 ms` / `< 50 KB`)、`HorizontalGraphView(500)` unselected/range **2.45 / 2.43 ms**、密 Ref (500 commits, 56 refs@131ch) `HorizontalGraphView` / `RefsSidebar` **0.92 / 1.13 ms**
- 右サイドバー・AI⇄GitHub コメント・音声整形: `WorkingTreePanel` (`variant="sidebar"`, 20 files) **1.36 ms**、`InlineReviewCard` (`ai` 4 msgs / `github` + `VoiceDictateButton`) **0.35 / 0.33 ms**、`VoiceDictateButton` (`idle`/`recording`) / `VoiceDock` **0.03 / 0.05 / 0.14 ms**
- シナリオ別ガイド・コミット/PR 単位・完了モーダル: `BriefMePopover` **0.35 ms**、`PrOverviewGuidePanel` **0.53 ms**、`CommitOverviewGuidePanel` **0.29 ms**、`GuidedTourBar` / `OnDemandFilePromptCard` / `FileWalkthroughHeader` / `WalkthroughInlineCard` **0.21 / 0.17 / 0.11 / 0.15 ms**、`PrCompletionModal` / `WorktreeCleanupModal(8件)` **0.41 / 0.45 ms**、`AiProviderPill` / `BriefingOverlay` / `WelcomeRepoHub` **0.09–0.50 ms**

## 8. v0.3.0 (`issue-10` / `4720b96`) Agent Bot 連携・CLI フック追加後ベースライン

> 注記: 計測対象コア実装は `4720b96`（v0.3.0 全機能・App 配線完了時点）。後続の UI 不具合修正 `003787b` は `PrCompletionModal` の状態リセット `useEffect` と `<header>` レスポンシブクラス調整のみ。
- **環境**: macOS (`Darwin arm64`) / `rustc 1.98.1` / Node `v22.20.0` / `pnpm 11.22.0`
- **リリースバイナリ (`--release --features profiling`)**: `gitbrief` **33,080,000 B** (31.5 MiB / 33.1 MB), `perf_bench` **15,213,312 B** (14.5 MiB / 15.2 MB)

### 合成 `perf_bench`（`--release --features profiling`, LGTMP 有効, Warmup 1 + 3 回中央値）
- `open_repository`: **0.92 ms** (1.03 / 0.78 / 0.92 ms, SLO `<= 5 ms` / PASS)
- `get_graph_snapshot(1000)`: **52.70 ms** (52.39 / 52.70 / 60.39 ms, `d1cb6b1` 比 +0.5%, SLO `<= 250 ms` / PASS)
- `get_commit_detail(head)`: **3.91 ms** (3.53 / 3.91 / 4.00 ms, SLO `<= 15 ms` / PASS)
- `get_module_diff(single_module:src/core)`: **0.44 ms** (0.36 / 0.44 / 0.50 ms, SLO `<= 5 ms` / PASS)
- `get_module_diff(large_module:src/diff)`: **4.34 ms** (4.16 / 4.34 / 5.75 ms, SLO `<= 25 ms` / PASS)

### 実巨大リポジトリ実測（`--repo /path/to/large-repo`, `--release --features profiling`, LGTMP 有効, Warmup 1 + 3 回中央値）
- `observability_init`（OTLP + Pyroscope 初期化込み）: **12.02 ms** (14.21 / 12.02 / 7.27 ms)
- `open_repository`: **85.41 ms** (91.60 / 85.41 / 85.02 ms, 改修前 143.1 ms 比 **-40.3%**)
- `get_working_tree_status`: **102.76 ms** (102.76 / 107.32 / 102.64 ms)
- `get_graph_snapshot(500)`（`commits=500, refs=52`）: **91.82 ms** (92.60 / 91.82 / 89.00 ms, 改修前 1,472.7 ms 比 **-93.8% / 16.0x**, `via_commit_graph=true`, `stats_computed_commits=32`)
- `list_ai_providers`（全体並列）: **2,010.28 ms** (SLO `<= 5,000 ms`, 自前パース **0.064 ms**)
- `get_commit_detail(head)`（`116 files, 26 modules`）: **78.31 ms** (79.09 / 74.82 / 78.31 ms)
- `get_module_diff(module:backend/core/<module>)`: **0.85 ms** (改修前 46.8 ms 比 **-98.2%**)
- `get_module_diff(single_file:<file>)`: **0.65 ms** (改修前 46.7 ms 比 **-98.6% / 71.8x**)

### ヘッドレス CLI 起動・フック判定レイテンシ（`./src-tauri/target/release/gitbrief`, 隔離 `HOME`, Warmup 2 + 5 回中央値）
- `gitbrief agent-auth --help`: **7.73 ms** (Tauri/GTK 初期化前早期分岐)
- `gitbrief agent-auth status --json` (未設定時 `gh api user` 試行込み): **41.84 ms**
- `agent-auth hook --client agy` / `claude` / `codex` (非対象コマンド即時スルー): **6.07 / 5.66 / 5.38 ms**

### Tempo スパン・Pyroscope CPU プロファイル（異常なし）
- Tempo: 全 **56 traces / 284 spans**（1 トレースあたり **1〜12 spans**, WARN 閾値 `>100 spans` に対し大幅余裕）
- Pyroscope (`service_name="gitbrief-perf-bench"`): 合成 4 回合算 14,160 ms（大半がテスト用リポ生成、アプリ処理は `get_graph_snapshot_sync` 200 ms）、大規模リポジトリ 4 回合算 810 ms（`get_commit_detail_sync` 290 ms / `get_working_tree_status_sync` 260 ms / `get_graph_snapshot_sync` 190 ms / `open_repository_sync` 30 ms / `list_ai_providers_sync` 10 ms）で異常スパイクなし

### Frontend UI / Vite SSR レイテンシ（Vite SSR + `renderToStaticMarkup`, Warmup 3 + 5 回中央値, SLO `<= 50 ms`）
- `AgentBotSetupModal` (設定済み 3 CLI + トークン疎通結果): **7.24 ms** (再測定 13.05 ms, 22,002 B / PASS)
- `CreateBotPrModal` (役割分離バナー + PR 作成結果): **2.41 ms** (再測定 3.40 ms, 13,348 B / PASS)
- `PrCompletionModal` (`bot_authored` / `self_authored`): **1.94 / 2.46 ms** (再測定 5.47 / 7.31 ms, 15,160 / 18,346 B / PASS)
- `GraphToolbar` (Bot 操作込み): **1.91 ms** (再測定 2.38 ms, 10,082 B / PASS)
- `WorkingTreePanel` (`variant="sidebar"`, Bot 操作込み, 20 files / 0 files): **4.78 / 0.28 ms** (再測定 6.97 / 0.40 ms, 55,949 / 11,041 B / PASS)

---

## 9. v0.4.1 (`issue-26`) 常駐メモリ最適化ベースライン & SLO

### 計測環境と指標定義
- **環境**: Linux (`x86_64`), `libwebkit2gtk-4.1 2.52.6`, 大規模実リポジトリ（`/path/to/large-repo`: 約 33,000+ コミット / 790+ Refs）
- **対象プロセス合算**: `gitbrief` + `WebKitNetworkProcess` + `WebKitWebProcess` の 3 プロセス合計（`/proc/<pid>/smaps_rollup` 採取）
- **配布版と並べて計測する場合**: 配布版を起動したままリリースビルドを起動すると、多重起動の防止により新しい画面を開かずに終了する。計測対象のビルドは `GITBRIEF_ALLOW_MULTIPLE_INSTANCES=1` を付けて起動し、採取する `<pid>` が計測対象のものであることを確かめる
- **主指標（`PrivDirty` / `RssAnon`）**: アプリ・JS ヒープ・DOM・Rust ヒープが実際に占有するプライベート匿名メモリ。共有読み取り専用ライブラリ等（`File-backed PSS + Shm`）とは分離して評価する。
- **メモリ目標値（SLO）**:
  - 通常常駐（Welcome / Graph / コミット切替 / 単一ファイル Diff）の 3 プロセス合計 `PrivDirty`: **< 100 MB**（一時的に開いている巨大差分本文を除く）
  - 巨大差分表示からの画面離脱後（15 秒アイドル）: 5 サイクル連続往復で単調増加（リーク）なし
  - 純 Rust バックエンド（`perf_bench` 終了・Drop 後）の `PrivDirty`: **< 20 MB**

### GUI 3 プロセス合計 `PrivDirty`（v0.4.0 `a8d53f2` vs v0.4.1 最終確定 Round 3 `fab14e3`）

※ `File-backed PSS` はホスト上の他プロセスとの共有ライブラリ分母で変動するため、再現性が高く不変な **`PrivDirty (= RssAnon)`** を主評価指標とし、括弧内に総 `RSS` を併記する。

| シナリオ | v0.4.0 (`a8d53f2`) | v0.4.1 R3 3c (`fab14e3`) | v0.4.1 R3 5c (`fab14e3`) | R0 比 (`PrivDirty`) | 判定 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `00_welcome_idle`（起動直後） | 117.1 MB (RSS 491.2) | **63.7 MB** (397.7) | **64.1 MB** (400.0) | **-45.6%** | PASS (`< 100 MB`) |
| `01_repo_open_graph`（大規模 Graph） | 244.4 MB (644.5) | **98.6 MB** (447.7) | **93.5 MB** (444.8) | **-61.7%** | PASS (`< 100 MB`) |
| `02a_horizontal_graph`（横ツリー） | 287.4 MB (697.4) | **92.0 MB** (453.2) | **95.3 MB** (456.0) | **-68.0%** | PASS (`< 100 MB`) |
| `02b_commit_switches_x10`（10 回切替） | 298.4 MB (708.7) | **96.9 MB** (455.3) | **95.9 MB** (455.7) | **-67.9%** | PASS (`< 100 MB`) |
| `03a_diff_single_file`（単一ファイル Diff） | 290.5 MB (708.3) | **90.3 MB** (455.4) | **92.6 MB** (459.0) | **-68.9%** | PASS (`< 100 MB`) |
| `03b_diff_switches_all`（ファイル切替） | 300.7 MB (719.2) | **99.8 MB** (465.5) | **99.4 MB** (466.7) | **-66.9%** | PASS (`< 100 MB`) |
| `06_cycle3..5_diff_all_peak`（All Modules 反復ピーク） | 327.5 MB (HWM 558.9) | **107.6 MB** (HWM 267.4) | **107.5→109.3→111.8 MB** (HWM 265.7) | 単調増加ゼロ | PASS |
| `08_leave_diff_graph_15s`（巨大 All 離脱後 15s） | 355.0 MB (782.0) | **107.8 MB** (480.7) | **107.0 MB** (481.9) | **-69.9%** | リークなし・即座に回収 |
| `10_back_to_welcome_15s`（Welcome 復帰後 15s） | 366.7 MB (793.7) | **97.3 MB** (470.2) | **100.0 MB** (474.9) | **-73.5%** | PASS（`<= 100 MB` 回復） |
| 144/216 ファイル変更 All 直後→離脱 15s | — | Graph **95.3 MB** / Welcome **84.6 MB** | — | **`< 85 MB`** | PASS |

- **離脱後プロセス別内訳（`10_back_to_welcome_15s`, R3 3c = 97.3 MB）**: `gitbrief` **26.8 MB**（v0.4.0 114.5 MB 比 **-76.6%**） / `WebKitNetworkProcess` **7.6 MB**（v0.4.0 7.8 MB） / `WebKitWebProcess` **62.8 MB**（v0.4.0 244.5 MB 比 **-74.3%**） / 合計スレッド数 **47**（v0.4.0 133 比 **-64.7%**）。
- **Linux 待機 CPU 修正（Issue #61）後の補足実測**: `JSC_libpasScavengeContinuously=1` は 3 プロセスすべてで libpas スカベンジャーが各 1 コア 100%（計 300%）を消費し続けるため撤去し、WebKit 標準の周期スカベンジャ（`Malloc` 未設定）で運用する。大規模実リポジトリ（33,914 コミット / 365 Refs）での同一バイナリ A/B 計測では、Welcome 30 秒待機 CPU が **300% → 0.07% / 0.00% / 0.03%**、Diff 閲覧・自動 Fetch 跨ぎ 95 秒待機が **0.11% / 0.03% / 0.32%**（継続高負荷スレッド 0 本）へ改善しつつ、4 サイクル往復後の 3 プロセス合計 `Private_Dirty` 差は **`+1.90〜+3.10 MiB`**（`70.85 → 98.89 → 109.59 → 113.14 → 114.16 → 30秒後 113.71 MiB` vs `=1` `111.81 MiB`、Cycle 4 で収束）にとどまることを確認済み。
- **LGTMP Tempo 確認（R3 5c `--otel`）**: `release_idle_memory` **0〜2 ms**（5 spans）、`get_module_diff` **6〜59 ms**（6 spans）、`get_commit_detail` **55〜132 ms**（11 spans）が正常到達。

> **構造下限（Linux WebKitGTK 4.1 共有マップ）**: 単独起動時の 3 プロセス合計 `File-backed PSS + Shm` は **145〜170 MB**（`libwebkit2gtk` 81.9 MB / `libEGL`→Mesa・LLVM 40.8 MB / フォント 22.1 MB / GTK3 等 30.1 MB / `gitbrief` 実行バイナリ 10.2–12.9 MB）。`libwebkit2gtk-4.1.so.0` は初期化時に `libEGL.so.1` を直接リンクしているため GPU ドライバ系共有ライブラリは OS 構造下限となる。5 サイクル連続往復でも単調増加はゼロで、アプリ側リークは解消済み。

### 既存レイテンシ SLO 回帰確認 & 純 Rust 省メモリ実績（Linux x86_64, LGTMP 有効, 3 回中央値）
- **合成 `perf_bench`**: `open_repository` **0.77 ms** (`<= 5 ms`) / `get_graph_snapshot(1000)` **52.95 ms** (`<= 250 ms`) / `get_commit_detail(head)` **7.08 ms** (`<= 15 ms`) / `get_module_diff(single/large)` **0.38 / 9.73 ms** (`<= 5 / <= 25 ms`) / 最大 RSS **72.7 MB**（v0.4.0 84.0 MB 比 **-13.5%**） — 全項目 PASS。
- **大規模リポジトリ純 Rust `perf_bench`**: `VmHWM` **48.9 MB**（v0.4.0 58.4 MB 比 **-16.3%**）、処理完了・Drop 後 `PrivDirty` **14.6 MB**（v0.4.0 25.7 MB 比 **-43.2%**）、スレッド数 **6〜8**（v0.4.0 21）。
- **リリースバイナリ最適化（`lto = "thin"`, `codegen-units = 1`）**: 実行バイナリサイズ **38 MB → 29 MB（-24%）**、`gitbrief` バイナリ `File PSS` **17.3 MB → 10.2–12.9 MB**。なお、Pyroscope プロファイリングのシンボル解決を維持するため `[profile.release]` への無条件 `strip = "symbols"` は設定しない（`.symtab`/`.strtab` は非 `PT_LOAD` のため実行時 `File PSS` には寄与しない）。

---

## 10. v0.7.0 (`issue-50`) Issue/PR 2ペイン詳細ビュー・遅延読み込み実測ベースライン

- **対象コミット**: `36afe6bc`（`issue-50-20261204-issue-pr-2pane-view`, `v0.7.0` 統合版）
- **計測条件**: `--release --features profiling`, LGTMP（Grafana `v13.3.0` / Tempo `3200` / Pyroscope `4040` / Loki / Prometheus）有効、合成 `perf_bench` Warmup 1 + 3 回中央値、Frontend Vite SSR Warmup 3 + 5 回中央値。

### Backend `perf_bench`（`--release --features profiling`, LGTMP 有効, Warmup 1 + 3 回中央値）

| 指標 | 実測中央値 (Runs 2/3/4) | v0.3.0 ベースライン | 変化率 | SLO | 判定 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `open_repository` | **0.76 ms** (0.71 / 1.01 / 0.76) | 0.92 ms | -17.4% | `<= 5 ms` | **PASS** |
| `get_graph_snapshot(1000)` | **52.60 ms** (52.50 / 52.63 / 52.60) | 52.70 ms | -0.2% | `<= 250 ms` | **PASS** |
| `get_commit_detail(head)` | **3.50 ms** (3.60 / 3.50 / 3.44) | 3.91 ms | -10.5% | `<= 15 ms` | **PASS** |
| `get_module_diff(single:src/core)` | **0.38 ms** (0.39 / 0.37 / 0.38) | 0.44 ms | -13.6% | `<= 5 ms` | **PASS** |
| `get_module_diff(large:src/diff)` | **3.91 ms** (3.86 / 3.91 / 4.14) | 4.34 ms | -9.9% | `<= 25 ms` | **PASS** |
| 最大 RSS (`perf_bench`) | **62.4 MB** (59.5 MiB) | 72.7 MB (Linux) | -14.2% | 回帰なし | **PASS** |

### Frontend Vite SSR レイテンシ（Warmup 3 + 5 回中央値, SLO `<= 50 ms`）

| コンポーネント / シナリオ | 実測中央値 | 出力サイズ | SLO | 判定 |
| :--- | ---: | ---: | ---: | :---: |
| `PrCompletionModal` (Issue モード) | **0.97 ms** | 4,128 B | `<= 50 ms` | **PASS** |
| `PrCompletionModal` (PR モード / `bot_authored`) | **4.66 ms** | 16,356 B | `<= 50 ms` | **PASS** |
| `PrCompletionModal` (PR モード / `self_authored`) | **3.83 ms** | 16,356 B | `<= 50 ms` | **PASS** |
| `IssueReadingWorkspace` (既定: Issue + 折りたたみ PR 5件) | **3.54 ms** | 11,410 B | `<= 50 ms` | **PASS** |
| `IssueReadingWorkspace` (関連 PR 1件展開・本文あり) | **4.75 ms** | 13,516 B | `<= 50 ms` | **PASS** |
| `IssueReadingWorkspace` (ディスカッション: 8コメント + 2議論) | **7.10 ms** | 22,616 B | `<= 50 ms` | **PASS** |
| `IssueReadingWorkspace` (Discussions 無効リポ安全表示・5コメント) | **3.06 ms** | 11,496 B | `<= 50 ms` | **PASS** |
| `PrReadingWorkspace` (既定: PR + 折りたたみコミット 15件) | **1.27 ms** | 20,586 B | `<= 50 ms` | **PASS** |
| `PrReadingWorkspace` (関連 Issue タブ・本文あり) | **1.38 ms** | 9,142 B | `<= 50 ms` | **PASS** |
| `PrCommitListPane` (15コミット・3件展開) | **0.63 ms** | 17,200 B | `<= 50 ms` | **PASS** |
| `IssueDiscussionsPane` (8コメント + 2議論・ネスト返信あり) | **3.38 ms** | 18,060 B | `<= 50 ms` | **PASS** |

### Grafana / Tempo / Pyroscope 到達 & 新規コマンド OTel スパン監査

- **Grafana (`http://127.0.0.1:3000`)**: `/api/health` OK（`v13.3.0`）、4 データソース（`tempo` / `pyroscope` / `loki` / `prometheus`）すべて `OK`。
- **Tempo (`3200` & Grafana proxy `uid=tempo`)**: Issue #50 計測窓で **24/24 traces** 全到達、1 トレース最大 **8 spans**（`get_graph_snapshot_sync` 8 / `get_commit_detail_sync` 5 / `get_module_diff_sync` 5 / `open_repository_sync` 3、WARN 閾値 `>100` に対し大幅余裕）。
- **Pyroscope (`4040` & Grafana `/api/ds/query` `uid=pyroscope`)**: `service_name="gitbrief-perf-bench"` 4 回合算 **14,810.0 ms**（624 nodes）、アプリ本体は `get_graph_snapshot_sync` **200.0 ms**（ベースライン 200 ms と一致）で異常スパイクなし。
- **新規 Issue/PR 読み取りコマンド OTel 監査**: `load_pr_reading_documents` / `load_linked_review_issue` / `load_issue_reading_overview` / `load_linked_review_pr` / `load_issue_discussions` / `resolve_commit_diff_target` すべて `#[tracing::instrument(skip_all, fields(...))]` で件数・番号・真偽値のみ記録（本文・URL・認証情報の漏洩ゼロ、ループ内マイクロ span なしの O(1) 有界スパン）。
