#!/usr/bin/env bash
# The Vigyl GitHub Action (action.yml runs this). Two modes:
#
#   check  npx @vigylx/cli@<version> doctor on the runner, and optionally
#          vigyl analyze --json on a failure log; both go to the job summary.
#   heal   POST /v1/commands to a running Vigyl daemon's REST API. A command
#          that needs approval is reported as waiting for a person: an API key
#          cannot approve, and nothing here tries to.
#
# Every input arrives as an environment variable set by action.yml, never
# spliced into this text, so an input cannot become shell. Nothing is eval'd.
# The API key is never echoed, never put on a command line (curl reads it from
# stdin), and is masked before anything else can print.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
helper="$here/vigyl-json.js"

fail() {
  echo "::error title=Vigyl::$1"
  exit 1
}

# Values written to GITHUB_OUTPUT are checked by the caller to be one line of
# safe characters, so a server cannot add an output of its own.
set_output() {
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "$1=$2" >> "$GITHUB_OUTPUT"
  fi
}

summary() {
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    cat >> "$GITHUB_STEP_SUMMARY"
  else
    cat > /dev/null
  fi
}

# Print a file to the log with workflow commands switched off around it, so a
# line like "::add-mask::" or "::set-output" in command output does nothing.
print_inert() {
  local token
  token="$(node "$helper" token)"
  echo "::stop-commands::$token"
  cat "$1"
  echo
  echo "::$token::"
}

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/vigyl-action.XXXXXX")"
trap 'rm -rf "$work"' EXIT

mode="${VIGYL_MODE:-check}"
case "$mode" in
  check | heal) ;;
  *) fail "mode must be check or heal." ;;
esac

# --- check ------------------------------------------------------------------

