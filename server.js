// Learn app server: serves the PWA, runs Claude (Agent SDK) with the teach/course/explain skills, tracks progress.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import * as webpush from 'web-push';
import { Tracker, overview, findNotes, key } from './tracker.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const VAULT = path.resolve(process.env.VAULT || path.join(os.homedir(), 'Obsidian'));
const SKILLS = path.join(os.homedir(), '.claude', 'skills');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || '127.0.0.1';
fs.mkdirSync(DATA, { recursive: true });

const tokenFile = path.join(DATA, 'token');
if (!process.env.APP_TOKEN && !fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(18).toString('base64url'), { mode: 0o600 });
const TOKEN = process.env.APP_TOKEN || fs.readFileSync(tokenFile, 'utf8').trim();

const tracker = new Tracker(path.join(DATA, 'tracker.json'));
const chats = new Map();
// chats: chatId -> { id, title, subject, sessionId, events, listeners, pending, quizzes, busy }
const limits = {}; // latest subscription limit info per window (five_hour, seven_day, ...) from rate_limit_event

// ---------- chat persistence + skill-session cache ----------
// Each skill keeps its own Claude session. The MAX_ACTIVE most recent stay resumable, so switching back (or reopening the
// app, or a server restart) continues with full context instead of re-reading notes. Older ones get a recap, then are released.
const CHATS_FILE = path.join(DATA, 'chats.json');
const MAX_ACTIVE = 3;
const MAX_KEPT = 20; // chats kept on disk as history

function newChat(subject, title, skill = null) {
  const chat = { id: crypto.randomUUID(), title: String(title).slice(0, 60), subject, skill, mode: modeOf(String(title)), cached: !!skill, lastUsed: Date.now(),
    sessionId: undefined, events: [], listeners: new Set(), pending: new Map(), quizzes: new Map(), busy: false };
  chats.set(chat.id, chat);
  if (skill) enforceCache(chat);
  return chat;
}
const findCached = (subject, skill) => [...chats.values()].find((c) => c.cached && c.subject === subject && c.skill?.toLowerCase() === skill.toLowerCase());
function enforceCache(keep) {
  const active = [...chats.values()].filter((c) => c.cached && c !== keep).sort((a, b) => b.lastUsed - a.lastUsed);
  for (const c of active.slice(MAX_ACTIVE - 1)) evict(c);
}
async function evict(chat, prompt = RECAP_PROMPT, reason) { // write notes, then forget the Claude session; the chat stays as history
  if (chat.closing) return;
  chat.closing = true;
  chat.cached = false;
  try {
    if (chat.busy) { chat.abort?.abort(); await chat.turn; }
    if (chat.sessionId) await runTurn(chat, prompt, BG_MODEL);
    chat.sessionId = undefined;
    chat.context = 0;
    emit(chat, { type: 'cleared', reason });
  } finally { chat.closing = false; }
}

// Idle close: after IDLE_MINUTES without learner activity, save progress to the vault and close the session.
const IDLE_MS = (+process.env.IDLE_MINUTES || 60) * 60000;
setInterval(() => {
  for (const chat of chats.values()) {
    const working = chat.busy && !chat.pending.size; // Claude is mid-reply, not waiting on the learner
    if (chat.sessionId && !working && !chat.closing && Date.now() - chat.lastUsed > IDLE_MS) evict(chat, SAVE_PROMPT, 'idle');
  }
}, Math.min(5 * 60000, IDLE_MS / 2)).unref();
const startTurn = (chat, t, png) => (chat.turn = runTurn(chat, t, undefined, png));

// Small "already loaded" block for a new session: progress table, the skill's recap, skill note and lesson-note tail.
function contextPack(subject, skill) {
  if (!subject) return '';
  const base = path.join(VAULT, subject);
  const read = (rel, max, tail = false) => {
    const f = path.resolve(base, rel);
    if (!inside(f, base) || !fs.existsSync(f)) return '';
    const t = fs.readFileSync(f, 'utf8');
    return t.length <= max ? t : tail ? '…' + t.slice(-max) : t.slice(0, max) + '…';
  };
  const parts = [];
  const add = (label, body) => body.trim() && parts.push(`## ${label}\n${body.trim()}`);
  add(`${subject}/Lessons/Progress.md`, read('Lessons/Progress.md', 3000));
  const lessons = path.join(base, 'Lessons');
  const newest = (dir, filter) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md') && filter(f))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t).map((x) => x.f) : []);
  if (skill && !/[\\/]/.test(skill)) {
    add(`${subject}/Lessons/Recaps/${skill}.md`, read(`Lessons/Recaps/${skill}.md`, 1200, true));
    add(`${subject}/Skill maps/${skill}.md`, read(`Skill maps/${skill}.md`, 2500));
    const words = skill.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    const lesson = newest(lessons, (f) => f !== 'Progress.md' && words.some((w) => f.toLowerCase().includes(w)))[0];
    if (lesson) add(`${subject}/Lessons/${lesson} (end)`, read(`Lessons/${lesson}`, 2000, true));
  } else {
    for (const r of newest(path.join(lessons, 'Recaps'), () => true).slice(0, 3)) add(`${subject}/Lessons/Recaps/${r}`, read(`Lessons/Recaps/${r}`, 400, true));
    const lesson = newest(lessons, (f) => f !== 'Progress.md')[0];
    if (lesson) add(`${subject}/Lessons/${lesson} (end)`, read(`Lessons/${lesson}`, 2000, true));
  }
  return parts.length ? `\n\n<already_loaded note="Current vault content. Don't Read these files again unless you need a part that isn't shown.">\n${parts.join('\n\n')}\n</already_loaded>` : '';
}

