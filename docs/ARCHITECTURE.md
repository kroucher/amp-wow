# Architecture

```
 WoW: Forever (Wine, macOS, Windows)                   amp-wow bridge (Node, user service)
 ┌──────────────────────────────┐   pixels   ┌────────────────────────────────────────┐
 │ AmpCode addon                 │──────────▶│ capture.js  reads the strip's pixels    │
 │  Transport.lua  strip, queue │            │ bridge.js   commands, pacing, snapshots │
 │  Store.lua      snapshot     │◀──────────│ slots.js    Inbox.lua into AmpCode_S###  │
 │  UI/*           window,      │   files    │             Signals/NNNNN.wav           │
 │                 tracker, pad │            │ amp.js      Amp's External API ─────┼──▶ ampcode.com
 └──────────────────────────────┘            │ voice.js    speech, dictation           │
                                              └────────────────────────────────────────┘
```

## Constraints this is built around

Measured on live Forever 1.60.1 clients (TOC 16001) by
[wow-forever-codex](https://github.com/0xinuarashi/wow-forever-codex) and
[wow-ai](https://github.com/chelinho139/wow-ai). The approach here builds on that work:

1. Addons can't use sockets or read files. They can draw pixels.
2. The client indexes addon files **at launch**. Files that exist then can be loaded
   later. `LoadAddOn` reads a load-on-demand addon's Lua from disk when it loads, and
   each addon loads once per UI session (`/reload` resets that). New files need a
   full restart.
3. `PlaySoundFile` returns whether a file will play. A file that has never loaded is
   read fresh every time. Once one plays, the result is cached until the process exits.
4. SavedVariables are only written on `/reload` or logout, and `ReloadUI()` needs a
   key press or click.

## Game versions

The addon runs in WoW: Forever (TOC 16001) and WoW Classic Era (TOC 11509). Battle.net installs each in its own folder under World of Warcraft (`_forever_`, `_classic_era_`), and `FLAVORS` in `wow.js` lists them. The installer prefers Forever when both are there, and `--wow` picks a folder. The bridge watches only the client of the version it was installed into: `Wow.exe` or `WowClassic.exe` under Wine and on Windows (or their `-arm64` builds), and the app bundle in that folder on macOS.

The addon's TOC lists both interface versions (`## Interface: 16001, 11509`). A slot's TOC carries only the version of the game it was installed into, so Forever's slots keep the fingerprint described under "slots and signals" below. Classic Era's slots share a fingerprint of their own, which also matches nothing on CurseForge: a WowUp-CF rescan of Classic Era with all 1,200 slots installed showed one "Amp" entry and no slot.

Classic Era runs the same modern client, and the strip, slots and bells work there as on Forever (checked in game on one Mac with Classic Era 1.15.9). Its interface lacks a few things Forever has, which the addon handles where it uses them:

- **`LargeSideTabButtonTemplate`.** Creating a frame from a template the client lacks errors, so the classic look's side tabs fall back to buttons drawn with the spellbook's tab textures.
- **`INPUT_DEVICE_INTERFACE_TRANSITION`.** Registering an unknown event errors too, so `ns:RegisterEvent` can mark an event optional and skip it where it's missing. Other unknown events still error.
- **`Game15Font_Shadow`** and the objective tracker's fonts. `Theme.Font` uses `GameFontHighlightMedium` for group headers. The tracker chooses its own fallback fonts.
- **The objective tracker.** Classic Era has no `ObjectiveTrackerFrame`, so the Amp section stands on its own spot on the screen until it's dragged.

`AMP_STUB_FLAVOR=classic_era` runs the headless smoke test against a stub without these, which errors where the client would.

## Game → bridge: the strip

`Codec.lua` and `codec.js` share one frame format:

```
'T' '3' version  seq(2)  len(2)  payload…  fletcher16(2)
```

**Encryption.** The strip is on screen, so streams and recordings capture it. Version 2
frames (all of them, once the addon has its keys) carry

```
nonce(12)  ChaCha20(records)  HMAC-SHA-256(version, seq, nonce, ciphertext)[0..8]
```

- The bridge makes a random master key per install (`~/.local/state/amp-wow/strip.key`,
  mode 0600) and derives an encryption key and a MAC key from it. Both go into every
  snapshot it writes to the slots. Slot files are never on screen. Windows has no file
  modes, so there the key relies on the profile folder, which other standard accounts
  can't open.
- The addon keeps the keys in file-local variables in `Transport.lua`. They aren't on
  the exported `AmpCode` table and aren't saved. The slot global is cleared on load.
- Nonces are a per-load prefix (time and random bytes) plus a counter, and a frame is
  re-sealed only when its content changes.
- Version 1 (plaintext) frames are only ever a bare hello with no thread id. The addon
  sends one before it has keys, and the bridge answers it with a snapshot carrying
  them. The bridge never runs commands from a plaintext frame and drops any encrypted
  frame that fails the tag.
- Replays are harmless: the bridge only runs command ids above the last one it ran
  for that session.
- `Crypto.lua` implements ChaCha20 and SHA-256 on the client's `bit` library; the bridge
  uses Node's. `bridge/test/crypto.test.js` checks they agree under both signed (LuaJIT)
  and unsigned (WoW-style) `bit` results, and that a strip the addon draws decrypts only
  with the right keys. Cost in game: about 0.2 ms per frame, a few ms for a full
  2,000-character message.

This keeps out viewers and anything else that can draw on the screen. It can't stop
another addon in the same game: addons share one Lua state, so a malicious addon could
drive Amp's UI directly. Only install addons you trust.

The frame is packed into 3-bit cells. Each cell is a 3×3-pixel square with R, G and B
each fully on or off. The strip is 160 cells per row and up to 40 rows (about 2.4 KB),
scaled so one UI unit is one physical pixel. It is anchored 9 physical pixels right of
and below the top-left corner of `UIParent`, on the TOOLTIP strata. Desktops that round
window corners cut into that corner and draw a border along its edges: Windows 11 rounds
by 8 pixels at 100 percent scaling and 16 at 200 percent, and Linux compositors can be
set to round too. 9 pixels in, the strip's first cell is clear of a corner rounded by
up to about 34 pixels. Bridges from before the inset look up to 9 pixels in, so they
find it only when their capture starts at the game's corner; a border of a pixel or more
(a windowed game on KDE Plasma, say) hides it from them until the bridge is updated. The bridge searches cell sizes 2–8 and offsets from the corner to a
little past the inset, so a border or scaling quirk doesn't break it, and a strip an
older addon draws in the corner itself is found too.

A game that renders below the display's resolution can put the cells a fraction of a pixel apart. Classic Era at 2560x1600 on a 2880x1800 Mac panel drew them 3.375 pixels apart. When whole pixels fail, the bridge tries spacings in sixteenths of a pixel where the first two cells match, then checks finer spacings around each candidate. Each reading uses its own header and checksum. An isolated checksum match during refinement has to read the same at a nearby spacing. The bridge still authenticates every encrypted frame. The capture fits cells up to 4 pixels apart, so scaling up by more than a third can clip the strip.

The payload is records separated by `RS` (0x1E), with fields separated by `US` (0x1F):

```
H  1  session  ui  nextSlot  sigNext  gen  flags  viewThreadId  addonVersion  slotCount  modelsHash  listHash  projectsHash  viewHash  familyHash
C  id  verb  args…                      (one per queued command)
```

- `session` is persistent (SavedVariables). `ui` is new every load, so the bridge can
  tell a `/reload` happened.
- `modelsHash` is the hash of the model list the addon holds (empty until it has one). The bridge sends the list (tens of KB with many commands and skills: at most 200 per provider, descriptions cut to 60 characters) only while this differs from its own, so it costs one publish after a `/reload` or a change in Amp instead of every publish.
- `listHash`, `projectsHash`, `viewHash` and `familyHash` are the hashes of the thread list, the project list, the transcript and the open thread's family the addon holds (empty until it has one). The bridge leaves the project list, the transcript (up to 60 KB) and the family out of a publish while they still match, and names them in the snapshot's `same` field (`p`, `v`, `f`) so the addon keeps them. Only a part the snapshot actually carried is recorded, and the bridge stops trusting a hash as soon as it publishes a different part, so a part can be repeated but never dropped. `PARTS` in `bridge.js` and `Store.PARTS` in the addon list these parts in the hello's order.
- The addon queues a command only if it would still fit beside the hello after the hello grows: another thread opened (a subagent's id is about 125 characters) and every hash filled in. A command that didn't fit would never go, and would hold up the commands behind it.
- `flags`:
  - `o`: window open
  - `t`: tracker on
  - `g`: gamepad UI
  - `r`: read finished replies with the desktop voice
  - `s`: sound signals unavailable
- Verbs:
  - `send`, `new`, `stop`
  - `model` (`threadId instanceId model [effort]`). `new` takes the same `instanceId model [effort]` after its text; without a model Amp's own default applies, and an empty `instanceId model` with an `effort` sets only the reasoning level on that default. `instanceId` is the provider (`anthropic`, `openai`, …) and `model` Amp's model id (`anthropic/claude-opus-5-5`); `effort` is a level id from the model's list (`low`, `high`, …). An older addon may end `new` with a `worktree` flag (`1`), which the bridge ignores: Amp starts each thread in an orb from a fresh checkout
  - Amp's API can't stop a run, approve a tool call or change a thread's model, so `stop`, `approve` and `model` fail with a result that says to do it in the Amp app. The snapshot's `bridge.cant` lists them (`stop`, `approve`, `model`, `worktree`), so the addon switches those controls off before the player tries
  - `settle`, `unsettle`, `archive`, `read`
  - `approve`, `answer`
  - `speak`, `say`, `hush`, `dictate`
  - `ping`

The strip is drawn only while something is unacknowledged. "Something" means a status
change such as opening the window or switching threads, or a queued command. It is
redrawn when content changes and hidden as soon as a snapshot acknowledges its
sequence number, usually in under a second. If nothing answers for 20 s, it hides and
retries with backoff. Updates can keep arriving while the bridge can't read the strip,
so the window would look connected while nothing the player clicks arrives. Once the
strip has gone 8 s without an answer, and an update has arrived since it went up, which
shows the bridge is running, the window's status line says Amp can't hear the game,
with what to check, until an answer comes. Without such an update the bridge may just
have stopped, and the window says so once its updates go stale. While Amp itself is offline,
the window and the tracker say that instead.

**macOS.** The bridge finds the game window in CoreGraphics' window list (through a JXA script run by `osascript`, so there's nothing to compile) and captures the corner with `screencapture -R`, which returns physical pixels on a Retina display. The strip can start below the window's top: under a windowed game's title bar, or below the notch of a MacBook display in fullscreen. So the decoder searches 40 extra points down instead of guessing either height. Both tools run as the bridge, which needs the Screen Recording permission; the bridge asks for it when it starts.

**KDE Plasma.** KWin doesn't implement wlroots' screencopy, so `grim` can't read it. The bridge uses KWin's D-Bus API through `busctl` (part of systemd): `org.kde.krunner1.Match` on `/WindowsRunner` lists windows captioned "World of Warcraft", `getWindowInfo` gives each one's frame geometry, pid, desktops and minimized state, and `org.kde.KWin.ScreenShot2.CaptureArea` writes the corner's raw pixels (a QImage format KWin names in its reply) into a pipe the bridge passes as fd 3. It asks for native resolution so the cells aren't resampled on a scaled display, and searches 40 pixels down for a windowed game's title bar, as on macOS. Screenshots use `CaptureWindow`, which renders the window even while it's covered. On KWin 6.8 these calls work without the `X-KDE-DBUS-Restricted-Interfaces` grant that Spectacle's desktop file carries; if a later KWin refuses them, the error shows in `amp-wow status`.

**Windows.** Node can't call the Windows API, and starting PowerShell for each capture costs 0.3 to 1.3 s, far too slow for a loop that runs every 150 ms. So the bridge keeps one Windows PowerShell 5.1 process running, which compiles `bridge/src/windows-helper.cs` with `Add-Type` when it starts. Both ship with Windows, so there's nothing to install or build. The bridge writes this helper one line of JSON per request, and reads back one line of JSON followed by the raw pixels. The helper is per-monitor DPI aware and reads the game window's client area in physical pixels. The client area starts exactly at the game's UI origin, so there's no title bar to search past. The helper reads the strip by copying that corner of the screen. While another window covers the corner, or the corner is off screen, it uses `PrintWindow` instead, which has Windows render the game window itself. Screenshots always use `PrintWindow`, so a window on top of the game never ends up in the picture. The same helper lists the running programs, which is how the bridge finds the client. What was measured, and what hasn't been checked in game, is under [Windows notes](#windows-notes).

## Bridge → game: slots and signals

`AmpCode_S001…S1200` (1,200 by default) are load-on-demand addons grouped under AmpCode in
the addon list (`## Group`). They deliberately have no `## Dependencies`: WowUp hides
an unrecognised load-on-demand folder only when all its dependencies are recognised, and
AmpCode isn't on CurseForge, so a dependency on it made every slot its own "Unknown" row
(1,200 rows, measured with WowUp 2.24). Without it WowUp shows one "Amp" entry.

Addon managers also fingerprint each folder (a 32-bit hash of the `.toc` and the files it
lists) and look it up across all of CurseForge. A slot that listed `Inbox.lua` directly
produced a fresh hash with every update, and one collided: WowUp took a slot for a
Minecraft modpack, which an "update" would have installed over it. So every slot's TOC is
identical and lists a static `Slot.xml`, which loads `Inbox.lua` with
`<Script file="Inbox.lua"></Script>`. The scanners only follow self-closing `<Script/>`
tags, so all slots share one fixed fingerprint that matches nothing on CurseForge
(checked with WowUp's own hashing code and a rescan).
Each contains `Inbox.lua`, which assigns `AmpCode_Inbox = { … }`. The bridge serializes
plain data with `luaser.js`, so thread text can never become code. All text is escaped
for WoW markup (`|` → `||`), then markdown is turned into colors and bullets.

A publish works like this:

1. Build the snapshot: threads, projects, the viewed thread's messages, pending
   question or approval, usage, bridge status, command results and the ack. The
   model list rides along only when the addon's `modelsHash` is out of date.
   It comes from `amp models --json`: the models that can start a thread, grouped by provider in Amp's order, each pointing at one of a few shared sets of reasoning levels instead of carrying its own. Amp lists one set for all machines (`e` = ''). The group also carries the skills (`c`) from `amp skills list --json`, which every provider shares and the message box suggests when the player types `$`. Projects carry the model a new thread gets unless the player picks one (`dm`, Amp's start model) and its default level (`de`). Amp's thread list doesn't say which model a thread runs on, so threads carry none.
   The open thread's family (`fam`) is a part of its own. `up` is the thread it came from: its main thread, for a sub-thread Amp nests under it (`sub`), or the thread that started it, for a thread of its own that another thread, Puck or a plugin started (`child`). `kids` are the threads that came from it, in the order they started. Each carries a title, a status, its kind and its machine when that's another one. A parent the bridge's token can't see has no id, so the game shows it but can't open it. When the open thread isn't in the list (an idle sub-thread), `me` carries its list row, so the window still has its header. A running sub-thread’s row carries `sa` when its main thread is also listed, so the game can leave it under that thread when the player turns off "List running subagents on their own"; it's still listed while it needs the player. The addon still knows T3 Code's kinds (`fork`, `side`, `sent`), which Amp doesn't send. The family leaves out activity, message text and update times, so it only changes when a relative's title or status does, or a relative comes or goes. It's absent when there's nothing to show.
   `speech` says whether the desktop voice is reading (`on`) and the last `speak`, `say` or `hush` the bridge acted on (`cmd`). The window's speaker buttons follow it once it covers the player's latest click, so the button that started a reading stops it. It is sent with every update, and an addon whose bridge doesn't send it never shows a reading. A bridge that starts again counts every command the last one received as acted on, and until it hears the window its updates acknowledge nothing, so they cover every click that has already gone: a speaker left red by a bridge restarted mid-reading goes back. A reading's start costs no publish: one a command started goes out with the update for that command, and an announcement's with the next update. Its end costs one publish while the window is open and the addon was told it started, and waits for the next update otherwise; opening the window sends one if the addon was told a reading goes on that has ended since. The game's own voice needs none of this: the addon takes the first utterance `VOICE_CHAT_TTS_PLAYBACK_STARTED` names after its `SpeakText` as its own, and only that utterance's `_FINISHED` or `_FAILED`, or another utterance starting over it, ends the reading.
2. Write it to the slots the addon will load next (from its last confirmed position
   to a little past the bridge's prediction) and to slots 1–3 (what a `/reload`
   bootstraps from). Slots 1–3 always carry the complete snapshot; the others leave
   out the transcript, the project list and the family when the addon's hello says it has them.
3. Ring the next **bell**.

**Bells (the "new update" signal).** Measured on this client:

- `PlaySoundFile` returns `willPlay = true` for *every* file, even empty or garbage
  ones, so its answer is useless.
- `C_Sound.IsPlaying(handle)` a fraction of a second later is reliable: real sounds
  play and empty files don't.
- Sound files bigger than `Sound_MaxCacheableSizeInBytes` (174,762 bytes here) are
  streamed and re-opened from disk on every play (confirmed by watching file
  access), so they're never stuck in the cache.

So a bell is a 10-second silent WAV (441 KB), and those ten files are all of `Signals/`. The bridge rings bell `k` by writing
that sound and empties bell `k-4`. The addon plays bells `sigNext … sigNext+3` every
0.5 s, checks which is really playing 0.15 s later, stops them all, and loads one slot
if one rang. Eight bells rotate forever, with no per-session limit. They live at
`Signals/03991–03998.wav`; `03999` (always long) and `04000` (always empty) are the
self-test controls. These names already existed when the client started, which
matters because the client only knows files that existed at launch.

A bell that leads to a slot with nothing new is a false alarm: the addon keeps its bell position, says hello again, and waits before loading on a bell again. The first wait is 3 s, and each further load that brings nothing new, from a bell or from its strip going unanswered, waits twice as long, up to 2 minutes. That is what an addon the bridge can't hear runs into (a reload where the strip can't be read): every slot it loads is old, and without the waits it spent one every 3.5 s on the same bell. Something new arriving, or the player sending a command, ends the waiting. So does any change among the four bells it listens to: a ring fills one bell and empties the one four before it, and exactly one of those two is among any four in a row, so every update the bridge rings for changes one. That may be the bridge's answer once it can hear the addon again, which then arrives within a second, or within a few seconds through the strip when the ring emptied the bell the addon was hearing. The cost is that an addon the bridge can't hear still loads a slot for each update the bridge sends, as many as it would load if it could follow them, and none while nothing changes.

**A file the game has open.** Windows refuses to replace a file another program has open, whatever sharing that program asked for (measured). Linux and macOS never refuse. So every slot and bell is written to a temp file and renamed into place, and on Windows a refused rename is retried for about 30 ms and then given up, with the old file intact. A publish that meets a file in use rings no bell and moves no counter, so the same publish is due again at the usual pacing. Bells follow three rules on every platform. A bell is written only when it's in the wrong state. Bell `k-4` is emptied before any update names `k+1` as the next bell, because an addon sent there listens to `k+1 … k+4`, and `k+4` is the same file. And the update naming `k+1` is written just before bell `k` rings, so the bell never leads to a slot the update hasn't reached. If the ring fails, the update is written again naming `k`, so an addon that loads it from then on waits for bell `k`, and it goes out again at the usual pacing. An addon that loaded it in the moment between the two writes listens from `k+1` and doesn't hear that retry's bell: it hears the next update's, which carries all the missed one did, one update late. A ring that stops partway leaves no bell rung that shouldn't be, and ringing again finishes it. When the game has bell `k-4` open, which happens when an addon that fell behind plays it every half second, the update names bell `k` instead: an addon that loads it moves off the old bell, the game lets go of it, and the next try rings. A new game client isn't counted as started until every bell is empty.

If game sound is entirely off, the self-test fails and the addon falls back to
loading a slot on a timer (3 s while you're using the window, 20 s open, 90 s closed).

Measured in game: a 1.2 s round trip from strip to update, 1 slot per 2 idle minutes
with the window closed, and 2 per minute with it open.

**Pacing.** Each publish costs one slot, so the bridge paces by what you're doing:

| Situation | Interval |
| --- | --- |
| Acks and command results | ~0.5 s |
| Viewing a working thread | 2 s |
| Window open | 1.5–3 s |
| Window closed, status changes | 3 s |
| Window closed, minor changes | 20 s |
| Heartbeat (window open / closed) | 90 s / 240 s |

When few slots remain, intervals stretch 2–4×. When they run out, the addon offers
`/reload`.

Until it hears a hello, the bridge doesn't know where the addon is, so `amp-wow status` says the number of updates left isn't known until it does. Those updates go at the pace for a closed window. An addon still in step with the last bridge loads them as before. One that reloaded where its strip can't be read starts again at slot 1, where nothing new is waiting after the first three: it loads a slot for each of these updates, the same as following them would cost, and none for a bell that stays rung (see the false alarms above).

## Amp side

`amp.js` uses Amp's External API (`/api/v2`, described at `https://ampcode.com/api/v2/openapi.json`) with a personal access token, and `auth.js` keeps that token:

- **Auth:** a token the player creates at `/settings/access-tokens` with `amp.api:threads.meta:read`, `amp.api:threads.contents:read` and `amp.api:threads:write`, plus `amp.api:threads.meta:write` for snoozing, archiving and marking threads read. `amp-wow token` checks it with `GET /api/v2/actor`, which lists the token's scopes, and saves it 0600 in `~/.config/amp-wow/token` (`AMP_WOW_TOKEN` overrides it). The bridge reads the file before each request, so a new token works without a restart. The `amp` CLI's own key is refused by this API.
- **Thread list:** `GET /api/v2/user/threads?limit=100` gives each thread's agent state (`working`, `idle`, `awaiting_approval`, `error`), unread, pinned and archived flags, host name, parent and main thread, repository and stats, with sub-threads nested under their main thread. Amp's live event stream takes only Sign in with Amp tokens, so the bridge polls: every 3 s while a thread is busy or the window is open, every 10 s otherwise, 10 to 30 s while the game isn't running, and backing off to 30 s (or Amp's `Retry-After`) while Amp is unreachable. Something the bridge did polls again 1.5 s later.
- **Statuses:** `awaiting_approval`, or a question the transcript shows the agent waiting on, is `input`; `working` is `working`; `error` is `failed`. An idle thread unvisited for 72 hours and not pinned is settled as Inactive, as in Amp's sidebar.
- **Transcripts:** `GET /api/v2/threads/{id}/messages`, 100 messages a page. Pages already read are asked for again only from the last one, with its ETag, so a thread nobody wrote to costs one `304`. The bridge keeps 24 transcripts and reads them only for the open thread and busy ones. `transcriptFrom` turns messages into the replies, the latest turn's tool calls with their status (from the matching `tool_result`), the status line the agent set (`set_thread_status`), and what it waits on: an unanswered `ask_user_choice` is a question, a tool result `blocked-on-user` an approval. A `<suggested-replies>` block at the end of the latest reply is cut from its text, and its lines go to the game as the view's `sug`, which the window offers in place of its own quick replies.
- **Writes:** `POST /api/v2/threads/{id}/messages` with an idempotency key (`M-` and 22 letters or digits) and `steer` for a working thread; `POST /api/v2/threads` (project, model, reasoning effort) for a new thread, which starts in an orb; `PATCH /api/v2/experimental/threads/{id}` for snooze (`next_message`, `indefinite`, `{ until }` or `off`) and archive; `POST /api/v2/experimental/threads/{id}/read`. Screenshots go up as Amp's apps send them: `POST /api/v2/attachments/resumable` to prepare, a `PUT` of the bytes to the signed URL, and `complete` with the storage generation.
- **Threads on your own computers:** the API takes messages for orb threads. When it refuses one for a thread with a host name, the bridge sends it with `amp threads continue <id> --orb-execute --execute <text>`, which reaches that thread's executor.
- **Marks:** settling is the game's own, and snoozes are kept locally too, since the thread list may leave out a snoozed thread. Both live in the bridge's state file. A settled thread reopens with new work. A snooze until the thread is needed ends with the player's next message or the end of the agent's turn, and a timed one when its time comes.
- **Not in the API:** stopping a run, approving a tool call and changing a thread's model. See `bridge.cant` above.
- **From the CLI:** the model list (`amp models --json`) and skills (`amp skills list --json`) hourly, and usage (`amp usage`, Markdown lines the bridge parses into bars) every 10 minutes.

## Controller

While the window is open it takes the gamepad itself (`EnableGamePadButton` /
`EnableGamePadStick`), so the character doesn't move and B closes the window. The D-pad
moves between controls by position, with explicit routes where position isn't enough
(thread list → message box, for example). Blizzard's `SmartNavigationPointerTemplate`
draws the cursor.

The addon never touches the binding-group APIs, which would taint the gamepad action
bars, and avoids Blizzard's `Menu` (it caused "blocked action" errors). LB/RB switch
tabs, X reads aloud, Y dictates, and the right stick scrolls the transcript. Forever has
no on-screen keyboard, so text input uses dictation, quick replies and option buttons.
The game menu gets an Amp button, and a controller chord opens the window.

## Windows notes

Windows support is new. This section says how the bridge runs in the background there, what was measured, and what hasn't been checked in game yet.

**In the background.** The bridge reads the screen, so it has to run in the player's own desktop session, which a Windows service can't. A Task Scheduler task starts it when the user signs in. A normal user can register that task without administrator rights. The task runs `conhost.exe --headless node amp-wow.js supervise`, because conhost is the only way found to start Node from a task without a window. The supervisor (`bridge/src/windows-service.js`) starts the bridge, sends its output to `bridge.log`, and starts it again 3 seconds after any exit. Task Scheduler can't do that restart here, because conhost exits with code 0 whatever Node's exit code was. Stopping the task ends conhost and nothing under it. So the supervisor and the bridge both watch conhost's pid and stop when it's gone, and the bridge saves its state as it stops.

**One bridge at a time.** Two bridges would both read the same strip frame and run the same command, so a message could reach the agent twice. The supervisor records itself and its bridge in `running.json` in the state folder, each as a pid and a start time, because Windows gives a pid to another program once its process is gone. A new supervisor doesn't start while a recorded one is running. Install, restart and uninstall wait for the recorded supervisor and bridge to be gone before they start or delete anything, and end them after 8 seconds if they're still there.

**What hides the strip.** A screen copy reads whatever is on screen. So before each copy the helper asks Windows which window is at 288 points over the strip, both where the addon draws it 9 pixels in and where older addons drew it in the corner: one every 16 pixels, and along the strip's far edges. If the window at any point isn't the game, the helper reads the game through `PrintWindow` instead. That catches every window at least 16 pixels wide and high over any part of the strip. A smaller window can sit between the points and hide part of the strip. An overlay that another program draws over the game's top-left corner, such as a frame-rate counter, also hides the strip while it's there, as on the other platforms. Windows doesn't report a click-through overlay as the window at a point, so the helper doesn't see one as covering.

**A game that isn't responding.** `PrintWindow` waits for the game's own window thread, however long that takes. So a game window that isn't answering can't be read through it, and the helper can do nothing else while it waits. Once Windows reports the window as not responding, the helper doesn't call `PrintWindow`: a covered corner reads as hidden, and a screenshot is refused with that reason. Windows puts its own stand-in window over a game in that state, which counts as a cover. Windows takes 5 seconds to report it. A `PrintWindow` call made in those 5 seconds still waits, and the bridge's time limit on the request ends the helper if the game takes longer.

**Measured** on one PC (Windows 11, Node.js 26, T3 Code Nightly 0.1.8, a 3840x2160 HDR display):

- Reading the corner of the game window, 2992x1683, with HDR on: a screen copy took 17 ms and `PrintWindow` 45 ms, both with correct colours. `PrintWindow` renders the whole window, so its cost grows with the window. That is why the screen copy is the normal path.
- A strip drawn in a test window decoded through both paths. `AMPWOW_SCREEN_TEST` runs that check (see CONTRIBUTING.md).
- Asking which window is at the 279 points took 0.46 ms for each grab. A 16x16 window was seen at every place tried over the strip. A 15x15 window between the points wasn't seen. With a click-through overlay over the whole corner, the helper copied the screen and the strip wasn't found.
- A test window whose thread slept for 9 seconds: Windows reported it as not responding 5.0 seconds in, and its stand-in window was over it 0.06 seconds later. A `PrintWindow` call made 1 second in returned 8 seconds later, when the thread woke. With the check and nothing else over the corner, no grab during the sleep took longer than 8 ms. With another window over the corner, the grab at the start of the sleep waited out its 4-second limit, which ended the helper once. The next helper answered that the corner was hidden.
- Renaming over a file another program has open failed in every sharing mode that program could ask for.
- After the task was stopped, conhost was gone about 1 second later, and the Node processes under it kept running until they noticed. A Node program's own children ended the moment it exited.
- With a stand-in bridge under the real task, a restart left 0.3 to 0.8 seconds between the old bridge stopping and the new one starting. With the waiting taken out, the two ran together for 1.5 seconds.
- With the real bridge under the supervisor and no game running, everything was gone 0.7 seconds after the process the supervisor watches ended, and the bridge had saved its state.
- `Register-ScheduledTask` took the task from a normal user's shell and kept its settings: no time limit, runs on battery, one instance at a time.
- In game (Windows 11, a 3840x2160 HDR display at 100 percent scaling, Windowed mode): the bridge found the client and the addon connected with the link encrypted. In the first 19 minutes the bridge decoded 431 frames and rejected none. The bells rang: every publish raised one bell and the addon loaded one slot, and it never reported its self-test failing. Across 80 publishes no rename was refused. `read`, `model` and `send` from the game reached T3 Code, the backend this fork started from, including a thread on a second machine.
- In another session on that PC, after a `/reload` the bridge couldn't hear, the addon started again at slot 1 while the bridge kept writing slots near where it last had it, so every slot the addon loaded after the first three was old. It loaded one every 3.5 s and played the bell that led there every half second, which kept that bell's file open in the game, so every update after that met it in use, and `amp-wow status` counted the slots left from its own guess. The bell rules under "A file the game has open", the waits after loads that bring nothing new, and `amp-wow status` saying the number left isn't known until the addon is heard are the changes for it.
- With a click-through window over the strip corner, which `WindowFromPoint` skips, so the screen copy takes it with the rest and the helper doesn't fall back to `PrintWindow`: the bridge decoded no frame for the two minutes it was there, while its updates kept arriving in game. After a click in the window the status line turned red with "Amp can't hear the game. Keep its top-left corner uncovered, and check amp-wow status on your desktop.", on one line. With the window gone the bridge read the strip 0.3 s later, the click arrived, and the status line was back to normal within 6 s.
- With a small window over the strip corner, a grab went through `PrintWindow` in 33 to 41 ms and decoded. Uncovered, the screen copy took 4 to 11 ms.
- While the game was minimized the bridge read it as hidden. The addon used 30 slots in those 10 minutes before its first hello was read.
- In Windowed (Fullscreen) mode (the same display, 100 percent scaling, HDR on), with a tool that rounds every window's corners: the game window has no frame there, so its client area is the whole monitor, and its top-left corner was rounded by about 8 pixels, blended, black outside, with a 1-pixel grey border along the top row and the left column. Where the addon drew the strip then, in the corner itself, that blacked out its first cell: 181 of 181 screen copies over 75 s found no strip, although it was on screen with clean colours in every one. Read through `PrintWindow`, the same window decoded, so the game draws the strip whole and the corner is cut when Windows puts the window on the screen. `PrintWindow` took 52 ms per grab of the 3840x2160 window, and what that costs the game's frame time is unmeasured, so it isn't the way round this. In Windowed mode the rounded corners fall on the title bar, outside the client area, and the strip was read as before. With the strip drawn 9 pixels in from the corner (see the strip above), in the same mode with the same tool running, the addon connected with the link encrypted, and the bridge decoded 305 frames and rejected none.

**Not checked in game yet.** Each of these needs a session in game, and the results belong here:

- Whether the strip decodes with display scaling above 100 percent, and on a second monitor.
- The helper's check for a window over the strip now looks at the 489 by 129 pixels from the client area's top-left, which take the strip drawn 9 pixels in. It compiles under Windows PowerShell 5.1, and `AMPWOW_SCREEN_TEST` now puts a 16x16 window over only the strip's far end, but that check hasn't been run with the wider check yet.
- Windows 10, and Windows on ARM.
- Whether a message sent while another window covers the game's corner still arrives.
- How the client opens slot and bell files, and how often a long session has a publish wait for one.
- Whether the logon task starts the bridge when the user signs in. In the checks above the installer started it.
- Whether the game's own voice reads replies aloud.
- How a link that went one-way comes back for an addon that reloaded while the strip couldn't be read, once it can be.
