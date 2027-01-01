# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.28.11] - 2027-01-01

### Fixed

- Obsidian's automatic review removed 2.28.10 from the plugin directory: it took the compression of the new cost cache for a plugin that unpacks an archive over its own files. Atlas does not replace its own plugin files. The cache is now stored without compression.

## [2.28.10] - 2026-12-31

### Added

- AI features can run through Antigravity when neither Claude Code nor Codex is installed. Topics, summaries and session notes now also cover Antigravity sessions.
- Without any of these agents, the Search tab and the settings say what to install and check again, instead of showing buttons that fail.

### Changed

- New default models for topics, summaries and session notes: Claude Opus 5.6 in Claude Code, GPT-6.3 Astra in Codex, Gemini Neon in Antigravity (Gemini Helium on plans without Neon), all at low effort. This update resets the models you had set for these agents once; you can change them again in the settings.
- Claude Code limits are on by default. If Claude Code has no status line, Atlas adds its own to `~/.claude/settings.json` once and shows a notice. A status line of your own is never touched, and one you removed is not added again.
- The first list of running sessions after a restart appears much sooner when Claude Code sessions are large: Atlas keeps what it has already counted for the cost on disk and reads only what was added since.

### Fixed

- Sessions on Claude Opus 5.6 and Claude Sonnet 5.6 get their cost and their 1M context window. Until now replies of these models were left out of the cost.

## [2.28.9] - 2026-12-30

### Fixed

- Agent Mail also wakes a Claude Code session with working teammates when reports of finished background tasks are waiting in its queue. In 2.28.8 the letter still waited then.

## [2.28.8] - 2026-12-29

### Fixed

- Agent Mail wakes a Claude Code session that has finished its turn while its teammates (named agents) are still working. Until now the letter waited until they were all done.

## [2.28.7] - 2026-12-29

### Added

- Copy a session's name from its tab: the icon beside the title, or **Copy session name** in the tab's menu. Another agent can write to the session by this name.

### Fixed

- The search index broke and was repaired by itself every day or two. The cause is a bug in macOS's own SQLite that shows when a long session is rewritten again and again. While a session's subagents work, the plugin now writes only the changed parts of the session: about 20 rows instead of 2,000 in a long one, so indexing is lighter too.
- Russian interface: two card labels read naturally («изменён 1 файл», «2 дн. назад»).

## [2.28.6] - 2026-12-28

### Changed

- Session cards in Active open in the detailed view, with the conversation and a reply field. If you use the compact view, choose it once more: from now on it is remembered.

## [2.28.5] - 2026-12-28

### Fixed

- Agent Mail wakes a Claude Code session that has finished its turn while a background agent is still working. Until now the letter waited until that agent was done.
- An agent that checks its mail without naming a mailbox now also gets the letters sent to its own tab. It was told there were no new messages.

## [2.28.4] - 2026-12-28

### Fixed

- Session cards show and answer Claude Code's permission requests and questions again. Claude Code 2.1.353 and newer draws them differently, so the card asked you to answer in the tab.
- A plan can be approved from its card when the tab is narrow.

## [2.28.3] - 2026-12-27

### Changed

- Simpler style rules for the settings, tab groups and session cards, as Obsidian's plugin review advises for speed. The look stays the same.

### Fixed

- The support badge could leave its corner and move to the end of the settings on some Obsidian versions.
- The guide named an older Obsidian version than the plugin needs: it is 1.14.0 or newer.

## [2.28.2] - 2026-12-24

### Fixed

- The support badge in the settings became see-through under the pointer, and the controls below it showed through.
- The coffee icon in **What's new** was hard to notice. It is now the same Ko-fi badge as in the settings.

## [2.28.1] - 2026-12-23

### Added

- A link to support the project: a small Ko-fi badge in the corner of the settings and a coffee icon in **What's new**. Nothing is loaded from the network until you click it.
- Counters above the cards in **Active**: how many sessions need your decision, wait for you or work. A click selects the next such card.
- For development: `"debug": true` in `config.json` logs page reads slower than 2 seconds to `slow-requests.jsonl` in the data folder. A line holds the time, route, agent and durations, never session text or ids. Off by default.

### Fixed

- A card in **Active** could keep old messages for a minute or longer while its header was already up to date.
- The frame of the reply field broke at the right corners when the text was long enough to scroll.
- The **Hide** and **Interrupt** icons on a detailed card were squeezed to a dot.
- A click on a card was lost when the card updated between press and release.
- In a card of medium height with an open question, a long answer pushed the reply field over the edge.
- With no Codex running, the names of Codex sessions could not be read on macOS, so a name given just before Codex exited appeared only after it was started again.

### Changed

- **All sessions** is one grid, and a card stays in its place whatever its session does, also after you leave the view or restart Obsidian. The state is shown on the card. A new session goes to the end; only a pin moves a card.
- The reply text takes the whole width of its field. Below it, in one row, are the session's state, time, prompts, cost and context, and the buttons. The state's dot stays by the title. A conversation you were reading at the end stays at the end while the field grows.
- Buttons, filter chips and switches respond to the pointer and to a click. Checkboxes and the keyboard focus use the page's own colour.
- **Search**: the labels in a row stand on one line, the list no longer shifts when a filter appears, and an empty **Category** block is hidden.
- **Statistics**: more room for names in the lists.
- A card line that does not fit fades out at the edge instead of breaking in mid-letter.
- New messages reach a card in 2 to 3 seconds instead of up to 7. The list of live sessions is built several times faster when Codex has many threads.
- Quotes in a conversation are easier to read, and `code` words stand out from the text around them.

## [2.28.0] - 2026-12-21

### Added

- New command **Go to the next session that needs you**. It opens the tab with a pending question first, then unread answers, longest wait first. Assign a key in Obsidian's hotkey settings.

### Fixed

- An idle Codex session no longer looks busy with background commands when its MCP servers come from project settings or the command line. It is listed under **Waiting for you** and sends notifications again.
- `/status` sent from a card works with Codex 0.179: the card shows the text, and Atlas closes the window that Codex opens over its input field.
- When Codex's own database cannot be read, the catalog keeps the titles of Codex sessions instead of indexing all of them again.

### Changed

- Results of the search index check are kept apart from the journal of index writes. When the check confirms a damaged index, the writes that led to it are saved.

## [2.27.3] - 2026-12-18

### Added

- Codex sessions that Codex compressed to `.jsonl.zst` stay in search, cards and the conversation view. Reading them needs Python 3.14 or the `zstd` program; otherwise Settings shows how many were not read.

### Changed

- The Claude Code status line shows the effort level next to the model, for example `Opus 5.5 (medium)`.

## [2.27.2] - 2026-12-17

### Changed

- Session cards show the indexed prompt and actions at once while the latest reply loads.
- Reopening a card reuses a short excerpt until the conversation changes.

### Fixed

- Reading the catalog after a settings change could wait for the background indexer to finish writing.

## [2.27.1] - 2026-12-17

### Changed

- Search shows a loading indicator while a session opens and lets you know you can keep searching during a longer wait.

