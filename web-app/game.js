'use strict';

// ─── Constants (mirrors server) ───────────────────────────────────────────────
const LEVEL_LABELS = [
  'Effondrement écologique : Le cours d\'eau a été fortement dégradé',
  'L\'état du cours d\'eau s\'est dégradé',
  'L\'état du cours d\'eau est stable',
  'Le cours d\'eau a été partiellement restauré',
  'Le cours d\'eau a été entièrement restauré',
];
const LEVEL_BONUS_LABELS = [
  '−7 UM par joueur',
  '−4 UM par joueur',
  '0 UM (neutre)',
  '+5 UM par joueur',
  '+7 UM par joueur',
];

// ─── State ────────────────────────────────────────────────────────────────────
const urlParams   = new URLSearchParams(window.location.search);
const roomCode    = (urlParams.get('code') || sessionStorage.getItem('roomCode') || '').toUpperCase();
const myPlayerId  = sessionStorage.getItem('playerId');
let myBudget      = 0;
let myIsFacilitator = false;
let currentRound  = 1;
let taxEnacted    = false;
let lorenzChartInstance = null;
let facilitatorIsPlayer = false;
let facilitatorPlayerId = null;

// ─── Chat colors ──────────────────────────────────────────────────────────────
const CHAT_COLORS = ['#e74c3c','#3498db','#2ecc71','#f39c12','#9b59b6','#1abc9c','#e67e22','#e91e63'];
const playerColorMap = new Map();
let colorIndex = 0;
function getPlayerColor(playerId) {
  if (!playerColorMap.has(playerId)) {
    playerColorMap.set(playerId, CHAT_COLORS[colorIndex % CHAT_COLORS.length]);
    colorIndex++;
  }
  return playerColorMap.get(playerId);
}

// ─── Socket ───────────────────────────────────────────────────────────────────
const socket = io();

document.getElementById('headerCode').textContent = roomCode;

// Reconnect / initial join
socket.on('connect', () => {
  if (myPlayerId) {
    socket.emit('game:requestState', { playerId: myPlayerId });
  }
});

// ─── Phase routing ────────────────────────────────────────────────────────────
const sections = {
  lobby:        document.getElementById('phaseLobby'),
  contribution: document.getElementById('phaseContribution'),
  vote:         document.getElementById('phaseVote'),
  discussion:   document.getElementById('phaseDiscussion'),
  results:      document.getElementById('phaseResults'),
  final:        document.getElementById('phaseFinal'),
};

function showPhase(phase) {
  for (const [key, el] of Object.entries(sections)) {
    el.classList.toggle('section--active', key === phase);
  }
  updateHudPhaseName(phase);
  // Update round numbers in headings
  for (const el of document.querySelectorAll('.round-num')) {
    el.textContent = currentRound;
  }
}

function updateHud() {
  document.getElementById('hudRound').textContent = currentRound;
  const budgetItem = document.getElementById('hudBudgetItem');
  if (budgetItem) budgetItem.style.display = (myIsFacilitator && !facilitatorIsPlayer) ? 'none' : '';
  document.getElementById('hudBudget').textContent = myBudget + ' UM';
  document.getElementById('hudTaxWrap').style.display = taxEnacted ? 'flex' : 'none';
}

function updateHudPhaseName(phase) {
  const names = {
    lobby: 'Attente',
    contribution: 'Contribution',
    vote: 'Vote',
    discussion: 'Discussion',
    results: 'Résultats',
    final: 'Fin',
  };
  document.getElementById('hudPhaseName').textContent = names[phase] || '';
}

// ─── Facilitator panel ────────────────────────────────────────────────────────
function initFacilitatorPanel() {
  const panel = document.getElementById('facControlPanel');
  if (!panel) return;
  panel.style.display = myIsFacilitator ? 'flex' : 'none';
  // Update button disabled state based on current phase
  const btn = document.getElementById('facForceAdvanceBtn');
  const activeSection = document.querySelector('.section--active');
  const phase = activeSection?.id?.replace('phase', '').toLowerCase() || '';
  const disabledPhases = ['lobby', 'final'];
  if (btn) btn.disabled = disabledPhases.includes(phase);
}

document.getElementById('facForceAdvanceBtn')?.addEventListener('click', () => {
  socket.emit('facilitator:forceAdvance');
});

