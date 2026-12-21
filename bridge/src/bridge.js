// The bridge: watches the addon's pixel strip, keeps the game's live-update slots
// fed with a snapshot of the player's Amp threads, and runs the addon's commands
// against Amp.
//
// Protocol (see docs/ARCHITECTURE.md):
//   game -> bridge   pixel frame: records split by RS, fields by US
//       H  proto session ui slot sig gen flags view version     (always first)
//       C  id verb args...                                      (pending commands)
//   bridge -> game   AmpCode_Inbox = { gen, nextSig, ack = { ui, seq }, threads, view, ... }
//                    written into the next slots the addon will load, then signal
//                    `nextSig - 1` is raised so the addon loads exactly one slot.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RS, US } from './codec.js';
import { StripCapture } from './capture.js';
import { SlotBank, replaceFile, FileInUse } from './slots.js';
import { AmpClient, threadStatus, isUnread, isRunning, belongsToParent, activityLabel, runSummary } from './amp.js';
import { threadFamily } from './family.js';
import { tokenProvider, findAmpCli } from './auth.js';
import { snoozeChoices, snoozedUntil, parseCustomSnooze, describeWhen } from './snooze.js';
import { Voice } from './voice.js';
import { AmpUsage } from './usage.js';
import { findWowProcess, processKey, flavorOf, FLAVORS } from './wow.js';
import { markdownToWow, markdownToSpeech, firstLine, escapeWow } from './format.js';
import { loadOrCreateKey, deriveKeys, open as openSealed, ENCRYPTED_VERSION } from './strip-crypto.js';

export const VERSION = '0.8.0';
export const STATE_DIR = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'amp-wow');

const sec = (ms) => (Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined);
const secOf = (iso) => (iso ? sec(Date.parse(iso)) : undefined);

// A short, stable hash of one part of a snapshot. The addon reports the ones it holds
// in its hello, and a publish leaves out a part whose hash hasn't changed since.
const fingerprint = (value) => createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 16);

// The parts a publish may leave out while the addon holds them, in the order its hello
// reports their hashes (fields 13 to 15). `letter` names the part in `x` and `same`.
// The addon's Store.PARTS lists the same parts in the same order.
const PARTS = [
  { field: 'projects', letter: 'p' },
  { field: 'view', letter: 'v' },
  { field: 'fam', letter: 'f' },
];

const ACTIVE = new Set(['working', 'input']);
const SPEECH_VERBS = new Set(['speak', 'say', 'hush']);
const ORDER = { input: 0, working: 1, failed: 2, open: 3, snoozed: 4, settled: 5 };

// What Amp's API can't do yet, so the game hides or explains those controls instead
// of offering buttons that fail: stop a run, change a thread's model after it started,
// approve a tool call, start a thread in a worktree (orbs start from a fresh checkout).
const CANT = { stop: true, model: true, approve: true, worktree: true };

// The question or approval the agent waits on, for the game.
export function pendingRequest(transcript) {
  const p = transcript?.pending;
  if (!p) return null;
  if (p.kind === 'question') {
    return {
      id: p.id,
      kind: 'question',
      questions: p.questions.map((q) => ({
        id: q.id,
        h: '',
        q: escapeWow(q.question),
        custom: q.custom || undefined,
        opts: q.options.map((o) => ({ l: escapeWow(o.label), d: o.description ? escapeWow(o.description) : undefined, v: o.label })),
      })),
    };
  }
  // Approved in the Amp app (`ext`): the API can't approve a tool call.
  return { id: p.id, kind: 'approval', what: p.what, detail: escapeWow(String(p.detail).slice(0, 1200)), ext: true };
}

function lastAssistantText(transcript) {
  return transcript?.messages.findLast((m) => m.role === 'assistant')?.text || null;
}

function threadRow(t, s, tr) {
  let label;
  if (s === 'working') label = activityLabel(tr) || 'Working';
  else if (s === 'input') label = t.asking ? 'Needs your answer' : 'Needs your approval';
  else if (s === 'failed') label = 'Stopped on an error';
  else if (s === 'snoozed') label = 'Snoozed';
  else if (s === 'settled') label = t.settled ? 'Settled' : 'Inactive';
  else label = (tr?.status && !isRunning(t)) ? tr.status : 'Finished';
  const running = isRunning(t);
  const last = tr && !running && !ACTIVE.has(s) && s !== 'settled' && s !== 'snoozed' ? lastAssistantText(tr) : null;
  return {
    id: t.id,
    title: escapeWow(t.title || 'Untitled'),
    p: t.projectId,
    s,
    l: escapeWow(label),
    // A running thread's update time changes with every tool call but isn't shown
    // (the game shows elapsed time), so leave it out to avoid pointless publishes.
    u: running ? undefined : secOf(t.updatedAt),
    // When the turn started: the agent state's time, as it last changed.
    st: running || s === 'input' ? secOf(tr?.turnStart || t.stateAt) : undefined,
    un: s !== 'settled' && s !== 'snoozed' && isUnread(t) ? true : undefined,
    // When a snoozed thread comes back (none for one that waits to be needed or woken).
    w: s === 'snoozed' && t.snoozedUntil !== Infinity ? sec(t.snoozedUntil) : undefined,
    env: t.env ? escapeWow(t.env) : undefined,
    last: last ? escapeWow(firstLine(last, 160)) : undefined,
  };
}

function oneLine(text, max = 70) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '…' : flat;
}

const MAX_COMMANDS = 200;
const MAX_DESCRIPTION = 60;

// What the game suggests when the player types "$" in the message box: the skills Amp
// offers, each once, in its order. Amp loads a skill when a message names it, so "$name"
// anywhere in a message works.
export function commandList(skills) {
  const out = [];
  const seen = new Set();
  for (const s of skills || []) {
    const name = typeof s?.name === 'string' ? s.name.trim() : '';
    if (!name || /\s/.test(name) || seen.has(name.toLowerCase()) || out.length >= MAX_COMMANDS) continue;
    seen.add(name.toLowerCase());
    const entry = { t: escapeWow('$' + name) };
    const d = oneLine(s.description, MAX_DESCRIPTION);
    if (d) entry.d = escapeWow(d);
    out.push(entry);
  }
  return out;
}

// How the game names a model: provider and model id, joined by a tab (neither contains one).
export function modelKey(instanceId, model) {
  return `${instanceId}\t${model}`;
}