let saveTimer = null;
const saveChats = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveChatsNow, 2000); };
function saveChatsNow() {
  clearTimeout(saveTimer);
  const keep = [...chats.values()].sort((a, b) => b.cached - a.cached || b.lastUsed - a.lastUsed).slice(0, MAX_KEPT);
  const data = keep.map(({ listeners, pending, abort, turn, busy, quizzes, ...c }) => ({ ...c, quizzes: Object.fromEntries(quizzes) }));
  fs.writeFileSync(CHATS_FILE + '.tmp', JSON.stringify(data));
  fs.renameSync(CHATS_FILE + '.tmp', CHATS_FILE);
}
function loadChats() {
  if (!fs.existsSync(CHATS_FILE)) return;
  for (const c of JSON.parse(fs.readFileSync(CHATS_FILE, 'utf8'))) {
    const chat = { ...c, listeners: new Set(), pending: new Map(), quizzes: new Map(Object.entries(c.quizzes || {})), busy: false };
    if (chat.events.length && chat.events.at(-1).type !== 'done') chat.events.push({ type: 'done', n: chat.events.length }); // turn died with the old server
    chats.set(chat.id, chat);
  }
}
loadChats();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { saveChatsNow(); process.exit(0); });

const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);

function findByName(dir, file) { // resolves Obsidian [[wikilinks]] by file name
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase() === file.toLowerCase()) return p;
    if (e.isDirectory()) { const r = findByName(p, file); if (r) return r; }
  }
  return null;
}

function subjects() {
  return fs.readdirSync(VAULT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .filter((n) => fs.existsSync(path.join(VAULT, n, 'Lessons')) || fs.readdirSync(path.join(VAULT, n)).some((f) => /plan\.md$/i.test(f)));
}

function skillText(name) {
  const f = path.join(SKILLS, name, 'SKILL.md');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/^---[\s\S]*?---\n/, '') : '';
}

// Which skills go into the system prompt, by chat mode. Anything else is fetched with mcp__learn__load_skill when needed.
const MODE_SKILLS = { lesson: ['course', 'teach'], explain: ['explain'], map: ['skillmap'] };
const SKILL_BLURB = { course: 'run a subject plan topic by topic, reviews, progress', teach: 'interactive teaching: probe, plan, teach, practice',
  explain: 'write an explanation note with sources (videos first)', skillmap: 'linked skill notes; walk down to the root cause of a repeated mistake, save the path' };
const modeOf = (t) => (/^explain /i.test(t) ? 'explain' : /^map out/i.test(t) ? 'map' : 'lesson');

function systemPrompt(subject, mode = 'lesson') {
  const loaded = MODE_SKILLS[mode] || MODE_SKILLS.lesson;
  const other = Object.keys(SKILL_BLURB).filter((k) => !loaded.includes(k));
  return `You are a patient tutor inside a learning app on the learner's Android phone. Today is ${new Date().toISOString().slice(0, 10)}.
The learner's Obsidian vault is ${VAULT} (your working directory). Current subject: ${subject || 'none chosen'}.
Replies are rendered as Markdown with LaTeX ($...$, $$...$$) and \`\`\`mermaid blocks. Keep messages phone-sized: short paragraphs, one idea at a time.

# App tools (use these INSTEAD of AskUserQuestion, which doesn't exist here)
- mcp__learn__quiz: every graded multiple-choice question (the skills' \`quiz\`). The app grades it, shows ✓/✗ and your explanation instantly, asks confidence, and records it. Always pass subject + topic (topic = the row name used in Progress.md).
- mcp__learn__ask: ungraded questions (goals, preferences, direction) — the skills' \`ask_user_question\`.
- Free-recall / explain-back questions: ask in plain chat, grade the reply yourself, then call mcp__learn__record_result so it is tracked. For a typed problem, pass question + a short worked answer: it goes into the learner's review deck.
- Give every quiz a hint (method nudge, not the answer).
- The learner may send their scratch paper (an image or text) to check their working: find the first wrong step and say exactly what went wrong there.
- mcp__learn__suggest_reread: when the learner struggles because an earlier, basic topic is shaky, point them to the existing vault note that covers it (lesson, explanation or topic note). Use Glob/Grep to find it. Then briefly recap the key point and continue.
- mcp__learn__lesson_done: call once when a lesson is finished, so the app shows a New lesson button. Not mid-lesson.
- Writing: you may create new notes, and edit files under Lessons/, Explanations/ or Skill maps/. Other existing notes are read-only.

# Skill sessions
Each skill has its own cached chat (the app keeps the 3 most recent). Call mcp__learn__current_skill as soon as you know which topic/skill this chat is about. If you can see the earlier conversation, just continue from it: don't re-read notes you already read here.

# Fresh start after Clear
Chats can be cleared to save tokens, so you may not see earlier messages. If the learner refers to something you don't see, or says "continue", read that skill's recap in ${subject ? subject + '/' : ''}Lessons/Recaps/ first (tiny), and only if needed the newest lesson note and Progress.md, to see where things stand. Don't re-probe what the notes already record.

# How the request maps to skills
"continue <subject>" / "next lesson" / "start a course" → course skill. "teach me X" → teach skill. "explain X" → explain skill. "map out X" / "why do I keep getting X wrong" → skillmap skill. The learner chooses what to learn: when they name a topic or sub-skill ("I want to work on…", "Switch:…"), go with it, never force the recommended one.

# Saving tokens
Every tool call re-sends this whole conversation, so: don't re-read files whose content is already in this conversation (including the "Already loaded" block in a message); read several files in one step when you need them; search the web only when you are actually unsure.

${other.length ? `# Skills not loaded (call mcp__learn__load_skill once, only when you need one)\n${other.map((k) => `- ${k}: ${SKILL_BLURB[k]}`).join('\n')}\n\n` : ''}${loaded.map((k) => `<skill name="${k}">\n${skillText(k)}\n</skill>`).join('\n')}`;
}

function emit(chat, ev) {
  ev.n = chat.events.length;
  chat.events.push(ev);
  saveChats();
  for (const l of chat.listeners) l(ev);
}

function waitForAnswer(chat, ev) {
  const id = crypto.randomUUID();
  emit(chat, { ...ev, id });
  return new Promise((resolve, reject) => chat.pending.set(id, { resolve, reject }));
}

const text = (s) => ({ content: [{ type: 'text', text: s }] });

