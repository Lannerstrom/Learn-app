import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Tracker, parseProgress, usefulness, topicStats, overview, findNotes } from '../tracker.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'learn-'));
const DAY = 86400000;

test('parseProgress reads the course table and skips header/separator', () => {
  const rows = parseProgress(`# Math progress\n| Topic | Status | Date | Weak spots | Next review |\n|---|---|---|---|---|\n| Equations | learned | 2026-11-10 | ±roots | 2026-11-13 |\n| Logs | todo | | | |\n`);
  assert.deepEqual(rows.map((r) => [r.topic, r.status, r.nextReview]), [['Equations', 'learned', '2026-11-13'], ['Logs', 'todo', null]]);
});

test('usage: time between actions counts, idle gaps are capped at 5 min', () => {
  const t = new Tracker(path.join(tmp(), 't.json'));
  const t0 = Date.parse('2026-11-16T10:00:00Z');
  t.ping('c', 'Math', t0);
  t.ping('c', 'Math', t0 + 2 * 60000);
  t.ping('c', 'Math', t0 + 62 * 60000); // hour-long gap -> only 5 min
  assert.equal(t.data.usage['2026-11-16'].Math, 7);
});

test('struggling after two misses in a row, and stats count confident misses', () => {
  const t = new Tracker(path.join(tmp(), 't.json'));
  t.record('Math', 'Logs', true);
  t.record('Math', 'Logs', false, 'sure');
  assert.equal(t.struggling('Math', 'Logs'), false);
  t.record('Math', 'Logs', false, 'unsure');
  assert.equal(t.struggling('Math', 'logs'), true); // key is case-insensitive
  const s = topicStats(t.topic('Math', 'Logs'));
  assert.equal(s.attempts, 3);
  assert.equal(s.confidentWrong, 1);
});

test('usefulness: overdue weak basics beat fresh, accurate later topics', () => {
  const now = Date.parse('2026-11-16');
  const weak = usefulness({ status: 'learned', nextReview: '2026-11-06', weak: 'x' }, { attempts: 5, accuracy: 0.4, confidentWrong: 2 }, 0, 5, 1, now);
  const fine = usefulness({ status: 'done', nextReview: '2026-12-30', weak: '' }, { attempts: 5, accuracy: 1, confidentWrong: 0 }, 4, 5, 0, now);
  assert.ok(weak.score > 80 && weak.score <= 100, String(weak.score));
  assert.equal(fine.score, 0);
  assert.ok(weak.why.some((w) => w.includes('overdue 10d')));
});

