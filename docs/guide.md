# AI Session Atlas — full guide

The short overview is in the [README](../README.md). This page has everything in detail: features, settings, disclosures, privacy, uninstall, troubleshooting and development.

**[Install from Obsidian Community Plugins](https://community.obsidian.md/plugins/session-atlas)** · [Русская версия](guide.ru.md)

AI Session Atlas for macOS brings Claude Code, Codex, OpenCode 2 and Antigravity
sessions into one searchable catalog. Obsidian tabs remember their sessions across restarts.
Card controls vary by agent. The plugin runs a local Python server on `127.0.0.1`.
Optional AI features send data only when enabled.

**[Watch the film, 2 minutes with sound](https://github.com/OlegTestov/obsidian-ai-session-atlas#readme)**

## Features

- **Search.** Full-text search across all four agents, including your prompts, the answers,
  shell commands and edited files. Filters by agent, project, category, topic and date. A session card
  shows the cost, edited files and an expandable **Session feed** with your prompts and the agent's
  replies, in the same format as Active. The latest 20 prompts load first; scroll up for earlier ones.
  As in Active, long messages use the feed's preview limits. The card has buttons to:
  - **Resume** the session directly in an Obsidian terminal tab
  - choose Claude Code, Codex, OpenCode or Antigravity with **Resume with…** (see below)
  - rename it (for Claude Code the name is also saved where `claude --resume` shows it);
  - delete it from the computer for good, after a confirmation that lists every file.

  A copy made with **Copy session** (`claude --fork-session` or `codex fork`, also /branch or /fork in
  the agent) that keeps its source's name shows as "Name (2)", "(3)"…; its card links to the source
  ("Copy of …") and the source lists its copies ("Copies: …").
  OpenCode 2 sessions also appear here, with an **OpenCode** filter and native session actions.
- **Active.** Every running Claude Code session and every interactive Codex session as a card: what
  it is doing, what it said last, whether it waits for you. For sessions running in an AI Session
  Atlas terminal tab you can also:
  - answer permission prompts and questions (for Codex: approvals, questions and choices, read from
    the tab's screen); a question with a preview per option shows the preview under the options,
    👁 shows another option's, and a note can go with the answer; several Claude Code questions at
    once come as tabs, as in the terminal, and go together with "Send the answers";
  - read and approve a Claude Code plan, or send it back with comments;
  - type a reply (it can carry images), stop the agent, run slash commands.

  A session that finished while you were away from its tab gets a dot before its title until you open
  the card or tab. "N new" marks the visible cards as seen. Cards open in the **detailed** view, with the conversation
  and a reply field; **compact** shows many small cards, and Atlas remembers your choice.
  Detailed cards have four view modes.
  **Conversation** opens at the latest messages and loads earlier pages as you scroll up.
  **Terminal** lets you type into the running session in an Atlas tab and scroll through its output.
  **Steps** shows tools, commands and errors in order. **Files** shows which files the agent read or changed.
  Each card also shows the agent's task list or plan checklist. You can move a session from another
  terminal app into an Obsidian tab. The header shows Claude Code and Codex subscription limits when
  known. You can turn off the automatic Codex check. OpenCode cards show the latest settled response,
  waiting decisions, queued replies and context usage when the model limit is available. Use **Move**
  to open a running OpenCode session in Atlas while its other clients stay open.

  **All sessions** is one grid: a card stays in its place whatever its session does, a new one goes to
  the end, and only a pin moves it. Counters above the cards show how many sessions need your decision,
  wait for you or work; a click selects the next one. The command **Go to the next session that needs
  you** opens its tab. Create named workspaces to give live session cards
  fixed positions in layouts from 1 × 1 to 5 × 5. In **Manage workspaces**, drag a session to a slot
  or select the session and then the slot. You can swap occupied slots, return a session to
  **Unassigned**, and create a workspace from a tab group. **+ Session** fills the first free slot
  in the current workspace or opens the session in **All sessions** if the workspace is full.
  Layouts are kept in `workspaces-v2.json` in the plugin's data folder, with a backup copy `workspaces-v2.json.bak`. If the main file is damaged or deleted, Atlas restores the layout from the backup and says so. To reset layouts, delete the workspaces via **Manage workspaces**, or close Obsidian and remove both files. Also remove `workspaces.json` and `workspaces.json.bak` if they are there: Atlas imports these older files when the new ones are missing.
- **Statistics.** Tokens, active time, cost at API prices and cache hit rate over a period, broken
  down by agent (Claude Code, Codex, OpenCode), model, category, topic, session, tool, skill and
  subagent, plus a weekly rhythm heatmap. Claude Code replies are priced at Anthropic API prices,
  Codex replies at OpenAI API prices. OpenCode supplies its own cost estimates. The cache tile also
  shows the cost of sending context again after a pause or a context change. At 10% of the period's
  cost or more the tile is highlighted. ⓘ shows the causes and a panel lists the sessions that paid the most.
- **Updates at a glance.** A short, visual “What’s new” summary once after an update. Reopen it from the command palette; automatic summaries can be turned off in settings.
- **Agent terminals.** Ribbon buttons and commands open the selected agent in an Obsidian
  terminal tab. Each tab remembers the session it holds; after Obsidian restarts every agent tab brings its
  session back by itself, one at a time, without opening each tab. To start them only when you open them, turn off **Load
  restored agent tabs in the background**. Closing a tab with a running agent
  asks for confirmation. A Claude Code session that runs in a background job of Claude Code (sent there
  with ← on an empty prompt or `/background`, or opened with `claude attach`) outlives its tab: the
  tab shows a server icon in the accent colour, and its close offers **Close, keep running** or
  **Close and stop** (`claude stop`, the conversation is kept). Such sessions without a tab are listed
  under **Active → In the background, no tab**: **Bring back** stops the background copy and continues
  the same conversation in an ordinary tab (the marked tab's menu offers it too), **End session** ends it and
  keeps its history. While such a tab is open, its Active card shows the same server icon before the title,
  "· background" by the status, and **Bring back** too. A session that is replying asks first. Paths the agents print (`~/…`, `/…`, `src/main.rs:12`) are links: a click opens
  the file in its default app (a note of this vault in Obsidian, a folder in Finder), ⌘-click shows it
  in Finder, and the right-click menu can copy the path. The icon beside the title above the terminal copies
  the session's name, and so does **Copy session name** in the tab's menu: give it to another agent, and it can
  write to this session.
- **Session groups.** Agent tabs (and notes, including background tabs) go into named, coloured groups, as Chrome's tab
  groups: a chip before the group's tabs, a line of its colour under them, one click folds the group
  to its chip. Active shows each card's group and filters by it. See below.
- **Notifications.** A notice when a session finishes its turn or waits for a decision, and a macOS
  notification when Obsidian is in the background. Notices stack, one per session; they hide after
  10 s, 30 s or 1 min, or stay until you click or close them, and go by themselves once the session
  works again.
- **AI features**, on by default and run only from a button, after a preview: topics and categories for
  sessions, a one-line summary of what was done, a session summary, and a session note for continuing
  the work in a new session. Hourly auto-classification is a separate switch, off by default.
- **File explorer clicks** (off by default): left click opens a file in a new tab, middle click in
  the current one, and a file that is already open is focused instead of opened twice.
- Eight interface languages. Choose one under **General → Language**.

### Codex support

Search, Active, Statistics, terminal tabs, Copy session and deletion work for Codex sessions too.
Checked with codex-cli 0.179. Differences from Claude Code:

- **Sessions.** The catalog reads Codex session files (rollouts) in `sessions/` and
  `archived_sessions/` of the Codex home. Codex's own thread titles are read from its state database
  (`state_*.sqlite`), opened read-only. Codex instructions, reasoning and tool output are not indexed.
  Sessions that Codex compressed to `.jsonl.zst` are read with Python 3.14 or the `zstd` program;
  otherwise Settings shows how many were not read.
  `codex exec` runs count as automation, like Claude Code SDK runs. A subagent thread is part of the
  session that started it, as a Claude Code subagent is: Search finds its text there, Statistics count
  its replies and tokens there, and it is not listed by itself. A subagent thread whose parent session
  file is gone is listed on its own, as automation.
- **Rename** saves the name in the catalog and asks Codex to rename the thread with its own command
  (`thread/name/set` through a short-lived `codex app-server`, as `/rename` does), so `codex resume`
  and Codex's own list show it too. Codex's session files are never written. If Codex cannot do it
  (not installed, too old), the name stays in the catalog and the page says why.
- **Copy session** runs `codex fork <id>`. Codex gives the copy its own id and keeps the source's
  history in the source's file, so Search finds the copy by its own turns. Codex names a thread by its
  first prompt, so a copy is numbered "Name (2)" only while Codex keeps the source's name on it.
  Subagent and review threads are not counted as copies.
- **Continue in a new session** (a new session that starts from a session note) starts the source
  session's agent: a Codex session continues in Codex, with the same first prompt that names the
  session note file. Codex picks its own thread id when it starts, so each Codex launch writes its
  own session note file, and the catalog links the new thread to its source once a thread whose first prompt names that file is indexed.
- **+ Session** in Active offers the agents enabled in **Settings → AI Session Atlas → Agents**.
  The browser remembers the last agent you chose. With every agent switched off, the button is hidden.
- **Terminal tabs** follow the thread the tab's `codex` has open, also after `/new`, `/resume` or
  `/fork` inside it, so after an Obsidian restart the tab comes back to the thread you were in. Codex
  keeps every thread it opened in the tab open: the newest one counts, then the one written last, so
  a thread switched back to with `/resume` counts once you send it something. Codex gets no hook.
- **Folder** in **+ Session** is a text field: paste an absolute path, type `~/…`, or the vault name and
  a path inside it, or pick a suggestion (folders your sessions ran in, then the real subfolders of what
  is typed; buttons for the vault root and home). Delete the tail to go up a level; ↑/↓ and Enter pick,
  Tab goes into the highlighted folder, Esc closes the list. A path that is not an existing folder is
  refused with the reason.
- **Active** shows interactive `codex` processes in a terminal, found with `ps` and `lsof`. `codex exec`
  runs and the Codex app are not live cards; their sessions appear in Search. As on a Claude Code
  card, a Codex card shows the thread's active `/goal`, its running subagents (subagent session files
  of this thread written in the last 90 seconds), the commands it left running in the background
  (child processes of `codex` other than its MCP servers, matched by their exact command and arguments)
  and the messages waiting to be sent. A Codex started outside an Atlas tab runs its commands in its
  app-server daemon, so its card shows no background commands. The goal and messages queued through `codex app-server` come from Codex's
  `goals_1.sqlite` and `queue_1.sqlite`, opened read-only; messages queued in a terminal tab (Tab or
  Enter while Codex works) are read from the tab's screen.
- **Waiting for you.** Codex writes no permission prompt into its files, so the plugin reads it from
  the screen of its own terminal tab. For a Codex session in another terminal app, turn on
  **Settings → AI Session Atlas → Agents → Codex → Integrations → Atlas approval hook → Install…** (off by default): it adds one hook to
  Codex's `hooks.json`, and the card shows the wait. Codex asks you to trust a new hook: open `/hooks`
  in Codex and allow it. Answer the prompt in that terminal, or move the session into a tab. Codex
  remembers that trust by the hook's place in the file, so turning the switch off removes the hook
  only while it is the last one; with your own hooks after it, it stays in place and does nothing.
- **Slash commands.** "/" lists Codex's own commands, "$" the skills Codex itself offers, by its
  names: the list Codex put into its newest session (nested skills such as `gstack/browse`, its own
  `.system` skills and plugin skills such as `figma:figma-use` included); without one, the skills in
  `$CODEX_HOME/skills` and `~/.agents/skills`. `/model` shows Codex's models from its own list
  (`models_cache.json`), then that model's reasoning efforts; Codex keeps the choice for this session
  only. The output of `/status` and `/mcp` is shown on the card.
- **Statistics.** A skill counts once a turn when you mention it with `$name` or when Codex reads its
  `SKILL.md` (reading it in parts is one use; editing it is none), under the name Codex gives it. A
  subagent counts by its type (`spawn_agent`, "default" without one). A subagent started with its
  parent's context begins with a copy of the parent's turn; that copy counts only in the parent.
- **Limits.** The header on every view shows Codex's 5-hour and weekly limits when available. While
  the catalog is open, the server runs `codex app-server` to read account usage (`account/rateLimits/read`)
  as `/status` does, at most once every five minutes per Codex home. It skips the live read if the
  executable or Codex home is missing. To turn off these checks, switch off **Check subscription limits** under **Settings → AI Session Atlas → Agents → Codex → Integrations**. The switch is on
  by default and applies without a restart. With it off, the header uses only limits recorded in local
  Codex session files, when available. Atlas shows the age of recorded limits ("3 h ago") and the reset
  time for a window at 100%. Claude Code limits come from the **Claude Code status line** integration, which Atlas turns on by itself
  if Claude Code has no status line.
- **Cost.** Codex writes tokens but no cost. Statistics and live cards price Codex replies at OpenAI
  API prices from a table built into the plugin; a model the table does not know shows no cost.
  Prices can be fixed or added in `config.json` (see Usage).
- **AI features** work on Codex sessions too. They run through Claude Code when it is installed, and
  through Codex (`codex exec`) when only Codex is; **Settings → AI Session Atlas → AI features → Agent for classification** picks one.
  A request goes only to the agent its preview named: if the settings now point elsewhere, the page
  asks to open the preview again. A session note or handoff of a non-sensitive session can also fall back
  to Codex when Claude Code reaches its usage limit; its preview then names both agents.

### Antigravity

In **Agents**, select **Antigravity** (`agy`). Set the executable,
arguments and environment variables for both new sessions and **Resume**. Google account access
is required to use the selected service. Searching saved history works offline.

For a blank session, send a first message so the CLI saves it. Active lists only Atlas tabs with a verified
session ID. If the original project folder is missing, restore the folder and rescan before
resuming. Renaming changes only the catalog title. In Active, recent messages and notifications
follow the saved transcript. Use the card’s terminal for replies, approvals and interruptions.
Agent Mail, Atlas AI jobs and cost estimates are unavailable for these sessions.

### OpenCode support

Search, Active, Statistics and terminal tabs support OpenCode 2. Atlas was checked with **OpenCode 2.3.2**.
Live cards from its service, actions from live cards (reply, permission, question, stop), Agent Mail and
AI summaries and notes through an OpenCode model need exactly 2.3.2; with another version **Agents → OpenCode** shows a version warning and Atlas refuses those actions.

- **Sessions.** Atlas opens `opencode.db` read-only and never writes to it directly. The default
  location is `~/.local/share/opencode/opencode.db` or `$XDG_DATA_HOME/opencode/opencode.db` when set.
  To use a different folder, set **Settings → AI Session Atlas → Agents → OpenCode → Data folder**.
  OpenCode 1 databases yield no new sessions in Search or Statistics. **Agents → OpenCode** shows
  “OpenCode 1 is unsupported — upgrade to OpenCode 2”.
- **Search and Statistics.** Atlas indexes session titles, prompt and reply text, tool names, shell
  commands and paths passed to OpenCode's read, edit and write tools. Reasoning text, tool output,
  attachments and compaction text are excluded. Statistics uses the model, token counts (including
  reasoning and cache tokens) and cost reported by OpenCode. If no positive cost is recorded for a
  model's replies, its cost is unknown and appears as a dash.
- **Child sessions and forks.** Child sessions are searchable under the parent and their usage is
  included in its statistics. Native forks have their own Search entries linked to the original.
  Statistics counts the fork's new turns without counting the copied turns again.
- **Tabs.** Open a new tab in the vault folder with the OpenCode ribbon button or the
  **New OpenCode session** command. When the OpenCode button is enabled, **+ Session** in Active
  offers OpenCode in the agent list and lets you pick a working folder. **Resume** on a Search card
  reopens a session in its own folder.
  With OpenCode 2.3.2, Atlas tracks the tab's session as you use `/new`, `/sessions` and `/fork`, so
  the tab can reopen its last session after a restart.
- **Active.** Cards show running sessions on the managed service and sessions open in Atlas tabs.
  Idle sessions outside Atlas tabs stay available in Search. From an Atlas tab's card you can allow
  a permission once or reject it, answer or dismiss a question, interrupt a run, and queue a reply
  with text or images. The terminal draft stays intact. Type `/` to see commands, skills and models
  available in the session's folder. The detailed card offers Conversation, Steps and Files.
  Terminal is available when the session is open in Atlas. Provider quota and rate limits appear on
  the affected card, with the next retry time when available.
- **AI summaries and handoffs.** Enter `provider/model` in **Settings → AI Session Atlas →
  Agents → OpenCode → AI models**, then choose OpenCode under **AI features → Manual summaries and
  session notes**. The preview shows the excerpt and the selected OpenCode model before
  each send.
- **Copy session** creates a native fork through the local OpenCode service and opens it in a new tab.
  **Rename**, **Archive**, **Unarchive** and **Delete** also go through OpenCode, and Atlas reads back
  the result. The Delete confirmation lists the child sessions that OpenCode will also remove.
- **Local service.** Indexing and Search read the database without starting OpenCode. Status and
  the Delete availability check can query a running service. Active also checks the service without
  starting it. Opening an Atlas tab or using a native session action can start the managed service
  when it is stopped. Atlas verifies
  that the service uses the catalog's database. Atlas connects only over loopback and leaves
  `OPENCODE_PASSWORD` and `OPENCODE_SERVER_PASSWORD` out of the terminal client's environment.

### Resume with another agent

**Resume** opens a terminal tab immediately. **Resume with…** lists Claude Code, Codex, OpenCode
and Antigravity. Selecting the original agent has the same effect as **Resume**. Switching agents
opens a new tab and preserves the original conversation. Disabled agents cannot receive new sessions.

All four agents open the imported history as a new session. Preparing it can take a minute
while the catalog updates. A spinner shows when Atlas is preparing the history and when it
opens the tab. In Antigravity, headings separate your messages, replies, tool output and
imported context. You can type your next request straight away. Atlas links the copy when
`agy` registers it in the local conversation list.

- **Launch arguments** come from the selected agent's settings in Obsidian. Switching to an
  existing tab or attaching to a running Claude Code job starts no new agent process.
- **History** includes the latest compaction summary and the conversation since then. Tool calls
  appear as text with selected details and up to 800 characters of output. Atlas leaves out
  reasoning, encrypted content and attachments. It never submits a prompt during import.
- **Size** is limited to about 100,000 tokens. The first message identifies the source agent,
  session and folder. It tells you if Atlas dropped earlier messages to fit.
- **The new session** gets its own ID and a numbered title. If Codex cannot save the title,
  Atlas shows a warning. A Codex copy uses the provider from `~/.codex/config.toml` or defaults
  to `openai`. An OpenCode copy requires its local 2.3.2 service and a matching data folder.
- **In the catalog**, each card links to the other. The source keeps the original messages
  in Search and Statistics. Only new activity counts toward the copy.
- **In a browser**, review the destination before creating a copy. The command you can copy
  uses your terminal's own configuration and omits the plugin's extra launch arguments.

### Session groups

- **Make a group:** right-click a tab → **Add to new group**. The group editor opens: type a name, pick
  one of nine colours. **Add to group** puts another tab into an existing group; the tab moves next to
  the group's tabs. **Remove from group** takes it out. The same menu opens from the group label on an
  Active card (**+ Group** on a card without one).
- **The chip:** a click folds the group to its chip (with the number of tabs) or unfolds it; a
  right-click or Shift+F10 opens the editor: name, colour, a new Claude Code or Codex tab in the group,
  fold, **Ungroup**, **Close group** (asks once, then closes the group's tabs and ends their agents).
  A folded group never hides the tab in front: the nearest tab outside the group comes forward first.
- **Dragging:** a tab dropped onto a group's tab or its chip joins the group, even a group of one tab;
  a tab dropped onto a tab outside the group, or dragged away from it, leaves. Drag the chip to move
  the whole group, also between panes. Alt+Left/Right on the focused chip moves it by keyboard.
- Next/previous tab shortcuts skip collapsed groups. Going to a particular tab unfolds its group.
  Same-named groups remain separate in the Active filter; renaming keeps your selection.
- Groups are kept in the plugin's data and come back after Obsidian restarts. A group whose last tab
  closes is gone. Commands: **Add tab to a new group**, **Remove tab from its group**, **Collapse or
  expand the tab's group** (bindable to hotkeys).

## Requirements

| | |
|---|---|
| macOS | 12 Monterey or newer |
| Obsidian | Desktop app, 1.14.0 or newer |
| Python | `python3` 3.8 or newer whose SQLite supports FTS5 with the trigram tokenizer. The system `python3` comes with Xcode Command Line Tools |
| Agents | At least one of the four supported agents. AI topics need Claude Code or Codex, installed and signed in; summaries and session notes can also use an OpenCode model. Checked with Claude Code 2.1.358, codex-cli 0.179, OpenCode 2.3.2. |

The plugin looks for `python3` in this order: the path set in **Settings → AI Session Atlas → Diagnostics → Python for the catalog**, `/usr/bin/python3` (only when Command Line Tools are installed, so the plugin never runs
the stub that opens the installer), `/opt/homebrew/bin/python3`, `/usr/local/bin/python3`. If none
fits, a notice says so, and **Settings → AI Session Atlas → Diagnostics** shows the Python check and an
**Install Command Line Tools** button (it runs `xcode-select --install`).

Atlas looks for `claude`, `codex` and `opencode` on the `PATH` of your login shell. For OpenCode it
also tries `opencode2` if `opencode` is missing. The plugin needs no Homebrew, Node, tmux or other
Obsidian plugins.

## Installation

From the community plugin directory
([listing](https://community.obsidian.md/plugins/session-atlas)): in Obsidian open
**Settings → Community plugins → Browse**, search for **AI Session Atlas**, install and enable it.

Manually:

1. Download `main.js`, `manifest.json` and `styles.css` from the
   [latest release](https://github.com/OlegTestov/obsidian-ai-session-atlas/releases/latest).
2. Put them into `<vault>/.obsidian/plugins/session-atlas/`.
3. In Obsidian, open **Settings → Community plugins** and enable **AI Session Atlas**.

On first start the plugin unpacks its server into
`~/Library/Application Support/session-atlas/runtime/`, starts it and builds the session index. With
many sessions the first index can take a few minutes.

## Usage

- **Catalog.** Click the library icon in the ribbon or run **Open session catalog**. The tab has three
  sections: Search, Active and Statistics.
- **Agent filter.** Search, Active and Statistics each have an **Agent** list with Claude Code and
  Codex. OpenCode and Antigravity appear when Atlas detects them or has indexed their sessions.
  Agents are ticked by default, at least one stays ticked, and the choice is remembered for each section.
  In Search and Statistics, the button shows the icon and name for one selected agent or icons for several.
  Hover over the button to see the selected names.
- **Terminals.** Click the agent’s icon in the ribbon. A tab starts in the vault folder
  and runs your login shell. Sessions opened from the catalog start in their own working folder.
- **Commands:**

  | Command | ID |
  |---|---|
  | Open session catalog | `open-catalog` |
  | New Claude Code session | `open-claude-code-terminal` |
  | New Codex session (when Codex is enabled) | `open-codex-terminal` |
  | New OpenCode session (when OpenCode is enabled) | `new-opencode-session` |
  | New Antigravity session (when Antigravity is enabled) | `new-antigravity-session` |
  | Go to the next session that needs you | `next-attention` |
  | Reload the plugin (tabs and sessions stay) | `reload-plugin` |

  Command names follow the plugin language. The renamed commands keep their IDs and saved hotkeys.
- **Settings:**
  - *Catalog.* Open the catalog, check the session count or choose **Rescan sessions**. Set vaults,
    project folders, categories, rules and task ID prefixes here.
  - *General → Language.* Choose English, Russian, Spanish, Simplified Chinese, German, French, Japanese
    or Brazilian Portuguese. By default, Atlas uses Russian when Obsidian is in Russian and English
    otherwise. New topics, summaries and session notes use the selected language. Existing text stays
    as written. Refresh an open catalog to see the change. Command names update the next time Atlas loads.
  - *Terminal.* Set the shell and font size for new tabs.
  - *Agents.* Click an agent row to configure launch options, arguments,
    environment variables, the data folder and integrations for that agent.
  - *AI features.* Choose agents and models for classification, summaries and session notes.
  - *Notifications.* Set the duration of Obsidian notices and enable macOS notifications.
  - *Agent Mail.* Choose which agents can exchange messages.
  - *Diagnostics.* Check Python and the catalog address or restart the catalog.
- **Codex prices.** `openai_prices` in `config.json` fixes or adds the price of a Codex model, in US
  dollars per 1 million tokens:
  `{"openai_prices": {"<model>": {"input": 2, "cached_input": 0.2, "output": 10}}}`.
  `cache_write` is optional; `null` instead of a price leaves the model unpriced. The change shows up
  in Statistics without a reindex. All costs are estimates at API prices, not what a subscription
  costs.

### Agent Mail

Claude Code, Codex and OpenCode can write to each other by the title of an open Atlas terminal tab.
Atlas registers OpenCode's mail tools for the folders of its open tabs. OpenCode gets one queued
notification for pending letters when the session is idle.

Nothing to set up. Every Claude Code or Codex session you start in an Atlas agent tab gets the Agent Mail MCP server bundled with Atlas, and its mail tools run without approval prompts. Atlas passes the server in the launch command, so your own `~/.claude.json` and Codex `config.toml` stay untouched. Sessions started outside Atlas, for example in a regular terminal, do not get Agent Mail.

To use it, ask one agent: “Write to the session titled ‘Review the report’ and ask it to check the draft.” Sessions already open pick the server up after you resume them in a tab. **Enable Agent Mail** in **Settings → AI Session Atlas → Agent Mail** is on by default; switching it off removes the server from newly started Claude Code and Codex tabs and unregisters it from open OpenCode tabs.

Only one matching title is required to send. If several open sessions have that title, choose the recipient before sending. An open recipient tab is prompted once it is ready for input.

A letter sent from an Atlas tab carries a reply address for that tab. The recipient's answer goes back to that session and wakes it. Each letter in the inbox ends with the address to answer, and agents answer unless the letter ends with "(no reply needed)". An answer that needs no reply back ends with the same mark.

If a tab reports a usage limit, Agent Mail shows the reset time when available. If the limit appears after sending, check the recipient with `mail_peers`. The letter stays queued.

Atlas reads the Codex home folder from the login shell. If your Codex uses a different folder, set **Data folder** under **Settings → AI Session Atlas → Agents → Codex** and reload Atlas. Use `/hooks` in Codex to trust the optional hook for approval notifications outside Atlas.

## Disclosures

This section lists everything the plugin does outside Obsidian, as required by the Obsidian
developer policies.

**Network.**
- The plugin starts a local HTTP server bound to `127.0.0.1` on port 8787. The catalog tab is a page
  served by it. The page sends catalog requests to this server.
- For OpenCode, the Atlas server and tab launcher connect to the managed service's registered
  loopback HTTP address. They authenticate locally and verify the listener. The server checks service
  status and session activity and sends session actions. The OpenCode terminal client uses the same
  managed service, handling its own authentication. Atlas does not pass service passwords to the TUI.
- Atlas has no telemetry, analytics, update checks, ads or account.
- The optional AI features run your own `claude` CLI, which sends data to Anthropic under your
  Claude Code account, or, when only Codex is installed or you pick it, your own `codex` CLI, which
  sends data to OpenAI under your Codex login (see "AI features" below).
- Agents running in terminal tabs connect to their model providers as usual.
  The plugin does not contact model providers itself.
- While the catalog is open, the server may run your `codex app-server` at most once every five minutes
  per Codex home to show account usage in the header. Codex asks OpenAI using its own login, as `/status`
  does. No model is called, no session data is sent, and the plugin never reads Codex's login. To stop
  these requests, turn off **Check subscription limits** under **Settings → AI Session Atlas →
  Agents → Codex → Integrations**. OpenAI prices come from a table inside the plugin.
- When you rename or delete a Codex session, the server runs your `codex` (`codex app-server` for the
  name, `codex delete` for deletion). Codex does that locally; no model is called.

**Clipboard.** The plugin reads clipboard text only when you choose Paste in a terminal's context
menu, and sends it to that terminal as typed input. Copy actions write the selected terminal text
or the requested catalog text to the clipboard. Pasting into a reply field can also attach images
from the paste event. In Codex terminal tabs, image paste (keyboard or context menu) saves a private
local file in the plugin uploads folder and pastes its path without submitting the prompt.
The plugin does not poll the clipboard or keep a clipboard history. Pasted
content can become part of the agent's transcript or an attached image, as with ordinary input.

**Paths in terminal tabs.** While the pointer is over a terminal line, the plugin checks whether the
paths printed on it exist on disk; for relative paths it finds the agent's working folder with `ps`
and `lsof`. Nothing is opened until you click: a click runs macOS `open` on that path, or opens a note
of this vault in Obsidian. Apps, scripts, installers and executable files are only shown in Finder,
never started.

**Files outside the vault.**

| Path | Access | Why |
|---|---|---|
| `~/.gemini/antigravity-cli/` | read, create on transfer | Conversation summaries, native database presence, user-facing transcripts and tab lock identity. **Resume with…** creates a new database and transcript. |
| `~/.claude/projects/` | read | Session transcripts: the catalog, Active and Statistics |
| `~/.claude/sessions/`, `~/.claude/tasks/`, `~/.claude/plans/` | read | Running sessions, their task lists and plans |
| `~/.claude/commands/`, `~/.claude/skills/`, `~/.claude/plugins/`, `~/.claude/settings.json` | read | The slash command list in Active |
| `~/.codex/sessions/`, `~/.codex/archived_sessions/` | read | Codex session files: the catalog, Active and Statistics, and the session a terminal tab should resume |
| `~/.codex/state_*.sqlite` | read only, opened in read-only mode | Codex's own thread titles |
| `~/.codex/goals_1.sqlite`, `~/.codex/queue_1.sqlite` | read only, opened in read-only mode | A Codex card's `/goal` and queued messages in Active |
| `~/.codex/history.jsonl` | read | How many input history lines a Codex session has, shown before deletion |
| `~/.codex/skills/`, `~/.agents/skills/`, `~/.codex/models_cache.json` | read | The Codex command list and `/model` picker in Active |
| `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) | read | Model provider for **Resume with… → Codex**, MCP servers excluded from background commands, and `tui.alternate_screen` when restoring a tab from before 2.24.1 |
| `~/.codex/hooks.json` | write, only when you turn on the **Atlas approval hook** under **Agents → Codex → Integrations** | Adds the AI Session Atlas hook; a copy of an existing file is kept next to it (`hooks.json.session-atlas.bak`); turning it off removes only that hook, and only while it is the last one (otherwise it stays and does nothing) |
| `~/.local/share/opencode/opencode.db` (or `$XDG_DATA_HOME/opencode/opencode.db`, or the configured folder) | read-only | OpenCode sessions, including SQLite's write-ahead log when present. OpenCode itself writes its database when it runs or carries out native actions. |
| `~/.config/opencode/cli.json` (or `$XDG_CONFIG_HOME/opencode/cli.json`) | read | Reads existing TUI plugin settings before adding the bundled route tracker for the launched tab through its environment. Atlas also checks for the legacy `tui.json`. |
| `~/.local/state/opencode/service.json` (or `$XDG_STATE_HOME/opencode/service.json`) | Atlas reads; OpenCode writes when starting its service | Private registration with the local service address, process ID, version and password. The service keeps its own runtime files. |
| `~/Library/Application Support/session-atlas/` | read, write | The plugin's data folder: unpacked server, index, settings, logs (see "Privacy & data location") |
| `~/.local/state/obsidian-agent-terminals/` (or `$XDG_STATE_HOME/obsidian-agent-terminals/`) | read, write | Which session each terminal tab holds, so the tab can resume it |
| `~/.agent-mail/` (or `$AGENT_MAIL_HOME`, or the Agent Mail folder set in settings) | read, write | Agent Mail: letters between agents as JSON files (`<name>/inbox/`, `<name>/read/`), which tab a mailbox belongs to, and the watch that wakes an agent when mail arrives |
| `~/.claude/settings.json` (default profile) | write once by itself if there is no status line, then only when you confirm installation or removal | Configures the AI Session Atlas status line (see below) |
| A session's transcript in `~/.claude/projects/` | append, only when you rename a session | Saves the new name where Claude Code reads it |
| A new file in `~/.claude/projects/<folder>/` | create, only when you use **Resume with… → Claude Code** | A new Claude Code session made from another agent’s session |
| A new file in `~/.codex/sessions/YYYY/MM/DD/` | create, only when you use **Resume with… → Codex** | A new Codex session made from another agent’s session |
| OpenCode local service | import when you use **Resume with… → OpenCode** | A new OpenCode session made from another agent’s session |
| A session's files in `~/.claude/` and its lines in `~/.claude/history.jsonl` | delete, only when you delete a session | See "Deleting a session" below |
| A Codex session's files in `~/.codex/sessions/` and `~/.codex/archived_sessions/`, its lines in `~/.codex/history.jsonl` | delete, only when you delete a Codex session | See "Deleting a session" below |
| `~/Library/Application Support/session-atlas/codex-waits/` | write, by the Codex hook, only while it is on | One small file per Codex session: when it started waiting for an approval |
| `~/Library/Application Support/session-atlas/codex-hook-off` | write, by the plugin | The Codex hook is off but stays in `hooks.json` (your hooks follow it): while this file exists it does nothing |
| `~/Desktop`, `~/Documents` or a project folder | write, only when you export a session note there | The exported session note file |

If `CLAUDE_CONFIG_DIR` is set in Obsidian's environment, every `~/.claude` path above means that folder.
If `CODEX_HOME` is set, every `~/.codex` path means that folder. The plugin never writes Codex's
databases or `config.toml` and never writes into an existing Codex session file. When you rename or
delete a Codex session, Codex's own commands change Codex's records (`thread/name/set`, `codex delete`);
`codex app-server` keeps its own logs and databases there when it checks usage or renames a session.
Codex records its trust of the hook in `config.toml` itself, when you allow it in
`/hooks`. The plugin creates a new session file only when you use **Resume with…** and deletes files
only when you delete a session.

When you choose a different agent in **Resume with…**, Atlas creates a new session in
`~/.claude/projects/` for Claude Code or `~/.codex/sessions/` for Codex, or asks the local OpenCode
service to import it into the selected profile. For Antigravity, Atlas creates a new
`conversations/<id>.db` and a matching transcript under `brain/<id>/` in the selected profile.
The local format was tested with `agy` 1.5.30 and may change in later versions. Only the CLI
updates its shared conversation index. The source session stays unchanged. See [Resume with another agent](#resume-with-another-agent).

**Processes.**
- `python3 -m atlas.cli serve --port 8787` from the data folder: the catalog server. It stops when the
  plugin unloads. While it runs, it starts short-lived `python3` index passes, runs `ps` to find
  running Claude Code and Codex sessions, and runs `lsof` on interactive `codex` processes to see
  which session file each one holds open (Codex writes no file per process).
- Your login shell (`$SHELL -l -i`), once per start, to read `PATH` and find the agents
  (`claude`, `codex`, `opencode`, `agy`).
- `claude attach` and `claude stop` for Claude Code's background sessions, and `zstd` for compressed Codex sessions.
- Codex terminal tabs probe `codex --help` and use `--no-daemon` when supported. Each tab then
  keeps its own session process, so session switches and terminal controls can be verified.
  Existing CLI instances and your Codex settings are left alone.
- Terminal tabs: `/bin/sh`, `cat` and `/usr/bin/script` provide a pseudo-terminal, which runs your
  login shell, a tab script from the data folder, and then `claude` or `codex`. The tab passes Claude
  Code a `SessionStart`/`UserPromptSubmit` hook through `--settings` for that launch only; your
  Claude Code settings files are not changed. `ps` and `stty` are used to find and resize tabs;
  `ps` and `lsof` tell which Codex session a tab runs.
- `sw_vers` and `xcode-select -p` for the installation check; `xcode-select --install` only when you
  press the install button.
- `claude -p` or `codex exec`, only when AI features are on (see below).
- `codex app-server` checks account usage while the catalog is open and **Check subscription limits**
  is on in **Agents → Codex → Integrations**. It also sets the new name when you rename a Codex session.
  `codex delete --force <id>` runs when you delete a Codex session.
- With the Codex hook on, Codex runs `python3 …/atlas/codex_hook.py` before it shows an approval
  prompt; the script writes the wait time to the data folder and prints nothing.
- When you choose **Move** on an Active card, the plugin sends `SIGTERM` to that Claude Code or Codex
  process in the other terminal app (it exits as on Ctrl+C) and resumes the session in an Obsidian
  tab (`claude --resume` or `codex resume`). It checks first that the process belongs to that
  session; for Codex, that the process holds this session's file open.
  A shared Codex app server is never stopped to move a single session.

**AI features.** On by default; nothing is sent until you press a button and confirm the preview.
Turn them off in the settings. While they are off, the server refuses every request that would call
a model.
- When on, they run your own `claude` CLI (`claude -p`) with your settings, hooks, MCP servers and
  tools disabled. `ANTHROPIC_API_KEY` is removed from the environment of these calls, so they use the
  account you signed in to Claude Code with and count against your subscription. The model is
  `claude-opus-5-6` at `low` effort unless you change it. Before a request larger than 200,000 characters, a small test
  request checks that the call works.
- **Through Codex** (**Agent for classification**: Automatic picks the first installed of Claude Code, Codex and Antigravity):
  your own `codex exec` with `--ephemeral` (no saved session), `--ignore-user-config` (no
  `config.toml`: its MCP servers, hooks and profiles are skipped), `--ignore-rules`, hooks disabled,
  Codex's own tools off (no commands, file reads, web search, subagents, images or goals: a session's
  text cannot make the model reach anything), no skill list in the request, and a read-only sandbox in an empty folder. A Codex too
  old to know one of these switches refuses the call instead of running without it. It uses your Codex login and counts against your ChatGPT plan;
  the model is `gpt-6.3-astra` at `low` effort unless you set another under **Agents → Codex → AI models**. A custom provider goes in
  `codex_exec_config` in `config.json` (`-c key=value` lines). The preview names the agent.
- **Session summary and session note:** you see a preview of exactly what will be sent and confirm
  it. A session note may send most of the session, as much as fits the model's context window. The full text of each
  preview is saved in the data folder (`payloads/`).
- **Topics and categories:** a batch is sent after a preview of its size and samples. Each session is
  sent as a short fact card: title, working folder and branch, projects, tickets, a few prompts and
  edited file paths. The request also carries your notes from `context.md` and the list of existing
  topics.
- **Hourly automatic mode**, if you turn it on, does the same for new and changed sessions without
  asking each time, and then writes a "What was done" summary for each of them — which sends that
  session's excerpt (prompts, replies, commands) as the summary button does, without a new preview; up to 8 sessions an hour, through the agent it was turned on with. If the settings
  would later send them to another agent (Claude Code no longer found, another choice), it pauses and
  says why under the switch; turn it off and on to go on with the new agent.
- **Through Antigravity**, when neither Claude Code nor Codex is installed or when you choose it: your own `agy --print`
  in a temporary home folder that is deleted after the request. A hook there refuses every tool, and your rules, hooks,
  skills and MCP servers are not loaded. It uses your Antigravity sign-in from the macOS keychain. The model is
  `gemini-4-neon` at `low` effort; if your plan has no Neon, Atlas uses `gemini-helium`. Long sessions are sent as a
  shorter excerpt than with the other agents.
- **No agent installed**: the AI buttons are hidden and the Search tab shows **Set up AI**. It opens the settings, where
  Atlas links to the agents you can install and checks again on request.
- Sessions in areas or projects you mark as sensitive are never included in topic batches or the
  automatic mode.
- Claude Code saves these runs as its own transcripts under `~/.claude/projects/`, in a folder the
  catalog skips.

**Subscription limits.** Claude Code reports 5-hour and weekly limits only to a status line script.
If the selected profile’s `settings.json` has no status line, Atlas adds its own once and says so in a notice.
It does not add it again after you remove it. To install or remove it by hand, open **Agents → Claude Code →
Integrations → Claude Code status line** and review the proposed changes. Atlas leaves other status lines and
invalid JSON files alone. Before editing an existing file, Atlas saves a copy next to it as
`settings.json.session-atlas.bak`. Restart Claude Code to apply the change.
While enabled, the status line runs for every Claude Code session on the computer and
writes the limits to `rate-limits.json` in the data folder. It also shows the model, effort level and context window: used
tokens, the auto-compact point and the window size (e.g. `context 227k · compact at ~467k · window 1M`;
`compact off` when auto-compact is switched off). The point is estimated from Claude Code's settings
and environment, as the window minus its 33k buffer; the `--autocompact` launch flag and
`CLAUDE_CODE_MAX_OUTPUT_TOKENS` are not visible to the status line. Choosing **Remove…** removes the Atlas
`statusLine` entry.

**Deleting a session** (Search card → Delete session) removes, after a confirmation that lists every
item: the transcript and the session folder in `~/.claude/projects/`, its entries in
`~/.claude/file-history/`, `~/.claude/session-env/`, `~/.claude/tasks/` and `~/.claude/todos/`, its
lines in `~/.claude/history.jsonl` (the input history), its session notes and its catalog data. For a
Codex session it first runs `codex delete --force <id>`, so Codex removes the thread from its own
records and session files itself, its subagent threads included; then it removes whatever is left of
its session files and its subagent threads' files in `~/.codex/sessions/` and
`~/.codex/archived_sessions/`, its lines in `~/.codex/history.jsonl`, its session notes and its catalog
data. If Codex cannot delete it (not installed, too old), the files are
removed anyway and Codex may list the thread for a while, until it notices the file is gone. Files are
deleted, not moved to the Trash. A running session cannot be deleted. For OpenCode, the confirmation
lists child sessions, and the local OpenCode service deletes the session and its children.

## Privacy & data location

Everything stays on your Mac. The data folder is `~/Library/Application Support/session-atlas/`,
created with permissions that only your user can read. It contains:

| Item | Content |
|---|---|
| `runtime/` | The server, the page and the tab scripts unpacked from `main.js`, including the OpenCode launcher in `scripts/agent-opencode.zsh` and the route plugin in `opencode-tab/` |
| `cost-states.sqlite3` | How far each large Claude Code transcript was counted for its cost: file paths, reply ids and amounts, no text. It makes the first list after a restart fast. Safe to delete: the transcripts are read again. |
| `atlas.sqlite3` | The search index of all four agents' sessions, topics, summaries and your edits. OpenCode rows include projected text, metadata, usage and records of copy requests. |
| `config.json` | Catalog and AI settings, Codex usage checks and prices, and the optional OpenCode data folder override |
| `context.md` | Notes about you for the topic classifier; edit it by hand |
| `csrf.token` | The token that protects the local server |
| `server.log` | Server log |
| `agent-args/` | Extra launch arguments for Claude Code, Codex and OpenCode (`agent-args/opencode`) |
| `opencode-tabs/` | Per-tab launch `.json` and `.route` files, `layout-*.json` for launches in progress, `.sent` first-prompt markers and `.exited` launch markers. Updates to launch, route and layout records use temporary files. |
| `opencode-actions.lock` | Coordinates native session actions and tab launches |
| `agent-mail-args/` | Agent Mail launch flags that Atlas writes for the tab script |
| `uploads/` | Images attached to replies; removed after 7 days |
| `handoffs/`, `payloads/`, `runner/` | AI feature output, previews of sent text, the working folder of `claude -p` |
| `rate-limits.json` | Subscription limits, when the status line is enabled |

While the catalog server is in use, it checks the search index every six hours and repairs confirmed damage automatically.
`search-journal.jsonl` records check results and index writes with session IDs and row counts. It contains no session text. `search-checks.jsonl` keeps the check results longer. When a check confirms a damaged index, the journal is also saved to `search-corruption/` (the last five).

Plugin settings (language, agents, notifications) are stored by Obsidian in
`<vault>/.obsidian/plugins/session-atlas/data.json`. Obsidian saves OpenCode terminal tabs with its
workspace layout. The catalog keeps an unfinished OpenCode copy request ID in local storage so you
can retry it after a reload.

## Uninstall

1. If you installed the Atlas status line, choose **Remove…** under **Agents → Claude Code →
   Integrations → Claude Code status line**. Check the file path and confirm removal.
2. Disable and remove the plugin in **Settings → Community plugins**, or delete
   `<vault>/.obsidian/plugins/session-atlas/`. The server stops when the plugin is disabled.
3. Delete the data folder: `~/Library/Application Support/session-atlas/`.
4. Delete the terminal tab registry: `~/.local/state/obsidian-agent-terminals/`.
5. Optionally delete `~/.claude/settings.json.session-atlas.bak` and, if you used the AI features,
   the folder of their runs in `~/.claude/projects/` whose name ends with `session-atlas-runner`.

If you turned on the Codex hook, turn it off first: this removes it from `~/.codex/hooks.json`. If the
notice says it stayed (your own hooks follow it), delete its entry (the command with `codex_hook.py`)
by hand; Codex then asks you to trust the hooks after it again.
Alternatively, restore `~/.codex/hooks.json.session-atlas.bak` (or delete `hooks.json` if the plugin
created it). Otherwise the plugin adds nothing to the Codex home.

Deleting the Atlas data folder also removes the OpenCode launcher, route plugin, tab records and
action lock. OpenCode owns its database and service registration. If you no longer need the shared
service, stop it using OpenCode after closing its clients.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Notice "Xcode Command Line Tools (python3) are needed" | Run `xcode-select --install` or press **Install Command Line Tools** in **Settings → AI Session Atlas → Diagnostics**. Then press **Retry** on the AI Session Atlas tab. If you use another Python, set its path in **Settings → AI Session Atlas → Diagnostics → Python for the catalog**. |
| "no python3 fits (...)" | The listed interpreters are older than 3.8 or their SQLite lacks FTS5 with the trigram tokenizer. Update Command Line Tools in Software Update or set a custom `python3`. |
| "the port is used by another program" | Another program listens on `127.0.0.1:8787`. The port is fixed; stop that program and press **Retry**. A server left over from an older AI Session Atlas version is stopped and replaced automatically. |
| "the server did not start, see ..." | Read `~/Library/Application Support/session-atlas/server.log`. Press **Restart catalog** in **Settings → AI Session Atlas → Diagnostics** after fixing the cause. |
| Claude Code shows as not found, or a tab cannot start `claude` | Tabs run your login shell (`-l -i`). Make sure your shell profile puts `claude` on the `PATH`, or set another shell in **Settings → AI Session Atlas → Terminal → Shell for agent tabs**. |
| Search shows old results | Press **Rescan sessions** in **Settings → AI Session Atlas → Catalog**. |
| Codex shows as not found, or a Codex tab cannot start `codex` | Codex is optional. Make sure your shell profile puts `codex` on the `PATH`, as for `claude`, then turn Codex on in **Settings → AI Session Atlas → Agents**. |
| Codex sessions are missing from Search | The catalog reads `$CODEX_HOME` or `~/.codex`. If you moved the Codex home with `CODEX_HOME`, Obsidian must have the variable in its environment too (for example `launchctl setenv CODEX_HOME /path/to/codex-home`, then restart Obsidian and press **Rescan sessions**). Or set **Data folder** under **Agents → Codex** and reload Atlas. Check that Codex is ticked in the **Agent** filter. |
| A Codex tab starts a new session after a restart instead of the old one | The tab script looks for the session in `~/.codex/sessions/` only. With a moved Codex home, resume the session from Search. |
| A Codex card never shows that it waits for you | Codex permission prompts are read from the screen of the plugin's own tab. Move the session into a tab with **Move**. |
| A running Codex session is missing from Active | Only interactive terminal clients are shown. Plugin tabs use `--no-daemon` when available. For external clients using a shared server, only an explicit `codex resume <id>` can be matched; switching threads inside that external client cannot be tracked reliably. Restart that client with `codex --no-daemon resume <id>` for full tracking. The shared server is never stopped by Move. |
| OpenCode sessions are missing from Search or Statistics | Check **Settings → AI Session Atlas → Agents → OpenCode**. OpenCode 1 databases are unsupported. Upgrade to OpenCode 2 or point **Data folder** at the folder containing your OpenCode 2 `opencode.db`, then press **Rescan sessions** and check the **Agent** filter. |
| OpenCode or its service cannot be found or verified | Put `opencode` (or `opencode2`) and `lsof` on the login shell `PATH`. Check that the OpenCode 2 managed service runs locally with the same data folder as Atlas. If it is stopped, opening a tab or choosing a native session action can start it. |
| An OpenCode terminal still shows a permission after **Interrupt** | OpenCode 2.3.2 can leave a stale permission dialog visible after the run has stopped. Reconnect the terminal client to refresh its screen. |

## Development

Requirements: Node.js 20.19 or newer and `python3` 3.8 or newer.

```bash
npm ci                    # install build and lint tools
npm run build             # main.js and styles.css in the repository root, next to manifest.json
npm run lint              # ESLint with eslint-plugin-obsidianmd
npm test                  # Node tests, including the check that every page string is available in all eight languages
npm run e2e               # browser tests
python3 -m pip install pytest
python3 -m pytest -q      # Python tests
python3 tools/install_plugin.py --vault /path/to/test-vault --dev   # build into a test vault
```

With `--dev` the installed plugin reloads itself on every build and runs apart from your working
setup: its own server on port 8788 and its own data folder
(`~/Library/Application Support/session-atlas-dev`). Open that test vault in a second Obsidian
window. Without `--dev` the build is only staged: a running Obsidian keeps the loaded version until
you run **Reload the plugin** or restart Obsidian. Release installs never reload themselves.

`main.js` embeds the Python server, the page and the zsh tab scripts; the plugin unpacks them at
runtime. The server uses only the Python standard library.

Project layout:

| Path | Content |
|---|---|
| `obsidian-plugin/src/` | Plugin source (ES modules, bundled by esbuild) |
| `obsidian-plugin/styles.css` | Plugin styles |
| `obsidian-plugin/scripts/` | zsh scripts for agent terminal tabs |
| `atlas/` | Python server and indexer |
| `web/` | The catalog page (`index.html` and `web/js/`) |
| `tests/` | Python tests (pytest) |
| `tests/js/` | Node tests |
| `tests/e2e/` | Browser tests |
| `tools/` | Development tools: vault installer, status line script, mutation testing, test fixtures |
| `esbuild.config.mjs`, `eslint.config.mjs` | Build and lint configuration |
| `manifest.json`, `versions.json` | Obsidian plugin manifest and version map |
| `main.js`, `styles.css` | Build output, not committed |

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md). Report security issues as described in
[SECURITY.md](../SECURITY.md). This project follows the [Code of Conduct](../CODE_OF_CONDUCT.md).

## License

[MIT](../LICENSE). The release `main.js` and `styles.css` include xterm.js and its addons (MIT); see
[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).
