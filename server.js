// Deck the Stoops: live Brooklyn holiday party trivia.
// One small Node server. Game state lives in memory; the host's browser keeps a backup.
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const os = require('os');
// PIN: HOST_PIN setting if given, otherwise the first line of host-pin.txt, otherwise "brooklyn".
function readPinFile() {
  try { return fs.readFileSync(path.join(__dirname, 'host-pin.txt'), 'utf8').split(/\r?\n/)[0].trim(); } catch (_) { return ''; }
}
const HOST_PIN = String(process.env.HOST_PIN || readPinFile() || 'brooklyn');
// Optional DEMO_PIN: lets someone run a game but not save, replace or restore questions.
// Leave it unset to turn demo access off.
const DEMO_PIN = String(process.env.DEMO_PIN || '').trim();

// Wi-Fi / home-network addresses of this computer, best guess first.
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const virtual = /vbox|vmnet|virtual|docker|veth|utun|bridge|tailscale|zt|hyper-v|wsl/i.test(name);
      const home = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
      out.push({ address: a.address, score: (home ? 2 : 0) + (virtual ? -3 : 0) + (/^(en|wl|wi-?fi|eth)/i.test(name) ? 1 : 0) });
    }
  }
  return out.sort((x, y) => y.score - x.score).map((x) => x.address);
}
const SECONDS = Number(process.env.QUESTION_SECONDS || 45);
const GRACE_MS = 1500; // late answers still count if they arrive within this window
const QUESTIONS_FILE = path.join(__dirname, 'questions.json');
const SAVED_FILE = path.join(__dirname, 'data', 'questions.saved.json');

// ---------- questions ----------
function cleanRounds(input) {
  if (!Array.isArray(input)) return null;
  return input.slice(0, 10).map((r, i) => ({
    title: String((r && r.title) || `Round ${i + 1}`).slice(0, 120),
    questions: (Array.isArray(r && r.questions) ? r.questions : [])
      .slice(0, 50)
      .map((q) => {
        const out = { q: String((q && q.q) || '').slice(0, 500), a: String((q && q.a) || '').slice(0, 500) };
        const choices = Array.isArray(q && q.choices) ? q.choices.map((c) => String(c).trim().slice(0, 120)).filter(Boolean).slice(0, 6) : [];
        if (choices.length >= 2) out.choices = choices;
        if (q && q.bonusA && String(q.bonusA).trim()) { out.bonusQ = String(q.bonusQ || 'Bonus').slice(0, 200); out.bonusA = String(q.bonusA).slice(0, 300); }
        const pts = Number(q && q.points);
        if (pts > 1 && pts <= 10) out.points = Math.round(pts);
        return out;
      })
      .filter((q) => q.q.trim()),
  }));
}
// Use whichever copy is newest: questions.json from GitHub, or the last save made in the host page.
function loadRounds() {
  let best = null;
  for (const f of [QUESTIONS_FILE, SAVED_FILE]) {
    try {
      const data = JSON.parse(fs.readFileSync(f, 'utf8'));
      const rounds = cleanRounds(data.rounds);
      const savedAt = Number(data.savedAt) || 0;
      if (rounds && rounds.length && (!best || savedAt > best.savedAt)) best = { rounds, savedAt };
    } catch (_) {}
  }
  return best || { rounds: [{ title: 'Round 1', questions: [] }], savedAt: 0 };
}

