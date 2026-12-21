# Amp for World of Warcraft

Watch and run your [Amp](https://ampcode.com) agent threads without leaving the game. It's a native addon for World of Warcraft: Forever (and WoW Classic Era), built from Blizzard's own UI templates so it looks and plays like the rest of the interface, plus a small bridge that connects it to Amp.

> [!NOTE]
> **This is a fork of [t3code-wow](https://github.com/ryanrhughes/t3code-wow) by [Ryan Hughes](https://github.com/ryanrhughes).** Ryan created the project, and almost everything you see in game is his work and his contributors': the addon, the bridge, the screen link and everything else under [What this fork keeps](#what-this-fork-keeps-from-t3code-wow). This fork only swaps T3 Code for Amp. If you use T3 Code, use [the original](https://github.com/ryanrhughes/t3code-wow). See [Where this comes from](#where-this-comes-from) for the full credits.

> [!WARNING]
> **Early release, still experimental.** The game side was built for and tested on one setup: **Omarchy 4.5.0** and **World of Warcraft: Forever** (1.60.x) under Proton. **macOS** with the native client and **CachyOS** with KDE Plasma are less tested (see [macOS](#macos) and [CachyOS and KDE Plasma](#cachyos-and-kde-plasma)). **Windows** 10 and 11 are newer still (see [Windows](#windows)), and **WoW Classic Era** has been checked in game on one Mac only (see [Classic Era](#classic-era)). The Amp connection is new and hasn't been checked in game yet. Parts of Amp's API it uses are marked experimental, so an Amp update can break things until this catches up. Expect rough edges, and please [report them](https://github.com/kroucher/amp-wow/issues).

## What it does

- **Amp window** (`/amp`): your threads grouped into Open, Working, Snoozed and Settled, filtered by project or machine, pinned threads first. Read a thread, reply, steer a working thread, settle or reopen it, snooze it (until it needs you, until a time, or until you wake it), archive it, start new threads in an orb with the model and reasoning level you pick, and answer the agent's questions.
- **What Amp's API can't do yet**: stop a run, approve a tool call, or move a thread to another model. The window shows when a thread waits on an approval and says to approve it in the Amp app, on the web or your phone. Stop and the model picker for existing threads are switched off with a note saying why.
- **Skills**: type `$` in the message box to pick one of your Amp skills. Amp loads a skill a message names.
- **Quest tracker**: what's running, what needs you and what just finished, right under your quests, with live timers.
- **Notices**: a toast, a sound and a chat line when a thread finishes or needs you. They wait until combat ends, and stay quiet in dungeons and raids if you like.
- **Full controller support**: the D-pad moves between controls, A selects, B goes back, LB/RB switch tabs, X reads aloud and holding Y dictates. Hold both triggers and press Back to open it from anywhere.
- **Voice**: dictate replies with Omarchy's dictation, and have replies read aloud by your desktop voice (on macOS, the system voice) or the game's.
- **Screenshots**: attach what's on your screen to a message so the agent can see your game.
- **Every machine**: threads on all your computers and in orbs, in one list, each marked with where it runs. There's nothing to set up per machine.
- **Usage**: your Amp plan's credits and orb hours, workspace credits, and the limits of subscriptions you connected to Amp, as `amp usage` reports them.
- A minimap button and a game-menu entry, for opening it without a keyboard.

## Requirements

- **Omarchy 4.5.0** (Hyprland), **CachyOS** with KDE Plasma (see [CachyOS and KDE Plasma](#cachyos-and-kde-plasma)), **macOS** (see [macOS](#macos)), or **Windows** 10 or 11 (see [Windows](#windows)). On Omarchy the bridge reads the game window with Hyprland's screen capture, and dictation comes from Omarchy's own tools.
- **An Amp account** and a personal access token for the bridge (see [Amp token](#amp-token)).
- **The Amp CLI** (`amp`), recommended. The bridge uses it for the model list, your skills, the Usage tab, and messages to threads that run on your own computers rather than in orbs. Without it, those are missing and Amp's default model starts new threads.
- **World of Warcraft: Forever** or **WoW Classic Era** (see [Classic Era](#classic-era)), installed with Battle.net: Omarchy's Battle.net (Proton), Battle.net in Faugus Launcher, Lutris or Steam on CachyOS, or the native Mac or Windows app.
- **Node.js 22** or newer.
- **Game sound on.** The addon learns about new updates through silent sounds; with sound off it falls back to slower polling.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/kroucher/amp-wow/main/install.sh | bash
```

It finds World of Warcraft: Forever (or Classic Era) in Omarchy's Battle.net, in the prefixes Faugus Launcher and Lutris recorded, or wherever Battle.net installed it (for anything unusual, add `bash -s -- --wow "/path/to/World of Warcraft"`). It installs the addon into the game, asks for your [Amp token](#amp-token), and starts the bridge as the `amp-wow` user service.

Then it tells you what to do in the game and waits until the game checks in. The first time, **fully quit and restart World of Warcraft**: the game only finds new addon folders when it starts. After that, updates only need a `/reload`.

To install from a clone instead, run `./install.sh` in it.

On Windows the command is different. See [Windows](#windows).

### Amp token

The bridge reads and runs your threads with a personal access token. The installer asks for one; `amp-wow token` replaces it later.

1. Open [ampcode.com/settings/access-tokens](https://ampcode.com/settings/access-tokens) and create a token.
2. Give it these scopes: `amp.api:threads.meta:read` and `amp.api:threads.contents:read` (to list and read threads), `amp.api:threads:write` (to send messages and start threads), and `amp.api:threads.meta:write` (to snooze, archive and mark threads read; without it those buttons fail).
3. Paste it when the installer or `amp-wow token` asks. It isn't shown as you type, and it's saved in `~/.config/amp-wow/token`, readable only by you.

The bridge checks the token with Amp and says which scopes are missing. It warns when a token can do more than it needs, since a token with only these scopes is safer. To use another Amp server, pass `--amp-url URL` to the installer. The token the `amp` CLI signs in with can't be used for this: Amp's API takes only personal access tokens.

### Update

Run the same install command again:

```bash
curl -fsSL https://raw.githubusercontent.com/kroucher/amp-wow/main/install.sh | bash
```

It downloads the latest version, replaces the installed copy and restarts the bridge, keeping your settings and Amp token. Then type `/reload` in game; the installer tells you when an update needs a full game restart instead. To install a specific release, pipe to `AMP_WOW_REF=v0.2.0 bash` instead of `bash`. From a clone, `git pull` and run `./install.sh` again.

### macOS

The same install command works on a Mac with the native WoW: Forever client. Install Node.js 22 first (`brew install node`). The installer finds the game in `/Applications/World of Warcraft` or wherever Battle.net put it, and runs the bridge as a launch agent (`~/Library/LaunchAgents/amp-wow.plist`) instead of a systemd service.

- **Screen Recording permission.** The bridge reads the strip with macOS's `screencapture`, so it needs Screen Recording. The first time it runs, macOS asks, or lists `node` switched off under System Settings > Privacy & Security > Screen & System Audio Recording. Turn it on, then restart the bridge with `launchctl kickstart -k gui/$(id -u)/amp-wow`. If the link stays down, `amp-wow status` names the exact `node` it needs. The permission belongs to that `node` binary, so other programs that run with it can record the screen too. After you upgrade Node, macOS asks again for the new one.
- **Display settings.** Run the game at the display's full resolution (its Retina resolution on a Retina display), fullscreen or windowed. A somewhat lower resolution, which macOS scales up, still works; scaled up by more than a third, the strip no longer fits what the bridge captures.
- **Speech** uses the system voice (`say`). **Dictation** isn't available on macOS yet, and the Usage tab shows what Amp reports.
- `~/.local/bin` isn't on a Mac's PATH by default. The installer says so; add it to your shell profile, or run `~/.local/bin/amp-wow`.

### Windows

The bridge also runs on Windows 10 and 11, with the native WoW: Forever client. This is the newest setup. It has been checked in game on one Windows 11 PC, in Windowed mode at 100 percent scaling, so expect rough edges and please [report them](https://github.com/kroucher/amp-wow/issues). What was measured, and what wasn't, is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#windows-notes).

Install Node.js 22 first (`winget install OpenJS.NodeJS.LTS`, then open a new PowerShell window). Then run this in PowerShell:

```powershell
irm https://raw.githubusercontent.com/kroucher/amp-wow/main/install.ps1 | iex
```

The installer finds the game wherever Battle.net installed it, and needs no administrator rights. It installs the addon into the game, asks for your [Amp token](#amp-token), and registers the bridge as the `amp-wow` task in Task Scheduler. That task starts the bridge each time you sign in. If the game is somewhere unusual, pass its folder:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/kroucher/amp-wow/main/install.ps1))) --wow "D:\Games\World of Warcraft"
```

- **In the background.** The bridge runs without a window, and starts again 3 seconds after it stops for any reason. Its log is `%USERPROFILE%\.local\state\amp-wow\bridge.log`, and `amp-wow status --log` shows the latest lines.
- **Screen link.** The bridge reads the top-left corner of the game window off the screen. While another window covers that corner, it reads the game window itself instead. An overlay that another program draws over that corner, such as a frame-rate counter, hides the strip while it's there, as on the other platforms. The bridge can't tell that a click-through overlay is in the way, so keep overlays out of the game's top-left corner. While the game isn't responding, the bridge can't read the game window itself, so a covered corner isn't read and a screenshot is refused until the game answers again. The game must not be minimized, and must be on the current virtual desktop. Which display modes and scaling settings work in game hasn't been checked yet.
- **Speech and dictation.** The desktop voice and dictation aren't available on Windows yet. The addon uses the game's own voice for reading aloud instead, and the Usage tab shows what Amp reports.
- **Update** by running the install command again. **Uninstall** with `amp-wow uninstall`, which also removes the task. If the game is running and still has some of the addon's files open, uninstall stops and says so. Quit the game and run it again to finish.
- The bridge's files are in `%USERPROFILE%\.local\share\amp-wow` and its settings in `%USERPROFILE%\.config\amp-wow`. The `amp-wow` command is a one-line file in `%LOCALAPPDATA%\Microsoft\WindowsApps`, a folder Windows already has on your PATH.
- To install from a clone, run `powershell -ExecutionPolicy Bypass -File install.ps1` in it.

### CachyOS and KDE Plasma

The same install command works on CachyOS (or another Arch system) running KDE Plasma 6. Install Node.js first (`sudo pacman -S nodejs`). The installer finds Battle.net in any prefix Faugus Launcher or Lutris knows about, in `~/Faugus`, or in Steam, Bottles and Heroic prefixes.

- **Screen link.** KWin doesn't support the screen capture `grim` uses, so the bridge reads the game through KWin's own D-Bus screenshot interface with `busctl`, which ships with systemd. There's nothing to install or allow. The game must be on the current virtual desktop and not minimized.
- **Screenshots** come out as JPEG when ImageMagick is installed (`sudo pacman -S imagemagick`), and as PNG otherwise.
- **Speech** needs a desktop voice: `sudo pacman -S speech-dispatcher espeak-ng`. **Dictation** uses `voxtype` with `pw-record` if you have them. The Usage tab shows what Amp reports.
- Other desktops on CachyOS: Hyprland works like Omarchy (install `grim`), and an X11 session prefers `maim` for fast region capture, with ImageMagick's `import` as a fallback. GNOME isn't supported, since it doesn't let other programs capture the screen without asking every time.

### Classic Era

The addon also runs in WoW Classic Era (1.15.x), from the same install command. The installer looks for Forever first; without it, it uses Classic Era. To use Classic Era when both are installed, point the installer at its folder: `--wow "/path/to/World of Warcraft/_classic_era_"` (with the one-line install, `bash -s -- --wow "…"`). The bridge then only watches the Classic Era client.

It has been checked in game on one Mac with Classic Era 1.15.9. Linux and Windows find and watch the Classic Era client the same way, but haven't been checked in game, and neither has a controller.

Classic Era lacks some of Forever's interface, so a few things differ:

- **Tracker.** Classic Era has no objective tracker for the Amp section to follow, so it starts at its own spot on the screen. Move it with `/amp unlock`.
- **Classic look.** The side tabs are drawn like the spellbook's, since Classic Era has no side tab template, and the thread list's group headers use a slightly different font.

### Uninstall

```bash
amp-wow uninstall
```

This removes the addon and its update folders, its settings in the game, the bridge service (the launch agent on macOS, the logon task on Windows), the bridge's saved Amp token and its files. Revoke the token in [Amp's settings](https://ampcode.com/settings/access-tokens) too: uninstalling can't do that for you. On macOS, also turn `node` off under Screen & System Audio Recording: uninstalling can't do that for you.

## Using it

- `/amp` opens or closes the window. You can also use the minimap button, the game menu (Esc), or hold both triggers and press Back on a controller.
- `/amp new` starts a thread, `/amp usage` opens the usage tab, `/amp settings` the settings.
- `/amp unlock` lets you drag the tracker section somewhere else; Settings → Reset tracker puts it back under your quests.
- A new thread starts in an orb for the project you pick, from a fresh checkout. Threads you started elsewhere, on any of your computers, show up on their own.
- Snoozes and archives go to Amp, so the Amp apps show them too. Settling is the game's own: a settled thread stays in Settled until it gets new work. An idle thread that nobody touched for 72 hours moves to Settled as Inactive, as in Amp's sidebar, unless it's pinned.
- Amp has no live feed for personal access tokens, so the bridge asks for your thread list every 3 seconds while a thread works or the window is open, every 10 seconds otherwise, and every 30 seconds while the game isn't running. Transcripts are read only for the open thread and busy ones, and Amp answers "unchanged" for a transcript nobody wrote to.

## Commands

```bash
amp-wow status         # what the bridge sees: Amp, the game, the screen link, the addon
amp-wow status --log   # the same, with recent log lines
amp-wow token          # give the bridge a new Amp token (--stdin to pipe one in)
amp-wow uninstall      # remove everything (see above)
```

## When something's wrong

1. Run `amp-wow status --log` and check each line.
2. In game, run `/amp selftest`. It checks each step between the game and Amp and says which one fails.
3. `/amp report` fills the Amp message box with diagnostics and attaches a screenshot of your game. Send it to an agent, or copy the text into an issue.

If the tracker says live updates are paused, do a `/reload`: the game allows a fixed number of updates per session (1,200 by default), which normally lasts many hours.

## How it works

Addons can't open network connections or read files, so the addon and the bridge talk through what the game does allow:

| Direction | How |
| --- | --- |
| Game → bridge | A small strip of coloured squares in the top-left corner for about a second after you do something. The bridge reads it with a screen capture (`grim` on Hyprland, KWin's D-Bus screenshot interface on KDE Plasma, `screencapture` on macOS, a copy of that corner of the screen on Windows). |
| Bridge → game | Load-on-demand "slot" addons. The game reads a slot's Lua from disk when it loads, so the bridge writes a fresh snapshot there first. |
| "New data" signal | Large silent sound files the bridge fills or empties. The game re-reads big sounds every time it plays them, so the addon knows when to load the next slot. |

The bridge talks to [Amp's External API](https://ampcode.com/api/v2/openapi.json) with your personal access token, and to the `amp` CLI for models, skills and usage. Details, measurements and design decisions are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

- **The strip is encrypted.** Streams and recordings show it, so every frame is encrypted and authenticated (ChaCha20 and HMAC-SHA-256) with a key only the bridge and your addon have. To anyone else it's noise, and the bridge ignores anything it can't authenticate.
- **Addon managers.** WowUp shows a single "Amp" entry. Leave the `AmpCode_S###` folders alone: the addon needs them.
- **Nothing else.** The addon never sends anything to Blizzard. The bridge doesn't read game memory or press keys for you; it reads pixels and writes files in the addon folder.

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request. Coding agents should start with [AGENTS.md](AGENTS.md).

## Where this comes from

[Ryan Hughes](https://github.com/ryanrhughes) created [t3code-wow](https://github.com/ryanrhughes/t3code-wow), "T3 Code for World of Warcraft", and released it on 8 November 2026. The idea, the design and nearly all of the engineering here are his and his contributors'. This fork was taken from t3code-wow's `main` at [`956f6d3`](https://github.com/ryanrhughes/t3code-wow/commit/956f6d3) on 21 December 2026. Its history keeps every upstream commit, so `git log` and `git blame` still show who wrote each line.

If this is useful to you, the credit goes to t3code-wow first. Problems with this fork belong here: [open an issue](https://github.com/kroucher/amp-wow/issues) and it will be triaged, or send a pull request. Contributors are welcome.

### What this fork keeps from t3code-wow

All of this is Ryan's and his contributors' work, carried over with only its names changed:

- The addon: the window, the quest tracker section, notices, the minimap button and game-menu entry, settings, and both the classic and modern looks.
- Full controller support, including the trigger chord that opens the window and the care taken not to break the game's action bars.
- The link between game and desktop, which works within what addons are allowed to do: the encrypted pixel strip, the load-on-demand slots, the rotating bells and the pacing that makes a session's updates last.
- Support for Omarchy, CachyOS with KDE Plasma, macOS, Windows and WoW Classic Era, with the installers and background services for each.
- Read-aloud, dictation, screenshots, snooze presets and typed snooze times, thread families, and the status, self-test and report tools.
- The headless WoW API stub and smoke test, the bridge's test suite, and the measurements of the game client in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### What this fork changes

- The bridge talks to Amp's External API with a personal access token, and to the `amp` CLI for models, skills and usage, instead of to T3 Code. That's `bridge/src/amp.js`, the token handling in `auth.js`, the usage reader in `usage.js`, and their tests.
- Controls that Amp's API can't drive yet (stop, approvals, changing a thread's model) are switched off with a note, and the worktree setting is gone.
- The names (`AmpCode`, `/amp`, `amp-wow`), the icons (Amp's logo), and the docs.

### t3code-wow's contributors

Besides Ryan Hughes, these people contributed to t3code-wow before this fork was taken, most commits first: danielz1z, Zdravko Curic, Chriar, Di Wu, Dumitru Buzulan, Mattias Geniar, Mike Olson, fitzforge, James (krispy-bacon-bits), zdenkolini, John Cummings, Kamil Muza, Cristian Simionescu, DEVLlN, Tim Basten and titus. Their profiles are on [t3code-wow's contributors page](https://github.com/ryanrhughes/t3code-wow/graphs/contributors).

### Earlier work t3code-wow built on

These credits come from t3code-wow:

- [wow-ai](https://github.com/chelinho139/wow-ai) and [wow-forever-codex](https://github.com/0xinuarashi/wow-forever-codex) measured how the Forever client loads files, plays sounds and handles the gamepad. The strip-and-slot approach builds on their work.
- [Bellular](https://www.youtube.com/@BellularGaming) ([@BellularGaming](https://x.com/BellularGaming)) gave the idea of making this an in-game addon instead of a desktop overlay.
- The modern design draws in [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), under the SIL Open Font License 1.1 (`addon/AmpCode/Media/fonts/OFL.txt`).

## License

[MIT](LICENSE). Copyright (c) 2026 Ryan Hughes. This fork keeps that copyright and license notice, as the MIT License requires. This fork is independent: Ryan Hughes and T3 Code haven't reviewed or endorsed it. This is a fan project, not affiliated with or endorsed by Blizzard Entertainment. World of Warcraft is a trademark of Blizzard Entertainment. The Amp logo in the addon's icons is Amp's, taken from its app icon. Use it at your own discretion.
