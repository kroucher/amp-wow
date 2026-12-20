import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Bridge, parseFrame, pendingRequest, commandList } from '../src/bridge.js';
import { normalizeThread, transcriptFrom } from '../src/amp.js';
import { holdOpen } from './hold-open.mjs';
import { SlotBank, FileInUse, LONG_SILENT_WAV } from '../src/slots.js';
import { luaValue } from '../src/luaser.js';
import { markdownToWow, markdownToSpeech } from '../src/format.js';
import { RS, US } from '../src/codec.js';
import { seal } from '../src/strip-crypto.js';
import crypto from 'node:crypto';

let currentKeys = null; // the latest fakeBridge's strip keys: frame() seals with them

function hasLua() {
  try {
    execFileSync('lua5.1', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const needsLua = { skip: process.platform === 'win32' && !hasLua() && 'lua5.1 is not installed' };

function tempAddons(slots = 8) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ampwow-addons-'));
  fs.mkdirSync(path.join(dir, 'AmpCode'));
  new SlotBank(dir, { slots }).install();
  return dir;
}

function fakeBridge(slots = 8, config = {}) {
  const dir = tempAddons(slots);
  const b = new Bridge({ addonsDir: dir, config: { slots, ...config }, log: () => {}, stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ampwow-state-')) });
  b.proc = { pid: 1, startTicks: 1 };
  currentKeys = b.stripKeys;
  b.persist = { processKey: '1:1', sigCounter: 1, raised: [], handled: {}, slotGuess: 1, gen: 0 };
  const calls = [];
  b.amp.sendMessage = async (...a) => calls.push(['send', ...a]);
  b.amp.launchThread = async (...a) => (calls.push(['new', ...a]), { threadId: 'new-thread' });
  b.amp.settle = async (...a) => calls.push(['settle', ...a]);
  b.amp.respondAnswers = async (...a) => calls.push(['answer', ...a]);
  b.amp.threadProjection = async () => transcriptFrom([]);
  b.raws = new Map();
  put(b, { id: 't1', title: 'Fix | the build', agentState: { state: 'working' } });
  b.voice.speak = () => true;
  return { b, dir, calls };
}

// Threads as Amp's /user/threads lists them, in project p1 ("demo"), idle and touched
// just now unless they say otherwise. Threads put earlier stay listed.
function put(b, ...raws) {
  const now = new Date().toISOString();
  for (const r of raws) b.raws.set(r.id, { projectID: 'p1', repositories: [{ url: 'https://github.com/acme/demo' }], agentState: { state: 'idle' }, createdAt: now, updatedAt: now, ...r });
  b.amp.apply([...b.raws.values()].flatMap((r) => normalizeThread(r)));
}

function loadSlot(dir, i) {
  const file = path.join(dir, `AmpCode_S${String(i).padStart(3, '0')}`, 'Inbox.lua');
  const out = execFileSync('lua5.1', ['-e', `dofile(${JSON.stringify(file)}) print(AmpCode_Inbox and AmpCode_Inbox.gen or "nil", AmpCode_Inbox and AmpCode_Inbox.nextSig or "nil", AmpCode_Inbox and AmpCode_Inbox.threads and AmpCode_Inbox.threads[1] and AmpCode_Inbox.threads[1].title or "")`]);
  const [gen, nextSig, title] = out.toString().trim().split('\t');
  return { gen: Number(gen), nextSig: Number(nextSig), title };
}

// One value out of a slot's snapshot, read by the same Lua the game runs.
function slotValue(dir, i, expr) {
  const file = path.join(dir, `AmpCode_S${String(i).padStart(3, '0')}`, 'Inbox.lua');
  const out = execFileSync('lua5.1', ['-e', `dofile(${JSON.stringify(file)}) local t = AmpCode_Inbox io.write(tostring(${expr}))`]);
  return out.toString();
}

// Size of the bell file that signal k rings (0 if empty or not created yet).
function rung(dir, k) {
  const file = path.join(dir, 'AmpCode', 'Signals', String(3991 + ((k - 1) % 8)).padStart(5, '0') + '.wav');
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function plainFrame(seq, records) {
  return { version: 1, seq, payload: Buffer.from(records.map((r) => r.join(US)).join(RS)) };
}

// What the addon draws once it has the keys.
function frame(seq, records) {
  const plain = plainFrame(seq, records).payload;
  return { version: 2, seq, payload: seal(currentKeys, seq, crypto.randomBytes(12), plain) };
}

test('unencrypted frames: the hello is answered, commands are never run', async () => {
  const { b, dir, calls } = fakeBridge();
  b.onFrame(plainFrame(1, [['H', 1, 'sess', 'ui1', 2, 1, 0, 'o', '', '0.1.0'], ['C', 1, 'send', 't1', 'forged']]));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 0);
  assert.ok(b.client && !b.client.encrypted, 'hello accepted');
  b.publishNow('test');
  const lua = fs.readFileSync(path.join(dir, 'AmpCode_S001', 'Inbox.lua'), 'latin1');
  assert.match(lua, new RegExp(`key="${b.stripKeys.hex}"`), 'snapshot carries the keys');
  // A forged "encrypted" frame (wrong keys) is dropped entirely.
  const other = { ...frame(2, [['H', 1, 'sess', 'ui1', 2, 1, 0, 'o', '', '0.1.0'], ['C', 2, 'send', 't1', 'forged']]) };
  other.payload = Buffer.from(other.payload);
  other.payload[20] ^= 0xff;
  b.onFrame(other);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 0);
  assert.equal(b.rejected.forged, 1);
  // The real thing runs.
  b.onFrame(frame(3, [['H', 1, 'sess', 'ui1', 2, 1, 0, 'o', '', '0.1.0'], ['C', 3, 'send', 't1', 'real']]));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[0][2], 'real');
  assert.ok(b.client.encrypted);
});

test('parseFrame reads hello and commands', () => {
  const f = parseFrame(Buffer.from(['H', 1, 'sess', 'ui1', 5, 9, 123, 'o', 'tid', '0.1.0'].join(US) + RS + ['C', 3, 'send', 'tid', 'hi there'].join(US)));
  assert.equal(f.hello.slot, 5);
  assert.equal(f.hello.sig, 9);
  assert.equal(f.hello.view, 'tid');
  assert.deepEqual(f.commands[0], { id: 3, verb: 'send', args: ['tid', 'hi there'] });
});

test('parseFrame reads the hashes of the parts the addon holds: projects, transcript, then family', () => {
  const f = parseFrame(Buffer.from(['H', 1, 'sess', 'ui1', 5, 9, 123, 'o', 'tid', '0.1.0', '8', 'mh', 'lh', 'ph', 'vh', 'fh'].join(US)));
  assert.equal(f.hello.models, 'mh');
  assert.equal(f.hello.list, 'lh');
  assert.deepEqual(f.hello.hashes, { projects: 'ph', view: 'vh', fam: 'fh' });
  const older = parseFrame(Buffer.from(['H', 1, 'sess', 'ui1', 5, 9, 123, 'o', 'tid', '0.1.0', '8', 'mh', 'lh', 'ph', 'vh'].join(US)));
  assert.equal(older.hello.hashes.fam, '', 'an addon without the family reports none');
});

test('a publish leaves out what the addon already holds, but slots 1-3 stay complete', needsLua, () => {
  const { b, dir } = fakeBridge();
  b.client = { session: 'sess', ui: 'ui1', ackedSeq: -1, flags: 'o', view: 't1', hashes: {} };
  b.views.set('t1', { transcript: transcriptFrom([agentMsg(0, [{ type: 'text', text: 'a long reply' }])]), fetchedAt: Date.now() });
  const first = b.buildSnapshot();
  assert.ok(first.view && first.view.msgs.length === 1, 'the transcript is in the snapshot');
  // Its next hello says it applied exactly this transcript and project list.
  b.client.hashes = { list: first.x.l, projects: first.x.p, view: first.x.v };
  assert.ok(b.publishNow('test'));
  // Slots 1-3 are what a /reload boots from, so they always carry everything.
  for (const i of [1, 2, 3]) {
    assert.equal(slotValue(dir, i, 't.view and t.view.id or "none"'), 't1', `slot ${i} is complete`);
  }
  // The rotating slots leave out what the addon has, and say which parts those are.
  assert.equal(slotValue(dir, 4, 't.view and t.view.id or "none"'), 'none', 'no second copy of the transcript');
  assert.equal(slotValue(dir, 4, 't.projects and #t.projects or "none"'), 'none', 'no second copy of the projects');
  assert.equal(slotValue(dir, 4, 't.same or ""'), 'pv');
  assert.match(slotValue(dir, 4, '#t.threads'), /^\d+$/, 'the thread list always goes');
  // A publish that starts again with an addon that holds nothing sends everything.
  b.client.hashes = {};
  b.publishNow('test');
  assert.equal(slotValue(dir, 4, 't.view and t.view.id or "none"'), 't1', 'an addon that has it not is sent it');
  assert.equal(slotValue(dir, 4, 't.same or ""'), '');
  b.stop();
});

test('a part that changes and changes back is sent again, not assumed', needsLua, () => {
  const { b, dir } = fakeBridge();
  b.client = { session: 'sess', ui: 'ui1', ackedSeq: -1, flags: 'o', view: 't1', hashes: {} };
  const tr = transcriptFrom([agentMsg(0, [{ type: 'text', text: 'one' }])]);
  b.views.set('t1', { transcript: tr, fetchedAt: Date.now() });
  const first = b.buildSnapshot();
  b.client.hashes = { list: first.x.l, projects: first.x.p, view: first.x.v };
  assert.ok(b.publishNow('test'));
  assert.equal(slotValue(dir, 4, 't.view and #t.view.msgs or "none"'), 'none', 'unchanged: left out');
  // A reply arrives: the transcript the addon holds is now this one.
  tr.messages.push({ role: 'assistant', text: 'two', createdAt: '2026-11-01T00:00:01Z' });
  assert.ok(b.publishNow('test'));
  assert.equal(slotValue(dir, 4, 't.view and #t.view.msgs or "none"'), '2', 'changed: sent');
  // The strip stays on screen and the capture loop decodes it again; that hello was
  // drawn before this publish, so it must not re-arm the hash the publish cleared.
  const hello = (seq, gen) => b.onFrame(frame(seq, [['H', 1, 'sess', 'ui1', 4, 1, gen, 'o', 't1', '0.1.0', '8', '', first.x.l, first.x.p, first.x.v]]));
  hello(50, 0);
  assert.equal(b.client.hashes.view, null, 'an old hello does not re-arm a cleared hash');
  // It goes back to exactly what the addon last reported. The addon holds the
  // two-message one, so this must be sent rather than assumed.
  tr.messages.pop();
  assert.ok(b.publishNow('test'));
  assert.equal(slotValue(dir, 4, 't.view and #t.view.msgs or "none"'), '1', 'back to an older hash: still sent');
  // A hello that has applied our latest publish is trusted again.
  hello(51, b.lastGen);
  assert.equal(b.client.hashes.view, first.x.v, 'a confirming hello is trusted');
  // Hashes in an unencrypted hello aren't trusted: it's only ever a bare hello.
  b.onFrame(plainFrame(52, [['H', 1, 'sess', 'ui1', 4, 1, b.lastGen, 'o', '', '0.1.0', '8', '', first.x.l, first.x.p, first.x.v]]));
  assert.equal(b.client.hashes.view, undefined, 'an unencrypted hello is not trusted');
  b.stop();
});

test('publish writes the next slots and bootstrap slots, then raises one signal', needsLua, () => {
  const { b, dir } = fakeBridge();
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 1, 0, 'o', '', '0.1.0']]));
  assert.ok(b.publishNow());
  const s2 = loadSlot(dir, 2);
  const s1 = loadSlot(dir, 1);
  assert.equal(s2.nextSig, 2);
  assert.equal(s1.gen, s2.gen);
  assert.equal(s2.title, 'Fix || the build', 'pipes are escaped for WoW');
  assert.ok(rung(dir, 1) > 174762, 'bell 1 rung with a sound too big for the client to cache');
  assert.equal(rung(dir, 2), 0);
  assert.equal(b.client.slotNext, 3, 'predicts the addon loads one slot');
  // Nothing changed: no publish.
  assert.equal(b.publishNow(), false);
  b.stop();
});