// ---------- answer checking ----------
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(the|a|an)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// Answer formats:
//   "A|B"                  any one of these is right
//   "2: A|B|C|D"           name 2 of these (point only if they get 2)
//   "each: A|B|C|D"        a point for each one they get
// In the list formats, use ";" between items when an item has alternatives: "each: JFK|John Kennedy; Carolyn Bessette"
function parseAnswer(answer) {
  const raw = String(answer || '');
  const m = raw.match(/^\s*(each|\d+)\s*:\s*([\s\S]*)$/i);
  if (!m) return { kind: 'single', need: 1, items: [raw.split('|').map((x) => x.trim()).filter(Boolean)] };
  const body = m[2];
  const items = (body.includes(';') ? body.split(';').map((it) => it.split('|')) : body.split('|').map((x) => [x]))
    .map((alts) => alts.map((x) => x.trim()).filter(Boolean)).filter((alts) => alts.length);
  if (/^each$/i.test(m[1])) return { kind: 'each', need: items.length, items };
  return { kind: 'need', need: Math.max(1, Number(m[1])), items };
}
// Fuzzy matching, so the host doesn't have to list every way people might write an answer.
const NUMBERS = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ');
function canon(s) {
  return norm(s).split(' ').filter(Boolean).map((w) => {
    const n = NUMBERS.indexOf(w);
    if (n >= 0) return String(n);                       // "five" = "5"
    if (/ies$/.test(w) && w.length > 4) return w.slice(0, -3) + 'y'; // "candies" = "candy"
    if (/[^s]s$/.test(w) && w.length > 3) return w.slice(0, -1);     // "hot dogs" = "hot dog"
    return w;
  });
}
const squash = (words) => words.join('');
function closeEnough(a, b) {
  const allowed = a.length >= 9 ? 2 : a.length >= 5 ? 1 : 0; // forgive small typos
  return lev(a, b) <= allowed;
}
// 'exact', 'close' (fuzzy match the host may want to glance at), or false
function matches(text, option) {
  const g = canon(text), o = canon(option);
  if (!g.length || !o.length) return false;
  if (squash(g) === squash(o)) return 'exact';
  if (closeEnough(squash(o), squash(g))) return 'close';                 // typos, spacing
  const inG = (w) => g.some((x) => x === w || (w.length >= 5 && closeEnough(w, x)));
  const inO = (w) => o.some((x) => x === w || (w.length >= 5 && closeEnough(x, w)));
  // they said more than needed: "the brooklyn bridge in nyc"
  if (o.every(inG) && g.length - o.length <= 3) return 'close';
  // they gave the main part: "Dyker" for "Dyker Heights", "Rockefeller" for "Rockefeller Center"
  if (g.every(inO) && squash(g).length >= 4 && squash(g).length / squash(o).length >= 0.4) return 'close';
  return false;
}
function bestMatch(text, alts) {
  let best = false;
  for (const o of alts) { const m = matches(text, o); if (m === 'exact') return 'exact'; if (m) best = m; }
  return best;
}
// Score a typed answer for a question: { pts, max, close } (close = accepted by fuzzy matching).
function scoreAnswer(text, q) {
  const { kind, need, items } = parseAnswer(q && q.a);
  const worth = (q && q.points) || 1;
  if (kind === 'single') {
    const m = bestMatch(text, items[0] || []);
    return { pts: m ? worth : 0, max: worth, close: m === 'close' };
  }
  // split what they typed into separate guesses: commas, "and", "&", slashes, new lines
  const guesses = String(text || '').split(/,|;|\/|\n|&|\band\b/i).filter((x) => norm(x));
  const used = new Set(); let close = false;
  for (const g of guesses) {
    for (let i = 0; i < items.length; i++) {
      if (used.has(i)) continue;
      const m = bestMatch(g, items[i]);
      if (m) { used.add(i); if (m === 'close') close = true; break; }
    }
  }
  if (kind === 'each') return { pts: used.size, max: items.length, close: used.size > 0 && close };
  const ok = used.size >= need;
  return { pts: ok ? worth : 0, max: worth, close: ok && close };
}
function scoreBonus(text, q) {
  if (!q || !q.bonusA || !String(text || '').trim()) return 0;
  return bestMatch(text, q.bonusA.split('|').map((x) => x.trim()).filter(Boolean)) ? 1 : 0;
}
// kept for older callers/tests
function autoMark(text, answer) { const r = scoreAnswer(text, { a: answer }); return { correct: r.pts >= r.max, close: r.close }; }
function revealText(answer) {
  const { kind, need, items } = parseAnswer(answer);
  const first = items.map((alts) => alts[0]);
  if (kind === 'single') return first[0] || '';
  if (kind === 'need') return `Any ${need}: ${first.join(', ')}`;
  return first.join(', ');
}
const ptsOf = (a) => (typeof a.pts === 'number' ? a.pts : a.correct ? 1 : 0) + (a.bonus || 0);

// ---------- game state ----------
const loaded = loadRounds();
let rounds = loaded.rounds;
let questionsSavedAt = loaded.savedAt;

