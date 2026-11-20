import { marked } from '/vendor/marked/marked.esm.js';
import DOMPurify from '/vendor/dompurify/purify.es.mjs';
import katex from '/vendor/katex/katex.mjs';

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const subjectSel = $('#subject');
// Opening the app once as https://…/?token=XYZ saves the token, then removes it from the address bar.
const urlToken = new URLSearchParams(location.search).get('token');
if (urlToken) { localStorage.setItem('token', urlToken); history.replaceState(null, '', '/' + location.hash); }
let token = localStorage.getItem('token') || '';
let es = null; // current chat EventSource

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function h(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', 'x-token': token, ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
  if (res.status === 401) { location.hash = '#/settings'; throw new Error('Wrong or missing token — set it in Settings.'); }
  if (res.status === 503) throw new Error('Offline — showing what was saved last time where possible.');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

async function openSkill(subject, skill, text) {
  try { const { chatId } = await api('/api/switch', { method: 'POST', body: { subject, skill, text } }); location.hash = `#/chat/${chatId}`; }
  catch (e) { alert(e.message); }
}
const agoMs = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
const ago = (d) => (d == null ? 'never' : d === 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`);

// ---------- markdown + LaTeX + Obsidian callouts/wikilinks ----------
function callouts(md) {
  const out = [];
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^>\s*\[!(\w+)\]([+-]?)\s*(.*)$/);
    if (!m) { out.push(lines[i]); continue; }
    const body = [];
    while (i + 1 < lines.length && /^>/.test(lines[i + 1])) body.push(lines[++i].replace(/^>\s?/, ''));
    const type = m[1].toLowerCase();
    const title = esc(m[3] || type[0].toUpperCase() + type.slice(1));
    out.push(m[2]
      ? `<details class="callout ${type}"${m[2] === '+' ? ' open' : ''}><summary>${title}</summary>\n\n${body.join('\n')}\n\n</details>`
      : `<div class="callout ${type}"><div class="ctitle">${title}</div>\n\n${body.join('\n')}\n\n</div>`);
  }
  return out.join('\n');
}

export function renderMd(md) {
  const code = [], math = [];
  let s = callouts(md || '');
  s = s.replace(/```[\s\S]*?(```|$)|`[^`\n]+`/g, (m) => `\u0000C${code.push(m) - 1}\u0000`);
  // throwOnError doesn't cover everything (e.g. \textbf inside \texttt throws on missing font metrics): show the source instead of breaking the chat
  const safe = (t, display) => { try { return katex.renderToString(t, { displayMode: display, throwOnError: false }); } catch { return `<code>${esc(t)}</code>`; } };
  const tex = (t, display) => `MATHPH${math.push(safe(t, display)) - 1}X`;
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => tex(t, true));
  s = s.replace(/(?<![\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\w)/g, (_, t) => tex(t, false));
  s = s.replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, name, alias) => `[${alias || name}](#/note?name=${encodeURIComponent(name.trim())})`);
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, i) => code[i]);
  const html = marked.parse(s).replace(/MATHPH(\d+)X/g, (_, i) => math[i]);
  return DOMPurify.sanitize(html, { ADD_ATTR: ['open'] });
}

// 💡 Hint: hidden until tapped; onUse runs once (a right answer after a hint counts as unsure)
const hintBlock = (hint) => (hint ? `<div class="hintbox"><button class="btn small secondary" data-hint>💡 Hint</button><div class="hint md" hidden>${renderMd(hint)}</div></div>` : '');
const wireHint = (el, onUse) => { const b = el.querySelector('[data-hint]'); if (b) b.onclick = () => { b.remove(); el.querySelector('.hint').hidden = false; onUse(); }; };

let mermaidLib;
async function mermaids(el) {
  const blocks = [...el.querySelectorAll('code.language-mermaid')];
  if (!blocks.length) return;
  mermaidLib ??= (await import('/vendor/mermaid/mermaid.esm.min.mjs')).default;
  mermaidLib.initialize({ startOnLoad: false, theme: 'default' });
  const nodes = blocks.map((c) => { const d = h('<div class="mermaid"></div>'); d.textContent = c.textContent; c.parentElement.replaceWith(d); return d; });
  try { await mermaidLib.run({ nodes }); } catch (e) { console.warn(e); }
}

