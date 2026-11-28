const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 10000;
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 15);
/* admin password: set ADMIN_PASS in Render > Environment to change it */
const ADMIN_PASS = process.env.ADMIN_PASS || 'Ads12';
const ACC_FILE = process.env.ACC_FILE || 'accounts.json';
const MAX_SAVE = 400 * 1024;        // max size of one saved progress blob
const CLAN_MAX = 20, TEAM_MAX = 6;

const rooms = new Map();            // room -> Set<ws>
const clients = new Map();          // uid -> ws
const accounts = new Map();         // nick(lower) -> {name, salt, hash, data, clan}
const clans = new Map();            // name(lower) -> {name, owner, members:[accKey]}
const teams = new Map();            // teamId -> {leader:uid, members:[uid]}
const WORLD_FILE = process.env.WORLD_FILE || 'world-builds.json';
const worldBuilds = new Map();
try { const saved = JSON.parse(fs.readFileSync(WORLD_FILE, 'utf8')); for (const b of (Array.isArray(saved) ? saved : [])) if (b && typeof b.id === 'string') worldBuilds.set(b.id, b); } catch (e) {}
let worldSaveTimer = null;
function saveWorldBuilds() {
  if (worldSaveTimer) return;
  worldSaveTimer = setTimeout(() => { worldSaveTimer = null; try { fs.writeFileSync(WORLD_FILE, JSON.stringify([...worldBuilds.values()])); } catch (e) { console.error('World save failed:', e.message); } }, 500);
}
let duelQueue = [];                 // ws waiting for a 1v1

/* ---------- storage: {accounts, clans}; old files (accounts only) still load ---------- */
try {
  const raw = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8'));
  const accObj = raw && raw.accounts ? raw.accounts : raw;
  for (const [k, v] of Object.entries(accObj || {})) accounts.set(k, v);
  if (raw && raw.clans) for (const [k, v] of Object.entries(raw.clans)) clans.set(k, v);
} catch (e) {}
for (const a of accounts.values()) { a.friends = a.friends || []; a.reqIn = a.reqIn || []; a.playSec = a.playSec || 0; }
let saveTimer = null;
function saveAccounts() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(ACC_FILE, JSON.stringify({ accounts: Object.fromEntries(accounts), clans: Object.fromEntries(clans) }));
    } catch (e) {}
  }, 1500);
}
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
const NICK_RE = /^[A-Za-z0-9_Ѐ-ӿ]{3,16}$/;
const CLAN_RE = /^[A-Za-z0-9_Ѐ-ӿ]{2,16}$/;

const GAME_FILE = path.join(__dirname, 'index.html');
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(GAME_FILE, (err, data) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('index.html not found on server'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(data);
    });
  } else if (url === '/health' || url === '/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'Boom Survival relay', rooms: rooms.size, players: clients.size, maxPlayers: MAX_PLAYERS }));
  } else { res.writeHead(404); res.end('Not found'); }
});
const wss = new WebSocket.Server({ server, maxPayload: 1024 * 1024 });

function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function roomPlayers(room) { return [...(rooms.get(room) || [])].filter(c => c.readyState === WebSocket.OPEN); }
function broadcast(room, obj, except = null) { for (const c of roomPlayers(room)) if (c !== except) send(c, obj); }
function roster(room) { return roomPlayers(room).map(c => ({ id: c.uid, name: c.name, position: c.position, hp: c.hp })); }
function validPos(p) { return Array.isArray(p) && p.length === 3 && p.every(v => Number.isFinite(v)); }