test('overview merges Progress.md with tracker data and reports time since studied', () => {
  const vault = tmp();
  fs.mkdirSync(path.join(vault, 'Math', 'Lessons'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Math', 'Lessons', 'Progress.md'), '| Topic | Status | Date | Weak spots | Next review |\n|---|---|---|---|---|\n| Equations | learned | 2026-11-10 | | 2026-11-13 |\n');
  fs.writeFileSync(path.join(vault, 'Math', 'Logarithms.md'), '# Logs');
  const t = new Tracker(path.join(vault, 't.json'));
  const now = Date.parse('2026-11-16T12:00:00Z');
  t.record('Math', 'Logarithms', false, null, 'check', now - DAY);
  const o = overview(t, vault, ['Math'], now);
  const [eq, logs] = o.subjects[0].topics;
  assert.equal(eq.daysSince, 6);
  assert.equal(logs.topic, 'Logarithms');
  assert.equal(logs.daysSince, 1);
  assert.deepEqual(findNotes(vault, 'Math', 'Logarithms'), ['Math/Logarithms.md']);
});

test('review deck: wrong drops to box 0 and comes first, right+sure spaces it out, unsure stays', () => {
  const t = new Tracker(path.join(tmp(), 't.json'));
  const now = Date.parse('2026-11-16T10:00:00Z');
  const q = (question) => ({ subject: 'Math', topic: 'Exponents', question, options: ['a', 'b'], correct: 0, explanation: 'x' });
  assert.equal(t.saveQuestion(q('Q1'), 0, 'sure', now), true);
  assert.equal(t.saveQuestion(q('Q2'), 1, 'sure', now), false);
  t.saveQuestion(q('Q3'), 0, 'unsure', now);
  t.saveQuestion(q('Q1'), 0, 'sure', now); // same question again: no duplicate, moves up
  assert.equal(t.data.questions.length, 3);
  assert.deepEqual(t.data.questions.map((e) => e.box), [2, 0, 1]);
  assert.deepEqual(t.deck('Math', null, now).map((e) => e.question), ['Q2']); // only the missed one is due now
  assert.deepEqual(t.deck('math', null, now + 2 * DAY).map((e) => e.question), ['Q2', 'Q3']);
  assert.deepEqual(t.deck('Math', 'exponents', now).map((e) => e.question), ['Q2', 'Q3', 'Q1']); // a topic gives all, worst first
  const r = t.answerQuestion(t.data.questions[1].id, { choice: 0, confidence: 'sure' }, now);
  assert.deepEqual(r, { correct: true, correctIndex: 0, explanation: 'x', answer: null });
  assert.equal(t.topic('Math', 'Exponents').results.at(-1).kind, 'review');
  assert.equal(t.answerQuestion(99, { choice: 0, confidence: 'sure' }, now), null);
});

test('typed questions: saved as flashcards, self-marking moves the box', () => {
  const t = new Tracker(path.join(tmp(), 't.json'));
  const now = Date.parse('2026-11-16T10:00:00Z');
  const q = { subject: 'Math', topic: 'Fractions', question: 'Combine 3/(x+2) - 1/(x-4)', answer: '(2x-14)/((x+2)(x-4))', hint: 'common denominator' };
  assert.equal(t.saveTyped(q, false, 'sure', now), false);
  const e = t.data.questions[0];
  assert.deepEqual([e.options, e.correct, e.answer, e.hint, e.box], [[], null, q.answer, 'common denominator', 0]);
  assert.equal(t.answerQuestion(e.id, { self: 'partly' }, now).correct, true);
  assert.equal(e.box, 1); // partly = right but unsure
  t.answerQuestion(e.id, { self: 'right' }, now);
  assert.equal(e.box, 2);
  assert.equal(t.answerQuestion(e.id, { self: 'wrong' }, now).answer, q.answer);
  assert.equal(e.box, 0);
});

test('variants are graded by their own answer, used up once, and stop after "bad question"', () => {
  const t = new Tracker(path.join(tmp(), 't.json'));
  const now = Date.now();
  t.saveQuestion({ subject: 'Math', topic: 'Logs', question: 'log2 8?', options: ['2', '3'], correct: 1 }, 0, 'sure', now - 2 * DAY);
  const id = t.data.questions[0].id;
  assert.ok(t.setVariant(id, { question: 'log2 4?', options: ['2', '3'], correct: 0, explanation: '' }));
  const r = t.answerQuestion(id, { choice: 0, confidence: 'sure', variant: true });
  assert.equal(r.correct, true);
  assert.equal(r.correctIndex, 0);
  assert.equal(t.data.questions[0].variant, undefined);
  t.badVariant(id);
  assert.equal(t.setVariant(id, { question: 'x', options: ['a', 'b'], correct: 0 }), false);
});

test('warmup picks one due question per topic', () => {
  const t = new Tracker(path.join(tmp(), 't.json'));
  const old = Date.now() - 2 * DAY;
  for (const [topic, q] of [['A', 1], ['A', 2], ['B', 3], ['C', 4], ['D', 5]]) t.saveQuestion({ subject: 'Math', topic, question: `q${q}`, options: ['x', 'y'], correct: 0 }, 1, 'sure', old);
  const w = t.warmup('Math');
  assert.equal(w.length, 3);
  assert.equal(new Set(w.map((e) => e.topic)).size, 3);
});
