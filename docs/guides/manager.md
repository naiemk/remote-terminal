# Claude manager

A Haiku-backed Claude that watches the other Claude sessions on this computer and serves a dashboard it designs itself.

* **Menu → Manager** starts/stops it and opens the dashboard.
* It reads `~/.claude/sessions` and transcript tails every 20 seconds without any model. Haiku runs only when something changed (at most every 3 minutes, `MANAGER_MIN_GAP_MS`) or when you message it.
* The dashboard is reached at `/manager/` on the same address as the app (opening it starts the manager if needed). It also listens on `127.0.0.1:<port + 1>` (`MANAGER_PORT`), which you can publish on its own with `tailscale serve`; console links there need `?app=<app address>` once.
* Every agent has a mini chat page (**Chat** on its card, `#/a/<id>`): a summary of where it stands, then you send it a message and watch progress notes that collapse into one final summary. Agents started in this server's terminals get the text typed in and have **Open terminal** (top right) and **Stop agent**. Other sessions are messaged through Claude's peer messaging; they can't be opened or stopped from here.
* The layout is designed by the manager following `server/manager-skill.md` (it receives per-agent summaries); edit that file to change how the dashboard is composed.
* The model's layout is a JSON tree limited to a fixed set of components; it is rendered as plain text, never HTML.

## Web consoles

Any agent can publish a small web page to the home screen. It writes
`~/.remote-terminal-server/consoles/<name>.json` with `{"name", "port", "description", "pid"}`; while that
`pid` is alive the console is listed under **Web consoles** and served at `/c/<name>/` (plain HTTP and SSE;
use relative URLs). The Claude Manager is itself listed there and is a singleton: its Start button opens the
one dashboard instead of creating another.

The dashboard's **⋯** menu has **Tell agents about web consoles**, which types a one-line pointer to
`~/.remote-terminal-server/AGENT_GUIDE.md` into each idle agent running in a Remote Terminal. The guide
is regenerated from `server/agent-guide.md` at every server start.

## Next moves on the board

Every session card shows what the agent is doing, any blocker, and three suggested next moves. Tap one to
send it to that agent, or type your own instruction in the card's box. Briefs are made in the background
(about once a minute, and only for agents whose transcript changed), so you do not need to open each chat.

Cards sit in a grid (two or more columns on a wide screen), sorted so agents waiting on you come first, then
working, then idle, newest first within each. Each card's subtitle shows the folder, where it runs and how long
ago it last changed; **Chat ›** in its top-right corner opens the agent's chat. Long summaries are cut to three
lines; tap one to expand it. The chips above the grid (**all**, **need you**, **working**, **idle**) show counts and
filter the cards; the choice is remembered per browser.

- **Keep all going** (top bar) sends each idle agent its top suggested move.
- **Tell all idle agents…** (bottom box) sends one message to every idle agent. Busy or waiting agents are
  skipped, because typing into them would mangle their prompt.
- **⋯ → About & version** shows the running version and the latest one, and whether you are up to date.

## Agent profiles (the deck)

The card button (🃏) in the header opens one profile card per running agent, like a dating app. Its red badge
counts the agents with news. Each card shows:

* **Hero:** the agent's name, how long it has run, a one-line title, the folder and its status.
* **Vital signs, read straight from the transcript with no model involved:**
  * an activity chart for the last 12 hours
  * the mix of tool calls (edit, read, run)
  * when it was last active and last replied
  * how many prompts you sent recently
* **Story** (scroll the card):
  * **About:** what the session is for overall
  * **Started with:** your first request
  * **Done so far** and **Now:** what it is doing at this moment
  * **Next:** the three suggested moves; tap one to send it
  * **Last conversation**
* A line saying when the summary was written, and whether the agent has moved on since.

Swipe right (or **Done →**, or the → key) to take the card out of the deck until the agent has news: new
transcript activity, a new summary, or starting to wait on you. Swipe left (**← Keep**, ←) to keep it; it moves to the
back and shows again next time. **Show all** brings back every card. Your choices are saved in this browser.

Summaries are written from timestamped activity plus the session's first request and age, so they describe what is
happening now rather than old finished work. Board cards show when the agent was last active (from the transcript)
and how old the summary is, marked *outdated* when the agent has done more since.

## Terminated sessions

Claude sessions that ended without being quit (their terminal was stopped, the server restarted, the machine
rebooted or Claude crashed) are listed under **Terminated sessions** at the bottom of the board (collapsed; tap
it to open, **Dismiss all** clears the list), with the folder,
when it ended, the last thing you asked and the last paragraph of Claude's reply. **Restart** opens a new terminal running the `claude` command from
`commands.json` with `--resume <session id>` in the session's folder; **Dismiss** removes it from the list.

Sessions you quit (`/exit`, `/quit`, Ctrl+C or Ctrl+D) are not listed. A session counts as quit when Claude
exited by itself with code 0, or when the shell or app that started it is still running after it ended; a
session whose terminal was killed, or that ended while the server was down, counts as terminated. The list is kept in `~/.remote-terminal-server/sessions.json`
(the 40 most recent) and is tracked whether or not the manager is running.

Each one keeps the name it was given: the terminal's name if you renamed the terminal, else a name set with
`/rename`, else its folder. Restart gives the new terminal that name. Sessions with no transcript (the manager's
own background `claude -p` helpers) are never listed, since there is nothing to resume.