test('commands run once, in order, and results are published', async () => {
  const { b, dir, calls } = fakeBridge();
  const f = frame(2, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', 't1', '0.1.0'], ['C', 1, 'send', 't1', 'hello'], ['C', 2, 'new', 'p1', 'start it']]);
  b.onFrame(f);
  b.onFrame(f); // seen again: not re-run
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.map((c) => c[0]), ['send', 'new']);
  assert.equal(calls[0][2], 'hello');
  b.publishNow();
  const lua = fs.readFileSync(path.join(dir, 'AmpCode_S001', 'Inbox.lua'), 'latin1');
  assert.match(lua, /results=\{\{id=1,ok=true,msg="Sent"\},\{id=2,ok=true,open="new-thread"\}/);
  assert.match(lua, /ack=\{ui="ui1",seq=2\}/);
  b.stop();
});

test('a reload (new ui token) resets the slot pointer; stale beacons do not', () => {
  const { b } = fakeBridge();
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 6, 4, 0, 'o', '', '0.1.0']]));
  assert.equal(b.client.slotNext, 6);
  assert.equal(b.persist.sigCounter, 4);
  b.publishNow('test');
  assert.equal(b.client.slotNext, 7);
  // An old frame still on screen (gen older than our publish) must not rewind us.
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 6, 4, 0, 'o', '', '0.1.0']]));
  assert.equal(b.client.slotNext, 7);
  // /reload: new ui, addon bootstrapped slot 1, now at 2.
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui2', 2, 5, b.lastGen, 'o', '', '0.1.0']]));
  assert.equal(b.client.slotNext, 2);
  b.stop();
});

test('an addon waiting on a stale signal gets that signal raised too, while it is fewer than four behind', needsLua, () => {
  const { b, dir } = fakeBridge();
  b.persist.sigCounter = 6;
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 4, 0, 'o', '', '0.1.0']]));
  b.persist.sigCounter = 6; // e.g. restored from a restarted bridge
  b.client.slotNext = 2;
  b.publishNow('test');
  assert.ok(rung(dir, 4) > 0, 'bell the addon listens for is rung');
  assert.ok(rung(dir, 6) > 0);
  assert.equal(loadSlot(dir, 2).nextSig, 7);
  b.stop();
});

test('an addon four or more behind is not rung its old bell, which would ring inside the bells it listens to next', needsLua, () => {
  const { b, dir } = fakeBridge();
  b.persist.sigCounter = 9;
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 4, 0, 'o', '', '0.1.0']]));
  b.persist.sigCounter = 9;
  b.client.slotNext = 2;
  b.publishNow('test');
  assert.ok(rung(dir, 9) > 0);
  assert.equal(loadSlot(dir, 2).nextSig, 10);
  for (let k = 10; k <= 13; k++) assert.equal(rung(dir, k), 0, `bell ${k} is quiet for the addon that loads this update`);
  b.stop();
});

test('signals are never skipped, and never rung ahead of our counter', () => {
  const { b, dir } = fakeBridge();
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 5, 0, 'o', '', '0.1.0']]));
  b.persist.sigCounter = 5;
  b.client.pollSig = 8; // an addon that ran ahead (bells it listens to would alias rung ones)
  b.publishNow('test');
  assert.ok(rung(dir, 5) > 0, 'our next bell rung');
  for (const k of [6, 7, 8]) assert.equal(rung(dir, k), 0, `bell ${k} not rung ahead`);
  assert.equal(b.persist.sigCounter, 6);
  b.stop();
});