// ---------- views ----------
async function home() {
  if (!token) return settings('Paste the token printed by the server to connect.');
  view.innerHTML = '<p class="msg status">Loading…</p>';
  let o;
  try { o = await api('/api/overview'); } catch (e) { view.innerHTML = `<p class="msg error">${esc(e.message)}</p>`; return; }
  const names = o.subjects.map((s) => s.name);
  let subject = localStorage.getItem('subject');
  if (!names.includes(subject)) subject = names[0] || '';
  subjectSel.innerHTML = names.map((n) => `<option ${n === subject ? 'selected' : ''}>${esc(n)}</option>`).join('');
  localStorage.setItem('subject', subject);
  const sub = o.subjects.find((s) => s.name === subject) || { topics: [], minutesWeek: 0 };
  const active = o.chats.filter((c) => c.cached);
  const last = o.chats.find((c) => c.subject === subject && c.skill); // chats come newest first, cached or not
  const topics = [...sub.topics].sort((a, b) => b.score - a.score);
  const rereads = o.rereads.filter((r) => r.subject.toLowerCase() === subject.toLowerCase());

  view.innerHTML = `
    <div class="stats">
      <div class="stat"><b>${o.usage.today}</b><span>min today</span></div>
      <div class="stat"><b>${o.usage.week}</b><span>min this week</span></div>
      <div class="stat"><b>${o.usage.streak}</b><span>day streak</span></div>
    </div>
    <h2>Study</h2>
    <div class="row"><button class="btn big" id="continue" style="flex:1">▶ Continue ${esc(last?.skill || subject)}</button>
      <a class="btn secondary" title="Where am I in the course?" href="#/note?path=${encodeURIComponent(subject + '/Lessons/Progress.md')}">📍</a>
      ${sub.plan ? `<a class="btn secondary" title="Course plan" href="#/note?path=${encodeURIComponent(subject + '/' + sub.plan)}">📋</a>` : ''}
      <button class="btn secondary" id="newCourse" title="Start a new course">＋</button></div>
    ${sub.reviewDue ? `<a class="btn secondary review-btn" href="#/review">🔁 Review · ${sub.reviewDue} due <span class="meta">no Claude</span></a>` : ''}
    ${active.length ? `<h2>Active sessions · resume instantly</h2>${active.map((c) => `
      <a class="card chatlink" href="#/chat/${c.id}"><b>${esc(c.skill)}</b> <span class="chip">${esc(c.subject)}</span>
        <span class="meta"> · ${esc(agoMs(c.lastUsed))}</span>${c.busy ? ' <span class="chip learned">question open</span>' : ''}</a>`).join('')}` : ''}
    <div class="row" style="margin-top:8px"><input type="text" id="topicIn" placeholder="A topic, e.g. logarithm rules">
      <button class="btn secondary" id="teach">Teach</button><button class="btn secondary" id="explain">Explain</button><button class="btn secondary" id="map">Map</button></div>
    ${rereads.length ? `<h2>Re-read these basics</h2>${rereads.map((r) => `
      <div class="card reread"><div class="head"><b>${esc(r.topic)}</b></div>
        <div class="meta">${esc(r.reason)}</div>
        <div class="row" style="margin-top:6px"><a class="btn small" href="#/note?path=${encodeURIComponent(r.note)}">Open ${esc(r.note.split('/').pop().replace(/\.md$/, ''))}</a>
        <button class="btn small secondary" data-done="${r.i}">Done</button></div></div>`).join('')}` : ''}
    <h2>Most useful now · ${sub.minutesWeek} min this week</h2>
    ${topics.length ? topics.map((t) => `
      <div class="card topic"><div class="head"><a href="#/topic?t=${encodeURIComponent(t.topic)}"><b>${esc(t.topic)}</b></a>
        <span class="chip ${esc(t.status.split(' ')[0])}">${esc(t.status)}</span></div>
        <div class="bar" title="usefulness ${t.score}/100"><i style="width:${t.score}%"></i></div>
        <div class="meta">Usefulness ${t.score} · studied ${ago(t.daysSince)} · ${t.attempts ? `${Math.round(t.accuracy * 100)}% right (last ${t.attempts})` : 'no quiz data'}
        ${t.nextReview ? ` · review ${esc(t.nextReview)}` : ''}${t.why.length ? `<br>${esc(t.why.join(' · '))}` : ''}</div>
        <div class="row" style="margin-top:6px"><button class="btn small secondary" data-study="${esc(t.topic)}">Study this</button></div>
      </div>`).join('') : '<p class="meta">No topics tracked yet — press Continue to start the course.</p>'}
    ${o.chats.some((c) => !c.cached) ? `<h2>Recent chats</h2>${o.chats.filter((c) => !c.cached).slice(0, 8).map((c) => `<a class="card chatlink" href="#/chat/${c.id}">${esc(c.title)}${c.busy ? ' <span class="chip">running</span>' : ''}</a>`).join('')}` : ''}`;

  const start = async (text) => {
    try { const { chatId } = await api('/api/chat', { method: 'POST', body: { subject, text } }); location.hash = `#/chat/${chatId}`; }
    catch (e) { alert(e.message); }
  };
  $('#newCourse').onclick = async () => {
    const name = prompt('New course subject, e.g. Linear algebra')?.trim().replace(/[\\/]/g, '');
    if (!name) return;
    localStorage.setItem('subject', name); // selected once the course skill has made its vault folder
    const { chatId } = await api('/api/chat', { method: 'POST', body: { subject: name, text: `start a course on ${name}` } }).catch((e) => (alert(e.message), {}));
    if (chatId) location.hash = `#/chat/${chatId}`;
  };
  const go = () => (last ? openSkill(subject, last.skill) : start(`continue ${subject}`));
  // warm-up: a few due reviews before the lesson, at most once every 2 hours
  $('#continue').onclick = () => (sub.reviewDue && Date.now() - (+sessionStorage.getItem('warmed') || 0) > 2 * 3600000 ? (location.hash = '#/review?w=1') : go());
  if (sessionStorage.getItem('autoContinue')) { sessionStorage.removeItem('autoContinue'); go(); }
  const withTopic = (fn) => () => {
    const t = $('#topicIn').value.trim();
    if (t) return fn(t);
    $('#topicIn').focus();
    $('#topicIn').placeholder = 'Type a topic first, then tap the button';
  };
  $('#teach').onclick = withTopic((t) => openSkill(subject, t, `teach me ${t} (subject: ${subject})`));
  $('#explain').onclick = withTopic((t) => start(`explain ${t} (subject: ${subject})`));
  // Map: with a topic, map that skill; with an empty box, show the existing skill maps
  $('#map').onclick = () => { const t = $('#topicIn').value.trim(); t ? start(`map out the skill: ${t} (subject: ${subject})`) : (location.hash = '#/maps'); };
  view.querySelectorAll('[data-study]').forEach((b) => (b.onclick = () => openSkill(subject, b.dataset.study)));
  view.querySelectorAll('[data-done]').forEach((b) => (b.onclick = async () => { await api('/api/reread-done', { method: 'POST', body: { i: +b.dataset.done } }); home(); }));
}

