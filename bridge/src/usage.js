// Amp usage for the Usage tab, read from `amp usage`: the plan's agent credits and orb
// hours, workspace credits, and connected subscriptions' limits, refreshed every few
// minutes. The command prints Markdown lines such as
//
//   **Amp Megawatt Tier:** agent usage $0.00 of $20.00 remaining (0%), orb usage 647.1h of 750h
//     a1.small orb hours remaining (86%) - period 2026-12-13 to 2027-01-13, ends in 23 days
//   **Claude Subscription:** weekly limit 93% remaining, resets in 1 day (2026-12-22T11:00Z)
//
// and each becomes an entry with a bar per percentage. A line it can't read is shown
// as it is.

import { execFile } from 'node:child_process';

const REFRESH_MS = 10 * 60 * 1000;
const SKIP = /^all-time/i;

// Split at ", ", "; " and " - " outside parentheses.
function clauses(body) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    const sep = depth === 0 && ((c === ',' || c === ';') && body[i + 1] === ' ' ? 1 : body.startsWith(' - ', i) ? 2 : 0);
    if (sep) {
      out.push(cur.trim());
      cur = '';
      i += sep === 2 ? 2 : 0;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// One `**Label:** body` line as { name, windows: [{ label, used, resets }], note }.
export function parseUsageLine(line, now = Date.now()) {
  const m = /^\s*\*\*(.+?):\*\*\s*(.*)$/.exec(line);
  if (!m || SKIP.test(m[1])) return null;
  const body = m[2].replace(/\s+-\s+https?:\/\/\S+\s*$/, '').trim();
  const windows = [];
  const notes = [];
  let resets;
  for (const clause of clauses(body)) {
    const pct = /(\d+(?:\.\d+)?)%/.exec(clause);
    const isoAt = /\((\d{4}-\d{2}-\d{2}T[\d:.]+Z?)\)/.exec(clause);
    const period = /^period \S+ to (\d{4}-\d{2}-\d{2})$/i.exec(clause);
    if (pct) {
      const left = /remaining|left/i.test(clause);
      const value = Number(pct[1]);
      let label = clause.replace(/\(?\d+(?:\.\d+)?%\)?/, '').replace(/\bremaining\b/i, 'left').replace(/\s+/g, ' ').trim();
      // "weekly limit 93% remaining": with the figure gone, "left" says nothing.
      if (!/\d/.test(label)) label = label.replace(/\s*\bleft$/i, '');
      windows.push({ label: cap(label || 'Usage'), used: Math.max(0, Math.min(100, Math.round(left ? 100 - value : value))) });
    } else if (isoAt && /reset/i.test(clause)) {
      resets = Date.parse(isoAt[1].endsWith('Z') ? isoAt[1] : `${isoAt[1]}Z`);
    } else if (period) {
      resets = Date.parse(`${period[1]}T00:00:00`);
    } else if (/^ends in /i.test(clause) || /^last seen /i.test(clause)) {
      // Said again by the reset time, or not about usage.
    } else {
      notes.push(cap(clause));
    }
  }
  if (Number.isFinite(resets) && resets > now) for (const w of windows) w.resets = Math.floor(resets / 1000);
  return { name: m[1].trim(), windows, note: windows.length ? undefined : notes.join(' · ') || body || undefined };
}

export function parseUsage(text, now = Date.now()) {
  return String(text || '').split(/\r?\n/).map((l) => parseUsageLine(l, now)).filter(Boolean);
}

export class AmpUsage {
  constructor({ cli, log = () => {}, onChange = () => {} } = {}) {
    this.cli = cli;
    this.log = log;
    this.onChange = onChange;
    this.entries = [];
    this.checkedAt = 0;
    this.running = false;
  }

  // Read `amp usage` again when the last reading is old enough.
  refresh(force = false) {
    if (!this.cli || this.running || (!force && Date.now() - this.checkedAt < REFRESH_MS)) return;
    this.running = true;
    execFile(this.cli, ['usage'], { timeout: 60000, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout) => {
      this.running = false;
      this.checkedAt = Date.now();
      if (err) return this.log(`amp usage: ${err.message.split('\n')[0]}`);
      const entries = parseUsage(stdout);
      if (JSON.stringify(entries) !== JSON.stringify(this.entries)) {
        this.entries = entries;
        this.onChange();
      }
    });
  }

  // The entries for the snapshot, escaped for the game.
  snapshot(escape = (s) => s) {
    const checked = this.checkedAt ? Math.floor(this.checkedAt / 1000) : undefined;
    return this.entries.map((e) => ({
      name: escape(e.name),
      windows: e.windows.map((w) => ({ label: escape(w.label), used: w.used, resets: w.resets })),
      note: e.note ? escape(e.note) : undefined,
      checked,
    }));
  }
}