export function parseFrame(payload) {
  const records = payload.toString('utf8').split(RS).map((r) => r.split(US));
  const out = { hello: null, commands: [] };
  for (const f of records) {
    if (f[0] === 'H' && !out.hello) {
      out.hello = {
        proto: Number(f[1]),
        session: f[2] || '',
        ui: f[3] || '',
        slot: Number(f[4]) || 1,
        sig: Number(f[5]) || 1,
        gen: Number(f[6]) || 0,
        flags: f[7] || '',
        view: f[8] || '',
        version: f[9] || '',
        slots: Number(f[10]) || 0,
        models: f[11] || '',
        // What the addon already holds: the thread list, and each of the PARTS, which
        // a publish leaves out when they haven't changed since.
        list: f[12] || '',
        hashes: Object.fromEntries(PARTS.map((p, i) => [p.field, f[13 + i] || ''])),
      };
    } else if (f[0] === 'C') {
      out.commands.push({ id: Number(f[1]), verb: f[2], args: f.slice(3) });
    }
  }
  return out;
}

// The first line of an error, short enough for the game's error line.
export function friendlyError(message) {
  return String(message || 'failed').split('\n')[0].slice(0, 200);
}
export class Bridge {
  constructor({ addonsDir, config = {}, log = console.log, stateDir = STATE_DIR }) {
    this.addonsDir = addonsDir;
    this.config = config;
    this.log = (...a) => {
      const line = `[${new Date().toISOString().slice(11, 19)}] ${a.join(' ')}`;
      this.logs.push(line);
      if (this.logs.length > 200) this.logs.shift();
      log(line);
    };
    this.logs = [];
    this.flavor = flavorOf(config.wowDir || path.dirname(path.dirname(addonsDir)));
    this.bank = new SlotBank(addonsDir, { slots: config.slots || 1200, interface: FLAVORS[this.flavor]?.interface });
    const installed = this.bank.installedSlotCount();
    if (installed > 0) this.bank.slots = installed;
    this.capture = new StripCapture({ log: this.log, backend: config.capture?.backend || 'auto', region: config.capture?.region || null });
    this.voice = new Voice({ ttsCommand: config.tts?.command || null, rate: config.tts?.rate || 0, log: this.log, onSpeaking: () => this.onSpeaking() });
    this.stateDir = stateDir;
    this.stateFile = path.join(stateDir, 'state.json');
    this.statusFile = path.join(stateDir, 'status.json');
    this.persist = this.loadState();
    // Every thread the player's account has, on any machine: Amp lists them all.
    this.cli = config.ampCli || findAmpCli();
    this.amp = new AmpClient({ tokenProvider: tokenProvider(), baseUrl: config.ampUrl || process.env.AMP_URL || undefined, log: this.log, marks: this.persist.marks, cli: this.cli });
    // Keys for the encrypted strip; the addon gets them in every snapshot.
    this.stripKeys = deriveKeys(loadOrCreateKey(stateDir));
    this.rejected = { forged: 0, plainCommands: 0, loggedAt: 0 };
    this.client = null; // what we know about the addon
    this.proc = null;
    this.views = new Map(); // threadId -> { projection, fetchedAt, inflight, again }
    this.results = [];
    this.usage = new AmpUsage({ cli: this.cli, log: this.log, onChange: () => this.markDirty('minor') });
    this.shots = new Map(); // thread key (or 'new') -> screenshots waiting for the next message
    this.lastPublishAt = 0;
    this.lastGen = this.persist.gen || 0;
    this.lastDigest = null;
    this.dirty = { important: false, minor: false, view: false };
    this.publishTimer = null;
    this.stopped = false;
    this.captureState = 'starting';
    this.prevStatus = new Map();
  }