function rereadIfStruggling(chat, subject, topic) {
  if (!tracker.struggling(subject, topic)) return '';
  const notes = findNotes(VAULT, subject, topic);
  for (const note of notes) {
    tracker.addReread(subject, topic, note, 'missed twice in a row');
    emit(chat, { type: 'reread', subject, topic, note, reason: 'missed twice in a row' });
  }
  return `\nThe learner has now missed "${topic}" twice in a row. ${notes.length ? `The app suggested re-reading: ${notes.join(', ')}.` : 'No note for it was found.'} Consider whether a more basic prerequisite is the real gap; if so use suggest_reread for it and recap before going on.`;
}

function learnTools(chat) {
  const st = { subject: z.string().describe('Vault subject folder, e.g. "Math"'), topic: z.string().describe('Topic name as in Progress.md') };
  return createSdkMcpServer({
    name: 'learn',
    tools: [
      tool('quiz', 'Ask ONE graded multiple-choice question. The app shows it, collects the answer and confidence, shows ✓/✗ with your explanation, and records the result.', {
        ...st,
        question: z.string(),
        options: z.array(z.string()).min(2).max(6).describe('Bare claims, no justification, parallel wording'),
        correct: z.number().int().min(0).describe('0-based index of the correct option'),
        explanation: z.string().describe('Shown after answering: why the right answer is right and the tempting ones wrong'),
        hint: z.string().optional().describe('A nudge toward the method without giving the answer away. The learner can reveal it before answering.'),
        kind: z.enum(['probe', 'check', 'review', 'practice']).default('check'),
      }, async (a) => {
        if (a.correct >= a.options.length) return text('Error: correct index out of range; ask again.');
        const ans = await waitForAnswer(chat, { type: 'quiz', subject: a.subject, topic: a.topic, question: a.question, options: a.options, hint: a.hint || null });
        if (ans.hinted && ans.confidence === 'sure') ans.confidence = 'unsure'; // a right answer after a hint doesn't count as solid
        if (ans.text) return text(`Learner replied in their own words instead of picking an option: "${ans.text}" (confidence: ${ans.confidence || 'not given'}). If it's an answer, grade it, tell them, and call record_result. If it's a request (e.g. switching topic), skip the question (don't record it) and do what they ask.`);
        const ok = ans.choice === a.correct;
        tracker.record(a.subject, a.topic, ok, ans.confidence, a.kind);
        tracker.saveQuestion(a, ans.choice, ans.confidence); // into the review deck
        chat.quizzes.set(ans.id, { ...a, choice: ans.choice, confidence: ans.confidence }); // kept for the Explain button
        emit(chat, { type: 'quiz_result', id: ans.id, correct: ok, correctIndex: a.correct, explanation: a.explanation });
        return text(`Learner chose "${a.options[ans.choice]}" — ${ok ? 'CORRECT' : `WRONG (correct: "${a.options[a.correct]}")`}. Confidence: ${ans.confidence || 'not given'}.${ans.hinted ? ' They used the hint.' : ''}
The app already showed ✓/✗ and your explanation, so don't repeat it.${!ok && ans.confidence === 'sure' ? ' They were SURE and wrong: find and fix the misconception before moving on.' : ''}${!ok ? rereadIfStruggling(chat, a.subject, a.topic) : ''}`);
      }),
      tool('load_skill', 'Load the full instructions of a skill that is not in your system prompt (course, teach, explain, skillmap). Call once per chat, only when you need it.', {
        name: z.enum(['course', 'teach', 'explain', 'skillmap']),
      }, async (a) => text(skillText(a.name) || 'No such skill.')),
      tool('current_skill', 'Call when you start teaching a specific topic or skill in this chat (and again if it moves to another one). The app keeps this session cached for that skill so the learner can resume it instantly.', {
        skill: z.string().describe('Topic/skill name as in Progress.md or the skill map'),
      }, async (a) => {
        const other = findCached(chat.subject, a.skill);
        if (other && other !== chat) evict(other);
        Object.assign(chat, { skill: a.skill, cached: true, lastUsed: Date.now() });
        enforceCache(chat);
        saveChats();
        if (chat.mode === 'lesson') mapSkill(chat.subject, a.skill); // background, not awaited
        return text('ok');
      }),
      tool('ask', 'Ask an ungraded question (goal, preference, direction). Optional quick-pick options; the learner can always type their own answer.', {
        question: z.string(),
        options: z.array(z.string()).max(6).optional(),
      }, async (a) => {
        const ans = await waitForAnswer(chat, { type: 'ask', question: a.question, options: a.options || [] });
        return text(`Learner answered: ${ans.text ?? a.options?.[ans.choice] ?? '(no answer)'}`);
      }),
      tool('record_result', 'Record the result of a question you graded yourself (free recall, explain-back, typed practice answer).', {
        ...st,
        correct: z.boolean(),
        confidence: z.enum(['sure', 'unsure', 'guess']).optional(),
        kind: z.enum(['probe', 'check', 'review', 'practice', 'recall']).default('recall'),
        question: z.string().optional().describe('The question as asked (Markdown/LaTeX). With answer, it goes into the review deck.'),
        answer: z.string().optional().describe('Short worked answer shown when the learner reviews it later'),
      }, async (a) => {
        tracker.record(a.subject, a.topic, a.correct, a.confidence ?? null, a.kind);
        if (a.question && a.answer) tracker.saveTyped(a, a.correct, a.confidence ?? null);
        return text('Recorded.' + (a.correct ? '' : rereadIfStruggling(chat, a.subject, a.topic)));
      }),
      tool('lesson_done', 'Call once when the lesson is finished (wrapped up, notes saved), right before your last message. Shows the learner a New lesson button. Never mid-lesson or while waiting for an answer.', {},
        async () => { emit(chat, { type: 'lesson_end' }); return text('Shown.'); }),
      tool('suggest_reread','Suggest the learner re-read an existing vault note covering a basic topic they are struggling with. Shows a card with a link.', {
        ...st,
        note_path: z.string().describe('Path relative to the vault root, e.g. "Math/Logarithms.md"'),
        reason: z.string().describe('One line: what to look for when re-reading'),
      }, async (a) => {
        const f = path.resolve(VAULT, a.note_path);
        if (!inside(f, VAULT) || !fs.existsSync(f)) return text(`No such note: ${a.note_path}. Use Glob to find the right path.`);
        const rel = path.relative(VAULT, f);
        tracker.addReread(a.subject, a.topic, rel, a.reason);
        emit(chat, { type: 'reread', subject: a.subject, topic: a.topic, note: rel, reason: a.reason });
        return text('Shown to the learner.');
      }),
    ],
  });
}

