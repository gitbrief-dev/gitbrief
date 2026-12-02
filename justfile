set shell := ["bash", "-euo", "pipefail", "-c"]

# デフォルト: レシピ一覧
default:
    @just --list

# Tauri デスクトップアプリの開発起動
dev:
    pnpm tauri dev

# Rust の IPC 契約から TypeScript バインディングを再生成
gen-types:
    cargo test --manifest-path src-tauri/Cargo.toml --lib export_bindings -- --nocapture

# 生成済みバインディングに未コミット差分がないか検証
check-bindings: gen-types
    git diff --exit-code src/generated/bindings.ts

# フォーマット・静的解析 (軽量・pre-commit 兼用)
lint:
    pnpm lint
    cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
    cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

# TypeScript 型チェック
typecheck:
    pnpm typecheck

# Rust / TypeScript テスト一式
test:
    cargo test --manifest-path src-tauri/Cargo.toml
    pnpm test

# フロントエンド本番ビルド確認
build-frontend:
    pnpm build

# 統合検査 (ローカル・pre-push・CI の統一入口)
check: gen-types lint typecheck test build-frontend
