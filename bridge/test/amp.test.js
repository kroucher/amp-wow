import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AmpClient, normalizeThread, threadStatus, transcriptFrom, activityLabel, runSummary, modelChoices, defaultModel, projectsFrom, newMessageId, INACTIVE_MS, NO_PROJECT } from '../src/amp.js';
import { parseUsage } from '../src/usage.js';

const T0 = Date.UTC(2026, 11, 20, 1, 0, 0);
const iso = (sec) => new Date(T0 + sec * 1000).toISOString();

// Messages in the shapes /api/v2/threads/{id}/messages returns.
const user = (sec, text, id = `M-u${sec}`) => ({ role: 'user', protocolMessageID: id, createdAt: iso(sec), content: [{ type: 'text', text }] });
const results = (sec, ...rs) => ({ role: 'user', createdAt: iso(sec), content: rs.map(([id, status]) => ({ type: 'tool_result', toolUseID: id, run: { status, result: 'ok' } })) });
const said = (sec, blocks, state = 'complete') => ({ role: 'assistant', protocolMessageID: `M-a${sec}`, createdAt: iso(sec), state: { type: state }, content: blocks });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });

test('a transcript keeps the latest turn’s tools with their status, and its status line', () => {
  const tr = transcriptFrom([
    user(0, 'old ask'),
    said(5, [use('TU-old', 'shell_command', { command: 'ls' })]),
    results(6, ['TU-old', 'done']),
    user(60, 'fix the login bug'),
    said(62, [{ type: 'thinking', thinking: '…' }, use('TU-s', 'set_thread_status', { status: 'Tracing session cookie' }), use('TU-1', 'shell_command', { command: 'npm test\n--watch' })]),
    results(70, ['TU-s', 'done'], ['TU-1', 'done']),
    said(71, [use('TU-2', 'edit_file', { path: 'C:\\repo\\src\\login.js' }), use('TU-3', 'edit_file', { path: '/repo/src/session.js' }), use('TU-4', 'shell_command', { command: 'npm run lint' })]),
    results(80, ['TU-2', 'done'], ['TU-3', 'error']),
  ]);
  assert.deepEqual(tr.messages.map((m) => [m.role, m.text]), [['user', 'old ask'], ['user', 'fix the login bug']]);
  assert.deepEqual(tr.tools.map((t) => [t.id, t.status]), [['TU-1', 'done'], ['TU-2', 'done'], ['TU-3', 'stopped'], ['TU-4', 'running']], 'set_thread_status is the status line, not a tool');
  assert.equal(tr.status, 'Tracing session cookie');
  assert.equal(tr.turnStart, iso(60));
  assert.equal(tr.pending, null);
  assert.equal(activityLabel(tr), 'Tracing session cookie');
  assert.equal(activityLabel({ ...tr, status: null }), 'Running npm run lint', 'the newest running tool');
  assert.equal(
    runSummary(tr, { working: true, now: T0 + 125000 }),
    'This run so far: 2 commands · edited 2 files (login.js, session.js) · 1m 05s',
  );
  assert.equal(runSummary(tr), 'Last run: 2 commands · edited 2 files (login.js, session.js) · 11s');
});

test('a question the agent is waiting on, or a tool blocked on the user, is pending', () => {
  const asking = transcriptFrom([
    user(0, 'pick a db'),
    said(3, [{ type: 'text', text: 'Two options.' }, use('TU-q', 'ask_user_choice', { question: 'Which one?', options: ['Postgres', { label: 'SQLite', description: 'file' }], allowOther: true })]),
  ]);
  assert.deepEqual(asking.pending, {
    id: 'TU-q',
    kind: 'question',
    questions: [{ id: 'answer', question: 'Which one?', options: [{ label: 'Postgres' }, { label: 'SQLite', description: 'file' }], custom: true }],
  });
  assert.equal(transcriptFrom([user(0, 'pick a db'), said(3, [use('TU-q', 'ask_user_choice', { question: 'Q', options: ['a'] })]), results(9, ['TU-q', 'done'])]).pending, null, 'answered');

  const blocked = transcriptFrom([user(0, 'clean up'), said(2, [use('TU-b', 'shell_command', { command: 'rm -rf build' })]), results(3, ['TU-b', 'blocked-on-user'])]);
  assert.deepEqual(blocked.pending, { id: 'TU-b', kind: 'approval', what: 'Run a command', detail: 'rm -rf build', tool: 'shell_command' });
  assert.equal(blocked.tools[0].status, 'blocked');
});