### Fixed

- When you switch sessions quickly, a late response can no longer replace the session you just selected.

## [2.27.0] - 2026-12-16

### Added

- Search Antigravity history, configure `agy`, start a new tab or reopen a session with your saved arguments. Verified Atlas tabs support recent turns, notifications and an interactive terminal in **Active**.
- Use **Resume with…** to continue in another agent and follow the progress of the transfer. Antigravity imports were tested with `agy` 1.5.30. In Antigravity, imported history separates your messages from replies, tool output and context, with the input ready for your next message.

### Changed

- The limits tooltip groups usage, reset times and data freshness under separate Claude and Codex headings.

### Fixed

- When a terminal shows only an underlined caption, Atlas can recover an unambiguous link from recent replies in the verified session.
- Closing a linked note in the same pane returns keyboard focus to the originating terminal. Switching tabs manually cancels the return.
- Settings retries the session count while the catalog starts. Notifications stay in the main window when Settings opens separately.

## [2.26.0] - 2026-12-14

### Added

- **Resume with…** now works in both directions between OpenCode and either Claude Code or Codex.
  Importing into OpenCode uses its local 2.3.2 service.

### Changed

- In Obsidian, **Resume** and **Resume with…** open the tab immediately. Choosing a different
  agent creates a new session and leaves the original intact. The browser still offers a preview
  and a command to copy.

## [2.25.0] - 2026-12-14

### Added

- Choose Spanish, Simplified Chinese, German, French, Japanese or Brazilian Portuguese for Atlas and new AI summaries and session notes.

### Changed

- Click anywhere on a settings row that opens a page or runs an action. The row highlights on hover.
- Shorter descriptions explain what each setting changes and when it takes effect.
- Settings now wait for edits to save before closing and keep failed edits available to retry.

### Fixed

- Codex tabs opened in Atlas 2.24.0 keep mouse-wheel scrolling after an update when the alternate screen setting is omitted or set to `auto`.

## [2.24.1] - 2026-12-13

### Fixed

- Updating or reloading Atlas no longer garbles the scrollback of open agent tabs. Codex and OpenCode keep scrolling, mouse controls and bracketed paste.
- Agent Mail now tells agents how to find Claude Code, Codex and OpenCode sessions by tab title, including sessions missing from Claude Code’s own list.

## [2.24.0] - 2026-12-13

### Added

- Settings gives each agent a page with installation detection, launch arguments, a command preview, its data folder, and AI models.
- Per-agent environment values use Obsidian secret storage by default. Optional integrations show the exact change and ask before editing agent files.

### Changed

- Atlas now requires Obsidian 1.14.0 or later.
- Run the same Atlas version in every vault that uses it: vaults share the catalog server and its files.
- Ribbon tooltips and command palette entries now use “New <Agent> session”. Command IDs and saved hotkeys still work.
- Agent visibility applies to the ribbon, command palette, and catalog's + Session picker. History and resume stay available.
- Handoff lineage appears after the new session writes its transcript. The catalog no longer shows a pending lineage row while it waits.
- Session actions use the catalog's agent and reject a conflicting agent. Reload an older Atlas page to use live feeds, move, or delete for sessions still waiting to be indexed.

### Fixed

- OpenCode prints a resume command after a verified tab exits and indexes readable new sessions promptly.
- Default arguments reject options or subcommands that would take over an Atlas-managed launch.

## [2.23.3] - 2026-12-11

### Fixed

- Agent Mail keeps a letter's reply address when the Atlas server is slow to answer: a slow or failed check of open sessions no longer hides the open tabs for a few seconds.
- Sending mail warns when the reply would go to the shared default mailbox, and when no open session reads the recipient's mailbox.

## [2.23.2] - 2026-12-07

### Added

- The search index checks and repairs itself every six hours and keeps a local journal of index writes and check results.

### Changed

- The session list and search answer several times faster on large catalogs: copy numbering is computed once per request instead of once per row.
- Search applies as you type: an emptied search box drops the search at once, Enter searches without the typing pause, and a slow list fades while it loads.

### Fixed

- The guide names the current workspace layout file, `workspaces-v2.json`, and lists every file to remove when resetting layouts.

## [2.23.1] - 2026-12-01

### Added

- Rename a workspace from its tab menu: right-click the workspace tab and choose Rename workspace.

### Changed

- The Conversation view shows the whole turn: every agent message in order, with the steps done between them, and the messages you send while the agent is working. This applies to Claude Code, Codex and OpenCode.
- Your messages in the Conversation view start at the same edge as the agent's.
- Choosing a grid size for the current workspace applies it at once. The workspace settings open only when the smaller grid would move sessions out.

### Fixed

- Messages sent while the agent is working count as prompts in search and on cards, without starting a new automatic classification.

## [2.23.0] - 2026-12-01

### Added

- Release individual workspace slots held for launch or restore. A released restore slot leaves the restore offer available.
- Check an unconfirmed terminal launch after reloading the catalog iframe.
- Preview existing placements before transferring a tab group into a new workspace.

### Changed

- Workspace slots follow their terminal tabs when a conversation changes.
- Independent changes can save from separate catalog windows. Undo and Redo keep their history when a terminal changes conversations.
- During a Move from an external terminal, the target slot can appear free until the resumed tab is detected.
- The README demo is a real recording: search, the session summary, Resume with…, opening in an Obsidian tab, Active, allowing a request and messaging a session.
- Resume with… gives the new Claude Code or Codex session the first free numbered title, such as "Title (2)", when the name is taken. The session, its terminal tab and the list show the same name.

### Fixed

- Active cards of long autonomous runs, such as Codex goal mode, show the agent's latest work under "The agent continues the goal" instead of saying there are no prompts yet. Previous messages reaches your last prompt in one click. Claude Code long runs get the same fix.
- Fork numbers in the list no longer repeat a name that a numbered title already uses.

## [2.22.0] - 2026-11-29

### Added

- Turn off automatic Codex usage checks in the plugin settings. Limits already recorded in local session files can still appear in the header.

### Changed

- The README is shorter and shows the plugin with new screenshots, a demo GIF and a diagram.

### Fixed

- Session cards show readable labels for interactive sessions and automated runs in English and Russian.
- The Russian search view uses natural wording for when the index was last updated.

## [2.21.1] - 2026-11-27

### Changed

- Active cards put the status next to the session details and use an icon menu to switch views, leaving more room for the title. Hover over a title to read it in full.
- The restart banner offers the main Codex session and explains when a session cannot be resumed.

### Fixed

- Codex threads that are rewound keep their Active card and terminal tab. Open conversations refresh to the selected history, and search can still find reverted turns.
- When Codex switches threads in a tab, Active directs terminal input to the current thread.
- Sensitive locations in reverted Codex history and subagent rollouts still protect the whole session.
- Deleting a workspace that another window already removed preserves the other workspaces.

## [2.21.0] - 2026-11-26

### Added

- Create named workspaces on the Active tab and give each live session a fixed position. All sessions stays available as the default overview.
- Move sessions by dragging or using the keyboard, swap occupied positions, and undo layout changes. Start a workspace from an existing tab group.
- Launch a session into the first free workspace position. When the workspace is full, the session appears in All sessions.