test('an addon that stays quiet through many updates hears every one, and nothing ahead of it', (t) => {
  const { b, dir } = fakeBridge();
  t.after(() => b.stop());
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 1, 0, '', '', '0.1.0']]));
  for (let k = 1; k <= 10; k++) {
    b.publishNow('test');
    assert.ok(rung(dir, k) > 0, `update ${k} rings bell ${k}`);
    // Having loaded update k, the addon listens for bells k+1 to k+4.
    for (let ahead = k + 1; ahead <= k + 4; ahead++) assert.equal(rung(dir, ahead), 0, `bell ${ahead} is quiet after update ${k}`);
  }
});

// The game playing bell k keeps its file open, and Windows won't let another program
// replace a file that is open. Every way the bank changes a bell refuses that one.
function holdBell(bank, k) {
  const held = bank.bellFile(k);
  const change = (file, rung) => {
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size === (rung ? LONG_SILENT_WAV.length : 0)) return;
    if (file === held) throw new FileInUse(file);
    fs.writeFileSync(file, rung ? LONG_SILENT_WAV : '');
  };
  bank.free = (n) => change(bank.bellFile(n - 4), false);
  bank.raise = (n) => {
    change(bank.bellFile(n - 4), false);
    change(bank.bellFile(n), true);
    return true;
  };
  return () => {
    delete bank.free;
    delete bank.raise;
  };
}

test('an addon stuck on an old bell the game holds open is sent to the next bell, and that bell rings once it is let go', needsLua, (t) => {
  const { b, dir } = fakeBridge(120);
  t.after(() => b.stop());
  b.persist.sigCounter = 7;
  for (const k of [3, 4, 5, 6]) b.bank.raise(k);
  // An addon reloaded where the bridge couldn't hear it: at slot 40, still listening
  // from bell 3, which it plays every half second.
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui2', 40, 3, 0, '', '', '0.1.0']]));
  const release = holdBell(b.bank, 3);
  assert.equal(b.publishNow('test'), false, 'the update is still owed');
  assert.equal(loadSlot(dir, 40).nextSig, 7, 'the slot it loads next sends it to bell 7, the next to ring');
  assert.ok(rung(dir, 3) > 0, 'bell 3 is still rung');
  assert.equal(rung(dir, 7), 0, 'bell 7 is not rung while bell 3, which bell 11 shares, cannot be emptied');
  assert.equal(b.persist.sigCounter, 7);
  release();
  assert.ok(b.publishNow(), 'once the addon has moved on and the game lets go of bell 3');
  assert.equal(rung(dir, 3), 0);
  assert.ok(rung(dir, 7) > 0);
  assert.equal(loadSlot(dir, 40).nextSig, 8);
});

test('a bell that cannot be rung is not named in the update', needsLua, (t) => {
  const { b, dir } = fakeBridge();
  t.after(() => b.stop());
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 1, 0, '', '', '0.1.0']]));
  const release = holdBell(b.bank, 1);
  assert.equal(b.publishNow('test'), false);
  assert.equal(rung(dir, 1), 0);
  for (const slot of [1, 2, 3]) assert.equal(loadSlot(dir, slot).nextSig, 1, `slot ${slot} sends the addon to bell 1, which hasn't rung`);
  release();
  assert.ok(b.publishNow('test'));
  assert.ok(rung(dir, 1) > 0);
  assert.equal(loadSlot(dir, 2).nextSig, 2);
});

test('an addon that loads an update just before its bell fails to ring listens past that bell, and hears the update after', needsLua, (t) => {
  const { b, dir } = fakeBridge();
  t.after(() => b.stop());
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 1, 0, '', '', '0.1.0']]));
  const write = b.bank.write.bind(b.bank);
  let read = null;
  b.bank.write = (slots, snapshot) => {
    const bytes = write(slots, snapshot);
    if (read === null && slots.includes(2)) read = loadSlot(dir, 2).nextSig;
    return bytes;
  };
  const release = holdBell(b.bank, 1);
  assert.equal(b.publishNow('test'), false);
  assert.equal(read, 2, 'the update it loaded, written before the ring, names bell 2');
  for (const slot of [1, 2, 3]) assert.equal(loadSlot(dir, slot).nextSig, 1, `once the ring failed, slot ${slot} names bell 1 again`);
  release();
  b.bank.write = write;
  assert.ok(b.publishNow('test'));
  assert.ok(rung(dir, 1) > 0 && rung(dir, 2) === 0, 'the update goes out again with bell 1, which that addon no longer listens to');
  assert.ok(b.publishNow('test'));
  assert.ok(rung(dir, 2) > 0, 'the next update rings bell 2, the first it hears');
});

test('a drifted slot prediction still covers the slot the addon will load', needsLua, () => {
  const { b, dir } = fakeBridge(120);
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 40, 5, 0, 'o', '', '0.1.0']]));
  b.client.slotNext = 101; // we kept predicting while the game didn't load anything
  b.publishNow('test');
  const gen = loadSlot(dir, 40).gen;
  assert.ok(gen > 0, 'confirmed slot written');
  assert.equal(loadSlot(dir, 70).gen, gen);
  assert.equal(loadSlot(dir, 105).gen, gen);
  b.stop();
});

test('bells rotate: ringing k empties the bell four behind it', () => {
  const dir = tempAddons(2);
  const bank = new SlotBank(dir, { slots: 2 });
  for (let k = 1; k <= 12; k++) bank.raise(k);
  // 9..12 rung (the addon's look-ahead window), 5..8 emptied again.
  for (const k of [9, 10, 11, 12]) assert.ok(rung(dir, k) > 0, `bell ${k}`);
  for (const k of [13, 14, 15, 16]) assert.equal(rung(dir, k), 0, `bell ${k} (same files as 5..8)`);
  bank.prepareBells();
  assert.ok(fs.statSync(path.join(dir, 'AmpCode', 'Signals', '03999.wav')).size > 174762, 'self-test control is long');
  assert.equal(fs.statSync(path.join(dir, 'AmpCode', 'Signals', '04000.wav')).size, 0);
  bank.resetSignals();
  for (let k = 1; k <= 8; k++) assert.equal(rung(dir, k), 0);
});

function slotInUseOnce(b) {
  const held = {};
  b.bank.write = () => {
    delete b.bank.write;
    held.refusedAt = Date.now();
    throw new FileInUse(b.bank.slotFile(1));
  };
  return held;
}

async function until(done, what) {
  const end = Date.now() + 3000;
  while (!done()) {
    assert.ok(Date.now() < end, `${what} within 3 s`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const windowsOnly = { skip: process.platform !== 'win32' && 'only Windows refuses to replace a file another program has open' };

test('a ring that stops halfway leaves no stale bell rung, and ringing again finishes it', () => {
  const dir = tempAddons(2);
  const bank = new SlotBank(dir, { slots: 2 });
  for (let k = 1; k <= 4; k++) bank.raise(k);
  fs.rmSync(bank.bellFile(5));
  fs.mkdirSync(bank.bellFile(5));
  assert.throws(() => bank.raise(5));
  assert.equal(rung(dir, 1), 0, 'bell 1 (the same file as bell 9) was emptied before bell 5 was tried');
  fs.rmdirSync(bank.bellFile(5));
  bank.raise(5);
  for (const k of [2, 3, 4, 5]) assert.ok(rung(dir, k) > 0, `bell ${k}`);
});

test('bells and controls already in the right state are not written again', () => {
  const dir = tempAddons(2);
  const bank = new SlotBank(dir, { slots: 2 });
  bank.raise(3);
  const files = [bank.bellFile(3), bank.bellFile(7), bank.sigFile(3999), bank.sigFile(4000)];
  const longAgo = new Date('2001-01-01T00:00:00Z');
  for (const f of files) fs.utimesSync(f, longAgo, longAgo);
  bank.raise(3);
  bank.prepareBells();
  for (const f of files) assert.equal(fs.statSync(f).mtimeMs, longAgo.getTime(), `${path.basename(f)} was left alone`);
});

test('emptying the bells for a new client reports that all are empty, also when there is nothing to empty', () => {
  const dir = tempAddons(2);
  const bank = new SlotBank(dir, { slots: 2 });
  bank.raise(1);
  assert.equal(bank.resetSignals(), true);
  assert.equal(rung(dir, 1), 0);
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'ampwow-addons-'));
  assert.equal(new SlotBank(bare).resetSignals(), true, 'a broken install does not keep a new client waiting');
});

test('a new game client is recorded only once the bells of the last one are empty', () => {
  const { b, dir } = fakeBridge();
  b.persist.sigCounter = 3;
  b.bank.raise(2);
  b.bank.resetSignals = () => {
    delete b.bank.resetSignals;
    return false;
  };
  const client = { pid: 2, startTicks: 2 };
  b.onProcess(client);
  assert.deepEqual([b.persist.processKey, b.persist.sigCounter], ['1:1', 3], 'the last client is still the one on record');
  assert.equal(rung(dir, 1), 0, 'nothing is rung for the new one');
  b.onProcess(client);
  assert.deepEqual([b.persist.processKey, b.persist.sigCounter], ['2:2', 2]);
  assert.equal(rung(dir, 2), 0, 'the old bell is empty');
  assert.ok(rung(dir, 1) > 0, 'the new client gets its first update on bell 1');
  b.stop();
});

test('an ack that meets a file in use goes out again by itself, not at once, and rings one bell', async () => {
  const { b, dir } = fakeBridge();
  const held = slotInUseOnce(b);
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 1, 0, 'o', '', '0.1.0']]));
  const slot = () => fs.readFileSync(b.bank.slotFile(1), 'latin1');
  await until(() => /ack=\{ui="ui1",seq=1\}/.test(slot()), 'the ack goes out again');
  assert.ok(Date.now() - held.refusedAt >= 350, 'at the pace of an ack, not back to back');
  assert.match(slot(), /nextSig=2,/, 'the refused try moved no counter');
  assert.ok(rung(dir, 1) > 0);
  for (let k = 2; k <= 8; k++) assert.equal(rung(dir, k), 0, `bell ${k} not rung`);
  b.stop();
});

