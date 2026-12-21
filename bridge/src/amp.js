// Client for Amp's External API (https://ampcode.com/api/external), with a personal
// access token (see auth.js). It keeps the user's threads current by polling the same
// list the Amp app's sidebar shows, reads transcripts page by page with conditional
// requests, and makes the calls that act on threads.
//
// The API doesn't report everything the game shows, so some state lives here:
//  * a snooze set from the game (the API sets one but doesn't say a thread has one),
//  * settling a thread and reopening it (Amp has no "settled"; its sidebar moves idle
//    threads to Inactive after 72 hours, which counts as settled here too).
// The bridge saves these marks with its state, so they outlive a restart.

import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_URL = 'https://ampcode.com';
// As Amp's sidebar: an idle thread untouched this long moves to Inactive.
export const INACTIVE_MS = 72 * 3600 * 1000;
// The project id threads without a project share in the game.
export const NO_PROJECT = 'none';
// How many threads the list asks for: the API's maximum page.
const LIST_LIMIT = 100;
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
const MAX_TRANSCRIPTS = 24;

// ---------------------------------------------------------------------------
// Threads

// One thread from the API, in the fields the bridge uses. Sub-threads the list nests
// under a thread are listed after it, each pointing back at it.
export function normalizeThread(raw, out = []) {
  if (!raw?.id) return out;
  out.push({
    id: raw.id,
    title: raw.title || '',
    projectId: raw.projectID || NO_PROJECT,
    createdAt: raw.createdAt || raw.firstSyncedAt,
    updatedAt: raw.updatedAt || raw.createdAt,
    state: raw.agentState?.state,
    stateAt: raw.agentState?.updatedAt,
    archived: Boolean(raw.archived),
    pinned: Boolean(raw.pinned),
    unread: Boolean(raw.unread),
    hostname: raw.hostname || undefined,
    parentId: raw.parentThreadID || undefined,
    mainId: raw.mainThreadID || undefined,
    repo: raw.repositories?.[0]?.url,
    labels: raw.labels,
    messageCount: raw.stats?.messageCount ?? 0,
    userMessages: raw.stats?.userMessageCount ?? 0,
  });
  for (const sub of raw.subThreads || []) normalizeThread({ mainThreadID: raw.id, ...sub }, out);
  return out;
}

// Collapse a thread into the handful of statuses the game shows.
export function threadStatus(t, now = Date.now()) {
  if (t.archived) return 'archived';
  if (t.state === 'awaiting_approval' || t.asking) return 'input';
  if (t.state === 'working') return 'working';
  // Snoozed: out of the way until it ends. A thread that needs an answer or runs shows anyway.
  if (t.snoozedUntil && t.snoozedUntil > now) return 'snoozed';
  if (t.settled) return 'settled';
  if (t.state === 'error') return 'failed';
  // Inactive, as in Amp's sidebar: idle for 72 hours and not pinned.
  const touched = Math.max(Date.parse(t.updatedAt) || 0, t.reopenedAt || 0);
  if (!t.pinned && touched && now - touched > INACTIVE_MS) return 'settled';
  return 'open';
}

export function isRunning(t) {
  return t.state === 'working';
}

// A sub-thread is part of its main thread's work: the game lists one only while it is
// busy and never announces it. A thread another thread started (create_thread, Puck, a
// plugin) has a parent too, but is a thread of its own.
export function belongsToParent(t) {
  return Boolean(t.mainId);
}

export function isUnread(t) {
  return Boolean(t.unread);
}

// Where a thread came from, as the family bar names it: { key, kind }.
export function fromOf(t) {
  if (t.mainId) return { key: t.mainId, kind: 'sub' };
  if (t.parentId) return { key: t.parentId, kind: 'child' };
  return null;
}

