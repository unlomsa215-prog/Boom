const http = require('http');
const crypto = require('crypto');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 10000;
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 15);
/* admin password: set ADMIN_PASS in Render > Environment to change it */
const ADMIN_PASS = process.env.ADMIN_PASS || crypto.randomBytes(6).toString('hex');
if (!process.env.ADMIN_PASS) console.log('[boom] ADMIN_PASS is not set; temporary admin password for this run:', ADMIN_PASS);
const ACC_FILE = process.env.ACC_FILE || path.join(process.env.DATA_DIR || __dirname, 'accounts.json');
const MAX_SAVE = 400 * 1024;        // max size of one saved progress blob
const CLAN_MAX = 20, TEAM_MAX = 6;

const rooms = new Map();            // room -> Set<ws>
const clients = new Map();          // uid -> ws
const accounts = new Map();         // nick(lower) -> {name, salt, hash, data, clan}
const clans = new Map();            // name(lower) -> {name, owner, members:[accKey]}
const teams = new Map();            // teamId -> {leader:uid, members:[uid]}
let duelQueue = [];                 // ws waiting for a 1v1

/* ---------- storage: {accounts, clans}; old files (accounts only) still load ---------- */
try {
  const raw = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8'));
  const accObj = raw && raw.accounts ? raw.accounts : raw;
  for (const [k, v] of Object.entries(accObj || {})) accounts.set(k, v);
  if (raw && raw.clans) for (const [k, v] of Object.entries(raw.clans)) clans.set(k, v);
} catch (e) {}
for (const a of accounts.values()) { a.friends = a.friends || []; a.reqIn = a.reqIn || []; a.playSec = a.playSec || 0; }
function writeAccountsNow() {
  try {
    const tmp = ACC_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ accounts: Object.fromEntries(accounts), clans: Object.fromEntries(clans) }));
    fs.renameSync(tmp, ACC_FILE);
  } catch (e) { console.error('[boom] save failed', e.message); }
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { writeAccountsNow(); process.exit(0); });
const buckets = new Map();
const muted = new Set(), banned = new Set();
function tooMany(name, key, max, windowMs) {
  const k = name + '|' + key, now = Date.now();
  let b = buckets.get(k);
  if (!b || now - b.t > windowMs) b = { t: now, n: 0 };
  b.n++; buckets.set(k, b);
  if (buckets.size > 5000) for (const [kk, bb] of buckets) if (now - bb.t > 3600000) buckets.delete(kk);
  return b.n > max;
}
function issueTok(a) {
  const tok = crypto.randomBytes(24).toString('hex');
  a.toks = (a.toks || []).slice(-4); a.toks.push(crypto.createHash('sha256').update(tok).digest('hex'));
  saveAccounts(); return tok;
}
function tokOk(a, tok) { const h = crypto.createHash('sha256').update(tok).digest('hex'); return (a.toks || []).includes(h); }
let saveTimer = null;
function saveAccounts() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeAccountsNow();
    } catch (e) {}
  }, 1500);
}
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
const NICK_RE = /^[A-Za-z0-9_Ѐ-ӿ]{3,16}$/;
const CLAN_RE = /^[A-Za-z0-9_Ѐ-ӿ]{2,16}$/;

const GAME_FILE = path.join(__dirname, 'index.html');
let gameCache = null;
function loadGame() {
  const st = fs.statSync(GAME_FILE);
  if (gameCache && gameCache.mtime === st.mtimeMs) return gameCache;
  const raw = fs.readFileSync(GAME_FILE);
  gameCache = { mtime: st.mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 6 }), etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"' };
  return gameCache;
}
function serveGame(req, res) {
  let g; try { g = loadGame(); } catch (e) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('index.html not found on server'); return; }
  const h = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', etag: g.etag, vary: 'accept-encoding' };
  if (req.headers['if-none-match'] === g.etag) { res.writeHead(304, h); res.end(); return; }
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { h['content-encoding'] = 'gzip'; res.writeHead(200, h); res.end(g.gz); }
  else { res.writeHead(200, h); res.end(g.raw); }
}
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    serveGame(req, res);
  } else if (url === '/health' || url === '/status') {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, service: 'Boom Survival relay', rooms: rooms.size, players: clients.size, maxPlayers: MAX_PLAYERS }));
  } else if (url === '/api/pay-credit' && req.method === 'POST') {
    /* платёжный вебхук: header x-pay-secret = PAY_SECRET, body {"acc":"ник" | "email":"...", "coins":100} */
    let body = ''; req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      const sec = process.env.PAY_SECRET || '';
      if (!sec || req.headers['x-pay-secret'] !== sec) { res.writeHead(403); res.end('forbidden'); return; }
      try {
        const j = JSON.parse(body), coins = Math.max(0, Math.min(100000, Math.floor(+j.coins || 0)));
        const key = [...accounts.keys()].find(k => (j.acc && k === String(j.acc).toLowerCase()) || (j.email && accounts.get(k).email === String(j.email)));
        if (!key || !coins) { res.writeHead(404); res.end('no account'); return; }
        const a = accounts.get(key); a.coins = (a.coins || 0) + coins; saveAccounts();
        for (const c of clients.values()) if (c.acc === key) { wallet(c); pm(c, true, '+' + coins + ' монет, спасибо за поддержку!'); }
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end('bad'); }
    });
  } else { res.writeHead(404); res.end('Not found'); }
});
const wss = new WebSocket.Server({ server, maxPayload: 1024 * 1024 });

