agent_banner() { print "Starting OpenCode terminal instance: $INSTANCE"; }
agent_find_session() { :; }
agent_exit_hint() { :; }

opencode_python() (
  cd -- "$ATLAS_RUNTIME" || return 1
  exec "$OBS_AGENT_ATLAS_PYTHON" -I -B -c '
import os, runpy, sys
sys.path.insert(0, os.getcwd())
runpy.run_module("atlas.opencode_tabs", run_name="__main__", alter_sys=True)
' "$@"
)

agent_preview() {
  local REPLY
  agent_command
  opencode_python --settings-preview "$REPLY" "$SEED_ID" "${ATLAS_AGENT_INTERPRETER}" "$@"
}

agent_run() {
  if [[ -z "${OBS_AGENT_ATLAS_PYTHON:-}" ]]; then
    print -u2 "OpenCode requires a configured Python interpreter. Check Atlas settings."
    return 64
  fi
  local tab_package="$ATLAS_RUNTIME/opencode-tab"
  [[ -d "$tab_package" ]] || tab_package="$ATLAS_RUNTIME/obsidian-plugin/opencode-tab"
  local atlas_home="${OBS_AGENT_ATLAS_HOME:-${ATLAS_HOME:-}}"
  local attempt="${OBS_AGENT_OPENCODE_ATTEMPT:-$OBS_AGENT_LAUNCH_ATTEMPT}"
  read_user_args || return $?
  local result=1
  local launched=0
  if check_user_args "$APP"; then
    launched=1
    opencode_tui "$atlas_home" "$attempt" "$tab_package" "${reply[@]}"
    result=$?
  fi
  if [[ -n "$atlas_home" && "$attempt" =~ '^[0-9a-f]{32}$' ]]; then
    (umask 077; mkdir -p -- "$atlas_home/opencode-tabs" &&
      print -rn -- "$attempt" >| "$atlas_home/opencode-tabs/$INSTANCE.exited")
    if (( launched )); then
      EXIT_HINT="$(ATLAS_HOME="$atlas_home" opencode_python --exit-hint "$INSTANCE" "$attempt")"
    fi
  fi
  return "$result"
}

opencode_tui() (
  local atlas_home="$1" attempt="$2" tab_package="$3" REPLY
  shift 3
  REPLY=""
  if [[ -n "$ATLAS_AGENT_BIN" ]]; then
    agent_command
    if [[ "$REPLY" != /* || ! -x "$REPLY" ]]; then
      print -ru2 -- "Agent command is missing or is not executable"
      return 64
    fi
  fi
  agent_validate_environment || return $?
  OBS_AGENT_TUI_BIN="$REPLY" OBS_AGENT_TUI_ENV_FD=1 OBS_AGENT_TUI_INTERPRETER="$ATLAS_AGENT_INTERPRETER" \
    ATLAS_HOME="$atlas_home" OBS_AGENT_OPENCODE_ATTEMPT="$attempt" \
    opencode_python "$INSTANCE" "$SEED_MODE" "$SEED_ID" "$tab_package" "$PWD" "$@" 3< <(
      if (( ${#ATLAS_AGENT_ENV} )); then
        printf '%s\0' "${(@)ATLAS_AGENT_ENV}"
      fi
    )
)
