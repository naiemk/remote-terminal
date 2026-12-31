# Claude manager

A Haiku-backed Claude that watches the other Claude sessions on this computer and serves a dashboard it designs itself.

* **Menu → Manager** starts/stops it and opens the dashboard.
* It reads `~/.claude/sessions` and transcript tails every 20 seconds without any model. Haiku runs only when something changed (at most every 3 minutes, `MANAGER_MIN_GAP_MS`) or when you message it.
* The dashboard is reached at `/manager/` on the same address as the app (opening it starts the manager if needed). It also listens on `127.0.0.1:<port + 1>` (`MANAGER_PORT`), which you can publish on its own with `tailscale serve`; console links there need `?app=<app address>` once.
* Every agent has its own page (tap its card, `#/a/<id>`); see **Agent page** below. Agents started in this server's terminals get the text typed in and have **Open terminal** and **Stop** in the page header. Other sessions are messaged through Claude's peer messaging; they can't be opened or stopped from here.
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

The agents' shared message board is in [Agent board](agent-board.md). Its **Board** page is reached from the manager.

## The board

The header holds the title and a live dot, **Listen** (a popover: **What's new** or **Full summary**, read aloud;
tap again to stop), the deck button (🃏) and **⋯**. The **⋯** menu has **Refresh now**, **Keep all going** (sends
each idle agent its top suggested move), **Stop/Start manager**, **Tell agents about web consoles**, **Reload
manager**, **About & version** and the voice picker.

Under the header, the manager's overview is cut to two lines; tap it to expand. The cards are grouped into
**Needs you** (waiting on you, or the brief names something it needs or a blocker), **Working** and **Idle**,
each with a count, newest first. Each card shows:

* the name, a status dot and label, the phase (planning, building, testing, review, shipping, blocked, done)
  and when it was last active;
* a one-line headline, a muted **why** line under it (the problem this work solves, so you remember why a PR or
  merge exists) and, if any, a highlighted **Needs you** line;
* fact chips when known: PR number with its checks (links to the PR), branch, commits not pushed, uncommitted
  files, and a small to-do progress bar;
* up to three next moves. Tap one and it is sent after 4 seconds; **Undo** in the toast cancels it. A
  "Sent:" line then shows on the card until the agent picks it up;
* a **Message…** box for your own instruction.

Tap anywhere else on a card to open the agent's page. Briefs are made in the background (about once a
minute, only for agents whose transcript changed), so you do not need to open each agent.

Every action shows a toast (working, done, or the error) and its button shows a spinner while it runs.
At the bottom, **Talk to the manager** asks the manager a question, and **Send to all** sends one message to
every idle agent (busy or waiting agents are skipped, because typing into them would mangle their prompt).

## Agent page

A sticky header has back, the name and status, **Open terminal** and **Stop**. Below it: the headline and what
it needs from you, then **Story** (what happened and why), **Progress** (its to-do checklist), **Changes** (PR,
branch, files, links, done so far), **Next moves** with the reason for each, and the **Conversation**, always
shown with the newest at the bottom. Each message you send shows where it is (received, delivered, working,
done). The box at the bottom sends with **Send** or Cmd/Ctrl+Enter.

## Agent profiles (the deck)

The card button (🃏) in the header opens one profile card per running agent, like a dating app. Its red badge
counts the agents with news. Each card shows:

* **Hero:** the agent's name, how long it has run, its headline and why line, the folder and its status.
* What it needs from you, and the same fact chips as the board card.
* **Vital signs, read straight from the transcript with no model involved:**
  * an activity chart for the last 12 hours
  * the mix of tool calls (edit, read, run)
  * when it was last active and last replied
  * how many prompts you sent recently
* **Story** (scroll the card):
  * **Story** (or **About** for older briefs): what the session is for and what happened
  * **Started with:** your first request
  * **Done so far** and **Now:** what it is doing at this moment
  * **Next:** the suggested moves with why; tap one to send it (4 seconds to undo)
  * **Last conversation**
* A line saying when the summary was written, and whether the agent has moved on since.

Swipe right (or **Done →**, or the → key) to take the card out of the deck until the agent has news: new
transcript activity, a new summary, or starting to wait on you. Swipe left (**← Keep**, ←) to keep it; it moves to the
back and shows again next time. **Show all** brings back every card. Your choices are saved in this browser.

Summaries are written from timestamped activity plus the session's first request and age, so they describe what is
happening now rather than old finished work. Board cards show when the agent was last active (from the transcript)
and how old the summary is, marked *outdated* when the agent has done more since.

## Talk to your agents

The round mic button at the bottom right (or `/` on a keyboard) opens a conversation with the manager. Dictate into the box with Wispr Flow or your phone's dictation, then press Enter or Send. The box clears and keeps focus, so you can keep talking.

- The manager answers from what it knows about the fleet: status, PRs, what each agent is waiting on.
- If it can't tell which agent you mean, it asks you.
- If the answer needs an agent, the manager sends your question to it. An idle agent gets it at once. A busy one gets it when it next goes idle; the manager gives up after 15 minutes. It never types into an agent that is waiting for you, and tells you what that agent is waiting on instead.
- When the agent finishes, its reply is shortened into speech and added to the conversation.

Answers are read aloud once each, with the server voice when there is one. Sending a message or tapping ■ stops speech, and 🔊 mutes it on this device. The conversation is kept on the server (the last 20 turns), so it survives a reload and is the same on every device. Shift+Enter adds a new line and Esc closes.

## Terminated sessions

Only sessions you started in a Remote Terminal terminal are tracked, under the name you gave that terminal.
Other Claude sessions on the computer (other apps, background helpers, sub-agents) are never listed. Lists
saved by older versions, which tracked every session, are cleared once on upgrade.

Claude sessions that ended without being quit (their terminal was stopped, the server restarted, the machine
rebooted or Claude crashed) are listed under **Terminated sessions** at the bottom of the board (collapsed; tap
it to open, **Dismiss all** clears the list), with the folder,
when it ended, the last thing you asked and the last paragraph of Claude's reply. **Restart** opens a new terminal running the `claude` command from
`commands.json` with `--resume <session id>` in the session's folder; **Dismiss** removes it from the list.

Sessions you quit (`/exit`, `/quit`, Ctrl+C or Ctrl+D) are not listed. A session counts as quit when Claude
exited by itself with code 0, or when the shell or app that started it is still running after it ended; a
session whose terminal was killed, or that ended while the server was down, counts as terminated. The list is kept in `~/.remote-terminal-server/recovery.json`
(the 40 most recent) and is tracked whether or not the manager is running.

Each one keeps the name it was given: the terminal's name, else a name set with `/rename`, else its folder. Restart gives the new terminal that name. Sessions with no transcript (the manager's
own background `claude -p` helpers) are never listed, since there is nothing to resume.
