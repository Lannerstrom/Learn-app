// Learning tracker: usage time, quiz results, re-read suggestions, and a "usefulness to study now" score.
import fs from 'node:fs';
import path from 'node:path';

const DAY = 86400000;
const IDLE_CAP = 5 * 60000; // gaps longer than this between actions don't count as study time
const BOX_DAYS = [0, 1, 3, 7, 14, 30]; // review interval per Leitner box

export const key = (subject, topic) => `${subject}/${topic}`.toLowerCase().trim();
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function emptyData() {
  return { usage: {}, topics: {}, rereads: [] }; // usage: { 'YYYY-MM-DD': { subject: minutes } }
}

export class Tracker {
  constructor(file) {
    this.file = file;
    this.data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : emptyData();
    this.lastPing = {}; // chatId -> ms
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file); // atomic replace so a crash can't leave half a file
  }
  // Call on every user action in a chat; adds the time since the previous action (capped) to today's usage.
  ping(chatId, subject, now = Date.now()) {
    const prev = this.lastPing[chatId];
    this.lastPing[chatId] = now;
    if (!prev || !subject) return;
    const mins = Math.min(now - prev, IDLE_CAP) / 60000;
    const d = (this.data.usage[dayOf(now)] ??= {});
    d[subject] = (d[subject] || 0) + mins;
    this.save();
  }
  topic(subject, topic) {
    return (this.data.topics[key(subject, topic)] ??= { subject, topic, results: [], lastStudied: null });
  }
  // correct: true/false; confidence: 'sure' | 'unsure' | 'guess' | null
  record(subject, topic, correct, confidence = null, kind = 'check', now = Date.now()) {
    const t = this.topic(subject, topic);
    t.results.push({ at: now, correct: !!correct, confidence, kind });
    t.lastStudied = now;
    this.save();
    return t;
  }
  addReread(subject, topic, note, reason, now = Date.now()) {
    const k = key(subject, topic);
    if (this.data.rereads.some((r) => r.key === k && r.note === note && !r.done)) return;
    this.data.rereads.push({ key: k, subject, topic, note, reason, at: now, done: false });
    this.save();
  }
  // Claude usage per day: cost is the API-equivalent estimate the SDK reports.
  addClaude(cost, usage = {}, now = Date.now()) {
    const d = ((this.data.claude ??= {})[dayOf(now)] ??= { cost: 0, turns: 0, input: 0, output: 0 });
    d.cost += cost || 0;
    d.turns += 1;
    d.input += (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    d.output += usage.output_tokens || 0;
    this.save();
  }
  claudeSummary(now = Date.now()) {
    const c = this.data.claude || {};
    const today = c[dayOf(now)] || { cost: 0, turns: 0, input: 0, output: 0 };
    let week = 0;
    for (let i = 0; i < 7; i++) week += c[dayOf(now - i * DAY)]?.cost || 0;
    return { today, weekCost: week };
  }
  doneReread(i) {
    if (this.data.rereads[i]) { this.data.rereads[i].done = true; this.save(); }
  }
  // ---- question bank: every quiz question Claude asks, replayed later by code (no model) ----
  // Leitner boxes: right & sure moves up a box, right but unsure stays, wrong drops to box 0 (due again now).
  #entry(q, now) {
    const qs = (this.data.questions ??= []);
    let e = qs.find((x) => key(x.subject, x.topic) === key(q.subject, q.topic) && x.question === q.question);
    if (!e) qs.push((e = { id: (qs.at(-1)?.id ?? -1) + 1, subject: q.subject, topic: q.topic, question: q.question, options: q.options || [],
      correct: q.options ? q.correct : null, answer: q.answer || null, explanation: q.explanation || '', hint: q.hint || null, box: 0, due: now, history: [] }));
    return e;
  }
  // multiple choice, from the lesson's quiz tool
  saveQuestion(q, choice, confidence, now = Date.now()) {
    const e = this.#entry(q, now);
    return this.#grade(e, choice === e.correct, confidence, now);
  }
  // typed question Claude graded itself (record_result with question + answer): reviewed later as a flashcard
  saveTyped(q, correct, confidence, now = Date.now()) {
    return this.#grade(this.#entry({ ...q, options: null }, now), !!correct, confidence, now);
  }
  // choice for multiple choice; self = 'right' | 'partly' | 'wrong' for a typed question (you mark yourself)
  // variant: true when the review showed e.variant (a reworded copy) instead of the original
  answerQuestion(id, { choice = null, confidence = null, self = null, variant = false }, now = Date.now()) {
    const e = this.data.questions?.find((x) => x.id === id);
    if (!e) return null;
    const typed = !e.options.length;
    const src = variant && e.variant && !typed ? e.variant : e;
    const ok = typed ? self !== 'wrong' : choice === src.correct;
    const conf = typed ? (self === 'right' ? 'sure' : 'unsure') : confidence;
    if (src !== e) delete e.variant; // used up: a fresh one gets made for the next review
    this.#grade(e, ok, conf, now);
    this.record(e.subject, e.topic, ok, conf, 'review', now);
    return { correct: ok, correctIndex: src.correct, explanation: src.explanation, answer: e.answer };
  }
  // Store a reworded copy of a multiple-choice question; it is shown at its next review.
  setVariant(id, v) {
    const e = this.data.questions?.find((x) => x.id === id);
    if (!e || e.noVariant || !e.options.length) return false;
    e.variant = v;
    this.save();
    return true;
  }
  // "Bad question": drop the variant and never make another one for this question.
  badVariant(id) {
    const e = this.data.questions?.find((x) => x.id === id);
    if (!e) return false;
    delete e.variant;
    e.noVariant = true;
    this.save();
    return true;
  }
  // Warm-up before a lesson: the worst due question from each of up to n different topics.
  warmup(subject, n = 3, now = Date.now()) {
    const seen = new Set();
    return this.deck(subject, null, now, 1e9).filter((e) => !seen.has(key(e.subject, e.topic)) && seen.add(key(e.subject, e.topic))).slice(0, n);
  }
  #grade(e, ok, confidence, now) {
    e.history.push({ at: now, correct: ok, confidence });
    e.box = !ok ? 0 : confidence === 'sure' ? Math.min(e.box + 1, BOX_DAYS.length - 1) : Math.max(e.box, 1);
    e.due = now + BOX_DAYS[e.box] * DAY;
    this.save();
    return ok;
  }
  // Due questions, worst first: missed last time, then lowest box, then longest overdue. topic: all of that topic, due or not.
  deck(subject, topic = null, now = Date.now(), limit = 20) {
    const last = (e) => e.history.at(-1);
    return (this.data.questions || [])
      .filter((e) => e.subject.toLowerCase() === String(subject).toLowerCase() && (topic ? key(subject, e.topic) === key(subject, topic) : e.due <= now))
      .sort((a, b) => (last(a)?.correct ?? 1) - (last(b)?.correct ?? 1) || a.box - b.box || a.due - b.due)
      .slice(0, limit);
  }
  // Two misses in a row on a topic => true (caller then suggests re-reading its notes).
  struggling(subject, topic) {
    const r = this.topic(subject, topic).results.slice(-2);
    return r.length === 2 && r.every((x) => !x.correct);
  }
}

