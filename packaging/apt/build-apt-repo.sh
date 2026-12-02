#!/usr/bin/env bash
set -euo pipefail

# Build a standard Debian/Ubuntu APT repository from GitBrief .deb packages.
# Produces:
#   <output>/pool/<component>/g/gitbrief/*.deb
#   <output>/dists/<suite>/<component>/binary-{amd64,arm64}/{Packages,Packages.gz,Release}
#   <output>/dists/<suite>/Release
#   <output>/dists/<suite>/{InRelease,Release.gpg}       (when GPG_KEY_ID is set)
#   <output>/gitbrief-archive-keyring.{gpg,asc}         (when GPG_KEY_ID is set)
#   <output>/{install.sh,README.md,index.html}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

INPUT_DIR="${INPUT_DIR:-dist-deb}"
OUTPUT_DIR="${OUTPUT_DIR:-apt-repo}"
SUITE="${SUITE:-stable}"
COMPONENT="${COMPONENT:-main}"
ARCHES="${ARCHES:-amd64 arm64}"
ORIGIN="${ORIGIN:-GitBrief}"
LABEL="${LABEL:-GitBrief APT Repository}"
DESCRIPTION="${DESCRIPTION:-Official APT repository for GitBrief (OSS Tauri Git client)}"
GPG_KEY_ID="${GPG_KEY_ID:-}"
GPG_PASSPHRASE="${GPG_PASSPHRASE:-}"
CLEAN_OUTPUT=0

usage() {
  cat <<'EOF'
Build an APT repository from .deb packages.

Usage:
  build-apt-repo.sh [OPTIONS] [INPUT_DIR] [OUTPUT_DIR]

Options:
  -i, --input-dir DIR     Directory containing .deb packages (default: dist-deb)
  -o, --output-dir DIR    Output APT repository directory (default: apt-repo)
      --suite SUITE       Distribution suite/codename (default: stable)
      --component COMP    Repository component (default: main)
      --arches ARCHES     Space-separated architectures (default: "amd64 arm64")
      --origin ORIGIN     Release Origin field (default: GitBrief)
      --label LABEL       Release Label field (default: "GitBrief APT Repository")
      --description TEXT  Release Description field
      --gpg-key-id KEY    GPG key ID/fingerprint for signing Release/InRelease
      --clean             Remove existing pool/ and dists/ in OUTPUT_DIR before building
  -h, --help              Show this help message

Environment variables:
  GPG_KEY_ID              Same as --gpg-key-id
  GPG_PASSPHRASE          Optional passphrase for GPG_KEY_ID (uses loopback pinentry)
EOF
}

POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -i|--input-dir)
      INPUT_DIR="$2"
      shift 2
      ;;
    -o|--output-dir)
      OUTPUT_DIR="$2"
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
    --arches)
      ARCHES="$2"
      shift 2
      ;;
    --origin)
      ORIGIN="$2"
      shift 2
      ;;
    --label)
      LABEL="$2"
      shift 2
      ;;
    --description)
      DESCRIPTION="$2"
      shift 2
      ;;
    --gpg-key-id)
      GPG_KEY_ID="$2"
      shift 2
      ;;
    --clean)
      CLEAN_OUTPUT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

