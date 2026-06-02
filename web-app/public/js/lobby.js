'use strict';

const socket = io();

// ─── Section switching ────────────────────────────────────────────────────────
function showSection(id) {
  ['sectionLanding', 'sectionJoin', 'sectionHost'].forEach(s => {
    document.getElementById(s).style.display = s === id ? 'block' : 'none';
  });
}

document.getElementById('btnGoJoin').addEventListener('click', () => showSection('sectionJoin'));
document.getElementById('btnGoHost').addEventListener('click', () => showSection('sectionHost'));
document.querySelectorAll('.btn-back').forEach(b => b.addEventListener('click', () => showSection('sectionLanding')));

// ─── Mode card selection ──────────────────────────────────────────────────────
document.querySelectorAll('.mode-card').forEach(card => {
  card.addEventListener('click', () => {
    document.querySelectorAll('.mode-card').forEach(c => c.classList.remove('mode-card--selected'));
    card.classList.add('mode-card--selected');
    card.querySelector('input[type=radio]').checked = true;
  });
});

// ─── Join ─────────────────────────────────────────────────────────────────────
document.getElementById('joinBtn').addEventListener('click', () => {
  const name = document.getElementById('joinName').value.trim();
  const code = document.getElementById('joinCode').value.trim().toUpperCase();
  if (!name) return showError('joinError', 'Entrez votre prénom.');
  if (code.length !== 6) return showError('joinError', 'Le code doit faire 6 caractères.');
  socket.emit('lobby:joinRoom', { roomCode: code, playerName: name });
});

// ─── Host ─────────────────────────────────────────────────────────────────────
document.getElementById('hostBtn').addEventListener('click', () => {
  const name = document.getElementById('hostName').value.trim();
  const mode = document.querySelector('.mode-card input[type=radio]:checked')?.value || 'player';
  if (!name) return showError('hostError', 'Entrez votre prénom.');
  socket.emit('lobby:createRoom', { facilitatorName: name, mode });
});

// ─── Socket responses ─────────────────────────────────────────────────────────
socket.on('lobby:roomCreated', ({ roomCode, playerId, name, isFacilitator, facilitatorIsPlayer }) => {
  sessionStorage.setItem('playerId', playerId);
  sessionStorage.setItem('roomCode', roomCode);
  sessionStorage.setItem('playerName', name);
  sessionStorage.setItem('facilitatorIsPlayer', facilitatorIsPlayer ? '1' : '0');
  window.location.href = '/room';
});

socket.on('lobby:joinedRoom', ({ roomCode, playerId, name, isFacilitator }) => {
  sessionStorage.setItem('playerId', playerId);
  sessionStorage.setItem('roomCode', roomCode);
  sessionStorage.setItem('playerName', name);
  window.location.href = '/room';
});

socket.on('room:error', ({ message }) => {
  // Try to show in whichever error div is visible
  if (document.getElementById('sectionJoin').style.display !== 'none') showError('joinError', message);
  else showError('hostError', message);
});

// ─── Utils ────────────────────────────────────────────────────────────────────
function showError(id, msg) {
  const el = document.getElementById(id);
  if (el) { el.textContent = msg; el.style.display = 'block'; }
}
