# ps flattens argv. Keep macOS version-manager paths intact, including fnm's default directory.
agent_process_words() {
  local -a match
  local pattern='/[^[:space:]]*/Library/Application Support/[^[:space:]]+|[^[:space:]]+'
  local rest="$1"
  reply=()
  while [[ "$rest" =~ "$pattern" ]]; do
    reply+=("$MATCH")
    rest="${rest[MEND+1,-1]}"
  done
}

agent_interpreter() {
  [[ "${(L)${1:t}}" =~ '^(node|bun|python([0-9.]+)?)$' ]]
}

agent_interpreter_command() {
  local -a reply
  agent_process_words "$1"
  agent_interpreter "${reply[1]-}"
}

agent_process_matches() {
  local kind="$1" word="$2" name="${2:t}" script="${3-}"
  local pattern="${ATLAS_PROCESS_NAME[$kind]}" location="${ATLAS_PROCESS_PATH[$kind]}"
  local commands=" ${ATLAS_COMMANDS[$kind]} "
  if [[ -n "$script" ]]; then
    case "$name" in
      *.js|*.mjs|*.py) name="${name:r}" ;;
    esac
  fi
  [[ "$commands" == *" $name "* || ( -n "$pattern" && "$name" =~ "^(${pattern})$" ) ||
     ( -n "$location" && "$word" =~ "$location" ) ]]
}

agent_process_args() {
  local kind="$1" cmd="$2" file
  local module="${ATLAS_PROCESS_MODULE[$kind]}" helpers=" ${ATLAS_PROCESS_HELPERS[$kind]} "
  cmd="${cmd#"${cmd%%[![:space:]]*}"}"
  shift 2
  for file in "$@"; do
    if [[ "$file" == /* && ( "$cmd" == "$file" || "$cmd" == "$file "* ) ]]; then
      agent_process_words "${cmd#"$file"}"
      return 0
    fi
  done
  agent_process_words "$cmd"
  (( ${#reply} )) || return 1
  if agent_process_matches "$kind" "$reply[1]"; then
    shift reply
    return 0
  fi
  (( ${#reply} >= 2 )) && agent_interpreter "$reply[1]" || return 1
  shift reply
  if [[ "$reply[1]" == -m && -n "$module" && "${reply[2]-}" == "$module" ]]; then
    shift reply
  fi
  agent_process_matches "$kind" "$reply[1]" script || return 1
  [[ -z "${reply[2]-}" || "$helpers" != *" $reply[2] "* ]] || return 1
  shift reply
}