test('an update that was refused is still owed when nothing else has changed', () => {
  const { b, dir } = fakeBridge();
  assert.ok(b.publishNow('test'));
  slotInUseOnce(b);
  assert.equal(b.publishNow('test'), false);
  assert.equal(rung(dir, 2), 0, 'the refused try rings nothing');
  assert.notEqual(b.nextPublishDelay(), null, 'the next try is scheduled without waiting for another change');
  assert.ok(b.publishNow(), 'and sends the same snapshot');
  assert.ok(rung(dir, 2) > 0);
  assert.equal(rung(dir, 3), 0, 'one bell for the two tries');
  b.stop();
});

test('a file that stays in use is logged once, and again when it is still in use half a minute on', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { b } = fakeBridge();
  t.after(() => b.stop());
  b.bank.write = () => {
    throw new FileInUse(b.bank.slotFile(1));
  };
  const logged = () => b.logs.filter((line) => line.includes('update waiting')).length;
  for (let tries = 0; tries < 60; tries++) b.publishNow('test');
  assert.equal(logged(), 1);
  t.mock.timers.tick(30000);
  b.publishNow('test');
  assert.equal(logged(), 2);
});

test('a command run just before the bridge stops is not run again by the next bridge', async () => {
  const { b, dir, calls } = fakeBridge();
  const strip = frame(1, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0'], ['C', 1, 'send', 't1', 'hello']]);
  b.onFrame(strip);
  b.stop();
  const next = new Bridge({ addonsDir: dir, config: { slots: 8 }, log: () => {}, stateDir: b.stateDir });
  next.proc = b.proc;
  next.amp.sendMessage = async (...a) => calls.push(['sent again', ...a]);
  next.onFrame(strip);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.map((c) => c[0]), ['send']);
  next.stop();
});

test('a slot the game has open: the update waits, the old snapshot stays whole, no temp file is left', windowsOnly, async () => {
  const { b, dir } = fakeBridge();
  assert.ok(b.publishNow('test'));
  const slot = b.bank.slotFile(1);
  const before = fs.readFileSync(slot);
  const release = await holdOpen(slot);
  try {
    assert.equal(b.publishNow('test'), false);
    assert.deepEqual(fs.readFileSync(slot), before);
    assert.deepEqual(fs.readdirSync(path.dirname(slot)).filter((f) => f.endsWith('.tmp')), []);
    assert.equal(rung(dir, 2), 0, 'no bell for an update the game cannot load');
  } finally {
    await release();
  }
  assert.ok(b.publishNow());
  assert.notDeepEqual(fs.readFileSync(slot), before);
  assert.ok(rung(dir, 2) > 0);
  b.stop();
});

test('a rung bell the game has open: ringing it again works, and the bell that reuses its file waits', windowsOnly, async () => {
  const dir = tempAddons(2);
  const bank = new SlotBank(dir, { slots: 2 });
  for (let k = 1; k <= 4; k++) bank.raise(k);
  const release = await holdOpen(bank.bellFile(1));
  try {
    assert.equal(bank.raise(1), true);
    assert.throws(() => bank.raise(5), FileInUse);
    assert.equal(rung(dir, 5), 0, 'bell 5 is not rung while bell 1 (the same file as bell 9) still is');
    assert.equal(rung(dir, 1), LONG_SILENT_WAV.length, 'bell 1 is whole');
  } finally {
    await release();
  }
  bank.raise(5);
  assert.equal(rung(dir, 1), 0);
  assert.ok(rung(dir, 5) > 0);
});

test('a new game client is not ready until a bell the game still has open is empty', windowsOnly, async () => {
  const dir = tempAddons(2);
  const bank = new SlotBank(dir, { slots: 2 });
  bank.raise(1);
  bank.raise(2);
  const release = await holdOpen(bank.bellFile(2));
  try {
    assert.equal(bank.resetSignals(), false);
    assert.equal(rung(dir, 2), LONG_SILENT_WAV.length, 'bell 2 is whole');
    assert.equal(rung(dir, 1), 0, 'the others are emptied meanwhile');
  } finally {
    await release();
  }
  assert.equal(bank.resetSignals(), true);
  assert.equal(rung(dir, 2), 0);
});

test('state.json held open by another program: the save waits and the bridge keeps running', windowsOnly, async () => {
  const { b } = fakeBridge();
  const handled = () => JSON.parse(fs.readFileSync(b.stateFile, 'utf8')).handled.sess;
  const strip = (id) => frame(id, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0'], ['C', id, 'send', 't1', 'hello']]);
  b.onFrame(strip(1));
  await until(() => fs.existsSync(b.stateFile), 'the first save lands');
  const release = await holdOpen(b.stateFile);
  try {
    b.onFrame(strip(2));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(handled(), 1, 'the old state is whole');
    assert.deepEqual(fs.readdirSync(b.stateDir).filter((f) => f.endsWith('.tmp')), []);
  } finally {
    await release();
  }
  await until(() => handled() === 2, 'the held-back save lands');
  b.stop();
});

test('lua serializer escapes strings and keeps utf-8', needsLua, () => {
  const s = luaValue({ a: 'x"y\\z\n\u0001', b: ['é', 1.5, true], 'not ident': 1, end: 2 });
  const file = path.join(os.tmpdir(), `ampwow-ser-${process.pid}.lua`);
  fs.writeFileSync(file, Buffer.from(`local t = ${s}; io.write(t.a, "|", t.b[1], "|", t["not ident"], "|", t["end"])`, 'latin1'));
  const out = execFileSync('lua5.1', [file]);
  fs.rmSync(file);
  assert.equal(out.toString('utf8'), 'x"y\\z\n\u0001|é|1|2');
});

test('markdown formatting', () => {
  const w = markdownToWow('# Title\n- item with `code` and **bold** | pipe\n```\nfn()\n```');
  assert.match(w, /\|cffffd100Title\|r/);
  assert.match(w, /•/);
  assert.match(w, /\|\| pipe/);
  assert.match(w, /fn\(\)/);
  // Characters the game's fonts lack would show as boxes.
  assert.equal(markdownToWow('game → bridge ✓ `a ≥ b` — done…'), 'game -> bridge OK |cffa8c7faa ≥ b|r — done…');
  // Latin Extended letters lose their accents; Latin-1 ones (â î é) stay. Decomposed input too.
  assert.equal(markdownToWow('Când împărțirea, ştiu Țară, Łódź, café'), 'Când împartirea, stiu Tara, Lódz, café');
  assert.equal(markdownToWow('și ă'), 'si a');
  assert.equal(markdownToSpeech('**Done**: see [docs](http://x)'), 'Done : see docs');
});

test('screenshots ride along with the next message', async () => {
  const { b, calls } = fakeBridge();
  b.capture.screenshot = async () => ({ data: Buffer.from('jpeg'), name: 's.jpg', mime: 'image/jpeg' });
  b.amp.uploadImage = async (data, name) => ({ url: 'https://amp.example/attachments/att-1', filename: name });
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', 't1', '0.1.0'], ['C', 1, 'shot', 't1']]));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.shots.get('t1').length, 1);
  b.onFrame(frame(2, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', 't1', '0.1.0'], ['C', 2, 'send', 't1', 'look at this']]));
  await new Promise((r) => setTimeout(r, 20));
  const send = calls.find((c) => c[0] === 'send');
  assert.equal(send[2], 'look at this');
  assert.equal(send[4][0].url, 'https://amp.example/attachments/att-1');
  assert.equal(b.shots.has('t1'), false);
  b.stop();
});

test('read-aloud waits while the player is in combat', () => {
  const { b } = fakeBridge();
  const spoken = [];
  b.voice.speak = (t) => spoken.push(t);
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'orq', '', '0.1.0']]));
  b.announce({ id: 't1', title: 'Fix it' }, 'open');
  assert.equal(spoken.length, 0);
  assert.ok(b.deferredAnnounce);
  b.onFrame(frame(2, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'or', '', '0.1.0']]));
  b.stop();
});

