#!/usr/bin/env bash
set -euo pipefail

# GitBrief APT repository installer for Debian / Ubuntu (24.04 Noble, 26.04 Resolute+)
# Usage:
#   curl -fsSL https://gitbrief-dev.github.io/gitbrief/install.sh | bash
#   curl -fsSL https://gitbrief-dev.github.io/gitbrief/install.sh | bash -s -- --repo-only

REPO_URL="${GITBRIEF_APT_URL:-https://gitbrief-dev.github.io/gitbrief}"
SUITE="${GITBRIEF_SUITE:-stable}"
COMPONENT="${GITBRIEF_COMPONENT:-main}"
KEYRING_URL="${GITBRIEF_KEYRING_URL:-}"
KEYRING_PATH="/usr/share/keyrings/gitbrief-archive-keyring.gpg"
SOURCES_PATH="/etc/apt/sources.list.d/gitbrief.sources"
LEGACY_LIST_PATH="/etc/apt/sources.list.d/gitbrief.list"
PACKAGE_NAME="gitbrief"
ALLOW_UNSIGNED="${GITBRIEF_ALLOW_UNSIGNED:-1}"
REQUIRE_SIGNED=0
REPO_ONLY=0
UNINSTALL=0

usage() {
  cat <<'EOF'
GitBrief APT Installer (Ubuntu 24.04+ / Debian: amd64, arm64)

Usage:
  install.sh [OPTIONS]

Options:
  --repo-url URL      APT repository base URL (default: https://gitbrief-dev.github.io/gitbrief)
  --suite SUITE       APT suite / codename (default: stable)
  --component COMP    APT component (default: main)
  --keyring-url URL   Override keyring URL (default: <repo-url>/gitbrief-archive-keyring.gpg)
  --allow-unsigned    Allow Trusted: yes fallback when repository keyring is not published (default)
  --require-signed    Fail if the repository GPG keyring cannot be retrieved
  --repo-only         Configure APT source without installing gitbrief
  --uninstall         Remove gitbrief package, APT source configuration, and keyring
  -h, --help          Show this help message

Alternative (direct .deb from GitHub Releases):
  Visit https://github.com/gitbrief-dev/gitbrief/releases
  Download gitbrief_<version>_amd64.deb (or arm64.deb) and run:
    sudo apt-get install -y ./gitbrief_<version>_amd64.deb
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo-url)
      REPO_URL="$2"
      shift 2
      ;;
    --suite)
      SUITE="$2"
      shift 2
      ;;
    --component)
      COMPONENT="$2"
      shift 2
      ;;
    --keyring-url)
      KEYRING_URL="$2"
      shift 2
      ;;
    --allow-unsigned|--trusted)
      ALLOW_UNSIGNED=1
      REQUIRE_SIGNED=0
      shift
      ;;
    --require-signed)
      REQUIRE_SIGNED=1
      ALLOW_UNSIGNED=0
      shift
      ;;
    --repo-only)
      REPO_ONLY=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

REPO_URL="${REPO_URL%/}"
if [[ -z "${KEYRING_URL}" ]]; then
  KEYRING_URL="${REPO_URL}/gitbrief-archive-keyring.gpg"
fi

SUDO=""
if [[ "$(id -u)" -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "Error: root privileges or sudo are required to modify APT configuration." >&2
    exit 1
  fi
fi

if [[ "${UNINSTALL}" -eq 1 ]]; then
  echo "Removing GitBrief package and APT repository configuration..."
  ${SUDO} apt-get remove -y "${PACKAGE_NAME}" || true
  ${SUDO} rm -f "${SOURCES_PATH}" "${LEGACY_LIST_PATH}" "${KEYRING_PATH}"
  ${SUDO} apt-get update
  echo "GitBrief has been removed."
  exit 0
fi

if ! command -v dpkg >/dev/null 2>&1 || ! command -v apt-get >/dev/null 2>&1; then
  echo "Error: dpkg and apt-get are required (Debian / Ubuntu systems only)." >&2
  exit 1
fi

ARCH="$(dpkg --print-architecture)"
case "${ARCH}" in
  amd64|arm64)
    ;;
  *)
    echo "Error: Unsupported architecture '${ARCH}'. GitBrief APT packages support amd64 and arm64." >&2
    exit 1
    ;;
esac

fetch_file() {
  local src="$1"
  local dst="$2"
  if [[ "${src}" == file://* ]]; then
    local local_path="${src#file://}"
    [[ -f "${local_path}" ]] || return 1
    cp "${local_path}" "${dst}"
    return 0
  fi
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "${src}" -o "${dst}"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "${dst}" "${src}"
  else
    echo "Error: curl or wget is required to download repository metadata." >&2
    return 2
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
TMP_KEYRING="${TMP_DIR}/gitbrief-archive-keyring.gpg"

SIGNED=0
if fetch_file "${KEYRING_URL}" "${TMP_KEYRING}" 2>/dev/null && [[ -s "${TMP_KEYRING}" ]]; then
  if grep -q "BEGIN PGP PUBLIC KEY BLOCK" "${TMP_KEYRING}" 2>/dev/null; then
    if command -v gpg >/dev/null 2>&1; then
      gpg --dearmor --yes -o "${TMP_KEYRING}.bin" "${TMP_KEYRING}"
      mv "${TMP_KEYRING}.bin" "${TMP_KEYRING}"
    else
      echo "Error: Armored GPG key received but gpg is not installed to dearmor it." >&2
      exit 1
    fi
  fi
  ${SUDO} install -d -m 0755 "$(dirname "${KEYRING_PATH}")"
  ${SUDO} install -m 0644 "${TMP_KEYRING}" "${KEYRING_PATH}"
  SIGNED=1
else
  if [[ "${REQUIRE_SIGNED}" -eq 1 ]]; then
    echo "Error: Failed to retrieve GPG keyring from ${KEYRING_URL} (--require-signed is active)." >&2
    exit 1
  fi
  if [[ "${ALLOW_UNSIGNED}" -ne 1 ]]; then
    echo "Error: Unsigned APT repository rejected. Pass --allow-unsigned to continue." >&2
    exit 1
  fi
  echo "Warning: GPG keyring not found at ${KEYRING_URL}; configuring APT source with Trusted: yes." >&2
fi

${SUDO} install -d -m 0755 "$(dirname "${SOURCES_PATH}")"
# Remove legacy .list file if upgrading from an older setup to avoid duplicate source warnings
${SUDO} rm -f "${LEGACY_LIST_PATH}"

if [[ "${SIGNED}" -eq 1 ]]; then
  ${SUDO} tee "${SOURCES_PATH}" >/dev/null <<EOF
Types: deb
URIs: ${REPO_URL}
Suites: ${SUITE}
Components: ${COMPONENT}
Architectures: ${ARCH}
Signed-By: ${KEYRING_PATH}
EOF
else
  ${SUDO} tee "${SOURCES_PATH}" >/dev/null <<EOF
Types: deb
URIs: ${REPO_URL}
Suites: ${SUITE}
Components: ${COMPONENT}
Architectures: ${ARCH}
Trusted: yes
EOF
fi

${SUDO} chmod 0644 "${SOURCES_PATH}"
echo "Configured ${SOURCES_PATH}:"
sed 's/^/  /' "${SOURCES_PATH}"

${SUDO} apt-get update

if [[ "${REPO_ONLY}" -eq 0 ]]; then
  ${SUDO} apt-get install -y "${PACKAGE_NAME}"
  echo ""
  echo "GitBrief installed successfully."
  echo "Run 'gitbrief' or launch GitBrief from your desktop application menu."
fi