function chat(chatId) {
  view.innerHTML = '<div id="msgs"></div><div class="typing msg" id="typing" hidden></div>';
  const composer = h(`<div class="composer"><div class="usage card" id="usagePanel" hidden></div><div class="usage card" id="switchPanel" hidden></div>
      <div class="card scratch" id="scratch" hidden><div class="row wrap">
        <button class="btn small secondary" id="sMode" title="Switch between drawing and plain text">📝 Text</button>
        <span class="drawtools"><button class="btn small" data-tool="pen">✏️ Pen</button><button class="btn small secondary" data-tool="erase">🧽 Erase</button>
        <button class="btn small secondary" id="sUndo">↶</button></span>
        <span class="texttools" hidden><button class="btn small secondary" id="sMath" title="Math keyboard into the notes">∑</button><button class="btn small secondary" id="sPrev" title="Show the math as formulas">👁</button></span>
        <button class="btn small secondary" id="sClear">🗑</button>
        <button class="btn small secondary" id="sPin" title="Keep open while typing">📌</button>
        <button class="btn small" id="sCheck" title="Send this working to Claude">✔ Check my working</button></div>
        <canvas></canvas><textarea id="sText" placeholder="Your working, line by line…" hidden></textarea><div class="md" id="sView" hidden></div></div>
      <div class="row tools"><span class="meta" id="ctx">New</span>
      <button class="btn small secondary" id="scratchBtn" title="Scratch paper">✏️</button>
      <button class="btn small secondary" id="switchBtn">Switch</button>
      <button class="btn small secondary" id="usageBtn">Usage</button>
      <button class="btn small secondary" id="saveClear" title="Claude writes where you are to the lesson note, then forgets the chat">Clear</button></div><div class="row">
      <textarea id="input" placeholder="Answer or ask…"></textarea>
      <div class="sendcol"><button class="btn secondary" id="mathBtn" title="Math keyboard">∑</button>
      <button class="btn" id="send">Send</button><button class="btn secondary" id="stop" hidden>■</button></div></div></div>`);
  view.append(composer);
  // leave room under the messages for however tall the bottom panel is (scratch paper, math field, panels)
  new ResizeObserver(() => composer.isConnected && (view.style.paddingBottom = composer.offsetHeight + 24 + 'px', checkQ())).observe(composer);
  const msgs = $('#msgs');
  const typing = $('#typing');
  const cards = {};
  let cur = null, curText = '', seen = 0, raf = 0, endRow = null, lessonOver = false;
  // Buttons under the last reply: New lesson after a finished turn, plus Continue once the chat was cleared
  const showEnd = (cleared) => {
    endRow?.remove();
    endRow = add(h(`<div class="row endrow">${cleared ? '<button class="btn" data-cont>▶ Continue</button>' : ''}<button class="btn secondary" data-new>＋ New lesson</button></div>`));
    endRow.querySelector('[data-cont]')?.addEventListener('click', () => api('/api/chat', { method: 'POST', body: { chatId, text: 'continue' } }).catch((e) => alert(e.message)));
    endRow.querySelector('[data-new]').onclick = async () => {
      const subject = localStorage.getItem('subject') || '';
      try { const r = await api('/api/chat', { method: 'POST', body: { subject, text: `next lesson (subject: ${subject})` } }); location.hash = `#/chat/${r.chatId}`; }
      catch (e) { alert(e.message); }
    };
  };

  const near = () => innerHeight + scrollY > document.body.scrollHeight - 200;
  const add = (el) => { const stick = near(); msgs.append(el); if (stick) scrollTo(0, document.body.scrollHeight); return el; };
  const setBusy = (b) => { typing.hidden = !b; $('#stop').hidden = !b; };
  const flush = () => { raf = 0; if (cur) { const stick = near(); cur.innerHTML = renderMd(curText); if (stick) scrollTo(0, document.body.scrollHeight); } };
  const finish = () => { if (cur) { flush(); mermaids(cur); setQ(cur, curText); } cur = null; curText = ''; };

  // 📌 While a keyboard is up, a copy of Claude's latest question floats under the top bar (fixed, so it never shifts the page)
  const pinQ = view.insertBefore(h('<div class="pinq md" hidden></div>'), msgs);
  let lastQ = null;
  const checkQ = () => {
    if (!pinQ.isConnected) return;
    const top = window.visualViewport?.offsetTop || 0; // top of what's on screen, even if the page got panned
    pinQ.style.top = top + 'px';
    pinQ.style.height = Math.max(composer.getBoundingClientRect().top - top, 60) + 'px'; // fill down to the bottom panel
    const typing = ['input', 'sText'].includes(document.activeElement?.id) || (mf && window.mathVirtualKeyboard?.visible);
    const was = pinQ.hidden;
    pinQ.hidden = !lastQ || !typing;
    if (was && !pinQ.hidden) pinQ.scrollTop = pinQ.scrollHeight; // show the end, where the question is
  };
  const setQ = (el, md) => { lastQ = el; if (el) { pinQ.innerHTML = renderMd(md); pinQ.scrollTop = pinQ.scrollHeight; } checkQ(); };

  const answer = async (id, body) => {
    try { await api('/api/answer', { method: 'POST', body: { chatId, id, ...body } }); }
    catch (e) { cards[id]?.querySelector('.foot')?.replaceChildren(h(`<p class="msg error">${esc(e.message)}</p>`)); }
  };

  function quizCard(ev) {
    const el = h(`<div class="quiz"><div class="topiclabel">${esc(ev.topic || '')}</div><div class="q md">${renderMd(ev.question)}</div>
      ${ev.options.map((o, i) => `<button class="opt md" data-i="${i}">${renderMd(o)}</button>`).join('')}
      ${hintBlock(ev.hint)}
      <div class="foot"><div class="conf">${['sure', 'unsure', 'guess'].map((c) => `<button data-c="${c}">${{ sure: 'Sure', unsure: 'Unsure', guess: 'Guessing' }[c]}</button>`).join('')}</div>
      <div class="row"><button class="btn" data-submit disabled>Check</button></div>
      <details><summary class="meta">Answer in my own words instead</summary><div class="row" style="margin-top:6px">
        <input type="text" data-own placeholder="Your answer"><button class="btn small secondary" data-sendown>Send</button></div></details></div></div>`);
    let choice = null, conf = null;
    const sync = () => { el.querySelector('[data-submit]').disabled = choice === null || !conf; };
    el.querySelectorAll('.opt').forEach((b) => (b.onclick = () => { if (el.classList.contains('answered')) return;
      el.querySelectorAll('.opt').forEach((x) => x.classList.remove('picked')); b.classList.add('picked'); choice = +b.dataset.i; sync(); }));
    el.querySelectorAll('[data-c]').forEach((b) => (b.onclick = () => { if (el.classList.contains('answered')) return;
      el.querySelectorAll('[data-c]').forEach((x) => x.classList.remove('picked')); b.classList.add('picked'); conf = b.dataset.c; sync(); }));
    let hinted = false;
    wireHint(el, () => (hinted = true));
    el.querySelector('[data-submit]').onclick = () => answer(ev.id, { choice, confidence: conf, hinted });
    el.querySelector('[data-sendown]').onclick = () => { const t = el.querySelector('[data-own]').value.trim(); if (t) answer(ev.id, { text: t, confidence: conf, hinted }); };
    return el;
  }

  function askCard(ev) {
    const el = h(`<div class="quiz"><div class="q md">${renderMd(ev.question)}</div>
      ${ev.options.map((o, i) => `<button class="opt md" data-i="${i}">${renderMd(o)}</button>`).join('')}
      <div class="foot"><div class="row"><input type="text" data-own placeholder="Type an answer"><button class="btn small" data-sendown>Send</button></div></div></div>`);
    el.querySelectorAll('.opt').forEach((b) => (b.onclick = () => !el.classList.contains('answered') && answer(ev.id, { choice: +b.dataset.i })));
    el.querySelector('[data-sendown]').onclick = () => { const t = el.querySelector('[data-own]').value.trim(); if (t) answer(ev.id, { text: t }); };
    return el;
  }

  function handle(ev) {
    if (ev.n < seen) return;
    seen = ev.n + 1;
    switch (ev.type) {
      case 'lesson_end': lessonOver = true; break;
      case 'user': finish(); setQ(null); endRow?.remove(); endRow = null; lessonOver = false; add(h('<div class="msg user md"></div>')).innerHTML = (ev.image ? '<div class="meta">🖼 scratch paper sent</div>' : '') + renderMd(ev.text.split('\n\n<already_loaded')[0]); // md so typed $math$ shows as math setBusy(true); break;
      case 'textstart': finish(); break;
      case 'delta':
        if (!cur) cur = add(h('<div class="msg assistant md"></div>'));
        curText += ev.text;
        raf ||= requestAnimationFrame(flush);
        break;
      case 'status': finish(); add(h(`<div class="msg status">${esc(ev.text)}…</div>`)); break;
      case 'quiz': finish(); setQ(cards[ev.id] = add(quizCard(ev)), ev.question); break;
      case 'ask': finish(); setQ(cards[ev.id] = add(askCard(ev)), ev.question); break;
      case 'answered': {
        const el = cards[ev.id]; if (!el) break;
        el.classList.add('answered');
        if (ev.choice != null) el.querySelectorAll('.opt')[ev.choice]?.classList.add('picked');
        if (ev.confidence) el.querySelector(`[data-c="${ev.confidence}"]`)?.classList.add('picked');
        const foot = el.querySelector('.foot');
        foot.replaceChildren(...(ev.text ? [h(`<div class="verdict">You wrote: ${esc(ev.text)}</div>`)] : []));
        break;
      }
      case 'quiz_result': {
        const el = cards[ev.id]; if (!el) break;
        const opts = el.querySelectorAll('.opt');
        opts[ev.correctIndex]?.classList.add('right');
        el.querySelector('.opt.picked:not(.right)')?.classList.add('wrong');
        el.querySelector('.foot').replaceChildren(h(`<div class="verdict ${ev.correct ? 'right' : 'wrong'} md"><b>${ev.correct ? '✓ Correct' : '✗ Not quite'}</b>${renderMd(ev.explanation)}</div>`),
          h('<div class="row explainrow"><button class="btn small secondary" data-explain>📄 Explain in a note</button></div>'));
        el.querySelector('[data-explain]').onclick = async (e) => {
          e.target.disabled = true; e.target.textContent = 'Writing note…';
          try { await api('/api/explain', { method: 'POST', body: { chatId, id: ev.id } }); }
          catch (err) { e.target.textContent = err.message; }
        };
        break;
      }
      case 'explained': {
        const row = cards[ev.id]?.querySelector('.explainrow'); if (!row) break;
        row.replaceChildren(ev.error ? h(`<p class="msg error">Explain failed: ${esc(ev.error)}</p>`)
          : h(`<a class="btn small" href="#/note?path=${encodeURIComponent(ev.note)}">📄 Open ${esc(ev.note.split('/').pop().replace(/\.md$/, ''))}</a>`));
        break;
      }
      case 'reread': finish(); add(h(`<div class="card reread"><b>📖 Re-read: ${esc(ev.topic)}</b><div class="meta">${esc(ev.reason)}</div>
        <a class="btn small" style="display:inline-block;margin-top:6px" href="#/note?path=${encodeURIComponent(ev.note)}">Open ${esc(ev.note)}</a></div>`)); break;
      case 'usage': {
        showUsage(ev);
        if (!ev.context) break;
        const k = Math.round(ev.context / 1000);
        const ctx = $('#ctx');
        ctx.textContent = `${k}k ctx`;
        ctx.classList.toggle('heavy', ev.context > 50000);
        ctx.classList.toggle('over', ev.context > 80000);
        ctx.title = ev.context > 80000 ? 'Very large: Clear now, then continue.' : ev.context > 50000 ? 'Large: every message re-sends this. Clear at the end of this topic.' : '';
        break;
      }
      case 'cleared': finish(); add(h(`<div class="divider">${ev.reason === 'idle' ? 'Closed after 1 hour idle: progress saved to your notes' : 'Cleared: Claude starts fresh, your progress is in the vault'}</div>`)); $('#ctx').textContent = 'New'; $('#ctx').classList.remove('heavy', 'over'); showEnd(true); break;
      case 'error': finish(); add(h(`<div class="msg error">${esc(ev.text)}</div>`)); break;
      case 'done':
        finish(); setBusy(false); if (lessonOver) showEnd(false);
        msgs.querySelectorAll('.quiz:not(.answered)').forEach((q) => { q.classList.add('answered'); q.querySelector('.foot').replaceChildren(h('<p class="meta">Question closed.</p>')); });
        break;
    }
  }

  const connect = () => {
    es?.close();
    es = new EventSource(`/api/events?chatId=${chatId}&since=${seen}&token=${encodeURIComponent(token)}`);
    es.onmessage = (m) => handle(JSON.parse(m.data));
    es.onerror = () => { es.close(); if (location.hash === `#/chat/${chatId}`) setTimeout(connect, 2000); }; // phone slept or network blipped
  };
  connect();

  // ∑: MathLive field + its on-screen math keyboard (loaded only when first used). The math is sent as $LaTeX$.
  let mf = null;
  const closeMath = () => { mf?.closest('.row').remove(); mf = null; window.mathVirtualKeyboard?.hide(); composer.style.bottom = ''; $('#mathBtn').classList.add('secondary'); checkQ(); };
  // the math goes into the box you were last typing in: the chat box ('input') or the scratch text ('sText')
  let mathTarget = 'input';
  const insertMath = () => {
    const ta = $('#' + mathTarget), m = mf?.value.trim();
    if (!ta || !m) return;
    const at = ta.selectionStart ?? ta.value.length, tex = `$${m}$`;
    ta.value = ta.value.slice(0, at) + tex + ta.value.slice(ta.selectionEnd ?? at);
    ta.selectionStart = ta.selectionEnd = at + tex.length;
    ta.dispatchEvent(new Event('input')); // saves scratch text / grows the chat box
    mf.value = ''; mf.focus();
  };
  const openMath = async (target) => {
    mathTarget = target;
    if (mf) return mf.focus();
    const { MathfieldElement } = await import('/vendor/mathlive/mathlive.min.mjs');
    MathfieldElement.soundsDirectory = null;
    const row = h('<div class="row mathrow"><math-field math-virtual-keyboard-policy="manual"></math-field><button class="btn small secondary" data-ins title="Put the math where you were typing">↵ Insert</button></div>');
    composer.lastElementChild.before(row);
    row.querySelector('[data-ins]').onclick = insertMath;
    mf = row.firstElementChild;
    // MathLive never wraps; inline the base inside its shadow DOM so long math breaks onto new lines and the field grows taller
    mf.shadowRoot.append(h('<style>.ML__latex{flex:1;min-width:0;white-space:normal!important}.ML__base{display:inline!important;white-space:normal!important}</style>'));
    $('#mathBtn').classList.remove('secondary');
    // keep the composer above the keyboard
    mathVirtualKeyboard.addEventListener('geometrychange', () => { if (mf) composer.style.bottom = mathVirtualKeyboard.boundingRect.height + 'px'; checkQ(); });
    mf.addEventListener('focusin', () => mathVirtualKeyboard.show());
    mf.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); mathTarget === 'sText' ? insertMath() : send(); } });
    mf.focus();
  };
  $('#mathBtn').onclick = () => (mf ? closeMath() : openMath('input'));

  // typing in the text box: put the math keyboard away (the math field and what's in it stay)
  const hideMathKb = (e) => { mathTarget = e.target.id; if (mf) { window.mathVirtualKeyboard?.hide(); composer.style.bottom = ''; } };
  $('#input').addEventListener('focus', hideMathKb);

  // ✏️ Scratch paper: draw with a finger, or plain text. Kept per chat in this browser; Claude sees it only when you tap Check my working.
  const scratch = $('#scratch'), cv = scratch.querySelector('canvas'), cx = cv.getContext('2d');
  const sKey = `scratch:${chatId}`;
  const store = (k, v) => { try { v === undefined ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
  let strokes = [], tool = 'pen', pinned = false;
  try { strokes = JSON.parse(localStorage.getItem(sKey)) || []; pinned = localStorage.getItem('scratchPin') === '1'; } catch {}
  const draw = () => {
    const r = devicePixelRatio || 1, w = cv.clientWidth, hh = cv.clientHeight;
    if (cv.width !== w * r || cv.height !== hh * r) { cv.width = w * r; cv.height = hh * r; }
    cx.setTransform(r, 0, 0, r, 0, 0);
    cx.clearRect(0, 0, w, hh);
    cx.lineCap = cx.lineJoin = 'round';
    for (const s of strokes) { // points are stored as fractions of the size, so a resize/rotation keeps the drawing
      cx.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
      cx.lineWidth = s.erase ? 24 : 2.5;
      cx.strokeStyle = getComputedStyle(scratch).color;
      cx.beginPath();
      s.p.forEach(([x, y], i) => (i ? cx.lineTo(x * w, y * hh) : cx.moveTo(x * w, y * hh)));
      if (s.p.length === 1) cx.lineTo(s.p[0][0] * w + 0.1, s.p[0][1] * hh);
      cx.stroke();
    }
  };
  const save = () => store(sKey, strokes.length ? JSON.stringify(strokes) : undefined);
  const pt = (e) => { const b = cv.getBoundingClientRect(); return [(e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height]; };
  let cur2 = null;
  cv.onpointerdown = (e) => { cv.setPointerCapture(e.pointerId); cur2 = { erase: tool === 'erase', p: [pt(e)] }; strokes.push(cur2); draw(); };
  cv.onpointermove = (e) => { if (cur2) { cur2.p.push(pt(e)); draw(); } };
  cv.onpointerup = cv.onpointercancel = () => { if (cur2) { cur2 = null; save(); } };
  scratch.querySelectorAll('[data-tool]').forEach((b) => (b.onclick = () => {
    tool = b.dataset.tool; scratch.querySelectorAll('[data-tool]').forEach((x) => x.classList.toggle('secondary', x !== b)); }));
  $('#sUndo').onclick = () => { strokes.pop(); save(); draw(); };
  const sText = $('#sText'), tKey = `scratchText:${chatId}`;
  let textMode = false, preview = false;
  try { sText.value = localStorage.getItem(tKey) || ''; textMode = localStorage.getItem('scratchMode') === 'text'; } catch {}
  sText.oninput = () => store(tKey, sText.value || undefined);
  sText.addEventListener('focus', (e) => { hideMathKb(e); checkQ(); }); sText.addEventListener('blur', () => setTimeout(checkQ, 50));
  const modeUi = () => {
    cv.hidden = textMode; scratch.querySelector('.drawtools').hidden = textMode; scratch.querySelector('.texttools').hidden = !textMode;
    sText.hidden = !textMode || preview; $('#sView').hidden = !textMode || !preview; $('#sPrev').classList.toggle('secondary', !preview);
    if (preview) $('#sView').innerHTML = renderMd(sText.value) || '<p class="meta">Nothing written yet.</p>';
    $('#sMode').textContent = textMode ? '✏️ Draw' : '📝 Text';
    if (!textMode && !scratch.hidden) draw();
  };
  $('#sMode').onclick = () => { textMode = !textMode; store('scratchMode', textMode ? 'text' : 'draw'); modeUi(); };
  $('#sMath').onclick = () => { if (preview) { preview = false; modeUi(); } openMath('sText'); };
  $('#sPrev').onclick = () => { preview = !preview; modeUi(); };
  modeUi();
  $('#sClear').onclick = () => {
    if (textMode ? !sText.value : !strokes.length) return;
    if (!confirm('Wipe the scratch paper?')) return;
    if (textMode) { sText.value = ''; store(tKey); modeUi(); } else { strokes = []; save(); draw(); }
  };
  // ✔ Check my working: text goes in the message; a drawing goes as a PNG (dark ink on white so it reads well)
  $('#sCheck').onclick = async () => {
    const note = $('#input').value.trim();
    let body;
    if (textMode) {
      if (!sText.value.trim()) return sText.focus();
      body = { chatId, text: `${note || 'Check my working:'}\n\n${sText.value.trim()}` };
    } else {
      if (!strokes.some((st) => !st.erase)) return alert('Draw your working first.');
      const W = Math.min(1000, cv.clientWidth * 2), H = Math.round(W * cv.clientHeight / cv.clientWidth);
      const c = Object.assign(document.createElement('canvas'), { width: W, height: H }), g = c.getContext('2d');
      g.lineCap = g.lineJoin = 'round';
      for (const st of strokes) {
        g.globalCompositeOperation = st.erase ? 'destination-out' : 'source-over';
        g.lineWidth = (st.erase ? 24 : 2.5) * W / cv.clientWidth; g.strokeStyle = '#111';
        g.beginPath(); st.p.forEach(([x, y], k) => (k ? g.lineTo(x * W, y * H) : g.moveTo(x * W, y * H)));
        if (st.p.length === 1) g.lineTo(st.p[0][0] * W + 0.1, st.p[0][1] * H);
        g.stroke();
      }
      g.globalCompositeOperation = 'destination-over'; g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); // white paper behind the ink
      body = { chatId, text: note || 'Check my working (scratch paper attached).', image: c.toDataURL('image/png') };
    }
    try { await api('/api/chat', { method: 'POST', body }); $('#input').value = ''; grow(); }
    catch (e) { alert(e.message); }
  };
  const pinUi = () => $('#sPin').classList.toggle('secondary', !pinned);
  $('#sPin').onclick = () => { pinned = !pinned; store('scratchPin', pinned ? '1' : '0'); pinUi(); };
  pinUi();
  const showScratch = (on) => { scratch.hidden = !on; $('#scratchBtn').classList.toggle('secondary', !on); if (on && !textMode) draw(); };
  $('#scratchBtn').onclick = () => showScratch(scratch.hidden);
  $('#input').addEventListener('focus', () => { if (!pinned) showScratch(false); });
  addEventListener('resize', () => { if (!scratch.hidden) draw(); });

  const send = async () => {
    const math = mf?.value.trim();
    const t = [$('#input').value.trim(), math && `$${math}$`].filter(Boolean).join(' ');
    if (!t) return;
    try { await api('/api/chat', { method: 'POST', body: { chatId, text: t } }); $('#input').value = ''; grow(); if (mf) mf.value = ''; }
    catch (e) { alert(e.message); }
  };
  $('#send').onclick = send;
  const grow = () => {
    if (!composer.isConnected) return;
    const ta = $('#input'); ta.style.height = '';
    // fit the text, up to half the visible screen (the pinned question gets the rest)
    ta.style.height = Math.min(ta.scrollHeight + 2, (visualViewport?.height || innerHeight) / 2) + 'px';
  };
  $('#input').addEventListener('input', grow);
  $('#input').addEventListener('focus', () => { checkQ(); grow(); });
  visualViewport?.addEventListener('resize', () => { checkQ(); grow(); }); visualViewport?.addEventListener('scroll', checkQ);
  $('#input').addEventListener('blur', () => setTimeout(() => { checkQ(); grow(); }, 50)); // after focus has moved on
  $('#input').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && innerWidth > 700) { e.preventDefault(); send(); } };
  // Usage panel: this chat, today, this week, subscription limits
  const pctOf = (u) => (u == null ? null : Math.round(u <= 1 ? u * 100 : u));
  const LIMIT_NAMES = { five_hour: '5-hour limit', seven_day: 'Weekly limit', seven_day_opus: 'Weekly (Opus)', seven_day_sonnet: 'Weekly (Sonnet)', overage: 'Extra usage' };
  function showUsage(u) {
    const lim = ['five_hour', 'seven_day'].filter((k) => u.limits?.[k]).map((k) => [k, u.limits[k]]).map(([k, l]) => {
      const pct = pctOf(l.utilization);
      const mine = pctOf(u.chatShare?.[k]);
      const reset = l.resetsAt ? new Date(l.resetsAt * (l.resetsAt < 1e12 ? 1000 : 1)).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      return `<div class="urow"><span>${esc(LIMIT_NAMES[k] || k)}</span><b class="${l.status !== 'allowed' ? 'warn' : ''}">${pct == null ? esc(l.status) : pct + '% used'}${reset ? ` · resets ${esc(reset)}` : ''}</b></div>
        ${mine == null ? '' : `<div class="meta">This chat: ${mine < 1 ? '&lt;1' : mine}%</div>`}
        ${pct == null ? '' : `<div class="bar"><i style="width:${pct}%"></i></div>`}`;
    }).join('');
    $('#usagePanel').innerHTML = `
      ${lim || '<div class="meta">Limits appear after the next reply.</div>'}`;
    const p5 = pctOf(u.limits?.five_hour?.utilization), btn = $('#usageBtn');
    btn.textContent = p5 == null ? 'Usage' : `5h ${p5}%`;
    btn.dataset.level = p5 == null ? '' : p5 < 50 ? 'ok' : p5 < 80 ? 'mid' : 'high';
  }
  api(`/api/usage?chatId=${chatId}`).then(showUsage).catch(() => {});
  $('#usageBtn').onclick = () => { $('#usagePanel').hidden = !$('#usagePanel').hidden; $('#switchPanel').hidden = true; };

  // Switch: pick another topic or sub-skill mid-chat
  $('#switchBtn').onclick = async () => {
    const panel = $('#switchPanel');
    $('#usagePanel').hidden = true;
    if (!(panel.hidden = !panel.hidden)) {
      const subject = localStorage.getItem('subject') || '';
      panel.innerHTML = '<p class="meta">Loading…</p>';
      const [o, m] = await Promise.all([api('/api/overview').catch(() => ({ subjects: [] })), api(`/api/maps?subject=${encodeURIComponent(subject)}`).catch(() => ({ skills: [] }))]);
      const activeSk = (o.chats || []).filter((c) => c.cached && c.id !== chatId && c.subject === subject).map((c) => c.skill);
      const topics = (o.subjects.find((s) => s.name === subject)?.topics || []).map((t) => t.topic).filter((n) => !activeSk.includes(n));
      const skills = m.skills.map((s) => s.name).filter((n) => !topics.includes(n));
      const btns = (list) => list.map((n) => `<button class="btn small secondary" data-to="${esc(n)}">${esc(n)}</button>`).join(' ');
      panel.innerHTML = `<b>Switch to…</b>
        ${activeSk.length ? `<div class="meta">Active (resumes instantly)</div><div class="wrap">${btns(activeSk)}</div>` : ''}
        ${topics.length ? `<div class="meta">Topics</div><div class="wrap">${btns(topics)}</div>` : ''}
        ${skills.length ? `<div class="meta">Skills</div><div class="wrap">${btns(skills)}</div>` : ''}
        <div class="row" style="margin-top:8px"><input type="text" id="switchIn" placeholder="Or type any topic / sub-skill"><button class="btn small" id="switchGo">Go</button></div>`;
      const go = async (to) => {
        panel.hidden = true;
        openSkill(subject, to); // this chat stays cached as it is
      };
      panel.querySelectorAll('[data-to]').forEach((b) => (b.onclick = () => go(b.dataset.to)));
      $('#switchGo').onclick = () => { const t = $('#switchIn').value.trim(); if (t) go(t); };
    }
  };

  const clear = async (save) => {
    try { if ((await api('/api/clear', { method: 'POST', body: { chatId, save } })).already) alert('Already cleared. Type a message or tap ▶ Continue to go on.'); } catch (e) { alert(e.message); }
  };
  $('#saveClear').onclick = () => clear(true);
  $('#stop').onclick = () => api('/api/stop', { method: 'POST', body: { chatId } });
}

