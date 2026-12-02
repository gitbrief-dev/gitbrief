#!/usr/bin/env bash
set -euo pipefail

# End-to-end Docker verification for GitBrief Debian packaging & APT installation:
#   1. Builds a real .deb inside an ubuntu:24.04 builder container via `pnpm tauri build --bundles deb`
#   2. Builds a local APT repository via `packaging/apt/build-apt-repo.sh` (with optional ephemeral RSA-3072+SHA256 GPG key)
#   3. Spins up clean ubuntu:24.04 AND ubuntu:26.04 containers, runs `install.sh` to configure APT sources,
#      executes `apt-get update && apt-get install -y gitbrief`, and verifies installed files and `ldd`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

BUILDER_IMAGE="${BUILDER_IMAGE:-gitbrief-deb-builder:ubuntu-24.04}"
RUNTIME_IMAGES="${RUNTIME_IMAGES:-ubuntu:24.04 ubuntu:26.04}"
WORK_DIR="${WORK_DIR:-}"
KEEP_WORK_DIR=0
TEST_GPG="${TEST_GPG:-1}"
SKIP_BUILD=0
DOCKER_PLATFORM="${DOCKER_PLATFORM:-}"

usage() {
  cat <<'EOF'
Verify GitBrief .deb build and APT repository installation on clean ubuntu:24.04 and ubuntu:26.04 containers.

Usage:
  verify-apt-install-docker.sh [OPTIONS]

Options:
  --work-dir DIR           Directory for generated .deb, apt-repo, and logs (default: temporary dir)
  --keep                   Keep temporary work directory after verification
  --unsigned-only          Skip ephemeral GPG signing test (test Trusted: yes path only)
  --skip-build             Reuse existing .deb under --work-dir/dist-deb (skip Tauri build)
  --runtime-images IMAGES  Space-separated clean runtime Docker images (default: "ubuntu:24.04 ubuntu:26.04")
  --platform PLAT          Optional Docker --platform (e.g., linux/amd64, linux/arm64)
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --work-dir)
      WORK_DIR="$2"
      KEEP_WORK_DIR=1
      shift 2
      ;;
    --keep)
      KEEP_WORK_DIR=1
      shift
      ;;
    --unsigned-only)
      TEST_GPG=0
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --runtime-images)
      RUNTIME_IMAGES="$2"
      shift 2
      ;;
    --platform)
      DOCKER_PLATFORM="$2"
      shift 2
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

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker CLI is required." >&2
  exit 1
fi

if [[ -z "${WORK_DIR}" ]]; then
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gitbrief-apt-verify.XXXXXX")"
else
  mkdir -p "${WORK_DIR}"
  WORK_DIR="$(cd "${WORK_DIR}" && pwd)"
fi