// Only vault files; writes only to new files or Lessons/ / Explanations/ so existing notes can't be clobbered.
async function canUseTool(name, input) {
  if (name.startsWith('mcp__learn__') || name === 'WebSearch' || name === 'WebFetch') return { behavior: 'allow', updatedInput: input };
  if (['Read', 'Write', 'Edit', 'Glob', 'Grep'].includes(name)) {
    const p = path.resolve(VAULT, String(input.file_path || input.path || VAULT));
    const readable = inside(p, VAULT) || (name === 'Read' && inside(p, SKILLS));
    if (!readable) return { behavior: 'deny', message: `Only files inside the vault (${VAULT}) are allowed.` };
    if ((name === 'Write' || name === 'Edit') && fs.existsSync(p) && !/[\\/](Lessons|Explanations|Skill maps)[\\/]/.test(p))
      return { behavior: 'deny', message: 'Existing notes outside Lessons/ and Explanations/ are read-only. Create a new note instead.' };
    return { behavior: 'allow', updatedInput: input };
  }
  return { behavior: 'deny', message: `${name} is not available in the learning app.` };
}

// % of each subscription window this chat used: now minus the chat's baseline (or all of it if the window reset since).
function chatShare(chat) {
  const out = {};
  for (const [k, l] of Object.entries(limits)) {
    const s = chat?.limitStart?.[k];
    if (l.utilization == null || !s) continue;
    out[k] = s.resetsAt === l.resetsAt ? Math.max(0, l.utilization - (s.utilization || 0)) : l.utilization;
  }
  return out;
}
const usageInfo = (chat) => ({ context: chat?.context || 0, limits, chatShare: chatShare(chat) });

// Every clear leaves a tiny per-skill recap so the next fresh start remembers what was said.
const RECAP = 'For each skill taught in this conversation, append ONE line to <Subject>/Lessons/Recaps/<Skill>.md (create it with just "# <Skill>" if missing): "- YYYY-MM-DD: <what was covered> · stuck: <what, or none> · next: <what>". At most 25 words per line. If nothing was taught, skip this.';
const RECAP_PROMPT = `Clearing. ${RECAP} Touch no other files, ask nothing, then reply "Saved." only.`;
// Explain button: a separate small job (no chat history, no skills) that writes a linked note for the question's skill.
const EXPLAIN_SYSTEM = `You write notes in an Obsidian vault at ${VAULT} (your working directory). Write math in LaTeX ($...$, $$...$$). Be correct: check with WebSearch if unsure of any fact. Be short. Your final reply is ONLY the vault-relative path of the note you wrote.`;
async function explainQuestion(chat, qid) {
  const q = chat.quizzes.get(qid);
  const L = 'ABCDEF';
  const prompt = `Write an explanation of this quiz question into the vault.

Subject: ${q.subject}
Skill: ${q.topic}
Question: ${q.question}
Options: ${q.options.map((o, i) => `${L[i]}) ${o}`).join('  ')}
Correct: ${L[q.correct]}. Learner chose: ${q.choice == null ? 'own words' : L[q.choice]} (confidence: ${q.confidence || 'not given'}).
Short explanation already shown: ${q.explanation}

Steps:
1. Skill name: Glob "${q.subject}/Skill maps/*.md". If a note there is the same skill, use its exact file name as the skill name; else use "${q.topic}".
2. File: "${q.subject}/Explanations/<Skill> questions.md". If it doesn't exist, create it starting with:
---
type: skill-questions
subject: ${q.subject}
skill: "[[<Skill>]]"
tags: [skill, explanation, skill/<skill-name-lowercase-with-dashes>]
---
# <Skill>: questions
Skill: [[<Skill>]]
3. Append one section (keep earlier ones):
## <the question, short> (${new Date().toISOString().slice(0, 10)})
**Answer:** the correct option.
**Why:** 2-5 short steps from basics, each with its reason.
**Why not the others:** one line per wrong option (the misconception behind it).
**Your answer:** <letter> (<confidence>) ✓/✗
4. If "${q.subject}/Skill maps/<Skill>.md" exists and its "## Resources" section lacks [[<Skill> questions]], add "- [[<Skill> questions]]" there. Touch no other files.`;
  let text = '';
  try {
    for await (const m of query({ prompt, options: { cwd: VAULT, systemPrompt: EXPLAIN_SYSTEM, settingSources: [], tools: ['Read', 'Write', 'Edit', 'Glob', 'WebSearch', 'WebFetch'],
      canUseTool, permissionMode: 'default', maxTurns: 15, model: BG_MODEL } })) {
      if (m.type === 'result') { text = m.result || ''; tracker.addClaude(m.total_cost_usd, m.usage); }
    }
    const subj = q.subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const note = (text.match(new RegExp(subj + '/[^\n`"*]+?\.md')) || [''])[0];
    const f = path.resolve(VAULT, note);
    if (!note || !inside(f, VAULT) || !fs.existsSync(f)) throw new Error('the note was not written');
    emit(chat, { type: 'explained', id: qid, note: path.relative(VAULT, f) });
  } catch (err) {
    emit(chat, { type: 'explained', id: qid, error: String(err.message || err) });
  }
}

