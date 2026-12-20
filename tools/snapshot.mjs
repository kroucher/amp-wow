// Build a snapshot as the bridge would and write it as a slot file, without touching
// the game. Used by tools/smoke.lua and for eyeballing payloads.
//   node tools/snapshot.mjs [out.lua] [--view <threadId|first>] [--demo]
// It reads your threads from Amp with the bridge's token (`amp-wow token`). --demo
// feeds made-up threads through the same code instead, so it needs no token.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge } from '../bridge/src/bridge.js';
import { normalizeThread, transcriptFrom } from '../bridge/src/amp.js';
import { luaAssignment } from '../bridge/src/luaser.js';

const out = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(os.tmpdir(), 'ampsnap.lua');
const viewArg = process.argv.includes('--view') ? process.argv[process.argv.indexOf('--view') + 1] : 'first';
const demo = process.argv.includes('--demo');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ampsnap-'));
const bridge = new Bridge({ addonsDir: tmp, config: {}, log: () => {}, stateDir: tmp });

if (demo) feedDemo(bridge.amp);
else {
  bridge.amp.start();
  await new Promise((r) => setTimeout(r, 4000));
  if (bridge.amp.state !== 'connected') {
    console.error(`couldn't read threads from Amp: ${bridge.amp.error || bridge.amp.state}. Run \`amp-wow token\`, or pass --demo.`);
    process.exit(1);
  }
}
// A top-level thread: a sub-thread isn't in the list unless it's busy, and the smoke test needs the view's row.
const threads = [...bridge.amp.threads.values()].filter((t) => !t.mainId && !t.archived).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
const viewId = viewArg === 'first' ? threads[0]?.id : viewArg;
bridge.client = { session: 'test', ui: 'test', seq: 1, ackedSeq: -1, flags: 'o', view: viewId, slotNext: 1 };
for (const t of threads.slice(0, 6)) await bridge.refreshView(t.id, true);
await bridge.refreshView(viewId, true);
const snap = { v: 1, gen: Date.now(), now: Math.floor(Date.now() / 1000), nextSig: 2, ack: { ui: 'test', seq: 1 }, key: bridge.stripKeys.hex, ...bridge.buildSnapshot() };
const buf = luaAssignment('AmpCode_Inbox', snap);
fs.writeFileSync(out, buf);
console.log(`wrote ${out}: ${buf.length} bytes, ${snap.threads.length} threads, view ${viewId} (${snap.view?.msgs?.length ?? 0} messages)`);
fs.writeFileSync(out.replace(/\.lua$/, '.view'), viewId || '');
bridge.amp.stop();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(0);

// Made-up threads in the shapes Amp's API returns: a finished thread with a transcript,
// one at work with a busy sub-thread, one waiting on approval, one on another machine,
// one that stopped on an error, and a thread another thread started. A thread with
// this computer's host name runs here; one without any runs in an orb.
function feedDemo(amp) {
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const repo = (name) => [{ url: `https://github.com/example/${name}` }];
  const here = os.hostname();
  const base = { createdAt: ago(240), stats: { messageCount: 6, userMessageCount: 2 } };
  const raw = [
    { ...base, id: 'T-demo-0001', hostname: here, title: 'Fix the login redirect loop', projectID: 'P-web', repositories: repo('web'), agentState: { state: 'idle', updatedAt: ago(1) }, updatedAt: ago(1), unread: true },
    { ...base, id: 'T-demo-0002', title: 'Add rate limits to the API', projectID: 'P-api', repositories: repo('api'), agentState: { state: 'working', updatedAt: ago(6) }, updatedAt: ago(4),
      subThreads: [{ id: 'T-demo-0003', title: 'Survey the middleware', agentState: { state: 'working', updatedAt: ago(4) }, createdAt: ago(5), updatedAt: ago(1) }] },
    { ...base, id: 'T-demo-0004', hostname: here, title: 'Clean up old build output', projectID: 'P-web', repositories: repo('web'), agentState: { state: 'awaiting_approval', updatedAt: ago(2) }, updatedAt: ago(2) },
    { ...base, id: 'T-demo-0005', title: 'Profile the importer', projectID: 'P-api', repositories: repo('api'), hostname: 'laptop', agentState: { state: 'idle' }, updatedAt: ago(90), pinned: true },
    { ...base, id: 'T-demo-0006', hostname: here, title: 'Upgrade the test runner', projectID: 'P-web', repositories: repo('web'), agentState: { state: 'error', updatedAt: ago(30) }, updatedAt: ago(30) },
    { ...base, id: 'T-demo-0007', title: 'Write the release notes', parentThreadID: 'T-demo-0001', agentState: { state: 'idle' }, updatedAt: ago(20) },
  ];
  const text = (role, min, s) => ({ role, createdAt: ago(min), state: role === 'assistant' ? { type: 'complete' } : undefined, content: [{ type: 'text', text: s }] });
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const done = (min, ...ids) => ({ role: 'user', createdAt: ago(min), content: ids.map((id) => ({ type: 'tool_result', toolUseID: id, run: { status: 'done' } })) });
  const messages = {
    'T-demo-0001': [
      text('user', 12, 'Users bounce between /login and /home after their session expires. Find out why and fix it.'),
      { role: 'assistant', createdAt: ago(11), state: { type: 'complete' }, content: [{ type: 'text', text: "I'll reproduce it with an expired session first." }, use('TU-1', 'set_thread_status', { status: 'Tracing session cookie refresh' }), use('TU-2', 'shell_command', { command: 'npm test -- auth' }), use('TU-3', 'edit_file', { path: 'src/session.ts' })] },
      done(5, 'TU-1', 'TU-2', 'TU-3'),
      text('assistant', 3, "**Fixed the redirect loop.** The refresh handler set the new cookie on `/api` only, so `/home` still saw the expired one and sent people back to `/login`.\n\n- The cookie now uses `path=/`.\n- A regression test covers an expired session.\n\nAll auth tests pass."),
    ],
    'T-demo-0002': [
      text('user', 6, 'Add per-key rate limits to the public API, 100 requests a minute.'),
      { role: 'assistant', createdAt: ago(1), state: { type: 'streaming' }, content: [{ type: 'thinking', thinking: '' }, use('TU-4', 'Task', { prompt: 'Survey the middleware' })] },
    ],
    'T-demo-0004': [
      text('user', 3, 'Delete the old build output.'),
      { role: 'assistant', createdAt: ago(2), state: { type: 'complete' }, content: [{ type: 'text', text: 'Removing the build folder.' }, use('TU-5', 'shell_command', { command: 'rm -rf build' })] },
      { role: 'user', createdAt: ago(2), content: [{ type: 'tool_result', toolUseID: 'TU-5', run: { status: 'blocked-on-user' } }] },
    ],
    'T-demo-0006': [text('user', 35, 'Upgrade vitest to the latest version.'), { ...text('assistant', 30, 'The provider stopped the request.'), state: { type: 'error' } }],
  };
  amp.models = {
    startModel: 'anthropic/claude-opus-5-5',
    models: [
      { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'openai/gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'google-vertex/gemini-4-neon', name: 'Gemini 4 Neon' },
    ],
  };
  amp.skills = [
    { name: 'code-review', description: 'Review the current changes for bugs.' },
    { name: 'deploy', description: 'Deploy the app to staging.' },
  ];
  amp.threadProjection = async (id) => transcriptFrom(messages[id] || []);
  amp.apply(raw.flatMap((t) => normalizeThread(t)));
  amp.setState('connected');
}
