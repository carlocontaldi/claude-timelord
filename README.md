<h1 align="center">
  <img src="assets/timelord-logo.png" alt="" width="120"><br>
  Claude Timelord
</h1>

> **time·lord** · US /ˈtaɪm.lɔrd/, UK /ˈtaɪm.lɔːd/ (*TIME-lord*) · *noun*, plural *timelords*
>
> The keeper of a shared time, who decides who goes on and who waits.
>
> *From* time, *Old English* tīma, *from a root meaning "to divide", and* lord, *Old English* hlāford, *from* hlāfweard,
> *"bread-guardian": the one who kept the loaf and shared it out.*

<br>

Timelord pauses a Claude Code session so another one can go first. A slider above the prompt has five states, from Play
through Hold, Pause and Freeze to Stop: from the ones that keep everything to the one that throws work away. It runs on
Linux and Windows.

It also lets you steer Claude. A note you add while Claude works reaches it at its next step, and one you add while
paused reaches it when it resumes, so you can frame your request better without ending the turn. Esc, Claude Code's own
interrupt, is blunt by comparison: it ends the turn, kills running tools, and resuming costs one more request.

Near a usage limit it offers a Last call: once you agree, a working session saves its progress and stops, and Timelord
asks what to do at the reset. `/timelord ring` 🔔 rings for it whenever you like.

<p align="center">
  <img src="assets/timelord-banner.png" alt="" width="1280"><br>
</p>

| State | What stops | What it costs to resume | Danger |
| --- | --- | --- | --- |
| ▶️ Play (green) | Nothing | – | – |
| ⏳ Hold (blinking green, then ⌛ yellow) | The next model request; the current step finishes first | 0 while the prompt cache lasts (1 h on a subscription, 5 min on API billing) | None: nothing is lost |
| ⏸️ Pause (yellow) | Running tool processes (SIGSTOP), then the next request | 0 until the tool's own timeout (Bash: 2 min by default) | Past the timeout, or on ctrl+b, the tool is moved to the background, still stopped until Play |
| ❄️ Freeze (cyan) | The whole session, its panel included | 0 if the automatic thaw runs on time | Nothing in the session responds until it thaws |
| ⏹️ Stop (blinking red, then red) | The turn, once the running step has landed; a second press stops it at once | Nothing extra; after a second press, one more request | Tools not yet started are refused; a second press cuts the reply and moves running commands to the background |

Hold blinks green while the current step runs and turns into a yellow ⌛ once it has landed and nothing is running. Stop
blinks red the same way while the turn winds down, and stays red once it has ended.

## Requirements

- Linux, or Windows 10 or later. On Linux the helper reads `/proc` and stops processes with signals. On Windows it
  lists processes with the Tool Help snapshot, reads their command lines, and suspends and resumes them through
  `ntdll`, so no extra program is needed. macOS is not supported.
- Python 3.9 or later on the PATH, as `python3`, `python` or `py`; Timelord uses the first that runs. No shell is
  needed: the helper also does the mod's file work.
- Claude Code 2.1.332 or later. Timelord was written and tested on 2.1.332, and mods are an early-access feature whose
  interface can change between releases.

## Install

At the prompt of a terminal session:

```
/plugin install timelord --marketplace carlocontaldi/claude-timelord
```

From a shell:

```
claude plugin install timelord --marketplace carlocontaldi/claude-timelord
```

## Use

### Keys and mouse

Click a state, or `◀` and `▶` to slide one step. From the keyboard, `ctrl+x tab` focuses the band. Then `A S D F G` pick
Play, Hold, Pause, Freeze and Stop, `B` opens the Steer box, `N` the queued notes, `M` presses the bell, and `←`, `→`
and Enter move along the slider and pick. The letters work only while the band has focus, so typing in the prompt is
never affected.

These keys are for the terminal: the VS Code panel (2.1.332) draws no button hotkeys and ignores focus requests, so use
the mouse there.

### Slash commands