// Index of a subject's skill-map notes: name, aliases (other names for the same skill), one-line summary, needs.
function skillNotes(subject) {
  const dir = path.join(VAULT, subject || '', 'Skill maps');
  if (!subject || !inside(dir, VAULT) || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => {
    const t = fs.readFileSync(path.join(dir, f), 'utf8');
    const fm = (k) => (t.match(new RegExp(`^${k}:\\s*"?([^"\\n]*)"?`, 'm')) || [])[1]?.trim() || '';
    const needs = (t.split(/^## Needs/m)[1] || '').split(/^## /m)[0].match(/\[\[([^\]|#]+)/g) || [];
    // aliases: [a, b]  or the list form Obsidian's property editor writes
    const al = t.match(/^aliases:[ \t]*\[(.*)\]/m)?.[1].split(',') || t.match(/^aliases:[ \t]*\n((?:[ \t]*-.*\n?)+)/m)?.[1].split('\n').map((l) => l.replace(/^\s*-/, '')) || [];
    return { name: f.slice(0, -3), path: path.relative(VAULT, path.join(dir, f)), status: fm('status') || '?', basic: fm('basic') === 'true',
      recurring: fm('recurring') === 'true', needs: needs.map((n) => n.slice(2).trim()),
      aliases: al.map((a) => a.trim().replace(/^["']|["']$/g, '')).filter(Boolean), what: (t.match(/\*\*What it is:\*\*\s*(.*)/) || [])[1]?.slice(0, 120) || '' };
  });
}
const findSkill = (notes, name) => notes.find((s) => [s.name, ...s.aliases].some((n) => n.toLowerCase() === name.toLowerCase()));

// Auto-map: the first time a lesson works on a skill, a background job files it into the map: an existing note (as an alias) or a new one.
const mapping = new Set();
async function mapSkill(subject, skill) {
  const name = String(skill).replace(/[\\/:*?"<>|#^[\]]/g, '').trim();
  const notes = skillNotes(subject);
  const key = `${subject}/${name.toLowerCase()}`;
  if (!subject || !name || findSkill(notes, name) || mapping.has(key)) return;
  mapping.add(key);
  const index = notes.map((s) => `- ${s.name}${s.aliases.length ? ` (aka ${s.aliases.join(', ')})` : ''}: ${s.what}${s.needs.length ? ` · needs ${s.needs.join(', ')}` : ''}`).join('\n');
  const prompt = `File the skill "${name}" (subject: ${subject}) into the skill map, following the skill instructions, without asking anything.
Existing skill notes in "${subject}/Skill maps/" (the index; don't Glob or read the folder):
${index || '(none yet)'}

1. If one of these is the same skill under another name: don't create a note. Add "${name}" to that note's frontmatter \`aliases: [...]\` (create the line if missing). Reply "Done." only.
2. Otherwise create ONE note "${subject}/Skill maps/<short action name>.md" with \`aliases: [${name}]\` in the frontmatter (unless the file name is exactly "${name}"), status "?", and 1-4 direct Needs as [[links]] (e.g. Exponents needs [[Multiplication]]). Link a need to an existing note above whenever one fits, by its exact name; only invent a new name when none fits.
3. Under Resources link existing notes about it (Glob "${subject}/**/*${name.split(' ')[0]}*" outside Skill maps), including "${subject}/Explanations/${name} questions.md" if it exists.
4. Add the new note to the Used by of each linked need that exists, and, if it is a direct need of an existing skill above, to that skill's Needs. Reply "Done." only.`;
  try {
    for await (const m of query({ prompt, options: { cwd: VAULT, systemPrompt: `Obsidian vault at ${VAULT}. Math in LaTeX.\n\n${skillText('skillmap')}`, settingSources: [],
      tools: ['Read', 'Write', 'Edit', 'Glob', 'WebSearch'], canUseTool, permissionMode: 'default', maxTurns: 15, model: BG_MODEL } })) {
      if (m.type === 'result') tracker.addClaude(m.total_cost_usd, m.usage);
    }
  } catch (e) { console.warn('mapSkill', skill, e.message); }
  finally { mapping.delete(key); }
}

const SAVE_PROMPT =`Save & clear. ${RECAP} Also append to the current lesson note (Lessons/) in at most 5 lines: what was covered, where to resume, weak spots; and update Lessons/Progress.md if this is a course topic. Ask nothing, then reply "Saved." only.`;

const toolLabel = (n) => ({ WebSearch: '🔎 Searching the web', WebFetch: '🌐 Reading a source', Read: '📖 Reading notes', Glob: '📂 Looking through the vault',
  Grep: '📂 Searching notes', Write: '📝 Writing a note', Edit: '📝 Updating a note' })[n] || null;

const BG_MODEL = process.env.BG_MODEL || 'haiku'; // recaps, saves and Explain notes don't need the strongest model

async function runTurn(chat, userText, model = process.env.MODEL, png = null) {
  chat.busy = true;
  emit(chat, { type: 'user', text: userText, image: !!png });
  // with an image the prompt has to be a user message with content blocks (streamed input), not a plain string
  const prompt = png ? (async function* () {
    yield { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }, { type: 'text', text: userText }] } };
  })() : userText;
  chat.abort = new AbortController();
  try {
    const q = query({
      prompt,
      options: {
        cwd: VAULT,
        systemPrompt: systemPrompt(chat.subject, chat.mode),
        settingSources: [], // isolated: no user hooks/plugins/CLAUDE.md, skills come from the system prompt
        tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch'],
        mcpServers: { learn: learnTools(chat) },
        canUseTool,
        permissionMode: 'default',
        includePartialMessages: true,
        resume: chat.sessionId,
        abortController: chat.abort,
        ...(model ? { model } : {}),
      },
    });
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') chat.sessionId = m.session_id;
      else if (m.type === 'rate_limit_event') { // unifiedWindows (when present) holds utilization for every window
        const info = m.rate_limit_info;
        // shortcut: the chat's baseline is the last values seen before its first reply, so the very first turn after a server restart isn't counted.
        chat.limitStart ??= structuredClone(Object.keys(limits).length ? limits : info.unifiedWindows || {});
        Object.assign(limits, info.unifiedWindows || { [info.rateLimitType || 'five_hour']: info });
      }
      else if (m.type === 'result') {
        chat.cost = (chat.cost || 0) + (m.total_cost_usd || 0);
        tracker.addClaude(m.total_cost_usd, m.usage);
      }
      else if (m.type === 'assistant' && !m.parent_tool_use_id && m.message?.usage) {
        const u = m.message.usage; // tokens Claude re-reads each turn = what Clear saves
        chat.context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      else if (m.type === 'stream_event' && !m.parent_tool_use_id) {
        const e = m.event;
        if (e.type === 'content_block_start' && e.content_block.type === 'text') emit(chat, { type: 'textstart' });
        else if (e.type === 'content_block_start' && e.content_block.type === 'tool_use') {
          const label = toolLabel(e.content_block.name);
          if (label) emit(chat, { type: 'status', text: label });
        } else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') emit(chat, { type: 'delta', text: e.delta.text });
      } else if (m.type === 'result' && m.subtype !== 'success') emit(chat, { type: 'error', text: `Stopped: ${m.subtype}` });
    }
  } catch (err) {
    emit(chat, { type: 'error', text: String(err.message || err) });
  } finally {
    chat.busy = false;
    emit(chat, { type: 'usage', ...usageInfo(chat) });
    for (const p of chat.pending.values()) p.reject(new Error('turn ended'));
    chat.pending.clear();
    emit(chat, { type: 'done' });
  }
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json' };
const VENDOR = { marked: 'lib', dompurify: 'dist', katex: 'dist', mermaid: 'dist', mathlive: '.' };

function sendFile(res, file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'not found');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}
// ---- reworded review questions: a cheap model rewrites a question for its next review, then a second call checks the answer ----
const bgAsk = async (prompt) => {
  let out = '';
  for await (const m of query({ prompt, options: { systemPrompt: 'Reply with exactly what is asked, nothing else.', settingSources: [], tools: [], maxTurns: 1, model: BG_MODEL } }))
    if (m.type === 'result') { out = m.result || ''; tracker.addClaude(m.total_cost_usd, m.usage); }
  return out;
};
let variantQueue = Promise.resolve(); // one at a time, so a review session can't fire a burst of model calls
const queueVariant = (id) => (variantQueue = variantQueue.then(() => makeVariant(id)).catch((e) => console.error('variant', id, e.message)));
async function makeVariant(id) {
  const e = tracker.data.questions?.find((x) => x.id === id);
  if (!e || e.noVariant || !e.options.length || e.variant) return;
  const raw = await bgAsk(`Rewrite this multiple-choice quiz question so it tests the SAME idea with different numbers, wording or example, so the learner can't just remember the old answer. Same number of options (${e.options.length}), exactly one correct. Use LaTeX ($...$) for math if the original does.
Subject: ${e.subject} · Topic: ${e.topic}
Question: ${e.question}
Options: ${JSON.stringify(e.options)}
Correct option index: ${e.correct}
Reply with only JSON: {"question": "...", "options": ["..."], "correct": <index>, "explanation": "2-4 short sentences: why the answer is right"}`);
  let v;
  try { v = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return; }
  if (typeof v.question !== 'string' || !Array.isArray(v.options) || v.options.length !== e.options.length || !v.options.every((o) => typeof o === 'string')
    || !Number.isInteger(v.correct) || !v.options[v.correct]) return;
  // shuffle in code so the right answer isn't always where the model put it
  const order = v.options.map((_, i) => i).sort(() => Math.random() - 0.5);
  const options = order.map((i) => v.options[i]), correct = order.indexOf(v.correct);
  // independent check: solve the new question without seeing the answer; keep it only if both agree
  const solved = await bgAsk(`Solve this quiz question. Reply with only the index (0-based) of the correct option.\n${v.question}\n${options.map((o, i) => `${i}: ${o}`).join('\n')}`);
  if (parseInt(solved.match(/\d+/)?.[0], 10) !== correct) return;
  tracker.setVariant(id, { question: v.question, options, correct, explanation: String(v.explanation || ''), at: Date.now() });
}

// ---- daily review reminder (web push) ----
const VAPID_FILE = path.join(DATA, 'vapid.json'), PUSH_FILE = path.join(DATA, 'push.json');
if (!fs.existsSync(VAPID_FILE)) fs.writeFileSync(VAPID_FILE, JSON.stringify(webpush.generateVAPIDKeys()), { mode: 0o600 });
const vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
webpush.setVapidDetails('mailto:learn-app@localhost', vapid.publicKey, vapid.privateKey);
let pushSubs = fs.existsSync(PUSH_FILE) ? JSON.parse(fs.readFileSync(PUSH_FILE, 'utf8')) : []; // [{ sub, hour, minute, last }]
const savePush = () => fs.writeFileSync(PUSH_FILE, JSON.stringify(pushSubs, null, 1), { mode: 0o600 });
const localDay = (d = new Date()) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
function dueSummary() {
  const due = subjects().map((s) => [s, tracker.deck(s, null, Date.now(), 1e9).length]).filter(([, n]) => n).sort((a, b) => b[1] - a[1]);
  if (!due.length) return null;
  const total = due.reduce((n, [, k]) => n + k, 0);
  return { title: `🔁 ${total} review${total > 1 ? 's' : ''} due`, body: due.map(([s, n]) => `${s} ${n}`).join(' · '), url: `/#/review?s=${encodeURIComponent(due[0][0])}` };
}
async function sendPush(entry, msg) {
  try { await webpush.sendNotification(entry.sub, JSON.stringify(msg)); return true; }
  catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) { pushSubs = pushSubs.filter((x) => x !== entry); savePush(); } // phone dropped the subscription
    else console.error('push', e.statusCode || e.message);
    return false;
  }
}
setInterval(async () => {
  const now = new Date(), mins = now.getHours() * 60 + now.getMinutes();
  for (const e of [...pushSubs]) {
    if (e.last === localDay(now) || mins < e.hour * 60 + e.minute) continue;
    e.last = localDay(now); savePush(); // once a day, even if nothing is due
    const msg = dueSummary();
    if (msg) await sendPush(e, msg);
  }
}, 60000).unref();

function send(res, code, body) {
  const json = typeof body !== 'string';
  res.writeHead(code, { 'content-type': json ? 'application/json' : 'text/plain; charset=utf-8' });
  res.end(json ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}
function authed(req, url) {
  const t = Buffer.from(String(req.headers['x-token'] || url.searchParams.get('token') || ''));
  const k = Buffer.from(TOKEN);
  return t.length === k.length && crypto.timingSafeEqual(t, k);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  try {
    if (!p.startsWith('/api/')) {
      if (p === '/custom.css') return sendFile(res, path.join(DATA, 'custom.css'));
      const m = p.match(/^\/vendor\/([a-z]+)\/(.+)$/);
      if (m && VENDOR[m[1]]) {
        const base = path.join(ROOT, 'node_modules', m[1], VENDOR[m[1]]);
        const f = path.resolve(base, m[2]);
        return inside(f, base) ? sendFile(res, f) : send(res, 403, 'no');
      }
      const f = path.resolve(ROOT, 'public', '.' + (p === '/' ? '/index.html' : p));
      return inside(f, path.join(ROOT, 'public')) ? sendFile(res, f) : send(res, 403, 'no');
    }
    if (!authed(req, url)) return send(res, 401, { error: 'bad token' });

    if (p === '/api/overview') {
      const o = overview(tracker, VAULT, subjects());
      for (const sub of o.subjects) sub.plan = fs.readdirSync(path.join(VAULT, sub.name)).find((f) => /plan\.md$/i.test(f)) || null;
      return send(res, 200, { ...o, chats: [...chats.values()].sort((a, b) => b.lastUsed - a.lastUsed).map(({ id, title, subject, skill, cached, lastUsed, busy }) => ({ id, title, subject, skill, cached, lastUsed, busy })) });
    }

    if (p === '/api/chat' && req.method === 'POST') {
      const { chatId, subject, text: t, image } = await readBody(req);
      if (!t || typeof t !== 'string') return send(res, 400, { error: 'text required' });
      // the SDK runs a message starting with "/" as its own command and sends no reply, which looks frozen
      if (t.trimStart().startsWith('/')) return send(res, 400, { error: 'Commands like /clear don\'t work here. Use the Clear button, or write without the "/".' });
      const png = typeof image === 'string' ? image.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/)?.[1] : null; // scratch paper drawing
      if (image && !png) return send(res, 400, { error: 'image must be a PNG data URL' });
      const chat = chats.get(chatId) || newChat(subject, t);
      chat.lastUsed = Date.now();
      if (png && chat.busy) return send(res, 409, { error: 'Answer the open question first, then send your working' });
      if (chat.busy && chat.pending.size) { // a question is open: the typed message (e.g. "Switch: ...") becomes its reply
        tracker.ping(chat.id, chat.subject);
        for (const [id, pend] of chat.pending) {
          emit(chat, { type: 'answered', id, choice: null, text: t, confidence: null });
          pend.resolve({ id, choice: null, text: t, confidence: null });
        }
        chat.pending.clear();
        return send(res, 200, { chatId: chat.id });
      }
      if (chat.busy) return send(res, 409, { error: 'Claude is still answering' });
      tracker.ping(chat.id, chat.subject);
      // no session = new or cleared chat: hand it the notes so "continue" picks up where it left off
      startTurn(chat, !chat.sessionId && chat.mode === 'lesson' ? t + contextPack(chat.subject, chat.skill) : t, png);
      return send(res, 200, { chatId: chat.id });
    }

    if (p === '/api/switch' && req.method === 'POST') { // open the cached session for a skill, or start one
      const { subject, skill, text: t } = await readBody(req);
      if (!skill || typeof skill !== 'string') return send(res, 400, { error: 'skill required' });
      let chat = findCached(subject, skill);
      if (chat) { chat.lastUsed = Date.now(); saveChats(); return send(res, 200, { chatId: chat.id, resumed: true }); }
      chat = newChat(subject, skill, skill);
      startTurn(chat, (t || `I want to work on "${skill}" now (subject: ${subject}). I chose this myself: use it instead of picking the next topic. Check prerequisites quickly if needed.`) + contextPack(subject, skill));
      return send(res, 200, { chatId: chat.id, resumed: false });
    }

    if (p === '/api/events') { // Server-sent events; ?since=n replays so the phone can reconnect after sleeping
      const chat = chats.get(url.searchParams.get('chatId'));
      if (!chat) return send(res, 404, { error: 'no chat' });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const write = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
      for (const ev of chat.events.slice(+url.searchParams.get('since') || 0)) write(ev);
      chat.listeners.add(write);
      const ka = setInterval(() => res.write(': ka\n\n'), 20000);
      req.on('close', () => { clearInterval(ka); chat.listeners.delete(write); });
      return;
    }

    if (p === '/api/answer' && req.method === 'POST') {
      const a = await readBody(req);
      const chat = chats.get(a.chatId);
      const pending = chat?.pending.get(a.id);
      if (!pending) return send(res, 404, { error: 'question no longer open' });
      chat.pending.delete(a.id);
      chat.lastUsed = Date.now();
      tracker.ping(chat.id, chat.subject);
      emit(chat, { type: 'answered', id: a.id, choice: a.choice ?? null, text: a.text ?? null, confidence: a.confidence ?? null });
      pending.resolve({ id: a.id, choice: Number.isInteger(a.choice) ? a.choice : null, text: a.text || null, confidence: a.confidence || null, hinted: !!a.hinted });
      return send(res, 200, { ok: true });
    }

    if (p === '/api/clear' && req.method === 'POST') {
      const { chatId, save } = await readBody(req);
      const chat = chats.get(chatId);
      if (!chat) return send(res, 404, { error: 'no chat' });
      if (chat.busy) return send(res, 409, { error: 'Wait until Claude has finished answering' });
      if (!chat.sessionId) return send(res, 200, { already: true });
      (async () => {
        if (chat.sessionId) await runTurn(chat, save ? SAVE_PROMPT : RECAP_PROMPT, BG_MODEL);
        chat.sessionId = undefined;
        chat.context = 0;
        emit(chat, { type: 'cleared' });
      })();
      return send(res, 200, { ok: true });
    }

    if (p === '/api/explain' && req.method === 'POST') {
      const { chatId, id } = await readBody(req);
      const chat = chats.get(chatId);
      if (!chat?.quizzes.has(id)) return send(res, 404, { error: 'question not found (server restarted?)' });
      explainQuestion(chat, id);
      return send(res, 200, { ok: true });
    }

    if (p === '/api/usage') return send(res, 200, usageInfo(chats.get(url.searchParams.get('chatId'))));

    if (p === '/api/stop' && req.method === 'POST') {
      chats.get((await readBody(req)).chatId)?.abort?.abort();
      return send(res, 200, { ok: true });
    }

    // Review deck: saved quiz questions, graded by code (no Claude). The answer stays on the server until you've picked.
    if (p === '/api/review' && req.method === 'GET') {
      const subject = url.searchParams.get('subject') || '';
      const deck = url.searchParams.get('warmup') ? tracker.warmup(subject) : tracker.deck(subject, url.searchParams.get('topic') || null);
      return send(res, 200, { questions: deck.map(({ id, topic, question, options, hint, answer, variant: v }) => v
        ? { id, topic, question: v.question, options: v.options, hint: null, variant: true } // the original's hint could give the new answer away
        : { id, topic, question, options, hint, answer: options.length ? undefined : answer }) });
    }
    if (p === '/api/review/bad' && req.method === 'POST') {
      const { id } = await readBody(req);
      return tracker.badVariant(id) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'no such question' });
    }
    if (p === '/api/push' && req.method === 'GET') return send(res, 200, { key: vapid.publicKey, subs: pushSubs.map(({ sub, hour, minute }) => ({ endpoint: sub.endpoint, hour, minute })) });
    if (p === '/api/push' && req.method === 'POST') { // subscribe / change time; off: true unsubscribes
      const { sub, hour, minute, off } = await readBody(req);
      if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint)) return send(res, 400, { error: 'subscription required' });
      pushSubs = pushSubs.filter((x) => x.sub.endpoint !== sub.endpoint);
      if (!off) {
        if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return send(res, 400, { error: 'bad time' });
        const now = new Date(); // already past today's time: start tomorrow
        pushSubs.push({ sub, hour, minute, last: now.getHours() * 60 + now.getMinutes() >= hour * 60 + minute ? localDay(now) : null });
      }
      savePush();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/push/test' && req.method === 'POST') {
      const { endpoint } = await readBody(req);
      const e = pushSubs.find((x) => x.sub.endpoint === endpoint);
      if (!e) return send(res, 404, { error: 'not subscribed' });
      const ok = await sendPush(e, dueSummary() || { title: '🔁 Test reminder', body: 'Nothing is due right now.', url: '/#/' });
      return ok ? send(res, 200, { ok }) : send(res, 502, { error: 'push service refused it (see server log)' });
    }
    if (p === '/api/review' && req.method === 'POST') {
      const { id, choice, confidence, self, hinted, variant } = await readBody(req);
      const mc = Number.isInteger(choice) && ['sure', 'unsure', 'guess'].includes(confidence), typed = ['right', 'partly', 'wrong'].includes(self);
      if (!mc && !typed) return send(res, 400, { error: 'choice + confidence, or self, required' });
      const r = tracker.answerQuestion(id, { choice, confidence: hinted && confidence === 'sure' ? 'unsure' : confidence, self: hinted && self === 'right' ? 'partly' : self, variant: !!variant });
      if (!r) return send(res, 404, { error: 'no such question' });
      queueVariant(id);
      tracker.ping('review', tracker.data.questions.find((q) => q.id === id).subject);
      return send(res, 200, r);
    }
    if (p === '/api/topic') { // stats for one topic: every result + the saved questions with their history
      const subject = url.searchParams.get('subject') || '', topic = url.searchParams.get('topic') || '';
      const k = key(subject, topic);
      const map = findSkill(skillNotes(subject), topic); // the skill's map note first, then notes whose name mentions it
      const notes = [...new Set([map?.path, ...findNotes(VAULT, subject, topic, 15, /progress/i)].filter(Boolean))];
      return send(res, 200, { results: tracker.data.topics[k]?.results || [], notes,
        questions: (tracker.data.questions || []).filter((q) => key(q.subject, q.topic) === k) });
    }

    if (p === '/api/maps') { // skill-map notes for a subject: name, status, what each needs
      return send(res, 200, { skills: skillNotes(url.searchParams.get('subject')) });
    }

    if (p === '/api/note') {
      const name = url.searchParams.get('name');
      // [[links]] resolve by file name, then by a skill note's aliases
      const alias = name && subjects().map((s) => findSkill(skillNotes(s), name)).find(Boolean);
      const f = name ? findByName(VAULT, name + '.md') || (alias ? path.join(VAULT, alias.path) : '') : path.resolve(VAULT, url.searchParams.get('path') || '');
      if (!inside(f, VAULT) || !f.endsWith('.md') || !fs.existsSync(f)) return send(res, 404, { error: 'no such note' });
      return send(res, 200, { path: path.relative(VAULT, f), text: fs.readFileSync(f, 'utf8') });
    }

    if (p === '/api/reread-done' && req.method === 'POST') {
      tracker.doneReread((await readBody(req)).i);
      return send(res, 200, { ok: true });
    }

    if (p === '/api/custom-css') {
      const f = path.join(DATA, 'custom.css');
      if (req.method === 'PUT') {
        const { css } = await readBody(req);
        fs.writeFileSync(f, String(css ?? ''));
        return send(res, 200, { ok: true });
      }
      return send(res, 200, { css: fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '' });
    }
    send(res, 404, { error: 'unknown route' });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, { error: String(err.message || err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`learn-app on http://${HOST}:${PORT}  vault=${VAULT}`);
  console.log(`token: ${TOKEN}`);
});