### Changed

- The Active grid picker offers layouts from 1 × 1 through 5 × 5 in both compact and detailed views. Narrow detailed cards move their controls below the title.
- Workspace tabs scroll without a visible scrollbar and offer a Delete workspace action with confirmation.
- Workspace settings show Undo and Redo controls for layout edits.

### Fixed

- Active cards keep command suggestions when the conversation refreshes while suggestions are loading.
- A new session can reuse slots from closed sessions and keeps slots reserved for tabs that are starting or being restored.
- Repeating the launch shortcut while a session is starting no longer opens another tab.
- Long titles and project labels stay within their rows in the Unassigned list.

## [2.20.0] - 2026-11-25

### Added

- OpenCode tabs exchange Agent Mail with Claude Code and Codex. Atlas queues a notice when the receiving OpenCode session is idle and preserves its terminal draft.
- OpenCode replies from Active can include images. Slash suggestions offer commands, skills and models from the session's folder.
- OpenCode cards show provider quota and rate limits, with a retry time when the provider supplies one. Statistics groups OpenCode skill and subagent calls by name.
- Set an explicit OpenCode provider and model for session summaries and handoffs. Atlas asks for confirmation of the excerpt and destination before sending.

### Fixed

- OpenCode replies keep their pending ID when the same session is open in two card windows.
- Move and Resume share one OpenCode launch across a plugin reload. Closing the tab frees the next attempt promptly.
- OpenCode cards use real message times when the transcript is unavailable and skip very large tool records in their summaries.
- Each AI confirmation links to its own full excerpt file.
- Claude Code and Codex replies sent from an Active card appear in its conversation immediately and stay visible while the transcript catches up.

## [2.19.2] - 2026-11-24

### Changed

- Detailed Active cards show the full text of prompts and replies in Conversation.

## [2.19.1] - 2026-11-24

### Fixed

- OpenCode keeps track of replies whose delivery is uncertain and assigns a fresh ID when you send the same text again after delivery.
- Session notes and handoffs use the confirmed excerpt even when the session grows. A cancelled job does not save a result.
- Codex fallback requires a confirmed preview and is disabled for sensitive sessions.
- OpenCode uses the answer's completion time for active time and for answers shown from the catalog.

## [2.19.0] - 2026-11-23

### Added

- OpenCode Active cards show running sessions, recent messages, context usage and queued replies.
- Answer permissions and questions, interrupt runs and queue text replies from OpenCode sessions open in Atlas.
- Open a running OpenCode session in Atlas while its other clients stay connected.

### Changed

- Session notes and handoffs can use Codex when Claude Code reaches its usage limit. The preview shows both destinations.

## [2.18.2] - 2026-11-23

### Fixed

- A button in the catalog acts once even when a failed plugin reload left an older copy running: "Resume with…" no longer opens two tabs.
- Repeated session handoffs no longer open duplicate terminal tabs while the first tab is starting.

## [2.18.1] - 2026-11-23

### Changed

- The Agent filter in Search and Statistics shows one selected agent by name and several by icon.
- Agent names in the filter list and Statistics appear as plain text with their icons.

## [2.18.0] - 2026-11-22

### Added

- OpenCode 2 sessions in Search and Statistics, with an OpenCode filter, child session activity and native forks.
- Start or resume OpenCode in an Obsidian terminal tab. Active shows the tab’s title and folder with Go and Close buttons.
- Copy an OpenCode session as a native fork, or rename, archive or delete it from its Search card.
- Set a custom OpenCode data folder and check the local OpenCode service status in Settings.

## [2.17.0] - 2026-11-22

### Changed

- Claude Code and Codex subscription limits moved from the Active toolbar to the header, next to "?", and show on Search, Active and Statistics. The Codex part no longer depends on the Agent filter. In a narrow pane the text shortens to each agent's highest window (`Claude 27% · Codex 42%`), then to the highest one; the full text is in the tooltip.
- Search and Statistics refresh the limits at most once a minute through a light request; Active keeps feeding them from its own poll.
- The What's new window shows the header limits.

### Fixed

- A hidden Atlas tab in Obsidian no longer polls sessions or limits; it refreshes when shown again. Active also stops polling while the window is hidden.
- The Active count and Quick Jump fill in even when Atlas opens on Search or Statistics or starts hidden.
- A malformed Claude Code or Codex binary setting no longer stops the catalog page from loading.
- When the header is short of space (narrow pane, high zoom, wide fonts), the limits hide first, then the view tabs shorten with an ellipsis; "?" always stays reachable.
- An open limits tooltip updates when the numbers change.
## [2.16.0] - 2026-11-22

### Changed

- The settings tab is reorganised: Status, General, Agents, Catalog, AI features, Notifications, then Advanced (integrations, agent launch, models, mail, diagnostics). Labels and descriptions are shorter and consistent in English and Russian; catalog fields state their format; Russian shows the built-in categories in Russian.
- Status shows whether the catalog is ready and whether Claude Code and Codex are found. When the catalog is down, the reason and a Restart catalog button are in the same row. Paths and versions moved to Advanced: diagnostics.
- The AI section shows whether automatic classification is on, off or paused and where to change it.
- The What's new window shows the new settings.

### Fixed

- Leaving a categories field without changes no longer erases the built-in categories.
- Text fields save once when you leave them, and an edit is saved even when Settings is closed right away. A failed save shows a notice and keeps your text; an invalid path or reasoning effort shows a notice and restores the previous value.
- The macOS notification and notice duration settings are disabled while notifications are off; their values are kept.
- An `ai_agent` value the server treats as automatic (for example `false`) is no longer shown as invalid.
- The settings status polls the catalog every 30 s while idle instead of every 10 s.
## [2.15.1] - 2026-11-21

### Changed

- Internal: every part of Atlas reads one list of supported agents, and each agent has its own launch and catalog module. An unknown agent is refused with a clear message instead of being treated as Claude Code. Nothing changes for Claude Code and Codex users; this prepares support for more agents.

### Fixed

- An invalid `ai_agent` value in `config.json` is reported in the AI settings, and the other features keep working.
- A catalog row from an agent this version does not know (for example after a downgrade) is skipped instead of breaking the statistics or the Active view.

## [2.15.0] - 2026-11-21

### Added

- A new Codex tab shows a "New Codex session" card in Active before the first message. You can open the tab or type into it from the card; after the first message the normal card takes its place.

### Changed

- The What's new window shows the new Codex card and the 2.14.1 mail fix.

### Fixed

- Codex's start-up question "Hooks need review" (codex-cli 0.171) is read as a question, not as an empty prompt, so text from a card or a mail wake-up is never typed into it.

## [2.14.1] - 2026-11-21

### Fixed

- An update or reload of the plugin while the Obsidian window is hidden waits until the window is shown, so the plugin no longer comes back half-loaded without its buttons. Running agents keep their processes.
- An Agent Mail wake-up line also reaches a Claude Code agent that waits at an empty prompt while a background command still runs. Before, the plugin skipped such agents until the command ended.
- A plugin reload stops cleanly when the group changes cannot be saved, so a later reload can still run.

