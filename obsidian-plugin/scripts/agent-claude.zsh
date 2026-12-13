# Claude Code launch policy, sourced by agent-resume-terminal.zsh.
agent_banner() { print "Starting Claude Code terminal instance: $INSTANCE"; }
agent_find_session() { get_resume_id claude "$INSTANCE"; }
agent_run() { run_claude "$1"; }

agent_exit_hint() {
  local resume_job
  if resume_job="$(claude_live_job "$1")"; then
    print -r -- "claude attach $resume_job"
  else
    print -r -- "claude --resume $1"
  fi
}

# The hook that records the tab's current session in the registry goes through --settings: only the
# vault has project settings, while the tab may run in any folder. Hooks from --settings add to the
# project ones instead of replacing them (checked on the CLI).
hook_settings() {
  local hook="$SCRIPT_DIR/agent-session-hook.zsh"
  local cmd="${(qqq)hook}"
  cmd="${cmd//\\/\\\\}"
  cmd="${cmd//\"/\\\"}"
  local entry="[{\"hooks\":[{\"type\":\"command\",\"command\":\"$cmd\",\"timeout\":5}]}]"
  print -r -- "{\"hooks\":{\"SessionStart\":$entry,\"UserPromptSubmit\":$entry}}"
}

claude_flags() {
  flags=("${mail[@]}" "$@" --settings "$(hook_settings)")
  if [[ "$SEED_MODE" == settings-preview ]]; then
    preview_labels[${#flags}]=agentSettings.sessionHooks
  fi
}

claude_new_flags() {
  flags+=(--session-id "$1")
  [[ -n "$2" ]] && flags+=("$2")
}

agent_preview() {
  local -a flags
  claude_flags "$@"
  claude_new_flags '<session-id>' ""
  preview_words "${flags[@]}"
}

# A session that runs in a background job opens with `claude attach` (`--resume` refuses it). The
# registry keeps the job's session: after a restart the tab attaches again while the job runs and
# resumes its transcript once the job is gone. Attach takes no flags and runs no hooks.
attach_claude_job() {
  local instance="$1" job="$2" job_session
  job_session="$(claude_job_session "$job" live)" || { missing_session; return $?; }
  # After a restart both the tab of a parked session and a tab opened on its job lead here: one view
  # is enough. The plugin closes this tab when told so (OSC 7770 with the tab's id).
  if job_open_in_another_tab "$job"; then
    print "This conversation is already open in another tab (Claude Code background session $job)."
    printf '\e]7770;close;%s\a' "$instance"
    DUPLICATE_TAB=1
    return 0
  fi
  provisional_session claude "$instance" "$job_session"
  print "Attaching to Claude Code background session: $job"
  (
    for attempt in {1..50}; do
      if ps -axww -o ppid=,command= | awk -v parent="$$" -v job="$job" '
        $1 == parent && (($2 ~ /(^|\/)claude$/ && $3 == "attach" && $4 == job) ||
          ($2 ~ /(^|\/)(zsh|bash|node)$/ && $3 ~ /(^|\/)claude$/ && $4 == "attach" && $5 == job)) { found = 1 }
        END { exit !found }'; then
        record_session claude "$instance" "$job_session"
        break
      fi
      sleep 0.1
    done
  ) &!
  local tracker=$!
  agent_exec attach "$job"
  local result=$?
  kill "$tracker" 2>/dev/null
  return "$result"
}

run_claude() {
  local instance="$1"
  local session_id="$MAPPED_SESSION" job="" running=""

  # Exported so the SessionStart/UserPromptSubmit hook (agent-session-hook.zsh)
  # can write the session Claude is ACTUALLY in back into the registry for this tab.
  export OBS_AGENT_KIND="claude"
  export OBS_AGENT_INSTANCE="$instance"
  export OBS_AGENT_TERMINAL_STATE_DIR="$STATE_DIR"
  export OBS_AGENT_TERMINAL_VAULT_ROOT="$VAULT_ROOT"
  # Background jobs the agent starts (a daemon outside the tab) inherit these variables: the hook
  # records a session only for a process that descends from this script.
  export OBS_AGENT_TAB_PID="$$"

  local mode="$SEED_MODE" prompt=""
  if [[ -z "$session_id" && "$mode" == attach ]]; then
    session_id="$(claude_job_session "$SEED_ID")"
    if [[ -z "$session_id" ]] || claude_live_job "$session_id" >/dev/null ||
        ! claude_session_exists "$session_id"; then
      attach_claude_job "$instance" "$SEED_ID"
      return $?
    fi
  fi
  if [[ -n "$session_id" || "$mode" == resume ]] && job="$(claude_live_job "${session_id:-$SEED_ID}")"; then
    attach_claude_job "$instance" "$job"
    return $?
  fi
  resolve_launch_mode claude_session_exists fresh_notice || return $?
  local -a reply flags
  user_flags "$APP" || return $?
  claude_flags "${reply[@]}"
  case "$mode" in
    resume|fork)
      if [[ "$mode" == resume ]] && running="$(claude_session_pid "$session_id")" &&
          ! take_over_running "Claude Code" "$session_id" "$running"; then
        return 0
      fi
      print "${${mode/resume/Resuming}/fork/Forking} Claude Code session: $session_id"
      flags+=(--resume "$session_id")
      if [[ "$mode" == fork ]]; then
        flags+=(--fork-session)
      else
        provisional_session claude "$instance" "$session_id"
      fi
      ;;
    *)
      if [[ "$mode" == new ]] && valid_id "$APP" "$SEED_ID" && ! claude_session_exists "$SEED_ID"; then
        session_id="$SEED_ID"
        prompt="$SEED_PROMPT"
      else
        session_id="$(new_uuid)"
      fi
      provisional_session claude "$instance" "$session_id"
      print "Starting Claude Code session: $session_id"
      claude_new_flags "$session_id" "$prompt"
      ;;
  esac
  OBS_AGENT_FIRST_PROMPT="${prompt:+1}" agent_exec "${flags[@]}"
}