test('the snapshot says whether the desktop voice is reading, and the last speech command the bridge acted on', async (t) => {
  const { b } = fakeBridge();
  delete b.voice.speak;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ampwow-voice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'slow.cjs'), "process.stdin.resume().on('end', () => setTimeout(() => {}, 300));");
  b.voice.ttsCommand = `"${process.execPath}" "${path.join(dir, 'slow.cjs')}"`;
  const hello = ['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0'];
  const settle = () => new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(b.buildSnapshot().speech, { on: undefined, cmd: undefined }, 'sent before the addon is heard, so it knows this bridge says when its voice reads');
  b.onFrame(frame(1, [hello]));
  assert.deepEqual(b.buildSnapshot().speech, { on: undefined, cmd: undefined }, 'nothing said yet');
  b.onFrame(frame(2, [hello, ['C', 1, 'say', 'Hello there']]));
  await settle();
  assert.deepEqual(b.buildSnapshot().speech, { on: true, cmd: 1 });
  b.onFrame(frame(3, [hello, ['C', 2, 'hush']]));
  await settle();
  assert.deepEqual(b.buildSnapshot().speech, { on: undefined, cmd: 2 });
  b.onFrame(frame(4, [hello, ['C', 3, 'say', 'Again']]));
  await settle();
  assert.ok(b.publishNow(), 'the addon hears the reading start');
  b.dirty = { important: false, minor: false, view: false };
  await new Promise((resolve) => b.voice.current.child.once('exit', resolve));
  assert.deepEqual(b.buildSnapshot().speech, { on: undefined, cmd: 3 }, 'done when the voice finishes');
  assert.ok(b.dirty.important, 'with the window open, the end goes out like a status change');
  b.onFrame(frame(5, [hello, ['C', 4, 'speak', 't1', 'last']]));
  await settle();
  assert.deepEqual(b.buildSnapshot().speech, { on: undefined, cmd: 4 }, 'a reading refused for having nothing to read is acted on too');
  b.stop();
});

test("a bridge restarted during a reading says the addon's speech commands before it are over, so its speaker goes back", (t) => {
  const { b } = fakeBridge();
  t.after(() => b.stop());
  b.persist.handled = { sess: 7 };
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0']]));
  assert.deepEqual(b.buildSnapshot().speech, { on: undefined, cmd: 7 });
});

test("a stop or another read while a reply's text is still being fetched means that reply is never read", async (t) => {
  const { b } = fakeBridge();
  t.after(() => b.stop());
  const spoken = [];
  const lookups = [];
  b.voice.speak = (text) => (spoken.push(text), true);
  b.voice.hush = () => spoken.push('(hush)');
  b.speechFor = (thread, which) => new Promise((resolve) => lookups.push(() => resolve(`${thread} ${which}`)));
  const hello = ['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0'];
  const settle = () => new Promise((r) => setTimeout(r, 20));
  b.onFrame(frame(1, [hello, ['C', 1, 'speak', 't1', 'last'], ['C', 2, 'hush']]));
  await settle();
  lookups[0]();
  await settle();
  assert.deepEqual(spoken, ['(hush)'], 'the stop came after the read, so nothing is read');
  assert.equal(b.buildSnapshot().speech.cmd, 2);
  b.onFrame(frame(2, [hello, ['C', 3, 'speak', 't1', '1'], ['C', 4, 'speak', 't1', '2']]));
  await settle();
  lookups[2]();
  lookups[1]();
  await settle();
  assert.deepEqual(spoken, ['(hush)', 't1 2'], 'only the later of two reads');
  assert.equal(b.buildSnapshot().speech.cmd, 4);
});

test('with the window closed, the end of a reading waits for the next update instead of sending one', (t) => {
  const { b } = fakeBridge();
  t.after(() => b.stop());
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 1, 1, 0, '', '', '0.1.0']]));
  assert.ok(b.publishNow());
  clearTimeout(b.publishTimer);
  b.publishTimer = null;
  b.voice.onSpeaking(false);
  assert.deepEqual(b.dirty, { important: false, minor: false, view: false });
  assert.equal(b.publishTimer, null, 'no update is due for it');
});

test("with the window open, a reading's start sends nothing of its own, nor does the end of one the addon never heard start", (t) => {
  const { b } = fakeBridge();
  t.after(() => b.stop());
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0']]));
  assert.ok(b.publishNow());
  clearTimeout(b.publishTimer);
  b.publishTimer = null;
  b.voice.onSpeaking(true);
  b.voice.onSpeaking(false);
  assert.deepEqual(b.dirty, { important: false, minor: false, view: false });
  assert.equal(b.publishTimer, null, 'an announcement read and done between updates costs none');
});

test('opening the window sends an update when a reading ended while it was closed, and only then', (t) => {
  const { b } = fakeBridge();
  t.after(() => b.stop());
  let speaking = true;
  Object.defineProperty(b.voice, 'speaking', { get: () => speaking });
  const hello = (flags) => ['H', 1, 'sess', 'ui1', 1, 1, 0, flags, '', '0.1.0'];
  const clean = () => {
    clearTimeout(b.publishTimer);
    b.publishTimer = null;
    b.dirty = { important: false, minor: false, view: false };
  };
  b.onFrame(frame(1, [hello('')]));
  assert.ok(b.publishNow(), 'the addon hears the reading start');
  clean();
  speaking = false;
  b.voice.onSpeaking(false);
  b.onFrame(frame(2, [hello('o')]));
  assert.ok(b.dirty.important, 'the speaker would still be red');
  assert.ok(b.publishNow());
  clean();
  b.onFrame(frame(3, [hello('')]));
  clean();
  b.onFrame(frame(4, [hello('o')]));
  assert.deepEqual(b.dirty, { important: false, minor: true, view: false }, 'the addon already knows it ended');
});

test('missing dictation explains itself in platform terms', () => {
  const { b } = fakeBridge();
  b.voice.canOmarchyDictate = () => false;
  b.voice.canTranscribe = () => false;
  assert.match(b.voice.dictationHint('darwin'), /macOS/, 'macOS gets macOS words');
  assert.doesNotMatch(b.voice.dictationHint('darwin'), /Omarchy/, "macOS isn't told to use Omarchy");
  assert.match(b.voice.dictationHint('linux'), /Omarchy/, 'Linux keeps the Omarchy hint');
  assert.throws(() => b.dictate('start'), (err) => err.message === b.voice.dictationHint());
  const noBackend = b.buildSnapshot().bridge;
  assert.equal(noBackend.dictation, undefined);
  assert.equal(noBackend.dictationHint, b.voice.dictationHint(), 'the addon is told what to show');
  b.voice.canOmarchyDictate = () => true;
  b.voice.backendName = () => 'voxtype';
  const withBackend = b.buildSnapshot().bridge;
  assert.equal(withBackend.dictation, 'omarchy-dictation (voxtype)');
  assert.equal(withBackend.dictationHint, undefined, 'no hint when dictation works');
  b.stop();
});

