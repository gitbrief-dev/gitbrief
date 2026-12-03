# Debian Packaging Reference (`packaging/debian/`)

GitBrief の `.deb` パッケージ生成は Tauri v2 バンドラー（`pnpm tauri build --bundles deb` / `cargo tauri build --bundles deb`）を正本とし、メタデータ・依存関係は `src-tauri/tauri.conf.json` の `bundle.linux.deb` セクションで管理しています。

このディレクトリには、Debian/Ubuntu パッケージング仕様のリファレンスおよび補助メタデータを置いています。

## パッケージ仕様サマリ（`src-tauri/tauri.conf.json` と同期）

Tauri バンドラーは `productName: "GitBrief"` から `Package: git-brief` を生成し、また `libgtk-3-0` 等を自動付加する場合があるため、`packaging/debian/normalize-deb.sh`（および `build-apt-repo.sh`）で `Package: gitbrief` / `Provides: git-brief` / `t64 | legacy` 依存（Ubuntu 24.04・26.04 両対応）へ正規化して配信します。

| 項目 | 値 |
| :--- | :--- |
| Package | `gitbrief` (`Provides: git-brief`) |
| Product Name | `GitBrief` |
| Version | `0.5.0` |
| Section | `devel` |
| Priority | `optional` |
| Binary | `/usr/bin/gitbrief` |
| Desktop Entry | `/usr/share/applications/GitBrief.desktop` |
| Runtime Depends | `git`, `libwebkit2gtk-4.1-0`, `libgtk-3-0t64 \| libgtk-3-0`, `libssl3t64 \| libssl3`, `libasound2t64 \| libasound2` |

## Ubuntu 24.04 ビルド依存パッケージ

`whisper-rs` / `git2` / `tauri` (`webkit2gtk-4.1`) を含むフルネイティブビルドに必要な APT パッケージ:

- `libwebkit2gtk-4.1-dev`
- `libayatana-appindicator3-dev`
- `librsvg2-dev`
- `libgtk-3-dev`
- `libasound2-dev`
- `libssl-dev`
- `patchelf`
- `pkg-config`
- `cmake`
- `clang`
- `libclang-dev`
- `dpkg-dev`
- `apt-utils`
