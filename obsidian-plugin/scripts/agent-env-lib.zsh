agent_read_environment() {
  local file="$1" fd name value
  [[ "$file" == /*/agent-launch-??????/env &&
     ! -L "${file:h}" && ! -L "$file" ]] || return 64
  zmodload -F zsh/files b:zf_rm b:zf_rmdir || return 64
  exec {fd}< "$file" || return 64
  {
    builtin zf_rm -f -- "$file" || return 64
    builtin zf_rmdir -- "${file:h}" 2>/dev/null || true
    while IFS= read -r -d '' -u "$fd" name; do
      IFS= read -r -d '' -u "$fd" value || return 64
      ATLAS_AGENT_ENV+=("$name" "$value")
    done
    [[ -z "$name" ]] || return 64
  } always {
    exec {fd}<&-
  }
}

agent_env_name() {
  local LC_ALL=C
  [[ "$1" =~ "$ATLAS_ENV_NAME" && ! "$1" =~ "$ATLAS_ENV_RESERVED" ]] || return 1
  # PATH is an intentional exception. Resolve the executable before setting it.
  [[ "$1" == PATH || "${parameters[$1]-}" != *(special|readonly)* ]]
}

# Consume the handoff before any launcher child can see its name or descriptor.
typeset -ga +x ATLAS_AGENT_ENV=()
if [[ -n "${OBS_AGENT_ENV_FILE:-}" ]]; then
  agent_read_environment "$OBS_AGENT_ENV_FILE" || return $?
fi
unset OBS_AGENT_ENV_FILE

agent_validate_environment() {
  local name value
  for name value in "${(@)ATLAS_AGENT_ENV}"; do
    if ! agent_env_name "$name"; then
      print -ru2 -- "Invalid or reserved agent environment variable: $name"
      return 64
    fi
  done
}

ATLAS_AGENT_BIN="${OBS_AGENT_RESOLVED_BIN:-}"
ATLAS_AGENT_INTERPRETER="${OBS_AGENT_RESOLVED_INTERPRETER:-}"
if [[ "${OBS_AGENT_RESOLVED_HOME_NAME:-}" =~ '^[A-Z_][A-Z0-9_]*$' ]]; then
  export "${OBS_AGENT_RESOLVED_HOME_NAME}=${OBS_AGENT_RESOLVED_HOME}"
fi
unset OBS_AGENT_RESOLVED_BIN OBS_AGENT_RESOLVED_INTERPRETER \
  OBS_AGENT_RESOLVED_HOME_NAME OBS_AGENT_RESOLVED_HOME

agent_command() {
  local -a candidates=("${(@)=ATLAS_COMMANDS[$APP]}")
  local executable
  [[ -n "$ATLAS_AGENT_BIN" ]] && candidates=("$ATLAS_AGENT_BIN")
  for executable in "${candidates[@]}"; do
    if [[ "$executable" == /* ]]; then
      REPLY="$executable"
      return 0
    fi
    REPLY="$(whence -p -- "$executable")" && return 0
  done
  REPLY="${candidates[1]}"
}

agent_exec_path() {
  if [[ -n "$ATLAS_AGENT_INTERPRETER" ]]; then
    exec -- "$ATLAS_AGENT_INTERPRETER" "$@"
  fi
  exec -- "$@"
}

agent_probe() (
  local REPLY
  agent_command
  [[ -n "$ATLAS_AGENT_INTERPRETER" ]] && export PATH="${ATLAS_AGENT_INTERPRETER:h}:$PATH"
  agent_exec_path "$REPLY" "$@"
)

agent_exec() (
  local REPLY ATLAS_EXEC_PATH ATLAS_ENV_KEY ATLAS_ENV_VALUE
  agent_command
  ATLAS_EXEC_PATH="$REPLY"
  agent_validate_environment || return $?
  [[ -n "$ATLAS_AGENT_INTERPRETER" ]] && export PATH="${ATLAS_AGENT_INTERPRETER:h}:$PATH"
  for ATLAS_ENV_KEY ATLAS_ENV_VALUE in "${(@)ATLAS_AGENT_ENV}"; do
    export "$ATLAS_ENV_KEY=$ATLAS_ENV_VALUE"
  done
  agent_exec_path "$ATLAS_EXEC_PATH" "$@"
)