// ─── State sync (reconnect) ───────────────────────────────────────────────────
socket.on('game:stateSync', (state) => {
  currentRound  = state.round;
  taxEnacted    = state.taxEnacted;
  myBudget      = state.budget ?? myBudget;
  myIsFacilitator = state.isFacilitator;
  facilitatorIsPlayer = state.facilitatorIsPlayer ?? false;
  if (state.facilitatorPlayerId) facilitatorPlayerId = state.facilitatorPlayerId;

  updateHud();
  showPhase(state.phase);

  if (state.phase === 'contribution') {
    if (myIsFacilitator && !facilitatorIsPlayer) {
      setupFacilitatorObserver('contribution', state.contributionCount, state.expectedContributors);
    } else {
      setupContribPhase(state.budget, state.taxEnacted, state.hasSubmittedContribution,
        state.contributionCount, state.expectedContributors);
    }
  } else if (state.phase === 'vote') {
    if (myIsFacilitator && !facilitatorIsPlayer) {
      setupFacilitatorObserver('vote', state.voteCount, state.expectedVoters);
    } else {
      setupVotePhase(state.hasVoted, state.voteCount, state.expectedVoters);
    }
  } else if (state.phase === 'discussion') {
    setupDiscussionPhase(state.chatHistory || [], state.readyCount, state.totalPlayers, state.isReady);
  }

  initFacilitatorPanel();
});

// ─── phase:changed ────────────────────────────────────────────────────────────
socket.on('game:phaseChanged', (data) => {
  currentRound = data.round;
  taxEnacted   = data.taxEnacted;

  if (data.budget != null) myBudget = data.budget;
  if (data.facilitatorIsPlayer != null) facilitatorIsPlayer = data.facilitatorIsPlayer;
  if (data.facilitatorPlayerId) facilitatorPlayerId = data.facilitatorPlayerId;

  updateHud();
  showPhase(data.phase);

  if (data.phase === 'contribution') {
    if (myIsFacilitator && !facilitatorIsPlayer) setupFacilitatorObserver('contribution', 0, 0);
    else setupContribPhase(myBudget, taxEnacted, false, 0, null);
  } else if (data.phase === 'vote') {
    if (myIsFacilitator && !facilitatorIsPlayer) setupFacilitatorObserver('vote', 0, 0);
    else setupVotePhase(false, 0, null);
  } else if (data.phase === 'discussion') {
    setupDiscussionPhase(data.chatHistory || [], 0, 0, false);
  }

  initFacilitatorPanel();
});

// ─── Facilitator observer view ────────────────────────────────────────────────
function setupFacilitatorObserver(phase, submitted, total) {
  if (phase === 'contribution') {
    document.getElementById('contribSlider').closest('.contrib-wrap').style.display = 'none';
    document.getElementById('submitContribBtn').style.display = 'none';
    document.getElementById('taxWarning').style.display = 'none';
    const budgetEl = document.getElementById('contribBudget');
    budgetEl.closest('p').innerHTML = '<em>Vous observez cette partie en tant que facilitateur.</em>';
    document.getElementById('contribWaiting').style.display = 'flex';
    document.getElementById('contribWaitingText').textContent =
      total ? `${submitted}/${total} contributions reçues…` : 'En attente des contributions…';
    updateContribProgress(submitted, total);
  } else if (phase === 'vote') {
    document.getElementById('voteButtons').style.display = 'none';
    document.getElementById('voteWaiting').style.display = 'flex';
    document.getElementById('voteWaitingText').textContent =
      total ? `${submitted}/${total} votes reçus…` : 'En attente des votes…';
    updateVoteProgress(submitted, total);
  }
}

