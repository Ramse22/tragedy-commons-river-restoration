'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

// ─── Constants ────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const START_BUDGET = 50;
const CONTRIB_MIN = 0;
const CONTRIB_MAX = 10;
const NUM_ROUNDS = 5;
const THRESHOLD_RATIOS = [0.3, 0.5, 0.7, 0.9];
const BONUS_BY_LEVEL = [-7, -4, 0, 5, 7];
const TAX_MIN_CONTRIB = 4;
const FINE_AMOUNT = 4;
const RESULTS_AUTO_ADVANCE_MS = 90_000;
const DISCUSSION_AUTO_ADVANCE_MS = 300_000; // 5 min safety

const LEVEL_LABELS = [
  'Effondrement écologique',
  'Dégradation',
  'Stabilité',
  'Amélioration',
  'Fort rétablissement',
];

// ─── Database ─────────────────────────────────────────────────────────────────
const db = new DatabaseSync('game.db');
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS rooms (
    room_code   TEXT PRIMARY KEY,
    created_at  INTEGER NOT NULL,
    started_at  INTEGER,
    ended_at    INTEGER,
    tax_enacted INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS players (
    player_id      TEXT PRIMARY KEY,
    room_code      TEXT NOT NULL,
    name           TEXT NOT NULL,
    joined_at      INTEGER NOT NULL,
    is_facilitator INTEGER DEFAULT 0,
    is_dropout     INTEGER DEFAULT 0,
    final_budget   REAL
  );
  CREATE TABLE IF NOT EXISTS rounds (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code               TEXT NOT NULL,
    round_number            INTEGER NOT NULL,
    total_contribution      REAL,
    efficiency_level        INTEGER,
    bonus_per_player        REAL,
    tax_active              INTEGER DEFAULT 0,
    tax_enacted_this_round  INTEGER DEFAULT 0,
    threshold_s1 REAL, threshold_s2 REAL, threshold_s3 REAL, threshold_s4 REAL,
    vote_yes_count INTEGER, vote_no_count INTEGER,
    completed_at INTEGER,
    UNIQUE(room_code, round_number)
  );
  CREATE TABLE IF NOT EXISTS player_rounds (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code     TEXT NOT NULL,
    player_id     TEXT NOT NULL,
    round_number  INTEGER NOT NULL,
    budget_before REAL NOT NULL,
    contribution  REAL,
    fine          REAL DEFAULT 0,
    bonus         REAL,
    budget_after  REAL,
    vote          INTEGER,
    UNIQUE(player_id, round_number)
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code    TEXT NOT NULL,
    player_id    TEXT NOT NULL,
    round_number INTEGER NOT NULL,
    message      TEXT NOT NULL,
    sent_at      INTEGER NOT NULL
  );
`);

const stmts = {
  insertRoom: db.prepare(`INSERT INTO rooms (room_code, created_at) VALUES (?, ?)`),
  updateRoomStarted: db.prepare(`UPDATE rooms SET started_at = ? WHERE room_code = ?`),
  updateRoomEnded: db.prepare(`UPDATE rooms SET ended_at = ?, tax_enacted = ? WHERE room_code = ?`),
  insertPlayer: db.prepare(`INSERT INTO players (player_id, room_code, name, joined_at, is_facilitator) VALUES (?, ?, ?, ?, ?)`),
  updatePlayerDropout: db.prepare(`UPDATE players SET is_dropout = 1 WHERE player_id = ?`),
  updateFinalBudget: db.prepare(`UPDATE players SET final_budget = ? WHERE player_id = ?`),
  insertRound: db.prepare(`
    INSERT OR REPLACE INTO rounds
      (room_code, round_number, total_contribution, efficiency_level, bonus_per_player,
       tax_active, tax_enacted_this_round, threshold_s1, threshold_s2, threshold_s3, threshold_s4,
       vote_yes_count, vote_no_count, completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `),
  insertPlayerRound: db.prepare(`
    INSERT OR REPLACE INTO player_rounds
      (room_code, player_id, round_number, budget_before, contribution, fine, bonus, budget_after, vote)
    VALUES (?,?,?,?,?,?,?,?,?)
  `),
  insertChat: db.prepare(`INSERT INTO chat_messages (room_code, player_id, round_number, message, sent_at) VALUES (?,?,?,?,?)`),
  getPlayerRounds: db.prepare(`SELECT * FROM player_rounds WHERE room_code = ? ORDER BY player_id, round_number`),
  getPlayers: db.prepare(`SELECT * FROM players WHERE room_code = ?`),
  getChatMessages: db.prepare(`SELECT * FROM chat_messages WHERE room_code = ? ORDER BY sent_at`),
};

// ─── In-memory rooms ──────────────────────────────────────────────────────────
// Map<roomCode, Room>
const rooms = new Map();

function makeRoom(code, facilitatorSocketId) {
  return {
    code,
    facilitatorSocketId,
    facilitatorPlayerId: null,
    facilitatorIsPlayer: false,
    phase: 'lobby',
    round: 1,
    taxEnacted: false,
    taxVoteR4Done: false,
    players: new Map(),       // socketId → Player
    playersByPlayerId: new Map(), // playerId → Player
    chatMessages: [],
    readySet: new Set(),
    contributionsThisRound: new Map(), // playerId → amount
    votesThisRound: new Map(),         // playerId → boolean
    expectedContributors: 0,
    expectedVoters: 0,
    roundHistory: [],
    resultsAckSet: new Set(),
    expectedAcks: 0,
    timers: {},
    disconnectGraceTimers: new Map(), // playerId → timeout — prevents page-transition false auto-submits
    createdAt: Date.now(),
  };
}

function makePlayer(socketId, playerId, name, isFacilitator) {
  return { socketId, playerId, name, budget: START_BUDGET, connected: true, isDropout: false, isFacilitator };
}

// ─── Game helpers ─────────────────────────────────────────────────────────────
function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function activePlayers(room) {
  return [...room.players.values()].filter(p => {
    if (p.isDropout || !p.connected) return false;
    if (p.isFacilitator && !room.facilitatorIsPlayer) return false;
    return true;
  });
}

function allPlayers(room) {
  return [...room.players.values()].filter(p => !p.isDropout);
}

function computeThresholds(n) {
  const maxTotal = CONTRIB_MAX * n;
  return THRESHOLD_RATIOS.map(r => r * maxTotal);
}

function classifyLevel(total, [S1, S2, S3, S4]) {
  if (total < S1) return 0;
  if (total < S2) return 1;
  if (total < S3) return 2;
  if (total < S4) return 3;
  return 4;
}

function getFirstPhaseForRound(round, taxEnacted) {
  if (round === 3) return 'discussion';
  if (round === 4) return 'vote';
  if (round === 5) return taxEnacted ? 'contribution' : 'vote';
  return 'contribution';
}

function clearTimer(room, name) {
  if (room.timers[name]) { clearTimeout(room.timers[name]); delete room.timers[name]; }
}

// ─── Phase transitions ────────────────────────────────────────────────────────
function enterPhase(io, room, phase) {
  clearTimer(room, 'results');
  clearTimer(room, 'discussion');

  room.phase = phase;
  room.readySet.clear();
  room.contributionsThisRound.clear();
  room.votesThisRound.clear();
  room.resultsAckSet.clear();

  const base = {
    phase,
    round: room.round,
    taxEnacted: room.taxEnacted,
  };

  if (phase === 'contribution') {
    room.expectedContributors = activePlayers(room).length;
    // Send each player their own budget privately, plus the common state
    for (const p of activePlayers(room)) {
      io.to(p.socketId).emit('game:phaseChanged', {
        ...base,
        budget: p.budget,
        taxActive: room.taxEnacted,
        facilitatorIsPlayer: room.facilitatorIsPlayer,
      });
    }
    // Also notify non-active (facilitator watching) with no budget
    for (const p of allPlayers(room)) {
      if (!p.connected) continue;
      if (p.isFacilitator && !activePlayers(room).includes(p)) {
        io.to(p.socketId).emit('game:phaseChanged', {
          ...base,
          facilitatorIsPlayer: room.facilitatorIsPlayer,
        });
      }
    }
  } else if (phase === 'vote') {
    room.expectedVoters = activePlayers(room).length;
    io.to(room.code).emit('game:phaseChanged', {
      ...base,
      taxMinContrib: TAX_MIN_CONTRIB,
      facilitatorIsPlayer: room.facilitatorIsPlayer,
    });
  } else if (phase === 'discussion') {
    io.to(room.code).emit('game:phaseChanged', {
      ...base,
      chatHistory: room.chatMessages,
      facilitatorPlayerId: room.facilitatorPlayerId,
      facilitatorIsPlayer: room.facilitatorIsPlayer,
    });
    room.timers.discussion = setTimeout(() => advanceFromDiscussion(io, room), DISCUSSION_AUTO_ADVANCE_MS);
  } else {
    io.to(room.code).emit('game:phaseChanged', base);
  }
}

function advanceFromDiscussion(io, room) {
  clearTimer(room, 'discussion');
  enterPhase(io, room, 'contribution');
}

function tallyVote(io, room) {
  const votes = [...room.votesThisRound.values()];
  const yesCount = votes.filter(Boolean).length;
  const noCount = votes.length - yesCount;
  const enacted = yesCount >= votes.length / 2;

  if (enacted) {
    room.taxEnacted = true;
    room.taxVoteR4Done = true;
  }
  if (room.round === 4) room.taxVoteR4Done = true;

  io.to(room.code).emit('game:voteResults', {
    round: room.round,
    yesCount,
    noCount,
    total: votes.length,
    enacted,
  });
}

function computePayoffs(room) {
  const active = activePlayers(room);
  const n = active.length;
  const thresholds = computeThresholds(n);

  let total = 0;
  for (const p of active) {
    total += room.contributionsThisRound.get(p.playerId) ?? 0;
  }

  const level = classifyLevel(total, thresholds);
  const bonus = BONUS_BY_LEVEL[level];
  const taxActive = room.taxEnacted;

  const playerResults = [];
  for (const p of active) {
    const contrib = room.contributionsThisRound.get(p.playerId) ?? 0;
    const budgetBefore = p.budget;
    const fine = (taxActive && contrib < TAX_MIN_CONTRIB && budgetBefore >= TAX_MIN_CONTRIB)
      ? FINE_AMOUNT : 0;
    const budgetAfter = Math.max(0, budgetBefore - contrib + bonus - fine);
    p.budget = budgetAfter;

    playerResults.push({
      playerId: p.playerId,
      name: p.name,
      contribution: contrib,
      budgetBefore,
      fine,
      bonus,
      budgetAfter,
    });
  }

  const voteResults = {};
  for (const [pid, v] of room.votesThisRound) {
    voteResults[pid] = v;
  }

  const roundRecord = {
    round: room.round,
    totalContribution: total,
    efficiencyLevel: level,
    bonusPerPlayer: bonus,
    taxActive,
    taxEnactedThisRound: !taxActive && room.taxEnacted,
    thresholds,
    playerResults,
    voteResults,
    yesCount: [...room.votesThisRound.values()].filter(Boolean).length,
    noCount: [...room.votesThisRound.values()].filter(v => !v).length,
  };

  room.roundHistory.push(roundRecord);
  return roundRecord;
}

function persistRound(room, record) {
  stmts.insertRound.run(
    room.code, record.round, record.totalContribution, record.efficiencyLevel,
    record.bonusPerPlayer, record.taxActive ? 1 : 0, record.taxEnactedThisRound ? 1 : 0,
    record.thresholds[0], record.thresholds[1], record.thresholds[2], record.thresholds[3],
    record.yesCount ?? null, record.noCount ?? null,
    Date.now()
  );

  for (const pr of record.playerResults) {
    const p = room.playersByPlayerId.get(pr.playerId);
    const vote = p ? room.votesThisRound.get(p.playerId) : undefined;
    stmts.insertPlayerRound.run(
      room.code, pr.playerId, record.round,
      pr.budgetBefore, pr.contribution, pr.fine, pr.bonus, pr.budgetAfter,
      vote != null ? (vote ? 1 : 0) : null
    );
  }
}

function buildFinalResults(room) {
  const allP = allPlayers(room);
  const finalBudgets = allP.map(p => ({ playerId: p.playerId, name: p.name, budget: p.budget }))
    .sort((a, b) => a.budget - b.budget);

  const avgContribsByRound = room.roundHistory.map(r => {
    const contribs = r.playerResults.map(pr => pr.contribution);
    return contribs.length ? contribs.reduce((a, b) => a + b, 0) / contribs.length : 0;
  });

  const lastRound = room.roundHistory[room.roundHistory.length - 1];

  return {
    finalBudgets,
    avgContribsByRound,
    avgContribsMean: avgContribsByRound.length
      ? avgContribsByRound.reduce((a, b) => a + b, 0) / avgContribsByRound.length
      : 0,
    efficiencyLevels: room.roundHistory.map(r => r.efficiencyLevel),
    riverState: lastRound?.efficiencyLevel ?? 0,
    roundHistory: room.roundHistory,
  };
}

function generateCSV(room) {
  const rows = [['player_id', 'name', 'budget_depart', 'tour', 'contribution',
    'contribution_totale_groupe', 'etat_riviere', 'bonus_malus', 'fine', 'budget_fin_tour', 'vote_tax']];

  for (const record of room.roundHistory) {
    for (const pr of record.playerResults) {
      rows.push([
        pr.playerId,
        pr.name,
        START_BUDGET,
        record.round,
        pr.contribution,
        record.totalContribution,
        LEVEL_LABELS[record.efficiencyLevel],
        pr.bonus,
        pr.fine,
        pr.budgetAfter,
        record.voteResults?.[pr.playerId] != null
          ? (record.voteResults[pr.playerId] ? 'oui' : 'non') : '',
      ]);
    }
  }

  return rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
}

function buildStateSync(room, forPlayer) {
  const state = {
    phase: room.phase,
    round: room.round,
    taxEnacted: room.taxEnacted,
    facilitatorIsPlayer: room.facilitatorIsPlayer,
    facilitatorPlayerId: room.facilitatorPlayerId,
    players: allPlayers(room).map(p => ({
      playerId: p.playerId,
      name: p.name,
      connected: p.connected,
      isFacilitator: p.isFacilitator,
    })),
    chatMessages: room.chatMessages,
    readyCount: room.readySet.size,
    totalPlayers: activePlayers(room).length,
    contributionCount: room.contributionsThisRound.size,
    voteCount: room.votesThisRound.size,
    expectedContributors: room.expectedContributors,
    expectedVoters: room.expectedVoters,
  };

  if (forPlayer) {
    state.budget = forPlayer.budget;
    state.isFacilitator = forPlayer.isFacilitator;
    state.playerId = forPlayer.playerId;
    state.name = forPlayer.name;
    state.hasSubmittedContribution = room.contributionsThisRound.has(forPlayer.playerId);
    state.hasVoted = room.votesThisRound.has(forPlayer.playerId);
    state.isReady = room.readySet.has(forPlayer.playerId);
  }

  return state;
}

// ─── HTTP + Socket.IO setup ───────────────────────────────────────────────────
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (_, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/room', (_, res) => res.sendFile(path.join(__dirname, 'public', 'room.html')));
app.get('/game', (_, res) => res.sendFile(path.join(__dirname, 'public', 'game.html')));
app.get('/health', (_, res) => res.json({ ok: true, rooms: rooms.size }));

// ─── Socket.IO handlers ───────────────────────────────────────────────────────
io.on('connection', (socket) => {

  // ── Create Room ──────────────────────────────────────────────────────────
  socket.on('lobby:createRoom', ({ facilitatorName, mode }) => {
    if (!facilitatorName?.trim()) return socket.emit('room:error', { message: 'Nom requis.' });

    const code = generateRoomCode();
    const room = makeRoom(code, socket.id);
    const playerId = uuidv4();
    const player = makePlayer(socket.id, playerId, facilitatorName.trim(), true);
    room.players.set(socket.id, player);
    room.playersByPlayerId.set(playerId, player);
    room.facilitatorPlayerId = playerId;
    rooms.set(code, room);
    room.facilitatorIsPlayer = mode === 'player';

    socket.join(code);
    stmts.insertRoom.run(code, Date.now());
    stmts.insertPlayer.run(playerId, code, facilitatorName.trim(), Date.now(), 1);

    socket.emit('lobby:roomCreated', {
      roomCode: code,
      playerId,
      name: facilitatorName.trim(),
      isFacilitator: true,
      facilitatorIsPlayer: room.facilitatorIsPlayer,
    });
  });

  // ── Join Room ─────────────────────────────────────────────────────────────
  socket.on('lobby:joinRoom', ({ roomCode, playerName, playerId: existingId }) => {
    const room = rooms.get(roomCode?.toUpperCase());
    if (!room) return socket.emit('room:error', { message: 'Salle introuvable.' });
    if (room.phase !== 'lobby' && !existingId) return socket.emit('room:error', { message: 'La partie a déjà commencé.' });

    // Reconnect
    if (existingId && room.playersByPlayerId.has(existingId)) {
      const p = room.playersByPlayerId.get(existingId);
      room.players.delete(p.socketId);
      p.socketId = socket.id;
      p.connected = true;
      room.players.set(socket.id, p);
      socket.join(roomCode.toUpperCase());

      // Restore facilitator socket reference
      if (p.isFacilitator) room.facilitatorSocketId = socket.id;

      socket.emit('lobby:joinedRoom', {
        roomCode: room.code, playerId: p.playerId, name: p.name,
        isFacilitator: p.isFacilitator,
        players: allPlayers(room).map(q => ({
          playerId: q.playerId, name: q.name,
          connected: q.connected, isFacilitator: q.isFacilitator,
        })),
        phase: room.phase,
      });

      socket.to(room.code).emit('room:playerRejoined', { playerId: p.playerId, name: p.name });

      if (room.phase !== 'lobby') {
        socket.emit('game:stateSync', buildStateSync(room, p));
      }
      return;
    }

    // New join
    if (!playerName?.trim()) return socket.emit('room:error', { message: 'Nom requis.' });
    const playerId = uuidv4();
    const player = makePlayer(socket.id, playerId, playerName.trim(), false);
    room.players.set(socket.id, player);
    room.playersByPlayerId.set(playerId, player);
    socket.join(room.code);
    stmts.insertPlayer.run(playerId, room.code, playerName.trim(), Date.now(), 0);

    const playerList = allPlayers(room).map(p => ({
      playerId: p.playerId, name: p.name,
      connected: p.connected, isFacilitator: p.isFacilitator,
    }));

    socket.emit('lobby:joinedRoom', {
      roomCode: room.code, playerId, name: playerName.trim(),
      isFacilitator: false, players: playerList, phase: room.phase,
    });

    socket.to(room.code).emit('room:playerJoined', {
      playerId, name: playerName.trim(), connected: true, isFacilitator: false,
    });
  });

  // ── Start Game ────────────────────────────────────────────────────────────
  socket.on('room:startGame', () => {
    const room = findRoomBySocket(socket.id);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p?.isFacilitator) return socket.emit('room:error', { message: 'Action réservée au facilitateur.' });
    if (room.phase !== 'lobby') return;
    if (activePlayers(room).length < 2) return socket.emit('room:error', { message: 'Au moins 2 joueurs requis.' });

    stmts.updateRoomStarted.run(Date.now(), room.code);
    room.round = 1;
    enterPhase(io, room, 'contribution');
  });

  // ── Kick Player ───────────────────────────────────────────────────────────
  socket.on('room:kickPlayer', ({ targetPlayerId }) => {
    const room = findRoomBySocket(socket.id);
    if (!room) return;
    const me = room.players.get(socket.id);
    if (!me?.isFacilitator) return;
    const target = room.playersByPlayerId.get(targetPlayerId);
    if (!target || target.isFacilitator) return;

    target.isDropout = true;
    stmts.updatePlayerDropout.run(targetPlayerId);
    io.to(room.code).emit('room:playerLeft', { playerId: targetPlayerId, name: target.name, kicked: true });
    io.to(target.socketId).emit('room:kicked', {});
    checkPhaseAdvance(io, room);
  });

  // ── Submit Contribution ───────────────────────────────────────────────────
  socket.on('game:submitContribution', ({ amount }) => {
    const room = findRoomBySocket(socket.id);
    if (!room || room.phase !== 'contribution') return;
    const p = room.players.get(socket.id);
    if (!p || p.isDropout) return;
    if (room.contributionsThisRound.has(p.playerId)) return; // already submitted

    const clamped = Math.max(CONTRIB_MIN, Math.min(CONTRIB_MAX, Math.min(p.budget, Number(amount) || 0)));
    room.contributionsThisRound.set(p.playerId, clamped);

    const waiting = room.expectedContributors - room.contributionsThisRound.size;
    io.to(room.code).emit('game:contributionReceived', {
      playerId: p.playerId,
      submitted: room.contributionsThisRound.size,
      waiting: Math.max(0, waiting),
      total: room.expectedContributors,
    });

    checkPhaseAdvance(io, room);
  });

  // ── Submit Vote ───────────────────────────────────────────────────────────
  socket.on('game:submitVote', ({ voteYes }) => {
    const room = findRoomBySocket(socket.id);
    if (!room || room.phase !== 'vote') return;
    const p = room.players.get(socket.id);
    if (!p || p.isDropout) return;
    if (room.votesThisRound.has(p.playerId)) return;

    room.votesThisRound.set(p.playerId, Boolean(voteYes));

    const waiting = room.expectedVoters - room.votesThisRound.size;
    io.to(room.code).emit('game:voteReceived', {
      playerId: p.playerId,
      voted: room.votesThisRound.size,
      waiting: Math.max(0, waiting),
      total: room.expectedVoters,
    });

    checkPhaseAdvance(io, room);
  });

  // ── Discussion Ready ──────────────────────────────────────────────────────
  socket.on('game:discussionReady', () => {
    const room = findRoomBySocket(socket.id);
    if (!room || room.phase !== 'discussion') return;
    const p = room.players.get(socket.id);
    if (!p || p.isDropout) return;
    if (p.isFacilitator && !room.facilitatorIsPlayer) return; // observer uses forceAdvance instead

    room.readySet.add(p.playerId);
    io.to(room.code).emit('game:playerReady', {
      playerId: p.playerId,
      readyCount: room.readySet.size,
      totalCount: activePlayers(room).length,
    });

    checkPhaseAdvance(io, room);
  });

  // ── Send Chat Message ─────────────────────────────────────────────────────
  socket.on('game:sendChatMessage', ({ text }) => {
    const room = findRoomBySocket(socket.id);
    if (!room || room.phase !== 'discussion') return;
    const p = room.players.get(socket.id);
    if (!p || p.isDropout) return;
    const clean = String(text || '').trim().slice(0, 500);
    if (!clean) return;

    const isFacilitatorObserver = p.isFacilitator && !room.facilitatorIsPlayer;
    const msg = { playerId: p.playerId, name: p.name, text: clean, ts: Date.now(), isFacilitatorObserver };
    room.chatMessages.push(msg);
    stmts.insertChat.run(room.code, p.playerId, room.round, clean, msg.ts);
    io.to(room.code).emit('game:chatMessage', msg);
  });

  // ── Acknowledge Results ───────────────────────────────────────────────────
  socket.on('game:ackResults', () => {
    const room = findRoomBySocket(socket.id);
    if (!room || room.phase !== 'results') return;
    const p = room.players.get(socket.id);
    if (!p || p.isDropout) return;
    if (p.isFacilitator && !room.facilitatorIsPlayer) return; // observer uses forceAdvance instead

    room.resultsAckSet.add(p.playerId);
    checkPhaseAdvance(io, room);
  });

  // ── Request State (reconnect) ─────────────────────────────────────────────
  socket.on('game:requestState', ({ playerId }) => {
    const room = findRoomByPlayerId(playerId);
    if (!room) return;
    const p = room.playersByPlayerId.get(playerId);
    if (!p) return;

    // Cancel any pending grace-period auto-submit for this player
    if (room.disconnectGraceTimers.has(playerId)) {
      clearTimeout(room.disconnectGraceTimers.get(playerId));
      room.disconnectGraceTimers.delete(playerId);
    }

    // Update socket mapping
    if (p.socketId !== socket.id) {
      room.players.delete(p.socketId);
      p.socketId = socket.id;
      p.connected = true;
      room.players.set(socket.id, p);
      if (p.isFacilitator) room.facilitatorSocketId = socket.id;
      socket.join(room.code);
    }

    socket.emit('game:stateSync', buildStateSync(room, p));
  });

  // ── Facilitator: Force advance (any phase) ────────────────────────────────
  socket.on('facilitator:forceAdvance', () => {
    const room = findRoomBySocket(socket.id);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p?.isFacilitator) return;

    if (room.phase === 'discussion') {
      advanceFromDiscussion(io, room);
    } else if (room.phase === 'results') {
      advanceFromResults(io, room);
    } else if (room.phase === 'contribution') {
      // Auto-submit 0 for anyone who hasn't submitted yet
      for (const player of activePlayers(room)) {
        if (!room.contributionsThisRound.has(player.playerId)) {
          room.contributionsThisRound.set(player.playerId, 0);
        }
      }
      checkPhaseAdvance(io, room);
    } else if (room.phase === 'vote') {
      // Auto-vote no for anyone who hasn't voted
      for (const player of activePlayers(room)) {
        if (!room.votesThisRound.has(player.playerId)) {
          room.votesThisRound.set(player.playerId, false);
        }
      }
      checkPhaseAdvance(io, room);
    }
  });

  // ── Facilitator: Export CSV ───────────────────────────────────────────────
  socket.on('facilitator:exportCSV', () => {
    const room = findRoomBySocket(socket.id);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p?.isFacilitator) return;
    socket.emit('facilitator:csvData', { csv: generateCSV(room) });
  });

  // ── Disconnect ────────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const room = findRoomBySocket(socket.id);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;

    p.connected = false;
    socket.to(room.code).emit('room:playerLeft', { playerId: p.playerId, name: p.name, kicked: false });

    if (p.isDropout) return;
    const pid = p.playerId;

    // Use a grace period before auto-submitting defaults, so page-transition
    // disconnects (room.html → game.html) don't ghost-submit before the player reconnects.
    const delay = 8000;

    if (room.phase === 'contribution' && !room.contributionsThisRound.has(pid)) {
      room.disconnectGraceTimers.set(pid, setTimeout(() => {
        room.disconnectGraceTimers.delete(pid);
        if (!p.connected && !room.contributionsThisRound.has(pid) && room.phase === 'contribution') {
          room.contributionsThisRound.set(pid, 0);
          checkPhaseAdvance(io, room);
        }
      }, delay));
    }

    if (room.phase === 'vote' && !room.votesThisRound.has(pid)) {
      room.disconnectGraceTimers.set(pid, setTimeout(() => {
        room.disconnectGraceTimers.delete(pid);
        if (!p.connected && !room.votesThisRound.has(pid) && room.phase === 'vote') {
          room.votesThisRound.set(pid, false);
          checkPhaseAdvance(io, room);
        }
      }, delay));
    }

    if (room.phase === 'discussion' && !room.readySet.has(pid) && !(p.isFacilitator && !room.facilitatorIsPlayer)) {
      room.disconnectGraceTimers.set(pid, setTimeout(() => {
        room.disconnectGraceTimers.delete(pid);
        if (!p.connected && !room.readySet.has(pid) && room.phase === 'discussion') {
          room.readySet.add(pid);
          checkPhaseAdvance(io, room);
        }
      }, delay));
    }

    if (room.phase === 'results' && !room.resultsAckSet.has(pid)) {
      room.disconnectGraceTimers.set(pid, setTimeout(() => {
        room.disconnectGraceTimers.delete(pid);
        if (!p.connected && !room.resultsAckSet.has(pid) && room.phase === 'results') {
          room.resultsAckSet.add(pid);
          checkPhaseAdvance(io, room);
        }
      }, delay));
    }
  });
});

// ─── Phase advance logic ──────────────────────────────────────────────────────
function checkPhaseAdvance(io, room) {
  const active = activePlayers(room);

  if (room.phase === 'vote') {
    const allVoted = active.every(p => room.votesThisRound.has(p.playerId));
    if (allVoted && room.votesThisRound.size > 0) {
      tallyVote(io, room);
      enterPhase(io, room, 'contribution');
    }
    return;
  }

  if (room.phase === 'discussion') {
    const allReady = active.length > 0 && active.every(p => room.readySet.has(p.playerId));
    if (allReady) advanceFromDiscussion(io, room);
    return;
  }

  if (room.phase === 'contribution') {
    const allSubmitted = room.contributionsThisRound.size >= room.expectedContributors;
    if (!allSubmitted) return;

    const record = computePayoffs(room);
    persistRound(room, record);

    const lastRound = record.round;
    room.expectedAcks = active.length;

    io.to(room.code).emit('game:roundResults', {
      round: lastRound,
      totalContribution: record.totalContribution,
      efficiencyLevel: record.efficiencyLevel,
      levelLabel: LEVEL_LABELS[record.efficiencyLevel],
      bonusPerPlayer: record.bonusPerPlayer,
      taxEnacted: room.taxEnacted,
      taxMinContrib: TAX_MIN_CONTRIB,
      thresholds: record.thresholds,
      playerResults: record.playerResults,
      isFinalRound: lastRound === NUM_ROUNDS,
      facilitatorIsPlayer: room.facilitatorIsPlayer,
    });
    room.phase = 'results';

    room.timers.results = setTimeout(() => {
      if (room.phase === 'results') advanceFromResults(io, room);
    }, RESULTS_AUTO_ADVANCE_MS);
    return;
  }

  if (room.phase === 'results') {
    const allAcked = room.resultsAckSet.size >= room.expectedAcks;
    if (allAcked) advanceFromResults(io, room);
    return;
  }
}

function advanceFromResults(io, room) {
  clearTimer(room, 'results');

  if (room.round === NUM_ROUNDS) {
    // Finalize
    stmts.updateRoomEnded.run(Date.now(), room.taxEnacted ? 1 : 0, room.code);
    for (const p of allPlayers(room)) {
      stmts.updateFinalBudget.run(p.budget, p.playerId);
    }
    room.phase = 'final';
    const finalData = buildFinalResults(room);
    io.to(room.code).emit('game:finalResults', {
      ...finalData,
      facilitatorIsPlayer: room.facilitatorIsPlayer,
    });
    return;
  }

  room.round++;
  const nextPhase = getFirstPhaseForRound(room.round, room.taxEnacted);
  enterPhase(io, room, nextPhase);
}

// ─── Utility lookups ──────────────────────────────────────────────────────────
function findRoomBySocket(socketId) {
  for (const room of rooms.values()) {
    if (room.players.has(socketId)) return room;
  }
  return null;
}

function findRoomByPlayerId(playerId) {
  for (const room of rooms.values()) {
    if (room.playersByPlayerId.has(playerId)) return room;
  }
  return null;
}

// ─── Cleanup stale rooms ──────────────────────────────────────────────────────
setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [code, room] of rooms) {
    const hasActive = [...room.players.values()].some(p => p.connected);
    if (!hasActive && room.createdAt < cutoff) rooms.delete(code);
  }
}, 30 * 60 * 1000);

// ─── Start ────────────────────────────────────────────────────────────────────
server.listen(PORT, () => console.log(`Tragédie des Communs — http://localhost:${PORT}`));
