import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AmpClient, normalizeThread } from '../src/amp.js';
import { threadFamily } from '../src/family.js';

const at = (min) => new Date(Date.UTC(2026, 10, 1, 0, min)).toISOString();

function thread(id, extra = {}) {
  return { id, title: id, createdAt: at(0), updatedAt: at(0), agentState: { state: 'idle' }, ...extra };
}

// A client fed one list the way Amp's /user/threads answers.
function client(raw) {
  const amp = new AmpClient({ tokenProvider: async () => 'x' });
  const list = [];
  for (const t of raw) normalizeThread(t, list);
  amp.apply(list, Date.parse(at(10)));
  return amp;
}

test('a sub-thread nested in the list points at its main thread, and a started thread at its parent', () => {
  const amp = client([
    thread('root', { subThreads: [thread('kid')] }),
    thread('started', { parentThreadID: 'root' }),
    thread('alone'),
  ]);
  const t = (id) => amp.threads.get(id);
  assert.equal(t('root')._from, null);
  assert.deepEqual(t('kid')._from, { key: 'root', kind: 'sub' });
  assert.deepEqual(t('started')._from, { key: 'root', kind: 'child' });
  assert.equal(t('alone')._from, null);
  // A sub-thread the list names flat is the same as a nested one.
  assert.deepEqual(client([thread('root'), thread('kid', { mainThreadID: 'root', parentThreadID: 'root' })]).threads.get('kid')._from, { key: 'root', kind: 'sub' });
});

test('a thread’s family is its parent and its direct children, oldest first', () => {
  const amp = client([
    thread('root', {
      agentState: { state: 'working' },
      subThreads: [thread('k2', { createdAt: at(2) }), thread('k1', { createdAt: at(1) }), thread('kb', { createdAt: at(1) })],
    }),
    thread('gone', { parentThreadID: 'root', createdAt: at(1), archived: true }),
    thread('grandkid', { parentThreadID: 'k1', createdAt: at(3) }),
    thread('helper', { parentThreadID: 'root', createdAt: at(4), hostname: 'laptop' }),
    thread('orphan', { parentThreadID: 'not-in-the-list' }),
    thread('unrelated'),
  ]);

  const root = threadFamily(amp.threads, 'root');
  assert.equal(root.up, null);
  assert.deepEqual(root.kids.map((t) => t.id), ['k1', 'kb', 'k2', 'helper'], 'archived and grandchildren left out; a start-time tie goes by id');

  const kid = threadFamily(amp.threads, 'k1');
  assert.deepEqual([kid.up.key, kid.up.kind, kid.up.thread], ['root', 'sub', amp.threads.get('root')]);
  assert.deepEqual(kid.kids.map((t) => t.id), ['grandkid']);

  const helper = threadFamily(amp.threads, 'helper');
  assert.deepEqual([helper.up.key, helper.up.kind, helper.up.thread], ['root', 'child', amp.threads.get('root')]);

  const orphan = threadFamily(amp.threads, 'orphan');
  assert.deepEqual([orphan.up.key, orphan.up.thread], ['not-in-the-list', undefined], 'a parent the list left out is still named');
  assert.deepEqual(threadFamily(amp.threads, 'unrelated'), { up: null, kids: [] });
});
