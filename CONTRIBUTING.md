# コントリビューションガイド

GitBrief の開発ルールとワークフローをまとめます。人間も AI エージェントも同じ入口・同じルールで開発します。

## ブランチ戦略と保護ルール

- **GitHub Flow** を採用します（本流は `main` の 1 本）。
- `main` への直接プッシュ・強制プッシュ・削除は Ruleset で禁止されています。すべての変更は Pull Request 経由で行います。
- 許可されるブランチ命名パターン（Ruleset で強制）：
  - `issue-<番号>-<YYYYMMDD>-<説明>`（既定）
  - `feat/*` / `fix/*` / `docs/*` / `chore/*` / `swarm/*`
- マージ方式は通常マージ（またはスカッシュマージ）を使用し、Rebase and merge は使用しません。マージ済みブランチは自動削除されます。

## ワークツリー運用

並行開発時の衝突と状態汚染を避けるため、作業ブランチはリポジトリ本体の親ディレクトリ配下に `git worktree` で作成します（リポジトリ直下に `.worktree/` は作りません）。

```bash
git worktree add -b issue-<番号>-<YYYYMMDD>-<説明> ../worktrees/gitbrief/<ブランチ名> main
```

## 統一コマンド（`just`）

手動実行・`lefthook`・GitHub Actions のすべてで同じ `just` レシピを使用します。

| コマンド | 用途 |
| :--- | :--- |
| `just dev` | Tauri デスクトップアプリの開発起動 |
| `just gen-types` | Rust IPC 契約から `src/generated/bindings.ts` を再生成 |
| `just lint` | Biome + `cargo fmt --check` + `cargo clippy -D warnings` |
| `just typecheck` | TypeScript 型検査（`tsc --noEmit`） |
| `just test` | Rust (`cargo test`) + TypeScript (`vitest`) テスト |
| `just check` | 型生成・Lint・型検査・テスト・フロントビルドを一括検証 |

### 画面操作のテスト

`just test` は端末にインストールされた Google Chrome で画面遷移も検査します。別の Chromium を使う場合は環境変数 `CHROME_BIN` に実行ファイルの絶対パスを指定します。リポジトリのデータはテスト内で用意し、画面から外部への通信を遮断します。

### 配布版と並べて起動する

配布ビルド（リリースビルド）は多重起動を防いでおり、起動済みのときにもう一度起動すると、新しい画面を開かずに開いている画面を手前に出して終了します。`just dev` などの開発ビルドは対象外なので、配布版を使いながらそのまま起動できます。リリースビルドを配布版と並べて起動したいとき（計測や画面確認）は、環境変数 `GITBRIEF_ALLOW_MULTIPLE_INSTANCES=1` を付けて起動します。

## 契約先行と縦割りディレクトリ原則

- Rust と TypeScript の境界は `src-tauri/src/contracts/` を唯一の正本とし、`just gen-types` で `src/generated/bindings.ts` を生成します。生成ファイルを手編集・手マージしないでください（衝突時は `main` 取り込み後に `just gen-types` で再生成します）。
- 共有ホットファイル（巨大な `types.ts` や `utils.ts` 等）を増やさず、`src-tauri/src/features/<feature>/` と `src/features/<feature>/` の縦割り境界内に閉じ込めます。

## コミット・Issue・PR・`docs/` のルール

- Issue タイトルには実装手段ではなく「利用者の困りごと」を書きます。
- 1 コミット＝1 つの論理的変更に保ち、コミットメッセージは日本語で書きます。Issue 紐づけには `--trailer "Github-Issue:#<番号>"` を使用し、`Co-authored-by` やツール言及は含めません。
- `docs/` には現在像のみを置きます。仕様や構造が変わる PR では、影響する `docs/` を同じ PR に同梱して更新します。
