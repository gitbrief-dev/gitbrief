# GitBrief APT Repository

Ubuntu 24.04 (Noble) / Debian 系 Linux 向けの `gitbrief` 公式 APT パッケージ配信手順です（対応アーキテクチャ: `amd64`, `arm64`）。

## クイックインストール（ワンライナー）

GitHub Pages で公開されている APT リポジトリを利用する場合：

```bash
curl -fsSL https://gitbrief-dev.github.io/gitbrief/install.sh | bash
```

- 署名鍵 `gitbrief-archive-keyring.gpg` が公開されている場合は自動的に `/usr/share/keyrings/gitbrief-archive-keyring.gpg` へ導入し、`signed-by=...` で設定します。
- 未署名リポジトリの場合は警告を出した上で `[trusted=yes]` を設定します（署名必須にする場合は `--require-signed` を指定してください）。

### オプション例

```bash
# APT リポジトリ設定のみ実施（パッケージ未インストール）
curl -fsSL https://gitbrief-dev.github.io/gitbrief/install.sh | bash -s -- --repo-only

# 独自ミラー / 検証用 URL を指定
GITBRIEF_APT_URL="https://example.invalid/apt" bash install.sh

# アンインストール（パッケージ・sources.list・keyring を削除）
curl -fsSL https://gitbrief-dev.github.io/gitbrief/install.sh | bash -s -- --uninstall
```

## 手動セットアップ

### 1. GPG 署名ありリポジトリの場合（推奨）

```bash
sudo install -d -m 0755 /usr/share/keyrings
curl -fsSL https://gitbrief-dev.github.io/gitbrief/gitbrief-archive-keyring.gpg \
  | sudo tee /usr/share/keyrings/gitbrief-archive-keyring.gpg >/dev/null

echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gitbrief-archive-keyring.gpg] https://gitbrief-dev.github.io/gitbrief stable main" \
  | sudo tee /etc/apt/sources.list.d/gitbrief.list >/dev/null

sudo apt-get update
sudo apt-get install -y gitbrief
```

### 2. 未署名リポジトリ（開発・ローカル検証）の場合

```bash
echo "deb [arch=$(dpkg --print-architecture) trusted=yes] https://gitbrief-dev.github.io/gitbrief stable main" \
  | sudo tee /etc/apt/sources.list.d/gitbrief.list >/dev/null

sudo apt-get update
sudo apt-get install -y gitbrief
```

### 3. GitHub Releases から `.deb` / `apt-repo.tar.gz` を直接導入する場合

[GitHub Releases](https://github.com/gitbrief-dev/gitbrief/releases) から対象アーキテクチャの `.deb` を取得してインストールすることもできます：

```bash
# 例: v0.1.0 (amd64)
curl -fsSLO https://github.com/gitbrief-dev/gitbrief/releases/download/v0.1.0/gitbrief_0.1.0_amd64.deb
sudo apt-get update
sudo apt-get install -y ./gitbrief_0.1.0_amd64.deb
```

## メンテナ向け: APT リポジトリ生成と Docker 検証

### リポジトリ生成 (`build-apt-repo.sh`)

```bash
# 入力ディレクトリ配下の .deb (amd64 / arm64) を収集して apt-repo/ を構築
./packaging/apt/build-apt-repo.sh --input-dir dist-deb --output-dir apt-repo --clean

# GPG 署名を有効にする場合
GPG_KEY_ID="<YOUR_GPG_KEY_FINGERPRINT>" \
  ./packaging/apt/build-apt-repo.sh --input-dir dist-deb --output-dir apt-repo --clean
```

`dpkg-scanpackages` (`dpkg-dev`) と `apt-ftparchive` (`apt-utils`) を優先使用し、未導入環境では Python フォールバックでメタデータを生成します。

### Docker (`ubuntu:24.04`) での実ビルド＋実インストール検証 (`verify-apt-install-docker.sh`)

```bash
# 1) ubuntu:24.04 コンテナ内で Tauri 実 .deb をビルド
# 2) build-apt-repo.sh でローカル APT リポジトリを構築（署名あり/なし両対応）
# 3) 別のクリーンな ubuntu:24.04 コンテナで apt-get update && apt-get install -y gitbrief を検証
./packaging/apt/verify-apt-install-docker.sh
```
