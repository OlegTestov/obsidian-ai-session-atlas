#!/bin/zsh
# Claude Code SessionStart and UserPromptSubmit hook for the Obsidian agent terminal.
#
# The launcher knows the session it started. Claude may switch to a different one
# inside the same tab with /resume or /clear.
#
# Write the actual session into resume.tsv at session start and on each prompt,
# keyed by the tab instance, so the layout restores the conversation in use.
#
# Only tabs launched by the agent terminal export OBS_AGENT_INSTANCE. Nightly runs,
# other projects and subagents must not change the tab's mapping. The hook prints
# nothing and exits 0 so it does not block a prompt.

emulate -L zsh

# Only act for tabs launched by the Obsidian agent terminal launcher.
[[ -n "${OBS_AGENT_INSTANCE:-}" && -n "${OBS_AGENT_KIND:-}" ]] || exit 0

payload="$(cat)"

# Ignore sub-agent (Task tool) sessions: their payload carries "agent_id".
# Never let a sub-agent's session id overwrite the tab's main session.
case "$payload" in
  *'"agent_id"'*) exit 0 ;;
esac

# session_id is a UUID — extract and validate strictly.
session_id="$(print -r -- "$payload" \
  | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F-]*\)".*/\1/p' \
  | head -1)"
[[ "$session_id" =~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' ]] || exit 0

# Only the tab's own agent: Claude Code's background jobs run under a daemon outside the tab but
# inherit its variables, and their sessions would take the tab over after a restart.
_ancestor_of_hook() {
  local pid=$PPID ppid _ i
  for i in {1..32}; do
    [[ "$pid" == "$1" ]] && return 0
    (( pid > 1 )) || return 1
    read -r ppid _ <<< "$(ps -o ppid= -p "$pid" 2>/dev/null)"
    [[ "$ppid" == <-> ]] || return 1
    pid=$ppid
  done
  return 1
}
_background_job() {
  local dir="$CLAUDE_SESSIONS_DIR" pid=$PPID ppid _ i text
  for i in {1..6}; do
    if [[ -r "$dir/$pid.json" ]]; then
      text="$(<"$dir/$pid.json")"
      [[ "$text" == *'"kind":"bg"'* || "$text" == *'"kind": "bg"'* ]] && return 0
      return 1
    fi
    read -r ppid _ <<< "$(ps -o ppid= -p "$pid" 2>/dev/null)"
    [[ "$ppid" == <-> ]] && (( ppid > 1 )) || return 1
    pid=$ppid
  done
  return 1
}
if [[ -n "${OBS_AGENT_TAB_PID:-}" ]]; then
  _ancestor_of_hook "$OBS_AGENT_TAB_PID" || exit 0
fi
script_dir="${0:A:h}"
source "$script_dir/agent-sessions-lib.zsh" || exit 0
_background_job && exit 0
(
  source "$script_dir/agent-registry-lib.zsh"
  record_session "$OBS_AGENT_KIND" "$OBS_AGENT_INSTANCE" "$session_id" || exit 0
  if [[ "${OBS_AGENT_FIRST_PROMPT:-}" == 1 && "$payload" =~ '"hook_event_name"[[:space:]]*:[[:space:]]*"UserPromptSubmit"' ]]; then
    record_prompt_submission "$OBS_AGENT_INSTANCE"
  fi
) >/dev/null 2>&1 || true

exit 0