if [[ ${#POSITIONAL[@]} -ge 1 ]]; then
  INPUT_DIR="${POSITIONAL[0]}"
fi
if [[ ${#POSITIONAL[@]} -ge 2 ]]; then
  OUTPUT_DIR="${POSITIONAL[1]}"
fi
if [[ ${#POSITIONAL[@]} -gt 2 ]]; then
  echo "Error: Too many positional arguments." >&2
  usage >&2
  exit 1
fi

if [[ ! -d "${INPUT_DIR}" ]]; then
  echo "Error: Input directory does not exist: ${INPUT_DIR}" >&2
  exit 1
fi

DEB_FILES=()
while IFS= read -r -d '' deb_file; do
  DEB_FILES+=("${deb_file}")
done < <(find "${INPUT_DIR}" -type f -name '*.deb' -print0 | sort -z)

if [[ ${#DEB_FILES[@]} -eq 0 ]]; then
  echo "Error: No .deb files found under ${INPUT_DIR}" >&2
  exit 1
fi

mkdir -p "${OUTPUT_DIR}"
OUTPUT_DIR="$(cd "${OUTPUT_DIR}" && pwd)"

if [[ "${CLEAN_OUTPUT}" -eq 1 ]]; then
  rm -rf \
    "${OUTPUT_DIR}/pool" \
    "${OUTPUT_DIR}/dists" \
    "${OUTPUT_DIR}/gitbrief-archive-keyring.gpg" \
    "${OUTPUT_DIR}/gitbrief-archive-keyring.asc" \
    "${OUTPUT_DIR}/install.sh" \
    "${OUTPUT_DIR}/README.md" \
    "${OUTPUT_DIR}/index.html"
fi

get_deb_package_name() {
  local deb_path="$1"
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb -f "${deb_path}" Package
    return 0
  fi
  python3 - "${deb_path}" <<'PY'
import io, subprocess, sys, tarfile

deb_path = sys.argv[1]
def read_ar_control(path):
    with open(path, 'rb') as f:
        magic = f.read(8)
        if magic != b'!<arch>\n':
            raise RuntimeError(f"Not an ar archive: {path}")
        while True:
            hdr = f.read(60)
            if not hdr:
                break
            if len(hdr) < 60:
                break
            name = hdr[:16].decode('ascii', 'replace').strip().rstrip('/')
            size = int(hdr[48:58].decode('ascii').strip())
            data = f.read(size)
            if size % 2 == 1:
                f.read(1)
            if name.startswith('control.tar'):
                return name, data
    raise RuntimeError(f"control.tar not found in {path}")

name, data = read_ar_control(deb_path)
if name.endswith('.zst'):
    raw = subprocess.check_output(['zstd', '-dc'], input=data)
    tf = tarfile.open(fileobj=io.BytesIO(raw), mode='r:')
else:
    tf = tarfile.open(fileobj=io.BytesIO(data), mode='r:*')
for member in tf.getmembers():
    if member.name in ('./control', 'control'):
        txt = tf.extractfile(member).read().decode('utf-8')
        for line in txt.splitlines():
            if line.startswith('Package:'):
                print(line.split(':', 1)[1].strip())
                sys.exit(0)
raise RuntimeError(f"Package field missing in {deb_path}")
PY
}

# Collect .deb files into pool/<component>/<initial>/<package>/
NORMALIZE_SCRIPT="${SCRIPT_DIR}/../debian/normalize-deb.sh"
STAGING_TMP="$(mktemp -d)"
cleanup_all() {
  popd >/dev/null 2>&1 || true
  rm -rf "${STAGING_TMP}"
}
trap cleanup_all EXIT

for deb_file in "${DEB_FILES[@]}"; do
  working_deb="${deb_file}"
  pkg_name="$(get_deb_package_name "${working_deb}")"
  if [[ "${pkg_name}" == "git-brief" && -x "${NORMALIZE_SCRIPT}" ]] && command -v dpkg-deb >/dev/null 2>&1; then
    "${NORMALIZE_SCRIPT}" "${working_deb}" "${STAGING_TMP}"
    pkg_ver="$(dpkg-deb -f "${working_deb}" Version)"
    pkg_arch="$(dpkg-deb -f "${working_deb}" Architecture)"
    working_deb="${STAGING_TMP}/gitbrief_${pkg_ver}_${pkg_arch}.deb"
    pkg_name="gitbrief"
  fi
  if [[ -z "${pkg_name}" ]]; then
    pkg_name="gitbrief"
  fi
  if [[ "${pkg_name}" == lib* && ${#pkg_name} -ge 4 ]]; then
    prefix="${pkg_name:0:4}"
  else
    prefix="${pkg_name:0:1}"
  fi
  pool_subdir="${OUTPUT_DIR}/pool/${COMPONENT}/${prefix}/${pkg_name}"
  mkdir -p "${pool_subdir}"
  dest_file="${pool_subdir}/$(basename "${working_deb}")"
  if [[ "$(cd "$(dirname "${working_deb}")" && pwd)/$(basename "${working_deb}")" != "${dest_file}" ]]; then
    cp -f "${working_deb}" "${dest_file}"
  fi
  echo "Collected: $(basename "${working_deb}") -> pool/${COMPONENT}/${prefix}/${pkg_name}/"
done

python_scanpackages() {
  local pool_rel="$1"
  local arch="$2"
  local out_file="$3"
  python3 - "${pool_rel}" "${arch}" "${out_file}" <<'PY'
import hashlib, io, os, subprocess, sys, tarfile

pool_rel, target_arch, out_file = sys.argv[1], sys.argv[2], sys.argv[3]

def read_control(deb_path):
    with open(deb_path, 'rb') as f:
        if f.read(8) != b'!<arch>\n':
            raise RuntimeError(f"Invalid .deb archive: {deb_path}")
        while True:
            hdr = f.read(60)
            if not hdr or len(hdr) < 60:
                break
            name = hdr[:16].decode('ascii', 'replace').strip().rstrip('/')
            size = int(hdr[48:58].decode('ascii').strip())
            data = f.read(size)
            if size % 2 == 1:
                f.read(1)
            if name.startswith('control.tar'):
                if name.endswith('.zst'):
                    raw = subprocess.check_output(['zstd', '-dc'], input=data)
                    tf = tarfile.open(fileobj=io.BytesIO(raw), mode='r:')
                else:
                    tf = tarfile.open(fileobj=io.BytesIO(data), mode='r:*')
                for member in tf.getmembers():
                    if member.name in ('./control', 'control'):
                        return tf.extractfile(member).read().decode('utf-8').strip('\n')
    raise RuntimeError(f"control file missing in {deb_path}")

def parse_arch(control_text):
    for line in control_text.splitlines():
        if line.startswith('Architecture:'):
            return line.split(':', 1)[1].strip()
    return ''

deb_paths = []
for root, _, files in os.walk(pool_rel):
    for fn in sorted(files):
        if fn.endswith('.deb'):
            deb_paths.append(os.path.join(root, fn))
deb_paths.sort()

stanzas = []
for deb_path in deb_paths:
    ctrl = read_control(deb_path)
    pkg_arch = parse_arch(ctrl)
    if pkg_arch not in (target_arch, 'all'):
        continue
    raw = open(deb_path, 'rb').read()
    rel_path = deb_path.replace(os.sep, '/')
    stanza_lines = [ctrl]
    stanza_lines.append(f"Filename: {rel_path}")
    stanza_lines.append(f"Size: {len(raw)}")
    stanza_lines.append(f"MD5sum: {hashlib.md5(raw).hexdigest()}")
    stanza_lines.append(f"SHA1: {hashlib.sha1(raw).hexdigest()}")
    stanza_lines.append(f"SHA256: {hashlib.sha256(raw).hexdigest()}")
    stanza_lines.append(f"SHA512: {hashlib.sha512(raw).hexdigest()}")
    stanzas.append('\n'.join(stanza_lines))

with open(out_file, 'w', encoding='utf-8') as f:
    if stanzas:
        f.write('\n\n'.join(stanzas) + '\n')
PY
}

python_generate_release() {
  local dist_dir="$1"
  local out_file="$2"
  python3 - "${dist_dir}" "${out_file}" "${ORIGIN}" "${LABEL}" "${SUITE}" "${ARCHES}" "${COMPONENT}" "${DESCRIPTION}" <<'PY'
import email.utils, hashlib, os, sys

dist_dir, out_file, origin, label, suite, arches, components, description = sys.argv[1:9]

files = []
for root, _, filenames in os.walk(dist_dir):
    for fn in filenames:
        if fn in ('Release', 'Release.gpg', 'InRelease'):
            continue
        full = os.path.join(root, fn)
        rel = os.path.relpath(full, dist_dir).replace(os.sep, '/')
        files.append((rel, full))
files.sort(key=lambda item: item[0])

lines = [
    f"Origin: {origin}",
    f"Label: {label}",
    f"Suite: {suite}",
    f"Codename: {suite}",
    f"Date: {email.utils.formatdate(usegmt=True)}",
    f"Architectures: {arches}",
    f"Components: {components}",
    f"Description: {description}",
]

def add_digest_section(header, algo_name):
    lines.append(f"{header}:")
    for rel, full in files:
        data = open(full, 'rb').read()
        digest = getattr(hashlib, algo_name)(data).hexdigest()
        lines.append(f" {digest} {len(data):16d} {rel}")

add_digest_section("MD5Sum", "md5")
add_digest_section("SHA1", "sha1")
add_digest_section("SHA256", "sha256")
add_digest_section("SHA512", "sha512")

with open(out_file, 'w', encoding='utf-8') as f:
    f.write('\n'.join(lines) + '\n')
PY
}

pushd "${OUTPUT_DIR}" >/dev/null

DIST_REL="dists/${SUITE}"
rm -f "${DIST_REL}/Release" "${DIST_REL}/Release.gpg" "${DIST_REL}/InRelease"

for arch in ${ARCHES}; do
  bin_dir="${DIST_REL}/${COMPONENT}/binary-${arch}"
  mkdir -p "${bin_dir}"

  cat > "${bin_dir}/Release" <<EOF
Archive: ${SUITE}
Component: ${COMPONENT}
Origin: ${ORIGIN}
Label: ${LABEL}
Architecture: ${arch}
EOF

  if command -v dpkg-scanpackages >/dev/null 2>&1; then
    dpkg-scanpackages --multiversion --arch "${arch}" "pool/${COMPONENT}" > "${bin_dir}/Packages"
  else
    echo "Notice: dpkg-scanpackages not found; using Python fallback for binary-${arch}/Packages."
    python_scanpackages "pool/${COMPONENT}" "${arch}" "${bin_dir}/Packages"
  fi
  gzip -9cn "${bin_dir}/Packages" > "${bin_dir}/Packages.gz"
  pkg_count="$(grep -c '^Package:' "${bin_dir}/Packages" || true)"
  echo "Indexed ${pkg_count} package(s) for ${arch} -> ${bin_dir}/Packages{,.gz}"
done

TMP_RELEASE="$(mktemp)"
if command -v apt-ftparchive >/dev/null 2>&1; then
  apt-ftparchive \
    -o "APT::FTPArchive::Release::Origin=${ORIGIN}" \
    -o "APT::FTPArchive::Release::Label=${LABEL}" \
    -o "APT::FTPArchive::Release::Suite=${SUITE}" \
    -o "APT::FTPArchive::Release::Codename=${SUITE}" \
    -o "APT::FTPArchive::Release::Architectures=${ARCHES}" \
    -o "APT::FTPArchive::Release::Components=${COMPONENT}" \
    -o "APT::FTPArchive::Release::Description=${DESCRIPTION}" \
    release "${DIST_REL}" > "${TMP_RELEASE}"
else
  echo "Notice: apt-ftparchive not found; using Python fallback for ${DIST_REL}/Release."
  python_generate_release "${DIST_REL}" "${TMP_RELEASE}"
fi
mv "${TMP_RELEASE}" "${DIST_REL}/Release"
chmod 0644 "${DIST_REL}/Release"

if [[ -n "${GPG_KEY_ID}" ]]; then
  if ! command -v gpg >/dev/null 2>&1; then
    echo "Error: GPG_KEY_ID is set (${GPG_KEY_ID}) but gpg is not installed." >&2
    exit 1
  fi
  GPG_ARGS=(--batch --yes --digest-algo SHA256 --default-key "${GPG_KEY_ID}")
  if [[ -n "${GPG_PASSPHRASE}" ]]; then
    GPG_ARGS+=(--pinentry-mode loopback --passphrase-fd 0)
    printf '%s\n' "${GPG_PASSPHRASE}" | gpg "${GPG_ARGS[@]}" --clearsign -o "${DIST_REL}/InRelease" "${DIST_REL}/Release"
    printf '%s\n' "${GPG_PASSPHRASE}" | gpg "${GPG_ARGS[@]}" -abs -o "${DIST_REL}/Release.gpg" "${DIST_REL}/Release"
  else
    gpg "${GPG_ARGS[@]}" --clearsign -o "${DIST_REL}/InRelease" "${DIST_REL}/Release"
    gpg "${GPG_ARGS[@]}" -abs -o "${DIST_REL}/Release.gpg" "${DIST_REL}/Release"
  fi
  gpg --batch --yes --export "${GPG_KEY_ID}" > "${OUTPUT_DIR}/gitbrief-archive-keyring.gpg"
  gpg --batch --yes --armor --export "${GPG_KEY_ID}" > "${OUTPUT_DIR}/gitbrief-archive-keyring.asc"
  echo "Signed Release -> ${DIST_REL}/{InRelease,Release.gpg} and exported gitbrief-archive-keyring.{gpg,asc}"
else
  rm -f "${OUTPUT_DIR}/gitbrief-archive-keyring.gpg" "${OUTPUT_DIR}/gitbrief-archive-keyring.asc"
  echo "Notice: GPG_KEY_ID is not set; generated unsigned APT repository."
fi

# Bundle installer script & documentation into repository root (ideal for GitHub Pages / archive upload)
if [[ -f "${SCRIPT_DIR}/install.sh" ]]; then
  cp -f "${SCRIPT_DIR}/install.sh" "${OUTPUT_DIR}/install.sh"
  chmod 0755 "${OUTPUT_DIR}/install.sh"
fi
if [[ -f "${SCRIPT_DIR}/README.md" ]]; then
  cp -f "${SCRIPT_DIR}/README.md" "${OUTPUT_DIR}/README.md"
fi

cat > "${OUTPUT_DIR}/index.html" <<'EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GitBrief APT Repository</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 3rem auto; padding: 0 1.25rem; line-height: 1.6; color: #1f2937; }
    pre { background: #111827; color: #f9fafb; padding: 1rem; border-radius: 8px; overflow-x: auto; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <h1>GitBrief APT Repository</h1>
  <p>Official Debian/Ubuntu APT repository for <strong>GitBrief</strong> (<code>amd64</code> / <code>arm64</code>).</p>
  <h2>Quick Install</h2>
  <pre><code>curl -fsSL https://gitbrief-dev.github.io/gitbrief/install.sh | bash</code></pre>
  <h2>Manual APT Setup</h2>
  <p>See <a href="./README.md">README.md</a> or download <code>.deb</code> artifacts from <a href="https://github.com/gitbrief-dev/gitbrief/releases">GitHub Releases</a>.</p>
</body>
</html>
EOF

echo "APT repository built successfully at: ${OUTPUT_DIR}"