test('the suggested replies at the end of the latest reply come out of its text, without their bold marks', () => {
  const block = '<suggested-replies>\n**Run the migration** on staging first\nYes, add the index too\n</suggested-replies>\n';
  const tr = transcriptFrom([
    user(0, 'go'),
    said(1, [{ type: 'text', text: `Done.\n\n${block}` }]),
  ]);
  assert.equal(tr.messages.at(-1).text, 'Done.');
  assert.deepEqual(tr.suggestions, ['Run the migration on staging first', 'Yes, add the index too']);

  // A later reply in the turn without any replaces them; a new message clears them.
  assert.deepEqual(transcriptFrom([user(0, 'go'), said(1, [{ type: 'text', text: `One.\n${block}` }]), said(2, [{ type: 'text', text: 'Two.' }])]).suggestions, []);
  assert.deepEqual(transcriptFrom([user(0, 'go'), said(1, [{ type: 'text', text: `One.\n${block}` }]), user(2, 'next')]).suggestions, []);

  // Only a block on its own line at the end counts.
  const quoted = `Write \`<suggested-replies>\` at the end, like:\n${block}\nThat's all.`;
  const kept = transcriptFrom([user(0, 'go'), said(1, [{ type: 'text', text: quoted }])]);
  assert.equal(kept.messages.at(-1).text, quoted);
  assert.deepEqual(kept.suggestions, []);

  // A block still streaming in is cut from the text already.
  const live = transcriptFrom([user(0, 'go'), said(1, [{ type: 'text', text: 'Done.\n\n<suggested-replies>\n**Run' }], 'streaming')]);
  assert.equal(live.messages.at(-1).text, 'Done.');
});

test('a reply still streaming is marked, and a turn that stopped on an error says so', () => {
  const tr = transcriptFrom([user(0, 'go'), said(2, [{ type: 'text', text: 'Work' }], 'streaming')]);
  assert.equal(tr.messages.at(-1).streaming, true);
  assert.equal(activityLabel(tr), 'Writing a reply');
  const failed = transcriptFrom([user(0, 'go'), said(2, [{ type: 'text', text: 'Rate limited.' }], 'error')]);
  assert.equal(failed.error, 'Rate limited.');
});

test('an idle thread goes inactive after 72 hours, unless it is pinned or was reopened since', () => {
  const now = T0 + INACTIVE_MS + 60000;
  const t = { state: 'idle', updatedAt: iso(0) };
  assert.equal(threadStatus(t, T0 + INACTIVE_MS - 60000), 'open');
  assert.equal(threadStatus(t, now), 'settled');
  assert.equal(threadStatus({ ...t, pinned: true }, now), 'open');
  assert.equal(threadStatus({ ...t, reopenedAt: now - 1000 }, now), 'open');
  assert.equal(threadStatus({ ...t, state: 'error', updatedAt: iso(INACTIVE_MS / 1000) }, now), 'failed');
  assert.equal(threadStatus({ ...t, archived: true, state: 'working' }, now), 'archived');
});

test('projects are named after their repository, in full only when two share a name', () => {
  const list = [];
  for (const raw of [
    { id: 'a', projectID: 'p1', repositories: [{ url: 'https://github.com/acme/web.git' }] },
    { id: 'b', projectID: 'p2', repositories: [{ url: 'https://github.com/other/web' }] },
    { id: 'c', projectID: 'p3', repositories: [{ url: 'git@github.com:acme/api.git' }] },
    { id: 'd' },
  ]) normalizeThread(raw, list);
  const names = Object.fromEntries([...projectsFrom(list).values()].map((p) => [p.id, p.name]));
  assert.deepEqual(names, { p1: 'acme/web', p2: 'other/web', p3: 'api', [NO_PROJECT]: 'No project' });
});

test('usage lines become bars of the share used, with the reset time when Amp gives one', () => {
  const now = Date.UTC(2026, 11, 20);
  const out = parseUsage(
    [
      'Signed in as someone@example.com',
      '**Amp Megawatt Tier:** agent usage $0.00 of $20.00 remaining (0%), orb usage 646.7h of 750h a1.small orb hours remaining (86%) - period 2026-12-13 to 2027-01-13, ends in 23 days',
      '**Workspace acme:** $0.00 remaining - https://ampcode.com/workspaces/acme',
      '**Claude Subscription:** weekly limit 93% remaining, resets in 1 day (2026-12-22T11:00Z); last seen 8 minutes ago while Amp used it - https://ampcode.com/settings/model-routing',
      '**All-time orbs started:** 10',
      '- Models served by Amp: the token list price.',
    ].join('\r\n'),
    now,
  );
  assert.deepEqual(out.map((e) => e.name), ['Amp Megawatt Tier', 'Workspace acme', 'Claude Subscription']);
  const [tier, ws, claude] = out;
  assert.deepEqual(tier.windows.map((w) => [w.label, w.used]), [['Agent usage $0.00 of $20.00 left', 100], ['Orb usage 646.7h of 750h a1.small orb hours left', 14]]);
  assert.equal(tier.windows[0].resets, Date.parse('2027-01-13T00:00:00') / 1000);
  assert.deepEqual([ws.windows, ws.note], [[], '$0.00 remaining']);
  assert.deepEqual(claude.windows, [{ label: 'Weekly limit', used: 7, resets: Date.parse('2026-12-22T11:00Z') / 1000 }]);
});