// ─── Contribution phase ───────────────────────────────────────────────────────
function setupContribPhase(budget, taxActive, alreadySubmitted, submitted, total) {
  const slider = document.getElementById('contribSlider');
  const valDisplay = document.getElementById('contribVal');
  const maxLabel   = document.getElementById('contribMax');
  const budgetEl   = document.getElementById('contribBudget');
  const submitBtn  = document.getElementById('submitContribBtn');
  const taxWarn    = document.getElementById('taxWarning');

  const maxContrib = Math.min(10, Math.floor(budget));
  slider.max   = maxContrib;
  slider.value = 0;
  valDisplay.textContent = 0;
  maxLabel.textContent   = `${maxContrib} UM (max)`;
  budgetEl.textContent   = budget;

  taxWarn.style.display = taxActive ? 'block' : 'none';

  slider.oninput = () => { valDisplay.textContent = slider.value; };

  if (alreadySubmitted) {
    submitBtn.disabled = true;
    submitBtn.textContent = '✅ Contribution envoyée';
    showContribWaiting(submitted, total);
  } else {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Confirmer ma contribution';
    submitBtn.onclick = () => {
      const amount = parseInt(slider.value, 10);
      socket.emit('game:submitContribution', { amount });
      submitBtn.disabled = true;
      submitBtn.textContent = '✅ Contribution envoyée';
      showContribWaiting(submitted + 1, total);
    };
  }
  updateContribProgress(submitted, total);
}

function showContribWaiting(submitted, total) {
  const waiting = document.getElementById('contribWaiting');
  const text    = document.getElementById('contribWaitingText');
  waiting.style.display = 'flex';
  if (total) text.textContent = `${submitted}/${total} contributions reçues…`;
}

function updateContribProgress(submitted, total) {
  if (!total) return;
  const pct = (submitted / total) * 100;
  document.getElementById('contribProgress').style.width = pct + '%';
  document.getElementById('contribProgressLabel').textContent = `${submitted} / ${total} contributions`;
}

socket.on('game:contributionReceived', ({ submitted, waiting, total }) => {
  updateContribProgress(submitted, total);
  document.getElementById('contribWaitingText').textContent = `${submitted}/${total} contributions reçues…`;
  document.getElementById('contribWaiting').style.display = 'flex';
});

// ─── Vote phase ───────────────────────────────────────────────────────────────
function setupVotePhase(alreadyVoted, voted, total) {
  const yesBtn = document.getElementById('voteYesBtn');
  const noBtn  = document.getElementById('voteNoBtn');
  const waiting = document.getElementById('voteWaiting');

  document.getElementById('voteButtons').style.display = 'flex';
  yesBtn.disabled = alreadyVoted;
  noBtn.disabled  = alreadyVoted;
  waiting.style.display = alreadyVoted ? 'flex' : 'none';

  yesBtn.onclick = () => castVote(true);
  noBtn.onclick  = () => castVote(false);

  updateVoteProgress(voted, total);
}

function castVote(voteYes) {
  socket.emit('game:submitVote', { voteYes });
  document.getElementById('voteYesBtn').disabled = true;
  document.getElementById('voteNoBtn').disabled  = true;
  document.getElementById('voteWaiting').style.display = 'flex';
}

function updateVoteProgress(voted, total) {
  if (!total) return;
  const pct = (voted / total) * 100;
  document.getElementById('voteProgress').style.width = pct + '%';
  document.getElementById('voteProgressLabel').textContent = `${voted} / ${total} votes`;
}

socket.on('game:voteReceived', ({ voted, total }) => {
  updateVoteProgress(voted, total);
  document.getElementById('voteWaitingText').textContent = `${voted}/${total} votes reçus…`;
});

socket.on('game:voteResults', ({ yesCount, noCount, total, enacted, round }) => {
  // Will be shown in results phase
});