async function note(params) {
  view.innerHTML = '<p class="msg status">Loading…</p>';
  try {
    const n = await api(`/api/note?${params}`);
    view.innerHTML = `<p class="meta"><a href="javascript:history.back()">← Back</a> · ${esc(n.path)}</p><article class="md">${renderMd(n.text.replace(/^---[\s\S]*?---\n/, ''))}</article>`;
    mermaids(view);
  } catch (e) {
    // a [[link]] to a skill that has no note yet: offer to map it
    const name = new URLSearchParams(params).get('name');
    view.innerHTML = `<p class="meta"><a href="javascript:history.back()">← Back</a></p>` + (name
      ? `<div class="card"><b>${esc(name)}</b><p class="meta">No note for this yet.</p><button class="btn" id="mapIt">Map this skill</button></div>`
      : `<p class="msg error">${esc(e.message)}</p>`);
    if (name) $('#mapIt').onclick = async () => {
      const subject = localStorage.getItem('subject') || '';
      try { const { chatId } = await api('/api/chat', { method: 'POST', body: { subject, text: `map out the skill: ${name} (subject: ${subject})` } }); location.hash = `#/chat/${chatId}`; }
      catch (err) { alert(err.message); }
    };
  }
}

// ---------- review deck + topic stats: plain code, no Claude ----------
const CONF = { sure: 'Sure', unsure: 'Unsure', guess: 'Guessing' };
async function review(topic, warmup = false) {
  const subject = localStorage.getItem('subject') || '';
  view.innerHTML = '<p class="msg status">Loading…</p>';
  let qs;
  const startLesson = () => { sessionStorage.setItem('warmed', Date.now()); sessionStorage.setItem('autoContinue', '1'); location.hash = '#/'; };
  try { ({ questions: qs } = await api(`/api/review?subject=${encodeURIComponent(subject)}${warmup ? '&warmup=1' : topic ? `&topic=${encodeURIComponent(topic)}` : ''}`)); }
  catch (e) { view.innerHTML = `<p class="msg error">${esc(e.message)}</p>`; return; }
  let i = 0, right = 0;
  const show = () => {
    const back = `<p class="meta"><a href="#/">← Home</a> · ${warmup ? 'Warm-up' : 'Review'}${topic ? ` · ${esc(topic)}` : ''} · ${Math.min(i + 1, qs.length)}/${qs.length}${warmup ? ' · <a href="javascript:" id="skipWarm">Skip to lesson</a>' : ''}</p>`;
    if (warmup && i >= qs.length) return startLesson();
    if (i >= qs.length) {
      view.innerHTML = back + `<div class="card"><b>${qs.length ? `Done: ${right}/${qs.length} right` : 'Nothing due right now 🎉'}</b>
        <p class="meta">Missed ones come back now, the rest are spaced out (1, 3, 7, 14, 30 days).</p>
        <div class="row">${qs.length ? '<button class="btn" id="again">Review again</button>' : ''}<a class="btn secondary" href="#/">Home</a></div></div>`;
      $('#again')?.addEventListener('click', () => review(topic));
      return;
    }
    const q = qs[i];
    view.innerHTML = back;
    $('#skipWarm')?.addEventListener('click', startLesson);
    let hinted = false;
    const next = () => { i++; show(); scrollTo(0, 0); };
    if (!q.options.length) { // typed question: work it out, reveal the answer, mark yourself
      const el = view.appendChild(h(`<div class="quiz"><div class="topiclabel">${esc(q.topic)} · typed</div><div class="q md">${renderMd(q.question)}</div>
        ${hintBlock(q.hint)}<textarea placeholder="Work it out here (optional)" rows="3"></textarea>
        <div class="foot"><div class="row"><button class="btn" data-show>Show answer</button></div></div></div>`));
      wireHint(el, () => (hinted = true));
      el.querySelector('[data-show]').onclick = () => {
        el.querySelector('.foot').replaceChildren(h('<p class="meta">Did you get it?</p>'),
          h(`<div class="row"><button class="btn small" data-self="right">✓ Got it</button><button class="btn small secondary" data-self="partly">~ Partly</button><button class="btn small secondary" data-self="wrong">✗ Missed</button></div>`));
        el.querySelectorAll('[data-self]').forEach((b) => (b.onclick = async () => {
          let r;
          try { r = await api('/api/review', { method: 'POST', body: { id: q.id, self: b.dataset.self, hinted } }); } catch (e) { return alert(e.message); }
          el.classList.add('answered');
          if (r.correct) right++;
          el.querySelector('.foot').replaceChildren(h(`<div class="verdict ${r.correct ? 'right' : 'wrong'} md"><b>Answer</b>${renderMd(r.answer || '')}</div>`),
            h('<div class="row"><button class="btn" id="next">Next</button></div>'));
          $('#next').onclick = next;
        }));
        el.querySelector('.foot').prepend(h(`<div class="verdict md"><b>Answer</b>${renderMd(q.answer || '')}</div>`));
      };
      return;
    }
    const el = view.appendChild(h(`<div class="quiz"><div class="topiclabel">${esc(q.topic)}</div><div class="q md">${renderMd(q.question)}</div>
      ${q.options.map((o, n) => `<button class="opt md" data-i="${n}">${renderMd(o)}</button>`).join('')}${hintBlock(q.hint)}
      <div class="foot"><div class="conf">${Object.entries(CONF).map(([c, l]) => `<button data-c="${c}">${l}</button>`).join('')}</div>
      <div class="row"><button class="btn" data-submit disabled>Check</button></div></div></div>`));
    let choice = null, conf = null;
    const sync = () => { el.querySelector('[data-submit]').disabled = choice === null || !conf; };
    const pick = (sel, set) => el.querySelectorAll(sel).forEach((b) => (b.onclick = () => { if (el.classList.contains('answered')) return;
      el.querySelectorAll(sel).forEach((x) => x.classList.remove('picked')); b.classList.add('picked'); set(b); sync(); }));
    pick('.opt', (b) => (choice = +b.dataset.i));
    pick('[data-c]', (b) => (conf = b.dataset.c));
    wireHint(el, () => (hinted = true));
    el.querySelector('[data-submit]').onclick = async () => {
      let r;
      try { r = await api('/api/review', { method: 'POST', body: { id: q.id, choice, confidence: conf, hinted, variant: !!q.variant } }); } catch (e) { return alert(e.message); }
      el.classList.add('answered');
      if (r.correct) right++;
      const opts = el.querySelectorAll('.opt');
      opts[r.correctIndex]?.classList.add('right');
      if (!r.correct) opts[choice]?.classList.add('wrong');
      el.querySelector('.foot').replaceChildren(h(`<div class="verdict ${r.correct ? 'right' : 'wrong'} md"><b>${r.correct ? '✓ Correct' : '✗ Not quite'}</b>${renderMd(r.explanation)}</div>`),
        h(`<div class="row"><button class="btn" id="next">Next</button>${q.variant ? '<a class="meta" href="javascript:" id="bad" title="Wrong or confusing reworded question: go back to the original">⚑ bad question</a>' : ''}</div>`));
      $('#next').onclick = next;
      $('#bad')?.addEventListener('click', async (ev) => { await api('/api/review/bad', { method: 'POST', body: { id: q.id } }).catch((e) => alert(e.message)); ev.target.replaceWith(h('<span class="meta">Flagged: you\'ll get the original question from now on</span>')); });
    };
  };
  show();
}