test('model choices are every available model, grouped by provider, with the efforts the API takes', () => {
  // As `amp models --json` lists them: only Amp's start model has startsNewThreads.
  const list = {
    staffPick: 'anthropic/claude-opus-5-5',
    startModel: 'openai/gpt-6.3-astra',
    models: [
      { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', startsNewThreads: false },
      { id: 'openai/gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: ['medium', 'high', 'persistent'], defaultEffort: 'medium', startsNewThreads: true },
      { id: 'anthropic/claude-haiku-5-5', name: 'Claude Haiku 5.5', startsNewThreads: false },
      { id: 'openai/gpt-old', name: 'Old', available: false },
      { id: 'google-vertex/gemini-x', name: 'Gemini X', efforts: ['persistent'], defaultEffort: 'persistent', startsNewThreads: false },
    ],
  };
  const choices = modelChoices(list);
  assert.deepEqual(choices.map((c) => [c.model, c.provider]), [
    ['anthropic/claude-opus-5-5', 'Anthropic'],
    ['anthropic/claude-haiku-5-5', 'Anthropic'],
    ['openai/gpt-6.3-astra', 'OpenAI'],
    ['google-vertex/gemini-x', 'Google'],
  ]);
  assert.deepEqual(choices[0].effort.options.map((o) => o.label), ['Low', 'High', 'Extra high']);
  assert.equal(choices[1].effort, undefined);
  assert.deepEqual(choices[2].effort.options.map((o) => o.id), ['medium', 'high'], 'a level POST /threads refuses is left out');
  assert.equal(choices[3].effort, undefined, 'and a model left with none has no picker');
  assert.deepEqual(defaultModel(list), { instanceId: 'openai', model: 'openai/gpt-6.3-astra', effort: 'medium' });
  assert.equal(defaultModel({ staffPick: 'anthropic/claude-haiku-5-5', models: list.models }).model, 'anthropic/claude-haiku-5-5');
  assert.equal(defaultModel(null), null);
});

test('message ids are M- and 22 letters or digits', () => {
  assert.match(newMessageId(), /^M-[A-Za-z0-9]{22}$/);
  assert.notEqual(newMessageId(), newMessageId());
});

// A client whose fetch answers from `answer(method, path, body)` and records each call.
function fakeClient(answer = () => ({})) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname + u.search, body, auth: init.headers.authorization });
    const { status = 200, data = {} } = answer(init.method, u.pathname, body) || {};
    return { status, ok: status < 300, text: async () => JSON.stringify(data), headers: new Headers() };
  };
  const amp = new AmpClient({ tokenProvider: async () => 'tok', baseUrl: 'https://amp.example/', fetchImpl });
  return { amp, calls };
}

const listed = (...raws) => raws.flatMap((r) => normalizeThread({ agentState: { state: 'idle' }, createdAt: iso(0), updatedAt: iso(0), stats: { userMessageCount: 1 }, ...r }));

test('a snooze goes to Amp in its own words and shows at once', async () => {
  const { amp, calls } = fakeClient();
  amp.apply(listed({ id: 'T-1' }), T0);
  await amp.snooze('T-1', { until: new Date(T0 + 3600000) });
  await amp.snooze('T-1', { kind: 'needed' });
  await amp.snooze('T-1', { kind: 'indefinite' });
  await amp.unsnooze('T-1');
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.body.snooze]), [
    ['PATCH', '/api/v2/experimental/threads/T-1', { until: new Date(T0 + 3600000).toISOString() }],
    ['PATCH', '/api/v2/experimental/threads/T-1', 'next_message'],
    ['PATCH', '/api/v2/experimental/threads/T-1', 'indefinite'],
    ['PATCH', '/api/v2/experimental/threads/T-1', 'off'],
  ]);
  assert.equal(calls[0].auth, 'Bearer tok');
  await amp.snooze('T-1', { kind: 'indefinite' });
  assert.equal(threadStatus(amp.threads.get('T-1')), 'snoozed');
});

