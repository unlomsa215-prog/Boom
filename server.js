const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const PORT = process.env.PORT || 10000;
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 15);
/* admin password: set ADMIN_PASS in Render > Environment to change it */
const ADMIN_PASS = process.env.ADMIN_PASS || 'Ads12';
const rooms = new Map();
const clients = new Map();
/* accounts: nick + password (scrypt hash). Saved to ACC_FILE when possible. */
const ACC_FILE = process.env.ACC_FILE || 'accounts.json';
const accounts = new Map();
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(ACC_FILE, 'utf8')))) accounts.set(k, v); } catch (e) {}
function saveAccounts() { try { fs.writeFileSync(ACC_FILE, JSON.stringify(Object.fromEntries(accounts))); } catch (e) {} }
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
const NICK_RE = /^[A-Za-z0-9_\u0400-\u04FF]{3,16}$/;

const GAME_FILE = path.join(__dirname, 'index.html');
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(GAME_FILE, (err, data) => {
      if (err) { res.writeHead(404, {'content-type':'text/plain; charset=utf-8'}); res.end('index.html not found on server'); return; }
      res.writeHead(200, {'content-type':'text/html; charset=utf-8','cache-control':'no-cache'});
      res.end(data);
    });
  } else if (url === '/health' || url === '/status') {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({ok:true, service:'Boom Survival relay', rooms:rooms.size, players:clients.size, maxPlayers:MAX_PLAYERS}));
  } else { res.writeHead(404); res.end('Not found'); }
});
const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 });
function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function roomPlayers(room) { return [...(rooms.get(room)||[])].filter(c=>c.readyState===WebSocket.OPEN); }
function broadcast(room, obj, except=null) { for (const c of roomPlayers(room)) if (c!==except) send(c,obj); }
function roster(room) { return roomPlayers(room).map(c=>({id:c.uid,name:c.name,position:c.position,hp:c.hp})); }
function remove(ws) {
  const r=ws.room; if (!r) return;
  const set=rooms.get(r); if(set){set.delete(ws); if(!set.size) rooms.delete(r);}
  clients.delete(ws.uid);
  broadcast(r,{t:'leave',id:ws.uid});
  broadcast(r,{t:'roster',players:roster(r)});
  ws.room=null;
}
wss.on('connection',(ws)=>{
  ws.uid=Math.random().toString(36).slice(2,10); ws.admin=false; ws.room=null; ws.name='Player'; ws.position=null; ws.hp=100;
  send(ws,{t:'hello',id:ws.uid,maxPlayers:MAX_PLAYERS});
  ws.on('message',(buf)=>{
    let m; try {m=JSON.parse(buf.toString());} catch {return;}
    if(!m || typeof m.t!=='string') return;
    if(m.t==='admin'){ ws.admin = String(m.pass||'') === ADMIN_PASS; send(ws,{t:'admin',ok:ws.admin}); return; }
    if(m.t==='register'||m.t==='login'){
      const name=String(m.name||'').trim(), pass=String(m.pass||'');
      if(!NICK_RE.test(name)||pass.length<4||pass.length>64){send(ws,{t:'auth',ok:false,message:'Ник 3–16 символов, пароль от 4 символов'});return;}
      const key=name.toLowerCase();
      if(m.t==='register'){
        if(accounts.has(key)){send(ws,{t:'auth',ok:false,message:'Ник занят'});return;}
        const salt=crypto.randomBytes(16).toString('hex');
        accounts.set(key,{name,salt,hash:hashPass(pass,salt)}); saveAccounts();
        send(ws,{t:'auth',ok:true,name}); return;
      }
      const a=accounts.get(key);
      if(!a||hashPass(pass,a.salt)!==a.hash){send(ws,{t:'auth',ok:false,message:'Неверный ник или пароль'});return;}
      send(ws,{t:'auth',ok:true,name:a.name}); return;
    }
    if(m.t==='join'){
      const room=String(m.room||'main').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,32)||'main';
      if(ws.room) remove(ws);
      const set=rooms.get(room)||new Set();
      if(set.size>=MAX_PLAYERS){send(ws,{t:'error',code:'room_full',message:'Room is full (15 players max)'});return;}
      ws.room=room; ws.name=String(m.name||'Guest').replace(/[<>]/g,'').slice(0,18); set.add(ws); rooms.set(room,set); clients.set(ws.uid,ws);
      send(ws,{t:'joined',room,id:ws.uid,players:roster(room)});
      broadcast(room,{t:'join',player:{id:ws.uid,name:ws.name,position:ws.position,hp:ws.hp}},ws);
      broadcast(room,{t:'roster',players:roster(room)});
      return;
    }
    if(!ws.room) return;
    if(m.t==='player'){
      if(Array.isArray(m.p)&&m.p.length===3&&m.p.every(v=>Number.isFinite(v))){ws.position=m.p.map(v=>Math.max(-100000,Math.min(100000,v)));}
      if(Number.isFinite(m.h))ws.hp=Math.max(0,Math.min(100,m.h));
      broadcast(ws.room,{t:'player',id:ws.uid,n:ws.name,p:ws.position,h:ws.hp},ws);
    } else if(m.t==='chat'){
      const msg=String(m.m||'').slice(0,120); if(msg)broadcast(ws.room,{t:'chat',id:ws.uid,n:ws.name,m:msg});
    } else if(m.t==='tp'){
      // admin only: teleport one player (or everyone) to the given point
      if(!ws.admin) return;
      if(!(Array.isArray(m.p)&&m.p.length===3&&m.p.every(v=>Number.isFinite(v)))) return;
      const pt=m.p.map(v=>Math.max(-100000,Math.min(100000,v)));
      for(const c of roomPlayers(ws.room)){
        if(c===ws) continue;
        if(m.to==='all'||c.uid===String(m.to)) send(c,{t:'tp',p:pt,from:ws.uid});
      }
    } else if(m.t==='give'){
      // Relay admin command only; the game client must still enforce who can use it.
      broadcast(ws.room,{t:'give',from:ws.uid,to:m.to,item:String(m.item||'').slice(0,48),n:Math.max(1,Math.min(5000,Number(m.n)||1))});
    }
  });
  ws.on('close',()=>remove(ws)); ws.on('error',()=>remove(ws));
});
setInterval(()=>{for(const ws of wss.clients){if(ws.isAlive===false){ws.terminate();continue;}ws.isAlive=false;ws.ping();}},25000);
wss.on('connection',ws=>{ws.isAlive=true;ws.on('pong',()=>ws.isAlive=true);});
server.listen(PORT,'0.0.0.0',()=>console.log(`Boom Survival relay listening on ${PORT} | max ${MAX_PLAYERS}`));
