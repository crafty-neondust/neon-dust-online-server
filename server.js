/*
 * NEON DUST — سيرفر الأونلاين (المرحلة الأولى): غرف خاصة برمز دعوة.
 *
 * - إنشاء غرفة -> رمز قصير (5 حروف)، دخول بالرمز، قائمة لاعبين (اسم + بطل).
 * - المضيف يبدأ الماتش. المزامنة: موضع/اتجاه/سلاح/صحة عند ~15Hz.
 * - الإصابات: العميل يبلّغ، والسيرفر يتحقق (مسافة + خط نظر من كولايدرز
 *   الخريطة + معدل إطلاق) ويحسب الضرر من جدوله هو — مش من العميل.
 * - مفيش حسابات على السيرفر لسه: الاسم والبطل بييجوا من حساب اللاعب
 *   المحلي على جهازه، والسيرفر بيخزنهم للجلسة بس.
 *
 * التشغيل: node server.js   (PORT من البيئة، الافتراضي 8787)
 * الصحة: GET /  -> {"ok":true,...}
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const MAX_PLAYERS = 10;
const KILL_TARGET = 15;
const MATCH_SECONDS = +process.env.MATCH_SECONDS || 180;
const RESPAWN_SECONDS = 1.7; // نفس respawnDelay في نواة اللعبة
const MAX_HP = 100;
const ARENA_RADIUS = 165;
const TICK_MS = 66; // ~15Hz
const HEROES = ['sadeem', 'laheeb', 'waha', 'sakhr', 'sarab'];
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/* جدول الأسلحة على السيرفر: الضرر والمدى ومعدل الإطلاق من إعدادات
   اللعبة (js/config.js) لكن بضرر مضبوط على صحة 100 للاعبين. */
const WEAPONS = {
  rifle:   { damage: 16, range: 160, fireInterval: 0.125, pellets: 1 },
  smg:     { damage: 9,  range: 110, fireInterval: 0.07,  pellets: 1 },
  shotgun: { damage: 7,  range: 60,  fireInterval: 0.85,  pellets: 8 },
  sniper:  { damage: 85, range: 260, fireInterval: 1.35,  pellets: 1 },
  pistol:  { damage: 14, range: 120, fireInterval: 0.24,  pellets: 1 },
  blade:   { damage: 55, range: 3.1, fireInterval: 0.5,   pellets: 1, melee: true },
  pulse:   { damage: 25, range: 16,  fireInterval: 16,    pellets: 1, ability: true }
};

/* ---------- بيانات الخريطة (كولايدرز + نقاط بداية) ---------- */
let colliders = [];
let spawns = [];
(function loadMap() {
  const candidates = [
    process.env.MAP_DATA,
    path.join(__dirname, '..', 'game', 'js', 'map-data.js'),
    path.join(__dirname, 'map-data.js')
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const src = fs.readFileSync(file, 'utf8');
      const sandbox = { window: {} };
      vm.createContext(sandbox);
      vm.runInContext(src, sandbox, { timeout: 2000 });
      const data = sandbox.window.ND_MAP_DATA;
      if (!data) continue;
      // كل الكولايدرز بارتفاعاتها + بلاطات الأدوار كصناديق حجب نظر بين الأدوار
      colliders = (data.colliders || []).map((c) => c.core).filter(Boolean);
      (data.plates || []).forEach((p) => {
        if (/_top$/.test(p.name || '')) return;
        const th = p.th || 0.25;
        if (p.type === 'circle') colliders.push({ type: 'circle', x: p.x, z: p.z, r: p.r, y0: p.y - th, y1: p.y });
        else colliders.push({ type: 'box', x: p.x, z: p.z, hw: p.hw, hd: p.hd, cos: p.cos, sin: p.sin, y0: p.y - th, y1: p.y });
      });
      colliders.forEach((c) => {
        const ex = c.type === 'circle' ? c.r : Math.abs(c.hw * (c.cos || 1)) + Math.abs(c.hd * (c.sin || 0));
        const ez = c.type === 'circle' ? c.r : Math.abs(c.hw * (c.sin || 0)) + Math.abs(c.hd * (c.cos || 1));
        c._x0 = c.x - ex; c._x1 = c.x + ex; c._z0 = c.z - ez; c._z1 = c.z + ez;
      });
      spawns = (data.spawns || []).map((s) => ({ x: s.pos[0], z: -s.pos[1] }));
      console.log(`[map] loaded ${colliders.length} LOS boxes, ${spawns.length} spawns from ${file}`);
      return;
    } catch (e) { /* جرّب اللي بعده */ }
  }
  console.warn('[map] map-data.js not found — line-of-sight validation disabled, using ring spawns');
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    spawns.push({ x: Math.cos(a) * 120, z: Math.sin(a) * 120 });
  }
})();

