const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Réglages ----------
const DEFAULT_THRESHOLD = 100;
const MIN_THRESHOLD = 20;
const MAX_THRESHOLD = 500;
const MAX_PLAYERS = 8;
const STAR = 'S'; // carte Étoile (joker)

const rooms = {};

// ---------- Utilitaires ----------
const cv = (v) => (v === STAR ? 20 : v); // valeur en points d'une carte
const lab = (v) => (v === STAR ? '⭐' : String(v));

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const pick = (a) => a[Math.floor(Math.random() * a.length)];

function rnd(n) {
  const L = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length: n }, () => L[Math.floor(Math.random() * L.length)]).join('');
}
function genCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => L[Math.floor(Math.random() * L.length)]).join(''); } while (rooms[c]);
  return c;
}
function log(room, text) {
  room.log.push(text);
  if (room.log.length > 50) room.log.shift();
}

function buildDeck(ext) {
  const d = [];
  const add = (v, n) => { for (let i = 0; i < n; i++) d.push(v); };
  add(-2, 5); add(-1, 10); add(0, 15);
  for (let v = 1; v <= 12; v++) add(v, 10);       // jeu de base : 150 cartes
  if (ext) { add(13, 10); add(-4, 1); add(STAR, 3); } // extension : +14 cartes
  return shuffle(d);
}

// "id" = identifiant SECRET (jamais diffusé), "pub" = identifiant public
function newPlayer(id, name) {
  return {
    id, pub: rnd(8), name, socketId: null, connected: false,
    grid: [], peek: new Set(), flips: 0,
    total: 0, lastRound: 0, lastRaw: 0, doubled: false, lastChat: 0,
  };
}
const pubId = (room, id) => { const p = room.players.find((x) => x.id === id); return p ? p.pub : null; };
const cur = (room) => room.players.find((p) => p.id === room.active);
const hiddenIdx = (p) => p.grid.map((c, i) => (c && !c.up ? i : -1)).filter((i) => i >= 0);
const filledIdx = (p) => p.grid.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
const visSum = (p) => p.grid.reduce((s, c) => s + (c && c.up ? cv(c.v) : 0), 0);
const rawSum = (p) => p.grid.reduce((s, c) => s + (c ? cv(c.v) : 0), 0);
const isDone = (p) => p.grid.every((c) => !c || c.up);

function fx(room, data) { io.to(room.code).emit('fx', data); }

// ---------- Vue envoyée à chaque joueur ----------
function viewFor(room, pid) {
  const me = room.players.find((p) => p.id === pid);
  return {
    code: room.code, phase: room.phase, round: room.round, threshold: room.threshold, ext: room.ext,
    hostId: pubId(room, room.hostId), youId: me.pub,
    active: room.active ? pubId(room, room.active) : null,
    stage: room.stage, held: room.held, heldFrom: room.heldFrom,
    deckCount: room.deck.length,
    discardTop: room.discard.length ? room.discard[room.discard.length - 1] : null,
    endTrigger: room.endTrigger ? pubId(room, room.endTrigger) : null,
    players: room.players.map((p) => ({
      id: p.pub, name: p.name, connected: p.connected, flips: p.flips,
      total: p.total, lastRound: p.lastRound, lastRaw: p.lastRaw, doubled: p.doubled,
      vis: visSum(p),
      grid: p.grid.map((c, i) => {
        if (!c) return null;
        if (c.up) return { v: c.v, up: true };
        // seul le joueur concerné voit les cartes qu'il a regardées avec un 13
        return p === me && p.peek.has(i) ? { up: false, seen: c.v } : { up: false };
      }),
    })),
    winners: room.winners.map((id) => pubId(room, id)),
    log: room.log.slice(-8),
  };
}
function broadcast(room) {
  for (const p of room.players) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', viewFor(room, p.id));
  }
}

// ---------- Logique de jeu ----------
function startRound(room) {
  room.round++;
  room.deck = buildDeck(room.ext);
  room.discard = [];
  room.held = null; room.heldFrom = null; room.stage = null; room.active = null;
  room.endTrigger = null; room.lastLeft = []; room.winners = [];
  for (const p of room.players) {
    p.grid = Array.from({ length: 12 }, () => ({ v: room.deck.pop(), up: false }));
    p.peek = new Set(); p.flips = 0; p.lastRound = 0; p.lastRaw = 0; p.doubled = false;
  }
  room.discard.push(room.deck.pop());
  room.phase = 'setup';
  log(room, `Manche ${room.round} : chacun retourne 2 cartes.`);
  broadcast(room);
}

