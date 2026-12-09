import { tokens } from '../util.ts';

/** Deterministic "local" engine: the default AI, and the fallback for the hosted model. */

// ───────────────────────── Plan decomposition ─────────────────────────

const TEAM_KW: Record<string, string[]> = {
  product: ['acceptance', 'criteria', 'spec', 'requirement', 'onboarding', 'research', 'design', 'ux', 'prd', 'user', 'persona', 'interview'],
  engineering: ['api', 'service', 'backend', 'auth', 'payment', 'integration', 'integrate', 'database', 'infra', 'deploy', 'sdk', 'server', 'migration', 'test', 'bug', 'endpoint', 'sso', 'session'],
  marketing: ['landing', 'creative', 'campaign', 'social', 'email', 'press', 'blog', 'seo', 'ad', 'pricing', 'newsletter', 'video', 'launch post'],
};
const SECTION_RE = /^\s*(?:#+\s*)?(product|engineering|eng|marketing|design|growth)\s*:?\s*$/i;
const SECTION_ALIAS: Record<string, string> = { eng: 'engineering', design: 'product', growth: 'marketing' };
const BULLET_RE = /^\s*(?:[-*•]|\d+[.)]|\[ ?\])\s+(.+)$/;
const EST_RE = /(?:^|[\s,(])(\d+(?:\.\d+)?)\s*(d|days?|w|wks?|weeks?)\b\)?/i;
const DEP_RE = /\b(?:after|needs|once|depends on|on top of|blocked by|requires|following)\s+(?:the\s+)?([^,.;()]+)/gi;

export type PlanItem = { ref: string; title: string; description: string; team: string; estimate_days: number; depends_on: string[] };

function cap(s: string) { s = s.trim(); return s ? s[0].toUpperCase() + s.slice(1) : s; }

export function matchTitle(phrase: string, titles: { ref: string; title: string }[]) {
  const pt = new Set(tokens(phrase));
  let best: { ref: string; score: number } | null = null;
  for (const t of titles) {
    const tt = tokens(t.title);
    if (!tt.length) continue;
    const score = tt.filter((x) => pt.has(x)).length / tt.length;
    if (score > (best?.score ?? 0)) best = { ref: t.ref, score };
  }
  return best && best.score >= 0.5 ? best.ref : null;
}

export function decomposeLocal(brief: string, teamNames: string[]): { items: PlanItem[]; rationale: string } {
  const teamOf = (name: string) => teamNames.find((t) => t.toLowerCase() === name.toLowerCase()) ?? null;
  let section: string | null = null;
  const raw: { title: string; description: string; team: string; est: number | null; text: string }[] = [];

  for (const line of brief.split(/\r?\n/)) {
    const sec = line.match(SECTION_RE);
    if (sec) { const s = sec[1].toLowerCase(); section = SECTION_ALIAS[s] || s; continue; }
    const m = line.match(BULLET_RE);
    if (!m) continue;
    let text = m[1].trim();
    let est: number | null = null;
    const em = text.match(EST_RE);
    if (em) {
      est = parseFloat(em[1]) * (/^w/i.test(em[2]) ? 5 : 1);
      text = (text.slice(0, em.index) + text.slice(em.index! + em[0].length)).replace(/[\s,;—–-]+$/, '').trim();
    }
    const parts = text.split(/\s+[—–-]\s+|:\s+/);
    const title = cap(parts[0]).replace(/[.,;]+$/, '');
    const description = cap(parts.slice(1).join(' — ')).replace(/[\s,;]+$/, '');
    let team = section ? teamOf(section) : null;
    if (!team) {
      const tk = tokens(text);
      let best = ''; let bestScore = 0;
      for (const [name, kws] of Object.entries(TEAM_KW)) {
        const s = kws.filter((k) => tk.includes(k) || text.toLowerCase().includes(k)).length;
        if (s > bestScore && teamOf(name)) { bestScore = s; best = teamOf(name)!; }
      }
      team = best || teamNames[0];
    }
    raw.push({ title, description, team, est, text });
  }

  const items: PlanItem[] = raw.map((r, i) => ({
    ref: `t${i + 1}`, title: r.title, description: r.description, team: r.team,
    estimate_days: r.est ?? Math.min(5, Math.max(1, Math.round(r.text.length / 25))), depends_on: [],
  }));
  raw.forEach((r, i) => {
    const others = items.filter((_, j) => j !== i);
    for (const m of r.text.matchAll(DEP_RE)) {
      const ref = matchTitle(m[1], others);
      if (ref && !items[i].depends_on.includes(ref)) items[i].depends_on.push(ref);
    }
  });
  return {
    items,
    rationale: `Parsed ${items.length} work items from the brief; teams from section headings or keywords; estimates from "Nd"/"Nw" notes; dependencies from phrases like "after", "needs", "once".`,
  };
}

// ───────────────────────── Chat → risk signal ─────────────────────────

const NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, couple: 2, few: 3 };
const RESOLVED_RE = /\b(unblocked|no longer blocked|not blocked any ?more|back on track|is resolved|resolved now|fixed now|it'?s fixed|is fixed|all clear)\b/i;
const NEGATED_RE = /\b(won'?t|will not|not going to|isn'?t going to|no)\s+(slip|delay|be late|block)/i;
const DELAY_RE = /\b(slip(?:s|ping|ped)?|delay(?:ed|s)?|late|behind|push(?:ed)? (?:back|out)|won'?t make|miss(?:ing)? the (?:date|deadline)|take longer|more (?:days?|time)|eta (?:moved|slipped))\b/i;
const BLOCK_RE = /\b(blocked|stuck|waiting on|can'?t proceed|cannot proceed|is down|broken|failing)\b/i;
const DAYS_RE = /\b(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|couple(?: of)?|few)\s+(?:more\s+|extra\s+)?(days?|weeks?)\b/i;
const GENERIC = new Set(['service', 'api', 'page', 'task', 'work', 'screen', 'flow', 'the', 'app']);

export type Classification = {
  kind: 'delay' | 'blocker' | 'resolved' | 'none';
  task_id: string | null;
  delay_days: number;
  confidence: number;
  candidates: { task_id: string; score: number }[];
  reason: string;
};

export function scoreTasks(text: string, tasks: { id: string; key: string; title: string }[]) {
  const mt = new Set(tokens(text));
  const keyHit = tasks.find((t) => new RegExp(`\\b${t.key}\\b`, 'i').test(text));
  if (keyHit) return [{ task_id: keyHit.id, score: 1 }];
  return tasks
    .map((t) => {
      const tt = tokens(t.title);
      const distinct = tt.filter((x) => !GENERIC.has(x));
      const use = distinct.length ? distinct : tt;
      const hits = use.filter((x) => mt.has(x)).length;
      const bonus = tt.filter((x) => GENERIC.has(x) && mt.has(x)).length * 0.01;
      return { task_id: t.id, score: use.length ? hits / use.length + bonus : 0 };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
}

export function classifyLocal(text: string, tasks: { id: string; key: string; title: string }[]): Classification {
  const none = (reason: string): Classification => ({ kind: 'none', task_id: null, delay_days: 0, confidence: 0, candidates: [], reason });
  let kind: Classification['kind'] = 'none';
  let strength = 0;
  if (RESOLVED_RE.test(text)) { kind = 'resolved'; strength = 0.85; }
  else if (NEGATED_RE.test(text)) return none('negated');
  else if (DELAY_RE.test(text)) { kind = 'delay'; strength = 0.8; }
  else if (BLOCK_RE.test(text)) { kind = 'blocker'; strength = 0.85; }
  if (kind === 'none') return none('no risk language');

  let delay = 0;
  const dm = text.match(DAYS_RE);
  if (dm) {
    const n = /^\d/.test(dm[1]) ? parseFloat(dm[1]) : NUM[dm[1].toLowerCase().replace(/ of$/, '')] ?? 1;
    delay = n * (/^w/i.test(dm[2]) ? 7 : 1);
    if (kind === 'delay') strength = 0.95;
  }
  if (kind !== 'resolved' && !delay) delay = 1;

  const cands = scoreTasks(text, tasks);
  if (!cands.length) return { ...none('no task mentioned'), kind, delay_days: delay };
  const [top, second] = cands;
  let quality = top.score >= 1 ? 1 : top.score >= 0.5 ? 0.85 : 0.5;
  if (second && Math.abs(second.score - top.score) < 0.05) quality = Math.min(quality, 0.5); // ambiguous
  return {
    kind, task_id: top.task_id, delay_days: delay, confidence: +(strength * quality).toFixed(2), candidates: cands.slice(0, 3),
    reason: `${kind} language${dm ? `, "${dm[0]}"` : ''}; matched task by name (score ${top.score.toFixed(2)})`,
  };
}

// ───────────────────────── Meetings ─────────────────────────

const DECISION_RE = /\b(we decided|decided to|decision:|agreed|let'?s go with|we'?ll go with|final call)\b/i;
const ACTION_SELF_RE = /\b(i'?ll|i will|i'?m going to|action(?: item)?:|todo:)\s+(.+)/i;
const ACTION_OTHER_RE = /\b([A-Z][a-z]+)(?:,)?\s+(?:will|can you|could you|please)\s+(.+)/;

export function extractMeetingLocal(transcript: string, members: { id: string; name: string }[]) {
  const byFirst = new Map(members.map((m) => [m.name.split(' ')[0].toLowerCase(), m]));
  const decisions: { text: string; speaker: string }[] = [];
  const actions: { text: string; owner_id: string | null; speaker: string }[] = [];
  for (const line of transcript.split(/\r?\n/)) {
    const m = line.match(/^\s*([^:]{1,40}):\s*(.+)$/);
    if (!m) continue;
    const speaker = m[1].trim(); const said = m[2].trim();
    for (const sentence of said.split(/(?<=[.!?])\s+/)) {
      if (DECISION_RE.test(sentence)) {
        const text = sentence
          .replace(/^.*?(we decided|decided|decision:|agreed|let'?s go with|we'?ll go with|final call)\s*/i, (_m, k: string) => (/go with/i.test(k) ? 'Go with ' : ''))
          .replace(/^[\s:,]+/, '').replace(/^to\s+/i, '').replace(/[.]+$/, '');
        decisions.push({ text: cap(text), speaker });
      }
      const self = sentence.match(ACTION_SELF_RE);
      const other = sentence.match(ACTION_OTHER_RE);
      if (other && byFirst.has(other[1].toLowerCase())) {
        actions.push({ text: cleanAction(other[2]), owner_id: byFirst.get(other[1].toLowerCase())!.id, speaker });
      } else if (self) {
        actions.push({ text: cleanAction(self[2]), owner_id: byFirst.get(speaker.split(' ')[0].toLowerCase())?.id ?? null, speaker });
      }
    }
  }
  return { decisions, actions };
}
function cleanAction(s: string) {
  return cap(s.replace(/\?$/, '').replace(/\s+(by|before|on)\s+(mon|tue|wed|thu|fri|sat|sun)\w*.*$/i, '').replace(/[.!]+$/, '').trim());
}
