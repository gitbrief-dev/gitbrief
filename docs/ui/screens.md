# 画面仕様（確定 3 画面案）

GitBrief は **「Graph 画面」と「Diff 画面」を別画面に分離** し、どちらにも GitKraken スタイルの **開閉式左サイドバー** を備える 2 画面構成を採用する。

## 画面遷移と共通トップバー

- 共通トップバー（高さ 42px）に以下を配置する：
  - **左**: `GitBrief` ロゴ、対象リポジトリ名、画面切替タブ **`[ Graph ] [ Diff ]`**（Diff 画面時は戻るボタン `←` 併設）
  - **中央（文脈切替）**:
    - Graph 画面時: **`[ Vertical | Horizontal ]`**
    - Diff 画面時: **`[ Split | Unified ]`** + 緑バッジ **`FULL MODULE · 0 LINES HIDDEN`** + 変更ジャンプ **`N / M ↑ ↓`**
  - **右**: AI プロバイダ／モデル／エフォート選択ピル **`[ ✦ Gemini ● | Pro ▾ | ⚡ High ▾ ]`**（クリックで `agy` / `claude` / `codex` サブスク認証状態・モデル・エフォート切替メニューを展開）+ **`✦ Brief Me`** ボタン

## 1. Graph 画面（縦ツリー / GitKraken 風）

![Graph 縦ツリー画面案](gitbrief-graph-vertical.png)

- **左（開閉式 `REPOS & REFS` サイドバー）**: `LOCAL` / `REMOTE` / `PR & ISSUES` / `TAGS` / `STASHES` / `WORKTREES`
- **中央（縦コミットツリー）**: 4 レーン以上のマルチカラー縦ベジェ曲線と、ブランチ/タグピル・コミットメッセージ・作者・時刻・変更統計を 1 行にゆったり表示
- **右（開閉式コミットインスペクタ）**: 選択コミットまたは `Compare main..HEAD` の変更モジュール一覧、`Open Full Diff →`（Diff 画面へ遷移）、`Brief Me` ボタン

## 2. Graph 画面（横ツリー / GitHub Network 風）

![Graph 横ツリー画面案](gitbrief-graph-horizontal.png)

- **左（同一の開閉式 `REPOS & REFS` サイドバー）**
- **メイン広域（フルハイト横ネットワークグラフ）**: 上端に日付目盛り、左端に色付きブランチレーン、左→右の時系列水平ベジェ曲線で分岐・マージを俯瞰
- **選択ノードフローティングカード**: 選択コミットのサマリと `Open Full Diff →` / `Brief Me` / `Compare main..HEAD` アクション

## 3. Diff 画面（フルスクリーン・カットなし Split Diff ＋ 音声レビュー）

![フルスクリーン Diff 画面案](gitbrief-diff-fullscreen.png)

- **左（開閉式 `MODULES` サイドバー）**: `All Modules Stream` およびディレクトリ（モジュール）単位・個別ファイルの切替。閉じると横幅 100% の Split Diff になる
- **メイン広域（縦横フルスクリーン Diff）**:
  - 既定は全行省略なし（`0 lines hidden`）＋行内単語差分ハイライト＋Split 空行ハッチング揃え＋右端の縦変更ミニマップ
  - AI 説明・音声質問の返答は常設右カラムを作らず、**該当コード行の直下に差し込むインラインカード**（`Send Fix to Gemini` / `Switch: Claude / Codex` / `Collapse` 付き）として表示
  - 画面下端中央にスリムな **フローティング音声バー**（ライブ波形・マイク停止・アンカー行表示・現在のプロバイダ/モデル/エフォート表示）を配置