function segHitsBox(x1, z1, x2, z2, c, pad) {
  const hw = c.hw + pad, hd = c.hd + pad;
  const cos = c.cos != null ? c.cos : 1, sin = c.sin != null ? c.sin : 0;
  const ax = (x1 - c.x) * cos - (z1 - c.z) * sin, az = (x1 - c.x) * sin + (z1 - c.z) * cos;
  const bx = (x2 - c.x) * cos - (z2 - c.z) * sin, bz = (x2 - c.x) * sin + (z2 - c.z) * cos;
  const dx = bx - ax, dz = bz - az;
  let tmin = 0, tmax = 1;
  if (Math.abs(dx) < 1e-9) { if (ax < -hw || ax > hw) return false; }
  else {
    const t1 = (-hw - ax) / dx, t2 = (hw - ax) / dx;
    tmin = Math.max(tmin, Math.min(t1, t2)); tmax = Math.min(tmax, Math.max(t1, t2));
    if (tmin > tmax) return false;
  }
  if (Math.abs(dz) < 1e-9) { if (az < -hd || az > hd) return false; }
  else {
    const t3 = (-hd - az) / dz, t4 = (hd - az) / dz;
    tmin = Math.max(tmin, Math.min(t3, t4)); tmax = Math.min(tmax, Math.max(t3, t4));
    if (tmin > tmax) return false;
  }
  return true;
}
function segHitsObb(ax, az, bx, bz, w) {
  // حوّل القطعة لإحداثيات الجدار المحلية واختبر ضد صندوق محوري
  const cos = Math.cos(-w.yaw), sin = Math.sin(-w.yaw);
  const lax = (ax - w.x) * cos - (az - w.z) * sin;
  const laz = (ax - w.x) * sin + (az - w.z) * cos;
  const lbx = (bx - w.x) * cos - (bz - w.z) * sin;
  const lbz = (bx - w.x) * sin + (bz - w.z) * cos;
  return segHitsBox(lax, laz, lbx, lbz, { x: 0, z: 0, hw: w.hw, hd: w.hd }, 0.02);
}
function losPointBlocked(x, z, y) {
  for (const c of colliders) {
    const y0 = c.y0 != null ? c.y0 : -10, y1 = c.y1 != null ? c.y1 : 1e9;
    if (y < y0 - 0.03 || y > y1 + 0.03) continue;
    if (x < c._x0 - 0.05 || x > c._x1 + 0.05 || z < c._z0 - 0.05 || z > c._z1 + 0.05) continue;
    if (c.type === 'circle') {
      const dx = x - c.x, dz = z - c.z, m = c.r + 0.05;
      if (dx * dx + dz * dz < m * m) return true;
    } else if (segHitsBox(x, z, x, z, c, 0.05)) return true;
  }
  return false;
}
function losClear(x1, z1, x2, z2, room, y1, y2) {
  const ey1 = y1 == null ? 1.68 : y1, ey2 = y2 == null ? ey1 : y2;
  const dist = Math.hypot(x2 - x1, z2 - z1);
  const steps = Math.max(1, Math.ceil(dist / 0.6));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (losPointBlocked(x1 + (x2 - x1) * t, z1 + (z2 - z1) * t, ey1 + (ey2 - ey1) * t)) return false;
  }
  if (room && room.walls) {
    const now = Date.now();
    for (const w of room.walls) {
      if (w.expiresAt > now && segHitsObb(x1, z1, x2, z2, w)) return false;
    }
  }
  return true;
}
function spawnYaw(s) { return Math.atan2(s.x, s.z); } // مواجهة مركز المدينة زي اللعبة
function pickSpawn(room, avoidPlayer) {
  let best = spawns[0], bestScore = -1;
  for (const s of spawns) {
    let minD = 1e9;
    for (const p of room.players.values()) {
      if (!p.alive || p === avoidPlayer) continue;
      minD = Math.min(minD, Math.hypot(p.pos.x - s.x, p.pos.z - s.z));
    }
    if (minD > bestScore) { bestScore = minD; best = s; }
  }
  return { x: best.x, z: best.z, yaw: spawnYaw(best) };
}