function startTurns(room) {
  let best = room.players[0], bs = -Infinity;
  for (const p of room.players) { const s = visSum(p); if (s > bs) { bs = s; best = p; } }
  room.phase = 'turn'; room.active = best.id; room.stage = 'draw';
  log(room, `${best.name} commence (${bs} points visibles).`);
  broadcast(room);
}

function drawCard(room) {
  if (room.deck.length === 0) {
    if (room.discard.length <= 1) return undefined;
    const top = room.discard.pop();
    room.deck = shuffle(room.discard);
    room.discard = [top];
    log(room, 'La pioche est vide : la défausse est remélangée.');
  }
  return room.deck.pop();
}

function doSwap(room, p, idx) {
  const old = p.grid[idx].v;
  const v = room.held;
  p.grid[idx] = { v, up: true };
  p.peek.delete(idx);
  room.discard.push(old);
  room.held = null; room.heldFrom = null;
  log(room, `${p.name} pose un ${lab(v)} et défausse un ${lab(old)}.`);
  fx(room, { type: 'reveal', how: 'swap', playerId: p.pub, name: p.name, idx, v });
  afterReveal(room, p, v);
}

function doFlip(room, p, idx) {
  const c = p.grid[idx];
  c.up = true;
  p.peek.delete(idx);
  log(room, `${p.name} retourne un ${lab(c.v)}.`);
  fx(room, { type: 'reveal', how: 'flip', playerId: p.pub, name: p.name, idx, v: c.v });
  afterReveal(room, p, c.v);
}

function afterReveal(room, p, v) {
  if (v === 13 && hiddenIdx(p).length > 0) {
    room.stage = 'peek';
    log(room, `${p.name} révèle un 13 : il regarde une de ses cartes cachées.`);
    return broadcast(room);
  }
  resolveTurn(room);
}

// Colonne éliminée : 3 cartes visibles identiques (l'Étoile remplace n'importe quelle valeur)
function checkColumns(room, p) {
  for (let c = 0; c < 4; c++) {
    const ids = [c, c + 4, c + 8];
    const cs = ids.map((i) => p.grid[i]);
    if (cs.some((x) => !x || !x.up)) continue;
    const vals = new Set(cs.map((x) => x.v).filter((v) => v !== STAR));
    if (vals.size > 1) continue;
    const cards = cs.map((x) => x.v);
    ids.forEach((i) => { p.grid[i] = null; p.peek.delete(i); });
    room.discard.push(...cards);
    log(room, `${p.name} élimine une colonne (${cards.map(lab).join(' · ')}) !`);
    fx(room, { type: 'elim', playerId: p.pub, name: p.name, col: c, cards });
  }
}

function resolveTurn(room) {
  const p = cur(room);
  checkColumns(room, p);
  if (!room.endTrigger) {
    if (isDone(p)) {
      room.endTrigger = p.id;
      const i = room.players.indexOf(p);
      room.lastLeft = room.players.map((_, k) => room.players[(i + 1 + k) % room.players.length])
        .filter((x) => x !== p).map((x) => x.id);
      log(room, `${p.name} a retourné toute sa grille : dernier tour pour les autres !`);
    }
  } else {
    room.lastLeft = room.lastLeft.filter((id) => id !== p.id);
  }
  if (room.endTrigger && room.lastLeft.length === 0) return endRound(room);
  const i = room.players.indexOf(p);
  room.active = room.players[(i + 1) % room.players.length].id;
  room.stage = 'draw'; room.held = null; room.heldFrom = null;
  broadcast(room);
}

function endRound(room) {
  for (const p of room.players) {
    p.grid.forEach((c) => { if (c) c.up = true; });
    p.peek.clear();
    p.lastRaw = rawSum(p); p.lastRound = p.lastRaw; p.doubled = false;
  }
  const trig = room.players.find((p) => p.id === room.endTrigger);
  if (trig) {
    const others = room.players.filter((p) => p !== trig).map((p) => p.lastRaw);
    // Celui qui termine doit avoir le score STRICTEMENT le plus bas, sinon son score (positif) est doublé
    if (trig.lastRaw > 0 && trig.lastRaw >= Math.min(...others)) {
      trig.doubled = true; trig.lastRound = trig.lastRaw * 2;
      log(room, `${trig.name} n'a pas le score le plus bas : son score est doublé !`);
      fx(room, { type: 'doubled', playerId: trig.pub, name: trig.name, pts: trig.lastRound });
    }
  }
  for (const p of room.players) p.total += p.lastRound;
  room.active = null; room.stage = null; room.held = null; room.heldFrom = null;
  if (room.players.some((p) => p.total >= room.threshold)) {
    const min = Math.min(...room.players.map((p) => p.total));
    room.winners = room.players.filter((p) => p.total === min).map((p) => p.id);
    room.phase = 'gameEnd';
    log(room, 'Fin de partie !');
  } else {
    room.phase = 'roundEnd';
    log(room, 'Fin de manche.');
  }
  broadcast(room);
}