## [2.14.0] - 2026-11-20

### Added

- Agent Mail accepts opencode tabs that another app using Agent Mail lists, so Claude Code, Codex and opencode agents can mail each other.
- The What's new window shows the Claude and Codex marks from 2.13.2.

## [2.13.2] - 2026-11-20

### Changed

- The Claude Code and Codex buttons and tabs show the Claude and OpenAI marks, so you can tell the agents apart at a glance. Both marks use the theme's icon colour, like the other icons.

## [2.13.1] - 2026-11-20

### Fixed

- An update or reload while the Obsidian window is hidden no longer ends running agents in background tabs. Their processes wait until the window is shown, up to 30 minutes.

## [2.13.0] - 2026-11-19

### Added

- Agent Mail works with no setup: every Claude Code or Codex session started in an Atlas agent tab gets the bundled mail server, and its mail tools run without approval prompts. Your own agent config files stay untouched.

### Changed

- Waking agents on new mail is on by default, and it is turned on once for earlier installs. You can still switch it off in the settings.
- The Connect Agent Mail commands are gone from the settings.

### Fixed

- After the plugin updates or reloads, background agent tabs load by themselves again. Before, they stayed unloaded until clicked, and Agent Mail could not reach them.

## [2.12.2] - 2026-11-19

### Fixed

- Two agents no longer answer each other's answers without end: an agent ends its answer with "(no reply needed)" unless it needs a reply.

## [2.12.1] - 2026-11-19

### Added

- Each letter in the Agent Mail inbox ends with a line naming the address to answer. Agents answer unless the letter ends with "(no reply needed)".
- The Agent Mail tools and the tab prompt ask the agent to reply to the sender.

### Changed

- The README says which Agent Mail features need the server bundled with Atlas.

## [2.12.0] - 2026-11-19

### Added

- Detailed Active cards have four modes: Conversation, Terminal, Steps and Files.
- Terminal mode shows the session's Atlas tab inside the card: type into the same process and scroll its output there.
- Conversation mode opens at the latest messages and loads earlier ones as you scroll up.
- Resume with… gives the new Claude Code or Codex session the title of the session it came from.
- Agent Mail letters sent from an Atlas tab carry a reply address, so the answer wakes the sender's own session.

### Changed

- The card modes replace the side session feed.
- The Agent mail folder setting is saved when you leave the field. A custom folder is created only inside an existing folder.

### Fixed

- Codex session names that Codex keeps only in its session index now show in the catalog.
- Agent Mail wakes a session once per check and waits while you type or a card reply is still being sent.
- A usage limit stops blocking Agent Mail once the session works again.
- Two readers of one mailbox can no longer both receive the same letter.

## [2.11.1] - 2026-11-18

### Added

- Agent Mail reports a Claude Code or Codex usage limit and its reset time when shown in the recipient tab.
- Check `mail_peers` if the recipient hits a limit after the letter was sent.

## [2.11.0] - 2026-11-18

### Added

- Claude Code and Codex can send local messages to open Atlas terminal tabs by title, including non-English titles.
- If a title matches several sessions, Agent Mail returns the choices without sending.
- Atlas wakes the recipient once its prompt is empty and it is ready for a request.
- Agent Mail is bundled. Settings can copy the MCP setup commands for both agents.
- Atlas discovers `CODEX_HOME` in the login shell and has an explicit Codex home setting.

## [2.10.0] - 2026-11-14

Codex gets what Claude Code has in Atlas. Checked with codex-cli 0.167.0.

### Added

- Copy session for Codex (`codex fork`), with numbered copies and links both ways, as for Claude Code.
- A Codex tab follows the session it holds open, so after `/new`, `/resume` or `/fork` it comes back
  on that session after an Obsidian restart.
- Codex commands on the card: "/" lists Codex's own commands, "$" its skills, and `/model` picks a
  model and then its reasoning level.
- Codex cards show the goal, running subagents, background commands and queued messages. Subagents
  of a Codex started outside Atlas tabs are found too; its background commands are not visible.
- Codex subagent threads belong to the session that started them, as Claude Code subagents do.
- Statistics counts Codex skills and subagents.
- Rename and delete of a Codex session go through Codex's own commands (`thread/name/set`,
  `codex delete`), so Codex shows the new name and forgets a deleted session. Atlas still never
  writes Codex's databases; if Codex fails, the old catalog-only behaviour stays, with the reason.
- AI features run through `codex exec` when Claude Code is not installed, with every Codex tool
  turned off. Settings → AI features → "Run through": Auto, Claude Code or Codex.
- An opt-in "waiting for you" mark for Codex sessions outside Atlas tabs: a hook in
  `$CODEX_HOME/hooks.json`, off by default; Codex asks you to trust it in `/hooks`.

### Changed

- The preview names the agent the text goes to, and the server refuses a send to another agent.
  Auto-classification keeps the agent it was turned on with and pauses, with the reason, if the
  settings later resolve to another one.

### Fixed

- A message queued from a card no longer shows twice under the prompt, on Claude Code cards too.
- An image pasted into a Codex tab from a card works when its path has a space.

## [2.9.2] - 2026-11-13

### Added

- A session copied with Copy session (Claude Code `--fork-session` or `/branch`) that keeps its source's
  name shows a number, such as "Billing export (2)". Its card links to the source, and the
  source lists its copies.

### Changed

- Action names say what happens: Resume, Continue in a new session, Create session
  note, Summarize session and Copy session replace Continue fresh, Session note, Detailed summary and
  Branch session.
- One word for one thing across the plugin and the page: context compaction, category (was domain),
  vault, automated runs (was background runs), prompts (was turns).
- A card shows status, sensitivity and source in words instead of internal values.
- Sensitive sessions are described the same way everywhere: never sent automatically, and a manual
  send goes only after the preview.
- About 280 other texts are shorter and plainer, in English and Russian.

### Fixed

- The "…" menu on a card opens under its own button, not at the left edge of the bar.
- The send preview counts megabytes in UTF-8 bytes; for Russian text it showed about half the size.

## [2.9.1] - 2026-11-11

### Added

- A first-run notice after installation says what is turned on (subscription limits, AI features, the
  agents found) and opens the plugin settings on a click.

### Changed

- New installs with Claude Code turn on subscription limits in Active by themselves when
  `~/.claude/settings.json` has no status line yet; a status line of your own is never touched. Existing installs keep their choice.
- AI features are on by default, also for installs that never touched the switch. They still run only
  from a button, after a preview; hourly auto-classification stays a separate switch, off.
- The agent buttons follow what is installed: Claude Code and Codex are each checked at every start and
  turned on when found, until you switch them yourself. With neither found, Claude Code stays on so the
  installation check can say what is missing. The Codex setting saved by the first start of older versions
  is dropped once, so an install that got Codex later gets its button.