function leaveRoom(ws) {
  const r = ws.room; if (!r) return;
  const set = rooms.get(r); if (set) { set.delete(ws); if (!set.size) rooms.delete(r); }
  ws.room = null;
  if (r.startsWith('duel')) {
    // the other duelist wins by forfeit when one side leaves
    for (const c of roomPlayers(r)) send(c, { t: 'duel_over', forfeit: true, winner: c.uid });
    for (const c of [...(rooms.get(r) || [])]) { c.room = null; }
    rooms.delete(r);
    return;
  }
  broadcast(r, { t: 'leave', id: ws.uid });
  broadcast(r, { t: 'roster', players: roster(r) });
}
function joinRoom(ws, room) {
  const set = rooms.get(room) || new Set();
  set.add(ws); rooms.set(room, set); ws.room = room;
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

wss.on('connection', (ws) => {
  ws.uid = Math.random().toString(36).slice(2, 10); ws.admin = false; ws.room = null; ws.name = 'Player';
  ws.position = null; ws.hp = 100; ws.acc = null; ws.team = null; ws.inQueue = false;
  send(ws, { t: 'hello', id: ws.uid, maxPlayers: MAX_PLAYERS });
  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'admin') { ws.admin = String(m.pass || '') === ADMIN_PASS; send(ws, { t: 'admin', ok: ws.admin }); return; }

    if (m.t === 'register' || m.t === 'login') {
      const name = String(m.name || '').trim(), pass = String(m.pass || '');
      if (!NICK_RE.test(name) || pass.length < 4 || pass.length > 64) { send(ws, { t: 'auth', ok: false, message: 'Ник 3–16 символов, пароль от 4 символов' }); return; }
      const key = name.toLowerCase();
      if (m.t === 'register') {
        if (accounts.has(key)) { send(ws, { t: 'auth', ok: false, message: 'Ник занят' }); return; }
        const salt = crypto.randomBytes(16).toString('hex');
        accounts.set(key, { name, salt, hash: hashPass(pass, salt), data: null, clan: null, friends: [], reqIn: [], playSec: 0 }); saveAccounts();
        ws.acc = key;
        send(ws, { t: 'auth', ok: true, name, data: null, clan: null, playSec: 0 }); return;
      }
      const a = accounts.get(key);
      if (!a || hashPass(pass, a.salt) !== a.hash) { send(ws, { t: 'auth', ok: false, message: 'Неверный ник или пароль' }); return; }
      ws.acc = key;
      send(ws, { t: 'auth', ok: true, name: a.name, data: a.data || null, clan: a.clan ? clanInfo(a.clan) : null, playSec: a.playSec || 0 }); return;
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
      ws.name = String(m.name || 'Guest').replace(/[<>]/g, '').slice(0, 18);
      clients.set(ws.uid, ws); joinRoom(ws, room);
      send(ws, { t: 'joined', room, id: ws.uid, players: roster(room) });
      if (room === 'main') send(ws, { t: 'world_builds', builds: [...worldBuilds.values()] });
      broadcast(room, { t: 'join', player: { id: ws.uid, name: ws.name, position: ws.position, hp: ws.hp } }, ws);
      broadcast(room, { t: 'roster', players: roster(room) });
      return;
    }
    if (!ws.room) return;

    if (m.t === 'build_add') {
      const b = m.build || {};
      const id = String(b.id || '').slice(0, 64), type = String(b.type || '');
      const tier = Math.max(0, Math.min(2, Number(b.tier) || 0));
      const x = Number(b.x), z = Number(b.z), rot = Number(b.rot), hp = Number(b.hp);
      if (!id || !['wall','door','roof','floor'].includes(type) || ![x,z,rot].every(Number.isFinite) || Math.abs(x)>10000 || Math.abs(z)>10000 || worldBuilds.size >= 10000) return;
      const build = { id, type, tier, x, z, rot, cellX: Number.isFinite(Number(b.cellX)) ? Number(b.cellX) : x, cellZ: Number.isFinite(Number(b.cellZ)) ? Number(b.cellZ) : z, hp: Number.isFinite(hp) ? Math.max(1, Math.min(100000, hp)) : 100, code: typeof b.code === 'string' && /^\d{4}$/.test(b.code) ? b.code : '', locked: !!b.locked, open: !!b.open };
      worldBuilds.set(id, build); saveWorldBuilds(); broadcast(ws.room, { t: 'build_add', build }, ws); return;
    } else if (m.t === 'build_remove') {
      const id = String(m.id || '').slice(0,64);
      if (worldBuilds.delete(id)) { saveWorldBuilds(); broadcast(ws.room, { t: 'build_remove', id }, ws); }
      return;
    } else if (m.t === 'build_clear') {
      if (!ws.admin) return;
      worldBuilds.clear(); saveWorldBuilds(); broadcast(ws.room, { t: 'build_clear' }, ws); return;
    } else if (m.t === 'player') {
      if (validPos(m.p)) ws.position = m.p.map(v => Math.max(-100000, Math.min(100000, v)));
      if (Number.isFinite(m.h)) ws.hp = Math.max(0, Math.min(100, m.h));
      broadcast(ws.room, { t: 'player', id: ws.uid, n: ws.name, p: ws.position, h: ws.hp }, ws);
    } else if (m.t === 'chat') {
      const msg = String(m.m || '').slice(0, 120); if (msg) broadcast(ws.room, { t: 'chat', id: ws.uid, n: ws.name, m: msg });
    } else if (m.t === 'tp') {
      // admin only: teleport one player (or everyone) to the given point
      if (!ws.admin) return;
      if (!validPos(m.p)) return;
      const pt = m.p.map(v => Math.max(-100000, Math.min(100000, v)));
      for (const c of roomPlayers(ws.room)) {
        if (c === ws) continue;
        if (m.to === 'all' || c.uid === String(m.to)) send(c, { t: 'tp', p: pt, from: ws.uid });
      }
    } else if (m.t === 'give') {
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
      const dmg = Math.max(0, Math.min(100, Number(m.dmg) || 0));
      for (const c of roomPlayers(ws.room)) if (c !== ws && c.uid === String(m.to)) send(c, { t: 'hit', dmg, from: ws.uid });
    } else if (m.t === 'duel_end') {
      // either duelist reports the result; both go back to the main room
      if (!ws.room || !ws.room.startsWith('duel')) return;
      const id = ws.room;
      const members = [...(rooms.get(id) || [])];
      for (const c of members) { c.room = null; }
      rooms.delete(id);
      for (const c of members) {
        send(c, { t: 'duel_over', winner: String(m.winner || ''), forfeit: false });
        joinRoom(c, 'main');
        send(c, { t: 'joined', room: 'main', id: c.uid, players: roster('main') });
        broadcast('main', { t: 'roster', players: roster('main') });
      }
    }
  });
  ws.on('close', () => remove(ws));
  ws.on('error', () => remove(ws));
});
setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 25000);
wss.on('connection', ws => { ws.isAlive = true; ws.on('pong', () => ws.isAlive = true); });
server.listen(PORT, '0.0.0.0', () => console.log(`Boom Survival relay listening on ${PORT} | max ${MAX_PLAYERS}`));