async function topicView(topic) {
  const subject = localStorage.getItem('subject') || '';
  view.innerHTML = '<p class="msg status">Loading…</p>';
  let d;
  try { d = await api(`/api/topic?subject=${encodeURIComponent(subject)}&topic=${encodeURIComponent(topic)}`); }
  catch (e) { view.innerHTML = `<p class="msg error">${esc(e.message)}</p>`; return; }
  const pct = (rs) => (rs.length ? Math.round((100 * rs.filter((r) => r.correct).length) / rs.length) : null);
  const days = {};
  for (const r of d.results) (days[new Date(r.at).toISOString().slice(0, 10)] ??= []).push(r);
  const missed = d.questions.filter((q) => q.history.some((h) => !h.correct));
  const all = pct(d.results), recent = pct(d.results.slice(-10));
  view.innerHTML = `<p class="meta"><a href="#/">← Home</a></p><h2>${esc(topic)}</h2>
    <div class="row tabs"><button class="btn small" data-tab="stats">📊 Stats</button><button class="btn small secondary" data-tab="read">📖 Read · ${d.notes.length}</button></div>
    <div id="tab-read" hidden>${d.notes.length ? `<div class="wrap">${d.notes.map((n, i) => `<button class="btn small ${i ? 'secondary' : ''}" data-note="${esc(n)}">${esc(n.split('/').pop().replace(/\.md$/, ''))}</button>`).join(' ')}</div>
      <article class="md" id="noteBody"></article>` : '<p class="meta">No notes about this in the vault yet. Map it, or tap 📄 Explain on a quiz question to write one.</p>'}</div>
    <div id="tab-stats"><div class="stats"><div class="stat"><b>${d.results.length}</b><span>answers</span></div>
      <div class="stat"><b>${all ?? '–'}${all == null ? '' : '%'}</b><span>right, all time</span></div>
      <div class="stat"><b>${recent ?? '–'}${recent == null ? '' : '%'}</b><span>right, last 10</span></div></div>
    <div class="row" style="margin-top:8px">${d.questions.length ? `<a class="btn" href="#/review?t=${encodeURIComponent(topic)}">🔁 Review these ${d.questions.length}</a>` : ''}
      <button class="btn secondary" id="study">Study with Claude</button></div>
    <h2>By day</h2>${Object.keys(days).length ? Object.entries(days).reverse().map(([day, rs]) => `
      <div class="urow"><span>${esc(day)} · ${rs.filter((r) => r.correct).length}/${rs.length}</span></div><div class="bar"><i style="width:${pct(rs)}%"></i></div>`).join('') : '<p class="meta">No answers yet.</p>'}
    <h2>Missed questions · ${missed.length}</h2>${missed.map((q) => {
      const last = q.history.at(-1);
      return `<details class="card"><summary><span class="md">${renderMd(q.question)}</span>
        <span class="chip ${last.correct ? 'learned' : ''}">${last.correct ? 'fixed since' : 'still wrong'} · ${q.history.filter((x) => !x.correct).length}✗ ${q.history.filter((x) => x.correct).length}✓</span></summary>
        <div class="md"><b>Answer:</b> ${renderMd(q.options[q.correct])}${renderMd(q.explanation)}</div></details>`;
    }).join('') || '<p class="meta">None 🎉 (only questions asked since the review deck was added are saved).</p>'}</div>`;
  $('#study').onclick = () => openSkill(subject, topic);
  const tab = (name) => {
    view.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('secondary', b.dataset.tab !== name));
    $('#tab-stats').hidden = name !== 'stats'; $('#tab-read').hidden = name !== 'read';
  };
  view.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => tab(b.dataset.tab)));
  const openNote = async (b) => {
    view.querySelectorAll('[data-note]').forEach((x) => x.classList.toggle('secondary', x !== b));
    const body = $('#noteBody');
    body.innerHTML = '<p class="meta">Loading…</p>';
    try { const n = await api(`/api/note?path=${encodeURIComponent(b.dataset.note)}`); body.innerHTML = renderMd(n.text.replace(/^---[\s\S]*?---\n/, '')); mermaids(body); }
    catch (e) { body.innerHTML = `<p class="msg error">${esc(e.message)}</p>`; }
  };
  view.querySelectorAll('[data-note]').forEach((b) => (b.onclick = () => openNote(b)));
  if (d.notes.length) openNote(view.querySelector('[data-note]'));
}