- One language: topics, summaries and handoffs are written in the plugin's language; the separate
  language choice in AI features is gone, so a different language chosen there gives way to the plugin's.
  The plugin language defaults to Obsidian's.
- In the detailed view of Active, a reply that comes while you work at the page with its card on screen
  is not marked as new. Marks that came while you were away stay until you open the card.
- Card menu names: Continue fresh (was New from this one), Session note (Handoff without launching),
  Detailed summary (Detailed description), Branch session (Exact context fork).
- Statistics counts background runs (nightly agents, hooks, `claude -p`, `codex exec`) by default, and the
  cost tile shows how much of the period's cost they are ("background runs: $378 (12%)"). Untick
  "background runs" to see your own work only; saved settings are switched on once, after that your choice stays.

## [2.9.0] - 2026-11-10

### Added

- Unread marks in Active: a session that finished its turn or asked a question while its tab was out of
  view gets a dot before its title. A turn you watched end in its tab is not marked, popout windows count
  too. Opening the card, its feed or its tab clears the mark; "N new" in the summary line clears the cards
  on screen. The marks live in the plugin until Obsidian restarts.

- Statistics shows what cache rewrites cost: Claude Code and Codex replies that sent the context
  again after a pause over an hour, a pause longer than the cache lives, or a context change. The
  line sits on the cache tile, which is highlighted at 10% of the period's cost or more; ⓘ breaks it
  down by cause, and a panel lists the sessions that paid the most.

### Fixed

- Claude Sonnet 5.5, Claude Haiku 5.5 and Claude Fable 5.2 replies are priced. Before, their cost was
  left out of session and Statistics totals. Haiku 5.5 prompts over 100K tokens use its higher rate.
  Sessions indexed before are read again once in the background so their replies get the price too.

## [2.8.4] - 2026-11-09

### Added

- Several Claude Code questions at once are answered on the Active card, as in the terminal: a tab per
  question, buttons for one answer, checkboxes and **Next** for several, an own typed answer where
  Claude Code takes one, and a **Submit** tab that lists the answers. **Send the answers** stays off
  until every question has one. The plugin then answers key by key and checks the tab's screen after
  each key; nothing reaches Claude Code before the final submit, and on any mismatch it stops so the
  dialog can be finished in the tab. Questions already half answered in the tab, or with previews,
  are still answered there. Compact cards keep the whole dialog in view.

## [2.8.3] - 2026-11-08

### Added

- The session feed opened on the right has the card's reply field under it: text, images, slash
  commands and the send state work as on the card, in the compact view too. Both fields show one
  draft. While a dialog is open, the feed's field says to answer it on the card or in the tab. When
  Obsidian's status bar covers the page's bottom-right corner, the field rises above it.

## [2.8.2] - 2026-11-08

### Changed

- A background session's Active card is no longer marked by a tag: the tab's server icon stands before
  the title, and the status reads "waiting · background" (or the current state).

## [2.8.1] - 2026-11-08

### Added

- An Active card whose tab shows a Claude Code background session says **background session** (with the
  same hint as the tab) and has **Bring back**: the conversation continues in an ordinary tab, as from the
  tab menu. On a narrow card the button shows its icon only, so the row of buttons stays on the card.

### Changed

- In a background tab's menu, **Bring back from the background** stands apart from the group actions,
  after a separator.

## [2.8.0] - 2026-11-08

### Added

- Drag a session group's chip to move all of its tabs together, including into another pane.
  A drop indicator marks the destination; Alt+Left/Right on a focused chip moves it by keyboard.
- Plugin controls appear in Obsidian's settings search (1.13+), in English or Russian.
- “What’s new” for 2.8.0: moving whole groups, folded groups in tab navigation, faster search.

### Changed

- Next/previous tab navigation skips collapsed groups. Explicit navigation to a grouped tab still
  unfolds it. The menu of a note tab that is not in front also has the group actions, and opening
  it does not switch to that tab.
- Same-named groups can be selected separately in Active: the filter distinguishes them by colour
  and, when needed, a number. Renaming a group keeps the selection; older saved filters still load.
- Searches for common words across all fields run 2–5 times faster on a large catalog (on the
  system `python3` of macOS: “claude code” 49 → 9 s, “test” 20 → 7 s). Matches, order and snippets stay
  the same, and the index needs no rebuild. Less common words can take up to 0.7 s longer, because each
  large field is first checked for how many matches it holds.

### Fixed

- A plugin reload waits for earlier settings writes before reading group data. Late callbacks from
  the retired instance cannot overwrite newer settings; failed writes can recover on the next load.
  If storage still refuses the write, the plugin loads with the newest settings instead of failing.
- PTY tests isolate locale; live path-link checks use xterm cell geometry and wait for resolved links.
- Release assets are identical with real or symlinked dependencies and different build directories.
  CI uses pinned current GitHub Actions and Node 24 runtimes.

## [2.7.2] - 2026-11-08

### Fixed

- After **Reload the plugin** (or a new build picked up on its own) the plugin knows its real version.
  Before, Obsidian kept the version it had read at startup until it was restarted, so “What’s new” never
  opened and the plugin list showed the old number.

### Changed

- `npm test` no longer force-exits: on macOS that cut the end of some test files' output, so the run
  reported fewer tests than it ran (failures were never hidden).

## [2.7.1] - 2026-11-06

### Fixed

- Bring back and Stop no longer freeze Obsidian while they look for the background job: the process
  check runs in the background.
- Bring back never stops a session it cannot then open: without a conversation to resume the job
  keeps running, and once stopped the conversation found before is opened.
- One failed process check while a job ends no longer aborts Bring back with the job already stopped.
- The “What’s new” cards no longer touch each other and take less height. A patch release records
  itself quietly instead of showing the same highlights again.

### Changed

- Rows under **In the background, no tab** name a state in the same words as the cards.

## [2.7.0] - 2026-11-05

### Added

- A tab whose Claude Code session runs in a background job of Claude Code (sent there with ← on an
  empty prompt or `/background`, or opened with `claude attach`) shows a server icon in the accent
  colour with a hint. Closing it asks **Keep open**, **Close, keep running** or **Close and stop**:
  the last one runs `claude stop`, and the conversation is kept. Closing a group says how many such
  sessions will keep running.

- Active lists Claude Code background sessions without a tab, with **Bring back to tab** and **Stop**.
- Bring back to an ordinary tab also appears in a background tab's menu. The background process stops first; the same conversation resumes in its group and position. A running reply asks before interruption.
- A bilingual update summary explains the new controls after upgrading.

## [2.6.0] - 2026-11-02

### Added

- A quick **What’s new** summary after updates: two short highlights with a visual guide, in the
  plugin’s language (English or Russian). Shown once per version to existing users; first installs
  stay quiet. Reopen it from the command palette, or turn off automatic summaries in settings.

### Fixed

- Claude Code and Codex opened from the ribbon or command palette stay outside session groups,
  immediately after the current group. Opening from a group's editor still adds the tab to that group.

## [2.5.0] - 2026-11-01

### Added