`/timelord <state>` sets a state from the prompt, with the state in any casing (`/timelord HOLD`). It runs at once, even
in the middle of a turn.

- Freeze needs the command twice within five seconds, as its button needs two presses; the first run says what will
  happen.
- `/timelord stop` ends the turn after its running step, and a second run while the turn winds down stops it at once,
  as the button does.
- `/timelord steer <note>` sends a Steer note from the prompt, also in any casing (`/timelord STEER one more thing`),
  and its output row repeats the note and says where it went.
- `/timelord ring` rings for Last call (see [Ring](#ring)).

### The band

The buttons sit on one row at the bottom of the band: `ℹ️` and `⌨️` at the left end, the slider, and the steer button
`📨`, the queue `📫` and the bell `🔔` at the right end. The slider is as far from each end group as from the other, so it
sits a little left of the middle. Text goes at the top and the free-window countdown directly above the buttons; the
Steer box opens below them, and the queued notes below the box.

- **Looks.** The chosen state is filled and the others are outlines. `ℹ️`, `⌨️` and Steer are filled while on and
  outlines while off (the bell: see [Ring](#ring)); `◀` and `▶` are outlines, filled for about a second after a press.
- **Countdown.** The band always shows the free window: the time a pause can last before resuming costs extra tokens. It
  ends when the first prompt cache runs out, the main conversation's or a running subagent's.
- **`ℹ️`.** The state buttons show only their emoji until you press `ℹ️`, which also shows two lines that never wrap:
  what the state in force does (bold), then what resuming costs (italic), with a token estimate (≈) for going past the
  window.
- **`🔔`.** Rings for Last call (see [Ring](#ring)); `📨` opens the Steer box.
- **`⌨️`.** Shows a row of keys under the buttons: `Ctrl · X · ⇥` at the left (Ctrl+X, then Tab), then the key of each
  button. The arrow keys `←` and `→` sit under the two arrows.

Both choices start hidden and are kept between sessions.

### Steer notes

In every state, a box under the band's buttons takes a note that Claude reads mid-run. It is hidden at first, and `📨`
shows it and hides it again; the choice is kept between sessions. Enter sends the note, and the box stays for the next
one. In the terminal, showing the box with `📨`, or with `B` while the band is focused, puts the cursor in it, and the
box grows a row for each line the text wraps. In the VS Code panel, click the box to type; it is a one-line box, so a
note longer than the box shows again, wrapped and dim, above it.

This is how other agent tools use the word "steer": a message delivered at the next step boundary of a running turn, not
held until the turn ends.

- **Play.** The note is sent at once as a prompt in your name (`prompt.submit` with `asUser`), which enters the running
  turn at its next step. Claude reads it as your own words, as it reads a message you type mid-turn. A hook or the
  command defers the send by up to a second, since the engine refuses a submit there. The VS Code panel (2.1.332)
  holds such a prompt until the turn ends: when a request is about to go out without the note, Timelord cancels it
  unsent (free) and the note starts the next turn, so Claude reads it at once.
- **Hold, Pause, Freeze.** The note waits until you resume.
- **Stop.** The note waits, and goes out with "Go on." when you press Play, or in front of the next message you type.
- **Idle** (in any state but Stop, which waits). No turn would read the note, so it goes out as a new prompt and a
  warning says so.
- **Subagents.** A note never goes to a subagent: if a subagent is the one that resumes, it passes the note to the main
  conversation.

The queue button shows `📫` while no note is queued and `📬` once one is; press it to list the queued notes below the
Steer box, and `✕` discards one. A note the engine refuses is shown in a warning and a
dim row with its text, and is kept in the queue. The engine answers when the note should enter the turn, so a refusal
shows a moment after the note was sent. In Play no note stays queued: pressing Play with no step waiting on the queue
sends the queued notes at once, to the running turn or, when Claude is idle, as a new prompt, and a note that
`timelordctl note` adds in Play goes out within about two seconds.

The VS Code chat does not draw a prompt that a plugin sends, so the band shows its text, dim, until the next turn ends,
and every note Timelord sends also gets a dim row in the chat; the model's own copy is kept in the session transcript. A
prompt the engine does not accept is shown in a warning with its text.

#### How notes are recorded

The text of every note is kept in the session transcript, the session's `.jsonl` file. The row that gives a note to
Claude is stored by Claude Code. Timelord also stores what happened to the note.

- **Terminal.** Timelord's dim rows are that record: the terminal stores them in the transcript and draws them again
  when the session is resumed.
- **VS Code panel.** It does not store its dim rows, so Timelord also stores each one as a notice, a transcript row that
  the model never reads and the panel does not draw (read from the panel's 2.1.332 code). A note queued in Hold, Pause
  or Freeze gets a notice on both surfaces, since the band already lists it as queued.
- A note added with `timelordctl note` is recorded when it is sent, and a discarded note is not recorded.
- A note sent in Play waits in memory until Claude's next request or the end of the turn. If the claude process ends
  first, killed or closed, the note never reaches Claude (seen with SIGKILL and SIGTERM on 2.1.332). Timelord keeps such
  notes in `inflight/` until a request carries them or the turn ends, with an answer or an interruption. When the
  session starts again, each note still listed there gets a warning and a dim row.

## How each state works

- **Hold** holds after the running tool returns, or before the next model request. A message typed in the prompt, or a
  note typed in the band, is read in the same turn when the hold sits after a tool. A typed message arrives as your own
  words. A band note arrives the same way, as your own words. At the very start of a turn, or between two steps, the
  request is already built, so Timelord cancels it unsent and sends the notes as a new prompt. If you also typed a
  message while paused, the notes go in front of it in that same prompt, so notes always come before your messages. A
  message typed while paused waits with the turn and is read after Play.
- **Pause** stops the shells of this session's Bash tool calls (PowerShell ones on Windows) and everything under them,
  sweeping every second for new ones. A tool shell is known by the shell snapshot it sources first
  (`shell-snapshots/snapshot-` in its command line), under any config directory. It holds Claude as Hold does. A tool
  that has not started yet does not start: Claude Code ends a tool hook after 20 minutes, so after 18 minutes Timelord
  tells Claude the call was not run and holds before the next request instead. After Play, Claude can run it again.
- **Freeze** freezes the claude process and everything under it from a detached helper. The helper thaws the session a
  little before the free window ends (150 s in the middle of a reply, the tool's timeout during a tool, the cache
  lifetime when idle) and leaves it on Hold. With less than 25 s of free window left (a 15 s minimum plus a 10 s
  margin), Freeze does not start and the session goes on Hold; the first press says so.
- **Stop** ends the running turn once its running step has landed, from the band, the command or `timelordctl`. A reply
  being written finishes, and running tools finish, a running subagent included. Tools the main conversation has not
  started yet are refused with a message that says why, and the next model request is cancelled before it is sent, so
  nothing is cut and no tokens are spent on it.
  - A second press while the turn winds down stops it at once: the reply being written is cut and kept as it stands,
    and resuming costs one more request. Unlike Esc, which ends a running Bash command, the second press moves it to the
    background, where it runs to its end (seen on 2.1.332; other tools were not tried).
  - While Stop is on, Claude makes no request: a turn that a finished background command or another automated message
    starts is cancelled before its first request and waits for Play. Background agents, their subagents and agents
    started before a reload wait before their next request until Play; only a subagent the stopped turn waits on (and
    its own subagents) finishes.
  - Going back to Play sends "Go on." with any notes, but only if a turn was stopped; a turn that answered on its own
    gets nothing. Typing your own prompt resumes too.
- **Esc** keeps its default behaviour and does not change the state. The one exception is Pause: Esc releases the paused
  tools so it can end them, and the session goes on Hold. Esc while Stop waits for the running step counts as the
  second press, so Play still sends "Go on.".

## Configure

*Longest Freeze (seconds)* (`freeze_max_seconds`) is unset by default: a Freeze then lasts until a little before the
free window ends. Set it from a shell; it applies after a restart:

```
claude plugin configure timelord@claude-timelord          # shows whether it is set
echo '{"freeze_max_seconds": "60"}' | claude plugin configure timelord@claude-timelord --values-stdin
```

With the option unset, the environment variable `TIMELORD_FREEZE_MAX_S` sets the same cap.

*Last call at (%)* (`last_call_percent`) is 99 by default; 0 turns [Last call](#last-call) off:

```
echo '{"last_call_percent": "95"}' | claude plugin configure timelord@claude-timelord --values-stdin
```

## Last call

When the 5-hour usage limit window reaches 99% (earlier for a big session, see below; option *Last call at (%)*,
`last_call_percent`; 0 turns it off), Timelord asks whether a session that is working should save its progress and
stop.

- **The question.** "Your 5-hour limit is at 99%. Claude is held until you answer; with no answer, Claude saves its work
  at 21:30 (UTC). Save its work and stop now?", with *Save and stop* and *Keep working*. Meanwhile Timelord holds
  Claude, its subagents too, before their next request, which costs nothing.
- **Save and stop.** The request Claude was held at is cancelled unsent, and the note starts the next turn, so the
  last requests left go to the save.
- **Keep working.** Nothing is sent; Claude works on until the limit stops it, and Goon resumes it as after any limit.
  This window is not asked about again, also after the session is reloaded.
- **No answer.** Last call goes ahead a minute before the first prompt cache would run out (an hour on a subscription),
  so waiting never makes resuming cost more; a cache that was already cold when asked (a long tool) has nothing left to
  lose, so then the question waits for the reset. If the window resets first, the question is dropped. Esc on the
  question, a `claude -p` run with no one to ask, or a Goon headless run (Goon declines it), goes ahead at once.
- **Stop while asked.** With Claude idle, a Stop pressed before the answer puts Last call off: the note's prompt would
  end the Stop, so nothing is sent, and the question comes again at the first reading after Play.

- **Weekly window.** It fires where it leaves the same room in tokens, 1% of a 5-hour window. The readings are whole
  percents, so the 5-hour window serves as the finer meter: once the weekly reading turns 99, Timelord waits the 5-hour
  points that one weekly point holds, less one (the room it leaves) and a 0.6-point margin, rounded down (4 when a week
  holds 6 five-hour windows), assuming the readings round down so it never waits too long. The ratio is learned
  between weekly changes and kept between sessions. With readings in tenths it fires at 100 - 1 / ratio, rounded down
  to a tenth.
- **At once.** The weekly window fires at 99% with no wait when the ratio is not known yet, when no session on this
  machine saw the weekly reading turn 99 (usage on another machine can move it unseen), or when the 5-hour window reset
  since.
- **Cost.** It costs no request: Claude Code reads the usage percentage from the headers of the responses the session
  gets anyway, and Timelord checks it whenever Claude Code reports it and before each of Claude's requests.
- **Who is told.** A working session, and an idle one in Play while a background agent of it is running (its requests
  spend the window too): there the note goes out as a new prompt. Another idle session is not told. Each window is asked
  about once per session.
- **Big sessions.** Readings round down, so a reading of R leaves at least 100 - R - 1 points. Timelord adds up what
  this session's requests cost, its agents' too, with tokens weighed by their API price (cache reads a tenth, cache
  writes 1.25 or 2 times, output 5 times), and reads what a point costs over the last three points the reading moved. A
  save is six requests the size of the last main one, plus two for each agent still running (the one it is on and its
  hand-back). When the room left is smaller than that, Last call fires at R, at most 3 points before the set percentage,
  and the toast says "early". Moves during which another session on this machine logged a reading in `usage.jsonl` are
  left out of what a point costs, since that session spent some of them; at least two points of this session's own moves
  are needed. Until then the last three moves count, which other sessions' spending can make look dearer, so Last call
  then comes earlier. Because of that, with two busy sessions Last call now comes later than in 0.8.0; what the other
  session spends during the save is not in the margin. Sessions on another machine log elsewhere and are not seen.
  Examples (not measurements): requests of about 500k tokens that move a point every 5 requests fire at 98%; a session
  of 12-09 with 520k-token requests and three agents running would have fired at 97%.
- **The note** goes to the main conversation in your name, worded for the model: Opus and Fable get the goal, Sonnet and
  Haiku the same as numbered steps. The next tool call writes the task's PROGRESS.md (Done, Next, Decisions, what did
  not work, files, open questions), appending with one shell command to a file not read in this session, since the
  next request may be the last one. Claude does not finish the task, asks nothing, does not commit or push, ends with
  the file's absolute path as plain text on the last line (a Markdown link is read too), and starts nothing until told
  to go on, also when a subagent or a background command reports back. Subagents that are running get a short note of
  their own: return what you have and stop.
- **Claude must stop.** From the first request that carries the note, Claude gets 8 requests or 5 minutes of Play to
  save. Past either, Timelord cancels its next request unsent, as the first Stop does, but it stays on Play and sends no
  "Go on.": the question follows. The cancelled request costs nothing.
- **A note no request carried.** If the turn ends before any request carried the note, Timelord sends it again as a
  new prompt, so Claude saves before you are asked. That turn costs what the save costs, as the note would have.
- **A note Claude Code holds back.** The VS Code panel (2.1.332) keeps the note queued until the turn ends, so Claude
  would work on without it. As with a Steer note, Timelord cancels the next request unsent and the queued note starts
  the next turn at once. The cancelled request costs nothing.

When the turn has ended, Timelord asks: "Claude saved its work. Your 5-hour limit resets at 21:30 (UTC). What then?",
with *Resume here*, *Resume in a fresh session* and *Leave it*.

- The reset reads as today's time, "tomorrow at", a weekday within the week, or a date, in the machine's time zone.
- *Resume here* adds "cache still warm: cheapest" when the reset comes while the prompt cache still holds the
  conversation, and otherwise warns "cache expired: costly, ≈180k tokens written again" (the size of the conversation,
  an estimate).
- Dismissing the question means *Leave it*. *Leave it* writes a prompt that goes on with the work in a new session to
  `~/.claude/last-call/<session id>.prompt.md`, copies it to the clipboard where the surface lets a mod do that (the
  VS Code panel over SSH may not), and says where it is. With Goon, `/goon continue` in a new session puts the same
  prompt, plus a digest of the transcript, in the prompt box.
- The answer goes to `~/.claude/last-call/<session id>.json`, where Claude Goon reads it and does the resuming; without
  Goon nothing more happens.
- A turn that the limit itself cuts asks nothing, since Goon handles that case on its own.

The usage percentage is there only when you sign in with a Claude subscription; with an API key there is none and no
note. Each change in the readings is appended to `~/.claude/timelord/usage.jsonl`. Claude Code has its own wrap-up near
a limit, switched off for most accounts; if it is on for yours, Claude gets both notes.

### Ring

Ring calls Last call now, without waiting for a limit: Claude gets the note, saves its progress and stops, you get the
question, and the same file is written. Press the bell `🔔` twice within five seconds, or run `/timelord ring` or
`timelordctl ring <id>` (the command and `timelordctl` need no second press).

- You are not asked first, since you rang. The note says you asked for it, not that a limit is near.
- It asks about the window closest to its limit that has a reset time. With no usage reading (an API-key login) Claude
  only saves, and nothing is asked.
- An idle session gets the note as a new prompt.
- Outside Play the Ring is reserved: it rings once Timelord is back on Play. A reservation does not survive a restart of
  the session. Ring again to cancel it. `timelordctl` refuses a frozen session: thaw it first.
- It does not use up the window's automatic call: Last call still fires at the set percentage later. While a Ring is
  under way, until the turn that read its note ends, the automatic call waits. A Ring is refused while another Last call
  waits for its question.
- Ring again while Claude saves (two presses on the bell) and Claude stops at its next step, then you are asked.
- Esc before Claude read the note cancels the Ring. A note Claude Code never let into the conversation drops the Ring
  after a minute with no turn running.

The bell shows where the Ring stands:

| Bell | Meaning | Press it again to |
| --- | --- | --- |
| Transparent | Nothing rung, the question is open, or the work is not being continued | Ring (two presses); after a negative answer, be asked again; while the question is open a press only says so |
| Blinking | Reserved outside Play, or rung and waiting for the question | Cancel the reservation; once rung, stop Claude at its next step and be asked now (two presses) |
| Filled | You answered *Resume here* or *Resume in a fresh session* | Cancel the continuation |

A Ring ends, and the bell goes back to transparent, when work goes on in the session (a new turn) or the window's reset
passes. Cancelling writes *Leave it* in the answer file and needs a Goon that reads it again (see Goon's README); an
older Goon still continues the session. *Filled* only means the answer asked for a continuation: Goon must be installed
and on.

## Command line

`bin/timelordctl.py`, in the plugin folder (`~/.claude/plugins/cache/claude-timelord/timelord/<version>/` after a
marketplace install; on Windows `py bin\timelordctl.py`, or `python` if it is on the PATH), works on any session that
runs the mod:

```
bin/timelordctl.py status --watch     # every session, its state and countdown, once a second
bin/timelordctl.py set <id> hold      # play, hold, pause, freeze or stop; a second stop stops the turn at once
bin/timelordctl.py note <id> "text"   # a note for the resume
bin/timelordctl.py ring <id>          # Last call now
bin/timelordctl.py thaw <id>          # end a Freeze or Pause now, leaving Hold
```

`<id>` is the session id or a unique prefix of it.

## Recovery

If a session stays frozen, run `bin/timelordctl.py thaw <id>`. On Linux, `kill -CONT <pid>` on the claude process and
its children also ends the freeze; the pids are in `~/.claude/timelord/frozen/<id>.freeze.json`. On Windows, a tool that
resumes processes (Process Explorer's Resume, for one) does the same. Timelord only suspends and resumes processes of
your own user whose start time matches its record, so a reused pid is never touched.

## Files

State lives in `~/.claude/timelord/` (or `TIMELORD_DIR`):

- `sessions/`: written by the mod each second.
- `control/`: requests from the command line.
- `held/`: the hold marker.
- `notes/`: queued Steer notes, one `<id>.txt` per session.
- `inflight/`: Play notes no request has carried yet.
- `frozen/`: what is paused or frozen, for the thaw.
- `usage.jsonl`: the usage limit readings.
- `weekly-edge.json`: where the weekly reading turned 99.

The Last call answers are in `~/.claude/last-call/`, shared with Goon.

## Limits

- On Windows, CI runs `tests/e2e_pause.py` for both the Bash and the PowerShell tool, with a real `claude` and a fake
  API (Claude Code 2.1.332 and the newest build). The helper's unit tests also ran under Wine, which does not report
  command lines.
- Claude Code labels a plugin's own row "not from the user", so Timelord sends its notes in your name: the ones you
  write, the Ring note and the automatic Last call note. Earlier versions sent band notes as plugin rows, and the model
  set some aside as possibly injected text (one run of six with Haiku, and again in a later run).

## Test

```
python3 -m unittest discover -s tests
claude plugin test .
python3 tests/e2e_pause.py Bash      # a real claude against a fake API: no tokens; PowerShell on Windows
ruff check . && ruff format --check .
```

## Develop

Run Claude Code with the clone as a plugin folder; the mod hot-reloads on save:

```
claude --plugin-dir /path/to/claude-timelord
claude plugin validate .
```

For the VS Code panel, add the folder to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`.
`TIMELORD_DIR` points the mod and `timelordctl` at another state folder, so a test session leaves yours alone. `tsc -p
.` needs the types the engine writes to `.claude-plugin/types/` the first time it loads the mod (git-ignored).

## License

[MIT](LICENSE)

Timelord is not affiliated with or endorsed by the BBC.