test('a snooze until needed ends when the agent’s turn ends or the user writes, and a timed one when its time comes', () => {
  const { amp } = fakeClient();
  amp.marks.snoozes = { 'T-1': { kind: 'needed' }, 'T-2': { kind: 'needed' }, 'T-3': { until: T0 + 1000 }, 'T-4': { kind: 'indefinite' } };
  amp.apply(listed({ id: 'T-1', agentState: { state: 'working' } }, { id: 'T-2' }, { id: 'T-3' }, { id: 'T-4', agentState: { state: 'working' } }), T0);
  assert.deepEqual(Object.keys(amp.marks.snoozes), ['T-1', 'T-2', 'T-3', 'T-4']);
  let saved = 0;
  amp.on('marks', () => saved++);
  amp.apply(listed({ id: 'T-1' }, { id: 'T-2', stats: { userMessageCount: 2 } }, { id: 'T-3' }, { id: 'T-4' }), T0 + 2000);
  assert.deepEqual(Object.keys(amp.marks.snoozes), ['T-4'], 'only a snooze until woken outlives new work');
  assert.equal(saved, 1);
  assert.equal(threadStatus(amp.threads.get('T-1'), T0 + 2000), 'open');
});

test('a settled thread reopens with new work, and a snoozed one the list leaves out is kept until it wakes', () => {
  const { amp } = fakeClient();
  amp.apply(listed({ id: 'T-1' }, { id: 'T-2' }), T0);
  amp.settle('T-1');
  assert.equal(threadStatus(amp.threads.get('T-1'), T0), 'settled');
  amp.apply(listed({ id: 'T-1', agentState: { state: 'working' } }, { id: 'T-2' }), T0 + 1000);
  assert.equal(amp.marks.settled['T-1'], undefined);
  assert.equal(threadStatus(amp.threads.get('T-1'), T0 + 1000), 'working');

  amp.marks.snoozes['T-2'] = { until: T0 + 60000 };
  amp.apply(listed({ id: 'T-1' }), T0 + 2000);
  assert.equal(threadStatus(amp.threads.get('T-2'), T0 + 2000), 'snoozed', 'hidden by Amp, still shown snoozed');
  amp.apply(listed({ id: 'T-1' }), T0 + 61000);
  assert.equal(amp.threads.has('T-2'), false, 'gone once the snooze ends');
});

test('a message goes to the thread with an idempotency key, steering only a running thread', async () => {
  const { amp, calls } = fakeClient();
  amp.apply(listed({ id: 'T-1' }, { id: 'T-2', agentState: { state: 'working' } }), T0);
  await amp.sendMessage('T-1', 'hello', 'steer');
  await amp.sendMessage('T-2', 'stop that', 'steer');
  assert.deepEqual(calls.map((c) => [c.path, c.body.message, c.body.steer]), [
    ['/api/v2/threads/T-1/messages', 'hello', undefined],
    ['/api/v2/threads/T-2/messages', 'stop that', true],
  ]);
  assert.match(calls[0].body.messageID, /^M-/);
  amp.stop();
});

test('a refused message for a thread Amp runs in the cloud is an error, not a CLI retry', async () => {
  const { amp } = fakeClient(() => ({ status: 403, data: { error: 'not allowed' } }));
  amp.cli = 'amp-that-must-not-run';
  amp.apply(listed({ id: 'T-1' }), T0);
  await assert.rejects(amp.sendMessage('T-1', 'hi'), /can't do that \(not allowed\)/);
});

test('a transcript is read page by page, and a thread nobody wrote to costs one 304', async () => {
  const pages = { '': { messages: [user(0, 'first')], nextCursor: 'c2' }, c2: { messages: [user(9, 'second')], nextCursor: null } };
  let unchanged = false;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const cursor = new URL(url).searchParams.get('cursor') || '';
    calls.push([cursor, init.headers['if-none-match'] || null]);
    if (unchanged && init.headers['if-none-match']) return { status: 304, ok: false, headers: new Headers() };
    return { status: 200, ok: true, text: async () => JSON.stringify(pages[cursor]), headers: new Headers({ etag: `"e-${cursor}"` }) };
  };
  const amp = new AmpClient({ tokenProvider: async () => 'tok', fetchImpl });
  const first = await amp.threadProjection('T-1');
  assert.deepEqual(first.messages.map((m) => m.text), ['first', 'second']);
  unchanged = true;
  calls.length = 0;
  assert.equal(await amp.threadProjection('T-1'), first);
  assert.deepEqual(calls, [['c2', '"e-c2"']]);
});