const STATUS = { '✓': 'solid', '~': 'shaky', '✗': 'gap', '?': 'untested' };
async function maps() {
  const subject = localStorage.getItem('subject') || '';
  view.innerHTML = '<p class="msg status">Loading…</p>';
  let skills;
  try { ({ skills } = await api(`/api/maps?subject=${encodeURIComponent(subject)}`)); } catch (e) { view.innerHTML = `<p class="msg error">${esc(e.message)}</p>`; return; }
  const names = new Set(skills.flatMap((s) => [s.name, ...s.aliases]));
  const order = { '✗': 0, '~': 1, '?': 2, '✓': 3 };
  skills.sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2) || a.name.localeCompare(b.name));
  view.innerHTML = `<p class="meta"><a href="#/">← Home</a></p>
    <h2>Skill maps · ${esc(subject)}</h2>
    <div class="row"><input type="text" id="mapIn" placeholder="Skill to map, e.g. solve quadratic equations"><button class="btn" id="mapGo">Map</button></div>
    ${skills.length ? skills.map((s) => `
      <div class="card"><div class="head" style="display:flex;justify-content:space-between;gap:8px">
        <a href="#/note?path=${encodeURIComponent(s.path)}"><b>${esc(s.name)}</b></a><span class="chip ${esc(STATUS[s.status] || '')}">${esc(s.status)} ${esc(STATUS[s.status] || '')}${s.basic ? ' · basic' : ''}${s.recurring ? ' · ⚠ recurring' : ''}</span></div>
        ${s.needs.length ? `<div class="meta">Needs: ${s.needs.map((n) => `<a href="#/note?name=${encodeURIComponent(n)}">${esc(n)}</a>${names.has(n) ? '' : ' (not mapped yet)'}`).join(', ')}</div>` : ''}
        <div class="row" style="margin-top:6px"><button class="btn small secondary" data-study="${esc(s.name)}">Learn this</button></div></div>`).join('')
      : '<p class="meta">No skill maps yet. Type a skill above and tap Map, or they appear automatically when a lesson finds the cause of a mistake.</p>'}`;
  view.querySelectorAll('[data-study]').forEach((b) => (b.onclick = () => openSkill(subject, b.dataset.study)));
  $('#mapGo').onclick = async () => {
    const t = $('#mapIn').value.trim();
    if (!t) return $('#mapIn').focus();
    try { const { chatId } = await api('/api/chat', { method: 'POST', body: { subject, text: `map out the skill: ${t} (subject: ${subject})` } }); location.hash = `#/chat/${chatId}`; }
    catch (e) { alert(e.message); }
  };
}

