#!/usr/bin/env bash
set -euo pipefail

# Normalize Tauri-generated Debian package metadata so that:
#   1. `Package: git-brief` (derived by Tauri bundler from productName "GitBrief")
#      is published as `Package: gitbrief` with `Provides: git-brief`.
#   2. Runtime `Depends:` are compatible with both Ubuntu 24.04 (noble) and
#      Ubuntu 26.04 (resolute), rewriting any standalone `libgtk-3-0`, `libssl3`,
#      or `libasound2` injected by tauri-bundler to `t64 | legacy` alternatives
#      and deduplicating repeated entries.

usage() {
  cat <<'EOF'
Normalize a Tauri-built GitBrief .deb package for Ubuntu 24.04 / 26.04 APT distribution.

Usage:
  normalize-deb.sh <input.deb> <output-dir-or-file>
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

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

dpkg-deb -R "${INPUT_DEB}" "${TMP_DIR}/pkg"

changed="$(python3 - "${TMP_DIR}/pkg/DEBIAN/control" <<'PY'
import re, sys

control_path = sys.argv[1]
orig_text = open(control_path, 'r', encoding='utf-8').read()
lines = orig_text.splitlines()
out = []
has_provides = False

t64_fallbacks = {
    'libgtk-3-0': 'libgtk-3-0t64 | libgtk-3-0',
    'libssl3': 'libssl3t64 | libssl3',
    'libasound2': 'libasound2t64 | libasound2',
}

def normalize_dep_token(token: str) -> str:
    if '|' in token:
        return ' | '.join(part.strip() for part in token.split('|'))
    m = re.match(r'^([a-z0-9+.\-]+)(\s*\([^)]+\))?$', token.strip())
    if m and m.group(1) in t64_fallbacks:
        pkg = m.group(1)
        ver = m.group(2) or ''
        t64_pkg = t64_fallbacks[pkg].split('|')[0].strip()
        return f"{t64_pkg}{ver} | {pkg}{ver}"
    return token.strip()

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
            norm = normalize_dep_token(dep)
            if norm not in seen:
                seen.append(norm)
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

new_text = '\n'.join(out) + '\n'
with open(control_path, 'w', encoding='utf-8') as f:
    f.write(new_text)

print('1' if new_text != orig_text else '0')
PY
)"

if [[ "${changed}" == "0" ]]; then
  if [[ "$(cd "$(dirname "${INPUT_DEB}")" && pwd)/$(basename "${INPUT_DEB}")" != "$(cd "$(dirname "${OUT_DEB}")" && pwd)/$(basename "${OUT_DEB}")" ]]; then
    cp -f "${INPUT_DEB}" "${OUT_DEB}"
  fi
  echo "Already normalized: ${OUT_DEB} (Package: gitbrief)"
else
  dpkg-deb --root-owner-group -b "${TMP_DIR}/pkg" "${OUT_DEB}" >/dev/null
  echo "Normalized ${INPUT_DEB} (Package: ${pkg_name}) -> ${OUT_DEB} (Package: gitbrief, Ubuntu 24.04/26.04 t64 deps)"
fi
