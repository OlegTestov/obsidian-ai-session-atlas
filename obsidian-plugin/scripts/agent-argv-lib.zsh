invalid_option() {
  print -ru2 -- "Reserved or invalid extra launch option: $1"
  # In preview, distinguish an Atlas-owned option from other invalid argument syntax.
  if [[ "${SEED_MODE:-}" == settings-preview ]]; then
    [[ "${2:-}" == reserved ]] && return 65
    return 67
  fi
  return 64
}

read_user_args() {
  local file="$AGENT_ARGS_DIR/$APP"
  args_line=""
  [[ -r "$file" ]] && args_line="$(<"$file")"
  check_args_quoting && split_args_line
}

split_args_line() {
  reply=()
  # (z) splits shell words without expanding them.
  [[ -z "${args_line//[[:space:]]/}" ]] || reply=("${(@Q)${(z)args_line}}")
}

check_args_quoting() {
  # (z) tolerates an unfinished quote. Check quoting before using its tokens.
  local quote_pattern="^([^'\x22\\\\]|\\\\.|'[^']*'|\x22([^\x22\\\\]|\\\\.)*\x22)*$"
  quote_pattern="${quote_pattern//\\x22/\"}"
  if [[ ! "$args_line" =~ "$quote_pattern" || "$args_line" == *$'\0'* ]]; then
    print -u2 "Invalid quoting in extra launch arguments."
    return 64
  fi
}

check_user_args() {
  local kind="$1"
  local short_reserved="${ATLAS_RESERVED_SHORT[$kind]}" short_values="${ATLAS_SHORT_VALUES[$kind]}"
  local reserved="${ATLAS_RESERVED_LONG[$kind]}" keyed=" ${ATLAS_KEYED_OPTIONS[$kind]} "
  local shorts="$short_reserved$short_values${ATLAS_KNOWN_SHORT[$kind]}"
  local cluster='^$'
  [[ -n "$shorts" ]] && cluster="^[$shorts]*$"
  [[ -n "$short_values" ]] && cluster="^[$shorts]*($|[$short_values])"
  local key option token suffix char index offset after_long=0
  local values="${ATLAS_VALUE_OPTIONS[$kind]-}"
  (( ${#reply} )) || return 0
  if [[ "$reply[1]" != -?* ]]; then
    local reason=""
    [[ " ${ATLAS_RESERVED_SUBCOMMANDS[$kind]} " == *" $reply[1] "* ]] && reason=reserved
    invalid_option "$reply[1]" "$reason"
    return $?
  fi
  for (( index=1; index <= ${#reply}; index++ )); do
    token="$reply[index]"
    option="${token%%=*}"
    if [[ "$option" == -- || " $reserved " == *" $option "* && "$option" == --* ]]; then
      invalid_option "$option" reserved
      return $?
    fi
    # CLIs with positional commands must not interpret a trailing word as a
    # subcommand or an initial prompt. Only a declared option may consume it.
    if [[ -n "$values" ]]; then
      if [[ "$option" != -?* || "$option" == -[^-]?* && "$short_values" != *"$option[2]"* ]]; then
        invalid_option "$option" invalid
        return $?
      fi
      if [[ "$token" == "$option" && " $values " == *" $option "* ]]; then
        if [[ -z "${reply[index+1]-}" || "${reply[index+1]}" == -* ]]; then
          invalid_option "$option" invalid
          return $?
        fi
        (( index++ ))
        continue
      fi
    fi
    suffix="${token#"$option"}"
    if [[ "$option" == -[^-]* ]]; then
      # A bare long option can take a dash-prefixed value. Keep checking
      # recognizable short clusters and short options with attached values.
      if (( after_long )) && [[ ! "${option[2,-1]}" =~ "$cluster" ]]; then
        after_long=0
        continue
      fi
      for (( offset=2; offset <= ${#option}; offset++ )); do
        char="$option[offset]"
        if [[ "$short_reserved" == *"$char"* ]]; then
          invalid_option "-$char" reserved
          return $?
        fi
        if [[ "$short_values" == *"$char"* ]]; then
          option="-$char"
          suffix="$token[offset+1,-1]"
          break
        fi
      done
    fi
    if [[ "$keyed" == *" $option "* && -n "$option" ]]; then
      if [[ -z "$suffix" && "${reply[index+1]-}" != -* ]]; then
        suffix="${reply[++index]-}"
      else
        suffix="${suffix#=}"
      fi
      key="${suffix%%=*}"
      if [[ "$suffix" != *=* ]]; then
        invalid_option "$option"
        return $?
      fi
      if [[ "$key" =~ "${ATLAS_PROTECTED_KEY[$kind]}" ]]; then
        invalid_option "$option" reserved
        return $?
      fi
    fi
    after_long=0
    [[ -z "$suffix" && "$option" == --* && "$keyed" != *" $option "* ]] && after_long=1
  done
  return 0
}

user_flags() { read_user_args && check_user_args "$1"; }

preview_words() {
  local REPLY
  agent_command
  local -a command=("$REPLY")
  [[ -n "$ATLAS_AGENT_INTERPRETER" ]] && command=("$ATLAS_AGENT_INTERPRETER" "$REPLY")
  # The user argument range is followed by translation-key and word pairs.
  print -rN -- "$(( ${#command} + ${#mail} + preview_prefix ))" "$preview_count"
  local word i=0
  for word in "${command[@]}"; do print -rN -- "" "$word"; done
  for word in "$@"; do print -rN -- "${preview_labels[++i]-}" "$word"; done
}

# Adapters own the transcript check and how to discard a stale mapping. mode and session_id
# are locals in the calling adapter so it can add its native handling before or after this.
resolve_launch_mode() {
  local exists="$1" on_missing_mapped="$2"
  if [[ -n "$session_id" ]]; then
    mode=resume
  elif [[ "$mode" == resume || "$mode" == fork ]]; then
    session_id="$SEED_ID"
  fi
  if [[ "$mode" == resume || "$mode" == fork ]] && ! "$exists" "$session_id"; then
    if [[ -n "$MAPPED_SESSION" ]]; then
      "$on_missing_mapped" "$session_id"
    elif [[ -n "${OBS_AGENT_STRICT_LAUNCH:-}" ]]; then
      missing_session
      return $?
    fi
    mode=restore
  fi
}