// ─── Discussion phase ─────────────────────────────────────────────────────────
function setupDiscussionPhase(history, readyCount, totalPlayers, alreadyReady) {
  const chatWin = document.getElementById('chatWindow');
  chatWin.innerHTML = '';

  for (const msg of history) appendChatMsg(msg);

  updateReadyCount(readyCount, totalPlayers);

  const readyBtn = document.getElementById('readyBtn');
  const facDiscControls = document.getElementById('facDiscussionControls');
  const isObserver = myIsFacilitator && !facilitatorIsPlayer;

  // Observer facilitator: hide the ready button, show force-advance button in card
  if (isObserver) {
    readyBtn.style.display = 'none';
    if (facDiscControls) {
      facDiscControls.style.display = 'block';
    facDiscControls.innerHTML = `<button class="btn btn--outline btn--sm" id="facDiscForceBtn" style="border-color:#f39c12;color:#f39c12;display:flex;align-items:center;gap:.4rem;"><img src="/icons/forward.png" style="width:1em;height:1em;" alt=""> Forcer le passage (tous les joueurs)</button>`;
      document.getElementById('facDiscForceBtn').onclick = () => {
        socket.emit('facilitator:forceAdvance');
      };
    }
    return;
  }

  // Normal ready button (players + player-mode facilitator)
  readyBtn.style.display = '';
  readyBtn.disabled = alreadyReady;
  readyBtn.textContent = alreadyReady ? '✅ Déjà prêt' : '✅ Je suis prêt';
  readyBtn.onclick = () => {
    socket.emit('game:discussionReady');
    readyBtn.disabled = true;
    readyBtn.textContent = '✅ Prêt !';
  };

  // Player-mode facilitator also gets the force-advance button
  if (myIsFacilitator && facilitatorIsPlayer && facDiscControls) {
    facDiscControls.style.display = 'block';
    facDiscControls.innerHTML = `<button class="btn btn--outline btn--sm" id="facDiscForceBtn" style="border-color:#f39c12;color:#f39c12;margin-top:.5rem;display:flex;align-items:center;gap:.4rem;"><img src="/icons/forward.png" style="width:1em;height:1em;" alt=""> Forcer le passage (tous les joueurs)</button>`;
    document.getElementById('facDiscForceBtn').onclick = () => {
      socket.emit('facilitator:forceAdvance');
    };
  } else if (facDiscControls) {
    facDiscControls.style.display = 'none';
  }
}

function appendChatMsg({ playerId, name, text, ts, isFacilitatorObserver }) {
  const chatWin = document.getElementById('chatWindow');
  const div = document.createElement('div');
  const isObsFac = isFacilitatorObserver || (playerId === facilitatorPlayerId && !facilitatorIsPlayer);
  div.className = 'chat-msg' + (isObsFac ? ' chat-msg--observer' : '');
  if (isObsFac) {
    div.innerHTML = `<span class="chat-msg__name" style="color:#888;font-weight:700">${escHtml(name)} <em style="font-weight:400;font-size:.8em;">(facilitateur)</em> :</span> <span style="color:#888;">${escHtml(text)}</span>`;
  } else {
    const color = getPlayerColor(playerId);
    div.innerHTML = `<span class="chat-msg__name" style="color:${color};font-weight:700">${escHtml(name)} :</span> ${escHtml(text)}`;
  }
  chatWin.appendChild(div);
  chatWin.scrollTop = chatWin.scrollHeight;
}

function updateReadyCount(count, total) {
  document.getElementById('readyCount').textContent = count;
  document.getElementById('readyTotal').textContent = total;
  const pct = total ? (count / total) * 100 : 0;
  document.getElementById('readyProgress').style.width = pct + '%';
}

document.getElementById('chatSendBtn').addEventListener('click', sendChat);
document.getElementById('chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendChat();
});

function sendChat() {
  const input = document.getElementById('chatInput');
  const text = input.value.trim();
  if (!text) return;
  socket.emit('game:sendChatMessage', { text });
  input.value = '';
}

socket.on('game:chatMessage', (msg) => { appendChatMsg(msg); });

socket.on('game:playerReady', ({ readyCount, totalCount }) => {
  updateReadyCount(readyCount, totalCount);
});

