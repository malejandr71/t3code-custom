#!/usr/bin/env bash
# Local scheduled runner for semi-automated Chromium upstream rebase.
# Usage:
#   ./chromium/schedule_rebase.sh [--channel extended|stable] [--ai-fix] [--draft-pr]
#
# Environment variables (can be placed in repo-root .env, which is gitignored):
#   MOLTSKIN_CHROMIUM_SRC     Path to local Chromium src/ git checkout (required for rebase)
#   MOLTSKIN_REBASE_API_KEY   Optional OpenAI-compatible API key for --ai-fix
#   MOLTSKIN_REBASE_API_BASE  Optional API base URL (default: https://api.deepseek.com/v1)
#   MOLTSKIN_REBASE_MODEL     Optional model name (default: deepseek-chat)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOG_DIR="${REPO_ROOT}/data/rebase-logs"
mkdir -p "${LOG_DIR}"
TS="$(date +%Y%m%d-%H%M%S)"
LOG_FILE="${LOG_DIR}/rebase-${TS}.log"
REPORT_FILE="${LOG_DIR}/report-${TS}.json"

# Load local .env if present (never committed)
if [[ -f "${REPO_ROOT}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${REPO_ROOT}/.env"
  set +a
fi

CHANNEL="${MOLTSKIN_REBASE_CHANNEL:-stable}"
AI_FIX_FLAG=""
DRAFT_PR_FLAG=""

for arg in "$@"; do
  case "${arg}" in
    --ai-fix) AI_FIX_FLAG="--ai-fix" ;;
    --draft-pr) DRAFT_PR_FLAG="--draft-pr" ;;
    --channel=*) CHANNEL="${arg#*=}" ;;
  esac
done

PYTHON_BIN="${REPO_ROOT}/.venv/bin/python"
if [[ ! -x "${PYTHON_BIN}" ]]; then
  PYTHON_BIN="$(command -v python3)"
fi

notify_macos() {
  local title="$1"
  local message="$2"
  if command -v osascript >/dev/null 2>&1; then
    osascript -e "display notification \"${message//\"/\\\"}\" with title \"${title//\"/\\\"}\"" >/dev/null 2>&1 || true
  fi
}

{
  echo "[${TS}] Checking Chromium upstream (channel=${CHANNEL})..."
  CHECK_JSON="$("${PYTHON_BIN}" "${SCRIPT_DIR}/rebase_upstream.py" check --channel "${CHANNEL}" --json)"
  echo "${CHECK_JSON}"

  NEEDS_UPGRADE="$("${PYTHON_BIN}" -c 'import json,sys; print("1" if json.loads(sys.argv[1])["needs_upgrade"] else "0")' "${CHECK_JSON}")"
  if [[ "${NEEDS_UPGRADE}" != "1" ]]; then
    echo "[${TS}] Chromium pin is up-to-date. Exiting with 0 token cost."
    exit 0
  fi

  TARGET_VERSION="$("${PYTHON_BIN}" -c 'import json,sys; print(json.loads(sys.argv[1])["latest_version"])' "${CHECK_JSON}")"
  TARGET_COMMIT="$("${PYTHON_BIN}" -c 'import json,sys; print(json.loads(sys.argv[1])["latest_commit"])' "${CHECK_JSON}")"
  UPGRADE_KIND="$("${PYTHON_BIN}" -c 'import json,sys; print(json.loads(sys.argv[1])["upgrade_kind"])' "${CHECK_JSON}")"

  echo "[${TS}] Upgrade available: ${TARGET_VERSION} (${UPGRADE_KIND}, commit=${TARGET_COMMIT})"

  if [[ -z "${MOLTSKIN_CHROMIUM_SRC:-}" || ! -d "${MOLTSKIN_CHROMIUM_SRC}/.git" ]]; then
    echo "[${TS}] MOLTSKIN_CHROMIUM_SRC is not configured; stopping after check."
    notify_macos "Moltskin Chromium Update" "New ${UPGRADE_KIND}: ${TARGET_VERSION} (set MOLTSKIN_CHROMIUM_SRC to auto-rebase)"
    exit 0
  fi

  echo "[${TS}] Fetching tag ${TARGET_VERSION} in ${MOLTSKIN_CHROMIUM_SRC}..."
  git -C "${MOLTSKIN_CHROMIUM_SRC}" fetch origin "refs/tags/${TARGET_VERSION}:refs/tags/${TARGET_VERSION}" --depth=1 || \
    git -C "${MOLTSKIN_CHROMIUM_SRC}" fetch origin "refs/tags/${TARGET_VERSION}:refs/tags/${TARGET_VERSION}"

  REBASE_CMD=(
    "${PYTHON_BIN}" "${SCRIPT_DIR}/rebase_upstream.py" rebase
    --chromium-dir "${MOLTSKIN_CHROMIUM_SRC}"
    --target-version "${TARGET_VERSION}"
    --target-ref "${TARGET_COMMIT}"
    --report "${REPORT_FILE}"
  )
  if [[ -n "${AI_FIX_FLAG}" ]]; then
    REBASE_CMD+=("${AI_FIX_FLAG}")
  fi

  if "${REBASE_CMD[@]}"; then
    echo "[${TS}] Rebase succeeded cleanly! Exporting patches..."
    EXPORT_CMD=(
      "${PYTHON_BIN}" "${SCRIPT_DIR}/rebase_upstream.py" export
      --chromium-dir "${MOLTSKIN_CHROMIUM_SRC}"
      --base-commit "${TARGET_COMMIT}"
      --target-version "${TARGET_VERSION}"
      --report "${REPORT_FILE}"
    )
    if [[ -n "${DRAFT_PR_FLAG}" ]]; then
      EXPORT_CMD+=("${DRAFT_PR_FLAG}")
    fi
    "${EXPORT_CMD[@]}"
    notify_macos "Moltskin Chromium Rebase OK" "Rebased to ${TARGET_VERSION}. Review Draft PR before merging."
  else
    echo "[${TS}] Rebase stopped with conflicts. Inspect ${REPORT_FILE}"
    notify_macos "Moltskin Chromium Rebase Needs Review" "Conflicts detected for ${TARGET_VERSION}. See ${REPORT_FILE}"
    exit 2
  fi
} 2>&1 | tee -a "${LOG_FILE}"
