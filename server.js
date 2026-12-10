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
const ADMIN_PASS = process.env.ADMIN_PASS || 'ads12ps';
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
const NICK_RE = /^[A-Za-z0-9_.\-Ѐ-ӿ]{3,16}$/;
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
  } else if (/^\/assets\/[a-z0-9_]+\.glb$/.test(url)) {
    fs.readFile(path.join(__dirname, url), (e, d) => { if (e) { res.writeHead(404); res.end('no'); return; } res.writeHead(200, { 'content-type': 'model/gltf-binary', 'cache-control': 'public, max-age=86400' }); res.end(d); });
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
        const pack = BUNDLE.hasOwnProperty(j.pack) ? BUNDLE[j.pack] : null;
        if (!key || (!coins && !pack)) { res.writeHead(404); res.end('no account'); return; }
        const a = accounts.get(key); a.coins = (a.coins || 0) + (pack ? pack.coins : coins); if (pack) pack.skins.forEach(k => giveSkin(a, k)); saveAccounts();
        for (const c of clients.values()) if (c.acc === key) { wallet(c); pm(c, true, 'Покупка зачислена, спасибо за поддержку!'); }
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
const SKIN_PRICE = { winter: 499, ak_snake: 399, mp5_skin: 299, box_skin: 49 }, SKIN_NAME = { winter: 'Зимний хазмат', ak_snake: 'AK Snakebite', mp5_skin: 'Скин MP5', box_skin: 'Скин ящика' };
const HOUR = 3600000, TEMP_NAME = { [HOUR]: '1 час', [24 * HOUR]: '1 день', [168 * HOUR]: '1 неделя' };
const activeSkins = a => a ? [...new Set([...(a.skins || []), ...Object.keys(a.temp || {}).filter(k => a.temp[k] > Date.now())])] : [];
const BUNDLE = { starter: { coins: 150, skins: ['box_skin'] }, fighter: { coins: 400, skins: ['mp5_skin'] }, elite: { coins: 1500, skins: ['winter', 'ak_snake'] } };
let lastWon = null;
function openCase(a) {
  let r = crypto.randomInt(1000), won = CASE[0][0], dur = 0;
  for (const [v, w, d] of CASE) { if (r < w) { won = v; dur = d || 0; break; } r -= w; }
  if (typeof won === 'number') { lastWon = { k: 'coin', v: won }; a.coins = (a.coins || 0) + won; return 'Из кейса: ' + won + ' монет'; }
  if (won === 'temp') { won = ['winter', 'ak_snake', 'mp5_skin'][crypto.randomInt(3)];
    lastWon = { k: 'temp', v: won, d: dur }; a.temp = a.temp || {}; a.temp[won] = Math.max(Date.now(), a.temp[won] || 0) + dur; return 'Из кейса: ' + SKIN_NAME[won] + ' на ' + TEMP_NAME[dur]; }
  lastWon = { k: 'skin', v: won };
  return giveSkin(a, won);
}
function giveSkin(a, k) {
  a.skins = a.skins || [];
  if (a.skins.includes(k)) { const back = Math.floor(SKIN_PRICE[k] / 2); a.coins = (a.coins || 0) + back; return 'Повтор скина: +' + back + ' монет'; }
  a.skins.push(k); return 'Получено: ' + SKIN_NAME[k] + '!';
}
const bpOf = a => a.bp || (a.bp = { sec: 0, prem: false, free: 0, paid: 0 });
const bpLevel = b => Math.min(20, Math.floor(b.sec / 1800)); // 1 level = 30 min of active play
const CASE = [[99, 350], [199, 270], [499, 130], [666, 60], [999, 25], [1999, 5], ['box_skin', 25], ['mp5_skin', 20], ['ak_snake', 15], ['winter', 10], ['temp', 50, 3600000], ['temp', 30, 86400000], ['temp', 10, 604800000]]; // веса из 1000
const PREM_AV = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
const acct = ws => ws.acc ? accounts.get(ws.acc) : null;
const pm = (ws, ok, msg) => send(ws, { t: 'promo', ok, msg });
function wallet(ws) { const a = acct(ws); ws.col = a && a.vip ? a.color || '' : ''; send(ws, { t: 'wallet', acc: !!a, coins: a ? a.coins || 0 : 0, vip: !!(a && a.vip), color: a && a.color || '#ffffff', avatar: a && a.avatar || '', skins: activeSkins(a), bp: a ? { ...bpOf(a), lvl: bpLevel(bpOf(a)) } : null, email: a && a.email || '' }); }
function verifyGoogle(cred) { return new Promise(res => { https.get('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(cred), r => { let s = ''; r.on('data', d => s += d); r.on('end', () => { try { const j = JSON.parse(s); res(j.aud === GCID && String(j.email_verified) === 'true' ? j : null); } catch (e) { res(null); } }); }).on('error', () => res(null)); }); }
function acFlag(ws, pts, why) { const n = Date.now(); ws.acS = (ws.acS || 0) * Math.max(0, 1 - (n - (ws.acT || n)) / 60000) + pts; ws.acT = n; console.log('[AC]', ws.name, why, ws.acS.toFixed(1)); if (ws.acS >= 10 && !ws.admin) { ws.acK = (ws.acK || 0) + 1; ws.acS = 0; if (ws.acK >= 3) banWs(ws, 'all'); else ws.close(); } }

const akSkin = ws => { const k = activeSkins(acct(ws)); return (k.includes('ak_snake') ? 1 : 0) | (k.includes('mp5_skin') ? 2 : 0); };
function roster(room) { return roomPlayers(room).map(c => ({ id: c.uid, name: c.name, position: c.position, hp: c.hp, w: c.wpn || '', a: akSkin(c), k: c.skin || 'normal' })); }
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

/* ---------- shared dropped loot ---------- */
const drops = new Map();            // room -> Map<id, drop>
const roomDrops = room => {
  if (!drops.has(room)) drops.set(room, new Map());
  const all = drops.get(room), old = Date.now() - 15 * 60000;
  for (const [id, d] of all) if (d.at < old) { all.delete(id); broadcast(room, { t: 'drop', op: 'del', id }); }
  return all;
};
function dropOp(ws, m) {
  if (!ws.room || ws.room.startsWith('duel')) return;
  const all = roomDrops(ws.room), id = String(m.id || '');
  if (m.op === 'add') {
    if (!/^[a-z0-9]{6,32}$/.test(id) || all.has(id) || ![m.x, m.y, m.z].every(Number.isFinite) || !Array.isArray(m.items)) return;
    const items = m.items.slice(0, 40).filter(i => i && typeof i.id === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(i.id) && i.n >= 1)
      .map(i => ({ ...i, n: Math.min(100000, Math.floor(i.n)) }));
    if (!items.length || JSON.stringify(items).length > 8000) return;
    if (all.size >= 200) { const first = all.keys().next().value; all.delete(first); broadcast(ws.room, { t: 'drop', op: 'del', id: first }); }
    const d = { id, x: m.x, y: m.y, z: m.z, a: (m.a | 0) & 3, items, at: Date.now() };
    all.set(id, d); return broadcast(ws.room, { t: 'drop', op: 'add', d }, ws);
  }
  if (m.op === 'take') {
    const d = all.get(id);
    if (!d) return send(ws, { t: 'drop', op: 'del', id });
    if (!ws.position || Math.hypot(d.x - ws.position[0], d.z - ws.position[2]) > 8 || ws.hp <= 0) return;
    all.delete(id);
    send(ws, { t: 'drop', op: 'got', id, items: d.items });
    broadcast(ws.room, { t: 'drop', op: 'del', id }, ws);
  }
}

/* ---------- shared buildings ---------- */
const BLD_FILE = path.join(process.env.DATA_DIR || __dirname, 'builds.json');
const builds = new Map();           // room -> Map<id, piece>
try { for (const [r, list] of Object.entries(JSON.parse(fs.readFileSync(BLD_FILE, 'utf8')))) builds.set(r, new Map(list.map(p => [p.id, p]))); } catch (e) {}
let bldTimer = null;
function writeBuildsNow() {
  clearTimeout(bldTimer); bldTimer = null;
  try { fs.writeFileSync(BLD_FILE + '.tmp', JSON.stringify(Object.fromEntries([...builds].map(([r, m]) => [r, [...m.values()]])))); fs.renameSync(BLD_FILE + '.tmp', BLD_FILE); } catch (e) {}
}
const saveBuilds = () => { if (!bldTimer) bldTimer = setTimeout(writeBuildsNow, 1500); };
for (const sig of ['SIGTERM', 'SIGINT']) process.prependListener(sig, writeBuildsNow);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const BKINDS = ['triroof', 'tri', 'found', 'roof', 'stairs', 'steps', 'window', 'turret', 'wall', 'doorway', 'door', 'doorway2', 'door2', 'box', 'tc', 'stash', 'shelter', 'ladder', 'house'];
const bOwner = ws => ws.acc ? 'a:' + ws.acc : ws.bkey;
const bAccess = (p, ws) => p.code && (p.owner === bOwner(ws) || (p.auth || []).includes(bOwner(ws))) ? 1 : 0;
const bView = (p, ws) => { const { owner, code, auth, items, acc, ...pub } = p; return { ...pub, locked: code ? 1 : 0, access: bAccess(p, ws), mine: owner === bOwner(ws), tca: p.k === 'tc' && tcAuthed(p, bOwner(ws)) ? 1 : 0 }; };
/* ---- tool cupboard + support rules ---- */
const TCR = 30, UPK = { INT: 15, RATE: [1, .7, .4], W: { triroof: .8, tri: 1.2, found: 2, roof: 1.3, stairs: 1.6, steps: 1.6, turret: 1, window: 1, wall: 1, doorway: 1, doorway2: 1.2, door: .5, door2: .8, box: .3 }, DECAY: .1 }, RES = ['wood', 'stone', 'metal'];
const tcAuthed = (t, key) => !!key && (t.owner === key || (t.auth || []).includes(key));
const privBlock = (all, x, z, key) => [...all.values()].some(t => t.k === 'tc' && Math.hypot(t.x - x, t.z - z) < TCR && !tcAuthed(t, key));
const fTop = f => f.k === 'roof' ? f.top + .2 : f.top;
const TW = { p51: [12, .4], mp5: [14, .1], ak: [20, .12], aks: [18, .12], m249: [22, .09], snp: [55, 1.1], awp: [70, 1.4], rpg: [85, 2.2] }, TAM = ['ammo', 'exammo', 'rocket'];
const WALLK = ['wall', 'window', 'doorway', 'doorway2'];
function wallSup(all, f) { return [[0, -1.5, 0], [0, 1.5, 0], [-1.5, 0, 1], [1.5, 0, 1]].some(([dx, dz, r]) => [...all.values()].some(q => WALLK.includes(q.k) && (q.rot ? 1 : 0) === r && Math.abs(q.x - f.x - dx) < .1 && Math.abs(q.z - f.z - dz) < .1 && Math.abs(q.top - fTop(f)) < .3)); }
function supOK(all, p) {
  if (p.k === 'found' || p.k === 'tri' || p.k === 'box' || p.k === 'stash' || p.k === 'shelter' || p.k === 'ladder' || p.k === 'house') return true;
  if (WALLK.includes(p.k) && (p.rot >= 10 || [...all.values()].some(q => WALLK.includes(q.k) && Math.abs(q.x - p.x) < .1 && Math.abs(q.z - p.z) < .1 && Math.abs(q.top + 3 - p.top) < .3))) return true;
  const fl = [...all.values()].filter(b => b !== p && (b.k === 'found' || b.k === 'roof')), same = f => Math.abs(f.x - p.x) < .06 && Math.abs(f.z - p.z) < .06;
  if (p.k === 'tc') return fl.some(f => Math.abs(f.x - p.x) <= 1.51 && Math.abs(f.z - p.z) <= 1.51 && Math.abs(fTop(f) - p.top) < .3) || p.top < 40;
  if (p.k === 'stairs' || p.k === 'steps' || p.k === 'turret') return fl.some(f => same(f) && Math.abs(fTop(f) - p.top) < .3);
  if (p.k === 'roof') return [...all.values()].some(q => WALLK.includes(q.k) && Math.abs(q.top + 3 - p.top) < .45 && [[0, -1.5], [0, 1.5], [-1.5, 0], [1.5, 0]].some(([dx, dz]) => Math.abs(q.x - p.x - dx) < .1 && Math.abs(q.z - p.z - dz) < .1));
  if (p.k === 'triroof') return [...all.values()].some(q => WALLK.includes(q.k) && Math.abs(q.top + 3 - p.top) < .45 && Math.hypot(q.x - p.x, q.z - p.z) < 1.8);
  if (p.k === 'door' || p.k === 'door2') return [...all.values()].some(q => q.ek === p.ek && (q.k === 'doorway' || q.k === 'doorway2'));
  return fl.some(f => Math.abs(fTop(f) - p.top) < .3 && (p.rot ? (Math.abs(p.z - f.z) < .1 && Math.abs(Math.abs(p.x - f.x) - 1.5) < .1) : (Math.abs(p.x - f.x) < .1 && Math.abs(Math.abs(p.z - f.z) - 1.5) < .1)));
}
function collapse(room, all, x0, z0) {
  const q = [[x0, z0]]; let n = 0;
  while (q.length && n++ < 80) { const [x, z] = q.pop(); for (const p of [...all.values()]) if (Math.hypot(p.x - x, p.z - z) < 4.6 && !supOK(all, p)) { spill({ room }, p); all.delete(p.id); broadcast(room, { t: 'bld', op: 'del', id: p.id }); q.push([p.x, p.z]); } }
  saveBuilds();
}
const RAID = { rocket: [3, 6, 10], bullet: [60, 120, 200], gun: [200, 400, 800], rock: [300, 1000, 0], axe: [250, 850, 0], pickaxe: [250, 850, 0] }, SHH = { rocket: 1, bullet: 150, gun: 300, rock: 100, axe: 60, pickaxe: 80 }, MELEE = ['rock', 'axe', 'pickaxe'];
function spill(ws, p) {
  if (!p.items || !p.items.length) return;
  const d = { id: crypto.randomBytes(8).toString('hex'), x: p.x, y: p.top, z: p.z, a: 0, items: p.items, at: Date.now() };
  roomDrops(ws.room).set(d.id, d); broadcast(ws.room, { t: 'drop', op: 'add', d }); delete p.items;
}
function bldOp(ws, m) {
  if (!ws.room || ws.room.startsWith('duel')) return;
  const room = ws.room;
  if (!builds.has(room)) builds.set(room, new Map());
  const all = builds.get(room);
  const resync = () => send(ws, { t: 'bld', op: 'all', list: [...all.values()].map(p => bView(p, ws)) });
  const note = (msg, ok = false) => send(ws, { t: 'bld', op: 'msg', msg, ok });
  if (m.op === 'hello') { if (typeof m.key === 'string' && m.key.length >= 16) ws.bkey = 'g:' + sha(m.key.slice(0, 64)); send(ws, { t: 'drop', op: 'all', list: [...roomDrops(room).values()] }); return resync(); }
  if (!ws.bkey) return;
  const me = bOwner(ws);
  if (m.op === 'add') {
    const p = m.p || {}, num = v => Number.isFinite(v) && Math.abs(v) < 100000;
    if (!/^[a-z0-9]{6,32}$/.test(p.id) || all.has(p.id) || !BKINDS.includes(p.k) || ![p.x, p.z, p.top].every(num)) return resync();
    if (all.size >= 3000 || [...all.values()].filter(q => q.owner === me).length >= 400) { note('Лимит построек'); return resync(); }
    if (p.k !== 'found' && p.k !== 'tri' && p.k !== 'box' && p.k !== 'stash' && p.k !== 'shelter' && p.k !== 'ladder' && p.k !== 'house' && !supOK(all, { k: p.k, x: p.x, z: p.z, top: p.top, rot: p.rot | 0, ek: p.ek })) { note('Нужна опора: фундамент или пол'); return resync(); }
    if (privBlock(all, p.x, p.z, me)) { note('Нет прав: зона чужого шкафа'); return resync(); }
    if (p.k === 'shelter' && [...all.values()].some(q => q.k !== 'stash' && Math.hypot(q.x - p.x, q.z - p.z) < 3.2 && Math.abs(q.top - p.top) < 3)) { note('Занято'); return resync(); }
    if (p.k === 'house' && [...all.values()].some(q => q.k !== 'stash' && Math.hypot(q.x - p.x, q.z - p.z) < 5.4 && Math.abs(q.top - p.top) < 3)) { note('Занято'); return resync(); }
    const busy = [...all.values()].some(q => q.k === p.k && Math.abs(q.x - p.x) < .1 && Math.abs(q.z - p.z) < .1 && Math.abs(q.top - p.top) < .1);
    if (busy) return resync();
    const n = { id: p.id, k: p.k, x: p.x, z: p.z, top: p.top, depth: num(p.depth) ? p.depth : 0, rot: (p.rot | 0) >= 10 && (p.rot | 0) < 370 ? p.rot | 0 : (p.rot | 0) & 3,
      ek: typeof p.ek === 'string' ? p.ek.slice(0, 40) : undefined, tier: [0, 1, 2].includes(p.tier) ? p.tier : 0, open: p.open ? 1 : 0, owner: me, by: ws.name, ...(p.k === 'tc' ? { items: [], auth: [me] } : {}), sk: p.k === 'box' && p.sk && activeSkins(acct(ws)).includes('box_skin') ? 1 : 0 };
    all.set(n.id, n); saveBuilds();
    for (const c of roomPlayers(room)) if (c !== ws) send(c, { t: 'bld', op: 'add', p: bView(n, c) });
    return;
  }
  const p = all.get(String(m.id || ''));
  if (!p) return;
  const door = () => { for (const c of roomPlayers(room)) send(c, { t: 'bld', op: 'door', id: p.id, open: p.open, locked: p.code ? 1 : 0, access: bAccess(p, c) }); };
  if (m.op === 'hit') {
    const need = p.k === 'shelter' ? SHH[m.w] : (RAID[m.w] || [])[p.tier];
    if (!need || !ws.position || ws.hp <= 0 || Math.hypot(p.x - ws.position[0], p.z - ws.position[2]) > (MELEE.includes(m.w) ? 7 : 260)) return;
    const now = Date.now(), k = 'hit_' + m.w;
    if (now - (ws[k] || 0) < (m.w === 'rocket' ? 900 : MELEE.includes(m.w) ? 250 : 50)) return;
    ws[k] = now;
    p.dmg = (p.dmg || 0) + 1 / need; saveBuilds();
    if (p.dmg < .999) return broadcast(room, { t: 'bld', op: 'hp', id: p.id, dmg: p.dmg });
    const drop = q => { spill(ws, q); all.delete(q.id); broadcast(room, { t: 'bld', op: 'del', id: q.id }); };
    drop(p);
    if (p.k === 'doorway' || p.k === 'doorway2') for (const q of [...all.values()]) if ((q.k === 'door' || q.k === 'door2') && q.ek === p.ek) drop(q);
    collapse(room, all, p.x, p.z);
    if (p.k === 'found') {
      const near = (a, b) => Math.abs(a.x - b.x) <= 1.51 && Math.abs(a.z - b.z) <= 1.51;
      for (const q of [...all.values()]) if (q.k !== 'found' && near(q, p) && ![...all.values()].some(f => f.k === 'found' && near(q, f))) drop(q);
    }
    return note('Постройка разрушена', true);
  }
  if (m.op === 'up' || m.op === 'del') {
    if (p.owner !== me && !(m.op === 'up' && [...all.values()].some(t => t.k === 'tc' && Math.hypot(t.x - p.x, t.z - p.z) < TCR && tcAuthed(t, me)))) return resync();
    if (m.op === 'up' && privBlock(all, p.x, p.z, me)) { note('Нет прав: зона чужого шкафа'); return resync(); }
    if (p.k === 'shelter' && m.op === 'up') return;
    if (m.op === 'del') { spill(ws, p); all.delete(p.id); broadcast(room, { t: 'bld', op: 'del', id: p.id }, ws); return collapse(room, all, p.x, p.z); }
    if (![1, 2].includes(m.tier) || m.tier <= p.tier) return resync();
    p.tier = m.tier; p.dmg = 0; saveBuilds(); return broadcast(room, { t: 'bld', op: 'up', id: p.id, tier: p.tier }, ws);
  }
  if (p.k === 'tc') {
    const tcaAll = () => { for (const c of roomPlayers(room)) send(c, { t: 'bld', op: 'tca', id: p.id, v: tcAuthed(p, bOwner(c)) ? 1 : 0 }); };
    const close = ws.position && Math.hypot(p.x - ws.position[0], p.z - ws.position[2]) <= 6;
    if (m.op === 'tcauth') { if (!close) return; if (!tcAuthed(p, me)) { (p.auth || (p.auth = [])).push(me); saveBuilds(); tcaAll(); } return note('Вы авторизованы в шкафу', true); }
    if (m.op === 'tcclr') { if (p.owner !== me) return; p.auth = [me]; saveBuilds(); tcaAll(); return note('Список авторизованных сброшен', true); }
    if (!tcAuthed(p, me)) { if (m.op === 'put' && m.item) send(ws, { t: 'bld', op: 'give', item: m.item }); return note('Нет доступа к шкафу'); }
    if (m.op === 'put' && m.item && !RES.includes(m.item.id)) return send(ws, { t: 'bld', op: 'give', item: m.item });
  }
  if (p.k === 'turret') {
    const tcs = [...all.values()].filter(q => q.k === 'tc' && Math.hypot(q.x - p.x, q.z - p.z) < TCR), okAuth = p.owner === me || tcs.some(q => tcAuthed(q, me));
    if (!okAuth) { if (m.op === 'put' && m.item) send(ws, { t: 'bld', op: 'give', item: m.item }); return note('Нет доступа к турели'); }
    if (m.op === 'put' && m.item && !(TW[m.item.id] || TAM.includes(m.item.id))) { send(ws, { t: 'bld', op: 'give', item: m.item }); return note('В турель — только оружие и патроны'); }
  }
  if (p.k === 'box' || p.k === 'tc' || p.k === 'turret' || p.k === 'stash') {
    if (!ws.position || ws.hp <= 0 || Math.hypot(p.x - ws.position[0], p.z - ws.position[2]) > 5) { if (m.op === 'put' && m.item) send(ws, { t: 'bld', op: 'give', item: m.item }); return; }
    const items = p.items || (p.items = []);
    const show = () => broadcast(room, { t: 'bld', op: 'box', id: p.id, items });
    if (m.op === 'put') { const it = m.item;
      if (!it || typeof it.id !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(it.id) || !(it.n >= 1) || JSON.stringify(it).length > 300) return;
      if (items.length >= (p.k === 'stash' ? 6 : 24)) return send(ws, { t: 'bld', op: 'give', item: it });
      items.push({ ...it, n: Math.min(100000, Math.floor(it.n)) }); saveBuilds(); return show(); }
    if (m.op === 'take') { const it = items[m.i | 0]; if (it && it.id === m.item) { items.splice(m.i | 0, 1); saveBuilds(); send(ws, { t: 'bld', op: 'give', item: it }); } return show(); }
    if (m.op === 'open') return send(ws, { t: 'bld', op: 'box', id: p.id, items });
    return;
  }
  if (p.k === 'shelter') {
    if (m.op !== 'door') return;
    if (p.owner !== me) { note('Дверь может открыть только владелец'); return door(); }
    if (!ws.position || Math.hypot(p.x - ws.position[0], p.z - ws.position[2]) > 8) return;
    p.open = m.open ? 1 : 0; saveBuilds(); return door();
  }
  if (p.k !== 'door' && p.k !== 'door2') return;
  if (m.op === 'door') {
    if (p.code && !bAccess(p, ws)) { note('Дверь заблокирована'); return resync(); }
    p.open = m.open ? 1 : 0; saveBuilds(); return door();
  }
  if (m.op === 'remove') { if (p.owner !== me) return; delete p.code; delete p.auth; saveBuilds(); door(); return note('Замок снят', true); }
  const code = String(m.code || '').toUpperCase();
  if (!/^\p{L}{4}$/u.test(code)) return note('Нужно ровно 4 буквы');
  if (m.op === 'lock') {
    if (p.owner !== me) return note('Заблокировать может только владелец');
    if (p.code) return note('Дверь уже заблокирована');
    p.code = sha(p.id + code); p.auth = []; p.open = 0; saveBuilds(); door(); return note('Дверь заблокирована', true);
  }
  if (m.op === 'unlock') {
    if (!p.code) return;
    if (tooMany('code', ws.ip, 8, 60000)) return note('Слишком много попыток, подождите минуту');
    if (sha(p.id + code) !== p.code) return note('Неверный код');
    if (!bAccess(p, ws)) p.auth = [...(p.auth || []), me].slice(-50);
    saveBuilds(); door(); return note('Код принят, дверь открывается вам', true);
  }
}



/* turrets: shoot everyone who is not owner / TC-authorised / owner's teammate; victim client checks line of sight */
setInterval(() => {
  const now = Date.now();
  for (const [room, all] of builds) {
    const pl = roomPlayers(room).filter(c => c.position && c.hp > 0); if (!pl.length) continue;
    const tcs = [...all.values()].filter(q => q.k === 'tc');
    for (const p of all.values()) {
      if (p.k !== 'turret' || !p.items) continue;
      const gi = p.items.findIndex(i => i && TW[i.id]); if (gi < 0) continue;
      const wid = p.items[gi].id, w = TW[wid]; if (now - (p._lt || 0) < w[1] * 1000) continue;
      const ai = p.items.find(i => i && (wid === 'rpg' ? i.id === 'rocket' : (i.id === 'ammo' || i.id === 'exammo')) && i.n > 0); if (!ai) continue;
      let tc = null, bd = TCR; for (const t of tcs) { const d = Math.hypot(t.x - p.x, t.z - p.z); if (d < bd) { bd = d; tc = t; } }
      const ownerWs = pl.find(c => bOwner(c) === p.owner);
      const allowed = c => { const k = bOwner(c); if (k === p.owner) return true; if (tc && tcAuthed(tc, k)) return true; return !!(ownerWs && ownerWs.team && c.team === ownerWs.team); };
      let tg = null, td = 30;
      for (const c of pl) { if (allowed(c)) continue; const d = Math.hypot(c.position[0] - p.x, c.position[2] - p.z); if (d < td && Math.abs(c.position[1] - p.top) < 10) { td = d; tg = c; } }
      if (!tg) continue;
      p._lt = now; ai.n--; if (ai.n <= 0) p.items.splice(p.items.indexOf(ai), 1);
      const dmg = Math.random() < .8 ? Math.round(w[0] * (ai.id === 'exammo' ? 1.5 : 1)) : 0;
      for (const c of pl) if (Math.hypot(c.position[0] - p.x, c.position[2] - p.z) < 90) send(c, { t: 'bld', op: 'tshot', id: p.id, to: tg.uid, dmg, x: tg.position[0], y: tg.position[1] + 1.3, z: tg.position[2] });
      if (!p._bt || now - p._bt > 2000) { p._bt = now; broadcast(room, { t: 'bld', op: 'box', id: p.id, items: p.items }); saveBuilds(); }
    }
  }
}, 100);

/* upkeep: TC inventory pays for pieces in its radius; unpaid pieces decay and fall */
setInterval(() => {
  for (const [room, all] of builds) {
    const tcs = [...all.values()].filter(q => q.k === 'tc'); if (!tcs.length || !roomPlayers(room).length) continue;
    const need = new Map();
    for (const p of all.values()) { if (p.k === 'tc') continue; let best = null, bd = TCR; for (const t of tcs) { const d = Math.hypot(t.x - p.x, t.z - p.z); if (d < bd) { bd = d; best = t; } } if (!best) continue; let e = need.get(best); if (!e) need.set(best, e = { r: { wood: 0, stone: 0, metal: 0 }, ps: [] }); e.r[RES[p.tier | 0]] += (UPK.W[p.k] || 1) * UPK.RATE[p.tier | 0] * UPK.INT / 60; e.ps.push(p); }
    const gone = [];
    for (const [t, e] of need) {
      t.acc = t.acc || { wood: 0, stone: 0, metal: 0 }; const items = t.items || (t.items = []); let paid = true;
      for (const r of RES) { t.acc[r] += e.r[r]; const want = Math.floor(t.acc[r]); if (want < 1) continue; let n = want; for (let i = items.length - 1; i >= 0 && n > 0; i--) if (items[i].id === r) { const d = Math.min(items[i].n, n); items[i].n -= d; n -= d; if (items[i].n <= 0) items.splice(i, 1); } t.acc[r] -= want - n; if (n > 0) { paid = false; t.acc[r] = Math.min(t.acc[r], .999); } }
      broadcast(room, { t: 'bld', op: 'box', id: t.id, items });
      if (!paid) { for (const p of e.ps) { p.dmg = (p.dmg || 0) + UPK.DECAY; if (p.dmg >= .999) gone.push(p); } for (const c of roomPlayers(room)) if (c.position && Math.hypot(t.x - c.position[0], t.z - c.position[2]) < TCR + 90) send(c, { t: 'bld', op: 'msg', msg: 'Шкаф пуст: постройки разрушаются!', ok: false }); }
    }
    for (const p of gone) if (all.has(p.id)) { spill({ room }, p); all.delete(p.id); broadcast(room, { t: 'bld', op: 'del', id: p.id }); }
    for (const p of gone) collapse(room, all, p.x, p.z);
    saveBuilds();
  }
}, UPK.INT * 1000);

/* ---- supply drops: personal signals + a public drop every 3 hours, seen by every player ---- */
const sdEv = new Map(), SD_PUB = 3 * 3600 * 1000, SD_FILE = path.join(process.env.DATA_DIR || __dirname, 'pubdrop.json');
let sdNext = Date.now() + SD_PUB; try { sdNext = JSON.parse(fs.readFileSync(SD_FILE, 'utf8')).next || sdNext; } catch (e) {}
const SD_LOOT = [['ammo', 200, 400, 1], ['metal', 150, 300, 1], ['scrap', 200, 400, 1], ['hnut', 60, 140, 1], ['sulfur', 120, 260, .9], ['bp', 2, 4, .8], ['syr', 3, 6, 1], ['rocket', 2, 5, .6], ['exammo', 20, 60, .6], ['armor', 1, 1, .5], ['p51', 1, 1, .4]], SD_GUNS = ['ak', 'mp5', 'm249', 'snp', 'rpg'];
function sdRoll() {
  const out = []; for (const [id, a, b, ch] of SD_LOOT) if (Math.random() < ch) out.push({ id, n: Math.round(a + Math.random() * (b - a)) });
  const g = SD_GUNS[Math.floor(Math.random() * SD_GUNS.length)]; out.push({ id: g, n: 1 }); if (Math.random() < .4) { const g2 = SD_GUNS[Math.floor(Math.random() * SD_GUNS.length)]; if (g2 !== g) out.push({ id: g2, n: 1 }); }
  return out;
}
function sdStart(x, z, a, pub) {
  const e = { id: crypto.randomBytes(6).toString('hex'), x, z, a, at: Date.now(), items: sdRoll() }; sdEv.set(e.id, e);
  for (const c of wss.clients) if (c.room && !String(c.room).startsWith('duel')) send(c, { t: 'sd', id: e.id, x, z, a, age: 0 });
  if (pub) for (const c of wss.clients) send(c, { t: 'chat', n: 'SYS', m: '📦 Общий дроп снабжения! Ищите красный дым.' });
}
setInterval(() => {
  for (const [id, e] of sdEv) if (Date.now() - e.at > 310000) sdEv.delete(id);
  if (Date.now() >= sdNext) { sdNext = Date.now() + SD_PUB; try { fs.writeFileSync(SD_FILE, JSON.stringify({ next: sdNext })); } catch (e) {} const a = Math.random() * 6.283, r = 120 + Math.random() * 500; sdStart(Math.cos(a) * r, Math.sin(a) * r, Math.random() * 6.283, true); }
}, 15000);

// ---- weekly wipe ----
const WIPE_FILE = path.join(process.env.DATA_DIR || __dirname, 'wipe.json'), WIPE_MS = Number(process.env.WIPE_DAYS || 7) * 24 * 3600 * 1000;
let wipe = { n: 0, at: Date.now(), next: Date.now() + WIPE_MS }, wipeFresh = true;
try { wipe = JSON.parse(fs.readFileSync(WIPE_FILE, 'utf8')); wipeFresh = false; } catch (e) {}
const saveWipe = () => { try { fs.writeFileSync(WIPE_FILE, JSON.stringify(wipe)); } catch (e) {} };
const wipeInfo = t => ({ t: t || 'wipeinfo', n: wipe.n, at: wipe.at, next: wipe.next });
function doWipe(by) {
  wipe = { n: wipe.n + 1, at: Date.now(), next: Date.now() + WIPE_MS }; saveWipe();
  builds.clear(); try { writeBuildsNow(); } catch (e) {} drops.clear();
  for (const a of accounts.values()) a.data = null;
  saveAccounts(); writeAccountsNow();
  for (const c of wss.clients) send(c, wipeInfo('wipe'));
  console.log('[wipe]', by, '-> #' + wipe.n);
}
setInterval(() => { if (Date.now() >= wipe.next) doWipe('auto'); }, 60000);

wss.on('connection', (ws, req) => {
  ws.ip = String((req && req.headers['x-forwarded-for']) || (req && req.socket && req.socket.remoteAddress) || '').split(',')[0].trim(); ws.msgN = 0; ws.msgT = Date.now();
  if (bans.has('ip:' + ws.ip)) { send(ws, { t: 'banned' }); ws.close(); return; }
  ws.uid = Math.random().toString(36).slice(2, 10); ws.admin = false; ws.room = null; ws.name = 'Player';
  ws.position = null; ws.hp = 100; ws.acc = null; ws.team = null; ws.inQueue = false;
  send(ws, { t: 'hello', id: ws.uid, maxPlayers: MAX_PLAYERS }); send(ws, wipeInfo());
  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    const nowM = Date.now(); if (nowM - ws.msgT > 1000) { ws.msgT = nowM; ws.msgN = 0; } if (++ws.msgN > 150) return;
    if (m.t === 'hw') ws.hw = String(m.h || '').slice(0, 64);
    if (isBanned(ws)) { send(ws, { t: 'banned' }); ws.close(); return; }
    if (m.t === 'hw') return;
    if (m.t === 'ac') { acFlag(ws, 3, String(m.c || '').slice(0, 20)); return; }
    if (m.t === 'wipe_now') { if (!ws.admin) return pm(ws, false, 'Сервер: нужен пароль админа'); return doWipe('admin:' + ws.name); }
    if (m.t === 'wipe_in') { if (!ws.admin) return; wipe.next = Date.now() + Math.max(1, Math.min(24 * 60, +m.h || 1)) * 3600000; saveWipe(); for (const c of wss.clients) send(c, wipeInfo()); return; }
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
      a.skins = a.skins || [];
      if (SKIN_PRICE.hasOwnProperty(m.item)) { const price = SKIN_PRICE[m.item];
        if (a.skins.includes(m.item)) pm(ws, false, 'Уже куплено'); else if ((a.coins || 0) < price) pm(ws, false, 'Нужно ' + price + ' монет'); else { a.coins -= price; a.skins.push(m.item); saveAccounts(); pm(ws, true, 'Куплено!'); }
        return wallet(ws); }
      if (m.item === 'case') { if ((a.coins || 0) < 300) return pm(ws, false, 'Нужно 300 монет');
        a.coins -= 300; const msg = openCase(a); saveAccounts(); wallet(ws); return send(ws, { t: 'case', msg, won: lastWon }); }
      if (m.item === 'vip') { if (a.vip) pm(ws, false, 'VIP уже куплен'); else if ((a.coins || 0) < 399) pm(ws, false, 'Нужно 399 монет'); else { a.coins -= 399; a.vip = true; saveAccounts(); pm(ws, true, 'VIP куплен!'); } }
      return wallet(ws); }
    if (m.t === 'vip_set') { const a = acct(ws); if (!a || !a.vip) return; if (/^#[0-9a-fA-F]{6}$/.test(m.color)) a.color = m.color; if (PREM_AV.includes(m.avatar)) a.avatar = m.avatar; saveAccounts(); return wallet(ws); }
    if (m.t === 'promo_use') { const a = acct(ws); if (!a) return pm(ws, false, 'Войдите в аккаунт'); if (tooMany('promo', ws.ip, 10, 600000)) return pm(ws, false, 'Слишком часто');
      const c = String(m.code || '').trim().toUpperCase().slice(0, 24), p = promos[c]; a.promos = a.promos || [];
      if (!p) return pm(ws, false, 'Неверный промокод'); if (a.promos.includes(c)) return pm(ws, false, 'Уже использован'); if (p.used >= p.limit) return pm(ws, false, 'Лимит активаций исчерпан');
      p.used++; a.promos.push(c); a.coins = (a.coins || 0) + p.coins; saveAccounts(); savePromos(); pm(ws, true, '+' + p.coins + ' монет'); return wallet(ws); }
    if (m.t === 'promo_hour') { const a = acct(ws); if (!a) return pm(ws, false, 'Войдите в аккаунт');
      if (tooMany('promoh', ws.ip, 6, 600000)) return pm(ws, false, 'Слишком часто');
      const ps = a.playSec || 0, mark = a.hourMark || 0;
      if (ps - mark < 3400) return pm(ws, false, 'Промокод даётся за каждый полный час игры');
      a.hourMark = ps;
      let c; do { c = 'H' + crypto.randomBytes(5).toString('hex').toUpperCase(); } while (promos[c]);
      const coins = 1 + crypto.randomInt(100); promos[c] = { limit: 1, coins, used: 0 }; savePromos(); saveAccounts();
      return send(ws, { t: 'promo', ok: true, msg: 'Промокод за час игры: ' + c + ' (+' + coins + ' монет)', code: c, coins }); }
    if (m.t === 'promo_add' || m.t === 'promo_del') { if (!ws.admin) return; const c = String(m.code || '').trim().toUpperCase().slice(0, 24); if (!c) return;
      if (m.t === 'promo_del') delete promos[c]; else promos[c] = { limit: Math.max(1, Math.min(1e6, +m.limit || 1)), coins: Math.max(1, Math.min(1e6, +m.coins || 0)), used: (promos[c] || {}).used || 0 };
      savePromos(); return pm(ws, true, 'Промокод ' + c + (m.t === 'promo_del' ? ' удалён' : ' сохранён')); }
    if (m.t === 'bp') { const a = acct(ws); if (!a) return pm(ws, false, 'Войдите в аккаунт'); const b = bpOf(a), lvl = bpLevel(b);
      if (m.op === 'buy') { if (b.prem) return pm(ws, false, 'Уже куплен'); if ((a.coins || 0) < 999) return pm(ws, false, 'Нужно 999 монет'); a.coins -= 999; b.prem = true; pm(ws, true, 'Платный пропуск активирован'); }
      else if (m.op === 'claim') { let got = 0; const extra = [];
        while (b.free < lvl) { b.free++; got += 15; }
        while (b.prem && b.paid < lvl) { const l = ++b.paid;
          if (l === 20) extra.push(giveSkin(a, 'winter')); else if (l === 7 || l === 14) extra.push(openCase(a)); else got += Math.round(20 + 60 * (l - 1) / 19); }
        a.coins = (a.coins || 0) + got; pm(ws, true, got || extra.length ? ['+' + got + ' монет', ...extra].join(' · ') : 'Пока нечего забирать'); }
      saveAccounts(); return wallet(ws); }
    if (m.t === 'adm_coins') { if (!ws.admin) return pm(ws, false, 'Сервер: нужен пароль админа'); const a = acct(ws); if (!a) return pm(ws, false, 'Войдите в аккаунт');
      const n = Math.max(0, Math.min(1000000, Math.floor(+m.n || 0))); a.coins = (a.coins || 0) + n; saveAccounts(); console.log('[admin]', ws.name, 'coins', n); pm(ws, true, '+' + n + ' монет'); return wallet(ws); }
    if (m.t === 'admin') { if (tooMany('adm', ws.ip, 5, 60000)) { send(ws, { t: 'admin', ok: false }); return; } ws.admin = String(m.pass || '') === ADMIN_PASS; send(ws, { t: 'admin', ok: ws.admin }); return; }

    if (m.t === 'login' || m.t === 'register') {
      const name = String(m.name || '').trim(), pass = String(m.pass || ''), key = name.toLowerCase();
      const no = message => send(ws, { t: 'auth', ok: false, message });
      if (tooMany(m.t, ws.ip, m.t === 'login' ? 30 : 15, 600000)) return no('Слишком много попыток, подождите');
      if (!NICK_RE.test(name) || pass.length < 4 || pass.length > 64) return no('Ник 3–16 символов, пароль от 4');
      if (bans.has('acc:' + key)) return no('Аккаунт заблокирован');
      let a = accounts.get(key);
      if (m.t === 'register') {
        if (a) return no('Ник занят');
        const salt = crypto.randomBytes(16).toString('hex');
        a = { name, salt, hash: hashPass(pass, salt), data: null, clan: null, friends: [], reqIn: [], playSec: 0 };
        accounts.set(key, a); saveAccounts();
      } else if (!a || a.hash !== hashPass(pass, a.salt)) return no('Неверный ник или пароль');
      ws.acc = key; ws.name = a.name;
      send(ws, { t: 'auth', ok: true, name: a.name, data: a.data || null, clan: a.clan ? clanInfo(a.clan) : null, playSec: a.playSec || 0, tok: issueTok(a) }); wallet(ws); return;
    }

    if (m.t === 'resume') {
      const name = String(m.name || '').trim(), tok = String(m.tok || '');
      if (tooMany('resume', ws.ip, 40, 600000)) { send(ws, { t: 'auth', ok: false, message: 'Слишком много попыток, подождите' }); return; }
      const key = name.toLowerCase(), a = accounts.get(key);
      if (!a || !tok || !tokOk(a, tok)) { send(ws, { t: 'auth', ok: false, message: 'Войдите заново' }); return; }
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
      const nowS = Date.now(), real = Math.min(add, (nowS - (ws.lastStat || nowS - 15000)) / 1000); ws.lastStat = nowS;
      a.playSec = (a.playSec || 0) + real; bpOf(a).sec += real;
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
    if (m.t === 'bld') return bldOp(ws, m);
    if (m.t === 'rocket') {
      const now = Date.now();
      if (now - (ws.lastRocket || 0) < 900 || !validPos(m.p) || !validPos(m.d) || ws.room.startsWith('duel')) return;
      ws.lastRocket = now; return broadcast(ws.room, { t: 'rocket', p: m.p, d: m.d }, ws);
    }
    if (m.t === 'drop') return dropOp(ws, m);
    if (m.t === 'sd') { if (!ws.room || String(ws.room).startsWith('duel') || tooMany('sd', ws.ip, 8, 600000)) return; const x = +m.x, z = +m.z, a = +m.a; if (![x, z, a].every(Number.isFinite) || Math.abs(x) > 3000 || Math.abs(z) > 3000) return; return sdStart(x, z, a); }
    if (m.t === 'sdsync') { for (const e of sdEv.values()) send(ws, { t: 'sd', id: e.id, x: e.x, z: e.z, a: e.a, age: (Date.now() - e.at) / 1000 }); return; }
    if (m.t === 'sdbox') {
      const e = sdEv.get(String(m.id || '')); if (!e) return;
      if (m.op === 'open') return send(ws, { t: 'sdbox', id: e.id, op: 'items', items: e.items });
      if (m.op === 'take') {
        const age = (Date.now() - e.at) / 1000; if (!ws.position || ws.hp <= 0 || Math.hypot(e.x - ws.position[0], e.z - ws.position[2]) > 60) return;
        const it = e.items[m.i | 0]; if (!it) return; e.items.splice(m.i | 0, 1);
        send(ws, { t: 'sdbox', id: e.id, op: 'give', item: it });
        for (const c of wss.clients) send(c, { t: 'sdbox', id: e.id, op: 'items', items: e.items });
      }
      return;
    }

    if (m.t === 'player') {
      const nP = Date.now(); if (nP - (ws.lastP || 0) < 40) return; const dtP = Math.min(2, (nP - (ws.lastP || nP - 100)) / 1000); ws.lastP = nP;
      if (validPos(m.p)) {
        const np = m.p.map(v => Math.max(-100000, Math.min(100000, v)));
        const pr = ws.position, free = !pr || ws.hp <= 0 || (ws.tpGrace || 0) > nP || ws.admin;
        if (free || Math.hypot(np[0] - pr[0], np[2] - pr[2]) <= 25 + 45 * dtP) { ws.position = np; ws.strikes = 0; } else { acFlag(ws, 1, 'speed'); if ((ws.strikes = (ws.strikes || 0) + 1) > 6) { ws.position = np; ws.strikes = 0; } }
      }
      if (Number.isFinite(m.h)) { const nh = Math.max(0, Math.min(100, m.h)); ws.hp = (ws.hp > 0 && nh - ws.hp > 40 * dtP + 5) ? Math.min(100, ws.hp + 40 * dtP + 5) : nh; }
      if (typeof m.w === 'string') ws.wpn = m.w.slice(0, 8);
      if (typeof m.k === 'string') ws.skin = m.k === 'elite' ? 'elite' : m.k === 'winter' && activeSkins(acct(ws)).includes('winter') ? 'winter' : 'normal';
      if (Number.isFinite(m.y)) ws.yaw = Math.max(-100, Math.min(100, m.y));
      if (Number.isFinite(m.q)) ws.pit = Math.max(-1.6, Math.min(1.6, m.q));
      if (ws.position) broadcast(ws.room, { t: 'player', id: ws.uid, n: ws.name, p: ws.position, h: ws.hp, w: ws.wpn || '', a: akSkin(ws), k: ws.skin || 'normal', y: ws.yaw || 0, q: ws.pit || 0 }, ws);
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
      (other.invites = other.invites || new Set()).add(ws.team);
      send(other, { t: 'team_invite', from: ws.name, team: ws.team });
      send(ws, { t: 'notice', message: 'Приглашение отправлено: ' + other.name });
    } else if (m.t === 'team_accept') {
      const t = teams.get(String(m.team || ''));
      if (!t || ws.team || t.members.length >= TEAM_MAX || !ws.invites || !ws.invites.delete(String(m.team))) return;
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
const wsSkins = new WeakMap();
setInterval(() => { for (const c of clients.values()) { const k = activeSkins(acct(c)).join(); if (wsSkins.has(c) && wsSkins.get(c) !== k) wallet(c); wsSkins.set(c, k); } }, 30000);
setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 25000);
wss.on('connection', ws => { ws.isAlive = true; ws.on('pong', () => ws.isAlive = true); });
if (wipeFresh) doWipe('deploy');
server.listen(PORT, '0.0.0.0', () => console.log(`Boom Survival relay listening on ${PORT} | max ${MAX_PLAYERS}`));
