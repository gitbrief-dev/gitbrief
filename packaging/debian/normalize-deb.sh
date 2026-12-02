#!/usr/bin/env bash
set -euo pipefail

# Normalize Tauri-generated Debian package metadata so that `Package: git-brief`
# (derived by Tauri bundler from productName "GitBrief") is published under the
# canonical package name `gitbrief` with `Provides: git-brief`, matching Cargo.toml
# and `apt-get install gitbrief`.

usage() {
  cat <<'EOF'
Normalize a Tauri-built GitBrief .deb package for APT distribution.

Usage:
  normalize-deb.sh <input.deb> <output-dir-or-file>

Behavior:
  - Reads Package, Version, Architecture from <input.deb> via dpkg-deb.
  - Renames `Package: git-brief` -> `Package: gitbrief` and adds `Provides: git-brief`.
  - Deduplicates repeated entries in `Depends:` while keeping all dependencies intact.
  - Writes `gitbrief_<version>_<arch>.deb` when destination is a directory.
EOF
}

if [[ $# -ne 2 ]]; then
  usage >&2
  exit 1
fi

INPUT_DEB="$1"
DEST="$2"

if [[ ! -f "${INPUT_DEB}" ]]; then
  echo "Error: Input .deb not found: ${INPUT_DEB}" >&2
  exit 1
fi

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "Error: dpkg-deb is required to normalize .deb packages." >&2
  exit 1
fi

pkg_name="$(dpkg-deb -f "${INPUT_DEB}" Package)"
pkg_ver="$(dpkg-deb -f "${INPUT_DEB}" Version)"
pkg_arch="$(dpkg-deb -f "${INPUT_DEB}" Architecture)"

if [[ -d "${DEST}" ]]; then
  OUT_DEB="${DEST%/}/gitbrief_${pkg_ver}_${pkg_arch}.deb"
else
  mkdir -p "$(dirname "${DEST}")"
  OUT_DEB="${DEST}"
fi

if [[ "${pkg_name}" == "gitbrief" ]]; then
  if [[ "$(cd "$(dirname "${INPUT_DEB}")" && pwd)/$(basename "${INPUT_DEB}")" != "$(cd "$(dirname "${OUT_DEB}")" && pwd)/$(basename "${OUT_DEB}")" ]]; then
    cp -f "${INPUT_DEB}" "${OUT_DEB}"
  fi
  echo "Already normalized: ${OUT_DEB} (Package: gitbrief)"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

dpkg-deb -R "${INPUT_DEB}" "${TMP_DIR}/pkg"

python3 - "${TMP_DIR}/pkg/DEBIAN/control" <<'PY'
import sys

control_path = sys.argv[1]
lines = open(control_path, 'r', encoding='utf-8').read().splitlines()
out = []
has_provides = False

for line in lines:
    if line.startswith('Package:'):
        out.append('Package: gitbrief')
    elif line.startswith('Provides:'):
        has_provides = True
        existing = [x.strip() for x in line.split(':', 1)[1].split(',') if x.strip()]
        if 'git-brief' not in existing:
            existing.append('git-brief')
        out.append('Provides: ' + ', '.join(existing))
    elif line.startswith('Depends:'):
        deps = [x.strip() for x in line.split(':', 1)[1].split(',') if x.strip()]
        seen = []
        for dep in deps:
            if dep not in seen:
                seen.append(dep)
        out.append('Depends: ' + ', '.join(seen))
    else:
        out.append(line)

if not has_provides:
    inserted = []
    for line in out:
        inserted.append(line)
        if line.startswith('Architecture:'):
            inserted.append('Provides: git-brief')
    out = inserted

with open(control_path, 'w', encoding='utf-8') as f:
    f.write('\n'.join(out) + '\n')
PY

dpkg-deb --root-owner-group -b "${TMP_DIR}/pkg" "${OUT_DEB}" >/dev/null
echo "Normalized ${INPUT_DEB} (Package: ${pkg_name}) -> ${OUT_DEB} (Package: gitbrief)"
