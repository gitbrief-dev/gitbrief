# GitBrief パフォーマンスベースライン & SLO 正本

本ドキュメントは、GitBrief のローカル計測ベンチマーク・分散トレース（Tempo）・CPU プロファイル（Pyroscope）に基づく **SLO（目標性能）・実測ベースライン・回帰判定基準** を定める正本です。

---

## 1. 計測環境と再現手順

### 基準環境（Phase 1 確定時点）
- **対象コミット**: `7d1e87f`（`swarm/phase1-core-git` / Phase 1 統合・チューニング後）
- **OS / CPU**: macOS (`Darwin 25.6.0 arm64`) / Apple M3（8 cores）
- **ツールチェイン**: `rustc 1.98.1` / Node `v22.20.0`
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

- **合成ベンチマーク条件**（`src-tauri/src/bin/perf_bench.rs`）:
  - 約 1,000 コミット（5+ ブランチ、マージコミット含む）
  - 12,200 行の単一巨大ファイル変更（480 modify 行 + 200 insert 行）＋複数モジュール変更
- **Frontend 概算ベンチマーク**:
  - Vite SSR（`createServer` + `ssrLoadModule`）＋ `react-dom/server` (`renderToStaticMarkup`) で 13,000 行 Diff（11 ファイル・560 変更ブロック）および 500 / 1,000 コミット Graph のレイアウト計算・描画出力サイズ・所要時間（5 回計測中央値）を測定。

> **プライバシー原則**: トレース・ログ・プロファイルには件数・行数・所要時間等のメタ情報のみを記録し、ソースコード本文・ファイル内容・音声文字起こし・認証情報は一切出力しない（`GITBRIEF_OTEL_ENDPOINT` 未設定時は完全オフライン動作）。

---

## 2. Phase 1 実測ベースラインと目標値（SLO）

### Backend コマンド指標（`perf_bench` 本計測 3 回の中央値）

| 指標 | チューニング前 (`fff9f46`) | 確定ベースライン (`7d1e87f`) | 改善率 | 目標値 (SLO) | 状態 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `open_repository` | 0.95 ms | **0.73 ms** (0.70 / 1.10 / 0.73) | -23.2% | **<= 5 ms** | PASS |
| `get_graph_snapshot(1000)` | 269.41 ms | **176.61 ms** (176.61 / 219.06 / 175.71) | -34.4% | **<= 250 ms** | PASS |
| `get_commit_detail(head)` | 9.64 ms | **4.03 ms** (3.67 / 4.03 / 4.13) | -58.2% | **<= 15 ms** | PASS |
| `get_module_diff(single_module:src/core)` | 0.60 ms | **0.64 ms** (0.49 / 0.64 / 0.65) | +6.7% | **<= 5 ms** | PASS |
| `get_module_diff(large_module:src/diff)` (12.2k行) | 5.26 ms | **4.46 ms** (4.19 / 4.56 / 4.46) | -15.2% | **<= 25 ms** | PASS |

### Frontend 計算・描画指標（Vite SSR / Node 5 回中央値）

| 指標 | チューニング前 (`fff9f46`) | 確定ベースライン (`7d1e87f`) | 改善率 | 目標値 (SLO) | 状態 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `flattenDiffStream` (Split, 13,000行) | 7.56 ms | **3.73 ms** | -50.7% | **<= 25 ms** | PASS |
| `flattenDiffStream` (Unified, 13,000行) | 8.71 ms | **5.07 ms** | -41.8% | **<= 25 ms** | PASS |
| `computeMinimapLayout` (488 markers) | 0.32 ms | **0.38 ms** | — | **<= 5 ms** | PASS |
| `SplitDiffRowView x60` (仮想化表示窓 SSR) | 55.27 ms | **38.59 ms** | -30.2% | **<= 60 ms** | PASS |
| `buildVerticalGraphLayout(1000)` | 1.67 ms | **0.43 ms** | -74.3% | **<= 5 ms** | PASS |
| `VerticalGraphView` 描画 (1,000 commits, 仮想化) | 20.49 ms | **4.18 ms** | -79.6% | **<= 50 ms** | PASS |
| `buildHorizontalGraphLayout(1000)` | 2.10 ms | **6.45 ms** | — | **<= 20 ms** | PASS |
| `HorizontalGraphView` 描画 (1,000 commits, 水平カリング) | 131.73 ms (591,600 B) | **2.54 ms** (**20,459 B**) | **-98.1% (-96.5% B)** | **<= 30 ms** | PASS |
| `HorizontalGraphView` 描画 (500 commits, 水平カリング) | 75.37 ms (299,679 B) | **16.42 ms** (**20,459 B**) | **-78.2% (-93.2% B)** | **<= 30 ms** | PASS |

> 注: `buildHorizontalGraphLayout(1000)` の 2.10 ms → 6.45 ms は `MinHeap` + 日時目盛り補完 + エッジ `minX`/`maxX` 計算の追加および計測揺らぎによるもので、合計描画コスト（レイアウト＋DOM/SVG生成）は **133.83 ms → 8.99 ms** へ大幅改善しています。

---

## 3. 回帰判定基準

フェーズ統合・`main` マージ前の定期計測では以下を判定基準とする。