// Joue automatiquement à la place d'un joueur déconnecté
function autoPlay(room) {
  const p = cur(room);
  if (!p || room.phase !== 'turn') return;
  const same = () => room.phase === 'turn' && room.active === p.id;
  if (room.stage === 'draw') {
    const c = drawCard(room);
    if (c === undefined) return;
    room.held = c; room.heldFrom = 'deck'; room.stage = 'hold';
  }
  if (same() && room.stage === 'hold') {
    const hid = hiddenIdx(p);
    if (hid.length && room.heldFrom === 'deck') {
      room.discard.push(room.held); room.held = null; room.heldFrom = null; room.stage = 'flip';
    } else {
      return doSwap(room, p, pick(hid.length ? hid : filledIdx(p)));
    }
  }
  if (same() && room.stage === 'flip') {
    const hid = hiddenIdx(p);
    if (hid.length) doFlip(room, p, pick(hid));
    else resolveTurn(room);
    return;
  }
  if (same() && room.stage === 'peek') resolveTurn(room);
}

// ---------- Sockets ----------
function attach(socket, room, player) {
  player.socketId = socket.id;
  player.connected = true;
  socket.join(room.code);
  socket.data = { code: room.code, pid: player.id };
  clearTimeout(room.cleanup);
  socket.emit('chatHistory', room.chat);
}
function ctx(socket) {
  const d = socket.data;
  if (!d || !d.code) return null;
  const room = rooms[d.code];
  if (!room) return null;
  const p = room.players.find((x) => x.id === d.pid);
  return p ? { room, p } : null;
}
const myTurn = (room, p, stage) => room.phase === 'turn' && room.active === p.id && room.stage === stage;