run_check() {
  local version="${VIGYL_VERSION:-}"
  if [[ ! "$version" =~ ^[0-9]{1,4}[.][0-9]{1,4}[.][0-9]{1,4}(-[0-9A-Za-z.]{1,32})?$ ]]; then
    fail "version must be an exact release such as 1.3.0 (no ranges, no latest)."
  fi

  local doctor="${VIGYL_DOCTOR:-pty}"
  local -a doctor_args=(doctor)
  case "$doctor" in
    pty) doctor_args+=(--pty) ;;
    offline) doctor_args+=(--offline) ;;
    full) ;;
    *) fail "doctor must be pty, offline or full." ;;
  esac

  local log="${VIGYL_FAILURE_LOG:-}"
  if [[ -n "$log" ]]; then
    if (( ${#log} > 4096 )); then fail "failure-log is too long."; fi
    if [[ "$log" == -* ]]; then fail "failure-log must not start with a dash."; fi
    if [[ ! -f "$log" ]]; then fail "failure-log is not a file on the runner."; fi
  fi

  local -a cli=(npx --yes "@vigylx/cli@$version")
  local doctor_out="$work/doctor.txt"
  local doctor_code=0
  NO_COLOR=1 FORCE_COLOR=0 "${cli[@]}" "${doctor_args[@]}" > "$doctor_out" 2>&1 || doctor_code=$?
  print_inert "$doctor_out"
  set_output doctor-exit "$doctor_code"
  node "$helper" summary-check "$doctor_out" "$doctor_code" "$version" "$doctor" | summary

  local analyze_code=0
  if [[ -n "$log" ]]; then
    local analyze_out="$work/analyze.json"
    NO_COLOR=1 FORCE_COLOR=0 "${cli[@]}" analyze "--file=$log" --json > "$analyze_out" 2> "$work/analyze.err" || analyze_code=$?
    print_inert "$work/analyze.err"
    set_output analyze-exit "$analyze_code"
    node "$helper" summary-analyze "$analyze_out" "$analyze_code" | summary
  fi

  if (( doctor_code != 0 )); then fail "vigyl doctor reported a failure (exit $doctor_code). See the job summary."; fi
  if (( analyze_code != 0 )); then fail "vigyl analyze could not analyse the log (exit $analyze_code)."; fi
  set_output status passed
}

# --- heal -------------------------------------------------------------------

# One request. Prints the HTTP status; the body lands in $3; fails when curl does. The key goes to
# curl on stdin as a config line, so it is never in any process's arguments.
api_request() {
  local method="$1" url="$2" out="$3" body="${4:-}"
  local -a args=(--config - --silent --show-error --proto =https --tlsv1.2
    --connect-timeout 15 --max-time 60 --output "$out" --write-out "%{http_code}" -X "$method")
  if [[ -n "$body" ]]; then
    args+=(-H "Content-Type: application/json" --data-binary "@$body")
  fi
  local code
  printf 'header = "Authorization: Bearer %s"' "$VIGYL_API_KEY" | curl "${args[@]}" "$url"
}

run_heal() {
  local key="${VIGYL_API_KEY:-}"
  if [[ -z "$key" ]]; then fail "api-key is required in heal mode (from a secret)."; fi
  if [[ ! "$key" =~ ^vgk_[A-Za-z0-9_-]{43}$ ]]; then
    fail "api-key is not a Vigyl API key (vgk_ and 43 more characters; see vigyl api-key create)."
  fi
  echo "::add-mask::$key"

  local base="${VIGYL_API_URL:-}"
  if [[ -z "$base" ]]; then fail "api-url is required in heal mode."; fi
  if [[ ! "$base" =~ ^https://[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?(/[A-Za-z0-9._~-]{1,64}){0,8}/?$ ]]; then
    fail "api-url must be https://host[:port][/path]. Plain http is refused: the key would cross the network in the clear."
  fi
  base="${base%/}"
  base="${base%/v1}"
  local endpoint="$base/v1/commands"

  local command="${VIGYL_COMMAND:-}"
  local trimmed="${command#"${command%%[![:space:]]*}"}"
  if [[ -z "$trimmed" ]]; then fail "command is required in heal mode."; fi
  if (( ${#command} > 2000 )); then fail "command is 2000 characters at most."; fi
  if [[ "$command" == *[[:cntrl:]]* ]]; then fail "command must be one line with no control characters."; fi

  local wait="${VIGYL_WAIT_SECONDS:-0}"
  if [[ ! "$wait" =~ ^[0-9]{1,4}$ ]] || (( 10#$wait > 3600 )); then
    fail "wait-seconds must be a whole number from 0 to 3600."
  fi
  wait=$(( 10#$wait ))

  local body="$work/body.json" resp="$work/response.json"
  node "$helper" body > "$body"
  local code
  code="$(api_request POST "$endpoint" "$resp" "$body")" || fail "Could not reach the Vigyl API at the api-url given."

  local status id
  status="$(node "$helper" field "$resp" status)"
  id="$(node "$helper" field "$resp" id)"

  # Still running, or waiting for a person: poll the same command, read-only.
  local poll="${VIGYL_POLL_SECONDS:-10}"
  if [[ ! "$poll" =~ ^[0-9]{1,3}$ ]]; then poll=10; fi
  local deadline=$(( SECONDS + wait ))
  while [[ "$status" == running || "$status" == approval_required ]] && [[ -n "$id" ]] && (( SECONDS < deadline )); do
    sleep "$poll"
    code="$(api_request GET "$endpoint/$id" "$resp")" || fail "Lost the Vigyl API while polling the command."
    status="$(node "$helper" field "$resp" status)"
  done

  set_output http-status "$code"
  set_output status "${status:-error}"
  set_output command-id "$id"
  set_output approval-id "$(node "$helper" field "$resp" approvalId)"
  node "$helper" summary-heal "$resp" "$code" | summary

  case "$status" in
    completed | tool_result)
      if [[ "$(node "$helper" field "$resp" success)" == true ]]; then
        echo "Vigyl ran the request."
        return 0
      fi
      fail "The request ran and failed. See the job summary."
      ;;
    approval_required)
      echo "::notice title=Vigyl::Waiting for a person: approve or deny it on your phone or Telegram. This action cannot approve, and neither can an API key."
      return 0
      ;;
    running)
      echo "::notice title=Vigyl::Still running on the server. Poll it with the command-id output, or raise wait-seconds."
      return 0
      ;;
    *)
      fail "Vigyl answered $code ($(node "$helper" field "$resp" problem)). See the job summary."
      ;;
  esac
}

if [[ "$mode" == check ]]; then
  run_check
else
  run_heal
fi