cleanup() {
  if [[ "${KEEP_WORK_DIR}" -eq 0 && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}
trap cleanup EXIT

DEB_OUT_DIR="${WORK_DIR}/dist-deb"
APT_REPO_DIR="${WORK_DIR}/apt-repo"
mkdir -p "${DEB_OUT_DIR}" "${APT_REPO_DIR}"

PLATFORM_ARGS=()
if [[ -n "${DOCKER_PLATFORM}" ]]; then
  PLATFORM_ARGS+=(--platform "${DOCKER_PLATFORM}")
fi

# Ensure image is available; avoid hanging credential helpers for public pulls.
ensure_image() {
  local image="$1"
  if ! docker image inspect "${image}" >/dev/null 2>&1; then
    echo "==> Pulling ${image}..."
    local empty_cfg
    empty_cfg="$(mktemp -d)"
    DOCKER_CONFIG="${empty_cfg}" docker pull ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} "${image}"
    rm -rf "${empty_cfg}"
  fi
}

ensure_image "ubuntu:24.04"
for runtime_image in ${RUNTIME_IMAGES}; do
  ensure_image "${runtime_image}"
done

echo "==> [1/4] Preparing Ubuntu 24.04 Tauri builder image (${BUILDER_IMAGE})..."
empty_cfg="$(mktemp -d)"
DOCKER_CONFIG="${empty_cfg}" docker build ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
  -t "${BUILDER_IMAGE}" \
  -f "${SCRIPT_DIR}/Dockerfile.builder" \
  "${SCRIPT_DIR}"
rm -rf "${empty_cfg}"

if [[ "${SKIP_BUILD}" -eq 0 ]]; then
  echo "==> [2/4] Building real .deb inside ${BUILDER_IMAGE} via 'pnpm tauri build --bundles deb'..."
  docker volume create gitbrief-verify-cargo-cache >/dev/null
  docker volume create gitbrief-verify-target-cache >/dev/null
  docker volume create gitbrief-verify-pnpm-cache >/dev/null

  docker run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
    -v "${REPO_ROOT}:/src:ro" \
    -v "${DEB_OUT_DIR}:/out" \
    -v "gitbrief-verify-cargo-cache:/usr/local/cargo/registry" \
    -v "gitbrief-verify-target-cache:/cache/target" \
    -v "gitbrief-verify-pnpm-cache:/root/.local/share/pnpm/store" \
    -e "CARGO_TARGET_DIR=/cache/target" \
    "${BUILDER_IMAGE}" \
    bash -euo pipefail -c '
      rm -rf /build/*
      tar -C /src \
        --exclude=.git \
        --exclude=node_modules \
        --exclude=dist \
        --exclude=src-tauri/target \
        -cf - . | tar -C /build -xf -
      cd /build
      pnpm install --frozen-lockfile
      pnpm tauri build --bundles deb
      rm -f /out/*.deb
      find /cache/target/release/bundle/deb -type f -name "*.deb" -exec cp -v {} /out/ \;
    '
else
  echo "==> [2/4] Skipping Tauri build (--skip-build); checking ${DEB_OUT_DIR}..."
fi

DEB_COUNT="$(find "${DEB_OUT_DIR}" -maxdepth 1 -type f -name '*.deb' | wc -l | tr -d ' ')"
if [[ "${DEB_COUNT}" -eq 0 ]]; then
  echo "Error: No .deb packages found in ${DEB_OUT_DIR}" >&2
  exit 1
fi

echo "==> Built .deb package(s):"
ls -lh "${DEB_OUT_DIR}"/*.deb

echo "==> [3/4] Building local APT repository using packaging/apt/build-apt-repo.sh inside Ubuntu 24.04..."
docker run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
  -v "${REPO_ROOT}/packaging:/packaging:ro" \
  -v "${DEB_OUT_DIR}:/dist-deb:ro" \
  -v "${APT_REPO_DIR}:/apt-repo" \
  -e "TEST_GPG=${TEST_GPG}" \
  "${BUILDER_IMAGE}" \
  bash -euo pipefail -c '
    if [[ "${TEST_GPG}" -eq 1 ]]; then
      export GNUPGHOME="$(mktemp -d)"
      chmod 700 "${GNUPGHOME}"
      cat > "${GNUPGHOME}/keygen.batch" <<EOF
%no-protection
Key-Type: RSA
Key-Length: 3072
Name-Real: GitBrief CI Test Signing Key
Name-Email: release-test@gitbrief.dev
Expire-Date: 7d
%commit
EOF
      gpg --batch --generate-key "${GNUPGHOME}/keygen.batch"
      GPG_KEY_ID="$(gpg --list-secret-keys --with-colons | awk -F: "/^fpr:/ {print \$10; exit}")"
      export GPG_KEY_ID
      echo "Using ephemeral GPG_KEY_ID=${GPG_KEY_ID}"
    fi
    /packaging/apt/build-apt-repo.sh --input-dir /dist-deb --output-dir /apt-repo --clean
    echo "--- APT repo layout ---"
    find /apt-repo -maxdepth 5 | sort
  '

echo "==> [4/4] Verifying clean APT install across: ${RUNTIME_IMAGES}"
for runtime_image in ${RUNTIME_IMAGES}; do
  echo ""
  echo "================================================================="
  echo "Verifying clean container: ${runtime_image}"
  echo "================================================================="
  docker run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
    -v "${APT_REPO_DIR}:/apt-repo:ro" \
    -e "DEBIAN_FRONTEND=noninteractive" \
    -e "TEST_GPG=${TEST_GPG}" \
    "${runtime_image}" \
    bash -euo pipefail -c '
      echo "Container OS:"
      cat /etc/os-release | grep -E "^(PRETTY_NAME|VERSION_CODENAME)="
      echo "APT version: $(apt --version)"
      echo "Architecture: $(dpkg --print-architecture)"

      if [[ "${TEST_GPG}" -eq 1 ]]; then
        bash /apt-repo/install.sh --repo-url file:///apt-repo --require-signed
      else
        bash /apt-repo/install.sh --repo-url file:///apt-repo --allow-unsigned
      fi

      echo "--- apt-cache policy gitbrief ---"
      apt-cache policy gitbrief

      echo "--- dpkg -s gitbrief ---"
      dpkg -s gitbrief

      echo "--- ls -l /usr/bin/gitbrief ---"
      ls -l /usr/bin/gitbrief

      echo "--- Desktop entry check ---"
      test -f /usr/share/applications/GitBrief.desktop
      ls -l /usr/share/applications/GitBrief.desktop
      cat /usr/share/applications/GitBrief.desktop

      echo "--- Shared library check (ldd /usr/bin/gitbrief) ---"
      if command -v ldd >/dev/null 2>&1; then
        if ldd /usr/bin/gitbrief | grep -q "not found"; then
          ldd /usr/bin/gitbrief | grep "not found"
          exit 1
        fi
        echo "All shared library dependencies resolved (0 missing)."
      fi
    '
done

echo ""
echo "SUCCESS: Verified real .deb build, APT repository metadata, and clean apt-get install on: ${RUNTIME_IMAGES}"
echo "Artifacts directory: ${WORK_DIR}"