// Parse the table in <Subject>/Lessons/Progress.md (format defined by the course skill).
export function parseProgress(md) {
  const rows = [];
  for (const line of md.split('\n')) {
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 5 || /^-+$/.test(cells[0].replace(/:/g, '')) || cells[0].toLowerCase() === 'topic') continue;
    const [topic, status, date, weak, next] = cells;
    rows.push({ topic, status: status.toLowerCase(), date: date || null, weak: weak || '', nextReview: next || null });
  }
  return rows;
}

const parseDate = (s) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s.slice(0, 10)) : null);

// Score 0–100: how useful it is to study/review this topic right now, with human-readable reasons.
export function usefulness(row, stats, index, total, openRereads, now = Date.now()) {
  let score = 0;
  const why = [];
  const next = parseDate(row.nextReview);
  if (next !== null && next <= now && row.status !== 'todo') {
    const over = Math.floor((now - next) / DAY);
    score += 15 + Math.min(over, 14) * 1.5;
    why.push(over > 0 ? `review overdue ${over}d` : 'review due today');
  }
  if (stats.attempts > 0) {
    score += (1 - stats.accuracy) * 30;
    if (stats.accuracy < 0.7) why.push(`accuracy ${Math.round(stats.accuracy * 100)}%`);
  }
  if (stats.confidentWrong) {
    score += Math.min(stats.confidentWrong * 5, 15);
    why.push(`${stats.confidentWrong}× wrong while sure`);
  }
  if (row.weak) { score += 5; why.push('has weak spots'); }
  if (openRereads) { score += 10; why.push('re-read suggested'); }
  // shortcut: plan order stands in for "how many later topics build on this"; upgrade to real prereq links if plans get them.
  if (total > 1 && row.status !== 'todo') {
    const base = (total - 1 - index) / (total - 1);
    score += base * 20;
    if (base > 0.6 && score > 20) why.push('basis for later topics');
  }
  return { score: Math.round(Math.min(score, 100)), why };
}