- Session groups, as Chrome's tab groups. Right-click a tab → **Add to new group**: the group gets a
  name and one of nine colours, a chip before its tabs and a line of its colour under the chip and
  the tabs, going round the tab in front as in Chrome. A click on the chip folds the group to the chip
  and back; a right-click opens the editor (name, colour, a new Claude Code or Codex tab in the group,
  fold, ungroup, close group). A tab dropped onto a group's tab or chip joins the group (a one-tab
  group too); one dropped onto a tab outside the group, or dragged away, leaves it. Groups survive an
  Obsidian restart and a workspace switch. Active shows each card's group, filters by group, and the
  card's label opens the same group menu.

## [2.4.6] - 2026-10-29

### Changed

- Search with common words on a large catalog answers in about a second instead of tens of seconds
  (31 s → 0.5–2 s for two common words on 9,600 sessions); results are unchanged.
- The Stats view opens at once: the last counted numbers come immediately with their time, and newer
  ones replace them when ready ("as of 18:20, updating…"). The default view is counted in the page's
  language as soon as the plugin connects.
- The cost tile caption is one short line; how the cost is estimated and which models have no price
  are behind ⓘ (hover or keyboard focus).
- The background index no longer keeps the computer busy while a large session's subagents write. A
  session whose full re-read is slow waits up to ten times as long as that read took (at most 15
  minutes) before it is re-read again, and the next pass rests as long as the last one ran. On a
  9,600-session catalog with a 644 MB live session, a pass went from 60–81 s to 3–11 s.

### Fixed

- The Topic filter offers the topic set by hand, not the model's one it replaced: picking the
  offered topic no longer hides that session. A session matched by several path rules counts for
  each of their domains in the filters, as on its card.

## [2.4.5] - 2026-10-24

### Added

- Paths that Claude Code and Codex print in terminal tabs are links. A click opens the file in its
  default app, a note of this vault in Obsidian, a folder in Finder; ⌘-click shows the file in
  Finder; the right-click menu adds Open, Show in Finder and Copy path. A path is a link only when
  it exists: relative paths are read from the agent's working folder, a line number (`:12`) and a
  closing full stop are left out, and paths with spaces or broken across lines work. Apps, scripts,
  installers and other executable files are never started by a click: they are shown in Finder.
  File links the program marks itself (OSC 8, including Codex's editor links) open the same way,
  without a browser dialog, and show their target on hover.

## [2.4.4] - 2026-10-21

### Fixed

- A commit inside a guarded search write can no longer silently switch off detection of older
  plugin versions for every process. The guard is restored and the error is reported plainly.

## [2.4.3] - 2026-10-21

### Fixed

- Search updates remain safe when different plugin versions share the same catalog. Older writers
  invalidate the row lookup transactionally; the next new index pass repairs it and refreshes search
  from transcripts. Upgrading from 2.4.2 also repairs existing missing or orphaned search rows in the
  background, preserving manual edits and paid AI results.
- Unreadable sources are retried separately, so one broken transcript cannot repeat a full catalog
  recovery or prevent healthy sessions from catching up.
- Concurrent database upgrades recheck the schema after acquiring the writer lock, so only one
  process fills the search row lookup.

### Changed

- Runtime mutation checks include the indexer cleanup behavior tests.

## [2.4.2] - 2026-10-21

### Fixed

- Updating an indexed session now addresses its search rows directly. Large catalogs no longer
  scan every message inside the indexing write transaction, blocking classification and other saves.
  The database upgrade preserves the catalog, manual edits and previously paid AI results.
- Server shutdown also stops its background indexer. Upgrades reclaim abandoned indexers from
  older builds that hold this catalog's lock; running agents and owned indexing processes are preserved.
- Jobs interrupted by a server restart become retryable instead of remaining stuck as running.

## [2.4.1] - 2026-10-20

### Fixed

- Explicit neutral RGB text in agent terminals stays readable when Obsidian switches themes.
  This fixes Claude Code question headings remaining black on a dark background. The same contrast
  handling runs in Codex tabs, including cached grey Enter/Esc hints. Coloured text, inverse text and
  panels with their own background are preserved.
  Terminal content, input, selection and running sessions are preserved.

## [2.4.0] - 2026-10-19

### Added

- Search cards replace the prompt-only list with an expandable session feed, using the same dialogue
  renderer as Active. Claude Code and Codex conversations load on demand, with earlier turns in pages,
  stable scrolling and retry buttons after a failed request.

### Fixed

- Already submitted Codex prompts follow light and dark terminal themes as well as the input panel,
  including messages revisited in scrollback. Changing themes preserves the draft and terminal input.

## [2.3.4] - 2026-10-19

### Fixed

- Already open Codex terminal tabs update the input and picker panel backgrounds when Obsidian
  switches between light and dark themes. Drafts, terminal selection and running sessions are preserved.

## [2.3.3] - 2026-10-19

### Fixed

- Cross-agent conversion prepares JSONL before taking the catalog writer lock. Serialization
  failures leave no new transcript or conversion link, and serialization no longer holds up other writers.
- Errors removing an incomplete transcript or its catalog link are logged without hiding the
  original write failure. Failed catalog cleanup rolls back its transaction.

## [2.3.2] - 2026-10-18

### Fixed

- Continuing a conversation in the other agent waits for background indexing to release the
  catalog writer lock, avoiding SQLite timeout failures during large index updates.
- The conversion dialog explains that catalog updates may take time and shows a retryable
  message if another database writer remains busy.

## [2.3.1] - 2026-10-17

### Fixed

- Modern Obsidian theme colours (color-mix/oklch and hsl) are resolved to sRGB before passing them
  to xterm. Selection and the cursor stay visible on a light shell after Claude Code exits,
  including after switching tabs or refreshing the theme.
- Background search refreshes keep the visible result in place, including scrolling during a
  pending request and changes to the rows above it.
- Agent terminal tabs print the current resume/attach command after restoring the main screen,
  so the recovery hint survives Ctrl-C and the subsequent shell prompt.
- Pasting a clipboard image into a Codex terminal tab now creates a private local attachment and
  pastes its path, both from the keyboard and the context menu. Text paste and Claude Code
  clipboard handling are preserved; pasting does not submit the prompt.

## [2.3.0] - 2026-10-15

### Added

- The Claude Code status line shows the context window after the limits: used tokens, the point where
  auto-compact fires and the window size, e.g. `context 291k · compact at ~467k · window 1M`, in the
  catalog's language. When auto-compact is off (`DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` or
  `autoCompactEnabled: false`) it reads `compact off`.
