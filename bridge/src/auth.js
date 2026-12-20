// The bridge's Amp token: a personal access token the user creates in Amp's settings,
// stored 0600 under ~/.config/amp-wow. AMP_WOW_TOKEN overrides the file. Also finds the
// `amp` CLI, which the bridge uses for the model list and usage.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'amp-wow');
export const TOKEN_FILE = path.join(CONFIG_DIR, 'token');

// What the bridge does with the token: read threads and their transcripts, post
// messages and start threads, and organize threads (snooze, archive, mark read).
export const REQUIRED_SCOPES = ['amp.api:threads.meta:read', 'amp.api:threads.contents:read', 'amp.api:threads:write'];
export const OPTIONAL_SCOPES = ['amp.api:threads.meta:write'];

export function tokenPage(baseUrl = process.env.AMP_URL || 'https://ampcode.com') {
  return `${String(baseUrl).replace(/\/+$/, '')}/settings/access-tokens`;
}

export function readToken() {
  if (process.env.AMP_WOW_TOKEN) return process.env.AMP_WOW_TOKEN.trim();
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function saveToken(token) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, `${token.trim()}\n`, { mode: 0o600 });
}

// Returns a function the Amp client calls before every request, so a token saved
// with `amp-wow token` is picked up without a restart.
export function tokenProvider() {
  return async () => {
    const token = readToken();
    if (!token) throw new Error('no Amp token yet: run `amp-wow token`');
    return token;
  };
}

// What Amp says about a token: { ok, actor, scopes, missing, optional, extra }, or
// { ok: false, error } when Amp refuses it.
export async function checkToken(token, { baseUrl = process.env.AMP_URL || 'https://ampcode.com', fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/api/v2/actor`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    return { ok: false, error: `couldn't reach Amp: ${err.message}` };
  }
  if (res.status === 401) return { ok: false, error: 'Amp rejected that token. Copy it again, or make a new one.' };
  if (!res.ok) return { ok: false, error: `Amp answered HTTP ${res.status}` };
  const { actor } = await res.json();
  const scopes = actor?.scopes || [];
  if (actor?.type !== 'user') return { ok: false, error: 'That is an app token. The bridge needs a personal access token.' };
  const known = new Set([...REQUIRED_SCOPES, ...OPTIONAL_SCOPES]);
  return {
    ok: REQUIRED_SCOPES.every((s) => scopes.includes(s)),
    actor,
    scopes,
    missing: REQUIRED_SCOPES.filter((s) => !scopes.includes(s)),
    optional: OPTIONAL_SCOPES.filter((s) => !scopes.includes(s)),
    extra: scopes.filter((s) => !known.has(s)),
  };
}

// The `amp` CLI: AMP_CLI, where Amp's installer puts it, or on PATH.
export function findAmpCli() {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'amp.exe' : 'amp';
  const known = [process.env.AMP_CLI, path.join(home, '.amp', 'bin', exe), path.join(home, '.local', 'bin', exe), path.join(home, '.amp', 'bin', 'amp')];
  if (process.platform !== 'win32') known.push('/opt/homebrew/bin/amp', '/usr/local/bin/amp', '/usr/bin/amp');
  const onPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, exe));
  return [...known, ...onPath].find((c) => {
    try {
      return c && fs.statSync(c).isFile();
    } catch {
      return false;
    }
  }) || null;
}