test('pacing: fast while reading, patient otherwise, reserve kept for alerts', () => {
  const { b } = fakeBridge(600);
  const hello = (flags, seq = 1) => frame(seq, [['H', 1, 'sess', 'ui1', 2, 1, 0, flags, 't1', '0.1.0', '600']]);
  b.onFrame(hello('oa'));
  b.publishNow('test'); // ack the hello
  b.lastPublishAt = Date.now();
  b.dirty = { important: false, minor: false, view: true };
  assert.ok(b.nextPublishDelay() <= 1500, 'reading: new reply text within 1.5s');
  b.client.flags = 'o';
  assert.ok(b.nextPublishDelay() >= 4500, 'window open but idle: ~5s');
  b.dirty = { important: false, minor: true, view: false };
  b.client.flags = '';
  assert.ok(b.nextPublishDelay() >= 55000, 'window closed: activity churn waits ~a minute');
  b.dirty = { important: true, minor: false, view: false };
  assert.ok(b.nextPublishDelay() <= 3000, 'window closed: a thread finishing still goes within 3s');
  // Low on slots: intervals stretch; at the reserve only alerts go.
  b.client.slotNext = 560; // 41 left of 600
  b.dirty = { important: false, minor: false, view: true };
  b.client.flags = 'oa';
  assert.ok(b.nextPublishDelay() >= 3500, 'scarce: reading updates stretch');
  b.client.slotNext = 590; // 11 left
  assert.equal(b.nextPublishDelay(), null, 'reserve: no view updates');
  b.dirty = { important: true, minor: false, view: false };
  assert.ok(b.nextPublishDelay() !== null, 'reserve: alerts still go');
  b.client.seq = 99; // an unacknowledged command
  assert.ok(b.nextPublishDelay() <= 400, 'acks always go right away');
  b.stop();
});

test('until it hears the addon, the bridge updates it as with the window closed, and says it does not know how many updates are left', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { b } = fakeBridge(600);
  t.after(() => b.stop());
  const status = () => {
    b.writeStatus();
    return JSON.parse(fs.readFileSync(b.statusFile, 'utf8'));
  };
  b.dirty.important = true;
  assert.ok(b.nextPublishDelay() <= 300, 'the first goes out at once, for an addon still in step with the last bridge');
  assert.ok(b.publishNow());
  assert.equal(status().slots.remaining, null);
  t.mock.timers.tick(1000);
  b.dirty.important = true;
  assert.ok(b.nextPublishDelay() <= 2000, `a thread finishing goes within a few seconds: ${b.nextPublishDelay()} ms`);
  b.dirty = { important: false, minor: true, view: false };
  assert.ok(b.nextPublishDelay() >= 55000, `an activity label waits about a minute: ${b.nextPublishDelay()} ms`);
  b.dirty = { important: false, minor: false, view: false };
  assert.equal(b.nextPublishDelay(), null, 'nothing changed, nothing sent');
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 3, 2, 0, '', '', '0.1.0', '600']]));
  assert.equal(status().slots.remaining, 598);
  b.dirty.important = true;
  b.client.ackedSeq = b.client.seq;
  t.mock.timers.tick(1000);
  assert.ok(b.nextPublishDelay() <= 3000, 'once heard, the usual pace');
});

test('a locked file backs the publish off instead of retrying in a loop', () => {
  const { b } = fakeBridge(600);
  const logs = [];
  b.log = (m) => logs.push(m);
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 2, 1, 0, 'oa', 't1', '0.1.0', '600']]));
  b.client.seq = 99; // a command the addon is waiting on
  try {
    const raise = b.bank.raise.bind(b.bank);
    b.bank.raise = () => {
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    };
    assert.equal(b.publishNow(), false);
    assert.ok(b.nextPublishDelay() >= 200, 'an unacknowledged command still waits for the retry');
    assert.equal(b.publishNow(), false);
    assert.ok(b.nextPublishDelay() >= 450, 'the wait grows');
    assert.ok(b.dirty.important, 'the update stays queued');
    b.bank.raise = raise;
    assert.ok(b.publishNow());
    assert.ok(b.nextPublishDelay() === null || b.nextPublishDelay() > 1000, 'no retry after it went through');
    assert.equal(logs.filter((l) => l.startsWith('publish failed')).length, 1);
    assert.ok(logs.some((l) => l.startsWith('publish recovered after 2 failed tries')));
  } finally {
    b.stop();
  }
});