export function topicStats(t) {
  const recent = (t?.results || []).slice(-10);
  const right = recent.filter((r) => r.correct).length;
  return {
    attempts: recent.length,
    accuracy: recent.length ? right / recent.length : 1,
    confidentWrong: recent.filter((r) => !r.correct && r.confidence === 'sure').length,
    lastStudied: t?.lastStudied || null,
  };
}

export function overview(tracker, vault, subjects, now = Date.now()) {
  const d = tracker.data;
  const out = { subjects: [], usage: { today: 0, week: 0, streak: 0, perSubjectWeek: {} }, rereads: [] };
  // usage
  for (let i = 0; i < 7; i++) {
    const day = d.usage[dayOf(now - i * DAY)] || {};
    for (const [s, m] of Object.entries(day)) {
      out.usage.week += m;
      out.usage.perSubjectWeek[s] = (out.usage.perSubjectWeek[s] || 0) + m;
      if (i === 0) out.usage.today += m;
    }
  }
  for (let i = d.usage[dayOf(now)] ? 0 : 1; d.usage[dayOf(now - i * DAY)]; i++) out.usage.streak++;
  out.rereads = d.rereads.map((r, i) => ({ ...r, i })).filter((r) => !r.done);

  for (const subject of subjects) {
    const pf = path.join(vault, subject, 'Lessons', 'Progress.md');
    const rows = fs.existsSync(pf) ? parseProgress(fs.readFileSync(pf, 'utf8')) : [];
    // topics the tracker knows but Progress.md doesn't list yet
    for (const t of Object.values(d.topics)) {
      if (t.subject.toLowerCase() === subject.toLowerCase() && !rows.some((r) => key(subject, r.topic) === key(subject, t.topic)))
        rows.push({ topic: t.topic, status: 'in progress', date: null, weak: '', nextReview: null });
    }
    const topics = rows.map((row, i) => {
      const k = key(subject, row.topic);
      const stats = topicStats(d.topics[k]);
      const last = Math.max(stats.lastStudied || 0, parseDate(row.date) || 0) || null;
      const open = out.rereads.filter((r) => r.key === k).length;
      return { ...row, ...stats, lastStudied: last, daysSince: last ? Math.floor((now - last) / DAY) : null,
        ...usefulness(row, stats, i, rows.length, open, now) };
    });
    out.subjects.push({ name: subject, topics, minutesWeek: Math.round(out.usage.perSubjectWeek[subject] || 0), reviewDue: tracker.deck(subject, null, now, 1e9).length });
  }
  out.usage.today = Math.round(out.usage.today);
  out.usage.week = Math.round(out.usage.week);
  return out;
}

// Notes in the subject folder whose file name mentions the topic (for automatic re-read suggestions).
export function findNotes(vault, subject, topic, limit = 3, skip = /exercise|progress/i) {
  const dir = path.join(vault, subject);
  const words = topic.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
  const hits = [];
  const walk = (p) => {
    for (const e of fs.existsSync(p) ? fs.readdirSync(p, { withFileTypes: true }) : []) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith('.md') && !skip.test(e.name) && words.some((w) => e.name.toLowerCase().includes(w)))
        hits.push(path.relative(vault, f));
    }
  };
  walk(dir);
  return hits.slice(0, limit);
}