io.on('connection', (socket) => {
  socket.on('createRoom', ({ name, playerId } = {}, cb) => {
    name = String(name || '').trim().slice(0, 16);
    if (!name || typeof playerId !== 'string') return cb({ ok: false, error: 'Prénom manquant' });
    const room = {
      code: genCode(), hostId: playerId, players: [], phase: 'lobby',
      deck: [], discard: [], held: null, heldFrom: null, stage: null, active: null,
      endTrigger: null, lastLeft: [], round: 0, winners: [], log: [],
      threshold: DEFAULT_THRESHOLD, ext: true, chat: [], chatSeq: 0,
    };
    rooms[room.code] = room;
    const p = newPlayer(playerId, name);
    room.players.push(p);
    attach(socket, room, p);
    log(room, `${name} a créé la partie.`);
    cb({ ok: true, code: room.code });
    broadcast(room);
  });

  socket.on('joinRoom', ({ code, name, playerId } = {}, cb) => {
    code = String(code || '').toUpperCase().trim();
    name = String(name || '').trim().slice(0, 16);
    const room = rooms[code];
    if (!room) return cb({ ok: false, error: 'Session introuvable' });
    if (typeof playerId !== 'string') return cb({ ok: false, error: 'Identifiant invalide' });
    let p = room.players.find((x) => x.id === playerId);
    if (!p) {
      if (!name) return cb({ ok: false, error: 'Prénom manquant' });
      if (room.phase !== 'lobby') return cb({ ok: false, error: 'La partie a déjà commencé' });
      if (room.players.length >= MAX_PLAYERS) return cb({ ok: false, error: `Partie pleine (${MAX_PLAYERS} max)` });
      if (room.players.some((x) => x.name.toLowerCase() === name.toLowerCase()))
        return cb({ ok: false, error: 'Ce prénom est déjà pris' });
      p = newPlayer(playerId, name);
      room.players.push(p);
      log(room, `${name} a rejoint la partie.`);
    }
    attach(socket, room, p);
    cb({ ok: true, code });
    broadcast(room);
  });

  socket.on('setThreshold', (v) => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    if (p.id !== room.hostId || !['lobby', 'roundEnd', 'gameEnd'].includes(room.phase)) return;
    v = Math.round(Number(v));
    if (!Number.isFinite(v)) return;
    room.threshold = Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, v));
    broadcast(room);
  });

  socket.on('setExt', (v) => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    if (p.id !== room.hostId || !['lobby', 'roundEnd', 'gameEnd'].includes(room.phase)) return;
    room.ext = !!v;
    broadcast(room);
  });

  socket.on('chat', (text) => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!text) return;
    const now = Date.now();
    if (now - p.lastChat < 500) return;
    p.lastChat = now;
    const msg = { id: ++room.chatSeq, from: p.pub, name: p.name, text };
    room.chat.push(msg);
    if (room.chat.length > 100) room.chat.shift();
    io.to(room.code).emit('chatMsg', msg);
  });

  socket.on('start', () => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    if (room.phase !== 'lobby' || p.id !== room.hostId) return;
    room.players = room.players.filter((x) => x.connected);
    if (room.players.length < 2) return broadcast(room);
    startRound(room);
  });

  socket.on('setupFlip', (idx) => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    idx = Number(idx);
    if (room.phase !== 'setup' || p.flips >= 2) return;
    const slot = p.grid[idx];
    if (!slot || slot.up) return;
    slot.up = true; p.flips++;
    fx(room, { type: 'reveal', how: 'setup', playerId: p.pub, name: p.name, idx, v: slot.v });
    if (room.players.every((x) => x.flips >= 2)) startTurns(room);
    else broadcast(room);
  });

  socket.on('drawDeck', () => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    if (!myTurn(room, p, 'draw')) return;
    const card = drawCard(room);
    if (card === undefined) return;
    room.held = card; room.heldFrom = 'deck'; room.stage = 'hold';
    log(room, `${p.name} pioche un ${lab(card)}.`);
    fx(room, { type: 'draw', playerId: p.pub, v: card });
    broadcast(room);
  });

  socket.on('takeDiscard', () => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    if (!myTurn(room, p, 'draw') || room.discard.length === 0) return;
    room.held = room.discard.pop(); room.heldFrom = 'discard'; room.stage = 'hold';
    log(room, `${p.name} prend le ${lab(room.held)} de la défausse.`);
    fx(room, { type: 'draw', playerId: p.pub, v: room.held });
    broadcast(room);
  });

  socket.on('swap', (idx) => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    idx = Number(idx);
    if (!myTurn(room, p, 'hold') || !p.grid[idx]) return;
    doSwap(room, p, idx);
  });

  socket.on('discardHeld', () => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    if (!myTurn(room, p, 'hold') || room.heldFrom !== 'deck' || hiddenIdx(p).length === 0) return;
    room.discard.push(room.held);
    log(room, `${p.name} défausse son ${lab(room.held)} et doit retourner une carte.`);
    room.held = null; room.heldFrom = null; room.stage = 'flip';
    broadcast(room);
  });

  socket.on('flip', (idx) => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    idx = Number(idx);
    if (!myTurn(room, p, 'flip')) return;
    const slot = p.grid[idx];
    if (!slot || slot.up) return;
    doFlip(room, p, idx);
  });

  socket.on('peek', (idx) => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    idx = Number(idx);
    if (!myTurn(room, p, 'peek')) return;
    const slot = p.grid[idx];
    if (!slot || slot.up) return;
    p.peek.add(idx);
    fx(room, { type: 'peeked', playerId: p.pub, name: p.name });
    resolveTurn(room);
  });

  socket.on('nextRound', () => {
    const c = ctx(socket); if (!c) return;
    if (c.room.phase === 'roundEnd') startRound(c.room);
  });

  socket.on('newGame', () => {
    const c = ctx(socket); if (!c) return;
    const { room } = c;
    if (room.phase !== 'gameEnd') return;
    room.round = 0;
    room.players.forEach((p) => { p.total = 0; });
    startRound(room);
  });

  socket.on('forceAbsent', () => {
    const c = ctx(socket); if (!c) return;
    const { room } = c;
    if (room.phase === 'setup') {
      for (const p of room.players) {
        if (p.connected) continue;
        while (p.flips < 2) {
          const hid = hiddenIdx(p);
          if (!hid.length) break;
          const idx = pick(hid);
          p.grid[idx].up = true; p.flips++;
        }
      }
      if (room.players.every((x) => x.flips >= 2)) startTurns(room);
      else broadcast(room);
    } else if (room.phase === 'turn') {
      const a = cur(room);
      if (a && !a.connected) autoPlay(room);
    }
  });

  socket.on('disconnect', () => {
    const c = ctx(socket); if (!c) return;
    const { room, p } = c;
    if (p.socketId !== socket.id) return;
    p.connected = false;
    broadcast(room);
    if (!room.players.some((x) => x.connected)) {
      room.cleanup = setTimeout(() => delete rooms[room.code], 2 * 3600 * 1000);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Skyjo lancé sur http://localhost:${PORT}`));