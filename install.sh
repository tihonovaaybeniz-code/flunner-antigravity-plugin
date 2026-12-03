#!/usr/bin/env bash
set -euo pipefail

REPO="${FLUNNER_REPO:-tihonovaaybeniz-code/flunner-antigravity-plugin}"
INSTALL_DIR="${FLUNNER_INSTALL_DIR:-$HOME/.gemini/config/plugins/flunner}"
VERSION="latest"
FROM_SOURCE=0
UNINSTALL=0

usage() {
  cat <<'EOF'
Flunner Antigravity Plugin Installer

Usage:
  install.sh [options]

Options:
  --version <tag>   Install a specific release tag (e.g. v0.1.0). Default: latest
  --from-source     Clone repository and build locally instead of downloading release tarball
  --dir <path>      Target install directory (default: ~/.gemini/config/plugins/flunner)
  --uninstall       Remove the installed Flunner plugin
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:?missing value for --version}"
      shift 2
      ;;
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --dir)
      INSTALL_DIR="${2:?missing value for --dir}"
      shift 2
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
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$UNINSTALL" -eq 1 ]]; then
  if [[ -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    echo "[flunner] Uninstalled plugin from: $INSTALL_DIR"
  else
    echo "[flunner] Nothing to uninstall at: $INSTALL_DIR"
  fi
  exit 0
fi

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

install_from_release() {
  local api_url download_url archive_path
  if [[ "$VERSION" == "latest" ]]; then
    api_url="https://api.github.com/repos/${REPO}/releases/latest"
  else
    api_url="https://api.github.com/repos/${REPO}/releases/tags/${VERSION}"
  fi

  echo "[flunner] Checking GitHub Release (${VERSION}) from ${REPO}..."
  local release_json
  if ! release_json="$(curl -fsSL -H "Accept: application/vnd.github+json" "$api_url" 2>/dev/null)"; then
    return 1
  fi

  download_url="$(printf '%s' "$release_json" | grep -Eo 'https://github\.com/[^"]+/flunner-plugin-[^"]+\.tar\.gz' | head -n 1 || true)"
  if [[ -z "$download_url" ]]; then
    return 1
  fi

  archive_path="${TMP_DIR}/flunner-plugin.tar.gz"
  echo "[flunner] Downloading ${download_url}..."
  curl -fsSL "$download_url" -o "$archive_path"

  mkdir -p "${TMP_DIR}/extract"
  tar -xzf "$archive_path" -C "${TMP_DIR}/extract"

  local src_plugin_dir=""
  if [[ -f "${TMP_DIR}/extract/plugin.json" ]]; then
    src_plugin_dir="${TMP_DIR}/extract"
  elif [[ -f "${TMP_DIR}/extract/plugin/plugin.json" ]]; then
    src_plugin_dir="${TMP_DIR}/extract/plugin"
  else
    echo "[flunner] Error: invalid release archive (plugin.json not found)" >&2
    return 1
  fi

  mkdir -p "$(dirname "$INSTALL_DIR")"
  rm -rf "$INSTALL_DIR"
  cp -R "$src_plugin_dir" "$INSTALL_DIR"
  return 0
}

install_from_source() {
  if ! command -v git >/dev/null 2>&1; then
    echo "[flunner] Error: git is required for --from-source installation." >&2
    exit 1
  fi
  if ! command -v npm >/dev/null 2>&1; then
    echo "[flunner] Error: Node.js (>=20) and npm are required for --from-source installation." >&2
    exit 1
  fi

  local repo_url="https://github.com/${REPO}.git"
  echo "[flunner] Cloning ${repo_url}..."
  if [[ "$VERSION" != "latest" ]]; then
    git clone --depth 1 --branch "$VERSION" "$repo_url" "${TMP_DIR}/repo"
  else
    git clone --depth 1 "$repo_url" "${TMP_DIR}/repo"
  fi

  echo "[flunner] Installing dependencies and building plugin..."
  (
    cd "${TMP_DIR}/repo"
    npm ci
    npm run build
  )

  mkdir -p "$(dirname "$INSTALL_DIR")"
  rm -rf "$INSTALL_DIR"
  cp -R "${TMP_DIR}/repo/plugin" "$INSTALL_DIR"
}

if [[ "$FROM_SOURCE" -eq 1 ]]; then
  install_from_source
else
  if ! install_from_release; then
    echo "[flunner] Release archive unavailable, falling back to source build..."
    install_from_source
  fi
fi

# Verify installed artifacts
for required in "plugin.json" "mcp_config.json" "bin/server.mjs" "ui/app.html" "skills/flunner/SKILL.md"; do
  if [[ ! -f "${INSTALL_DIR}/${required}" ]]; then
    echo "[flunner] Verification failed: missing ${INSTALL_DIR}/${required}" >&2
    exit 1
  fi
done

echo ""
echo "[flunner] Installed successfully to: ${INSTALL_DIR}"
if command -v agy >/dev/null 2>&1; then
  agy plugin validate --strict "$INSTALL_DIR" || true
fi
echo ""
echo "Next steps in Antigravity:"
echo "  1. Open Customizations -> Plugins and enable Flunner (customization://flunner)"
echo "  2. Send a prompt such as: \"打开 Flunner 工作台并列出我当前的项目\""