function freshGame() {
  return {
    phase: 'lobby', // lobby | question | closed | reveal | leaderboard | final
    r: 0,
    q: -1,
    endsAt: 0,
    players: {}, // id -> { id, name, joinedAt }
    answers: {}, // "r-q" -> { playerId: { text, correct, at } }
    played: {}, // "r-q" -> true once released
    boardTitle: '',
  };
}
let game = freshGame();
let timer = null;

const key = (r, q) => `${r}-${q}`;
const currentQ = () => (rounds[game.r] && rounds[game.r].questions[game.q]) || null;
const online = new Map(); // playerId -> count of open sockets

// skipKey: leave out a question whose answer hasn't been revealed yet, so guests can't tell early
function scores(skipKey) {
  const s = {};
  for (const id of Object.keys(game.players)) s[id] = 0;
  for (const k of Object.keys(game.answers)) {
    if (k === skipKey) continue;
    for (const [pid, a] of Object.entries(game.answers[k])) if (pid in s) s[pid] += ptsOf(a);
  }
  return s;
}
function leaderboard(skipKey) {
  const s = scores(skipKey);
  const rows = Object.values(game.players)
    .map((p) => ({ id: p.id, name: p.name, score: s[p.id] || 0 }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  let rank = 0, last = null;
  rows.forEach((row, i) => { if (row.score !== last) { rank = i + 1; last = row.score; } row.rank = rank; });
  return rows;
}
function msLeft() {
  if (game.phase !== 'question') return 0;
  if (game.paused) return game.pausedLeft;
  return Math.max(0, game.endsAt - Date.now());
}

// Some wrong-answer jokes mention real answers. A joke only unlocks once a question
// containing its keyword has been played, so it can never spoil a question still to come.
const JOKE_WORDS = ['clarkson', 'gramercy', 'rat boy'];
function unlockedWords() {
  const played = [];
  rounds.forEach((r, ri) => r.questions.forEach((q, qi) => {
    if (game.played[key(ri, qi)] && (game.phase !== 'question' || ri !== game.r || qi !== game.q)) played.push((q.q + ' ' + q.a).toLowerCase());
  }));
  return JOKE_WORDS.filter((w) => played.some((t) => t.includes(w)));
}

function publicState(playerId) {
  const qObj = currentQ();
  const showQ = ['question', 'closed', 'reveal'].includes(game.phase) && qObj;
  const k = key(game.r, game.q);
  const board = ['leaderboard', 'final'].includes(game.phase) ? leaderboard() : null;
  const st = {
    phase: game.phase,
    seconds: SECONDS,
    paused: game.phase === 'question' && !!game.paused,
    msLeft: msLeft(),
    roundIndex: game.r,
    roundCount: rounds.length,
    roundTitle: (rounds[game.r] && rounds[game.r].title) || '',
    questionNumber: game.q + 1,
    questionCount: (rounds[game.r] && rounds[game.r].questions.length) || 0,
    question: showQ ? qObj.q : null,
    answer: game.phase === 'reveal' && qObj ? revealText(qObj.a) : null,
    bonusAnswer: game.phase === 'reveal' && qObj && qObj.bonusA ? qObj.bonusA.split('|')[0] : null,
    kind: showQ ? (qObj.choices ? 'choice' : parseAnswer(qObj.a).kind) : null,
    need: showQ ? parseAnswer(qObj.a).need : 1,
    choices: showQ && qObj.choices ? qObj.choices : null,
    bonusQ: showQ && qObj.bonusA ? qObj.bonusQ : null,
    worth: showQ ? scoreAnswer('', qObj).max + (qObj.bonusA ? 1 : 0) : 0,
    answeredCount: showQ ? Object.keys(game.answers[k] || {}).length : 0,
    playerCount: Object.keys(game.players).length,
    leaderboard: board ? board.map(({ name, score, rank }) => ({ name, score, rank })) : null,
    boardTitle: game.boardTitle,
    unlocked: unlockedWords(),
  };
  if (playerId && game.players[playerId]) {
    const mine = (game.answers[k] || {})[playerId];
    const hidden = game.phase === 'question' || game.phase === 'closed' ? k : null;
    const lb = leaderboard(hidden);
    const me = lb.find((x) => x.id === playerId);
    st.me = { name: game.players[playerId].name, score: me ? me.score : 0, rank: me ? me.rank : null, of: lb.length };
    st.myAnswer = showQ && mine ? mine.text : null;
    st.myBonus = showQ && mine ? mine.bonusText || null : null;
    if (game.phase === 'reveal') {
      st.myPts = mine ? (typeof mine.pts === 'number' ? mine.pts : mine.correct ? 1 : 0) : 0;
      st.myMax = mine && mine.max ? mine.max : scoreAnswer('', qObj).max;
      st.myBonusPts = mine ? mine.bonus || 0 : 0;
      st.myCorrect = st.myPts > 0;
    }
  }
  return st;
}

function hostState() {
  const lb = leaderboard();
  const k = key(game.r, game.q);
  const ans = game.answers[k] || {};
  return {
    ...publicState(null),
    rounds,
    questionsSavedAt,
    r: game.r,
    q: game.q,
    played: game.played,
    fullAnswer: currentQ() ? currentQ().a : '',
    players: lb.map((p) => ({ ...p, online: (online.get(p.id) || 0) > 0 })),
    currentAnswers: Object.values(game.players).map((p) => ({
      playerId: p.id,
      name: p.name,
      text: ans[p.id] ? ans[p.id].text : null,
      bonusText: ans[p.id] ? ans[p.id].bonusText || null : null,
      pts: ans[p.id] ? (typeof ans[p.id].pts === 'number' ? ans[p.id].pts : ans[p.id].correct ? 1 : 0) : 0,
      max: currentQ() ? scoreAnswer('', currentQ()).max : 1,
      bonus: ans[p.id] ? ans[p.id].bonus || 0 : 0,
      hasBonus: !!(currentQ() && currentQ().bonusA),
      close: ans[p.id] ? !!ans[p.id].close : false,
      at: ans[p.id] ? ans[p.id].at : null,
    })),
    snapshot: { game, savedAt: Date.now() },
  };
}

// ---------- server ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/host', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/tv', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'tv.html')));
app.get('/ping', (_req, res) => res.send('ok'));
// Pages opened as "localhost" use this to show guests a link that works from their phones.
app.get('/info', (_req, res) => res.json({ lan: lanAddresses().map((ip) => `http://${ip}:${PORT}/`) }));
app.get('/qr.svg', async (req, res) => {
  const url = String(req.query.u || '').slice(0, 300);
  if (!/^https?:\/\//.test(url)) return res.status(400).send('bad url');
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#111111', light: '#ffffff' } });
  res.type('image/svg+xml').send(svg);
});

const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 8000 });

let pending = null;
function broadcast() {
  // collapse bursts of changes into one push
  if (pending) return;
  pending = setImmediate(() => {
    pending = null;
    for (const s of io.sockets.sockets.values()) {
      if (s.data.role === 'host') s.emit('host:state', hostState());
      else if (s.data.role === 'player') s.emit('state', publicState(s.data.playerId));
      else if (s.data.role === 'tv') s.emit('state', publicState(null));
    }
  });
}

function closeQuestion() {
  clearTimeout(timer);
  timer = null;
  game.paused = false;
  if (game.phase === 'question') {
    game.phase = 'closed';
    broadcast();
  }
}

io.on('connection', (socket) => {
  // ----- players -----
  socket.on('player:join', ({ token, name } = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    let id = typeof token === 'string' && game.players[token] ? token : null;
    if (!id) {
      const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
      if (!clean) return reply({ ok: false, error: 'Put your name in first.' });
      const taken = Object.values(game.players).some((p) => p.name.toLowerCase() === clean.toLowerCase());
      if (taken) return reply({ ok: false, error: `Somebody already took "${clean}". Add a last initial.` });
      id = typeof token === 'string' && /^[a-f0-9]{32}$/.test(token) ? token : crypto.randomBytes(16).toString('hex');
      game.players[id] = { id, name: clean, joinedAt: Date.now() };
    }
    socket.data.role = 'player';
    socket.data.playerId = id;
    online.set(id, (online.get(id) || 0) + 1);
    reply({ ok: true, token: id, name: game.players[id].name });
    broadcast();
  });

  socket.on('player:answer', ({ text, bonus } = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const pid = socket.data.playerId;
    if (!pid || !game.players[pid]) return reply({ ok: false, error: 'Rejoin first.' });
    const late = game.phase === 'closed' && Date.now() - game.endsAt < GRACE_MS;
    if (game.phase !== 'question' && !late) return reply({ ok: false, error: "Time's up!" });
    const clean = String(text || '').trim().slice(0, 300);
    const bonusText = String(bonus || '').trim().slice(0, 200);
    if (!clean && !bonusText) return reply({ ok: false, error: 'Type something first.' });
    const k = key(game.r, game.q);
    game.answers[k] = game.answers[k] || {};
    const q = currentQ();
    const sc = clean ? scoreAnswer(clean, q) : { pts: 0, max: scoreAnswer('', q).max, close: false };
    game.answers[k][pid] = { text: clean, bonusText, pts: sc.pts, max: sc.max, close: sc.close, bonus: scoreBonus(bonusText, q), at: Date.now() };
    reply({ ok: true });
    broadcast();
  });

  // ----- tv -----
  socket.on('tv:join', () => {
    socket.data.role = 'tv';
    socket.emit('state', publicState(null));
  });

  // ----- host -----
  socket.on('host:auth', ({ pin } = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const given = String(pin || '');
    const demo = given !== HOST_PIN && !!DEMO_PIN && given === DEMO_PIN;
    if (given !== HOST_PIN && !demo) return reply({ ok: false, error: 'Wrong PIN.' });
    socket.data.role = 'host';
    socket.data.demo = demo;
    reply({ ok: true, demo });
    socket.emit('host:state', hostState());
  });

  const hostOnly = (fn) => (payload, ack) => {
    if (socket.data.role !== 'host') return typeof ack === 'function' && ack({ ok: false, error: 'Not host.' });
    try {
      fn(payload || {});
      if (typeof ack === 'function') ack({ ok: true });
    } catch (e) {
      if (typeof ack === 'function') ack({ ok: false, error: e.message });
    }
    broadcast();
  };

  socket.on('host:release', hostOnly(({ r, q }) => {
    if (!rounds[r] || !rounds[r].questions[q]) throw new Error('No such question.');
    clearTimeout(timer);
    game.r = r;
    game.q = q;
    game.phase = 'question';
    game.endsAt = Date.now() + SECONDS * 1000;
    game.paused = false;
    game.played[key(r, q)] = true;
    game.answers[key(r, q)] = game.answers[key(r, q)] || {};
    timer = setTimeout(closeQuestion, SECONDS * 1000);
  }));
  socket.on('host:close', hostOnly(() => closeQuestion()));
  socket.on('host:pause', hostOnly(() => {
    if (game.phase !== 'question' || game.paused) return;
    clearTimeout(timer);
    game.pausedLeft = Math.max(0, game.endsAt - Date.now());
    game.paused = true;
  }));
  socket.on('host:resume', hostOnly(() => {
    if (game.phase !== 'question' || !game.paused) return;
    game.paused = false;
    game.endsAt = Date.now() + game.pausedLeft;
    timer = setTimeout(closeQuestion, game.pausedLeft);
  }));
  socket.on('host:addTime', hostOnly(({ seconds }) => {
    if (game.phase !== 'question') return;
    const add = Math.min(120, Math.max(5, Number(seconds) || 15)) * 1000;
    if (game.paused) { game.pausedLeft += add; return; }
    clearTimeout(timer);
    game.endsAt += add;
    timer = setTimeout(closeQuestion, game.endsAt - Date.now());
  }));
  socket.on('host:reveal', hostOnly(() => {
    closeQuestion();
    if (currentQ()) game.phase = 'reveal';
  }));
  socket.on('host:mark', hostOnly(({ playerId, pts, bonus, correct }) => {
    const k = key(game.r, game.q);
    const a = game.answers[k] && game.answers[k][playerId];
    if (!a) return;
    const max = scoreAnswer('', currentQ()).max;
    if (typeof correct === 'boolean') pts = correct ? max : 0; // older host pages
    if (typeof pts === 'number') { a.pts = Math.max(0, Math.min(max, Math.round(pts))); a.max = max; a.close = false; delete a.correct; }
    if (typeof bonus === 'number') a.bonus = bonus ? 1 : 0;
  }));
  socket.on('host:leaderboard', hostOnly(({ title }) => {
    closeQuestion();
    game.phase = 'leaderboard';
    game.boardTitle = String(title || '').slice(0, 120);
  }));
  socket.on('host:final', hostOnly(() => {
    closeQuestion();
    game.phase = 'final';
    game.boardTitle = 'Final results';
  }));
  socket.on('host:lobby', hostOnly(() => {
    closeQuestion();
    game.phase = 'lobby';
  }));
  socket.on('host:kick', hostOnly(({ playerId }) => {
    delete game.players[playerId];
    for (const k of Object.keys(game.answers)) delete game.answers[k][playerId];
    for (const s of io.sockets.sockets.values())
      if (s.data.playerId === playerId) { s.emit('kicked'); s.data.role = null; s.data.playerId = null; }
  }));
  socket.on('host:resetScores', hostOnly(() => {
    clearTimeout(timer);
    const players = game.players;
    game = freshGame();
    game.players = players;
  }));
  socket.on('host:unstick', hostOnly(() => {
    // Reload every guest and TV screen. They reconnect as themselves and get the current state.
    for (const s of io.sockets.sockets.values()) if (s.data.role !== 'host') s.emit('reload');
  }));
  socket.on('host:newGame', hostOnly(() => {
    clearTimeout(timer);
    game = freshGame();
    for (const s of io.sockets.sockets.values())
      if (s.data.role === 'player') { s.emit('kicked'); s.data.role = null; s.data.playerId = null; }
  }));
  const notInDemo = (what) => { if (socket.data.demo) throw new Error(`Demo mode: ${what} is turned off.`); };
  socket.on('host:saveQuestions', hostOnly(({ rounds: incoming, savedAt }) => {
    notInDemo('saving questions');
    const clean = cleanRounds(incoming);
    if (!clean || !clean.length) throw new Error('Need at least one round.');
    rounds = clean;
    questionsSavedAt = Number(savedAt) || Date.now();
    if (game.r >= rounds.length) { game.r = 0; game.q = -1; game.phase = 'lobby'; }
    try {
      fs.mkdirSync(path.dirname(SAVED_FILE), { recursive: true });
      fs.writeFileSync(SAVED_FILE, JSON.stringify({ savedAt: questionsSavedAt, rounds }, null, 2));
    } catch (_) {}
  }));
  socket.on('host:restore', hostOnly(({ snapshot }) => {
    notInDemo('restoring a game');
    // The server restarted mid-party: put the host's saved copy back.
    const g = snapshot && snapshot.game;
    if (!g || typeof g !== 'object' || typeof g.players !== 'object') throw new Error('Nothing to restore.');
    clearTimeout(timer);
    game = { ...freshGame(), ...g, phase: g.phase === 'question' ? 'closed' : g.phase };
  }));

  socket.on('disconnect', () => {
    const pid = socket.data.playerId;
    if (pid && socket.data.role === 'player') {
      online.set(pid, Math.max(0, (online.get(pid) || 1) - 1));
      broadcast();
    }
  });
});

server.listen(PORT, () => {
  const lan = lanAddresses()[0];
  console.log('');
  console.log('  DECK THE STOOPS: BROOKLYN HOLIDAY TRIVIA');
  console.log('  ------------------------------------');
  console.log(`  Your host page:   http://localhost:${PORT}/host`);
  console.log(`  Host PIN:         ${HOST_PIN}`);
  if (DEMO_PIN) console.log(`  Demo PIN:         ${DEMO_PIN} (can run a game, can't change questions)`);
  console.log(`  Guests join at:   ${lan ? `http://${lan}:${PORT}/` : '(connect this computer to Wi-Fi, then restart)'}`);
  console.log('  Keep this window open during the party. Close it to stop the game.');
  console.log('');
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.log(`\n  The game is already running in another window (port ${PORT} is busy). Use that one, or close it first.\n`);
  else console.log(e);
  process.exit(1);
});

module.exports = { autoMark, norm, parseAnswer, revealText, scoreAnswer, scoreBonus };