async function settings(msg = '') {
  view.innerHTML = `<h2>Connection</h2>${msg ? `<p>${esc(msg)}</p>` : ''}
    <div class="row"><input type="password" id="tok" placeholder="Server token" value="${esc(token)}"><button class="btn" id="saveTok">Save</button></div>
    <h2>Custom CSS</h2>
    <p class="meta">Overrides <code>theme.css</code>. Example: <code>:root { --accent: #e78a4e; --font-size: 18px; }</code></p>
    <textarea id="css" rows="10" spellcheck="false"></textarea>
    <div class="row" style="margin-top:8px"><button class="btn" id="saveCss">Save CSS</button></div>
    <h2>Daily review reminder</h2>
    <p class="meta">A notification once a day when reviews are due. Needs the installed app.</p>
    <div class="row"><input type="time" id="remTime" value="18:00" style="width:auto"><button class="btn" id="remOn">Turn on</button>
      <button class="btn secondary" id="remTest" hidden>Send test</button><button class="btn secondary" id="remOff" hidden>Turn off</button></div>
    <p class="meta" id="remMsg"></p>
    <h2>Install</h2><p class="meta">In Chrome: ⋮ menu → <b>Install app</b> (or "Add to Home screen").</p>`;
  reminderSettings();
  $('#saveTok').onclick = () => { token = $('#tok').value.trim(); localStorage.setItem('token', token); location.hash = '#/'; };
  if (token) api('/api/custom-css').then((r) => ($('#css').value = r.css)).catch(() => {});
  $('#saveCss').onclick = async () => {
    await api('/api/custom-css', { method: 'PUT', body: { css: $('#css').value } });
    $('link[href^="/custom.css"]').href = `/custom.css?t=${Date.now()}`;
  };
}