/* ---------- الغرف ---------- */
const rooms = new Map();
let nextPlayerId = 1;

function makeCode() {
  for (let tries = 0; tries < 200; tries++) {
    let code = '';
    for (let i = 0; i < 5; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  return 'ND' + Date.now().toString(36).slice(-3).toUpperCase();
}
function sanitizeName(raw) {
  let name = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 20);
  if (name.length < 2) name = 'لاعب';
  return name;
}
function uniqueName(room, name) {
  const taken = new Set([...room.players.values()].map((p) => p.name));
  if (!taken.has(name)) return name;
  for (let i = 2; i < 99; i++) if (!taken.has(`${name} #${i}`)) return `${name} #${i}`;
  return name;
}
function sanitizeHero(raw) { return HEROES.includes(raw) ? raw : 'sadeem'; }

function send(player, msg) {
  if (player && player.ws && player.ws.readyState === 1) {
    try { player.ws.send(JSON.stringify(msg)); } catch (e) {}
  }
}
function broadcast(room, msg, exceptId) {
  for (const p of room.players.values()) if (p.id !== exceptId) send(p, msg);
}
function publicPlayer(p) {
  return { id: p.id, name: p.name, hero: p.hero, host: p.host, kills: p.kills, deaths: p.deaths };
}
function roomMsg(room, forPlayer) {
  return {
    t: 'room', code: room.code, you: forPlayer ? forPlayer.id : null,
    youToken: forPlayer ? forPlayer.token : null,
    host: room.hostId, phase: room.phase,
    players: [...room.players.values()].map(publicPlayer),
    maxPlayers: MAX_PLAYERS
  };
}
function broadcastRoom(room) {
  for (const p of room.players.values()) send(p, roomMsg(room, p));
}
function scoresOf(room) {
  const cur = [...room.players.values()].map((p) => ({ id: p.id, name: p.name, hero: p.hero, kills: p.kills, deaths: p.deaths }));
  const ids = new Set(cur.map((p) => p.id));
  for (const [id, sc] of room.scoreArchive) if (!ids.has(id)) cur.push(sc);
  return cur;
}

function newPlayer(ws, name, hero) {
  return {
    id: 'p' + (nextPlayerId++), ws, name, hero, host: false, room: null,
    token: Array.from({ length: 16 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join(''),
    connected: true, disconnectedAt: 0,
    pos: { x: 0, y: 1.68, z: 120 }, yaw: 0, pitch: 0, weapon: 'rifle',
    moving: false, sprint: false, crouch: false,
    alive: false, hp: MAX_HP, kills: 0, deaths: 0,
    lastStateAt: 0, lastFireAt: 0, lastHitAt: 0, hitsThisShot: 0,
    downAt: 0, respawnSpawn: null, healCharges: 3, healingUntil: 0, healLeft: 0,
    stateCount: 0, stateWindowAt: 0
  };
}

function createRoom(player) {
  const code = makeCode();
  const room = {
    code, hostId: player.id, players: new Map(), phase: 'lobby',
    createdAt: Date.now(), endsAt: 0, tick: null, walls: [], scoreArchive: new Map()
  };
  rooms.set(code, room);
  joinRoom(room, player);
  return room;
}
function joinRoom(room, player) {
  player.name = uniqueName(room, player.name);
  player.room = room;
  player.host = room.hostId === player.id;
  room.players.set(player.id, player);
  if (room.phase === 'match') {
    // دخول متأخر أثناء ماتش شغال: يبدأ فورًا من نقطة بداية بعيدة
    resetForMatch(player);
    const spawn = pickSpawn(room, player);
    player.pos = { x: spawn.x, y: 1.68, z: spawn.z };
    player.yaw = spawn.yaw;
    player.alive = true;
    send(player, matchStartMsg(room, player, spawn));
    broadcast(room, { t: 'playerJoinedMatch', player: publicPlayer(player), spawn }, player.id);
  }
  broadcastRoom(room);
}
function resetForMatch(p) {
  p.kills = 0; p.deaths = 0; p.hp = MAX_HP; p.alive = false;
  p.healCharges = 3; p.healingUntil = 0; p.healLeft = 0;
  p.lastFireAt = 0; p.lastHitAt = 0; p.hitsThisShot = 0;
}
function matchStartMsg(room, player, spawn) {
  return {
    t: 'matchStart', code: room.code, you: player.id, spawn,
    players: [...room.players.values()].map(publicPlayer),
    timeLeft: Math.max(0, Math.round((room.endsAt - Date.now()) / 1000)),
    killTarget: KILL_TARGET, maxHp: MAX_HP, respawnSeconds: RESPAWN_SECONDS
  };
}
function startMatch(room) {
  room.phase = 'match';
  room.endsAt = Date.now() + MATCH_SECONDS * 1000;
  for (const p of room.players.values()) {
    resetForMatch(p);
    const spawn = pickSpawn(room, p);
    p.pos = { x: spawn.x, y: 1.68, z: spawn.z };
    p.yaw = spawn.yaw; p.pitch = 0; p.alive = true;
    send(p, matchStartMsg(room, p, spawn));
  }
  if (!room.tick) room.tick = setInterval(() => tickRoom(room), TICK_MS);
  broadcastRoom(room);
}
function endMatch(room, reason) {
  if (room.phase !== 'match') return;
  room.phase = 'lobby';
  const standings = scoresOf(room).sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
  const winner = standings.length && (standings.length === 1 || standings[0].kills > standings[1].kills) ? standings[0] : null;
  broadcast(room, { t: 'matchEnd', reason, standings, winnerId: winner ? winner.id : null });
  for (const p of room.players.values()) { p.alive = false; }
  broadcastRoom(room);
}
function tickRoom(room) {
  sweepDisconnected(room);
  if (room.walls && room.walls.length) {
    const nowW = Date.now();
    room.walls = room.walls.filter((w) => w.expiresAt > nowW);
  }
  if (room.phase !== 'match') return;
  const now = Date.now();
  // علاج تدريجي على السيرفر (نفس أرقام اللعبة: 55 صحة بمعدل 34/ث)
  for (const p of room.players.values()) {
    // علاج واحة التدريجي (+30 على 3 ثوانٍ) — ما بيوقفش بالضرر زي اللعبة
    if (p.alive && p.hotLeft > 0) {
      const step = Math.min(TICK_MS / 1000, p.hotLeft);
      p.hotLeft -= step;
      p.hp = Math.min(MAX_HP, p.hp + (p.hotRate || 10) * step);
    }
    if (p.alive && p.healingUntil > now && p.healLeft > 0) {
      const add = Math.min(p.healLeft, 34 * (TICK_MS / 1000), MAX_HP - p.hp);
      if (add > 0) { p.hp += add; p.healLeft -= add; }
      if (p.hp >= MAX_HP) p.healLeft = 0;
    }
  }
  broadcast(room, {
    t: 'snapshot',
    timeLeft: Math.max(0, Math.round((room.endsAt - now) / 1000)),
    players: [...room.players.values()].map((p) => ({
      id: p.id, x: +p.pos.x.toFixed(2), y: +p.pos.y.toFixed(2), z: +p.pos.z.toFixed(2),
      yaw: +p.yaw.toFixed(3), pitch: +p.pitch.toFixed(3), weapon: p.weapon,
      alive: p.alive, hp: Math.round(p.hp), moving: p.moving, sprint: p.sprint, crouch: p.crouch, inv: !!p.inv
    })),
    scores: scoresOf(room)
  });
  if (now >= room.endsAt) endMatch(room, 'انتهى وقت الماتش');
}
const DISCONNECT_GRACE_MS = 120000;
function handleDisconnect(player) {
  const room = player.room;
  if (!room || !player.connected) return;
  player.connected = false;
  player.disconnectedAt = Date.now();
  if (room.phase === 'match' && player.alive) {
    player.alive = false; // ما يتضربش وهو مقطوع — هيرجع من نقطة بداية
  }
  broadcast(room, { t: 'playerDisconnected', id: player.id, name: player.name }, player.id);
  if (room.phase === 'lobby' && room.hostId === player.id) {
    const next = [...room.players.values()].find((p) => p.connected);
    if (next) {
      room.hostId = next.id;
      for (const p of room.players.values()) p.host = p.id === next.id;
    }
  }
  broadcastRoom(room);
}
function sweepDisconnected(room) {
  const now = Date.now();
  for (const p of [...room.players.values()]) {
    if (!p.connected && now - p.disconnectedAt > DISCONNECT_GRACE_MS) removePlayer(p, 'timeout');
  }
}
function removePlayer(player, why) {
  if (player.room) player.room.scoreArchive.set(player.id, { id: player.id, name: player.name, hero: player.hero, kills: player.kills, deaths: player.deaths });
  const room = player.room;
  if (!room) return;
  room.players.delete(player.id);
  player.room = null;
  if (room.players.size === 0) {
    if (room.tick) clearInterval(room.tick);
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === player.id) {
    const next = room.players.values().next().value;
    room.hostId = next.id;
    for (const p of room.players.values()) p.host = p.id === next.id;
  }
  broadcast(room, { t: 'playerLeft', id: player.id, name: player.name, why: why || 'left' });
  if (room.phase === 'match' && room.players.size < 2) {
    endMatch(room, 'بقيت لوحدك في الغرفة');
  }
  broadcastRoom(room);
}

/* ---------- منطق الإصابات ---------- */
function handleHit(room, shooter, msg) {
  const now = Date.now();
  const target = room.players.get(msg.target);
  if (!target || target === shooter || !shooter.alive || !target.alive) return;
  const isPulse = msg.kind === 'pulse';
  const weaponId = isPulse ? 'pulse' : (WEAPONS[shooter.weapon] ? shooter.weapon : 'rifle');
  const w = WEAPONS[weaponId];
  if (isPulse) {
    if ((now - (shooter.lastPulseAt || 0)) / 1000 < 14) return;
    shooter.lastPulseAt = now;
    shooter.hitsThisShot = 99; // نبضة واحدة ممكن تصيب كذا لاعب في نفس اللحظة
  }
  // معدل إطلاق: ضربات الشوتجن (pellets) في نفس اللحظة مسموحة لحد عدد الـpellets
  const sinceHit = (now - shooter.lastHitAt) / 1000;
  if (isPulse) {
    // النبضة اتحققت فوق بكولداونها الخاص
  } else if (sinceHit < 0.06 && shooter.hitsThisShot < w.pellets) {
    shooter.hitsThisShot++;
  } else if (sinceHit >= w.fireInterval * 0.7) {
    shooter.hitsThisShot = 1;
  } else {
    return; // أسرع من معدل السلاح — تجاهل
  }
  shooter.lastHitAt = now;
  const dist = Math.hypot(target.pos.x - shooter.pos.x, target.pos.z - shooter.pos.z);
  const maxRange = w.range + (w.melee ? 1.5 : 3);
  if (dist > maxRange) return;
  if (!w.melee && !w.ability && !losClear(shooter.pos.x, shooter.pos.z, target.pos.x, target.pos.z, room, shooter.pos.y, target.pos.y)) return;
  if (w.ability && dist > w.range) return;

  target.hp -= w.damage;
  target.healingUntil = 0; target.healLeft = 0; // الضرر بيوقف الهيل
  const killed = target.hp <= 0;
  send(target, { t: 'damaged', from: shooter.id, amount: w.damage, hp: Math.max(0, Math.round(target.hp)) });
  send(shooter, { t: 'hitConfirm', target: target.id, hp: Math.max(0, Math.round(target.hp)), killed });
  if (killed) {
    target.hp = 0;
    target.alive = false;
    target.deaths++;
    target.downAt = now;
    shooter.kills++;
    const spawn = pickSpawn(room, target);
    target.respawnSpawn = spawn;
    broadcast(room, {
      t: 'down', victim: target.id, by: shooter.id,
      respawnAt: spawn, respawnIn: RESPAWN_SECONDS, scores: scoresOf(room)
    });
    if (shooter.kills >= KILL_TARGET) endMatch(room, 'وصل ' + shooter.name + ' لهدف الإسقاطات');
  }
}

/* ---------- HTTP + WebSocket ---------- */
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: true, service: 'neon-dust-online', rooms: rooms.size, version: 1 }));
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  let player = null;
  ws._lastSeen = Date.now();
  ws.on('pong', () => { ws._lastSeen = Date.now(); });

  ws.on('message', (raw) => {
    try { handleMessage(raw); } catch (e) { console.error('[msg-error]', e && e.message); }
  });
  function handleMessage(raw) {
    ws._lastSeen = Date.now();
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'ping') { try { ws.send(JSON.stringify({ t: 'pong', ts: msg.ts })); } catch (e) {} return; }

    if (msg.t === 'resume') {
      const room = rooms.get(String(msg.code || '').trim().toUpperCase());
      const found = room ? [...room.players.values()].find((p) => p.token === msg.token && !p.connected) : null;
      if (!found) {
        try { ws.send(JSON.stringify({ t: 'error', code: 'resume-failed', msg: 'انتهت جلسة الغرفة — ادخل بالرمز من جديد' })); } catch (e) {}
        return;
      }
      player = found;
      player.ws = ws;
      player.connected = true;
      player.disconnectedAt = 0;
      ws._ndPlayer = player;
      send(player, roomMsg(room, player));
      if (room.phase === 'match') {
        player.hp = MAX_HP; player.healCharges = 3;
        const spawn = pickSpawn(room, player);
        player.pos = { x: spawn.x, y: 1.68, z: spawn.z };
        player.yaw = spawn.yaw; player.pitch = 0; player.alive = true;
        player.lastStateAt = Date.now();
        send(player, matchStartMsg(room, player, spawn));
        broadcast(room, { t: 'playerJoinedMatch', player: publicPlayer(player), spawn }, player.id);
      }
      broadcastRoom(room);
      return;
    }

    if (msg.t === 'create' || msg.t === 'join') {
      if (player && player.room) removePlayer(player, 'rejoin');
      player = newPlayer(ws, sanitizeName(msg.name), sanitizeHero(msg.hero));
      ws._ndPlayer = player;
      if (msg.t === 'create') {
        createRoom(player);
      } else {
        const code = String(msg.code || '').trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) { send(player, { t: 'error', msg: 'الرمز ده مش موجود — اتأكد من الحروف وجرّب تاني' }); return; }
        if (room.players.size >= MAX_PLAYERS) { send(player, { t: 'error', msg: 'الغرفة مليانة (10 لاعبين)' }); return; }
        joinRoom(room, player);
      }
      return;
    }
    if (!player || !player.room) return;
    const room = player.room;

    switch (msg.t) {
      case 'hero':
        player.hero = sanitizeHero(msg.hero);
        broadcastRoom(room);
        break;
      case 'start':
        if (room.hostId !== player.id) { send(player, { t: 'error', msg: 'المضيف بس هو اللي يبدأ الماتش' }); return; }
        if (room.phase === 'match') return;
        if (room.players.size < 2) { send(player, { t: 'error', msg: 'محتاج لاعب تاني على الأقل عشان الماتش يبدأ' }); return; }
        startMatch(room);
        break;
      case 'leave':
        removePlayer(player, 'left');
        break;
      case 'state': {
        if (room.phase !== 'match') return;
        const now = Date.now();
        // حد معدل: 40 رسالة حالة/ثانية كحد أقصى
        if (now - player.stateWindowAt > 1000) { player.stateWindowAt = now; player.stateCount = 0; }
        if (++player.stateCount > 40) return;
        const x = +msg.x, y = +msg.y, z = +msg.z;
        if (![x, y, z].every(Number.isFinite)) return;
        // تحقق سرعة بنظام رصيد حركة: الرصيد بيتملى 30م/ث (داش 13.5 + هامش)
        // وبيتصرف على قد الخطوة — كده العميل البطيء اللي رسائله بتتكوم
        // ما بيخسرش مسافة، والانتقال الفوري (teleport) بيتمنع برضه.
        const dt = Math.max(0, (now - (player.lastStateAt || now)) / 1000);
        player.lastStateAt = now;
        player.stateMsgs = (player.stateMsgs || 0) + 1;
        player.moveCredit = Math.min(45, (player.moveCredit || 0) + 30 * dt);
        const maxStep = player.moveCredit + 1.5;
        let nx = x, nz = z;
        const dx = nx - player.pos.x, dz = nz - player.pos.z;
        const d = Math.hypot(dx, dz);
        if (d > maxStep && d > 0) { nx = player.pos.x + dx / d * maxStep; nz = player.pos.z + dz / d * maxStep; }
        player.moveCredit = Math.max(0, player.moveCredit - Math.min(d, maxStep));
        const dc = Math.hypot(nx, nz);
        if (dc > ARENA_RADIUS) { nx *= ARENA_RADIUS / dc; nz *= ARENA_RADIUS / dc; }
        if (player.alive) { player.pos.x = nx; player.pos.z = nz; player.pos.y = Math.max(-3, Math.min(30, y)); }
        if (Number.isFinite(+msg.yaw)) player.yaw = +msg.yaw;
        if (Number.isFinite(+msg.pitch)) player.pitch = Math.max(-1.35, Math.min(1.35, +msg.pitch));
        if (WEAPONS[msg.weapon]) player.weapon = msg.weapon;
        player.moving = !!msg.moving; player.sprint = !!msg.sprint; player.crouch = !!msg.crouch; player.inv = !!msg.inv;
        break;
      }
      case 'fire': {
        if (room.phase !== 'match' || !player.alive) return;
        const now = Date.now();
        const w = WEAPONS[player.weapon] || WEAPONS.rifle;
        if ((now - player.lastFireAt) / 1000 < w.fireInterval * 0.7) return;
        player.lastFireAt = now;
        const dir = Array.isArray(msg.dir) ? msg.dir.map(Number) : [0, 0, -1];
        broadcast(room, {
          t: 'fire', from: player.id, weapon: player.weapon,
          pos: { x: player.pos.x, y: player.pos.y, z: player.pos.z },
          dir: dir.slice(0, 3)
        }, player.id);
        break;
      }
      case 'hit':
        if (room.phase === 'match') handleHit(room, player, msg);
        break;
      case 'wall': {
        if (room.phase !== 'match' || !player.alive) return;
        const kind = msg.kind === 'water' ? 'water' : 'sand';
        const needHero = kind === 'water' ? 'waha' : 'sakhr';
        if (player.hero !== needHero) return;
        const nowW = Date.now();
        const cdMs = kind === 'water' ? 12000 : 10000;
        if (nowW - (player.lastWallAt || 0) < cdMs * 0.85) return;
        player.lastWallAt = nowW;
        const dist = kind === 'water' ? 2.0 : 2.3;
        const fx = -Math.sin(player.yaw), fz = -Math.cos(player.yaw);
        const wall = {
          kind, x: player.pos.x + fx * dist, z: player.pos.z + fz * dist, yaw: player.yaw,
          hw: (kind === 'water' ? 3.4 : 4.6) / 2, hd: (kind === 'water' ? 0.4 : 0.55) / 2,
          expiresAt: nowW + (kind === 'water' ? 2500 : 5000)
        };
        room.walls.push(wall);
        broadcast(room, { t: 'wall', kind, x: wall.x, z: wall.z, yaw: wall.yaw }, player.id);
        if (kind === 'water') { player.hotLeft = 3; player.hotRate = 30 / 3; }
        return;
      }
      case 'heal': {
        if (room.phase !== 'match' || !player.alive) return;
        if (player.healCharges <= 0 || player.hp >= MAX_HP) return;
        player.healCharges--;
        player.healLeft = 55;
        player.healingUntil = Date.now() + 2200;
        break;
      }
      case 'respawned': {
        if (room.phase !== 'match' || player.alive) return;
        if (Date.now() - player.downAt < 1200) return; // لسه بدري
        const s = player.respawnSpawn || pickSpawn(room, player);
        player.pos = { x: s.x, y: 1.68, z: s.z };
        player.yaw = s.yaw; player.pitch = 0;
        player.hp = MAX_HP; player.alive = true; player.healCharges = 3;
        player.lastStateAt = Date.now();
        broadcast(room, { t: 'respawn', id: player.id, spawn: s });
        break;
      }
    }
  }

  ws.on('close', () => { if (ws._ndPlayer && ws._ndPlayer.ws === ws) handleDisconnect(ws._ndPlayer); });
  ws.on('error', () => { if (ws._ndPlayer && ws._ndPlayer.ws === ws) handleDisconnect(ws._ndPlayer); });
});

/* نبض متسامح: الأجهزة البطيئة ممكن تتجمد ثواني أثناء التحميل،
   فالفصل بعد 180 ثانية صمت كامل بس (أي رسالة أو pong بيجدد). */
if (process.env.ND_DEBUG) {
  setInterval(() => {
    for (const room of rooms.values()) {
      for (const p of room.players.values()) {
        console.log(`[dbg] ${room.code} ${p.id} pos=(${p.pos.x.toFixed(1)},${p.pos.z.toFixed(1)}) alive=${p.alive} msgs=${p.stateMsgs || 0} conn=${p.connected}`);
      }
    }
  }, 5000);
}
const heartbeat = setInterval(() => {
  for (const room of [...rooms.values()]) sweepDisconnected(room);
  const now = Date.now();
  wss.clients.forEach((ws) => {
    if (now - (ws._lastSeen || 0) > 180000) { ws.terminate(); return; }
    try { ws.ping(); } catch (e) {}
  });
}, 15000);
wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log(`[neon-dust-online] listening on :${PORT} (ws + http health)`);
});
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
