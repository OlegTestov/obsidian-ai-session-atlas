#!/bin/zsh
unsetopt XTRACE
source "${0:A:h}/agent-env-lib.zsh" || exit $?
# A login shell can reintroduce these before the launcher runs.
unset OPENCODE_PASSWORD OPENCODE_SERVER_PASSWORD
set -u

APP="${1:-}"
INSTANCE="${2:-}"
# Positional seed grammar after APP and INSTANCE:
#   ""                   Ribbon launch. Reuse an existing mapping when available.
#   new [id] [prompt]    Fresh session. Claude supplies an id and Codex allocates its own.
#   resume id            Open a saved session.
#   fork id              Fork from a saved session. Legacy callers spell it resume-fork.
#   attach job-id        Attach to a Claude background job.
#   restore              Reopen from the registry or start fresh without a first prompt.
SEED_MODE="${3:-}"
SEED_ID="${4:-}"
SEED_PROMPT="${5:-}"
case "$SEED_MODE" in
  ""|resume|resume-fork|fork|new|attach|restore|settings-preview) ;;
  *)
    print -u2 "Unknown start mode: $SEED_MODE"
    exit 64
    ;;
esac

if [[ "$PWD" == *[[:cntrl:]]* ]]; then
  print -u2 "The session folder name contains a control character."
  exit 64
fi
prompt_check="${SEED_PROMPT//[$'\n\r\t']/}"
if [[ "$prompt_check" == *[[:cntrl:]]* ]]; then
  print -u2 "The first prompt contains a control character (such as Escape)."
  exit 64
fi
[[ "$SEED_MODE" == resume-fork ]] && SEED_MODE=fork
SCRIPT_DIR="${0:A:h}"
ATLAS_RUNTIME="${OBS_AGENT_ATLAS_RUNTIME:-${SCRIPT_DIR:h}}"
[[ -d "$ATLAS_RUNTIME/atlas" ]] || ATLAS_RUNTIME="${SCRIPT_DIR:h:h}"
missing_session() { print -u2 "The requested $APP session is unavailable."; return 64; }
# Keep shell utilities available on an empty PATH without changing the agent's environment.
if [[ -z "$PATH" ]]; then
  hash date=/bin/date mkdir=/bin/mkdir mv=/bin/mv ps=/bin/ps rm=/bin/rm rmdir=/bin/rmdir \
       sleep=/bin/sleep awk=/usr/bin/awk cat=/bin/cat sed=/usr/bin/sed stat=/usr/bin/stat \
       tail=/usr/bin/tail touch=/usr/bin/touch tr=/usr/bin/tr seq=/usr/bin/seq
fi
source "$SCRIPT_DIR/agent-argv-lib.zsh"
[[ "$SEED_MODE" == settings-preview ]] || source "$SCRIPT_DIR/agent-registry-lib.zsh"
source "$SCRIPT_DIR/agent-sessions-lib.zsh"
source "$SCRIPT_DIR/agent-process-lib.zsh"
invalid_attach_seed() {
  print -u2 "Not a Claude Code background job id: $SEED_ID"
  exit 64
}

# Extra agent arguments: one line in a file the plugin writes from its settings (e.g. "--chrome").
# A file rather than an environment variable, so tabs opened earlier see it too.
AGENT_ARGS_DIR="${OBS_AGENT_TERMINAL_ARGS_DIR:-$HOME/Library/Application Support/session-atlas/agent-args}"

# Agent Mail: the MCP server Atlas bundles, as launch words the plugin keeps in one line per agent.
MAIL_ARGS_DIR="${OBS_AGENT_MAIL_ARGS_DIR:-$HOME/Library/Application Support/session-atlas/agent-mail-args}"

args_from() {
  args_line=""
  [[ -r "$1/$2" ]] && args_line="$(<"$1/$2")"
  split_args_line
}

mail_args() { args_from "$MAIL_ARGS_DIR" "$1"; }

valid_instance() {
  [[ "$1" =~ '^[A-Za-z0-9_.-]{1,96}$' ]]
}

list_sessions() {
  if [[ ! -s "$REGISTRY" ]]; then
    print "No managed Obsidian agent resume mappings."
    return 0
  fi

  awk -F '\t' -v vault="$VAULT_ROOT" '
    $4 == vault {
      printf "%-6s instance=%s session=%s updated=%s\n", $1, $2, $3, $5
    }
  ' "$REGISTRY"
}

new_uuid() {
  /usr/bin/uuidgen | tr '[:upper:]' '[:lower:]'
}

if [[ "$APP" == "list" ]]; then
  [[ "$SEED_MODE" == attach ]] && invalid_attach_seed
  list_sessions
  exit 0
fi