async function reminderSettings() {
  const msg = (t) => ($('#remMsg').textContent = t);
  if (!token) return;
  if (!('PushManager' in window) || !navigator.serviceWorker) return msg('This browser has no push notifications. Install the app first (see below).');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const { key, subs } = await api('/api/push');
  const mine = sub && subs.find((x) => x.endpoint === sub.endpoint);
  const show = (on) => { $('#remTest').hidden = $('#remOff').hidden = !on; $('#remOn').textContent = on ? 'Save time' : 'Turn on'; };
  if (mine) { $('#remTime').value = `${String(mine.hour).padStart(2, '0')}:${String(mine.minute).padStart(2, '0')}`; show(true); msg(`On: every day at ${$('#remTime').value} if anything is due.`); }
  $('#remOn').onclick = async () => {
    try {
      if ((await Notification.requestPermission()) !== 'granted') return msg('Notifications are blocked for this app in the phone settings.');
      const k = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: k });
      const [hour, minute] = $('#remTime').value.split(':').map(Number);
      await api('/api/push', { method: 'POST', body: { sub: sub.toJSON(), hour, minute } });
      show(true); msg(`On: every day at ${$('#remTime').value} if anything is due.`);
    } catch (e) { msg(`Couldn't turn it on: ${e.message}`); }
  };
  $('#remTest').onclick = () => api('/api/push/test', { method: 'POST', body: { endpoint: sub.endpoint } }).then(() => msg('Sent: it should pop up in a few seconds.'), (e) => msg(e.message));
  $('#remOff').onclick = async () => {
    await api('/api/push', { method: 'POST', body: { sub: sub.toJSON(), off: true } }).catch(() => {});
    await sub.unsubscribe(); sub = null; show(false); msg('Off.');
  };
}

function route() {
  es?.close(); es = null;
  window.mathVirtualKeyboard?.hide();
  view.style.paddingBottom = '';
  const hash = location.hash || '#/';
  document.body.dataset.view = hash.split(/[/?]/)[1] || 'home';
  let m;
  if ((m = hash.match(/^#\/chat\/([\w-]+)/))) return chat(m[1]);
  if ((m = hash.match(/^#\/note\?(.*)$/))) return note(m[1]);
  if (hash.startsWith('#/settings')) return settings();
  if (hash.startsWith('#/review')) {
    const q = new URLSearchParams(hash.split('?')[1]);
    if (q.get('s')) localStorage.setItem('subject', q.get('s')); // from the reminder notification
    return review(q.get('t'), !!q.get('w'));
  }
  if (hash.startsWith('#/topic')) return topicView(new URLSearchParams(hash.split('?')[1]).get('t'));
  if (hash.startsWith('#/maps')) return maps();
  return home();
}

subjectSel.onchange = () => { localStorage.setItem('subject', subjectSel.value); location.hash = '#/'; home(); };
$('#settingsBtn').onclick = () => (location.hash = '#/settings');
addEventListener('hashchange', route);
route();
navigator.serviceWorker?.register('/sw.js');