- The compact window is read like Claude Code reads it: `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then
  `modelSettings.<model>.autoCompactWindow`, then `autoCompactWindow`, from the managed, project-local,
  project and user `settings.json` (in that order of precedence), clamped to 100k–1M and capped at the
  window. The point shown is the window minus Claude Code's 33k buffer, lowered by
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`; Claude Code does not document the exact rule, so it is marked with `~`.
- Known limits: the `--autocompact` launch flag and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` are not visible to
  the status line.

## [2.2.3] - 2026-10-11

### Fixed

- After Obsidian restarts, every agent tab brings its session back by itself, one at a time and
  without taking the keyboard; tabs no longer wait to be opened one by one (setting, on by default).
- An agent no longer outlives Obsidian when Obsidian ends without closing its tabs (a crash, a forced
  quit); such processes left by earlier versions are ended when the plugin starts, instead of making
  their tabs ask "End it there and continue here? [y/N]".
- Answering "y" to that question no longer ends with "Agent exited": the tab waits up to a minute for
  the other Claude Code to save and quit (it took longer than the ten seconds allowed).
- A Claude Code background job started from an agent tab, or any other agent that only inherited the
  tab's variables (a headless `claude -p` run by a hook), no longer takes that tab over: after a
  restart the tab came back in that agent's conversation.
- Two tabs that led to one background job show it once: the spare tab closes itself with a notice,
  and Continue on a job already shown in a tab shows that tab.

## [2.2.2] - 2026-10-06

### Added

- Active: a Claude Code question with a preview per option is read correctly (the options from the left
  column, the preview from its frame) and shown with the options in a column, the highlighted
  option's preview below them, 👁 to see another option's preview (it moves the highlight in the tab,
  nothing is answered), a note sent along with the answer, and Chat about this.
- Active: cards waiting for a decision get their own section on top and an amber strip naming the
  question, instead of a red outline that looked like a selected card.

### Fixed

- In the detailed view a long "now" line of a working session was drawn over the message below it.

### Changed

- New installs start agent terminal tabs at font size 12; a size already saved in the settings is kept.

## [2.2.1] - 2026-10-06

### Fixed

- Hidden page controls use selector specificity instead of a CSS `!important` override.
- Resumed external Codex CLI clients using a shared app server appear in Active when their explicit
  thread is open in that server. Other daemon-held threads are not guessed to belong to that client.
- Codex terminal tabs use `--no-daemon` when supported, preserving per-tab session detection and
  input checks. A shared Codex server is never terminated to move one session.
- The conversion integration test waits for the new card rather than treating a pre-index error
  object as a completed response.

### Changed

- Clipboard disclosures describe explicit copy and paste actions and how pasted content is used.

## [2.2.0] - 2026-10-06

### Added

- Codex sessions in the catalog. Session files (rollouts) in `sessions/` and `archived_sessions/` of
  `$CODEX_HOME` or `~/.codex` are indexed next to Claude Code sessions: prompts, answers, shell
  commands, edited files, compaction summaries, models and tokens. Codex instructions, reasoning and
  tool output are not indexed. Codex's own thread titles are read from its `state_*.sqlite`, opened
  read-only. `codex exec` runs and subagent threads count as automation.
- Agent filter (Claude Code, Codex; both ticked by default) in Search, Active and Statistics, and an
  agent badge on cards.
- Search: resume a Codex session in a Codex tab (`codex resume <id>`); rename a Codex session in the
  catalog (its files are not changed).
- Active: live cards for interactive `codex` processes, matched to their session file with `ps` and
  `lsof`: status, last reply, plan checklist, model, context, cost, and a feed of commands with exit
  codes, applied patches and messages. Recently closed Codex sessions are listed too.
- Active: Codex's 5-hour and weekly limits come from Codex itself, as its `/status` shows them: while
  Codex cards are shown, the server runs `codex app-server` for one `account/rateLimits/read` call (no
  thread, no model request), at most every 5 minutes, with a hard timeout. If that fails, the numbers
  of Codex's last run are shown. Only the account-wide `codex` bucket counts; another bucket never
  hides or replaces it.
- Codex in the plugin's terminal tabs: approvals, questions and choices are read from the screen and
  answered from the card, including "No, and tell Codex what to do differently" with your text;
  reply, stop (one Esc), the output of `/status` and `/mcp` on the card, and notifications when a
  Codex tab waits for you. Checked with codex-cli 0.160.0.
- Move a Codex session from another terminal app into a tab: the process is stopped with `SIGTERM`
  after a check that it holds this session's file open, then the tab runs `codex resume <id>`.
- Delete a Codex session: its session files, its lines in `history.jsonl` of the Codex home and its
  catalog data. Codex's own databases are never written.
- Statistics: a breakdown by agent (cost, tokens, time, prompts, replies, sessions); the agent filter
  narrows every number, the previous period included.
- Codex replies are priced at OpenAI API prices from a table in `atlas/openai_costs.py`, as an
  estimate; `openai_prices` in `config.json` fixes or adds a model's price without a reindex. A model
  without a price shows no cost instead of $0.
- Starting Codex from the catalog: **New from this one** on a Codex session starts Codex with the
  handoff prompt and links the new thread to its source by the handoff file its first prompt names;
  **+ Session** in Active has an agent choice (Codex is offered when it is on in the plugin).
- Notices: how long they stay (10 s, 30 s, 1 min, or until clicked or closed), a close button, one
  notice per session, at most five stacked; a notice goes once its session works again or closes.
- **Resume with…** on the Search card: continue a Claude Code session in Codex or a Codex session in
  Claude Code. A new session of the target agent (`~/.claude/projects/` or `~/.codex/sessions/`) is
  written from the conversation since its last compaction, with the summary, prompts and replies word
  for word and tool calls as text, within half of a 200k-token window; the source is only read. It
  opens with the target's ordinary resume, is linked to its source in the catalog, and its copied
  messages are not counted twice. Checked with Claude Code 2.1.289 and codex-cli 0.160.0.

### Changed

- Active: limits that are not live (Codex's last run, an old status line file of Claude Code) show
  their age on the toolbar ("3 h ago" instead of "(stale)" after 6 hours), and a window at 100% says
  it is used up and when it resets. The tooltip says where the Codex numbers came from.
- The Resume, New from this one and Resume with dialogs close by themselves once the session is
  handed to Obsidian: the tab opens and takes the focus, and a failure shows as Obsidian's notice.
- The repositories are renamed: the plugin's source is github.com/OlegTestov/obsidian-ai-session-atlas
  (the old address redirects).
- The plugin is named AI Session Atlas. The plugin id stays `session-atlas` and the data folder stays
  `~/Library/Application Support/session-atlas`, so existing installs update in place and keep their
  index, settings, hotkeys and terminal tabs.
- The index schema is version 12: every session records its agent and the background job a parked
  conversation went on in. On the first start after the update the derived tables are rebuilt with a
  full reindex; your edits, topics and summaries stay.
- Resume texts and closed-session titles name the session's own agent instead of always Claude.
- Slash-command hints, argument pickers and the plan dialog show only on Claude Code cards.
- **+ Session**: the folder is a text field with suggestions instead of a long list. It takes an
  absolute path, `~/…` or the vault form (`<vault>/…`); suggests the folders sessions ran in, with
  their counts, and the real subfolders of what is typed (folders only, hidden ones skipped); has
  quick picks for the vault root and home; and works with ↑/↓, Enter, Esc and Tab (into the folder).
  The server starts the session only in an existing directory and says what is wrong otherwise.

### Fixed

- Updating the plugin (or turning it off and on) from a version before 2.2 ended the agents in its
  tabs after two minutes: the new version did not recognise what the old one held. They are offered
  back like any held agent.
- A session already running in another process (a terminal app, an old tab that outlived Obsidian)
  is never started a second time: its restored tab says so and offers to end it there and continue
  here; Restore all skips it and names it; Continue on a session whose tab Obsidian brought back but
  has not loaded yet shows that tab instead of opening another.
- Copy in agent tabs: ⌘C and Edit → Copy take the tab's selection even when the keyboard is not in the
  terminal; selecting with ⌥ gives the terminal the keyboard.
- Resume of a Codex session from the catalog ("Resume with… → Codex" included) opened a blank tab for
  about a minute and then a new empty thread. The tab script read the first line of every rollout and
  matched it as text, which current Codex rollouts and converted copies did not pass; it now finds the
  rollout by its file name, in `sessions/` and `archived_sessions/`, and the converted copy is written
  in Codex's own compact form.
- Resume of a Claude Code session that runs in a background job (Claude Code 2.1.289+) failed with
  "That session is running in the background". Search, Recently closed, Active and the restore after a
  restart open it with `claude attach <job>`; the Active card follows the tab the job is attached in.
- Parked sessions (Claude Code 2.1.289+ moves a session's work to a background job): the Active card
  follows the job's status, dialog, reply, subagents and cost instead of showing "waiting for you";
  while the parent's tab is open the job is neither a card of its own nor listed as recently closed. In the catalog the job's
  transcript holds only what was done after the hand-over and links to the session it continued, so
  search and statistics no longer count the copied history twice.
- Turning the plugin off and on in settings closes its tabs, but the agents in them keep running. They
  are now offered back: a banner in Active and a notice bring the tabs back onto the same processes
  (the agents are not restarted), and Go to on a session's card does the same for one. While offered,
  a process is held for 30 minutes instead of ending after two; "End" ends it. They also count as open,
  so an Obsidian restart offers them back. The restore list after a restart no longer flashes before
  it knows which sessions came back by themselves.
- The close confirmation (✕, middle click) works again after the plugin is reloaded or turned off and
  on, and in popout windows that were already open.
- Selecting text in an agent tab while Claude Code holds the mouse: ⌥ (or Shift) and drag selects. Inside
  Obsidian xterm.js did not detect macOS, so its ⌥ rule was off and the drag went to the agent. ⌘C also
  copies on a Cyrillic layout, and a right click opens Copy and Paste.
- Quitting Obsidian ends the processes of tabs opened from a plain command as well.

## [2.1.1] - 2026-10-03

### Fixed

- Plugin styles override Obsidian's defaults through selector specificity, without `!important`.
- The home folder comes from the operating system, not from the `HOME` environment variable.
- Images attached to a reply are checked against the uploads folder of the running install, so a
  development install accepts its own uploads.

## [2.1.0] - 2026-10-03

### Changed

- The plugin is built with npm and esbuild (`npm ci`, `npm run build`) instead of a Python bundling
  script. The build writes `main.js` and `styles.css` to the repository root.
- Plugin source files are ES modules.
- xterm.js and its addons come from npm instead of a vendored copy.
- The code is checked with ESLint and the recommended rules of `eslint-plugin-obsidianmd`.
- `manifest.json` lives at the repository root.
- The minimum Obsidian version is 1.8.7: the plugin uses `getLanguage()` to follow the Obsidian
  interface language.
- Command IDs are renamed: `open-session-atlas` to `open-catalog` and `reload-session-atlas` to
  `reload-plugin`. Custom hotkeys bound to the old IDs need to be bound again.
- The catalog command is named "Open session catalog" (Obsidian already prefixes it with the plugin
  name).
- Settings headings use `Setting.setHeading()`; the active tab is read through public workspace APIs.
- Inline styles moved to the stylesheet.
- The plugin reloads itself after a rebuild only in development installs
  (`tools/install_plugin.py --dev`), which also run on their own port and data folder.
- Code comments are in English.
- File explorer clicks are off by default for new installs: they change how Obsidian's file explorer
  opens files, so they are opt-in.
- Node tests use the built-in `node:test` runner (`npm test`); Python code is checked with Ruff.

### Added

- Active, detailed cards: the chat stays at the newest message while you are at the bottom, also
  when images load late or the tab was hidden. Scrolling up keeps your place through updates and
  shows a "Newest" button; scrolling back down follows new messages again.
- Documentation and community files: a Disclosures section in the README, `SECURITY.md`,
  `CODE_OF_CONDUCT.md`, issue and pull request templates, `.editorconfig` and
  `THIRD-PARTY-NOTICES.md`.

### Fixed

- A plugin reload, including an update, no longer ends agents in background terminal tabs: Obsidian
  loads those tabs only when shown, and their processes now wait for them instead of being reclaimed.
- The local server's token file is created with owner-only permissions from the start, and two
  concurrent first requests can no longer write different tokens.
- An index pass that writes a lot to stderr no longer stalls.
- Server errors return only the error message; the traceback goes to the server log.
- The server follows `CLAUDE_CONFIG_DIR` for every Claude Code folder, not only the status line.
- The plan dialog title and the "several questions at once" note follow the interface language.
- The "tab script is missing" notice no longer points end users at a development command.
- The runtime is extracted file by file through a rename, so a page load during an update never
  reads half a script.

### Removed

- Compatibility code for two earlier unpublished plugins whose features Session Atlas includes.

## [2.0.0] - 2026-10-02

### Added

- Self-contained: the server, the page and the terminal scripts ship inside the plugin and run on the
  system `python3` from Xcode Command Line Tools. No Homebrew, Node, tmux or other Obsidian plugins.
- Built-in agent terminal (xterm.js + the macOS pseudo-terminal); tabs resume their session after a
  restart; closing a tab asks for confirmation.
- Claude Code and Codex as optional agents, each with its own extra launch arguments.
- All personal choices moved to `config.json`: note folders, project roots, domains, ticket prefixes,
  sensitive areas, models. AI features are off by default and use the `sonnet` alias.
- English and Russian interface.
- Active: a detailed card shows the conversation tail (message count in settings, 10 by default); the
  feed opens the whole session, loading earlier turns as you scroll up; cards keep their order while
  you are on the tab and re-sort when you come back.
- Search: delete a finished session for good — its Claude Code files, input history lines and catalog data.
- Search card: the full list of edited files, folded by default.
- Setup checks in settings: macOS, `python3` (3.8+), Claude Code, Codex, server, index rebuild, and an
  opt-in switch for subscription limits in the status line.

[Unreleased]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.24.1...HEAD
[2.3.0]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.2.3...2.3.0
[2.2.3]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.2.2...2.2.3
[2.2.2]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.2.1...2.2.2
[2.2.1]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.2.0...2.2.1
[2.2.0]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.1.1...2.2.0
[2.1.1]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.1.0...2.1.1
[2.1.0]: https://github.com/OlegTestov/obsidian-ai-session-atlas/compare/2.0.0...2.1.0
[2.0.0]: https://github.com/OlegTestov/obsidian-ai-session-atlas/releases/tag/2.0.0