function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function roomPlayers(room) { return [...(rooms.get(room) || [])].filter(c => c.readyState === WebSocket.OPEN); }
function broadcast(room, obj, except = null) { for (const c of roomPlayers(room)) if (c !== except) send(c, obj); }
const GCID = process.env.GOOGLE_CLIENT_ID || '';
const BAN_FILE = path.join(process.env.DATA_DIR || __dirname, 'bans.json'), PROMO_FILE = path.join(process.env.DATA_DIR || __dirname, 'promos.json');
const bans = new Set(), promos = {};
try { JSON.parse(fs.readFileSync(BAN_FILE, 'utf8')).forEach(k => bans.add(k)); } catch (e) {}
try { Object.assign(promos, JSON.parse(fs.readFileSync(PROMO_FILE, 'utf8'))); } catch (e) {}
const saveBans = () => { try { fs.writeFileSync(BAN_FILE, JSON.stringify([...bans])); } catch (e) {} };
const savePromos = () => { try { fs.writeFileSync(PROMO_FILE, JSON.stringify(promos)); } catch (e) {} };
const isBanned = ws => bans.has('ip:' + ws.ip) || (ws.acc && bans.has('acc:' + ws.acc)) || (ws.hw && bans.has('hw:' + ws.hw));
function banWs(tg, by) { for (const k of [tg.acc && 'acc:' + tg.acc, tg.hw && 'hw:' + tg.hw, 'ip:' + tg.ip]) if (k && (by === 'all' || k.startsWith(by + ':'))) bans.add(k); saveBans(); send(tg, { t: 'banned' }); tg.close(); }
const PREM_AV = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
const acct = ws => ws.acc ? accounts.get(ws.acc) : null;
const pm = (ws, ok, msg) => send(ws, { t: 'promo', ok, msg });
function wallet(ws) { const a = acct(ws); ws.col = a && a.vip ? a.color || '' : ''; send(ws, { t: 'wallet', acc: !!a, coins: a ? a.coins || 0 : 0, vip: !!(a && a.vip), color: a && a.color || '#ffffff', avatar: a && a.avatar || '', email: a && a.email || '' }); }
function verifyGoogle(cred) { return new Promise(res => { https.get('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(cred), r => { let s = ''; r.on('data', d => s += d); r.on('end', () => { try { const j = JSON.parse(s); res(j.aud === GCID && String(j.email_verified) === 'true' ? j : null); } catch (e) { res(null); } }); }).on('error', () => res(null)); }); }
function acFlag(ws, pts, why) { const n = Date.now(); ws.acS = (ws.acS || 0) * Math.max(0, 1 - (n - (ws.acT || n)) / 60000) + pts; ws.acT = n; console.log('[AC]', ws.name, why, ws.acS.toFixed(1)); if (ws.acS >= 10 && !ws.admin) { ws.acK = (ws.acK || 0) + 1; ws.acS = 0; if (ws.acK >= 3) banWs(ws, 'all'); else ws.close(); } }

function roster(room) { return roomPlayers(room).map(c => ({ id: c.uid, name: c.name, position: c.position, hp: c.hp, w: c.wpn || '', k: c.skin || 'winter' })); }
function validPos(p) { return Array.isArray(p) && p.length === 3 && p.every(v => Number.isFinite(v)); }

function leaveRoom(ws) {
  const r = ws.room; if (!r) return;
  const set = rooms.get(r); if (set) { set.delete(ws); if (!set.size) rooms.delete(r); }
  ws.room = null;
  if (r.startsWith('duel')) {
    // the other duelist wins by forfeit when one side leaves
    const rest = [...(rooms.get(r) || [])];
    rooms.delete(r);
    for (const c of rest) {
      c.room = null;
      if (c.readyState !== WebSocket.OPEN) continue;
      send(c, { t: 'duel_over', forfeit: true, winner: c.uid });
      joinRoom(c, 'main');
      send(c, { t: 'joined', room: 'main', id: c.uid, players: roster('main') });
      broadcast('main', { t: 'roster', players: roster('main') });
    }
    return;
  }
  broadcast(r, { t: 'leave', id: ws.uid });
  broadcast(r, { t: 'roster', players: roster(r) });
}
function joinRoom(ws, room) {
  const set = rooms.get(room) || new Set();
  set.add(ws); rooms.set(room, set); ws.room = room; ws.position = null;
}
/* ---------- friends ---------- */
function friendsState(key) {
  const a = accounts.get(key);
  const online = new Set([...clients.values()].map(c => c.acc).filter(Boolean));
  return {
    t: 'friends',
    friends: a.friends.filter(k => accounts.has(k)).map(k => ({ name: accounts.get(k).name, online: online.has(k) })),
    incoming: a.reqIn.filter(k => accounts.has(k)).map(k => accounts.get(k).name),
  };
}
function notifyAcc(key, obj) { for (const c of clients.values()) if (c.acc === key) send(c, obj); }
function notifyFriendsOf(key) {
  const a = accounts.get(key); if (!a) return;
  for (const k of a.friends) if (accounts.has(k)) notifyAcc(k, friendsState(k));
}

function remove(ws) {
  if (ws.acc) setTimeout(() => notifyFriendsOf(ws.acc), 0);
  if (ws.inQueue) duelQueue = duelQueue.filter(c => c !== ws);
  leaveTeam(ws, true);
  leaveRoom(ws);
  clients.delete(ws.uid);
}

/* ---------- clans ---------- */
function clanInfo(key) {
  const c = clans.get(key); if (!c) return null;
  return {
    name: c.name,
    owner: (accounts.get(c.owner) || {}).name || '?',
    members: c.members.map(k => (accounts.get(k) || {}).name || k),
  };
}
function clanOp(ws, m) {
  if (!ws.acc) return { ok: false, message: 'Сначала войдите в аккаунт' };
  const a = accounts.get(ws.acc);
  const name = String(m.name || '').trim();
  const key = name.toLowerCase();
  if (m.op === 'create') {
    if (a.clan) return { ok: false, message: 'Вы уже в клане' };
    if (!CLAN_RE.test(name)) return { ok: false, message: 'Клан: 2–16 символов' };
    if (clans.has(key)) return { ok: false, message: 'Клан с таким именем уже есть' };
    clans.set(key, { name, owner: ws.acc, members: [ws.acc] });
    a.clan = key; saveAccounts();
    return { ok: true };
  }
  if (m.op === 'join') {
    if (a.clan) return { ok: false, message: 'Вы уже в клане' };
    const c = clans.get(name.toLowerCase());
    if (!c) return { ok: false, message: 'Клан не найден' };
    if (c.members.length >= CLAN_MAX) return { ok: false, message: 'Клан полон' };
    c.members.push(ws.acc); a.clan = name.toLowerCase(); saveAccounts();
    return { ok: true };
  }
  if (m.op === 'leave') {
    if (!a.clan) return { ok: false, message: 'Вы не в клане' };
    leaveClan(ws.acc); return { ok: true };
  }
  if (m.op === 'kick') {
    if (!a.clan) return { ok: false, message: 'Вы не в клане' };
    const c = clans.get(a.clan);
    if (c.owner !== ws.acc) return { ok: false, message: 'Выгонять может только глава клана' };
    const target = String(m.nick || '').toLowerCase();
    const tKey = c.members.find(k => k === target);
    if (!tKey || tKey === ws.acc) return { ok: false, message: 'Такого игрока нет в клане' };
    c.members = c.members.filter(k => k !== tKey);
    if (accounts.has(tKey)) accounts.get(tKey).clan = null;
    saveAccounts(); return { ok: true };
  }
  return { ok: false, message: 'Неизвестная команда' };
}
function leaveClan(accKey) {
  const a = accounts.get(accKey); if (!a || !a.clan) return;
  const key = a.clan, c = clans.get(key);
  a.clan = null;
  if (c) {
    c.members = c.members.filter(k => k !== accKey);
    if (!c.members.length) clans.delete(key);
    else if (c.owner === accKey) c.owner = c.members[0];
  }
  saveAccounts();
}

/* ---------- teams (party for the current session) ---------- */
function teamMembers(id) {
  const t = teams.get(id); if (!t) return [];
  return t.members.map(uid => clients.get(uid)).filter(Boolean);
}
function sendTeam(id) {
  const t = teams.get(id); if (!t) return;
  const list = t.members.map(uid => ({ uid, name: (clients.get(uid) || {}).name || '?' }));
  for (const c of teamMembers(id)) send(c, { t: 'team', id, leader: t.leader, members: list });
}
function leaveTeam(ws, gone = false) {
  const id = ws.team; if (!id) return;
  const t = teams.get(id); ws.team = null;
  if (!t) return;
  t.members = t.members.filter(u => u !== ws.uid);
  if (!t.members.length) { teams.delete(id); return; }
  if (t.leader === ws.uid) t.leader = t.members[0];
  if (!gone) send(ws, { t: 'team', id: null, members: [] });
  sendTeam(id);
}

wss.on('connection', (ws, req) => {
  ws.ip = String((req && req.headers['x-forwarded-for']) || (req && req.socket && req.socket.remoteAddress) || '').split(',')[0].trim(); ws.msgN = 0; ws.msgT = Date.now();
  if (bans.has('ip:' + ws.ip)) { send(ws, { t: 'banned' }); ws.close(); return; }
  ws.uid = Math.random().toString(36).slice(2, 10); ws.admin = false; ws.room = null; ws.name = 'Player';
  ws.position = null; ws.hp = 100; ws.acc = null; ws.team = null; ws.inQueue = false;
  send(ws, { t: 'hello', id: ws.uid, maxPlayers: MAX_PLAYERS });
  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    const nowM = Date.now(); if (nowM - ws.msgT > 1000) { ws.msgT = nowM; ws.msgN = 0; } if (++ws.msgN > 150) return;
    if (m.t === 'hw') ws.hw = String(m.h || '').slice(0, 64);
    if (isBanned(ws)) { send(ws, { t: 'banned' }); ws.close(); return; }
    if (m.t === 'hw') return;
    if (m.t === 'ac') { acFlag(ws, 3, String(m.c || '').slice(0, 20)); return; }
    if (m.t === 'wallet') return wallet(ws);
    if (m.t === 'google') {
      if (!GCID || tooMany('goog', ws.ip, 10, 600000)) return send(ws, { t: 'google', ok: false, message: 'Google недоступен' });
      verifyGoogle(String(m.cred || '')).then(j => {
        if (!j) return send(ws, { t: 'google', ok: false, message: 'Google: неверный токен' });
        let key = [...accounts.keys()].find(k => accounts.get(k).gid === j.sub);
        if (!key && acct(ws)) key = ws.acc;
        if (!key) {
          let base = j.email.split('@')[0].replace(/[^A-Za-z0-9_]/g, '').slice(0, 12); if (base.length < 3) base = 'Player';
          let nm = base, i = 1; while (accounts.has(nm.toLowerCase())) nm = base + (i++);
          const salt = crypto.randomBytes(16).toString('hex');
          accounts.set(nm.toLowerCase(), { name: nm, salt, hash: hashPass(crypto.randomBytes(12).toString('hex'), salt), data: null, clan: null, friends: [], reqIn: [], playSec: 0 }); key = nm.toLowerCase();
        }
        const a = accounts.get(key); if (bans.has('acc:' + key)) return send(ws, { t: 'banned' });
        a.gid = j.sub; a.email = j.email; let bonus = 0;
        if (!a.gBonus) { a.gBonus = true; a.coins = (a.coins || 0) + 1500; bonus = 1500; }
        ws.acc = key; saveAccounts();
        send(ws, { t: 'auth', ok: true, name: a.name, data: a.data || null, clan: a.clan ? clanInfo(a.clan) : null, playSec: a.playSec || 0, tok: issueTok(a) });
        wallet(ws); if (bonus) pm(ws, true, '+1500 монет за привязку Google');
      }); return;
    }
    if (m.t === 'shop_buy') { const a = acct(ws); if (!a) return pm(ws, false, 'Войдите в аккаунт');
      if (m.item === 'vip') { if (a.vip) pm(ws, false, 'VIP уже куплен'); else if ((a.coins || 0) < 1000) pm(ws, false, 'Нужно 1000 монет'); else { a.coins -= 1000; a.vip = true; saveAccounts(); pm(ws, true, 'VIP куплен!'); } }
      return wallet(ws); }
    if (m.t === 'vip_set') { const a = acct(ws); if (!a || !a.vip) return; if (/^#[0-9a-fA-F]{6}$/.test(m.color)) a.color = m.color; if (PREM_AV.includes(m.avatar)) a.avatar = m.avatar; saveAccounts(); return wallet(ws); }
    if (m.t === 'promo_use') { const a = acct(ws); if (!a) return pm(ws, false, 'Войдите в аккаунт'); if (tooMany('promo', ws.ip, 10, 600000)) return pm(ws, false, 'Слишком часто');
      const c = String(m.code || '').trim().toUpperCase().slice(0, 24), p = promos[c]; a.promos = a.promos || [];
      if (!p) return pm(ws, false, 'Неверный промокод'); if (a.promos.includes(c)) return pm(ws, false, 'Уже использован'); if (p.used >= p.limit) return pm(ws, false, 'Лимит активаций исчерпан');
      p.used++; a.promos.push(c); a.coins = (a.coins || 0) + p.coins; saveAccounts(); savePromos(); pm(ws, true, '+' + p.coins + ' монет'); return wallet(ws); }
    if (m.t === 'promo_add' || m.t === 'promo_del') { if (!ws.admin) return; const c = String(m.code || '').trim().toUpperCase().slice(0, 24); if (!c) return;
      if (m.t === 'promo_del') delete promos[c]; else promos[c] = { limit: Math.max(1, Math.min(1e6, +m.limit || 1)), coins: Math.max(1, Math.min(1e6, +m.coins || 0)), used: (promos[c] || {}).used || 0 };
      savePromos(); return pm(ws, true, 'Промокод ' + c + (m.t === 'promo_del' ? ' удалён' : ' сохранён')); }
    if (m.t === 'admin') { if (tooMany('adm', ws.ip, 5, 60000)) { send(ws, { t: 'admin', ok: false }); return; } ws.admin = String(m.pass || '') === ADMIN_PASS; send(ws, { t: 'admin', ok: ws.admin }); return; }

    if (m.t === 'resume') {
      const name = String(m.name || '').trim(), tok = String(m.tok || '');
      if (tooMany('resume', ws.ip, 40, 600000)) { send(ws, { t: 'auth', ok: false, message: 'Слишком много попыток, подождите' }); return; }
      const key = name.toLowerCase(), a = accounts.get(key);
      if (!a || !a.gid || !tok || !tokOk(a, tok)) { send(ws, { t: 'auth', ok: false, message: 'Войдите через Google' }); return; }
      if (bans.has('acc:' + key)) { send(ws, { t: 'banned' }); ws.close(); return; }
      ws.acc = key;
      send(ws, { t: 'auth', ok: true, name: a.name, data: a.data || null, clan: a.clan ? clanInfo(a.clan) : null, playSec: a.playSec || 0, tok: issueTok(a) }); wallet(ws); return;
    }

    if (m.t === 'save') {
      if (!ws.acc) return;
      if (!m.data || typeof m.data !== 'object') return;
      const txt = JSON.stringify(m.data);
      if (txt.length > MAX_SAVE) { send(ws, { t: 'notice', message: 'Сохранение слишком большое, не сохранено' }); return; }
      accounts.get(ws.acc).data = JSON.parse(txt); saveAccounts(); return;
    }
    if (m.t === 'friends') {
      if (!ws.acc) return;
      const me = accounts.get(ws.acc);
      const key = String(m.nick || '').trim().toLowerCase();
      const other = accounts.get(key);
      const note = (message) => send(ws, { t: 'notice', message });
      if (m.op === 'add') {
        if (!other) return note('Игрок не найден');
        if (key === ws.acc) return note('Нельзя добавить себя');
        if (me.friends.includes(key)) return note('Уже в друзьях');
        if (!other.reqIn.includes(ws.acc)) other.reqIn.push(ws.acc);
        saveAccounts();
        notifyAcc(key, friendsState(key));
        notifyAcc(key, { t: 'notice', message: me.name + ' хочет добавить вас в друзья' });
        return note('Заявка отправлена: ' + other.name);
      }
      if (m.op === 'accept') {
        if (!other || !me.reqIn.includes(key)) return note('Заявка не найдена');
        me.reqIn = me.reqIn.filter(k => k !== key);
        if (!me.friends.includes(key)) me.friends.push(key);
        if (!other.friends.includes(ws.acc)) other.friends.push(ws.acc);
        saveAccounts();
        send(ws, friendsState(ws.acc));
        notifyAcc(key, friendsState(key));
        return;
      }
      if (m.op === 'decline') {
        me.reqIn = me.reqIn.filter(k => k !== key);
        saveAccounts(); return send(ws, friendsState(ws.acc));
      }
      if (m.op === 'remove') {
        me.friends = me.friends.filter(k => k !== key);
        if (other) other.friends = other.friends.filter(k => k !== ws.acc);
        saveAccounts();
        send(ws, friendsState(ws.acc));
        if (other) notifyAcc(key, friendsState(key));
        return;
      }
      if (m.op === 'get') return send(ws, friendsState(ws.acc));
      return;
    }
    if (m.t === 'clans_list') {
      const list = [...clans.values()]
        .map(c => ({ name: c.name, members: c.members.length, owner: (accounts.get(c.owner) || {}).name || '?' }))
        .sort((x, y) => y.members - x.members).slice(0, 50);
      return send(ws, { t: 'clans_list', clans: list });
    }
    if (m.t === 'stats') {
      // time in game, sent by the client every ~15 s; capped so one message cannot add much
      if (!ws.acc) return;
      const a = accounts.get(ws.acc);
      const add = Math.max(0, Math.min(30, Number(m.add) || 0));
      a.playSec = (a.playSec || 0) + add;
      saveAccounts(); return;
    }
    if (m.t === 'clan') {
      const r = clanOp(ws, m);
      send(ws, { t: 'clan', op: m.op, ok: r.ok, message: r.message || '', info: ws.acc && accounts.get(ws.acc).clan ? clanInfo(accounts.get(ws.acc).clan) : null });
      return;
    }

    if (m.t === 'join') {
      const room = String(m.room || 'main').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'main';
      if (room.startsWith('duel') || ws.inQueue) return;
      if (ws.room) leaveRoom(ws);
      const set = rooms.get(room) || new Set();
      if (set.size >= MAX_PLAYERS) { send(ws, { t: 'error', code: 'room_full', message: 'Room is full (15 players max)' }); return; }
      if (ws.acc) ws.name = accounts.get(ws.acc).name;
      else {
        let nm = String(m.name || 'Guest').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 14) || 'Guest';
        const taken = n => accounts.has(n.toLowerCase()) || [...clients.values()].some(c => c !== ws && c.name.toLowerCase() === n.toLowerCase());
        while (taken(nm)) nm = nm.slice(0, 12) + Math.floor(100 + Math.random() * 900);
        ws.name = nm;
      }
      clients.set(ws.uid, ws); joinRoom(ws, room);
      send(ws, { t: 'joined', room, id: ws.uid, players: roster(room) });
      broadcast(room, { t: 'join', player: { id: ws.uid, name: ws.name, position: ws.position, hp: ws.hp } }, ws);
      broadcast(room, { t: 'roster', players: roster(room) });
      return;
    }
    if (m.t === 'report') { if (!tooMany('rep', ws.ip, 5, 600000)) console.log('[report]', ws.name, '->', String(m.name || '').slice(0, 20), String(m.why || '').slice(0, 100)); return; }
    if (m.t === 'mod') {
      if (!ws.admin) return;
      const nm = String(m.name || '').toLowerCase(), tg = [...clients.values()].find(c => c.name.toLowerCase() === nm);
      console.log('[admin]', ws.name, m.op, nm);
      if (m.op === 'mute') muted.add(nm); else if (m.op === 'unmute') muted.delete(nm);
      else if (tg && m.op === 'kick') tg.close();
      else if (tg && m.op === 'ban') banWs(tg, ['acc', 'hw', 'ip', 'all'].includes(m.by) ? m.by : 'all');
      else if (m.op === 'unban') { bans.delete(String(m.key || '')); saveBans(); }
      send(ws, { t: 'notice', message: 'Готово: ' + m.op + ' ' + nm }); return;
    }
    if (m.t === 'players') {
      const list = [...clients.values()].filter(c => c.room).map(c => ({ name: c.name, playSec: c.acc && accounts.get(c.acc) ? (accounts.get(c.acc).playSec || 0) : 0, room: c.room.startsWith('duel') ? 'duel' : 'main' })).slice(0, 100);
      send(ws, { t: 'players_list', list }); return;
    }
    if (!ws.room) return;

    if (m.t === 'player') {
      const nP = Date.now(); if (nP - (ws.lastP || 0) < 40) return; const dtP = Math.min(2, (nP - (ws.lastP || nP - 100)) / 1000); ws.lastP = nP;
      if (validPos(m.p)) {
        const np = m.p.map(v => Math.max(-100000, Math.min(100000, v)));
        const pr = ws.position, free = !pr || ws.hp <= 0 || (ws.tpGrace || 0) > nP || ws.admin;
        if (free || Math.hypot(np[0] - pr[0], np[2] - pr[2]) <= 25 + 45 * dtP) { ws.position = np; ws.strikes = 0; } else { acFlag(ws, 1, 'speed'); if ((ws.strikes = (ws.strikes || 0) + 1) > 6) { ws.position = np; ws.strikes = 0; } }
      }
      if (Number.isFinite(m.h)) { const nh = Math.max(0, Math.min(100, m.h)); ws.hp = (ws.hp > 0 && nh - ws.hp > 40 * dtP + 5) ? Math.min(100, ws.hp + 40 * dtP + 5) : nh; }
      if (typeof m.w === 'string') ws.wpn = m.w.slice(0, 8);
      if (typeof m.k === 'string') ws.skin = m.k.slice(0, 12);
      if (Number.isFinite(m.y)) ws.yaw = Math.max(-100, Math.min(100, m.y));
      if (Number.isFinite(m.q)) ws.pit = Math.max(-1.6, Math.min(1.6, m.q));
      broadcast(ws.room, { t: 'player', id: ws.uid, n: ws.name, p: ws.position, h: ws.hp, w: ws.wpn || '', k: ws.skin || 'winter', y: ws.yaw || 0, q: ws.pit || 0 }, ws);
    } else if (m.t === 'voice') {
      if (typeof m.d !== 'string' || m.d.length > 16000) return;
      const nowV = Date.now(); if (nowV - (ws.lastVoice || 0) < 20) return; ws.lastVoice = nowV;
      const p0 = ws.position || [0, 0, 0];
      for (const c of roomPlayers(ws.room)) {
        if (c === ws) continue;
        const p1 = c.position || [0, 0, 0];
        if (Math.hypot(p1[0] - p0[0], p1[2] - p0[2]) > 80) continue;
        send(c, { t: 'voice', id: ws.uid, d: m.d });
      }
    } else if (m.t === 'chat') {
      if (muted.has(ws.name.toLowerCase())) { send(ws, { t: 'notice', message: 'Вы заглушены' }); return; }
      const nC = Date.now(); if (nC - (ws.lastChat || 0) < 700) return; ws.lastChat = nC;
      const msg = String(m.m || '').slice(0, 120); if (msg) broadcast(ws.room, { t: 'chat', id: ws.uid, n: ws.name, m: msg, col: ws.col || '' });
    } else if (m.t === 'tp') {
      // admin only: teleport one player (or everyone) to the given point
      if (!ws.admin) return;
      if (!validPos(m.p)) return;
      const pt = m.p.map(v => Math.max(-100000, Math.min(100000, v)));
      for (const c of roomPlayers(ws.room)) {
        if (c === ws) continue;
        if (m.to === 'all' || c.uid === String(m.to)) { c.tpGrace = Date.now() + 4000; console.log('[admin]', ws.name, 'tp', c.name); send(c, { t: 'tp', p: pt, from: ws.uid }); }
      }
    } else if (m.t === 'give') {
      if (!ws.admin) return;
      // Relay admin command only; the game client must still enforce who can use it.
      broadcast(ws.room, { t: 'give', from: ws.uid, to: m.to, item: String(m.item || '').slice(0, 48), n: Math.max(1, Math.min(5000, Number(m.n) || 1)) });

    /* ----- teams ----- */
    } else if (m.t === 'team_invite') {
      const target = String(m.to || '').toLowerCase();
      const other = [...clients.values()].find(c => c !== ws && c.name.toLowerCase() === target && c.room && !c.room.startsWith('duel'));
      if (!other) { send(ws, { t: 'notice', message: 'Игрок не найден на сервере' }); return; }
      if (other.team) { send(ws, { t: 'notice', message: 'Игрок уже в команде' }); return; }
      if (!ws.team) { ws.team = 't' + ws.uid; teams.set(ws.team, { leader: ws.uid, members: [ws.uid] }); }
      const t = teams.get(ws.team);
      if (t.leader !== ws.uid) { send(ws, { t: 'notice', message: 'Приглашать может только глава команды' }); return; }
      if (t.members.length >= TEAM_MAX) { send(ws, { t: 'notice', message: 'Команда полная' }); return; }
      send(other, { t: 'team_invite', from: ws.name, team: ws.team });
      send(ws, { t: 'notice', message: 'Приглашение отправлено: ' + other.name });
    } else if (m.t === 'team_accept') {
      const t = teams.get(String(m.team || ''));
      if (!t || ws.team || t.members.length >= TEAM_MAX) return;
      t.members.push(ws.uid); ws.team = String(m.team);
      sendTeam(ws.team);
    } else if (m.t === 'team_kick') {
      if (!ws.team) return;
      const t = teams.get(ws.team);
      if (!t || t.leader !== ws.uid) return;
      const target = clients.get(String(m.uid || ''));
      if (!target || target === ws || target.team !== ws.team) return;
      t.members = t.members.filter(u => u !== target.uid); target.team = null;
      send(target, { t: 'team', id: null, members: [] });
      sendTeam(ws.team);
    } else if (m.t === 'team_leave') {
      leaveTeam(ws);
    } else if (m.t === 'tchat') {
      const msg = String(m.m || '').slice(0, 120);
      if (!ws.team || !msg) return;
      for (const c of teamMembers(ws.team)) send(c, { t: 'tchat', n: ws.name, m: msg });

    /* ----- 1v1 duels ----- */
    } else if (m.t === 'duel_queue') {
      if (ws.inQueue || !ws.acc) { if (!ws.acc) send(ws, { t: 'notice', message: 'Дуэли только для аккаунтов' }); return; }
      ws.inQueue = true; duelQueue.push(ws);
      send(ws, { t: 'duel_queue', ok: true });
      const other = duelQueue.find(c => c !== ws && c.readyState === WebSocket.OPEN);
      if (other) {
        duelQueue = duelQueue.filter(c => c !== ws && c !== other);
        ws.inQueue = false; other.inQueue = false;
        const id = 'duel' + crypto.randomBytes(6).toString('hex');
        leaveRoom(ws); leaveRoom(other);
        joinRoom(ws, id); joinRoom(other, id);
        send(ws, { t: 'duel_start', room: id, opp: { id: other.uid, name: other.name } });
        send(other, { t: 'duel_start', room: id, opp: { id: ws.uid, name: ws.name } });
      }
    } else if (m.t === 'duel_leave') {
      ws.inQueue = false; duelQueue = duelQueue.filter(c => c !== ws);
      send(ws, { t: 'duel_queue', ok: false });
    } else if (m.t === 'duel_hit') {
      if (!ws.room || !ws.room.startsWith('duel')) return;
      const nH = Date.now(); if (nH - (ws.lastHit || 0) < 50) return; ws.lastHit = nH;
      const dmg = Math.max(0, Math.min(120, Number(m.dmg) || 0)); ws.dBud = Math.max(0, (ws.dBud || 0) - (nH - (ws.dT || nH)) * .25) + dmg; ws.dT = nH; if (ws.dBud > 400) { acFlag(ws, 4, 'dmg'); return; }
      for (const c of roomPlayers(ws.room)) if (c !== ws && c.uid === String(m.to)) send(c, { t: 'hit', dmg, from: ws.uid, n: ws.name });
    } else if (m.t === 'duel_end') {
      // either duelist reports the result; both go back to the main room
      if (!ws.room || !ws.room.startsWith('duel')) return;
      const id = ws.room;
      const members = [...(rooms.get(id) || [])];
      let wn = '', ln = '';
      const winner = String(m.winner || '');
      if (winner === ws.uid || !members.some(c => c.uid === winner)) return; // only the loser may report the result
      for (const c of members) { c.room = null; }
      rooms.delete(id);
      for (const c of members) {
        send(c, { t: 'duel_over', winner, forfeit: false });
        if (c.uid === winner) wn = c.name; else ln = c.name;
        joinRoom(c, 'main');
        send(c, { t: 'joined', room: 'main', id: c.uid, players: roster('main') });
        broadcast('main', { t: 'roster', players: roster('main') });
      }
      if (wn && ln) broadcast('main', { t: 'kill', a: wn, b: ln });
    }
  });
  ws.on('close', () => remove(ws));
  ws.on('error', () => remove(ws));
});
setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 25000);
wss.on('connection', ws => { ws.isAlive = true; ws.on('pong', () => ws.isAlive = true); });
server.listen(PORT, '0.0.0.0', () => console.log(`Boom Survival relay listening on ${PORT} | max ${MAX_PLAYERS}`));