// "owner/repo" from a repository URL, or the URL itself.
export function repoName(url) {
  const m = /([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(String(url || ''));
  return m ? `${m[1]}/${m[2]}` : String(url || '');
}

// The projects the threads belong to, named after their repository: just "repo",
// unless two projects share that name. Threads without a project share NO_PROJECT.
export function projectsFrom(threads) {
  const byId = new Map();
  for (const t of threads) {
    if (byId.has(t.projectId)) continue;
    byId.set(t.projectId, { id: t.projectId, repo: t.projectId === NO_PROJECT ? null : t.repo || null });
  }
  const short = (p) => (p.repo ? repoName(p.repo).split('/').pop() : null);
  const counts = new Map();
  for (const p of byId.values()) counts.set(short(p), (counts.get(short(p)) || 0) + 1);
  for (const p of byId.values()) {
    if (p.id === NO_PROJECT) p.name = 'No project';
    else if (!p.repo) p.name = 'Project';
    else p.name = counts.get(short(p)) > 1 ? repoName(p.repo) : short(p);
  }
  return byId;
}

// ---------------------------------------------------------------------------
// Transcripts

const TEXT_TYPES = new Set(['text', 'output_text', 'input_text']);
const SHELL_TOOLS = new Set(['shell_command', 'Bash', 'bash', 'mac_shell', 'run_terminal_command', 'powershell']);
const EDIT_TOOLS = new Set(['edit_file', 'create_file', 'apply_patch', 'Edit', 'Write', 'MultiEdit', 'undo_edit', 'format_file']);
const READ_TOOLS = new Set(['Read', 'read_file', 'view', 'mac_read_file', 'read_thread']);
const SEARCH_TOOLS = new Set(['Grep', 'grep', 'glob', 'Glob', 'finder', 'codebase_search_agent', 'search', 'rg']);
const SUBAGENT_TOOLS = new Set(['Task', 'task', 'subagent']);
const QUESTION_TOOLS = new Set(['ask_user_choice', 'ask_user', 'AskUserQuestion']);
// Tools that only report on the thread itself, left out of run summaries.
const QUIET_TOOLS = new Set(['set_thread_status', 'todo_write', 'todo_read']);
const DONE = new Set(['done', 'completed', 'success']);
const STOPPED = new Set(['error', 'cancelled', 'canceled', 'rejected-by-user', 'failed']);

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

function blocksOf(m) {
  if (Array.isArray(m.content)) return m.content;
  if (typeof m.content === 'string') return [{ type: 'text', text: m.content }];
  if (typeof m.text === 'string') return [{ type: 'text', text: m.text }];
  return [];
}

// One message from the API in a steady shape. Only messageID, messageVersion,
// createdAt and authorUserID are stable there; the rest is read loosely.
export function normalizeMessage(m) {
  const state = typeof m.state === 'string' ? m.state : m.state?.type;
  return {
    id: m.messageID || m.protocolMessageID || m.id || (m.messageId != null ? String(m.messageId) : undefined),
    role: m.role,
    blocks: blocksOf(m),
    createdAt: m.createdAt || iso(m.meta?.sentAt),
    state,
  };
}

function toolStatus(result) {
  if (!result) return 'running';
  const s = String(result.run?.status ?? result.status ?? 'done');
  if (s === 'blocked-on-user') return 'blocked';
  if (DONE.has(s)) return 'done';
  if (STOPPED.has(s)) return 'stopped';
  return 'running';
}

const firstLineOf = (s, max = 40) => {
  const line = String(s ?? '').split('\n')[0].trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
};
const base = (p) => path.basename(String(p || '').replace(/^file:\/\//, '')) || 'files';

// What a tool call is doing, in the words the tracker shows.
export function toolLabel(tool) {
  const { name, input = {} } = tool;
  if (SHELL_TOOLS.has(name)) {
    const cmd = firstLineOf(input.command ?? input.cmd);
    return cmd ? `Running ${cmd}` : 'Running a command';
  }
  if (EDIT_TOOLS.has(name)) return `Editing ${base(input.path ?? input.file_path ?? input.filePath)}`;
  if (READ_TOOLS.has(name)) return name === 'read_thread' ? 'Reading another thread' : `Reading ${base(input.path ?? input.file_path)}`;
  if (SEARCH_TOOLS.has(name)) return 'Searching the code';
  if (SUBAGENT_TOOLS.has(name)) return 'Working with a subagent';
  switch (name) {
    case 'web_search':
      return 'Searching the web';
    case 'read_web_page':
      return 'Reading a web page';
    case 'create_thread':
      return 'Starting a thread';
    case 'send_thread_message':
      return 'Messaging another thread';
    case 'wait_for_threads':
      return 'Waiting on other threads';
    case 'painter':
      return 'Drawing an image';
    case 'view_media':
      return 'Looking at an image';
    case 'code_exec':
      return 'Running a script';
    case 'artifact':
      return 'Writing an artifact';
    default:
      return `Using ${String(name || 'a tool').replace(/^mcp__[^_]+__/, '')}`;
  }
}

const APPROVAL_WHAT = (name) => (SHELL_TOOLS.has(name) ? 'Run a command' : EDIT_TOOLS.has(name) ? 'Change files' : READ_TOOLS.has(name) ? 'Read a file' : 'Use a tool');

function approvalDetail(tool) {
  const input = tool.input || {};
  if (SHELL_TOOLS.has(tool.name)) return String(input.command ?? input.cmd ?? '');
  if (EDIT_TOOLS.has(tool.name) || READ_TOOLS.has(tool.name)) return String(input.path ?? input.file_path ?? '');
  const shown = JSON.stringify(input);
  return `${tool.name}${shown && shown !== '{}' ? `: ${shown}` : ''}`;
}

const SUGGEST_OPEN = '<suggested-replies>';
const SUGGEST_CLOSE = '</suggested-replies>';
const MAX_SUGGESTIONS = 4;

// Amp's agents end a reply with the replies the user is likely to send next, which the
// Amp apps show as buttons:
//   <suggested-replies>
//   **Run the migration** on staging first
//   </suggested-replies>
// Returns the reply without that block, and its lines without the bold marks. Only a
// block on its own line at the end counts; one still streaming in (not closed yet) is
// cut too.
export function splitSuggestions(text) {
  const none = { text, replies: [] };
  const at = text.lastIndexOf(SUGGEST_OPEN);
  if (at < 0) return none;
  const lineStart = text.lastIndexOf('\n', at) + 1;
  if (text.slice(lineStart, at).trim()) return none;
  let body = text.slice(at + SUGGEST_OPEN.length);
  const close = body.indexOf(SUGGEST_CLOSE);
  if (close >= 0) {
    if (body.slice(close + SUGGEST_CLOSE.length).trim()) return none;
    body = body.slice(0, close);
  }
  const replies = body
    .split(/\r?\n/)
    .map((l) => l.replace(/\*\*/g, '').trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, MAX_SUGGESTIONS);
  return { text: text.slice(0, lineStart).trimEnd(), replies };
}

// A thread's transcript as the bridge uses it:
//   messages  the user's and the agent's text, oldest first
//   tools     the tool calls of the latest turn, with their status
//   status    the status line the agent set in the latest turn (set_thread_status)
//   pending   a question the agent asked or a tool call waiting for approval
//   suggestions  the replies the agent's latest reply suggests (see splitSuggestions)
//   turnStart, turnEnd  when the latest turn began and when its last reply came
//   last      what the agent did last in the turn: 'thinking', 'text' or 'tool'
export function transcriptFrom(rawMessages) {
  const msgs = (rawMessages || []).map(normalizeMessage);
  const results = new Map();
  for (const m of msgs) {
    if (m.role !== 'user') continue;
    for (const b of m.blocks) if (b?.type === 'tool_result') results.set(b.toolUseID ?? b.tool_use_id ?? b.toolUseId, b);
  }
  const out = { messages: [], tools: [], status: null, pending: null, suggestions: [], turnStart: null, turnEnd: null, last: null, error: null };
  for (const m of msgs) {
    if (m.role === 'user') {
      const text = m.blocks.filter((b) => TEXT_TYPES.has(b?.type)).map((b) => b.text).join('\n\n');
      const images = m.blocks.filter((b) => b?.type === 'image').length;
      if (!text.trim() && !images) continue; // only tool results
      out.messages.push({ id: m.id, role: 'user', text: text || (images === 1 ? '[image]' : `[${images} images]`), createdAt: m.createdAt });
      out.tools = [];
      out.suggestions = [];
      out.status = null;
      out.turnStart = m.createdAt;
      out.turnEnd = null;
      out.last = null;
      out.error = null;
    } else if (m.role === 'assistant') {
      const texts = [];
      for (const b of m.blocks) {
        if (TEXT_TYPES.has(b?.type)) {
          if (b.text) texts.push(b.text);
          out.last = 'text';
        } else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') {
          out.last = 'thinking';
        } else if (b?.type === 'tool_use') {
          const tool = { id: b.id, name: b.name, input: b.input || {}, status: toolStatus(results.get(b.id)) };
          if (tool.name === 'set_thread_status' && tool.input.status) out.status = String(tool.input.status);
          else out.tools.push(tool);
          out.last = 'tool';
        }
      }
      if (texts.length) {
        // The latest reply's suggested replies are the turn's; an earlier reply's no longer apply.
        const { text, replies } = splitSuggestions(texts.join('\n\n'));
        out.suggestions = replies;
        if (text) out.messages.push({ id: m.id, role: 'assistant', text, createdAt: m.createdAt, streaming: m.state === 'streaming' || undefined });
      }
      out.turnEnd = m.createdAt || out.turnEnd;
      if (m.state === 'error') out.error = texts.at(-1) || 'The agent stopped on an error.';
    }
  }
  for (const tool of out.tools) {
    if (tool.status === 'blocked') {
      out.pending = { id: tool.id, kind: 'approval', what: APPROVAL_WHAT(tool.name), detail: approvalDetail(tool), tool: tool.name };
    } else if (QUESTION_TOOLS.has(tool.name) && tool.status === 'running') {
      const input = tool.input;
      const options = (Array.isArray(input.options) ? input.options : []).map((o) => (typeof o === 'string' ? { label: o } : { label: o?.label ?? String(o?.value ?? ''), description: o?.description }));
      out.pending = {
        id: tool.id,
        kind: 'question',
        questions: [{ id: 'answer', question: String(input.question ?? input.prompt ?? ''), options, custom: Boolean(input.allowOther ?? input.allow_other ?? !options.length) }],
      };
    }
  }
  return out;
}

// What the agent is doing now, for the tracker: the status line it set this turn, else
// its running tool calls, else whether it thinks or writes.
export function activityLabel(transcript) {
  if (!transcript) return null;
  if (transcript.status) return transcript.status;
  const live = transcript.tools.filter((t) => t.status === 'running');
  const subagents = live.filter((t) => SUBAGENT_TOOLS.has(t.name)).length;
  if (subagents > 1) return `Working with ${subagents} subagents`;
  if (live.length) return toolLabel(live.at(-1));
  if (transcript.last === 'thinking') return 'Thinking';
  if (transcript.last === 'text') return 'Writing a reply';
  return null;
}

// "Last run: 12 commands · edited 3 files (a.lua, b.lua, +1) · 1 subagent · 4m 12s"
export function runSummary(transcript, { working = false, now = Date.now() } = {}) {
  if (!transcript?.turnStart) return null;
  const tools = transcript.tools.filter((t) => !QUIET_TOOLS.has(t.name));
  const commands = tools.filter((t) => SHELL_TOOLS.has(t.name)).length;
  const files = [...new Set(tools.filter((t) => EDIT_TOOLS.has(t.name)).map((t) => base(t.input.path ?? t.input.file_path ?? t.input.filePath)))].filter((f) => f !== 'files');
  const searches = tools.filter((t) => t.name === 'web_search').length;
  const subagents = tools.filter((t) => SUBAGENT_TOOLS.has(t.name)).length;
  const counted = new Set([...SHELL_TOOLS, ...EDIT_TOOLS, ...SUBAGENT_TOOLS, 'web_search']);
  const other = tools.filter((t) => !counted.has(t.name)).length;
  const parts = [];
  const n = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  if (commands) parts.push(n(commands, 'command'));
  if (files.length) {
    const shown = files.slice(0, 3).join(', ') + (files.length > 3 ? `, +${files.length - 3}` : '');
    parts.push(`edited ${n(files.length, 'file')} (${shown})`);
  }
  if (searches) parts.push(n(searches, 'web search', 'web searches'));
  if (subagents) parts.push(n(subagents, 'subagent'));
  if (other) parts.push(n(other, 'tool call'));
  const start = Date.parse(transcript.turnStart);
  const end = working ? now : Date.parse(transcript.turnEnd || '');
  if (start && end > start) {
    const sec = Math.round((end - start) / 1000);
    parts.push(sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s` : `${Math.floor(sec / 3600)}h ${String(Math.floor(sec / 60) % 60).padStart(2, '0')}m`);
  }
  if (!parts.length) return null;
  return `${working ? 'This run so far' : 'Last run'}: ${parts.join(' · ')}`;
}

// ---------------------------------------------------------------------------
// Models, from `amp models --json`

const PROVIDER_NAMES = {
  anthropic: 'Anthropic', openai: 'OpenAI', 'google-vertex': 'Google', google: 'Google', xai: 'xAI', zhipuai: 'Zhipu AI',
  moonshotai: 'Moonshot AI', alibaba: 'Alibaba', deepseek: 'DeepSeek', minimax: 'MiniMax', nvidia: 'NVIDIA', meta: 'Meta',
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const EFFORT_LABELS = { xhigh: 'Extra high', max: 'Max', none: 'None', minimal: 'Minimal' };

// The reasoning levels POST /threads takes. A model may list others ("persistent"),
// which that request refuses.
const API_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// The models a new thread can start on, grouped by provider in Amp's order, each
// with its reasoning levels: [{ instanceId, model, name, provider, effort? }]. The API
// takes any available model; `startsNewThreads` only marks the one Amp starts on.
export function modelChoices(list) {
  const out = [];
  for (const m of list?.models || []) {
    if (!m?.id || m.available === false) continue;
    const provider = m.id.includes('/') ? m.id.slice(0, m.id.indexOf('/')) : 'amp';
    const efforts = Array.isArray(m.efforts) ? m.efforts.filter((e) => API_EFFORTS.has(e)) : [];
    out.push({
      instanceId: provider,
      model: m.id,
      name: m.name || m.id,
      provider: PROVIDER_NAMES[provider] || cap(provider),
      effort: efforts.length ? { id: 'effort', options: efforts.map((e) => ({ id: e, label: EFFORT_LABELS[e] || cap(e) })), default: efforts.includes(m.defaultEffort) ? m.defaultEffort : efforts[0] } : undefined,
    });
  }
  // Keep each provider's models together, providers in the order Amp first lists them.
  const order = [...new Set(out.map((c) => c.instanceId))];
  return out.sort((a, b) => order.indexOf(a.instanceId) - order.indexOf(b.instanceId));
}

// The model a new thread starts on unless the player picks one: Amp's start model,
// else its Staff Pick, at that model's default effort.
export function defaultModel(list) {
  const choices = modelChoices(list);
  const id = list?.startModel || list?.staffPick;
  const c = choices.find((x) => x.model === id) || choices[0];
  return c ? { instanceId: c.instanceId, model: c.model, effort: c.effort?.default } : null;
}

// ---------------------------------------------------------------------------
// The client

// `M-` and 22 letters and digits: the API's idempotency key for a posted message.
export function newMessageId() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return 'M-' + [...randomBytes(22)].map((b) => abc[b % abc.length]).join('');
}

function apiMessage(status, data) {
  const said = typeof data === 'object' && data ? data.error || data.message : typeof data === 'string' ? data.slice(0, 200) : '';
  if (status === 401) return 'Amp rejected the bridge token. Make a new one and run `amp-wow token`.';
  if (status === 403) return `The bridge token can't do that${said ? ` (${said})` : ''}. Check its scopes with \`amp-wow token\`.`;
  if (status === 404) return said || 'Amp has no such thread, or the token can\'t see it.';
  if (status === 429) return 'Amp is rate limiting the bridge; it will retry.';
  return said || `Amp answered HTTP ${status}`;
}

export class AmpClient extends EventEmitter {
  constructor({ tokenProvider, baseUrl = process.env.AMP_URL || DEFAULT_URL, log = () => {}, marks = {}, cli = null, fetchImpl = fetch } = {}) {
    super();
    this.tokenProvider = tokenProvider;
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.log = log;
    this.cli = cli;
    this.fetch = fetchImpl;
    this.state = 'disconnected';
    this.error = null;
    this.stopped = true;
    // Threads as the API last listed them, and as the bridge sees them (marks applied).
    this.raw = new Map();
    this.threads = new Map();
    this.projects = new Map();
    // Snoozed threads the list may leave out, kept as last seen until their snooze ends.
    this.held = new Map();
    this.transcripts = new Map(); // id -> { pages: [{ cursor, etag, messages, next }] }
    this.marks = { snoozes: {}, settled: {}, reopened: {}, ...marks };
    this.models = null;
    this.skills = [];
    this.pace = 'normal';
    this.backoff = 1000;
    this.localHost = os.hostname().toLowerCase();
    this.pollTimer = null;
  }

  get host() {
    try {
      return new URL(this.baseUrl).host;
    } catch {
      return this.baseUrl;
    }
  }

  setState(state, error = null) {
    if (this.state === state && this.error === error) return;
    this.state = state;
    this.error = error;
    this.emit('state', state, error);
  }

  start() {
    this.stopped = false;
    this.setState('connecting');
    this.schedule(0);
    this.loadModels();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.pollTimer);
    clearInterval(this.modelTimer);
  }

  // How fast to poll: 'fast' while the player has the window open, 'idle' without a game.
  setPace(pace) {
    if (pace === this.pace) return;
    const faster = pace === 'fast' || (pace === 'normal' && this.pace === 'idle');
    this.pace = pace;
    if (faster) this.schedule(250);
  }

  // Poll soon: something the bridge did will show up in the list.
  poke(ms = 1500) {
    this.schedule(ms);
  }

  nextDelay() {
    if (this.state === 'offline') return this.backoff;
    const busy = [...this.raw.values()].some((t) => t.state === 'working' || t.state === 'awaiting_approval');
    if (this.pace === 'idle') return busy ? 10000 : 30000;
    if (busy || this.pace === 'fast') return 3000;
    return 10000;
  }

  schedule(ms) {
    if (this.stopped) return;
    const due = Date.now() + ms;
    if (this.pollTimer && this.pollDue <= due) return;
    clearTimeout(this.pollTimer);
    this.pollDue = due;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.poll().finally(() => this.schedule(this.nextDelay()));
    }, ms);
    this.pollTimer.unref?.();
  }

  async api(method, pathname, { body, etag, timeout = 20000 } = {}) {
    const token = await this.tokenProvider();
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (etag) headers['if-none-match'] = etag;
    const res = await this.fetch(`${this.baseUrl}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    if (res.status === 304) return { status: 304, etag };
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const err = new Error(apiMessage(res.status, data));
      err.status = res.status;
      err.retryAfter = Number(res.headers.get('retry-after')) || 0;
      throw err;
    }
    return { status: res.status, data, etag: res.headers.get('etag') };
  }

  async poll() {
    try {
      const { data } = await this.api('GET', `/api/v2/user/threads?limit=${LIST_LIMIT}`);
      const list = [];
      for (const raw of data?.threads || []) normalizeThread(raw, list);
      this.backoff = 1000;
      this.apply(list);
      this.setState('connected');
    } catch (err) {
      if (err.status === 401) this.emit('unauthorized');
      this.backoff = err.retryAfter ? err.retryAfter * 1000 : Math.min(this.backoff * 2, 30000);
      this.setState('offline', err.name === 'TimeoutError' ? 'Amp did not answer in time' : err.message);
    }
  }

  // Merge a fresh list: update the marks it settles, then tell the bridge what changed.
  apply(list, now = Date.now()) {
    const first = this.state !== 'connected' && this.raw.size === 0;
    const seen = new Set();
    let marksChanged = false;
    for (const t of list) {
      seen.add(t.id);
      const prev = this.raw.get(t.id);
      marksChanged = this.settleMarks(prev, t, now) || marksChanged;
      this.raw.set(t.id, t);
      this.held.delete(t.id);
    }
    for (const [id, t] of this.raw) {
      if (seen.has(id)) continue;
      this.raw.delete(id);
      // A thread the list left out while snoozed from here may only be hidden: keep it.
      if (this.snoozeOf(id, now)) this.held.set(id, t);
    }
    for (const [id] of this.held) {
      if (!this.snoozeOf(id, now)) this.held.delete(id);
    }
    if (marksChanged) this.emit('marks', this.marks);
    this.rebuild(first, now);
  }

  // Marks Amp's own activity ends: a snooze "until I'm needed" ends with the next user
  // message or the end of the agent's turn; settling and reopening end with new work.
  settleMarks(prev, t, now) {
    let changed = false;
    const snooze = this.marks.snoozes[t.id];
    const newMessage = prev && t.userMessages > prev.userMessages;
    const turnEnded = prev && prev.state === 'working' && t.state !== 'working';
    if (snooze?.kind === 'needed' && (newMessage || turnEnded)) {
      delete this.marks.snoozes[t.id];
      changed = true;
    }
    if (snooze?.until && snooze.until <= now) {
      delete this.marks.snoozes[t.id];
      changed = true;
    }
    if (this.marks.settled[t.id] && (newMessage || t.state === 'working')) {
      delete this.marks.settled[t.id];
      changed = true;
    }
    if (t.archived && (this.marks.snoozes[t.id] || this.marks.settled[t.id])) {
      delete this.marks.snoozes[t.id];
      delete this.marks.settled[t.id];
      changed = true;
    }
    return changed;
  }

  // When this thread's snooze from here ends (Infinity for one with no end), or 0.
  snoozeOf(id, now = Date.now()) {
    const s = this.marks.snoozes[id];
    if (!s) return 0;
    if (s.until) return s.until > now ? s.until : 0;
    return Infinity;
  }

  // The bridge's view of one thread: the API's fields, the marks, and where it came from.
  view(t, now = Date.now()) {
    const out = { ...t, _from: fromOf(t) };
    const until = this.snoozeOf(t.id, now);
    if (until) out.snoozedUntil = until;
    if (this.marks.settled[t.id]) out.settled = true;
    if (this.marks.reopened[t.id]) out.reopenedAt = this.marks.reopened[t.id];
    const asking = this.transcripts.get(t.id)?.transcript?.pending?.kind === 'question';
    if (asking && t.state !== 'error') out.asking = true;
    out.env = this.envOf(t);
    return out;
  }

  // The machine a thread runs on, as the game's machine filter names it: nothing for
  // this computer, its host name for another, "Orb" for Amp's cloud machines.
  envOf(t) {
    if (!t.hostname) return 'Orb';
    const h = t.hostname.toLowerCase();
    if (h === this.localHost || h === this.localHost.split('.')[0]) return undefined;
    return t.hostname;
  }

  rebuild(first = false, now = Date.now()) {
    const before = this.threads;
    const next = new Map();
    for (const t of [...this.raw.values(), ...this.held.values()]) next.set(t.id, this.view(t, now));
    this.threads = next;
    const projects = projectsFrom(next.values());
    const projectsChanged = JSON.stringify([...projects.values()]) !== JSON.stringify([...this.projects.values()]);
    this.projects = projects;
    if (first) {
      this.emit('change', { kind: 'snapshot' });
      return;
    }
    for (const [id, t] of next) {
      const prev = before.get(id);
      if (!prev || prev.updatedAt !== t.updatedAt || threadStatus(prev, now) !== threadStatus(t, now) || prev.title !== t.title || prev.unread !== t.unread || prev.pinned !== t.pinned) {
        this.emit('change', { kind: 'thread', id, prev, thread: t });
      }
    }
    for (const id of before.keys()) if (!next.has(id)) this.emit('change', { kind: 'removed', id });
    if (projectsChanged) this.emit('change', { kind: 'project' });
  }

  // Machines the threads run on, for the game's machine filter.
  environments() {
    const counts = new Map([['this computer', 0]]);
    for (const t of this.threads.values()) {
      if (belongsToParent(t)) continue;
      const label = t.env || 'this computer';
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    return [...counts].map(([label, threads]) => ({ label, local: label === 'this computer' || undefined, state: this.state, threads }));
  }

  // ---- transcripts -------------------------------------------------------------

  // A thread's transcript. Pages already read are asked again only from the last one,
  // with its ETag, so a thread nobody wrote to costs one 304.
  async threadProjection(id) {
    let entry = this.transcripts.get(id);
    if (!entry) {
      entry = { pages: [] };
      this.transcripts.set(id, entry);
    }
    // Most recently used last: the oldest is forgotten first.
    this.transcripts.delete(id);
    this.transcripts.set(id, entry);
    while (this.transcripts.size > MAX_TRANSCRIPTS) this.transcripts.delete(this.transcripts.keys().next().value);
    try {
      await this.readPages(id, entry);
    } catch (err) {
      if (err.status !== 400 || !entry.pages.length) throw err;
      // A cursor the API no longer takes: read the thread again from the start.
      entry.pages = [];
      await this.readPages(id, entry);
    }
    if (entry.changed || !entry.transcript) {
      entry.transcript = transcriptFrom(entry.pages.flatMap((p) => p.messages));
      entry.changed = false;
      const t = this.raw.get(id);
      const asking = entry.transcript.pending?.kind === 'question';
      if (t && Boolean(this.threads.get(id)?.asking) !== (asking && t.state !== 'error')) this.rebuild();
    }
    return entry.transcript;
  }

  async readPages(id, entry) {
    let i = Math.max(0, entry.pages.length - 1);
    for (let n = 0; n < MAX_PAGES; n++) {
      const page = entry.pages[i];
      const cursor = page ? page.cursor : i === 0 ? null : entry.pages[i - 1].next;
      const q = `limit=${PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await this.api('GET', `/api/v2/threads/${encodeURIComponent(id)}/messages?${q}`, { etag: page?.etag });
      let next;
      if (res.status === 304) {
        next = page.next;
      } else {
        entry.pages[i] = { cursor, etag: res.etag, messages: res.data?.messages || [], next: res.data?.nextCursor || null };
        // Pages after one that changed may have moved: read them again.
        entry.pages.length = i + 1;
        entry.changed = true;
        next = entry.pages[i].next;
      }
      if (!next) return;
      i++;
    }
  }

  // ---- writes ----------------------------------------------------------------

  async sendMessage(id, text, mode = 'auto', attachments = []) {
    const body = { message: text, messageID: newMessageId() };
    if (mode === 'steer' && this.raw.get(id)?.state === 'working') body.steer = true;
    if (attachments.length) body.attachments = attachments;
    try {
      await this.api('POST', `/api/v2/threads/${encodeURIComponent(id)}/messages`, { body });
    } catch (err) {
      // The API takes messages for orb threads; a thread on a runner or in a local CLI
      // gets the message through the Amp CLI instead, which reaches its executor.
      const t = this.raw.get(id);
      if (!t?.hostname || !this.cli || ![400, 403, 409, 422].includes(err.status)) throw err;
      this.log(`thread ${id.slice(0, 10)} runs on ${t.hostname}; sending through the amp CLI (${err.message})`);
      await this.sendViaCli(id, text, attachments);
    }
    this.poke();
  }

  sendViaCli(id, text, attachments = []) {
    const args = ['threads', 'continue', id, '--orb-execute', '--execute', text, '--no-notifications'];
    for (const a of attachments) if (a.path) args.push('--attach', a.path);
    return new Promise((resolve, reject) => {
      execFile(this.cli, args, { timeout: 120000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new Error(`amp CLI: ${(stderr || err.message).trim().split('\n').pop()}`));
        else resolve();
      });
    });
  }

  // opts: { model ({ instanceId, model }), effort }
  async launchThread(projectId, text, attachments = [], opts = {}) {
    const body = { message: text };
    if (projectId && projectId !== NO_PROJECT) body.project = projectId;
    if (opts.model?.model) body.model = opts.model.model;
    if (opts.effort) body.reasoningEffort = opts.effort;
    if (attachments.length) body.attachments = attachments;
    const { data } = await this.api('POST', '/api/v2/threads', { body, timeout: 60000 });
    this.poke(1000);
    return { threadId: data?.thread?.id, url: data?.thread?.url };
  }

  // Upload an image as the Amp app does: prepare, PUT the bytes to the signed URL,
  // then complete it with the storage generation. Returns a message attachment.
  async uploadImage(data, name, mimeType) {
    const job = { jobID: randomUUID(), filename: name, mediaType: mimeType, sizeBytes: data.length };
    const prepared = await this.api('POST', '/api/v2/attachments/resumable', { body: { action: 'prepare', ...job } });
    if (prepared.data?.url) return { url: prepared.data.url, filename: name };
    const put = await this.fetch(prepared.data.uploadURL, { method: 'PUT', headers: { 'content-type': mimeType }, body: data, signal: AbortSignal.timeout(60000) });
    if (!put.ok) throw new Error(`screenshot upload failed: HTTP ${put.status}`);
    let generation = put.headers.get('x-goog-generation');
    if (!generation) {
      try {
        generation = String((await put.json()).generation || '');
      } catch {}
    }
    const done = await this.api('POST', '/api/v2/attachments/resumable', { body: { action: 'complete', ...job, generation } });
    return { url: done.data.url, filename: name };
  }

  async organize(id, change) {
    await this.api('PATCH', `/api/v2/experimental/threads/${encodeURIComponent(id)}`, { body: change });
  }

  async archive(id) {
    await this.organize(id, { archived: true });
    const t = this.raw.get(id);
    if (t) this.raw.set(id, { ...t, archived: true });
    this.rebuild();
    this.poke();
  }

  // `choice`: { until: Date } for a time, or { kind: 'needed' | 'indefinite' }.
  async snooze(id, choice) {
    const value = choice.until ? { until: new Date(choice.until).toISOString() } : choice.kind === 'needed' ? 'next_message' : 'indefinite';
    await this.organize(id, { snooze: value });
    this.marks.snoozes[id] = choice.until ? { until: new Date(choice.until).getTime() } : { kind: choice.kind };
    delete this.marks.settled[id];
    this.emit('marks', this.marks);
    this.rebuild();
  }

  async unsnooze(id) {
    await this.organize(id, { snooze: 'off' });
    delete this.marks.snoozes[id];
    this.emit('marks', this.marks);
    this.rebuild();
  }

  // Settling is the game's own: it moves the thread to Settled until it gets new work.
  async settle(id) {
    this.marks.settled[id] = Date.now();
    delete this.marks.reopened[id];
    this.emit('marks', this.marks);
    this.rebuild();
    if (this.raw.get(id)?.unread) await this.visit(id).catch(() => {});
  }

  async unsettle(id) {
    delete this.marks.settled[id];
    // An inactive thread stays open for another 72 hours.
    this.marks.reopened[id] = Date.now();
    this.emit('marks', this.marks);
    this.rebuild();
  }

  async visit(id) {
    await this.api('POST', `/api/v2/experimental/threads/${encodeURIComponent(id)}/read`);
    const t = this.raw.get(id);
    if (t?.unread) {
      this.raw.set(id, { ...t, unread: false });
      this.rebuild();
    }
  }

  // An answer to a question the agent asked: Amp reads the next message as the answer.
  async respondAnswers(id, _requestId, answers) {
    const text = Object.values(answers).flat().filter(Boolean).join(', ');
    if (!text) throw new Error('pick an answer first');
    await this.sendMessage(id, text);
  }

  interrupt() {
    throw new Error("Amp's API can't stop a run yet. Stop it in the Amp app.");
  }

  respondApproval() {
    throw new Error("Amp's API can't approve tool calls yet. Approve it in the Amp app.");
  }

  setModel() {
    throw new Error('Amp keeps a thread on the model it started with. Start a new thread to use another.');
  }

  // ---- models ------------------------------------------------------------------

  // The model list and the skills this computer offers, read from the CLI hourly. Orb
  // threads see personal, workspace and official skills too, but not this computer's.
  loadModels() {
    clearInterval(this.modelTimer);
    const json = (args, apply) => {
      execFile(this.cli, args, { timeout: 60000, windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout) => {
        if (err) return this.log(`amp ${args[0]}: ${err.message.split('\n')[0]}`);
        try {
          if (apply(JSON.parse(stdout))) this.emit('config');
        } catch (e) {
          this.log(`amp ${args[0]}: ${e.message}`);
        }
      });
    };
    const read = () => {
      if (!this.cli) return;
      json(['models', '--json'], (list) => {
        if (JSON.stringify(list) === JSON.stringify(this.models)) return false;
        this.models = list;
        return true;
      });
      json(['skills', 'list', '--json'], (data) => {
        const skills = (data?.skills || []).map((s) => ({ name: s?.name, description: s?.description }));
        if (JSON.stringify(skills) === JSON.stringify(this.skills)) return false;
        this.skills = skills;
        return true;
      });
    };
    read();
    this.modelTimer = setInterval(read, 3600000);
    this.modelTimer.unref?.();
  }

  modelChoices() {
    return modelChoices(this.models);
  }

  defaultModel() {
    return defaultModel(this.models);
  }
}
