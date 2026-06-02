'use strict';

const socket = io();
const urlParams = new URLSearchParams(window.location.search);
const roomCode = (urlParams.get('code') || sessionStorage.getItem('roomCode') || '').toUpperCase();
const playerId = sessionStorage.getItem('playerId');
const playerName = sessionStorage.getItem('playerName');

let isFacilitator = false;
let players = [];

// DOM refs
const errorMsg          = document.getElementById('errorMsg');
const headerCode        = document.getElementById('headerCode');
const roomCodeDisplay   = document.getElementById('roomCodeDisplay');
const playerList        = document.getElementById('playerList');
const playerCount       = document.getElementById('playerCount');
const facilitatorPanel  = document.getElementById('facilitatorPanel');
const playerWaitPanel   = document.getElementById('playerWaitPanel');
const startGameBtn      = document.getElementById('startGameBtn');
const copyCodeBtn2      = document.getElementById('copyCodeBtn2');

function showError(msg) {
  errorMsg.textContent = msg;
  errorMsg.style.display = 'block';
}

function renderPlayers() {
  playerList.innerHTML = '';
  playerCount.textContent = players.length;
  for (const p of players) {
    const li = document.createElement('li');
    li.className = 'player-list__item' + (p.connected ? '' : ' player-list__item--disconnected');
    li.innerHTML = `
      <div class="player-list__dot${p.connected ? '' : ' player-list__dot--off'}"></div>
      <span class="player-list__name">${escHtml(p.name)}</span>
      ${p.isFacilitator ? '<span class="player-list__badge">Facilitateur</span>' : ''}
    `;
    playerList.appendChild(li);
  }
  if (isFacilitator) {
    startGameBtn.disabled = players.filter(p => p.connected).length < 2;
  }
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ── Connect & join ────────────────────────────────────────────────────────────
headerCode.textContent = roomCode;
roomCodeDisplay.textContent = roomCode;

if (!roomCode || !playerId) {
  window.location.href = '/';
} else {
  socket.emit('lobby:joinRoom', { roomCode, playerName, playerId });
}

socket.on('lobby:joinedRoom', (data) => {
  isFacilitator = data.isFacilitator;
  players = data.players || [];

  if (isFacilitator) {
    facilitatorPanel.style.display = 'block';
    playerWaitPanel.style.display = 'none';
  }

  renderPlayers();

  // If game already started, go straight to game page
  if (data.phase && data.phase !== 'lobby') {
    window.location.href = `/game?code=${roomCode}`;
  }
});

socket.on('room:playerJoined', (player) => {
  const existing = players.findIndex(p => p.playerId === player.playerId);
  if (existing >= 0) players[existing] = player;
  else players.push(player);
  renderPlayers();
});

socket.on('room:playerLeft', ({ playerId: pid }) => {
  const p = players.find(q => q.playerId === pid);
  if (p) p.connected = false;
  renderPlayers();
});

socket.on('room:playerRejoined', ({ playerId: pid }) => {
  const p = players.find(q => q.playerId === pid);
  if (p) p.connected = true;
  renderPlayers();
});

socket.on('room:error', ({ message }) => showError(message));

socket.on('room:kicked', () => {
  alert('Vous avez été retiré de la salle par le facilitateur.');
  sessionStorage.removeItem('playerId');
  window.location.href = '/';
});

// Redirect when game starts
socket.on('game:phaseChanged', () => {
  window.location.href = `/game?code=${roomCode}`;
});

// ── Start game button ─────────────────────────────────────────────────────────
startGameBtn?.addEventListener('click', () => {
  socket.emit('room:startGame');
});

// ── Copy code ─────────────────────────────────────────────────────────────────
copyCodeBtn2?.addEventListener('click', () => {
  navigator.clipboard?.writeText(roomCode).catch(() => {});
  copyCodeBtn2.textContent = '✅ Copié';
  setTimeout(() => { copyCodeBtn2.textContent = '📋 Copier'; }, 2000);
});