  loadState() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      return { processKey: null, sigCounter: 1, raised: [], handled: {}, slotGuess: 1, gen: 0 };
    }
  }

  saveState() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      if (!this.saveStateNow()) this.saveState();
    }, 250);
  }

  saveStateNow() {
    clearTimeout(this.saveTimer);
    fs.mkdirSync(this.stateDir, { recursive: true });
    return replaceFile(this.stateFile, JSON.stringify(this.persist));
  }

  // ---------------------------------------------------------------------------

  async start() {
    this.log(`amp-wow bridge ${VERSION}; addons: ${this.addonsDir}; slots: ${this.bank.slots}`);
    try {
      this.bank.prepareBells();
    } catch (err) {
      this.log(`couldn't prepare the update bells: ${err.message}`);
    }
    const v = this.voice.describe();
    this.log(`speech: ${v.tts || 'none'}; dictation: ${v.dictation || 'none'}; capture: ${this.capture.resolveBackend()}`);
    this.log(`Amp: ${this.amp.baseUrl}; amp CLI: ${this.cli || 'not found (no model list or usage)'}`);
    this.wireAmp();
    this.amp.setPace('idle');
    this.amp.start();
    await this.checkProcess();
    if (this.stopped) return; // stopped while the first process check ran
    this.procTimer = setInterval(() => this.checkProcess(), 4000);
    this.statusTimer = setInterval(() => this.writeStatus(), 3000);
    this.usage.refresh(true);
    this.usageTimer = setInterval(() => this.proc && this.usage.refresh(), 60000);
    this.capture.prepare();
    this.captureLoop();
  }

  wireAmp() {
    this.amp.on('state', (s, e) => {
      this.log(`Amp: ${s}${e ? ` (${e})` : ''}`);
      this.markDirty('important');
    });
    this.amp.on('change', (ev) => this.onAmpChange(ev));
    // The model list arrived or changed.
    this.amp.on('config', () => this.markDirty('minor'));
    // Snoozes and settling the API doesn't keep: saved with the bridge's state.
    this.amp.on('marks', (marks) => {
      this.persist.marks = marks;
      this.saveState();
    });
  }

  // Poll Amp as fast as the player needs: quickly while the window is open, slowly
  // while the game runs with it closed, and rarely without a game.
  updatePace() {
    this.amp.setPace(!this.proc ? 'idle' : this.client?.flags.includes('o') ? 'fast' : 'normal');
  }

  stop() {
    this.stopped = true;
    clearInterval(this.procTimer);
    clearInterval(this.statusTimer);
    clearInterval(this.usageTimer);
    clearTimeout(this.publishTimer);
    clearTimeout(this.wakeTimer);
    this.amp.stop();
    this.voice.hush();
    this.saveStateNow();
  }

  checkProcess() {
    this.checkInFlight ??= findWowProcess(this.flavor)
      .then((proc) => this.onProcess(proc))
      .finally(() => {
        this.checkInFlight = null;
      });
    return this.checkInFlight;
  }

  onProcess(proc) {
    if (this.stopped) return;
    const key = processKey(proc);
    const was = this.proc;
    this.proc = proc;
    this.updatePace();
    if (key && key !== this.persist.processKey) {
      // A new client process: its sound cache is empty, so every signal file is
      // reusable. Reset them and start counting again.
      this.log(`WoW client started (pid ${proc.pid}); resetting live-update signals`);
      if (!this.bank.resetSignals()) return;
      this.persist.processKey = key;
      this.persist.sigCounter = 1;
      this.persist.raised = [];
      this.persist.slotGuess = 1;
      this.client = null;
      this.saveState();
      this.publishNow('client start');
    } else if (!proc && was) {
      this.log('WoW client exited');
      this.client = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Capture loop

  async captureLoop() {
    while (!this.stopped) {
      let delay = 400;
      if (!this.proc) {
        this.captureState = 'no-client';
        delay = 2000;
      } else {
        const res = await this.capture.poll(this.proc.pid);
        if (res.status === 'frame') {
          this.captureState = 'ok';
          this.onFrame(res.frame);
          delay = 150;
        } else {
          this.captureState = res.status === 'empty' ? (this.client ? 'idle' : 'waiting') : res.status;
          if (res.status === 'error' && this.capture.stats.captures % 50 === 1) this.log(`capture: ${res.error}`);
          if (res.status === 'hidden' || res.status === 'no-window') delay = 2000;
          if (Date.now() - this.capture.lastSeenAt < 4000) delay = 150;
          else if (this.client?.flags.includes('o') && res.status === 'empty') delay = 200;
          // Window closed: nothing urgent, and each poll is a new screencapture
          // process (plus a window lookup), so take it easy.
          else if (this.client && res.status === 'empty') delay = 1500;
        }
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  onFrame(frame) {
    // Encrypted frames must authenticate. A plaintext frame is only a bare hello from
    // an addon that doesn't have our keys yet; we answer it (the snapshot carries the
    // keys) but never run commands from it.
    let payload = frame.payload;
    const sealed = frame.version === ENCRYPTED_VERSION;
    if (sealed) {
      payload = openSealed(this.stripKeys, frame.seq, frame.payload);
      if (!payload) {
        this.rejected.forged++;
        this.noteRejected('ignored a strip frame that failed authentication (an old key? the addon fetches the current one)');
        return;
      }
    }
    const { hello, commands } = parseFrame(payload);
    if (!hello || hello.proto !== 1) return;
    if (!sealed && commands.length) {
      this.rejected.plainCommands += commands.length;
      this.noteRejected(`ignored ${commands.length} unencrypted command(s); the addon resends them once it has the keys`);
    }
    let c = this.client;
    if (!c || c.ui !== hello.ui || c.session !== hello.session) {
      this.log(`addon connected (ui ${hello.ui}, slot ${hello.slot}, signal ${hello.sig}, addon ${hello.version})`);
      c = this.client = { session: hello.session, ui: hello.ui, ackedSeq: -1, flags: '', view: '', hashes: {} };
      // The commands it sent before reached this bridge or one that has stopped since,
      // so as far as speech goes they are over. Without this, a speaker left red by a
      // bridge that restarted while reading would wait for a command that never runs.
      c.speechCmd = this.persist.handled[hello.session];
      c.slotNext = hello.slot;
      this.persist.sigCounter = Math.max(this.persist.sigCounter, hello.sig);
      this.markDirty('important');
    } else if (hello.gen >= this.lastGen) {
      // The addon has applied our latest publish, so its pointers are authoritative.
      c.slotNext = hello.slot;
      if (hello.sig > this.persist.sigCounter) this.persist.sigCounter = hello.sig;
    }
    c.encrypted = sealed;
    if (c.flags !== hello.flags) {
      const wasQuiet = c.flags.includes('q');
      const opened = !c.flags.includes('o') && hello.flags.includes('o');
      c.flags = hello.flags;
      this.updatePace();
      // A reading that ended while the window was closed: its speaker is still red.
      this.markDirty(opened && this.sentSpeaking && !this.voice.speaking ? 'important' : 'minor');
      // Out of combat / a quiet instance: read the held announcement now.
      if (wasQuiet && !c.flags.includes('q') && this.deferredAnnounce) {
        const { thread, status } = this.deferredAnnounce;
        this.deferredAnnounce = null;
        this.announce(thread, status);
      }
    }
    if (hello.slots) c.slotCount = hello.slots;
    if (c.view !== hello.view) {
      c.view = hello.view;
      if (c.view) this.refreshView(c.view, true);
      this.markDirty('view');
    }
    c.seq = frame.seq;
    c.pollSig = hello.sig;
    // Where the addon really is: it hasn't loaded past this slot yet.
    c.confirmedSlot = hello.slot;
    c.confirmedAt = Date.now();
    this.persist.confirmedSlot = hello.slot;
    c.version = hello.version;
    // Which model list the addon holds; it's only sent again when this differs.
    c.modelsHash = hello.models;
    // What it holds of the parts a publish may leave out. Only trust a hello that has
    // applied our latest publish: that's the one point where it can't have moved on
    // since it spoke. The strip stays on screen and is decoded again on every poll, so
    // this is also what keeps a pre-publish hello from re-arming what `publishNow`
    // cleared.
    // An unencrypted hello is only a bare hello: nothing in it is trusted.
    if (!sealed) c.hashes = {};
    else if (hello.gen >= this.lastGen) {
      c.hashes = { list: hello.list, ...hello.hashes };
    }
    c.lastSeen = Date.now();
    this.persist.slotGuess = c.slotNext;

    const handled = this.persist.handled[c.session] || 0;
    const fresh = (sealed ? commands : []).filter((cmd) => cmd.id > handled).sort((a, b) => a.id - b.id);
    if (fresh.length) {
      this.persist.handled[c.session] = fresh.at(-1).id;
      this.saveState();
      for (const cmd of fresh) this.runCommand(cmd);
    }
    if (c.ackedSeq !== frame.seq) this.schedulePublish();
  }

  noteRejected(msg) {
    if (Date.now() - this.rejected.loggedAt < 30000) return;
    this.rejected.loggedAt = Date.now();
    this.log(msg);
  }

  // ---------------------------------------------------------------------------
  // Commands from the game

  async runCommand(cmd) {
    const [a0, a1, a2] = cmd.args;
    this.log(`command ${cmd.id}: ${cmd.verb} ${cmd.verb === 'send' || cmd.verb === 'new' ? a0 : cmd.args.join(' ').slice(0, 80)}`);
    // Commands run side by side, and `speak` waits for the reply's text: a stop or another
    // read that arrives meanwhile is the player's latest word, so that text isn't read.
    if (SPEECH_VERBS.has(cmd.verb)) this.latestSpeech = cmd;
    let ok = true;
    let msg = null;
    try {
      switch (cmd.verb) {
        case 'send': {
          const attachments = await this.takeShots(a0);
          await this.amp.sendMessage(a0, a1, a2 || 'auto', attachments);
          msg = attachments.length ? `Sent with ${attachments.length} screenshot${attachments.length === 1 ? '' : 's'}` : 'Sent';
          break;
        }
        case 'shot': {
          const key = a0 || 'new';
          const image = await this.capture.screenshot(this.proc?.pid);
          const list = this.shots.get(key) || [];
          list.push(image);
          this.shots.set(key, list.slice(-4));
          msg = `Screenshot attached (${Math.round(image.data.length / 1024)} KB)`;
          break;
        }
        case 'unshot':
          this.shots.delete(a0 || 'new');
          ok = null;
          break;
        case 'new': {
          // new <project> <text> [<provider> <model> [<effort>]] [<worktree>]; the model
          // is empty when only the reasoning level was picked. Amp starts the thread in
          // an orb for the project, from a fresh checkout, so a worktree adds nothing.
          const attachments = await this.takeShots('new');
          const [, , instanceId, model, effort] = cmd.args;
          const opts = {};
          if (instanceId && model) opts.model = { instanceId, model };
          if (effort) opts.effort = effort;
          const res = await this.amp.launchThread(a0, a1, attachments, opts);
          msg = 'Thread started in an orb';
          if (res?.threadId) this.results.push({ id: cmd.id, ok: true, open: res.threadId });
          break;
        }
        case 'model':
          this.amp.setModel();
          break;
        case 'stop':
          this.amp.interrupt();
          break;
        case 'settle':
          await this.amp.settle(a0);
          break;
        case 'unsettle':
          await this.amp.unsettle(a0);
          break;
        case 'snooze': {
          // a1 names one of the snooze presets; the time is worked out here, on the
          // desktop's clock, at the moment the player picked it.
          if (a1 === 'custom') {
            // A time the player typed, read on the desktop's clock.
            const until = parseCustomSnooze(a2);
            if (!until) throw new Error("Couldn't read that as a time ahead. Try 45m, 3h, 5pm or tomorrow 9am.");
            await this.amp.snooze(a0, { until });
            msg = `Snoozed until ${describeWhen(until)}`;
            break;
          }
          const choice = snoozeChoices(this.snoozePresets()).find((c) => c.id === a1);
          if (!choice) throw new Error('That snooze time has passed. Pick another.');
          await this.amp.snooze(a0, choice.until ? { until: choice.until } : { kind: choice.kind });
          msg = `Snoozed: ${choice.label.charAt(0).toLowerCase() + choice.label.slice(1)}`;
          break;
        }
        case 'unsnooze':
          await this.amp.unsnooze(a0);
          break;
        case 'archive':
          await this.amp.archive(a0);
          break;
        case 'read':
          await this.amp.visit(a0);
          ok = null; // silent
          break;
        case 'approve':
          this.amp.respondApproval();
          break;
        case 'answer': {
          const answers = {};
          for (let i = 2; i + 1 < cmd.args.length; i += 2) {
            const qid = cmd.args[i];
            const value = cmd.args[i + 1];
            if (answers[qid] === undefined) answers[qid] = value;
            else answers[qid] = [].concat(answers[qid], value);
          }
          await this.amp.respondAnswers(a0, a1, answers);
          break;
        }
        case 'speak': {
          const text = await this.speechFor(a0, a1);
          ok = null;
          if (this.latestSpeech !== cmd) break;
          if (!text) throw new Error('nothing to read');
          if (!this.voice.speak(text)) throw new Error('no text-to-speech engine on this system');
          break;
        }
        case 'say':
          if (!this.voice.speak(a0)) throw new Error('no text-to-speech engine on this system');
          ok = null;
          break;
        case 'hush':
          this.voice.hush();
          ok = null;
          break;
        case 'dictate':
          this.dictate(a0 || 'start');
          ok = null;
          break;
        case 'ping':
          ok = null;
          break;
        default:
          throw new Error(`unknown command ${cmd.verb}`);
      }
    } catch (err) {
      ok = false;
      msg = friendlyError(err.message);
      this.log(`command ${cmd.id} failed: ${err.message}`);
    }
    // Until a snapshot says it acted on the addon's latest speech command, the
    // addon's speaker button goes by what the player clicked, not by `speech`.
    if (SPEECH_VERBS.has(cmd.verb) && this.client) this.client.speechCmd = Math.max(this.client.speechCmd || 0, cmd.id);
    if (ok !== null) this.results.push({ id: cmd.id, ok, msg: msg ? escapeWow(msg) : undefined });
    if (this.results.length > 12) this.results.splice(0, this.results.length - 12);
    this.markDirty('important');
  }

  // A reading's start sends nothing: a command's reading goes out with the update for
  // that command, and an announcement's with the next update. Its end only matters to
  // the speaker button in the window once the addon was told it started, so then it
  // goes out like a status change while the window is open. Otherwise nothing is sent
  // for it: each update is built when it goes, so the next one says the reading ended,
  // and opening the window sends one if the speaker would still be red.
  onSpeaking(on) {
    if (on || this.stopped) return;
    if (this.sentSpeaking && this.client?.flags.includes('o')) this.markDirty('important');
  }

  // Dictation state travels to the addon in the snapshot (`dict`): listening,
  // transcribing, then done with the text, which the addon types into its box.
  setDictation(state, text, err) {
    this.dictation = { n: Math.max(Date.now(), (this.dictation?.n || 0) + 1), state, text: text || undefined, err: err ? escapeWow(err) : undefined };
    this.urgent = true; // the player is waiting on this: skip the usual pacing
    this.markDirty('important');
  }

  dictate(action) {
    const v = this.voice;
    const viaOmarchy = v.canOmarchyDictate();
    if (!viaOmarchy && !v.canTranscribe()) {
      throw new Error(v.dictationHint());
    }
    if (action === 'start') {
      if (viaOmarchy) v.startOmarchy();
      else v.startRecording();
      this.setDictation('listening');
      return;
    }
    if (action === 'cancel') {
      if (viaOmarchy) v.cancelOmarchy();
      else v.cancelRecording();
      this.setDictation('cancelled');
      return;
    }
    if (viaOmarchy ? !v.omarchy : !v.recording) return;
    this.setDictation('transcribing');
    const started = Date.now();
    (viaOmarchy ? v.stopOmarchy() : v.stopAndTranscribe())
      .then((text) => {
        this.log(`dictation (${Date.now() - started} ms): ${text ? `"${text.slice(0, 80)}"` : '(nothing heard)'}`);
        this.setDictation(text ? 'done' : 'empty', text.replace(/\|/g, '/'));
      })
      .catch((err) => {
        this.log(`dictation failed: ${err.message}`);
        this.setDictation('error', null, err.message);
      });
  }

  // Upload the screenshots held for `key` and return them as message attachments.
  async takeShots(key) {
    const list = this.shots.get(key);
    if (!list?.length) return [];
    this.shots.delete(key);
    const out = [];
    for (const img of list) out.push(await this.amp.uploadImage(img.data, img.name, img.mime));
    return out;
  }

  async speechFor(threadId, which) {
    const t = this.amp.threads.get(threadId);
    const tr = await this.transcript(threadId);
    let text = lastAssistantText(tr);
    if (which && which !== 'last') {
      const m = tr?.messages[Number(which) - 1];
      if (m) text = m.text;
    }
    if (!text) return null;
    return (t?.title ? `${t.title}. ` : '') + markdownToSpeech(text);
  }

  // ---------------------------------------------------------------------------
  // Thread detail

  async transcript(threadId) {
    const v = this.views.get(threadId);
    if (v?.transcript && Date.now() - v.fetchedAt < 1500) return v.transcript;
    await this.refreshView(threadId, true);
    return this.views.get(threadId)?.transcript;
  }

  refreshView(threadId, force = false) {
    let v = this.views.get(threadId);
    if (!v) {
      v = { transcript: null, fetchedAt: 0, inflight: null, again: false };
      this.views.set(threadId, v);
    }
    const minGap = threadId === this.client?.view ? 1200 : 5000;
    if (v.inflight) {
      v.again = true;
      return v.inflight;
    }
    const wait = force ? 0 : Math.max(0, minGap - (Date.now() - v.fetchedAt));
    v.inflight = new Promise((r) => setTimeout(r, wait))
      .then(() => this.amp.threadProjection(threadId))
      .then((tr) => {
        const prevLabel = activityLabel(v.transcript);
        const prevContent = v.contentKey;
        v.transcript = tr;
        v.fetchedAt = Date.now();
        // Messages and questions are worth a quick update; a new activity label alone
        // ("Thinking" -> "Running ls") can wait for the slower pace.
        const last = tr.messages.at(-1);
        v.contentKey = [tr.messages.length, last?.text?.length, last?.streaming, tr.pending?.id].join('|');
        if (threadId === this.client?.view) this.markDirty(v.contentKey !== prevContent ? 'view' : 'minor');
        else if (activityLabel(tr) !== prevLabel) this.markDirty('minor');
      })
      .catch((err) => this.log(`thread ${threadId.slice(0, 10)}: ${err.message}`))
      .finally(() => {
        v.inflight = null;
        if (v.again) {
          v.again = false;
          this.refreshView(threadId);
        }
      });
    // Forget details of threads nobody looks at.
    if (this.views.size > 24) {
      for (const [id] of this.views) {
        if (id !== this.client?.view && this.views.size > 16) this.views.delete(id);
      }
    }
    return v.inflight;
  }

  onAmpChange(ev) {
    if (ev.kind === 'thread') {
      const t = ev.thread;
      const status = this.statusOf(t);
      const before = ev.prev ? this.statusOf(ev.prev) : this.prevStatus.get(t.id);
      this.prevStatus.set(t.id, status);
      // The open thread and every busy one keep their transcripts fresh; a thread that
      // just stopped is read once more, for its last reply or the question it asked.
      if (t.id === this.client?.view || ACTIVE.has(status) || before !== status) this.refreshView(t.id);
      if (before !== status) {
        this.markDirty('important');
        if (this.underParent(t)) return; // no announcements for sub-threads
        // A snoozed thread stays quiet: the player asked not to hear about it yet.
        if (status === 'snoozed') return;
        if (before === 'working' && status !== 'working' && status !== 'input') this.announce(t, status);
        else if (status === 'input' && before !== 'input') this.announce(t, status);
      } else {
        this.markDirty('minor');
      }
    } else {
      if (ev.kind === 'snapshot') {
        for (const t of this.amp.threads.values()) {
          this.prevStatus.set(t.id, this.statusOf(t));
          if (ACTIVE.has(threadStatus(t))) this.refreshView(t.id);
        }
      }
      this.markDirty('important');
    }
  }

  // Read finished replies aloud when the player asked for it (flag "r").
  async announce(thread, status) {
    if (!this.client?.flags.includes('r')) return;
    if (this.client.flags.includes('q')) {
      this.deferredAnnounce = { thread, status };
      return;
    }
    try {
      const tr = await this.transcript(thread.id);
      if (status === 'input') {
        const p = pendingRequest(tr);
        const q = p?.kind === 'question' ? p.questions[0]?.q : p?.what;
        this.voice.speak(`${thread.title} needs your input. ${q ? markdownToSpeech(q.replace(/\|\|/g, '|')) : ''}`);
      } else {
        const text = lastAssistantText(tr);
        this.voice.speak(`${thread.title} ${status === 'failed' ? 'stopped on an error' : 'finished'}. ${text ? markdownToSpeech(text, { maxChars: 600 }) : ''}`);
      }
    } catch (err) {
      this.log(`announce: ${err.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Snapshot

  snoozePresets() {
    return this.config.snoozePresets;
  }

  // A snooze ends by the clock, and a thread goes inactive by the clock, with or
  // without a change from Amp, so wake up then and publish the thread's new place.
  scheduleWake() {
    clearTimeout(this.wakeTimer);
    if (this.stopped) return;
    const now = Date.now();
    let next = 0;
    for (const t of this.amp.threads.values()) {
      const until = snoozedUntil(t, now);
      if (until && until !== Infinity && (!next || until < next)) next = until;
    }
    if (!next) return;
    this.wakeTimer = setTimeout(() => {
      this.amp.rebuild();
      this.markDirty('important');
    }, Math.min(next - now + 1000, 0x7fffffff));
    this.wakeTimer.unref?.();
  }

  buildSnapshot() {
    const amp = this.amp;
    this.scheduleWake();
    const projects = [];
    const usedProjects = new Set();
    let threads = [...amp.threads.values()]
      .map((t) => ({ t, s: this.statusOf(t) }))
      // Sub-threads only while they're busy, like Amp's own sidebar.
      .filter(({ t, s }) => s !== 'archived' && (!this.underParent(t) || ACTIVE.has(s)));
    // Pinned threads first in their group, as Amp's sidebar keeps them on top.
    threads.sort((a, b) => ORDER[a.s] - ORDER[b.s] || (b.t.pinned ? 1 : 0) - (a.t.pinned ? 1 : 0) || Date.parse(b.t.updatedAt) - Date.parse(a.t.updatedAt));
    let settled = 0;
    threads = threads.filter(({ s }) => s !== 'settled' || ++settled <= 30).slice(0, 90);
    const listed = new Set(threads.map(({ t }) => t.id));
    const list = threads.map(({ t, s }) => {
      usedProjects.add(t.projectId);
      const row = threadRow(t, s, this.views.get(t.id)?.transcript);
      // Only let the game hide work the player can still open through its main thread.
      if (this.underParent(t) && listed.has(t._from?.key)) row.sa = true;
      return row;
    });
    const dm = amp.defaultModel();
    for (const p of amp.projects.values()) {
      projects.push({
        id: p.id,
        name: escapeWow(p.name),
        act: usedProjects.has(p.id) || undefined,
        // The model a new thread here gets unless the player picks one.
        dm: dm ? modelKey(dm.instanceId, dm.model) : undefined,
        de: dm?.effort,
      });
    }
    projects.sort((a, b) => (b.act ? 1 : 0) - (a.act ? 1 : 0) || (a.id === 'none') - (b.id === 'none') || a.name.localeCompare(b.name));

    let view;
    const viewId = this.client?.view;
    if (viewId) {
      const v = this.views.get(viewId);
      const t = amp.threads.get(viewId);
      if (v?.transcript) {
        const tr = v.transcript;
        const msgs = tr.messages.filter((m) => m.text?.trim());
        let budget = 60000;
        const out = [];
        for (let i = msgs.length - 1; i >= 0 && out.length < 40; i--) {
          const m = msgs[i];
          const text = markdownToWow(m.text, { maxChars: m.role === 'assistant' ? 4000 : 1500 });
          budget -= text.length;
          if (budget < 0 && out.length > 0) break;
          out.unshift({ r: m.role === 'user' ? 'u' : 'a', t: text, at: secOf(m.createdAt), live: m.streaming || undefined, n: i + 1 });
        }
        const s = t ? this.statusOf(t) : null;
        const sum = runSummary(tr, { working: s === 'working' });
        view = {
          id: viewId,
          msgs: out,
          more: msgs.length > out.length || undefined,
          pending: pendingRequest(tr) || undefined,
          act: s === 'working' ? escapeWow(activityLabel(tr) || 'Working') : undefined,
          err: s === 'failed' ? escapeWow(String(tr.error || 'The turn stopped on an error. Amp may retry it on its own.').slice(0, 300)) : undefined,
          sum: sum ? escapeWow(sum) : undefined,
          shots: this.shots.get(viewId)?.length || undefined,
          // The agent's suggested replies, which the game offers in place of its own.
          sug: tr.suggestions?.length ? tr.suggestions.map((s) => ({ l: escapeWow(s), v: s })) : undefined,
        };
      } else {
        view = { id: viewId, loading: true };
      }
    }
    const fam = viewId ? this.familySection(viewId, list.some((r) => r.id === viewId)) : undefined;

    const voice = this.voice.describe();
    const models = this.modelsSection();
    const usage = this.usage.snapshot(escapeWow);
    const machines = amp.environments();

    return {
      bridge: {
        version: VERSION,
        amp: amp.state,
        amperr: amp.error ? escapeWow(amp.error) : undefined,
        host: escapeWow(amp.host),
        tts: voice.tts || undefined,
        dictation: voice.dictation || undefined,
        dictationHint: voice.hint || undefined,
        slots: this.bank.slots,
        // The snooze presets as the choices to offer right now.
        snz: snoozeChoices(this.snoozePresets()).map((c) => ({ k: c.id, l: escapeWow(c.label), w: c.when ? escapeWow(c.when) : undefined })),
        envs: machines.length > 1 ? machines.map((e) => ({ label: escapeWow(e.label), state: e.state, local: e.local, n: e.threads })) : undefined,
        cant: CANT,
      },
      projects,
      threads: list,
      view,
      fam,
      usage,
      dict: this.dictation,
      // Always sent, even with nothing to say: an addon whose bridge doesn't send it
      // can't tell when a reading ends, so it doesn't show one.
      speech: { on: this.voice.speaking || undefined, cmd: this.client?.speechCmd },
      newShots: this.shots.get('new')?.length || undefined,
      // ~40 models is a few KB, so only when the addon doesn't hold this list yet.
      models: models && this.client?.modelsHash !== models.h ? models : undefined,
      results: this.results.slice(-8).map(({ id, ok, msg, open }) => ({ id, ok, msg, open })),
      // Short hashes of the parts a publish may leave out, and of the list the window
      // redraws from. The addon reports them in its hello. The list also covers the
      // machines the filter offers, which the thread list itself doesn't.
      x: {
        l: fingerprint({ t: list, p: projects, e: machines.map((e) => e.label) }),
        p: fingerprint(projects),
        v: view ? fingerprint(view) : '',
        f: fam ? fingerprint(fam) : '',
      },
    };
  }

  // The open thread's family for the window: where it came from (`up`), the threads
  // that came from it (`kids`), and its own row (`me`) when the list leaves it out, so
  // an idle sub-thread still gets a header. Relatives carry only titles, statuses, kinds
  // and machines, so neither a reply nor a child's tool call changes it. Absent when
  // there's nothing to show.
  familySection(viewId, listed) {
    const amp = this.amp;
    const t = amp.threads.get(viewId);
    const { up, kids } = threadFamily(amp.threads, viewId);
    let me;
    if (t && !listed) {
      // Its list row without what changes while nothing shown does: the activity (no
      // transcript passed), the unread mark, the last reply.
      const s = this.statusOf(t);
      me = { ...threadRow(t, s, undefined), un: undefined, last: undefined };
    }
    if (!up && !kids.length && !me) return undefined;
    const home = t?.env;
    const away = (rel) => (rel && rel.env !== home ? escapeWow(rel.env || 'this computer') : undefined);
    const title = (text) => escapeWow([...String(text || 'Untitled')].slice(0, 80).join(''));
    return {
      id: viewId,
      me,
      up: up ? { id: up.thread ? up.key : undefined, t: title(up.thread?.title ?? 'A thread the bridge can\'t see'), s: up.thread ? this.statusOf(up.thread) : undefined, k: up.kind, env: away(up.thread) } : undefined,
      kids: kids.length ? kids.map((k) => ({ id: k.id, t: title(k.title), s: this.statusOf(k), k: k._from.kind, env: away(k) })) : undefined,
    };
  }

  // A thread's status (see threadStatus in amp.js).
  statusOf(t) {
    return threadStatus(t);
  }

  // The models a new thread can start on, for the game's model picker, with a short
  // hash the addon reports back in its hello: providers (`p`), each with its models,
  // and the distinct sets of reasoning levels (`x`) those models point at by 1-based
  // index (`r`), since most models of a provider share one. Amp lists one machine's
  // worth (`e` = '').
  modelsSection() {
    const choices = this.amp.modelChoices();
    const groups = [];
    if (choices.length) {
      const x = [];
      const sets = new Map();
      const providers = new Map();
      for (const c of choices) {
        let r;
        if (c.effort) {
          const set = { k: c.effort.id, d: c.effort.default, o: c.effort.options.map((o) => ({ i: o.id, l: escapeWow(o.label) })) };
          const key = JSON.stringify(set);
          if (!sets.has(key)) sets.set(key, x.push(set));
          r = sets.get(key);
        }
        if (!providers.has(c.instanceId)) providers.set(c.instanceId, { i: c.instanceId, n: escapeWow(c.provider), m: [] });
        providers.get(c.instanceId).m.push({ s: c.model, l: escapeWow(c.name), r });
      }
      // Skills don't depend on the model, so one list (`c`) serves every provider.
      const c = commandList(this.amp.skills);
      groups.push({ e: '', x, p: [...providers.values()], c: c.length ? c : undefined });
    }
    // An empty list still gets a hash, so the addon drops models that are gone.
    return { h: createHash('sha1').update(JSON.stringify(groups)).digest('hex').slice(0, 8), g: groups };
  }

  // ---------------------------------------------------------------------------
  // Publishing

  markDirty(kind) {
    this.dirty[kind] = true;
    this.schedulePublish();
  }

  remainingSlots() {
    const next = this.client?.slotNext ?? this.persist.slotGuess ?? 1;
    const total = Math.min(this.bank.slots, this.client?.slotCount || this.bank.slots);
    return total - next + 1;
  }

  // When should the next publish happen? Slots are the scarce resource (one per
  // publish, a few hundred per UI session), so pace by what the player is doing.
  // How much to stretch non-urgent intervals as the session's slots run down.
  static budgetFactor(remaining, total) {
    const frac = remaining / Math.max(1, total);
    if (frac > 0.5) return 1;
    if (frac > 0.25) return 1.5;
    if (frac > 0.1) return 2.5;
    return 5;
  }

  // When should the next publish happen? Each publish costs the game one slot, so:
  //  * things the player is waiting on (acks, dictation, command results) go now;
  //  * a thread finishing or needing the player goes within a few seconds;
  //  * new reply text goes fast only while the player is actually reading (flag "a");
  //  * activity-label churn and keep-alives are slow, slower still as slots run low;
  //  * the last RESERVE slots are kept for acks and alerts only.
  // After a failed write, nothing goes before the retry time, acks included.
  nextPublishDelay() {
    const delay = this.pacedDelay();
    if (delay === null || !this.failures) return delay;
    return Math.max(delay, this.failures.retryAt - Date.now());
  }

  pacedDelay() {
    const RESERVE = 20;
    const BATCH = 300; // let a burst of changes land in one update
    const c = this.client;
    const since = Date.now() - this.lastPublishAt;
    const open = c?.flags.includes('o');
    const attending = open && c.flags.includes('a');
    const total = Math.min(this.bank.slots, c?.slotCount || this.bank.slots);
    const remaining = this.remainingSlots();
    const needAck = c && c.ackedSeq !== c.seq;
    const resultsPending = this.results.some((r) => !r.sent);
    if (remaining <= 0) return null;
    if (this.urgent) return Math.max(0, 250 - since);
    if (needAck || resultsPending) return Math.max(0, 400 - since);
    const reserve = remaining <= RESERVE;
    const f = Bridge.budgetFactor(remaining, total);
    if (this.dirty.important) return Math.max(BATCH, (reserve ? 30000 : (attending ? 1000 : 3000) * f) - since);
    if (reserve) return null;
    if (this.dirty.view && open) return Math.max(BATCH, (attending ? 1500 : 5000) * f - since);
    if (this.dirty.minor) return Math.max(BATCH, (attending ? 5000 : open ? 15000 : 60000) * f - since);
    if (c) return Math.max(0, (open ? 90000 : 600000) - since); // keep-alive
    return null;
  }

  schedulePublish() {
    const delay = this.nextPublishDelay();
    if (delay === null) return;
    const due = Date.now() + delay;
    if (this.publishTimer && this.publishDue <= due) return;
    clearTimeout(this.publishTimer);
    this.publishDue = due;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.publishNow();
      // Something may still be dirty (e.g. results) or a heartbeat is due later.
      if (this.client) this.schedulePublish();
    }, delay);
  }

  // The snapshot minus whatever the addon already holds. `hashes` is what its last
  // hello reported; the parts whose hash still matches are left out, and `same` names
  // them so the addon applies the rest on top of them instead of forgetting them. The
  // thread list always goes: it changes with almost every update and is small.
  static slimSnapshot(snapshot, hashes = {}) {
    const same = [];
    const out = { ...snapshot };
    for (const { field, letter } of PARTS) {
      if (out[field] && hashes[field] && snapshot.x[letter] === hashes[field]) {
        delete out[field];
        same.push(letter);
      }
    }
    if (same.length) out.same = same.join('');
    return out;
  }

  publishNow(reason) {
    if (!this.proc && !reason) return false;
    const snapshot = this.buildSnapshot();
    const digest = createHash('sha1').update(JSON.stringify(snapshot)).digest('hex');
    const c = this.client;
    const needAck = c && c.ackedSeq !== c.seq;
    const heartbeatDue = c && Date.now() - this.lastPublishAt > (c.flags.includes('o') ? 85000 : 595000);
    this.dirty = { important: false, minor: false, view: false };
    this.urgent = false;
    if (digest === this.lastDigest && !needAck && !heartbeatDue && !reason) return false;

    const gen = Math.max(Date.now(), this.lastGen + 1);
    // Signals: raise the next number in sequence, never skipping any. If the addon
    // is waiting on an earlier number (we restarted, say), raise that too. We never
    // ring ahead to an addon that claims to be past our counter: the fresh snapshot
    // this publish writes carries the real next bell, and ringing ahead would alias
    // bells that are still rung.
    const counter = this.persist.sigCounter;
    const toRaise = [];
    let sig = counter;
    // An addon that reports its sound signals don't work (flag "s") isn't listening.
    if (this.proc && !c?.flags.includes('s')) {
      // Waiting on an earlier bell (we restarted, say)? Bells are reusable: ring it too.
      // Only within the four bells it listens to: four or more behind, ringing it would
      // empty this update's bell, which shares a file with the one four before it, and
      // the bells already rung for it are among those it listens to. It goes first, so
      // a ring that stops partway leaves rung only bells the update may name.
      if (c?.pollSig && c.pollSig < counter && counter - c.pollSig < 4) toRaise.push(c.pollSig);
      for (let k = counter; k <= sig; k++) toRaise.push(k);
    }
    const raise = toRaise.length > 0;
    // Slots: write the snapshot to every slot from the addon's last confirmed position
    // to a little past our prediction, so whichever one it loads next is current
    // even if our prediction drifted (e.g. while the game window was hidden).
    let predicted = c?.slotNext ?? this.persist.slotGuess ?? 1;
    const confirmed = c?.confirmedSlot ?? this.persist.confirmedSlot ?? predicted;
    // Without sound signals the addon loads slots on its own timer (3s while the
    // player uses the window, 20s open, 90s closed), so advance our guess by clock.
    if (c?.flags.includes('s') && c.confirmedAt) {
      const every = c.flags.includes('a') ? 3000 : c.flags.includes('o') ? 20000 : 90000;
      predicted = Math.max(predicted, confirmed + Math.floor((Date.now() - c.confirmedAt) / every));
      c.slotNext = predicted;
    }
    let from = Math.max(1, Math.min(confirmed, predicted));
    const to = Math.min(this.bank.slots, Math.max(confirmed, predicted) + (c?.flags.includes('s') ? 8 : 4));
    if (to - from > 80) from = to - 80;
    const content = {
      v: 1,
      gen,
      now: Math.floor(Date.now() / 1000),
      ack: c ? { ui: c.ui, seq: c.seq } : undefined,
      key: this.stripKeys.hex,
    };
    const targets = new Set([1, 2, 3]);
    for (let i = from; i <= to; i++) targets.add(i);
    // Slots 1–3 are what a /reload bootstraps from, so they always carry everything.
    // The rest can leave out what the addon says it already has, which keeps a 60 KB
    // transcript off the disk (and out of Lua's parser) when it hasn't changed.
    const bootstrap = [...targets].filter((i) => i <= 3);
    const rotating = [...targets].filter((i) => i > 3);
    let bytes = 0;
    const write = (nextSig) => {
      // This update carries a part the addon didn't say it had. Whether it applied it is
      // unknown until it speaks again, so don't leave that part out on a guess: if it
      // moves back to content the addon last reported, it must be sent, not assumed.
      for (const { field, letter } of PARTS) {
        if (c?.hashes?.[field] && snapshot.x[letter] !== c.hashes[field]) c.hashes[field] = null;
      }
      bytes = this.bank.write(bootstrap, { ...content, nextSig, ...snapshot });
      if (rotating.length) {
        const slim = Bridge.slimSnapshot(snapshot, c?.hashes);
        bytes = Math.max(bytes, this.bank.write(rotating, { ...content, nextSig, ...slim }));
      }
    };
    try {
      // An update names the bell after the one it rings, and the addon listens to four
      // from there. The fourth shares its file with the bell four before the ring, so
      // that one is emptied before any update names the next. An addon that fell behind
      // and still plays it can hold its file open: the update then names the bell still
      // owed, which moves such an addon off the old one, and goes out again.
      let held = null;
      if (raise) {
        try {
          for (const k of toRaise) this.bank.free(k);
        } catch (err) {
          if (!(err instanceof FileInUse)) throw err;
          held = err;
        }
      }
      write(raise && !held ? sig + 1 : counter);
      if (held) throw held;
      if (raise) {
        try {
          for (const k of toRaise) this.bank.raise(k);
        } catch (err) {
          // A bell that didn't ring is named again as the one still owed, and the update
          // goes out again. An addon that loaded it in between listens past that bell,
          // and hears the update after this one.
          if (err instanceof FileInUse) write(counter);
          throw err;
        }
        this.persist.sigCounter = Math.max(counter, sig + 1);
        if (c) c.slotNext = predicted + 1;
        this.persist.slotGuess = predicted + 1;
      }
    } catch (err) {
      if (err instanceof FileInUse) {
        if (Date.now() - (this.inUseLoggedAt || 0) >= 30000) {
          this.inUseLoggedAt = Date.now();
          this.log(`update waiting: ${err.message}`);
        }
        this.lastDigest = null;
        this.lastPublishAt = Date.now();
        this.markDirty('important');
        return false;
      }
      // Any other failed write: back off and keep the update queued; log the first
      // failure only, then the recovery.
      const f = this.failures || (this.failures = { count: 0, since: Date.now() });
      f.count++;
      f.retryAt = Date.now() + Math.min(4000, 250 * 2 ** (f.count - 1));
      this.dirty.important = true;
      if (f.count === 1) this.log(`publish failed: ${err.message}; retrying`);
      return false;
    }
    if (this.failures) {
      const { count, since } = this.failures;
      this.failures = null;
      this.log(`publish recovered after ${count} failed ${count === 1 ? 'try' : 'tries'} (${((Date.now() - since) / 1000).toFixed(1)}s)`);
    }
    for (const r of this.results) r.sent = true;
    this.sentSpeaking = !!snapshot.speech.on;
    this.lastGen = gen;
    this.persist.gen = gen;
    this.lastDigest = digest;
    this.lastPublishAt = Date.now();
    if (c) c.ackedSeq = c.seq;
    this.saveState();
    this.publishCount = (this.publishCount || 0) + 1;
    if (this.config.verbose) this.log(`published gen ${gen} (${bytes} bytes) slots ${from}-${to} signals ${toRaise.join(',') || '-'}`);
    return true;
  }

  // Whether the game keeps `t` under the thread whose work it is: a sub-thread is
  // listed only while busy, and never announced.
  underParent(t) {
    return belongsToParent(t);
  }

  writeStatus() {
    const status = {
      version: VERSION,
      pid: process.pid,
      at: new Date().toISOString(),
      amp: { state: this.amp.state, error: this.amp.error, threads: [...this.amp.threads.values()].filter((t) => !belongsToParent(t)).length, url: this.amp.baseUrl, cli: this.cli, machines: this.amp.environments() },
      wow: this.proc ? { pid: this.proc.pid } : null,
      capture: { state: this.captureState, backend: this.capture.resolveBackend(), ...this.capture.stats, lastError: this.capture.lastError },
      addon: this.client
        ? { ui: this.client.ui, version: this.client.version, flags: this.client.flags, view: this.client.view, slotNext: this.client.slotNext, lastSeen: this.client.lastSeen, encrypted: !!this.client.encrypted }
        : null,
      // Only the addon says where it is, so the count is known once it has.
      slots: { total: this.bank.slots, remaining: this.client ? this.remainingSlots() : null },
      signals: { next: this.persist.sigCounter },
      rejected: { forged: this.rejected.forged, plainCommands: this.rejected.plainCommands },
      publishes: this.publishCount || 0,
      voice: this.voice.describe(),
      log: this.logs.slice(-30),
    };
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(this.statusFile, JSON.stringify(status, null, 1));
    } catch {}
  }
}
