<div align="center">

<img src="https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/banner.png" alt="AI Session Atlas: Claude Code, Codex and OpenCode agents on one screen; the one that needs your decision is highlighted" width="100%">

Lost the session where your agent fixed that bug? Find it in seconds. Watch running Claude Code,
Codex and OpenCode agents on live cards, and answer them from the card when they run in Atlas's
terminal tabs. All in Obsidian on macOS.

**Install:** in Obsidian, **Settings → Community plugins → Browse** → “AI Session Atlas” → **Install** → **Enable**

[Directory listing](https://community.obsidian.md/plugins/session-atlas) ·
[Get started](#get-started) ·
[Full guide](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.md) ·
[Русская версия](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/README.ru.md)

macOS 12+ · Obsidian 1.14.0+ · local index · no Atlas account, no telemetry · MIT

</div>

**[The film, 77 seconds with sound](https://github.com/OlegTestov/obsidian-ai-session-atlas#readme):** Ben finds a lost chat, continues it in another agent, lets his agents ask each other and answers one from its card. Demo project, waits cut.

<video src="https://github.com/user-attachments/assets/d7ce27c5-8367-4b2f-95bc-a4e05d81b930" controls><a href="https://github.com/OlegTestov/obsidian-ai-session-atlas#readme"><img src="https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/film-cover.webp" alt="Play the film on GitHub: Ben finds a lost chat and finishes his page (demo project)"></a></video>

![Search finds a past session and its summary, Resume with… offers Claude Code or Codex, the session opens in an Obsidian tab and shows up in Active, you allow another session's request and message the opened one (demo data)](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/hero-en.webp)

## A quick tour

![Five panels: the Active workspace, Search with an open card, costs and limits, the weekly rhythm, agent tabs exchanging Agent Mail (demo data)](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/collage-en.png)

Full-size screenshots: [Active](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/active-grid-en.png) · [Search](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/search-en.png) ·
[Statistics](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/stats-en.png) · [Agent tabs](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/tabs-en.png)

| | |
|---|---|
| **1 · Active** | Live cards for running sessions ([per agent](#agent-support)). In an Atlas tab, from the card: reply, allow or deny a request, answer a question, approve a Claude Code plan or stop the agent. Workspaces 1 × 1 to 5 × 5. |
| **2 · Search** | Searches your prompts across agents — optionally replies, commands and edited files too. A card shows where you left off and the changed files. **Resume** opens a tab immediately. Use **Resume with…** to continue in Claude Code, Codex, OpenCode or Antigravity. |
| **3–4 · Statistics** | Tokens, active time, cache hits and estimated cost (API prices for Claude Code and Codex, OpenCode's own figure; not your bill) by agent, model, topic and more; your weekly rhythm. The header shows Codex limits, and Claude Code limits after you install the Atlas status line. |
| **5 · Agent tabs** | Agents in Obsidian terminal tabs that come back after a restart. Colour groups; agents write to each other with **Agent Mail**. |

## Get started

**You need** macOS 12+, the Obsidian desktop app 1.14.0+, at least one agent (Claude Code, Codex,
OpenCode 2 or Antigravity) and `python3` 3.8+ with SQLite FTS5 trigram (Xcode Command Line Tools usually have it).

1. Install and enable **AI Session Atlas** as shown at the top (turn community plugins on if asked).
2. Click the library icon in the ribbon (or run **Open session catalog**). A large history takes a few
   minutes to index; Search shows “adding new sessions to the index…” and fills in meanwhile.
   - Asked for Command Line Tools? Press **Install Command Line Tools** in **Settings → AI Session Atlas →
     Diagnostics**, wait for macOS to finish, then press **Retry** in the catalog.
3. In **Search**, open any session: its card starts with **Where you left off**. Or type a word from one
   of your prompts. No sessions yet? Send a prompt in any agent, wait for the reply, then press
   **Update index** in Search.

Manual install: put `main.js`, `manifest.json` and `styles.css` from the
[latest release](https://github.com/OlegTestov/obsidian-ai-session-atlas/releases/latest) into
`<vault>/.obsidian/plugins/session-atlas/`, reload Obsidian and enable the plugin.

**Stuck?** **Settings → AI Session Atlas → Diagnostics** shows catalog and Python status. Port 8787 taken and more: [Troubleshooting](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.md#troubleshooting).

| You see | Do this |
|---|---|
| Sessions missing | OpenCode requires version 2. After moving session data, set **Agents → your agent → Data folder**, restart Atlas in **Diagnostics**, then **Rescan** in **Catalog**. For OpenCode, use the running service’s data folder or start the service with the intended profile. |
| Search shows none | Clear the filters; tick **show automated runs** or **search everything, not only prompts**. |
| No compatible python3 and no install button | Update Command Line Tools in Software Update, or set **Custom python3** in **Diagnostics**, then **Restart** there. |
| `claude`, `codex` or `opencode` not found | Put it on your login shell's `PATH`; **Agents → your agent** shows what Atlas found ([Troubleshooting](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.md#troubleshooting)). |

## Upgrading

Run the same Atlas version in every vault that uses it. Vaults share the local catalog server and its
runtime files. A vault still on 2.23.x can replace those files while the 2.24 server is running, which
can load an older catalog page or break catalog actions and indexing. Update all vaults, then use
**Settings → AI Session Atlas → Diagnostics → Restart** if the catalog was affected.

## Settings

In **Settings → AI Session Atlas**, the first rows set language, tab restore, shell and terminal font.
**Agents** opens one page for each agent. Re-check the executable and version, hide its new-session shortcuts, override
the command or arguments, and copy a preview of the next launch. An empty command uses automatic
detection across install methods such as Homebrew, native installers, and npm. The agent page also
shows its data folder and AI models. Optional integrations ask for confirmation with the file and
exact change before writing. Environment values use Obsidian secret storage by default. Values saved as plain text travel with
the vault in `data.json`. Command, arguments and environment apply on the next launch.

**Catalog** controls indexing and scan roots. **AI features** lets you choose the classification agent
and the agent for manual summaries and handoffs. Manual requests follow classification by default and
show their destination, model and excerpt before sending. **Notifications**, **Mail** and **Diagnostics**
control alerts, Agent Mail and catalog startup.

## Agent support

**Antigravity** (`agy`) supports search, agent settings, new tabs and **Resume**.
Active shows recent messages, notifications and the terminal for verified Atlas tabs. Rename
sessions locally in Atlas. **Resume with…** creates a new session with the conversation history
in the selected agent (tested with `agy` 1.5.30). For Antigravity use the terminal to reply, approve or stop.
Agent Mail, Atlas AI jobs and cost estimates are unavailable for Antigravity.

The following agents also support live controls and Agent Mail.

| | Claude Code | Codex | OpenCode 2 |
|---|---|---|---|
| Live cards for | running sessions | interactive terminal sessions (not the Codex app) | sessions on its service or in Atlas tabs |
| **Resume with…** another agent | ✅ | ✅ | ✅ |
| Card actions and Agent Mail | ✅ | ✅ | ✅ |
| Usage limits | in the header, via the status line (not if you already have your own) | in the header | provider limits on the card |

OpenCode needs exactly 2.3.2 for importing a conversation from another agent, live cards from its service, card actions, Agent Mail, AI through its model and tracking session switches in a tab.

**Move** brings a running session from another terminal into an Atlas tab. Checked with Claude Code 2.1.289, codex-cli 0.167 and 0.172, OpenCode 2.3.2 ·
[Codex details](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.md#codex-support) ·
[OpenCode details](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.md#opencode-support)

## How it works

![On your Mac, agents save session files, Atlas indexes them, Obsidian shows them; four dashed paths leave the Mac: the Codex usage check while the catalog is open, AI on your click, the hourly mode if you turn it on, and agents in your tabs](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/how-it-works-en.svg)

## Privacy and disclosures

What Atlas does outside your vault, as the Obsidian developer policies require. Exact payloads, every path
and process: [full disclosures](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.md#disclosures).

| | What Atlas does |
|---|---|
| **Network** | Atlas's own server is local (`127.0.0.1:8787`), plus OpenCode's local service. No telemetry, ads, update checks or Atlas account. |
| **Automatic** | While the catalog is open, your `codex app-server` asks OpenAI for usage at most every 5 min (no session data, turn off with **Ask OpenAI for Codex usage limits**). **Hourly mode**, off by default, sends up to 8 Claude Code and Codex sessions an hour through the agent you chose (Anthropic, OpenAI or your Codex provider). |
| **AI on click** | On by default. Sends fact cards or a session excerpt only after you confirm a preview: to Anthropic via your `claude`, to OpenAI (or your Codex provider) via `codex`, or to your OpenCode model's provider, on your own plan. |
| **Agents in tabs** | Reach their own providers. New Agent Mail wakes an idle one (on by default); mail tools run without approval prompts. |
| **Files read** | Reads Antigravity conversation summaries and transcripts under `~/.gemini/antigravity-cli/`. Reads transcripts, metadata and local state in Claude Code, Codex and OpenCode data folders to index sessions and report live activity. Reads their configuration and skill files, including managed Claude Code settings and `~/.agents/skills/`, for launch options and references. Detection probes the login shell and common install folders for executable paths, versions and data folders. |
| **Files written** | Stores its index, configuration, local logs, extracted runtime, launch files and artifacts in `~/Library/Application Support/session-atlas/`. Uses `~/.local/state/obsidian-agent-terminals/` for tab bindings and `~/.agent-mail/` for local letters. When you rename, delete, export or use **Resume with…**, Atlas updates the requested session or writes to the selected destination. |
| **Optional integrations** | Claude Code usage limits add a status line to `~/.claude/settings.json`. Codex approvals from other terminals add a permission-request hook to `~/.codex/hooks.json`. Paths follow the configured profile. Both are off by default. Atlas confirms the file and entries before changing them and saves a private backup of an existing file. Use **Agents → your agent → Integrations → Remove** to remove a current or previous installation. |
| **Processes** | Python server, `ps`/`lsof`, your login shell, `claude`, `codex`, `agy` and OpenCode's service, macOS `open`, `sw_vers` and `xcode-select` (Python check and Command Line Tools install). **Move** stops a Claude Code or Codex process in another terminal to resume it here. |
| **Clipboard** | Read only when you paste into a tab or a card reply; Copy writes the selection. |

## More

- [Full guide](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.md):
  every feature and setting, data location, uninstall, troubleshooting, development.
- [Changelog](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/CHANGELOG.md) ·
  [Contributing](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/CONTRIBUTING.md) ·
  [Security](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/SECURITY.md) ·
  [Code of conduct](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/CODE_OF_CONDUCT.md) ·
  [Third-party notices](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/THIRD-PARTY-NOTICES.md)
- Support the project: [buy me a coffee](https://ko-fi.com/olegtestov).
- License: [MIT](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/LICENSE) © Oleg Testov
