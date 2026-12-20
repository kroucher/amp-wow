# Contributing

Contributions are welcome. This is an early, experimental release, so bug reports from real use are just as valuable as code.

The supported setup is **Omarchy 4.5.0** and **World of Warcraft: Forever** under Proton, with a current **Amp** CLI. macOS with the native client and CachyOS with KDE Plasma are also supported, with less testing. Windows 10 and 11 with the native client is the newest setup and the least tested. Changes that make other setups work are welcome, as long as they don't break those.

## Issues

Open an issue for a bug you can reproduce, or for a specific idea. Keep it detailed but straightforward: say what happened, plainly, and leave out the essay.

For a bug, include:

- **Versions**: Omarchy (`omarchy-version`), macOS (`sw_vers`) or Windows (`winver`), Amp (`amp --version`), amp-wow (`amp-wow status`), and your controller if it's involved.
- **What you did, what you expected, what happened instead.** Steps to reproduce if you have them.
- **`amp-wow status --log`** output, and the text from `/amp report` in game.
- **A screenshot or short video** for anything you can see: a layout problem, a wrong state, a notice that didn't appear. It's often the fastest way to explain the problem.

One problem per issue. If you're not sure it's a bug, say so and describe what you saw.

## Pull requests

- **One problem per PR.** Small, focused changes get reviewed and merged faster.
- **Say what changes and why**, in plain terms. Link the issue if there is one.
- **Say how you verified it**: the tests you ran and what you checked in game, with what you saw. Mention anything you couldn't check. "Tests pass" alone isn't enough.
- **Show UI changes.** Anything you can see in game needs before and after screenshots, and a short recording when motion, timing, controller navigation or interaction is part of the change. Drag them into the PR description so GitHub hosts them; never commit screenshots or recordings to the repo. If nothing visible changes, one line saying why is enough.
- **Commits** should be atomic, with short messages that describe the change.
- AI-assisted contributions are fine. You're responsible for having read, run and checked the result, the same as any other change.

## Development

```bash
git clone https://github.com/kroucher/amp-wow
cd amp-wow
./install.sh                 # installs the addon and the bridge from your checkout
```

On Windows, run `powershell -ExecutionPolicy Bypass -File install.ps1` in the clone instead of `./install.sh`.

After editing, run `./install.sh` from your checkout, then `/reload` in game. It copies your checkout over the installed copy, puts the addon into the game and restarts the bridge. (`amp-wow sync` only re-copies the *installed* addon, so it won't pick up your edits.) New files inside the addon load on `/reload`; new addon folders (such as live-update slots) need a full game restart.

Tests:

```bash
cd bridge && npm test                                        # bridge, protocol, crypto, Lua/Node agreement
node tools/snapshot.mjs /tmp/ampsnap.lua                      # a real snapshot of your Amp threads (needs `amp-wow token`)
node tools/snapshot.mjs /tmp/ampsnap.lua --demo               # or made-up threads, with no token
lua5.1 tools/smoke.lua addon/AmpCode /tmp/ampsnap.lua "$(cat /tmp/ampsnap.view)"   # drive the addon headlessly
luajit tools/smoke.lua addon/AmpCode /tmp/ampsnap.lua "$(cat /tmp/ampsnap.view)"   # same, with signed bit ops
AMP_STUB_FLAVOR=classic_era lua5.1 tools/smoke.lua addon/AmpCode /tmp/ampsnap.lua "$(cat /tmp/ampsnap.view)"   # as WoW Classic Era, without Forever's newer templates, events and fonts
```

On macOS, Homebrew doesn't package Lua 5.1: `brew install luajit` covers the LuaJIT runs, and the `lua5.1` ones need Lua 5.1 built from source.

On Windows, `npm test` skips the tests that need `lua5.1` when it isn't installed, and says so. It registers a logon task under a throwaway name for about 15 seconds and removes it again. Two tests draw a small window on the real screen, one to read a strip off it and one that stops responding for 8 seconds. They only run when you say where the window goes: `$env:AMPWOW_SCREEN_TEST = '100,100'; npm test` in PowerShell.

`tools/wowstub.lua` stands in for the WoW API. Its widget methods come from the client's own API documentation, so calling a method that doesn't exist fails in tests the way it would in game.

Before changing how the addon and bridge talk, read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [AGENTS.md](AGENTS.md): several things that look like workarounds are deliberate, measured limits of the game client.

## Style

- Lua: tabs. JavaScript: two spaces, ES modules, no dependencies beyond Node itself.
- Text people see (in game, in the CLI, in docs) is plain and specific: say what happened and what to do, without jargon.

## Security

If you find a security problem, such as a way to send commands to someone's agents or read what they're sending, please report it privately through [GitHub's security advisories](https://github.com/kroucher/amp-wow/security/advisories/new) rather than a public issue.