load_agent_patterns || exit 64
if [[ -z "$APP" || -z "${ATLAS_ID_PATTERNS[$APP]-}" ]]; then
  print -u2 "Unknown agent: ${APP:-<missing>}"
  exit 64
fi
module="${ATLAS_AGENT_MODULES[$APP]-}"
if [[ -z "$module" || ! -f "$SCRIPT_DIR/$module" ]]; then
  print -u2 "Agent $APP does not support terminal launch"
  exit 64
fi
if [[ -n "$SEED_MODE" && "$SEED_MODE" != restore && "$SEED_MODE" != settings-preview &&
      " ${ATLAS_LAUNCH_MODES[$APP]} " != *" $SEED_MODE "* ]]; then
  invalid_attach_seed
fi
if [[ "$SEED_MODE" == attach ]] && ! valid_job_id "$SEED_ID" "$APP"; then
  invalid_attach_seed
fi

# A launch adapter defines: banner(), find_session() -> current id on stdout,
# run(instance, start_epoch) -> exit status, exit_hint(session_id) -> shell text.
source "$SCRIPT_DIR/$module" || exit 64
if [[ "$SEED_MODE" == settings-preview ]]; then
  local -a reply mail
  local -a preview_labels
  local preview_prefix=0 preview_count=0
  mail_args "$APP"
  mail=("${reply[@]}")
  args_line=""
  IFS= read -r args_line
  check_args_quoting || exit 66
  split_args_line
  check_user_args "$APP" || exit $?
  [[ -z "$SEED_ID" ]] && exit 0
  preview_count=${#reply}
  if (( $+functions[agent_preview] )); then
    agent_preview "${reply[@]}"
  fi
  exit $?
fi
for member in agent_banner agent_find_session agent_run agent_exit_hint; do
  if (( ! $+functions[$member] )); then
    print -u2 "Agent $APP launcher is missing $member"
    exit 64
  fi
done

if [[ -z "$INSTANCE" ]]; then
  INSTANCE="${APP}-$(date +%s)-$(new_uuid)"
fi
if ! valid_instance "$INSTANCE"; then
  print -u2 "Invalid $APP terminal instance id: $INSTANCE"
  exit 64
fi

START_EPOCH="$(date +%s)"
export OBS_AGENT_LAUNCH_ATTEMPT="${OBS_AGENT_LAUNCH_ATTEMPT:-$(new_uuid | tr -d -)}"
export OBS_AGENT_LAUNCH_MODE="$SEED_MODE" OBS_AGENT_LAUNCH_SEED="$SEED_ID"
DUPLICATE_TAB=""
EXIT_HINT=""

launch_agent() {
  # The agent chooses how to open the mapped session and how to check ownership before it runs.
  local MAPPED_SESSION="$(agent_find_session)"
  local -a reply mail
  local args_line
  if [[ "$SEED_MODE" == restore && -n "${OBS_AGENT_IGNORE_RESTORE_MAPPING:-}" ]]; then
    MAPPED_SESSION=""
    upsert_resume_id "$APP" "$INSTANCE" ""
  fi
  mail_args "$APP"
  mail=("${reply[@]}")
  agent_run "$INSTANCE" "$START_EPOCH"
}

agent_banner
launch_agent
result=$?
if [[ "$OBS_AGENT_LAUNCH_ATTEMPT" =~ '^[0-9a-f]{32}$' ]]; then
  (umask 077; print -r -- "$OBS_AGENT_LAUNCH_ATTEMPT $result $EPOCHREALTIME" >| "$STATE_DIR/$INSTANCE.exited")
fi

# The agent may exit without restoring the terminal (mouse captured so selection fails, bracketed
# paste, alternate screen). Reset to the state before it started.
printf '\e[?1000l\e[?1002l\e[?1003l\e[?1006l\e[?1004l\e[?2004l\e[?1049l\e[?25h'

# The agent prints its own hint on the alternate screen, which the reset above discards.
# Read the current mapping: /resume or a fork may have changed it since this tab started.
if [[ -z "$DUPLICATE_TAB" ]]; then
  resume_id="$(agent_find_session)"
  if valid_id "$APP" "$resume_id"; then
    EXIT_HINT="$(agent_exit_hint "$resume_id")"
  fi
fi

if [[ -n "$EXIT_HINT" ]]; then
  printf '\n\e[90mResume this session with:\n%s\e[0m\n' "$EXIT_HINT"
fi

# Tests and automation: no shell after the agent exits. A duplicate tab is about to be closed.
[[ -n "${OBS_AGENT_TERMINAL_NO_SHELL:-}${DUPLICATE_TAB:-}" ]] && exit "$result"
print
print "Agent exited. This shell is kept open for manual commands."
exec zsh -l -i