test('slot manifests are identical and keep the live data out of addon-manager fingerprints', () => {
  const dir = tempAddons(3);
  const read = (i, f) => fs.readFileSync(path.join(dir, `AmpCode_S00${i}`, f), 'utf8');
  assert.equal(read(1, 'AmpCode_S001.toc'), read(3, 'AmpCode_S003.toc'));
  assert.doesNotMatch(read(1, 'AmpCode_S001.toc'), /Dependencies|Inbox\.lua/);
  // WowUp/CurseForge follow only self-closing <Script file="..."/> includes.
  const xml = read(1, 'Slot.xml');
  assert.match(xml, /<Script file="Inbox\.lua"><\/Script>/);
  assert.doesNotMatch(xml, /<(?:Include|Script)\s+file=["']((?:(?<!\.\.).)+)["']\s*\/>/is);
});

const at = (min) => new Date(Date.UTC(2026, 10, 1, 0, min)).toISOString();
const soon = (sec) => new Date(Date.now() + sec * 1000).toISOString();
const wait = () => new Promise((r) => setTimeout(r, 20));
const hello = (view = 't1') => ['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', view, '0.1.0'];

// Messages in the shapes Amp's /threads/{id}/messages returns.
const userMsg = (min, text) => ({ role: 'user', createdAt: at(min), content: [{ type: 'text', text }] });
const agentMsg = (min, blocks) => ({ role: 'assistant', createdAt: at(min), state: { type: 'complete' }, content: blocks });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const toolResult = (min, id, status) => ({ role: 'user', createdAt: at(min), content: [{ type: 'tool_result', toolUseID: id, run: { status } }] });

test('the open thread’s view comes from its transcript, and the game is told what Amp can’t do', () => {
  const { b } = fakeBridge();
  b.client = { session: 'sess', ui: 'ui1', ackedSeq: -1, flags: 'o', view: 't1', hashes: {} };
  put(b, { id: 't1', agentState: { state: 'awaiting_approval' } });
  const tr = transcriptFrom([
    userMsg(0, 'clean | up'),
    agentMsg(1, [{ type: 'text', text: 'Removing the build folder.' }, toolUse('TU-1', 'shell_command', { command: 'rm -rf build' })]),
    toolResult(1, 'TU-1', 'blocked-on-user'),
  ]);
  b.views.set('t1', { transcript: tr, fetchedAt: Date.now() });
  const snap = b.buildSnapshot();
  assert.deepEqual(snap.view.msgs.map((m) => [m.r, m.t]), [['u', 'clean || up'], ['a', 'Removing the build folder.']]);
  assert.deepEqual(snap.view.pending, { id: 'TU-1', kind: 'approval', what: 'Run a command', detail: 'rm -rf build', ext: true }, 'approved in the Amp app');
  assert.deepEqual([snap.threads[0].s, snap.threads[0].l], ['input', 'Needs your approval']);
  assert.deepEqual(snap.bridge.cant, { stop: true, model: true, approve: true, worktree: true });
  b.stop();
});

test('a question the agent asks is offered with its options, and the answer goes back as a message', async () => {
  const { b, calls } = fakeBridge();
  const tr = transcriptFrom([userMsg(0, 'pick a db'), agentMsg(1, [toolUse('TU-q', 'ask_user_choice', { question: 'Which | one?', options: ['Postgres | 16', { label: 'SQLite', description: 'one file' }] })])]);
  assert.deepEqual(pendingRequest(tr), {
    id: 'TU-q',
    kind: 'question',
    questions: [{ id: 'answer', h: '', q: 'Which || one?', custom: undefined, opts: [{ l: 'Postgres || 16', d: undefined, v: 'Postgres | 16' }, { l: 'SQLite', d: 'one file', v: 'SQLite' }] }],
  });
  delete b.amp.respondAnswers; // the client's own, which sends the answer
  b.onFrame(frame(1, [hello(), ['C', 1, 'answer', 't1', 'TU-q', 'answer', 'SQLite']]));
  await wait();
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [['send', 't1', 'SQLite']]);
  b.stop();
});

test('a picked model rides along with new; switching a thread’s model, stopping and approving say why they can’t', async () => {
  const { b, calls } = fakeBridge();
  b.onFrame(frame(1, [
    hello(),
    ['C', 1, 'new', 'p1', 'go', 'anthropic', 'anthropic/claude-opus-5-5'],
    ['C', 2, 'new', 'p1', 'auto'],
    ['C', 3, 'new', 'p1', 'hard', '', '', 'high'],
    ['C', 4, 'new', 'p1', 'branch it', 'openai', 'openai/gpt-x', 'high', '1'],
    ['C', 5, 'model', 't1', 'openai', 'openai/gpt-y'],
    ['C', 6, 'stop', 't1'],
    ['C', 7, 'approve', 't1', 'TU-1', 'accept'],
  ]));
  await wait();
  const news = calls.filter((c) => c[0] === 'new');
  assert.deepEqual(news.find((c) => c[2] === 'go')[4], { model: { instanceId: 'anthropic', model: 'anthropic/claude-opus-5-5' } });
  assert.deepEqual(news.find((c) => c[2] === 'auto')[4], {}, 'no pick: Amp picks');
  assert.deepEqual(news.find((c) => c[2] === 'hard')[4], { effort: 'high' }, 'only a level picked: on the default model');
  assert.deepEqual(news.find((c) => c[2] === 'branch it')[4], { model: { instanceId: 'openai', model: 'openai/gpt-x' }, effort: 'high' }, 'an old addon’s worktree flag is ignored');
  const failed = Object.fromEntries(b.results.filter((r) => r.ok === false).map((r) => [r.id, r.msg]));
  assert.match(failed[5], /new thread/);
  assert.match(failed[6], /Stop it in the Amp app/);
  assert.match(failed[7], /Approve it in the Amp app/);
  b.stop();
});

test('the model list is only sent while the addon reports a different one, with the skills every model shares', () => {
  const { b } = fakeBridge();
  b.amp.models = {
    startModel: 'anthropic/a',
    models: [
      { id: 'anthropic/a', name: 'A | B', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'anthropic/b', name: 'B', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'anthropic/n', name: 'N' },
      { id: 'openai/o', name: 'O', efforts: ['low', 'max'], defaultEffort: 'max' },
    ],
  };
  b.amp.skills = [{ name: 'deploy', description: 'Ship | it' }];
  b.onFrame(frame(1, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0', '8']]));
  const snap = b.buildSnapshot();
  assert.deepEqual(snap.models.g, [{
    e: '',
    x: [
      { k: 'effort', d: 'high', o: [{ i: 'low', l: 'Low' }, { i: 'high', l: 'High' }] },
      { k: 'effort', d: 'max', o: [{ i: 'low', l: 'Low' }, { i: 'max', l: 'Max' }] },
    ],
    p: [
      { i: 'anthropic', n: 'Anthropic', m: [{ s: 'anthropic/a', l: 'A || B', r: 1 }, { s: 'anthropic/b', l: 'B', r: 1 }, { s: 'anthropic/n', l: 'N', r: undefined }] },
      { i: 'openai', n: 'OpenAI', m: [{ s: 'openai/o', l: 'O', r: 2 }] },
    ],
    c: [{ t: '$deploy', d: 'Ship || it' }],
  }], 'grouped by provider; models with the same levels share a set; one skill list for all');
  assert.deepEqual([snap.projects[0].dm, snap.projects[0].de], ['anthropic\tanthropic/a', 'high'], 'Amp’s start model is the default');
  b.onFrame(frame(2, [['H', 1, 'sess', 'ui1', 1, 1, 0, 'o', '', '0.1.0', '8', snap.models.h]]));
  assert.equal(b.buildSnapshot().models, undefined, 'the addon has this list');
  b.amp.skills.push({ name: 'fmt' });
  assert.ok(b.buildSnapshot().models, 'a new skill sends the list again');
  b.amp.models = null;
  assert.deepEqual(b.buildSnapshot().models.g, [], 'no models clears the list');
  b.stop();
});

test('the message box suggests each skill once, with a short description', () => {
  const list = commandList([
    { name: 'review', description: 'Review | the diff' },
    { name: 'Review', description: 'the same name' },
    { name: 'not a name', description: 'spaces' },
    { name: 'wordy', description: `First line\n\n  second   line ${'x'.repeat(100)}` },
    { name: 'quiet' },
    null,
  ]);
  assert.deepEqual(list.map((c) => c.t), ['$review', '$wordy', '$quiet']);
  assert.equal(list[0].d, 'Review || the diff', 'escaped for the game');
  assert.equal(list[1].d.includes('\n'), false);
  assert.ok(list[1].d.startsWith('First line second line x'));
  assert.equal(Array.from(list[1].d).length, 60, 'descriptions are kept short');
  assert.ok(list[1].d.endsWith('…'));
  assert.equal(list[2].d, undefined, 'no description, no field');
  assert.equal(commandList(Array.from({ length: 500 }, (_, i) => ({ name: `s${i}` }))).length, 200, 'the list is capped');
  assert.deepEqual(commandList(undefined), []);
});

test('a finished turn or a question is announced; a sub-thread’s and a snoozed thread’s are not', () => {
  const { b } = fakeBridge();
  b.amp.on('change', (ev) => b.onAmpChange(ev));
  const said = [];
  b.announce = async (t, s) => said.push([t.id, s]);
  put(b, { id: 'w', agentState: { state: 'working' } }, { id: 'sub', mainThreadID: 'w', agentState: { state: 'working' } }, { id: 'z', agentState: { state: 'working' } });
  b.amp.marks.snoozes.z = { kind: 'indefinite' };
  put(b, { id: 'w', updatedAt: soon(1) }, { id: 'sub', mainThreadID: 'w', updatedAt: soon(1) }, { id: 'z', updatedAt: soon(1) });
  assert.deepEqual(said, [['w', 'open']]);
  put(b, { id: 'w', agentState: { state: 'awaiting_approval' }, updatedAt: soon(2) });
  assert.deepEqual(said, [['w', 'open'], ['w', 'input']]);
  b.stop();
});

test('a sub-thread is listed only while it works; a thread another thread started is a thread of its own', () => {
  const { b } = fakeBridge();
  put(b, { id: 'busy-kid', mainThreadID: 't1', agentState: { state: 'working' } }, { id: 'idle-kid', mainThreadID: 't1' }, { id: 'started', parentThreadID: 't1' });
  const rows = b.buildSnapshot().threads;
  assert.deepEqual(rows.map((r) => r.id).sort(), ['busy-kid', 'started', 't1']);
  assert.equal(rows.find((r) => r.id === 'busy-kid').sa, true, 'grouped under its listed main thread');
  assert.equal(rows.find((r) => r.id === 'started').sa, undefined);
  b.writeStatus();
  assert.equal(JSON.parse(fs.readFileSync(b.statusFile, 'utf8')).amp.threads, 2, 'sub-threads are not counted');
  b.stop();
});

test('threads say which machine they run on: this computer, another host, or an orb', () => {
  const { b } = fakeBridge();
  put(b, { id: 'here', hostname: os.hostname() }, { id: 'away', hostname: 'laptop | 2' }, { id: 'cloud' });
  const snap = b.buildSnapshot();
  const env = (id) => snap.threads.find((r) => r.id === id).env;
  assert.deepEqual([env('here'), env('away'), env('cloud')], [undefined, 'laptop || 2', 'Orb']);
  assert.deepEqual(snap.bridge.envs.map((e) => [e.label, e.n, e.local]), [['this computer', 1, true], ['Orb', 2, undefined], ['laptop || 2', 1, undefined]]);
  b.stop();
});

test('snoozing from the game goes to Amp, and the thread shows as snoozed until it is needed', async () => {
  const { b } = fakeBridge();
  const patched = [];
  b.amp.organize = async (id, change) => patched.push([id, change]);
  put(b, { id: 't1' });
  b.onFrame(frame(1, [hello(), ['C', 1, 'snooze', 't1', 'needed']]));
  await wait();
  assert.deepEqual(patched, [['t1', { snooze: 'next_message' }]]);
  const row = b.buildSnapshot().threads[0];
  assert.deepEqual([row.s, row.w], ['snoozed', undefined], 'no wake time to show');
  assert.equal(b.results.at(-1).msg, "Snoozed: until I'm needed");
  b.stop();
});

// A lead thread with an idle and a busy sub-thread, as Amp's thread list gives them.
function family(b) {
  const recent = new Date(Date.now() - 60000).toISOString();
  put(b,
    { id: 'lead', title: 'Lead | the work', createdAt: at(0) },
    { id: 'idle', title: 'A | b' + 'c'.repeat(100), mainThreadID: 'lead', parentThreadID: 'lead', createdAt: at(1), updatedAt: recent },
    { id: 'busy', title: 'Busy', mainThreadID: 'lead', parentThreadID: 'lead', agentState: { state: 'working', updatedAt: at(3) }, createdAt: at(2) },
  );
  const update = (id, change) => put(b, { ...b.raws.get(id), ...change });
  return { update, recent };
}

function view(b, id) {
  b.client = { session: 'sess', ui: 'ui1', ackedSeq: -1, flags: 'o', view: id, hashes: {} };
  return b.buildSnapshot();
}

test('the open thread’s family: its children, its parent, and its own header when the list leaves it out', () => {
  const { b } = fakeBridge();
  const { recent } = family(b);
  const long = 'A || b' + 'c'.repeat(75);

  const lead = view(b, 'lead');
  assert.equal(lead.threads.find((t) => t.id === 'busy').sa, true, 'a busy child can be grouped under the listed parent');
  assert.deepEqual(lead.fam, {
    id: 'lead',
    me: undefined,
    up: undefined,
    kids: [
      { id: 'idle', t: long, s: 'open', k: 'sub', env: undefined },
      { id: 'busy', t: 'Busy', s: 'working', k: 'sub', env: undefined },
    ],
  }, 'children in start order; a title is cut to 80 characters, then escaped');

  const idle = view(b, 'idle');
  assert.ok(!idle.threads.some((t) => t.id === 'idle'), 'an idle sub-thread is not listed');
  assert.deepEqual(idle.fam.up, { id: 'lead', t: 'Lead || the work', s: 'open', k: 'sub', env: undefined });
  assert.equal(idle.fam.kids, undefined);
  const me = idle.fam.me;
  assert.deepEqual([me.id, me.title, me.p, me.s, me.l], ['idle', 'A || b' + 'c'.repeat(100), 'p1', 'open', 'Finished'], 'the header a list row would give');
  assert.equal(me.u, Math.floor(Date.parse(recent) / 1000));
  assert.equal(me.last, undefined);

  const busy = view(b, 'busy');
  assert.ok(busy.threads.some((t) => t.id === 'busy'), 'a working sub-thread is listed');
  assert.equal(busy.fam.me, undefined, 'so it needs no header of its own');
  assert.equal(busy.fam.up.id, 'lead');

  const lone = view(b, 't1');
  assert.equal(lone.fam, undefined, 'a listed thread with no relatives has no family part');
  assert.equal(lone.x.f, '');
  b.stop();
});

test('a relative on another machine is named with it, and a parent the bridge can’t see is still shown', () => {
  const { b } = fakeBridge();
  family(b);
  put(b, { id: 'helper', title: 'Helper', parentThreadID: 'lead', hostname: 'laptop | 2', createdAt: at(5) }, { id: 'stray', title: 'Stray', parentThreadID: 'T-gone', createdAt: at(5) });
  assert.deepEqual(view(b, 'lead').fam.kids.at(-1), { id: 'helper', t: 'Helper', s: 'open', k: 'child', env: 'laptop || 2' });
  assert.deepEqual(view(b, 'helper').fam.up, { id: 'lead', t: 'Lead || the work', s: 'open', k: 'child', env: 'Orb' });
  assert.deepEqual(view(b, 'stray').fam.up, { id: undefined, t: "A thread the bridge can't see", s: undefined, k: 'child', env: undefined });
  b.stop();
});

test('the family part keeps its hash through replies and a child’s tool calls, and a hidden child’s update costs no publish', () => {
  const { b } = fakeBridge();
  const { update } = family(b);
  const leadTr = transcriptFrom([agentMsg(4, [{ type: 'text', text: 'one' }])]);
  b.views.set('lead', { transcript: leadTr, fetchedAt: Date.now() });
  const first = view(b, 'lead');

  leadTr.messages.push({ role: 'assistant', text: 'two', createdAt: at(5) });
  b.views.set('busy', { transcript: transcriptFrom([userMsg(2, 'go'), agentMsg(3, [toolUse('TU-1', 'shell_command', { command: 'ls' })])]), fetchedAt: Date.now() });
  update('busy', { updatedAt: soon(1) });
  const later = b.buildSnapshot();
  assert.notEqual(later.x.v, first.x.v, 'the transcript changed');
  assert.equal(later.threads.find((t) => t.id === 'busy').l, 'Running ls', 'the child’s activity changed');
  assert.equal(later.x.f, first.x.f);

  b.amp.on('change', (ev) => b.onAmpChange(ev));
  assert.ok(b.publishNow());
  update('idle', { updatedAt: soon(2) });
  assert.equal(b.publishNow(), false, 'a hidden child’s update with nothing shown changed');
  update('idle', { title: 'Renamed', updatedAt: soon(3) });
  assert.ok(b.publishNow(), 'its new title is shown, so it goes');

  update('idle', { agentState: { state: 'working' }, updatedAt: soon(4) });
  assert.notEqual(b.buildSnapshot().x.f, first.x.f, 'a child starting work changes the family');
  b.stop();
});

test('the family part is left out of later slots while the addon holds it, never out of slots 1-3', () => {
  const { b, dir } = fakeBridge();
  const { update } = family(b);
  const slot = (i) => fs.readFileSync(path.join(dir, `AmpCode_S${String(i).padStart(3, '0')}`, 'Inbox.lua'), 'latin1');
  const helloFor = (seq, x = {}) => b.onFrame(frame(seq, [['H', 1, 'sess', 'ui1', 4, 1, b.lastGen, 'o', 'idle', '0.1.0', '8', '', x.l || '', x.p || '', x.v || '', x.f || '']]));
  helloFor(1);
  const first = b.buildSnapshot();
  assert.ok(b.publishNow('test'));
  // Its next hello says it applied that snapshot.
  helloFor(2, first.x);
  assert.equal(b.client.hashes.fam, first.x.f);
  assert.ok(b.publishNow('test'));
  for (const i of [1, 2, 3]) assert.match(slot(i), /fam=\{id="idle"/, `slot ${i} is complete`);
  assert.doesNotMatch(slot(4), /fam=/, 'no second copy of the family');
  assert.match(slot(4), /same="pvf"/);

  // The parent starts a run: the family changed, so the addon's copy is stale.
  update('lead', { agentState: { state: 'working' }, updatedAt: soon(1) });
  assert.ok(b.publishNow('test'));
  assert.match(slot(4), /fam=\{id="idle"/, 'a changed family is sent');
  assert.equal(b.client.hashes.fam, null, 'and the old hash is no longer trusted');
  b.stop();
});