// ─── Round results ────────────────────────────────────────────────────────────
socket.on('game:roundResults', (data) => {
  if (data.facilitatorIsPlayer != null) facilitatorIsPlayer = data.facilitatorIsPlayer;
  currentRound = data.round;
  updateHud();
  showPhase('results');

  // River state card
  const riverCard = document.getElementById('riverCard');
  riverCard.className = `river-state river-state--${data.efficiencyLevel}`;
  document.getElementById('riverLabel').textContent = LEVEL_LABELS[data.efficiencyLevel];
  document.getElementById('riverBonus').textContent = LEVEL_BONUS_LABELS[data.efficiencyLevel];

  // Group totals
  document.getElementById('resultsTotal').textContent = data.totalContribution.toFixed(1);
  const n = data.playerResults.length;
  const target3 = Math.round(0.7 * 10 * n);
  document.getElementById('resultsTarget').textContent = target3;

  // Personal breakdown
  const myResult = data.playerResults.find(r => r.playerId === myPlayerId);
  if (myResult) {
    myBudget = myResult.budgetAfter;
    updateHud();
    document.getElementById('rbBefore').textContent  = myResult.budgetBefore + ' UM';
    document.getElementById('rbContrib').textContent = '− ' + myResult.contribution + ' UM';
    const bonusEl = document.getElementById('rbBonus');
    bonusEl.textContent = (myResult.bonus >= 0 ? '+ ' : '− ') + Math.abs(myResult.bonus) + ' UM';
    bonusEl.className   = myResult.bonus >= 0 ? 'budget-breakdown__val--pos' : 'budget-breakdown__val--neg';
    document.getElementById('rbAfter').textContent   = myResult.budgetAfter + ' UM';

    if (myResult.fine > 0) {
      document.getElementById('rbFineRow').style.display = 'flex';
      document.getElementById('rbFine').textContent = '− ' + myResult.fine + ' UM';
    } else {
      document.getElementById('rbFineRow').style.display = 'none';
    }
  }

  // Vote result notice
  const voteNotice = document.getElementById('voteResultNotice');
  if (data.taxEnacted) {
    voteNotice.className = 'alert alert--warn';
    voteNotice.innerHTML = '<img src="/icons/fee-receipt.png" style="width:1.1em;height:1.1em;vertical-align:middle;margin-right:.3rem;" alt=""> La taxe a été adoptée et est désormais active.';
    voteNotice.style.display = 'block';
  } else {
    voteNotice.style.display = 'none';
  }

  // All-players summary — always shown to facilitator (player or observer mode)
  document.getElementById('allPlayersSummary').style.display = myIsFacilitator ? 'block' : 'none';
  if (myIsFacilitator) {
    const tbody = document.getElementById('allPlayersTbody');
    tbody.innerHTML = '';
    for (const r of data.playerResults) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${escHtml(r.name)}</td>
        <td>${r.contribution} UM</td>
        <td>${r.fine > 0 ? r.fine + ' UM' : '—'}</td>
        <td>${r.budgetAfter} UM</td>
      `;
      tbody.appendChild(tr);
    }
  }

  // Ack button — observer facilitator gets only the force-advance super button
  const ackBtn = document.getElementById('ackResultsBtn');
  const facSuperBtn = document.getElementById('facResultsForceBtn');

  const isObserver = myIsFacilitator && !facilitatorIsPlayer;

  // Normal continue button: hidden for observer, shown for everyone else
  ackBtn.style.display = isObserver ? 'none' : 'block';
  if (!isObserver) {
    ackBtn.disabled = false;
    ackBtn.textContent = data.isFinalRound ? 'Voir les résultats finaux →' : 'Continuer →';
    ackBtn.onclick = () => {
      socket.emit('game:ackResults');
      ackBtn.disabled = true;
      document.getElementById('resultsWaiting').style.display = 'flex';
    };
  }

  // Super force-advance button: shown for facilitator (both modes), but primary CTA for observer
  if (facSuperBtn) {
    facSuperBtn.style.display = myIsFacilitator ? 'block' : 'none';
    facSuperBtn.innerHTML = `<img src="/icons/forward.png" style="width:1.1em;height:1.1em;vertical-align:middle;margin-right:.3rem;" alt="">${data.isFinalRound ? 'Forcer les résultats finaux' : 'Forcer le passage (tous les joueurs)'}`;
    facSuperBtn.onclick = () => {
      socket.emit('facilitator:forceAdvance');
      facSuperBtn.disabled = true;
    };
  }

  initFacilitatorPanel();
});

// ─── Final results ────────────────────────────────────────────────────────────
socket.on('game:finalResults', (data) => {
  if (data.facilitatorIsPlayer != null) facilitatorIsPlayer = data.facilitatorIsPlayer;
  showPhase('final');

  // River state
  const lastLevel = data.riverState ?? 0;
  const finalCard = document.getElementById('finalRiverCard');
  finalCard.className = `river-state river-state--${lastLevel}`;
  document.getElementById('finalRiverLabel').textContent = LEVEL_LABELS[lastLevel];

  // My budget
  const myFinal = data.finalBudgets.find(b => b.playerId === myPlayerId);
  if (myFinal) {
    document.getElementById('finalBudget').textContent = myFinal.budget + ' UM';
  }

  // Average contributions
  document.getElementById('finalAvgContrib').textContent =
    data.avgContribsMean != null ? data.avgContribsMean.toFixed(2) : '—';

  // Budget table
  const tbody = document.getElementById('finalBudgetTbody');
  tbody.innerHTML = '';
  const sorted = [...data.finalBudgets].sort((a, b) => b.budget - a.budget);
  for (const b of sorted) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${escHtml(b.name)}${b.playerId === myPlayerId ? ' <em>(vous)</em>' : ''}</td><td>${b.budget} UM</td>`;
    tbody.appendChild(tr);
  }

  // Lorenz curve
  drawLorenz(data.finalBudgets.map(b => b.budget));

  // Facilitator export
  if (myIsFacilitator) {
    document.getElementById('facilitatorExport').style.display = 'block';
    document.getElementById('exportCsvBtn').onclick = () => {
      socket.emit('facilitator:exportCSV');
    };
  }

  initFacilitatorPanel();
});

