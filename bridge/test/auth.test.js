import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkToken, tokenPage, REQUIRED_SCOPES, OPTIONAL_SCOPES } from '../src/auth.js';

// A fetch that answers /api/v2/actor with `status` and `body`, and records the request.
function actorFetch(status, body) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return { calls, fetchImpl };
}

const user = (scopes) => ({ actor: { type: 'user', id: 'u1', scopes } });

test('a token with every required scope passes, and Amp is asked about that token', async () => {
  const { calls, fetchImpl } = actorFetch(200, user([...REQUIRED_SCOPES, ...OPTIONAL_SCOPES]));
  const r = await checkToken('sgamp_user_abc', { baseUrl: 'https://amp.example/', fetchImpl });
  assert.equal(r.ok, true);
  assert.deepEqual([r.missing, r.optional, r.extra], [[], [], []]);
  assert.deepEqual(calls, [{ url: 'https://amp.example/api/v2/actor', auth: 'Bearer sgamp_user_abc' }]);
});

test('a token missing a required scope fails and names it; a missing optional one or an extra one only warns', async () => {
  const [meta, contents, write] = REQUIRED_SCOPES;
  const short = await checkToken('t', { fetchImpl: actorFetch(200, user([meta, write])).fetchImpl });
  assert.equal(short.ok, false);
  assert.deepEqual(short.missing, [contents]);

  const wide = await checkToken('t', { fetchImpl: actorFetch(200, user([meta, contents, write, 'amp.api:admin'])).fetchImpl });
  assert.equal(wide.ok, true);
  assert.deepEqual([wide.optional, wide.extra], [OPTIONAL_SCOPES, ['amp.api:admin']]);
});

test('a refused token, an app token and an unreachable Amp each fail with a reason', async () => {
  const refused = await checkToken('t', { fetchImpl: actorFetch(401, {}).fetchImpl });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /rejected/);

  const app = await checkToken('t', { fetchImpl: actorFetch(200, { actor: { type: 'app', scopes: REQUIRED_SCOPES } }).fetchImpl });
  assert.equal(app.ok, false);
  assert.match(app.error, /personal access token/);

  const down = await checkToken('t', {
    fetchImpl: async () => {
      throw new Error('ENOTFOUND');
    },
  });
  assert.equal(down.ok, false);
  assert.match(down.error, /couldn't reach Amp: ENOTFOUND/);
});

test('the token page is under the Amp URL, without a doubled slash', () => {
  assert.equal(tokenPage('https://ampcode.com/'), 'https://ampcode.com/settings/access-tokens');
});
