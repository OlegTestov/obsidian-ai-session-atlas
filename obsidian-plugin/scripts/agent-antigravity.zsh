agent_banner() { print "Starting Antigravity terminal instance: $INSTANCE"; }
agent_find_session() { get_resume_id "$APP" "$INSTANCE"; }
agent_exit_hint() { print -r -- "agy --conversation $1"; }
agent_preview() { preview_words "$@"; }

# agy allocates its own ID. Only trust a unique open session lock in this tab's process.
track_antigravity_session() {
  local child line file sid observed="" home="${HOME:A}"
  local -a pids
  local -A found
  # A tab can exit between publication and unlock. Let the writer finish before stopping.
  local stop=0 nap=""
  trap 'stop=1; [[ -n "$nap" ]] && kill "$nap" 2>/dev/null' TERM
  while (( ! stop )) && kill -0 $$ 2>/dev/null; do
    pids=("${(@f)$(/usr/bin/pgrep -P $$ 2>/dev/null)}")
    found=()
    for child in "${pids[@]}"; do
      [[ "$child" == <-> ]] || continue
      for line in ${(f)"$(/usr/sbin/lsof -nP -w -Fn -p "$child" 2>/dev/null)"}; do
        file="${line#n}"
        [[ "$file" == "$home"/.gemini/antigravity-cli/presence/*.lock ]] || continue
        sid="${file:t:r}"
        valid_id "$APP" "$sid" && found[$sid]=1
      done
    done
    if (( ${#found} == 1 )); then
      sid="${(k)found}"
      if [[ "$sid" != "$observed" ]]; then
        record_session "$APP" "$INSTANCE" "$sid" && observed="$sid"
      fi
    fi
    (( stop )) && break
    sleep 3 &
    nap=$!
    wait "$nap" 2>/dev/null
    nap=""
  done
}

agent_run() {
  local session_id="$MAPPED_SESSION" watcher result
  local -a reply flags
  user_flags "$APP" || return $?
  flags=("${reply[@]}")
  if [[ -n "$session_id" || "$SEED_MODE" == resume ]]; then
    session_id="${session_id:-$SEED_ID}"
    valid_id "$APP" "$session_id" || { missing_session; return $?; }
    flags+=(--conversation "$session_id")
    provisional_session "$APP" "$INSTANCE" "$session_id"
  elif [[ "$SEED_MODE" == new && -n "$SEED_PROMPT" ]]; then
    flags+=(--prompt-interactive "$SEED_PROMPT")
  fi
  track_antigravity_session </dev/null >/dev/null 2>&1 &
  watcher=$!
  agent_exec "${flags[@]}"
  result=$?
  kill "$watcher" 2>/dev/null
  wait "$watcher" 2>/dev/null
  return "$result"
}