socket.on('facilitator:csvData', ({ csv }) => {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = `tragedie_des_communs_${roomCode}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});

// ─── Lorenz curve (ported from FinalResults.html) ────────────────────────────
function drawLorenz(budgetsRaw) {
  const budgets = (Array.isArray(budgetsRaw) ? budgetsRaw : []).map(Number).filter(Number.isFinite);
  if (!budgets.length) return;

  const minVal = Math.min(...budgets);
  const nonNeg = minVal < 0 ? budgets.map(v => v - minVal) : budgets.slice();
  const sorted = nonNeg.slice().sort((a, b) => a - b);
  const total  = sorted.reduce((s, v) => s + v, 0);

  const lorenz = [];
  if (total === 0) {
    lorenz.push({ x: 0, y: 0 }, { x: 100, y: 100 });
  } else {
    let cum = 0;
    const n = sorted.length;
    lorenz.push({ x: 0, y: 0 });
    for (let i = 0; i < n; i++) {
      cum += sorted[i];
      lorenz.push({ x: ((i + 1) / n) * 100, y: (cum / total) * 100 });
    }
  }

  const gini = (() => {
    const pts = lorenz.map(p => ({ x: p.x / 100, y: p.y / 100 }));
    let area = 0;
    for (let i = 1; i < pts.length; i++) {
      area += ((pts[i].y + pts[i - 1].y) / 2) * (pts[i].x - pts[i - 1].x);
    }
    return Math.max(0, Math.min(1, 1 - 2 * area));
  })();

  document.getElementById('giniDisplay').textContent = `Indice de Gini : ${(gini * 100).toFixed(1)} %`;

  if (lorenzChartInstance) lorenzChartInstance.destroy();
  const ctx = document.getElementById('lorenzChart').getContext('2d');
  lorenzChartInstance = new Chart(ctx, {
    type: 'scatter',
    data: {
      datasets: [
        {
          type: 'line',
          order: 0,
          label: 'Égalité parfaite',
          data: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
          borderColor: 'rgba(220,20,60,1)',
          borderDash: [6, 4],
          borderWidth: 2,
          pointRadius: 0,
        },
        {
          order: 1,
          label: 'Courbe de Lorenz',
          data: lorenz,
          showLine: true,
          borderColor: 'rgba(30,144,255,1)',
          backgroundColor: 'rgba(30,144,255,0.12)',
          borderWidth: 3,
          pointRadius: 3,
          tension: 0,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: true },
        title: {
          display: true,
          text: "Plus la courbe s'éloigne de la diagonale, plus les inégalités augmentent",
        },
        tooltip: {
          callbacks: {
            label: (c) => `(${c.parsed.x.toFixed(1)}%, ${c.parsed.y.toFixed(1)}%)`,
          },
        },
      },
      scales: {
        x: {
          type: 'linear',
          title: { display: true, text: '% de la population (cumulée)' },
          min: 0, max: 100,
          ticks: { callback: (v) => v + '%' },
        },
        y: {
          title: { display: true, text: '% de la richesse (cumulée)' },
          min: 0, max: 100,
          ticks: { callback: (v) => v + '%' },
        },
      },
    },
  });
}

// ─── Facilitator controls ─────────────────────────────────────────────────────
socket.on('room:kicked', () => {
  alert('Vous avez été retiré de la partie.');
  sessionStorage.removeItem('playerId');
  window.location.href = '/';
});

// ─── Utils ────────────────────────────────────────────────────────────────────
function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