| 判定 | 条件 | アクション |
| :--- | :--- | :--- |
| **PASS** | 全指標が SLO 以内、かつ確定ベースライン比 **+20% 未満** | マージ可。明らかな改善があればベースラインを更新。 |
| **WARN** | SLO 以内だが、確定ベースライン比 **+20% 以上** の悪化、または OTel スパン数が 1 コマンドあたり **100 spans 超** | Tempo / Pyroscope で原因スパンを特定し、次回または同 PR 内で是正判断。 |
| **FAIL** | いずれかの指標が **SLO 超過**、または非仮想化による DOM/SVG 出力肥大（`HorizontalGraphView` 1,000 commits で 50 KB 超等） | マージブロック。担当ワーカーへ数値・スパン内訳・CPU 占有関数を添えて差し戻す。 |

---

## 4. Tempo ウォーターフォール & Pyroscope 分析サマリ（`7d1e87f`）

### Tempo スパン内訳（OTLP 計測代表トレース）

1. **`get_graph_snapshot(1000)`**（計 **176.605 ms**, **8 spans** ← 1,003 spans から 99.2% 削減）
   - `walk_dag_commits`: **174.724 ms (98.9%)**
   - `collect_refs`: **0.603 ms**（うち `collect_worktrees`: **0.014 ms** ← `git worktree` サブプロセス回避により 5.103 ms から 99.7% 削減）
   - `build_repo_summary`: **0.493 ms**
   - `discover_repository`: **0.104 ms**
   - `assign_lanes`: **0.083 ms**
   - `bind_ref_lanes`: **0.012 ms**
2. **`get_commit_detail(head)`**（計 **3.668 ms**［代表トレース］ / 中央値 **4.03 ms**, **5 spans**）
   - `compute_tree_diff_summary`: **3.112 ms (84.8%)**
   - `collect_refs_for_oid`: **0.237 ms (6.5%)**（全 refs 収集・`worktree` サブプロセス起動を廃止し 6.386 ms から 96.3% 削減）
   - `discover_repository`: **0.161 ms**
   - `resolve_commit`: **0.063 ms**
3. **`get_module_diff(large_module:src/diff)`**（計 **4.188 ms**［代表トレース］ / 中央値 **4.46 ms**, **4 spans** ← 484 spans から 99.2% 削減）
   - `diff_file_lines`: **2.265 ms (54.1%)**（`apply_word_diff_to_modify_rows` のハンク単位マイクロ span を撤去し 3.255 ms から 30.4% 短縮）
   - `collect_changed_files`: **1.895 ms (45.2%)**
   - `build_module_stream`: **0.018 ms (0.4%)**

### Pyroscope CPU Flamegraph 上位支配処理（`process_cpu:cpu:nanoseconds`, `7d1e87f` 4 回実行合算）

- **`get_graph_snapshot`**（サンプリング合計 **720 ms** ← 910 ms から削減）:
  - `walk_dag_commits` (**720 ms / 100%**)
    - `compute_commit_stats_fast` (**600 ms / 83.3%**):
      - `collect_tree_deltas_cached` → `ensure_tree_cached` (`git2::Repository::find_tree` → `_git_odb_read`): **440 ms (61.1%)**
      - `ensure_blob_cached` (`git2::Repository::find_blob` → `_git_odb_read` → `_loose_backend__read`): **160 ms (22.2%)**
    - `git2::Revwalk::next` (`_git_commit_list_parse` → `_git_odb_read`): **120 ms (16.7%)**
  - 初回に存在した `.gitattributes` 探索（`_git_diff_driver_lookup` / `_collect_attr_files`: 90 ms）および `_git_config_snapshot`（20 ms）は **完全に解消（0 ms）**。残余は loose object の ODB 読込・展開であり、実用規模の packed リポジトリではさらに高速となる。
- **`get_commit_detail`**（サンプリング **20 ms**）:
  - `compute_tree_diff_summary` → `Patch::from_diff`（`_git_odb__read_header_or_object` 10 ms / `_xdl_diff` 10 ms）。
- **`get_module_diff`**（サンプリング **20 ms**）:
  - `diff_file_lines` (**20 ms**）。初回に 33.3% を占めていた `OpenTelemetryLayer::try_close`（480 マイクロ span 破棄コスト）は **完全に解消（0 ms）**。

---

## 5. Phase 2 拡張計測枠（AI ブリーフィング & 音声認識）

Phase 2 統合時に以下を `perf_bench` または専用ハーネスへ追加し、本表を更新する。

| 指標（Phase 2 予定） | 計測対象 | 想定 SLO（仮） | 備考 |
| :--- | :--- | :--- | :--- |
| `list_ai_providers` | `agy` / `claude` / `codex` 認証・モデル一覧取得 | TBD (キャッシュ後 <= 50 ms) | CLI 起動オーバーヘッドを分離計測 |
| `generate_briefing` TTFT | `Brief Me` 初回ストリームトークン到達時間 | TBD | プロバイダ CLI 応答とアプリ前処理を切り分け |
| `transcribe_audio` (ローカル Whisper) | `whisper.cpp` 推論（例：5秒 / 15秒音声） | TBD (RTF <= 0.5 目標) | 初回モデルロード時間と定常推論時間を分離 |
| `DiffScreen` インラインスレッド描画 | 仮想スクロール＋音声カード挿入時の再計測 | <= 16 ms / frame | スクロール追従性確認 |
