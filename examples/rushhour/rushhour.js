/*
  rushhour_mp.js
  Rush Hour – Group Voting, multiplayer version
*/

import {
  updateConfigFromUrl,
  initializeMPLIB,
  joinSession,
  leaveSession,
  updateStateDirect,
  updateStateTransaction,
  hasControl,
  getCurrentPlayerId,
  getCurrentPlayerIds,
  getPlayerInfo,
  getNumberCurrentPlayers,
  getSessionId,
  getSessionError,
  getWaitRoomInfo,
  readState
} from "/mplib/src/mplib.js";

import { resolveMoves, netVotes } from "./rh_rules.js";
import { classifyRound, decideProbe, STRATA } from "./rh_probes.js";
// Same Firebase build mplib.js loads (keep the version in sync with mplib.js),
// used only to read the server clock offset. getDatabase() returns the app
// mplib.js already initialized.
import { getDatabase, ref as fbRef, onValue } from "https://www.gstatic.com/firebasejs/10.12.3/firebase-database.js";
import { createStaticBayesianAgent } from "./ai_bayesian_static.js";
import { createDynamicFZBayesianAgent } from "./ai_bayesian_dynamic_fz.js";

const COLS = 6, ROWS = 6, CELL = 78, GAP = 4;
const VOTING_DURATION = 5;
const MAX_ROUNDS_PER_LEVEL = 100;
const NUM_LEVELS = 4;

// ── Project 3 conditions ─────────────────────────────────────────────────────
// Every team has two players. Two pools, chosen by the Prolific link:
//   ?pool=ai  one participant + the AI   (no matching needed)
//   ?pool=hh  two participants
// Within a pool, the condition is assigned ONCE PER SESSION with
// firebasepsych's blockRandomization (balanced on completed + started
// sessions), so both players in a pair always get the same condition.
//   frame 'true'  everyone is labeled as what they are
//   frame 'swap'  ai pool: the AI is shown as a person
//                 hh pool: each participant sees the other as a robot
// To add the follower AI, add its rows to CONDITIONS.ai.
const CONDITIONS = {
  ai: [
    { aiType: 'initiator', frame: 'true' },
    { aiType: 'initiator', frame: 'swap' },
    // { aiType: 'follower', frame: 'true' },
    // { aiType: 'follower', frame: 'swap' },
  ],
  hh: [
    { aiType: 'none', frame: 'true' },
    { aiType: 'none', frame: 'swap' },
  ],
};
const RANDOMIZATION_NAME = 'P3_CONDITION';
const MAX_SESSION_MINUTES = 45;   // a session slot is released if it doesn't finish in this time

const URL_PARAMS = new URLSearchParams(window.location.search);
const POOL       = URL_PARAMS.get('pool') === 'hh' ? 'hh' : 'ai';
// TEST LINK: ?frame=true|swap (&ai=initiator|follower) forces a condition,
// skips randomization and writes to the "tests" study, like the fractions
// study. ?notProlific=1 also writes to "tests" but still randomizes there.
const FRAME_OVERRIDE = ['true', 'swap'].includes(URL_PARAMS.get('frame')) ? URL_PARAMS.get('frame') : null;
const AI_OVERRIDE    = ['initiator', 'follower'].includes(URL_PARAMS.get('ai')) ? URL_PARAMS.get('ai') : null;
const IS_TEST_RUN    = !!FRAME_OVERRIDE || !!URL_PARAMS.get('notProlific');

// ── AI configuration ──────────────────────────────────────────────────────────
// Set from the session's condition once it is assigned (see condition listener).
let AI_MODE          = POOL === 'ai' ? (AI_OVERRIDE || 'initiator') : null;
const AI_PLAYER_ID   = '_ai_player';
const AI_PLAYER_NAME = 'Robot Player';   // the AI's real name, used when labeled as a robot
const ROBOT_LABEL    = 'Robot Player';   // what anyone shown as a robot is called
const AI_COLOR       = 2;           // purple (index 2) = shown as robot
const HUMAN_COLOR    = 1;           // green  (index 1) = shown as a person
// ─────────────────────────────────────────────────────────────────────────────

// Number of real participants a session waits for.
const NUM_PLAYERS = POOL === 'ai' ? 1 : 2;

const IS_BAYESIAN_MODE = (AI_MODE === 'bayesian_static' || AI_MODE === 'bayesian_dynamic_fz');

// ── Bayesian agent state (static or dynamic-FZ) ─────────────────────────────
// Kept entirely separate from the initiator/follower BFS-greedy AI below —
// only used when AI_MODE is one of the two Bayesian modes. Both agents share
// an identical method surface (startRound/observeVote/decide), so the same
// scheduler functions below work unchanged for either — only asset loading
// and which factory function gets called differ.
let bfsTable             = null;
let staticPrior          = null;   // used by 'bayesian_static'
let dynamicPrior         = null;   // used by 'bayesian_dynamic_fz'
let bayesianAssetsReady  = null;   // Promise, resolves once required JSON files are loaded
let bayesianAgent        = null;   // current per-level agent instance
let bayesianAgentLevel   = -1;     // level the current agent instance was built for
let _bayesianCastThisRound     = false;
let _bayesianObservedPids      = new Set();   // human ids already observed this round
let _bayesianCommittedVotes    = [];          // chronological: humans' votes AND the AI's own vote, in the order they actually happened this round
let _bayesianDecideSeq         = 0;           // per-round counter for debug-log entries
let _bayesianLastObservedVote  = new Map();   // pid -> last voteObj fed to observeVote/correctVote this round
let _bayesianLastObservedPrior = new Map();   // pid -> _bayesianCommittedVotes snapshot at the time of that observe
let bayesianEarlyTimeoutId = null; // ~500ms checkpoint: decide with zero human info
let bayesianLateTimeoutId  = null; // ~4100ms safety-net checkpoint

let _levelRenderDebounceId = null;

// ── Belief persistence / controller-handoff continuity ─────────────────────
let _wasController         = false; // this client's controller status as of the last heartbeat tick
let _localBeliefUpdatedAt  = 0;     // Date.now() of the freshest belief update THIS client's agent has (local update or restore)
let _beliefRestorePromise  = null;  // in-flight restore attempt, if any -- callers that touch belief await this first

function loadBayesianAssets() {
  if (bayesianAssetsReady) return bayesianAssetsReady;
  const wantDynamic = (AI_MODE === 'bayesian_dynamic_fz');
  const priorFile = wantDynamic ? './dynamic_prior.json' : './empirical_prior_unnorm.json';
  bayesianAssetsReady = Promise.all([
    fetch('./bfs_table.json').then(r => r.json()),
    fetch(priorFile).then(r => r.json())
  ]).then(([bfs, prior]) => {
    bfsTable = bfs;
    if (wantDynamic) dynamicPrior = prior; else staticPrior = prior;
    console.log('[bayesian] assets loaded', { mode: AI_MODE });
  }).catch(e => console.error('[bayesian] failed to load assets', e));
  return bayesianAssetsReady;
}

/** Create the correct agent type for the current AI_MODE. Same call shape either way. */
function createBayesianAgentForMode(level) {
  if (AI_MODE === 'bayesian_dynamic_fz') {
    return createDynamicFZBayesianAgent({ level, bfsTable, dynamicPrior });
  }
  return createStaticBayesianAgent({ level, bfsTable, staticPrior });
}

if (IS_BAYESIAN_MODE) {
  // Kick off loading immediately so it's ready well before the first voting round.
  loadBayesianAssets();
}

/** All human (non-AI) participant ids currently known to this client. */
function getHumanPlayerIds() {
  return Object.keys(playerColorMap).filter(pid => pid !== AI_PLAYER_ID);
}
// ─────────────────────────────────────────────────────────────────────────────

const PHASE_LEASE_MS  = 6000;
const PHASE_DRIFT_MS  = 1000;
const PHASE_TICK_MS   = 500;
// After the voting timer hits 0, the controller waits this long before
// resolving the round, so votes clicked in the last moment have time to
// reach it. Votes that still arrive after resolution are not counted;
// blocks/{event}.counted records exactly which votes were used.
const VOTE_GRACE_MS   = 300;
// Team intro screen shown before level 1 (both players see it at once).
const INTRO_MS        = 10000;
// Probes: how long the game waits for answers before resuming anyway.
const PROBE_TIMEOUT_MS = 25000;
// Probes (the every-~5-rounds questions) are switched OFF for now. Round
// types are still classified and logged every round. Set true to bring them back.
const PROBES_ENABLED   = false;
// Feedback pause: after every round's move, the game holds for a moment so
// players can rate their teammate's move (optional). MOVING_MS is the whole
// pause between rounds: ~0.4s move animation + ~2.5s to give feedback.
// (Project 2 used 2500ms here.)
const MOVING_MS        = 3000;
// false: feedback only counts during that pause (cleanly tied to one round).
// true: ↑ / ↓ also work during voting.
const FEEDBACK_ANYTIME = false;

const PLAYER_COLORS = ['p1', 'p2', 'p3'];
const PLAYER_LABELS = ['Player 1', 'Player 2', 'Player 3'];

const LEVELS = [
  {
    blocks: [
      { id: 'b0', type: 'target',   dir: 'h', col: 0, row: 2, size: 2 },
      { id: 'b1', type: 'obstacle', dir: 'v', col: 2, row: 1, size: 2 },
      { id: 'b2', type: 'obstacle', dir: 'v', col: 3, row: 2, size: 2 },
      { id: 'b3', type: 'obstacle', dir: 'v', col: 4, row: 2, size: 2 },
      { id: 'b4', type: 'obstacle', dir: 'h', col: 1, row: 0, size: 2 },
      { id: 'b5', type: 'obstacle', dir: 'h', col: 4, row: 4, size: 2 },
      { id: 'b6', type: 'obstacle', dir: 'v', col: 5, row: 1, size: 2 },
    ]
  },
  {
    blocks: [
      { id: 'b0', type: 'target',   dir: 'h', col: 0, row: 2, size: 2 },
      { id: 'b1', type: 'obstacle', dir: 'v', col: 2, row: 0, size: 3 },
      { id: 'b2', type: 'obstacle', dir: 'v', col: 4, row: 2, size: 3 },
      { id: 'b3', type: 'obstacle', dir: 'h', col: 1, row: 3, size: 2 },
      { id: 'b4', type: 'obstacle', dir: 'v', col: 3, row: 1, size: 2 },
      { id: 'b5', type: 'obstacle', dir: 'h', col: 4, row: 5, size: 2 },
      { id: 'b6', type: 'obstacle', dir: 'v', col: 5, row: 0, size: 3 },
    ]
  },
  {
    blocks: [
      { id: 'b0', type: 'target',   dir: 'h', col: 0, row: 2, size: 2 },
      { id: 'b1', type: 'obstacle', dir: 'v', col: 2, row: 0, size: 3 },
      { id: 'b2', type: 'obstacle', dir: 'v', col: 4, row: 1, size: 3 },
      { id: 'b3', type: 'obstacle', dir: 'h', col: 2, row: 3, size: 2 },
      { id: 'b4', type: 'obstacle', dir: 'h', col: 4, row: 4, size: 2 },
      { id: 'b5', type: 'obstacle', dir: 'v', col: 5, row: 0, size: 2 },
      { id: 'b6', type: 'obstacle', dir: 'v', col: 0, row: 3, size: 2 },
    ]
  },
  {
    blocks: [
      { id: 'b0', type: 'target',   dir: 'h', col: 0, row: 2, size: 2 },
      { id: 'b1', type: 'obstacle', dir: 'v', col: 2, row: 0, size: 3 },
      { id: 'b2', type: 'obstacle', dir: 'v', col: 4, row: 2, size: 3 },
      { id: 'b3', type: 'obstacle', dir: 'h', col: 1, row: 3, size: 2 },
      { id: 'b4', type: 'obstacle', dir: 'v', col: 3, row: 1, size: 2 },
      { id: 'b5', type: 'obstacle', dir: 'h', col: 3, row: 5, size: 2 },
      { id: 'b6', type: 'obstacle', dir: 'v', col: 5, row: 0, size: 3 },
      { id: 'b7', type: 'obstacle', dir: 'v', col: 0, row: 3, size: 2 },
    ]
  },
];

// Each pool gets its own studyId so mplib never matches across pools
// (they also differ in how many participants to wait for).
const studyId = (IS_TEST_RUN ? 'tests' : (typeof GameName !== 'undefined' ? GameName : 'init_30915')) + '_p3_' + POOL;
const sessionConfig = {
  // Set by the pool, not mpconfig.js, so a global MinPlayers can't override it.
  minPlayersNeeded:              NUM_PLAYERS,
  maxPlayersNeeded:              NUM_PLAYERS,
  maxParallelSessions:           typeof MaxSessions !== 'undefined' ? MaxSessions : 0,
  allowReplacements:             typeof PlayerReplacement !== 'undefined' ? PlayerReplacement : false,
  exitDelayWaitingRoom:          5,      // 5 second countdown once all players joined
  maxDurationBelowMinPlayersNeeded: 300, // kick after 5 minutes waiting
  maxHoursSession:               typeof MaxSessionTime !== 'undefined' ? MaxSessionTime : 2,
  recordData:                    typeof SaveData !== 'undefined' ? SaveData : true,
};
const verbosity = 1;
updateConfigFromUrl(sessionConfig);

let thisPlayerId = getCurrentPlayerId();
let playerColorMap = {};
let playerName = generateRandomName();

let currentLevel = 0;
let blockPositions = {};
let currentVoteCache = {};
let currentRawVoteCache = {};

let currentPhaseSnap = null;
let currentLevelSnap = null;
let iAmController = false;
let txBackoffMs = 0;
let leaseHeartbeatId = null;
let timerInterval = null;

let _lastLevelState = null;
let _lastLevelEndAt = null;

// AI player state
let aiVoteTimeoutId      = null;   // scheduled setTimeout for AI vote this round
let _aiRegistered        = false;  // guard: only register once per session
let _lastAIScheduledKey  = '';     // 'phase|endTime' key — same guard as groupestimation.js

// Which event currentRawVoteCache belongs to. Reset at each new voting round
// so leftover votes from an earlier round are never shown or counted again.
let _rawVoteCacheEvent = -1;

const instructionSteps = [
  {
    text: `Welcome to multi-player Rush Hour!\n\nWork together to solve each level. The game is played on a 6×6 grid, just like the classic Rush Hour puzzle.\n\nThe goal is to move the red TARGET block to the EXIT on the right side of the board.\n\nBlocks can slide only in the direction they face: horizontally or vertically.\n\nTry to work together to solve the puzzle in as few moves as possible!`,
    demo: 'board',
  },
  {
    text: `You are the yellow player 🟡\n\nEach round you have 5 seconds to vote on which block to move and in which direction. There is a timer at the bottom now. Click any arrow on any block to cast your vote. You can change it anytime before the timer runs out. Your choice will be represented by a yellow dot on the block. \n\nTry it now — click any arrow!`,
    demo: 'board-interactive',
  },
  {
    // Neutral on purpose: who the teammate is gets shown after matching
    // (team intro screen), so nothing here gives the condition away.
    text: `You'll be playing with one teammate.\n\nYou will see your teammate's choices the second they click on any of the buttons — coordination is key!\n\nRight before the game starts, you'll see who your teammate is.`,
    demo: 'teammates',
  },
  {
    text: `Key mechanic: if multiple players vote for the same block in the same direction, it moves that many cells in one round.\n\nYour teammate has already voted to move the red block right ➡. Click the same arrow to move it 2 cells at once!`,
    demo: 'multivote',
  },
  {
    text: `After every round, the blocks move and the game pauses for about 2 seconds.\n\nDuring this pause you can tell us what you thought of your teammate's move in that round. Your teammate's vote stays on the board so you can see what they did.\n\n   ↑  or  👍   I liked my teammate's move\n   ↓  or  👎   I didn't like my teammate's move\n\nThis is optional: if you have no opinion, just wait and the next round starts. You can change your answer during the pause. Your teammate will not see your ratings.`,
    demo: 'feedback',
  },
  {
    text: `That's it! You'll play 4 levels together. Your team need to finish a level within 100 rounds. \n\nYour player name is: ${playerName}\n\nPress Join Game when you're ready! Please do not refresh the page after joining the game.`,
    showNameEntry: true,
  },
];

// ── Mini practice board ──
const DEMO_CELL = 68, DEMO_GAP = 4, DEMO_COLS = 6, DEMO_ROWS = 6;
let demoPracticeTimer = null;
let demoVoted = false;
let demoMultiVoted = false;

function demoCellPx(col, row) {
  return { x: DEMO_GAP + col*(DEMO_CELL+DEMO_GAP), y: DEMO_GAP + row*(DEMO_CELL+DEMO_GAP) };
}

function buildDemoGrid(container) {
  // Exact pixel size of the grid content
  const totalW = DEMO_GAP + 6*(DEMO_CELL+DEMO_GAP);
  const totalH = DEMO_GAP + 6*(DEMO_CELL+DEMO_GAP);

  // Wrapper sized exactly to grid — exit marker attached here
  const wrapper = document.createElement('div');
  wrapper.style.cssText = `position:relative;width:${totalW}px;height:${totalH}px;`;

  const grid = document.createElement('div');
  grid.style.cssText = `display:grid;grid-template-columns:repeat(6,${DEMO_CELL}px);grid-template-rows:repeat(6,${DEMO_CELL}px);gap:${DEMO_GAP}px;background:#111;padding:${DEMO_GAP}px;border:1px solid #2a2a2a;border-radius:8px;position:relative;width:${totalW}px;height:${totalH}px;box-sizing:border-box;`;
  for (let i = 0; i < 36; i++) {
    const cell = document.createElement('div');
    cell.style.cssText = `width:${DEMO_CELL}px;height:${DEMO_CELL}px;background:#1a1a1a;border-radius:4px;border:1px solid #2a2a2a;`;
    grid.appendChild(cell);
  }
  wrapper.appendChild(grid);

  // Exit marker on the wrapper, aligned to row 2
  const exit = document.createElement('div');
  exit.style.cssText = `position:absolute;right:-12px;top:${DEMO_GAP+2*(DEMO_CELL+DEMO_GAP)}px;width:10px;height:${DEMO_CELL}px;background:#2a9d8f;border-radius:0 4px 4px 0;display:flex;align-items:center;justify-content:center;writing-mode:vertical-rl;font-size:7px;font-family:'Space Mono',monospace;color:white;`;
  exit.textContent = 'EXIT';
  wrapper.appendChild(exit);

  container.appendChild(wrapper);
  return grid;  // return grid so blocks are appended to it
}

function addDemoBlock(grid, type, dir, col, row, size, extraHtml) {
  const el = document.createElement('div');
  const w = dir === 'h' ? size*(DEMO_CELL+DEMO_GAP)-DEMO_GAP : DEMO_CELL;
  const h = dir === 'v' ? size*(DEMO_CELL+DEMO_GAP)-DEMO_GAP : DEMO_CELL;
  const pos = demoCellPx(col, row);
  el.style.cssText = `position:absolute;left:${pos.x}px;top:${pos.y}px;width:${w}px;height:${h}px;border-radius:6px;border:2px solid rgba(255,255,255,.15);overflow:hidden;transition:left .35s ease,top .35s ease;`;
  el.style.background = type === 'target' ? '#e63946' : '#457b9d';
  el.dataset.dir = dir;
  el.dataset.col = col;
  el.dataset.row = row;
  el.dataset.size = size;
  if (extraHtml) el.innerHTML = extraHtml;
  grid.appendChild(el);
  return el;
}

function renderDemoInstructions(demoKey) {
  if (_demoKeyHandler) { document.removeEventListener('keydown', _demoKeyHandler); _demoKeyHandler = null; }
  clearInterval(demoPracticeTimer);
  demoPracticeTimer = null;
  demoVoted = false;
  demoMultiVoted = false;
  const demo = document.getElementById('instructionDemo');
  demo.innerHTML = '';

  if (demoKey === 'board') {
    // Static board
    const gridWrap = document.createElement('div');
    gridWrap.style.position = 'relative';
    const grid = buildDemoGrid(gridWrap);
    addDemoBlock(grid, 'target', 'h', 0, 2, 2,
      '<div style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-size:9px;font-family:\'Space Mono\',monospace;opacity:.6;">TARGET</div>');
    addDemoBlock(grid, 'obstacle', 'v', 2, 1, 2, '');
    addDemoBlock(grid, 'obstacle', 'h', 3, 0, 2, '');
    addDemoBlock(grid, 'obstacle', 'v', 4, 2, 2, '');
    demo.appendChild(gridWrap);
  }

  else if (demoKey === 'board-interactive') {
    // Yellow badge + interactive board + timer
    const wrapper = document.createElement('div');
    wrapper.style.cssText = 'display:flex;flex-direction:column;gap:12px;';

    const badge = document.createElement('div');
    badge.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px 14px;background:#1a1a1a;border-radius:8px;border:1px solid #2a2a2a;width:fit-content;';
    badge.innerHTML = '<div style="width:16px;height:16px;border-radius:50%;background:#f4c400;box-shadow:0 0 8px #f4c400;"></div><span style="font-family:\'Space Mono\',monospace;font-size:12px;color:#f4c400;">You are the yellow player</span>';
    wrapper.appendChild(badge);

    const gridWrap = document.createElement('div');
    gridWrap.style.cssText = 'position:relative;display:inline-block;';
    const grid = buildDemoGrid(gridWrap);
    const target = addDemoBlock(grid, 'target', 'h', 0, 2, 2,
      '<div style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-size:9px;font-family:\'Space Mono\',monospace;opacity:.6;">TARGET</div>');
    const b1 = addDemoBlock(grid, 'obstacle', 'v', 2, 1, 2, '');
    const b2 = addDemoBlock(grid, 'obstacle', 'h', 3, 0, 2, '');
    const b3 = addDemoBlock(grid, 'obstacle', 'v', 4, 2, 2, '');

    const btnStyle = 'position:absolute;background:rgba(0,0,0,.6);border:2px solid rgba(255,255,255,.5);color:white;border-radius:5px;cursor:pointer;font-size:18px;padding:2px 8px;line-height:1;z-index:20;font-weight:bold;';
    const nextBtn = document.getElementById('nextInstruction');
    nextBtn.style.display = 'none';

    const timerEl = document.createElement('div');
    timerEl.style.cssText = "font-family:'Space Mono',monospace;font-size:36px;font-weight:700;color:#f4a261;text-align:center;margin-top:8px;";
    timerEl.textContent = '5';

    // Track which block+dir was voted
    let demoVoteBlock = null, demoVoteDir = null, demoYellowDot = null;

    [target, b1, b2, b3].forEach(function(block) {
      const dir = block.dataset.dir;
      const fwd = dir === 'h' ? '\u2192' : '\u2193';
      const bck = dir === 'h' ? '\u2190' : '\u2191';
      const fb = document.createElement('button');
      fb.innerHTML = fwd;
      fb.style.cssText = btnStyle + (dir === 'h' ? 'right:28px;top:50%;transform:translateY(-50%);' : 'bottom:28px;left:50%;transform:translateX(-50%);');
      const bb = document.createElement('button');
      bb.innerHTML = bck;
      bb.style.cssText = btnStyle + (dir === 'h' ? 'left:28px;top:50%;transform:translateY(-50%);' : 'top:28px;left:50%;transform:translateX(-50%);');

      function onVote(voteDir) {
        demoVoted = true;
        demoVoteBlock = block;
        demoVoteDir = voteDir;
        // Remove old yellow dot
        if (demoYellowDot) demoYellowDot.remove();
        // Show yellow dot on voted side
        demoYellowDot = document.createElement('span');
        const dotBase = 'position:absolute;width:13px;height:13px;border-radius:50%;background:#f4c400;box-shadow:0 0 5px #f4c400;z-index:15;';
        if (dir === 'h') {
          demoYellowDot.style.cssText = dotBase + (voteDir === 'fwd' ? 'right:6px;top:calc(50% - 6px);' : 'left:6px;top:calc(50% - 6px);');
        } else {
          demoYellowDot.style.cssText = dotBase + (voteDir === 'fwd' ? 'bottom:6px;left:calc(50% - 6px);' : 'top:6px;left:calc(50% - 6px);');
        }
        block.appendChild(demoYellowDot);
      }

      fb.onclick = function() { onVote('fwd'); };
      bb.onclick = function() { onVote('back'); };
      block.appendChild(fb); block.appendChild(bb);
    });

    wrapper.appendChild(gridWrap);
    wrapper.appendChild(timerEl);
    demo.appendChild(wrapper);

    let t = 5;
    function tickDemo() {
      t--;
      if (t <= 0) {
        clearInterval(demoPracticeTimer);
        timerEl.textContent = '0';
        timerEl.style.color = '#e63946';
        setTimeout(function() {
          if (demoVoted && demoVoteBlock) {
            // Animate the voted block moving 1 cell
            const dir = demoVoteBlock.dataset.dir;
            const col = parseInt(demoVoteBlock.dataset.col);
            const row = parseInt(demoVoteBlock.dataset.row);
            const size = parseInt(demoVoteBlock.dataset.size);
            const isFwd = demoVoteDir === 'fwd';
            const newCol = dir === 'h' ? col + (isFwd ? 1 : -1) : col;
            const newRow = dir === 'v' ? row + (isFwd ? 1 : -1) : row;
            // Bounds check
            const validH = dir === 'h' && newCol >= 0 && newCol + size <= DEMO_COLS;
            const validV = dir === 'v' && newRow >= 0 && newRow + size <= DEMO_ROWS;
            if (validH || validV) {
              const pos = demoCellPx(newCol, newRow);
              demoVoteBlock.style.left = pos.x + 'px';
              demoVoteBlock.style.top  = pos.y + 'px';
              demoVoteBlock.dataset.col = newCol;
              demoVoteBlock.dataset.row = newRow;
            }
            // Clear dot and highlight
            if (demoYellowDot) { setTimeout(function(){ if(demoYellowDot) demoYellowDot.remove(); }, 300); }
            grid.querySelectorAll('button').forEach(b => {
              b.style.background = 'rgba(0,0,0,.6)';
              b.style.borderColor = 'rgba(255,255,255,.5)';
            });
            timerEl.textContent = '\u2713 Block moved!';
            timerEl.style.color = '#2a9d8f';
            timerEl.style.fontSize = '18px';
            nextBtn.style.display = 'inline-block';
          } else {
            // No vote — restart countdown
            t = 5; timerEl.textContent = '5'; timerEl.style.color = '#f4a261';
            timerEl.style.fontSize = '36px';
            demoPracticeTimer = setInterval(tickDemo, 1000);
          }
        }, 800);
        return;
      }
      timerEl.textContent = t;
      timerEl.style.color = t <= 2 ? '#e63946' : '#f4a261';
    }
    demoPracticeTimer = setInterval(tickDemo, 1000);
  }

  else if (demoKey === 'teammates') {
    // You + a neutral grey teammate (real color depends on the condition)
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;';
    [['#f4c400','You (yellow)'], ['#bbbbbb','Your teammate']].forEach(function(pair) {
      const item = document.createElement('div');
      item.style.cssText = 'display:flex;align-items:center;gap:10px;padding:12px 16px;background:#1a1a1a;border-radius:8px;border:1px solid #2a2a2a;';
      item.innerHTML = '<div style="width:22px;height:22px;border-radius:50%;background:' + pair[0] + ';box-shadow:0 0 8px ' + pair[0] + ';flex-shrink:0;"></div><div style="font-family:\'Space Mono\',monospace;font-size:12px;color:' + pair[0] + ';">' + pair[1] + '</div>';
      wrap.appendChild(item);
    });
    demo.appendChild(wrap);
  }

  else if (demoKey === 'multivote') {
    // Multi-vote demo
    const gridWrap = document.createElement('div');
    gridWrap.style.cssText = 'position:relative;';
    const grid = buildDemoGrid(gridWrap);
    const target = addDemoBlock(grid, 'target', 'h', 2, 2, 2,
      '<div style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-size:9px;font-family:\'Space Mono\',monospace;opacity:.6;">TARGET</div>');

    const mateDot = document.createElement('span');
    mateDot.style.cssText = 'position:absolute;right:6px;top:calc(50% - 6px);width:13px;height:13px;border-radius:50%;background:#bbbbbb;box-shadow:0 0 5px #bbbbbb;z-index:15;';
    target.appendChild(mateDot);

    const btnStyle = 'position:absolute;background:rgba(0,0,0,.6);border:2px solid rgba(255,255,255,.5);color:white;border-radius:5px;cursor:pointer;font-size:18px;padding:2px 8px;line-height:1;z-index:20;font-weight:bold;';
    const fwdBtn = document.createElement('button');
    fwdBtn.innerHTML = '\u2192';
    fwdBtn.style.cssText = btnStyle + 'right:28px;top:50%;transform:translateY(-50%);';

    const resultEl = document.createElement('div');
    resultEl.style.cssText = 'margin-top:14px;font-family:"Space Mono",monospace;font-size:13px;color:#2a9d8f;text-align:center;min-height:20px;';

    const nextBtn = document.getElementById('nextInstruction');
    nextBtn.style.display = 'none';

    fwdBtn.onclick = function() {
      if (demoMultiVoted) return;
      demoMultiVoted = true;
      fwdBtn.style.background = 'rgba(255,255,255,.25)';
      fwdBtn.style.borderColor = 'white';
      const yellowDot = document.createElement('span');
      yellowDot.style.cssText = 'position:absolute;right:6px;top:calc(50% + 8px);width:13px;height:13px;border-radius:50%;background:#f4c400;box-shadow:0 0 5px #f4c400;z-index:15;';
      target.appendChild(yellowDot);
      setTimeout(function() {
        const pos = demoCellPx(4, 2);
        target.style.left = pos.x + 'px';
        resultEl.textContent = '2 votes \u2192 moves 2 cells! \u2713';
        nextBtn.style.display = 'inline-block';
      }, 600);
    };

    target.appendChild(fwdBtn);
    demo.appendChild(gridWrap);
    demo.appendChild(resultEl);
  }

  else if (demoKey === 'feedback') {
    // Try the like / dislike keys
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:10px;';
    wrap.innerHTML = `
      <div style="display:flex;gap:10px;">
        <button class="rh-btn" id="demoLike">👍 Liked it (↑)</button>
        <button class="rh-btn" id="demoDislike">👎 Didn't (↓)</button>
      </div>
      <div id="demoFeedbackMsg" style="font-family:'Space Mono',monospace;font-size:12px;color:#888;">Try it: press ↑ or ↓, or click a button.</div>`;
    demo.appendChild(wrap);
    const msg = wrap.querySelector('#demoFeedbackMsg');
    const show = (v) => { msg.textContent = v > 0 ? '👍 Got it: you liked your teammate\'s move' : '👎 Got it: you didn\'t like your teammate\'s move'; msg.style.color = v > 0 ? '#2a9d8f' : '#e63946'; };
    wrap.querySelector('#demoLike').onclick = () => show(1);
    wrap.querySelector('#demoDislike').onclick = () => show(-1);
    _demoKeyHandler = (e) => {
      if (e.key === 'ArrowUp')   { e.preventDefault(); show(1); }
      if (e.key === 'ArrowDown') { e.preventDefault(); show(-1); }
    };
    document.addEventListener('keydown', _demoKeyHandler);
  }
}

let _demoKeyHandler = null;


let currentStep = 0;
if (URL_PARAMS.has('skipinstruction')) currentStep = instructionSteps.length - 1;

function renderInstructionStep() {
  const step = instructionSteps[currentStep];
  document.getElementById('instructionText').innerText = step.text;
  const nextBtn = document.getElementById('nextInstruction');
  nextBtn.style.display = currentStep < instructionSteps.length - 1 ? 'inline-block' : 'none';
  document.getElementById('name-entry').style.display = step.showNameEntry ? 'block' : 'none';
  renderDemoInstructions(step.demo);
}

document.getElementById('nextInstruction').onclick = () => {
  if (currentStep < instructionSteps.length - 1) { currentStep++; renderInstructionStep(); }
};

document.getElementById('consentProceed').onclick = () => {
  if (!document.getElementById('consentcheckbox').checked) {
    alert('Please check the consent box to proceed.');
    return;
  }
  document.getElementById('consentScreen').style.display = 'none';
  document.getElementById('instructionsScreen').style.display = 'block';
  renderInstructionStep();
};

document.getElementById('joinBtn').onclick = (e) => {
  e.preventDefault();
  if (_demoKeyHandler) { document.removeEventListener('keydown', _demoKeyHandler); _demoKeyHandler = null; }
  document.getElementById('instructionsScreen').style.display = 'none';
  document.getElementById('waitingRoomScreen').style.display = 'block';
  joinSession();
};

const funList = {
  sessionChangeFunction: {
    joinedWaitingRoom,
    updateWaitingRoom,
    startSession,
    updateOngoingSession,
    endSession,
  },
  receiveStateChangeFunction: receiveStateChange,
  evaluateUpdateFunction: evaluateUpdate,
  removePlayerStateFunction: removePlayerState,
};

// 'reactions' (like/dislike keys) is deliberately NOT listened to, so a
// player's reactions are never shown to their teammate.
const listenerPaths = ['players', 'blocks', 'phase', 'level', 'votes', 'moves', 'condition', 'probeAnswers'];

// ── Shared clock ──────────────────────────────────────────────────────────
// Every client counts down to the same endTime, measured on Firebase's
// server clock (Date.now() + this client's offset from the server). So the
// voting window closes at the same real moment for everyone, even if a
// participant's computer clock is wrong.
let _serverTimeOffset = 0;
function serverNow() { return Date.now() + _serverTimeOffset; }
onValue(fbRef(getDatabase(), '.info/serverTimeOffset'), snap => {
  _serverTimeOffset = Number(snap.val()) || 0;
});

initializeMPLIB(sessionConfig, studyId, funList, listenerPaths, verbosity);

// If a player refreshes or closes the tab mid-session, signal disconnect to all other clients.
window.addEventListener('beforeunload', () => {
  leaveSession();
});

let _waitingRoomTimeoutId = null;
let _waitingRoomDeadline = null;
const WAITING_ROOM_TIMEOUT_MS = 5 * 60 * 1000;

// Waiting room shows no player counts: "1 / 2" or "2 / 2" would reveal how
// many real people are on the team, which gives the framing away.
const WAITING_MSG = `<div>Looking for your teammate…</div>
  <div style="color:#555;font-size:12px;margin-top:8px;">This can take a few minutes. Please keep this tab open.</div>`;

function joinedWaitingRoom() {
  _waitingRoomDeadline = Date.now() + WAITING_ROOM_TIMEOUT_MS;
  document.getElementById('messageWaitingRoom').innerHTML = WAITING_MSG;
  _startWaitingRoomCountdown();
}

function _startWaitingRoomCountdown() {
  if (_waitingRoomTimeoutId) return;
  _waitingRoomTimeoutId = setInterval(() => {
    const secsLeft = Math.ceil((_waitingRoomDeadline - Date.now()) / 1000);
    if (secsLeft <= 0) {
      clearInterval(_waitingRoomTimeoutId);
      _waitingRoomTimeoutId = null;
      document.getElementById('waitingRoomScreen').style.display = 'none';
      const msg = document.createElement('div');
      msg.style.cssText = 'max-width:500px;margin:80px auto;text-align:center;color:#f0f0f0;font-family:"Space Mono",monospace;';
      msg.innerHTML = `<h2 style="color:#e63946;margin-bottom:16px;">Session Timed Out</h2>
        <p style="color:#aaa;">We couldn't find a teammate within 5 minutes.<br>
        Please return to Prolific and try again later.</p>`;
      document.body.appendChild(msg);
      leaveSession();
      return;
    }
  }, 1000);
}

function updateWaitingRoom(info) {
  const [countdown, secsLeft] = getWaitRoomInfo();
  const el = document.getElementById('messageWaitingRoom');
  // ai pool: keep "looking" up during the countdown too (see startSession)
  if (countdown && POOL === 'hh') {
    el.innerHTML = `<div style="color:var(--exit)">Teammate found! Starting in ${secsLeft}s…</div>`;
  } else {
    el.innerHTML = WAITING_MSG;
  }
}

// In the ai pool the session starts instantly (only one participant is
// needed). An instant match is a giveaway that the teammate isn't a person,
// so wait a random 10-30s on the "looking for your teammate" screen first,
// then show "Teammate found!" like the hh pool does.
const AI_POOL_FAKE_WAIT_MS = [10000, 30000];

function startSession() {
  if (_waitingRoomTimeoutId) { clearInterval(_waitingRoomTimeoutId); _waitingRoomTimeoutId = null; }
  const go = () => {
    document.getElementById('waitingRoomScreen').style.display = 'none';
    document.getElementById('gameScreen').style.display = 'flex';
    initGame();
  };
  if (POOL !== 'ai') { go(); return; }
  const [lo, hi] = AI_POOL_FAKE_WAIT_MS;
  const wait = lo + Math.random() * (hi - lo);
  document.getElementById('messageWaitingRoom').innerHTML = WAITING_MSG;
  setTimeout(() => {
    let n = 5;
    const el = document.getElementById('messageWaitingRoom');
    const tick = () => {
      el.innerHTML = `<div style="color:var(--exit)">Teammate found! Starting in ${n}s…</div>`;
      if (n-- <= 0) { clearInterval(iv); go(); }
    };
    const iv = setInterval(tick, 1000);
    tick();
  }, wait);
}

function updateOngoingSession() {}
function endSession() {
  // Show disconnection message on all screens
  document.getElementById('gameScreen').style.display = 'none';
  document.getElementById('waitingRoomScreen').style.display = 'none';
  const msg = document.createElement('div');
  msg.style.cssText = 'max-width:500px;margin:80px auto;text-align:center;color:#f0f0f0;font-family:"Space Mono",monospace;';
  msg.innerHTML = `<h2 style="color:#e63946;margin-bottom:16px;">Session Ended</h2>
    <p style="color:#aaa;">A player disconnected. The session has been closed.<br>
    Please return to Prolific and try again.</p>`;
  document.body.appendChild(msg);
}

function removePlayerState(playerId) {
  // A player disconnected — end the session for everyone
  leaveSession();
}

function initGame() {
  thisPlayerId = getCurrentPlayerId();
  assignColors();
  writePlayerName();
  renderPlayerPanel();
  initGrid();

  (async () => {
    try {
      await updateStateTransaction('phase', 'lease', { currentEvent: 0 });
      setTimeout(async () => {
        const hasCurrent = !!(currentPhaseSnap && currentPhaseSnap.current);
        if (!hasCurrent) {
          await updateStateTransaction('phase', 'advance', {
            expectVersion: 0,
            nextPhase: 'voting',
            durationMs: VOTING_DURATION * 1000,
            eventNumber: 0,
          });
        }
      }, 200);
    } catch (e) { console.warn('[phase bootstrap]', e); }
  })();

  startLeaseHeartbeat();
  seedCondition();
  seedLevelIfNeeded();
  if (AI_MODE) registerAIPlayer();
}

function assignColors() {
  playerColorMap[thisPlayerId] = {
    color: 0,  // always yellow for self
    name: playerName,
  };
}

function writePlayerName() {
  updateStateDirect(`players/${thisPlayerId}`, { name: playerName }, 'register player');
}

function renderPlayerPanel() {
  // Row 1 is always you. Row 2 (green) / row 3 (purple) is the teammate,
  // shown once the condition is known (applyFraming), so it can't flash
  // the wrong label first.
  document.getElementById('pb1').classList.add('active');
  ['pb2', 'pb3'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
}

// ─────────────────────────────────────────
//  Condition + framing (labels are drawn per window)
// ─────────────────────────────────────────
let conditionSnap = {};          // { pool, frame, aiType, seededBy, seededAt }
let _conditionRecorded = false;

const currentFrame = () => conditionSnap.frame || null;

let _iRandomized = false;          // this client holds the session's randomization slot
let _assignment = 'pending';

// One client per session (the lowest player id) draws the condition with
// blockRandomization, then writes it to the shared 'condition' node; the
// other client just reads it. firebasepsych is loaded on demand so a
// problem there can't stop the game from loading.
async function seedCondition() {
  let proposed;
  if (FRAME_OVERRIDE) {
    proposed = { aiType: POOL === 'ai' ? (AI_OVERRIDE || 'initiator') : 'none', frame: FRAME_OVERRIDE };
    _assignment = 'forced';
  } else {
    const ids = (getCurrentPlayerIds() || []).slice().sort();
    const iAmRandomizer = ids.length === 0 || ids[0] === thisPlayerId;
    if (!iAmRandomizer) {
      // Wait for the randomizer's write; if it never comes, fall back.
      await new Promise(r => setTimeout(r, 15000));
      if (currentFrame()) return;
      _assignment = 'random_fallback_waited';
    }
    const conds = CONDITIONS[POOL];
    let idx = null;
    if (iAmRandomizer) {
      try {
        const fp = await import('./firebasepsych1.0.js');
        idx = (await fp.blockRandomization(studyId, RANDOMIZATION_NAME, conds.length, MAX_SESSION_MINUTES, 1))[0];
        _iRandomized = true;
        _assignment = 'block';
      } catch (e) {
        console.error('[condition] blockRandomization failed, using random', e);
        _assignment = 'random_fallback';
      }
    }
    if (idx === null || idx === undefined) idx = Math.floor(Math.random() * conds.length);
    proposed = { ...conds[idx], condIndex: idx };
  }
  proposed = { ...proposed, pool: POOL, assignment: _assignment };
  for (let attempt = 0; attempt < 6; attempt++) {
    const ok = await updateStateTransaction('condition', 'seed', proposed);
    if (ok || currentFrame()) return;
    await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
  }
}

async function finalizeConditionSlot() {
  if (!_iRandomized) return;
  _iRandomized = false;
  try {
    const fp = await import('./firebasepsych1.0.js');
    await fp.finalizeBlockRandomization(studyId, RANDOMIZATION_NAME);
  } catch (e) { console.error('[condition] finalize failed', e); }
}

/** Is `pid` shown as a robot in THIS window? */
function shownAsRobot(pid) {
  if (pid === thisPlayerId) return false;
  const isAI = pid === AI_PLAYER_ID;
  // 'swap': ai pool -> the AI is shown as a person; hh pool -> the other
  // participant is shown as a robot (in both windows, so it's symmetric).
  return currentFrame() === 'swap' ? !isAI : isAI;
}

function displayNameFor(pid) {
  if (pid === thisPlayerId) return playerName;
  const info = playerColorMap[pid] || {};
  if (shownAsRobot(pid)) return ROBOT_LABEL;
  return pid === AI_PLAYER_ID ? (info.humanName || 'Player') : (info.name || 'Player');
}

function colorFor(pid) {
  if (pid === thisPlayerId) return 0;
  return shownAsRobot(pid) ? AI_COLOR : HUMAN_COLOR;
}

function getTeammateId() {
  return Object.keys(playerColorMap).find(pid => pid !== thisPlayerId) || null;
}

function applyFraming() {
  if (!currentFrame()) return;
  Object.keys(playerColorMap).forEach(pid => { playerColorMap[pid].color = colorFor(pid); });
  const mate = getTeammateId();
  const mateColor = mate ? colorFor(mate) : null;
  document.getElementById('pb2').style.display = mateColor === HUMAN_COLOR ? '' : 'none';
  document.getElementById('pb3').style.display = mateColor === AI_COLOR ? '' : 'none';
  Object.keys(playerColorMap).forEach(updatePlayerNameDisplay);
  updateVoteDisplay(currentRawVoteCache);
  if (!_conditionRecorded) {
    _conditionRecorded = true;
    updateStateDirect(`players/${thisPlayerId}`, {
      pool: POOL, frame: currentFrame(), aiType: conditionSnap.aiType || 'none',
    }, 'condition');
  }
  refreshTeamIntro();
}

async function seedLevelIfNeeded() {
  try {
    await updateStateTransaction('level', 'seed', {});
  } catch (e) { /* already seeded */ }
}

// ─────────────────────────────────────────
//  Team intro screen (before level 1)
// ─────────────────────────────────────────
// Tells each player who their teammate is, in this window's framing.
// Both windows count down to the same level.playAt (server clock).
let _introTimerId = null;

function showTeamIntro() {
  let el = document.getElementById('teamIntro');
  if (!el) {
    el = document.createElement('div');
    el.id = 'teamIntro';
    el.style.cssText = 'position:fixed;inset:0;z-index:1500;background:rgba(0,0,0,.92);display:flex;align-items:center;justify-content:center;';
    document.body.appendChild(el);
  }
  el.style.display = 'flex';
  refreshTeamIntro();
  clearInterval(_introTimerId);
  _introTimerId = setInterval(refreshTeamIntro, 250);
}

function hideTeamIntro() {
  clearInterval(_introTimerId);
  _introTimerId = null;
  const el = document.getElementById('teamIntro');
  if (el) el.style.display = 'none';
}

function refreshTeamIntro() {
  const el = document.getElementById('teamIntro');
  if (!el || el.style.display === 'none') return;
  const mate = getTeammateId();
  const colors = ['#f4c400', '#44cc44', '#9b59ff'];
  const secs = Math.max(0, Math.ceil((Number(currentLevelSnap?.playAt || 0) - serverNow()) / 1000));
  let mateHtml = '<div style="color:#888;">Getting your team ready…</div>';
  if (mate && currentFrame()) {
    const robot = shownAsRobot(mate);
    const c = colors[colorFor(mate)];
    mateHtml = `
      <div style="display:flex;align-items:center;gap:12px;justify-content:center;">
        <div style="width:22px;height:22px;border-radius:50%;background:${c};box-shadow:0 0 8px ${c};"></div>
        <div style="font-size:20px;font-weight:600;color:${c};">${displayNameFor(mate)}</div>
      </div>
      <div style="color:#ccc;margin-top:10px;font-size:15px;">
        ${robot ? 'Your teammate is a <b>robot player</b> (controlled by a computer).'
                : 'Your teammate is <b>another participant</b>, playing live with you.'}
      </div>`;
  }
  el.innerHTML = `
    <div class="survey-card" style="text-align:center;min-width:420px;">
      <div class="card-title" style="margin-bottom:14px;">Your team</div>
      <div style="display:flex;align-items:center;gap:10px;justify-content:center;margin-bottom:18px;color:#f4c400;">
        <div style="width:16px;height:16px;border-radius:50%;background:#f4c400;"></div>
        <div>You: ${playerName}</div>
      </div>
      ${mateHtml}
      <div style="margin-top:22px;font-family:'Space Mono',monospace;color:var(--timer-color);">
        ${currentLevelSnap?.playAt ? `The game starts in ${secs}s…` : ''}
      </div>
    </div>`;
}

// ─────────────────────────────────────────
//  Grid rendering
// ─────────────────────────────────────────
function initGrid() {
  const g = document.getElementById('rhGrid');
  g.innerHTML = '';
  // Background cells
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const cell = document.createElement('div');
      cell.className = 'rh-cell';
      g.appendChild(cell);
    }
  }
}

// Convert grid col/row to pixel offsets within the grid element.
// The grid has padding=GAP on all sides, then cells are CELL px with GAP between.
function cellPx(col, row) {
  return {
    x: GAP + col * (CELL + GAP),
    y: GAP + row * (CELL + GAP),
  };
}

function renderLevel(levelIdx) {
  const g = document.getElementById('rhGrid');
  // Remove any existing block elements (leave background cells)
  g.querySelectorAll('.rh-block').forEach(el => el.remove());
  blockPositions = {};

  const level = LEVELS[levelIdx];
  if (!level) return;

  level.blocks.forEach(b => {
    blockPositions[b.id] = { col: b.col, row: b.row };
    renderBlock(b.id, b.type, b.dir, b.col, b.row, b.size);
  });

  document.getElementById('levelIndicator').textContent = `Level ${levelIdx + 1} of ${NUM_LEVELS}`;
}

function renderBlock(id, type, dir, col, row, size) {
  const g = document.getElementById('rhGrid');

  // Remove old element if it exists (for re-renders)
  const old = document.getElementById('rh-' + id);
  if (old) old.remove();

  const el = document.createElement('div');
  el.id = 'rh-' + id;
  el.className = 'rh-block ' + type;
  el.dataset.bid  = id;
  el.dataset.dir  = dir;
  el.dataset.size = size;
  el.dataset.type = type;
  el.dataset.col  = col;
  el.dataset.row  = row;

  const fwdArrow  = dir === 'h' ? '→' : '↓';
  const backArrow = dir === 'h' ? '←' : '↑';

  const dotBase = `width:13px;height:13px;border-radius:50%;display:inline-block;`;
  const btnStyle = `position:absolute;background:rgba(0,0,0,.6);
    border:2px solid rgba(255,255,255,.5);color:white;border-radius:5px;
    cursor:pointer;font-size:22px;padding:3px 10px;line-height:1;z-index:20;font-weight:bold;`;

  let html = '';

  if (dir === 'h') {
    html += `<div id="bdots-${id}" style="position:absolute;left:6px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:3px;">
      <span class="vdot" id="dot-${id}-back-0" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-back-1" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-back-2" style="${dotBase}"></span>
    </div>`;
    html += `<div id="fdots-${id}" style="position:absolute;right:6px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:3px;">
      <span class="vdot" id="dot-${id}-fwd-0" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-fwd-1" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-fwd-2" style="${dotBase}"></span>
    </div>`;
    html += `<button class="dir-btn back-btn" style="${btnStyle}left:28px;top:50%;transform:translateY(-50%);">${backArrow}</button>`;
    html += `<button class="dir-btn fwd-btn"  style="${btnStyle}right:28px;top:50%;transform:translateY(-50%);">${fwdArrow}</button>`;
  } else {
    html += `<div id="bdots-${id}" style="position:absolute;top:6px;left:50%;transform:translateX(-50%);display:flex;flex-direction:row;gap:3px;">
      <span class="vdot" id="dot-${id}-back-0" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-back-1" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-back-2" style="${dotBase}"></span>
    </div>`;
    html += `<div id="fdots-${id}" style="position:absolute;bottom:6px;left:50%;transform:translateX(-50%);display:flex;flex-direction:row;gap:3px;">
      <span class="vdot" id="dot-${id}-fwd-0" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-fwd-1" style="${dotBase}"></span>
      <span class="vdot" id="dot-${id}-fwd-2" style="${dotBase}"></span>
    </div>`;
    html += `<button class="dir-btn back-btn" style="${btnStyle}top:28px;left:50%;transform:translateX(-50%);">${backArrow}</button>`;
    html += `<button class="dir-btn fwd-btn"  style="${btnStyle}bottom:28px;left:50%;transform:translateX(-50%);">${fwdArrow}</button>`;
  }

  el.innerHTML = html;

  // Wire up vote buttons
  el.querySelector('.fwd-btn').addEventListener('click',  e => { e.stopPropagation(); castVote(id, 'fwd');  });
  el.querySelector('.back-btn').addEventListener('click', e => { e.stopPropagation(); castVote(id, 'back'); });

  // ── KEY FIX: size and position the block using absolute pixels ──
  // The grid uses CSS Grid for the background cells, but blocks float above it
  // as position:absolute children. The grid itself must be position:relative.
  const w = dir === 'h' ? size * (CELL + GAP) - GAP : CELL;
  const h = dir === 'v' ? size * (CELL + GAP) - GAP : CELL;
  const pos = cellPx(col, row);

  el.style.position = 'absolute';
  el.style.left     = pos.x + 'px';
  el.style.top      = pos.y + 'px';
  el.style.width    = w + 'px';
  el.style.height   = h + 'px';
  el.style.overflow = 'hidden';
  // Do NOT set display:flex — all children are position:absolute inside

  if (col >= COLS) {
    el.style.display = 'none';
  }

  g.appendChild(el);
}

function updateBlockPosition(id, col, row) {
  const el = document.getElementById('rh-' + id);
  if (!el) return;
  if (col >= COLS) { el.style.display = 'none'; return; }
  el.dataset.col = col;
  el.dataset.row = row;
  const pos = cellPx(col, row);
  el.style.transition = 'left .35s ease, top .35s ease';
  el.style.left = pos.x + 'px';
  el.style.top  = pos.y + 'px';
}

// ─────────────────────────────────────────
//  Voting
// ─────────────────────────────────────────
let myVote = null;

function castVote(blockId, dir) {
  // No votes once the timer has hit 0 or outside the voting phase.
  if (_votingClosed || currentPhaseSnap?.current !== 'voting') return;
  if (currentLevelSnap?.state !== 'play') return;
  if (myVote && myVote.blockId === blockId && myVote.dir === dir) {
    myVote = null;
  } else {
    myVote = { blockId, dir };
  }

  document.querySelectorAll('.dir-btn').forEach(b => {
    b.style.background = 'rgba(0,0,0,.5)';
    b.style.borderColor = 'rgba(255,255,255,.3)';
  });
  if (myVote) {
    const blockEl = document.getElementById('rh-' + blockId);
    if (blockEl) {
      const btn = blockEl.querySelector('.' + dir + '-btn');
      if (btn) { btn.style.background = 'rgba(255,255,255,.25)'; btn.style.borderColor = 'white'; }
    }
  }

  const eventNum = currentLevelSnap?.eventNumber || 0;
  const voteData = myVote ? { blockId, dir, timestamp: Date.now(), level: currentLevel } : null;
  updateStateDirect('votes/' + eventNum + '/' + thisPlayerId, voteData, 'player vote');
  updateMyVoteIndicator();
}

function updateRoundCounter(eventNumber) {
  const startAt = currentLevelSnap?.startAt || 0;
  const round = Math.max(0, (eventNumber || 0) - startAt);
  const el = document.getElementById('roundCounter');
  if (el) el.textContent = `Round ${round} / ${MAX_ROUNDS_PER_LEVEL}`;
}

function updateMyVoteIndicator() {
  const myColor = playerColorMap[thisPlayerId]?.color ?? 0;
  const pvEl = document.getElementById('pv' + (myColor + 1));
  if (!pvEl) return;
  if (!myVote) { pvEl.textContent = '—'; return; }
  const el = document.getElementById('rh-' + myVote.blockId);
  if (!el) return;
  const dir = el.dataset.dir;
  pvEl.innerHTML = myVote.dir === 'fwd'
    ? (dir === 'h' ? '→' : '↓')
    : (dir === 'h' ? '←' : '↑');
}

function updateVoteDisplay(votesForEvent) {
  const playerVotes = {};
  Object.entries(votesForEvent || {}).forEach(([pid, v]) => {
    if (!v) return;
    playerVotes[pid] = v;
  });

  // Reset all dots to empty
  document.querySelectorAll('.vdot').forEach(d => {
    d.className = 'vdot';
  });

  const colorClass = ['p1f', 'p2f', 'p3f'];
  const colorValues = ['#f4c400', '#44cc44', '#9b59ff'];

  Object.entries(playerColorMap).forEach(([pid, info]) => {
    if (typeof info.color !== 'number') return;   // label not known yet
    const colorIdx = info.color;
    const pvEl = document.getElementById('pv' + (colorIdx + 1));
    const v = playerVotes[pid];

    if (!v) { if (pvEl) pvEl.textContent = '—'; return; }

    // Light up this player's dot on the correct direction edge
    const dot = document.getElementById(`dot-${v.blockId}-${v.dir}-${colorIdx}`);
    if (dot) dot.className = 'vdot ' + colorClass[colorIdx];

    if (pvEl) {
      const blockEl = document.getElementById('rh-' + v.blockId);
      if (!blockEl) return;
      const bdir = blockEl.dataset.dir;
      pvEl.innerHTML = v.dir === 'fwd'
        ? (bdir === 'h' ? '→' : '↓')
        : (bdir === 'h' ? '←' : '↑');
    }
  });
}

// ─────────────────────────────────────────
//  Timer
// ─────────────────────────────────────────
function startLocalTimer(endTimeMs) {
  clearInterval(timerInterval);
  const tick = () => {
    const secsLeft = Math.max(0, Math.ceil((endTimeMs - serverNow()) / 1000));
    const el = document.getElementById('timerEl');
    if (el) {
      el.textContent = secsLeft;
      el.className = 'timer-big' + (secsLeft <= 2 ? ' urgent' : '');
    }
  };
  tick();
  timerInterval = setInterval(tick, 250);
  // Close voting exactly when the timer hits 0 (the controller still waits
  // VOTE_GRACE_MS before resolving, so votes already sent can arrive).
  clearTimeout(_closeVotingTimeoutId);
  _closeVotingTimeoutId = setTimeout(closeVoting, Math.max(0, endTimeMs - serverNow()));
}

let _votingClosed = true;
let _closeVotingTimeoutId = null;

function closeVoting() {
  if (_votingClosed) return;
  _votingClosed = true;
  setButtonsEnabled(false);
}

function stopLocalTimer() {
  clearInterval(timerInterval);
  const el = document.getElementById('timerEl');
  if (el) { el.textContent = '…'; el.className = 'timer-big'; }
}

function setButtonsEnabled(enabled) {
  document.querySelectorAll('.dir-btn').forEach(btn => {
    btn.style.display = enabled ? 'block' : 'none';
    btn.disabled = !enabled;
    // Always reset highlight when toggling — clears ghost highlights from previous round
    btn.style.background = 'rgba(0,0,0,.6)';
    btn.style.borderColor = 'rgba(255,255,255,.5)';
  });
}

// renderPhase fires on every phase child change, including the lease renewal
// every 500ms. Only act when the phase actually changes (current|endTime),
// otherwise the vote buttons get reset twice a second.
let _lastPhaseKey = '';

function renderPhase(p) {
  if (!p || !p.current) return;
  // Nothing votable outside 'play' (intro, surveys). Don't record the key,
  // so the round renders normally once play starts.
  if (p.current === 'voting' && currentLevelSnap?.state !== 'play') {
    setButtonsEnabled(false);
    return;
  }
  const key = `${p.current}|${p.endTime}`;
  if (key === _lastPhaseKey) return;
  _lastPhaseKey = key;

  if (p.current === 'voting') {
    closeProbe();
    closeFeedbackWindow();
    _votingClosed = false;
    setButtonsEnabled(true);
    startLocalTimer(p.endTime);
    startVotingRoundDisplay();
    // Schedule AI vote once per unique voting round, using phase|endTime as key
    // (same guard as groupestimation.js — more robust than eventNumber which may lag)
    if (AI_MODE) {
      const aiKey = `voting|${p.endTime}`;
      if (_lastAIScheduledKey !== aiKey) {
        _lastAIScheduledKey = aiKey;
        if (IS_BAYESIAN_MODE) {
          scheduleBayesianVote();
        } else {
          scheduleAIVote();
        }
      }
    }
  } else if (p.current === 'moving') {
    clearTimeout(_closeVotingTimeoutId);
    _votingClosed = true;
    stopLocalTimer();
    setButtonsEnabled(false);
  }
}

// At the start of every voting round, on every client: drop any votes left
// over from an earlier round (vote cache, dots, panel arrows, myVote), then
// redraw only votes that already belong to THIS round. Before this, a round
// where people voted but nothing moved left last round's dots and myVote in
// place, so re-clicking the same arrow cancelled instead of voting.
function startVotingRoundDisplay() {
  const ev = currentLevelSnap?.eventNumber || 0;
  if (_rawVoteCacheEvent !== ev) {
    currentRawVoteCache = {};
    _rawVoteCacheEvent = ev;
  }
  clearVoteDisplay();
  const mine = currentRawVoteCache[thisPlayerId];
  if (mine) myVote = { blockId: mine.blockId, dir: mine.dir };
  highlightMyVoteButton();
  updateVoteDisplay(currentRawVoteCache);
}

function highlightMyVoteButton() {
  document.querySelectorAll('.dir-btn').forEach(b => {
    b.style.background = 'rgba(0,0,0,.6)';
    b.style.borderColor = 'rgba(255,255,255,.5)';
  });
  if (!myVote) return;
  const blockEl = document.getElementById('rh-' + myVote.blockId);
  const btn = blockEl && blockEl.querySelector('.' + myVote.dir + '-btn');
  if (btn) { btn.style.background = 'rgba(255,255,255,.25)'; btn.style.borderColor = 'white'; }
}

// ─────────────────────────────────────────
//  Move resolution (rules live in rh_rules.js)
// ─────────────────────────────────────────
function levelMeta(levelIdx) {
  return buildBlockMeta((LEVELS[levelIdx] || LEVELS[0]).blocks);
}

/** Resolve this round's votes against the current board. Pure: changes nothing. */
function computeRound(votes) {
  return resolveMoves(blockPositions, netVotes(Object.values(votes || {})), levelMeta(currentLevel));
}

// The board each client shows comes from blocks/{event}, written by the
// controller once per round (full positions, not deltas). A client that
// misses a round catches up on the next one, and a new controller always
// starts from the same board everyone else sees.
let _lastBoardEvent = -1;

function applyBoardState(event, state) {
  if (!state || !state.positions) return;
  if (state.level !== currentLevel) return;   // late write from a previous level
  if (event <= _lastBoardEvent) return;       // out of order / replay
  _lastBoardEvent = event;

  Object.entries(state.positions).forEach(([bid, p]) => {
    const col = Number(p.col), row = Number(p.row);
    blockPositions[bid] = { col, row };
    if (col >= COLS) {
      const el = document.getElementById('rh-' + bid);
      if (el) el.style.display = 'none';
    } else {
      updateBlockPosition(bid, col, row);
    }
  });
  // Keep this round's vote dots/arrows visible during the pause, so players
  // can see what their teammate did while rating it. They clear when the
  // next voting round starts (startVotingRoundDisplay).
  myVote = null;
  if (state.probeStats) _probeStats = state.probeStats;
  if (!state.won && !state.probe) openFeedbackWindow(event);
  if (state.probe) {
    _activeProbe = { event, openedAt: Number(state.probeOpenedAt || serverNow()) };
    openProbe(event, state);
  }
  if (state.won) updateStateTransaction('level', 'toSurvey', { reason: 'cleared' });
}

function clearVoteDisplay() {
  document.querySelectorAll('.vdot').forEach(d => { d.className = 'vdot'; });
  document.querySelectorAll('.dir-btn').forEach(b => {
    b.style.background = 'rgba(0,0,0,.6)';
    b.style.borderColor = 'rgba(255,255,255,.5)';
  });
  ['pv1','pv2','pv3'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = '—';
  });
  myVote = null;
}


// ─────────────────────────────────────────
//  Probes
// ─────────────────────────────────────────
let _probeStats   = {};    // { seen, probed, lastProbeEvent }, latest from blocks/{event}
let _activeProbe  = null;  // { event, openedAt }
let _probeAnswers = {};    // event -> { pid: answer }
let _probeOpen    = null;  // this window's open probe: { event, state, shownAt, submitted }

const _bfsCache = new Map();
function cachedBfs(positions, meta) {
  const key = currentLevel + '|' + encodeBoardState(positions);
  if (!_bfsCache.has(key)) _bfsCache.set(key, bfsDistance({ ...positions }, meta));
  return _bfsCache.get(key);
}

function openProbe(event, state) {
  if (_probeOpen && _probeOpen.event === event) return;
  _probeOpen = { event, state, shownAt: 0, submitted: false, touched: { understand: false, withme: false } };
  setTimeout(() => renderProbe(event), 700);   // let the move animation finish first
}

function sliderHtml(id, question, left, right) {
  const ticks = [1,2,3,4,5,6,7].map(v => `<span>${v}</span>`).join('');
  return `
    <div style="margin:16px 0;">
      <div style="color:#eee;font-weight:600;margin-bottom:8px;">${question}</div>
      <input type="range" id="${id}" min="1" max="7" step="1" value="4"
        style="width:100%;accent-color:#666;" data-touched="0">
      <div style="display:flex;justify-content:space-between;font-size:11px;color:#777;padding:0 4px;">${ticks}</div>
      <div style="display:flex;justify-content:space-between;font-size:12px;color:#aaa;margin-top:2px;">
        <span>${left}</span><span>${right}</span></div>
    </div>`;
}

function renderProbe(event) {
  if (!_probeOpen || _probeOpen.event !== event || _probeOpen.submitted) return;
  let el = document.getElementById('probeOverlay');
  if (!el) {
    el = document.createElement('div');
    el.id = 'probeOverlay';
    el.style.cssText = 'position:fixed;inset:0;z-index:1200;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;';
    document.body.appendChild(el);
  }
  _probeOpen.shownAt = serverNow();
  el.innerHTML = `
    <div class="survey-card" style="width:480px;">
      <div class="card-title">Quick check-in</div>
      ${sliderHtml('probeUnderstand', 'How well do you understand what your teammate is doing?', 'Not at all', 'Completely')}
      ${sliderHtml('probeWithMe', 'Right now, my teammate is…', 'Working against me', 'Working with me')}
      <div style="font-size:11px;color:#777;">Move both sliders to continue. Reminder: press ↑ / ↓ any time to show you like / don't like your teammate's play.</div>
      <button id="probeSubmit" disabled style="opacity:.4;">Continue</button>
    </div>`;
  el.style.display = 'flex';
  const btn = el.querySelector('#probeSubmit');
  const check = () => {
    const ok = ['probeUnderstand', 'probeWithMe'].every(id => el.querySelector('#' + id).dataset.touched === '1');
    btn.disabled = !ok; btn.style.opacity = ok ? '1' : '.4';
  };
  ['probeUnderstand', 'probeWithMe'].forEach(id => {
    const sl = el.querySelector('#' + id);
    const touch = () => { sl.dataset.touched = '1'; sl.style.accentColor = '#2a9d8f'; check(); };
    sl.addEventListener('input', touch);
    sl.addEventListener('change', touch);
  });
  btn.onclick = () => submitProbe(event);
}

function probeRecord(event, extra) {
  const st = (_probeOpen && _probeOpen.state) || {};
  const mate = getTeammateId();
  return {
    level: currentLevel,
    frame: currentFrame(),
    labelShown: mate && shownAsRobot(mate) ? 'robot' : 'person',
    roundType: st.roundTypes ? (st.roundTypes[thisPlayerId] || null) : null,
    stratum: st.stratum || null,
    shownAt: _probeOpen ? _probeOpen.shownAt : 0,
    ...extra,
  };
}

function submitProbe(event) {
  if (!_probeOpen || _probeOpen.event !== event || _probeOpen.submitted) return;
  const el = document.getElementById('probeOverlay');
  const understand = Number(el.querySelector('#probeUnderstand').value);
  const withMe     = Number(el.querySelector('#probeWithMe').value);
  const now = serverNow();
  _probeOpen.submitted = true;
  updateStateDirect(`probeAnswers/${event}/${thisPlayerId}`, probeRecord(event, {
    understand, withMe, submittedAt: now, rtMs: _probeOpen.shownAt ? now - _probeOpen.shownAt : null,
  }), 'probe answer');
  el.innerHTML = `<div class="survey-card"><div class="lc-sub">Thanks! Resuming…</div></div>`;
}

/** Called when the next voting round starts. Logs a missed probe if unanswered. */
function closeProbe() {
  if (_probeOpen && !_probeOpen.submitted) {
    _probeOpen.submitted = true;
    updateStateDirect(`probeAnswers/${_probeOpen.event}/${thisPlayerId}`,
      probeRecord(_probeOpen.event, { missed: true, submittedAt: serverNow() }), 'probe missed');
  }
  _probeOpen = null;
  const el = document.getElementById('probeOverlay');
  if (el) el.style.display = 'none';
}

// ─────────────────────────────────────────
//  Feedback on the teammate's move (👍 / 👎, ↑ / ↓)
// ─────────────────────────────────────────
// After each round's move there is a short pause (MOVING_MS). During it the
// feedback card lights up and players can rate their teammate's move in that
// round. Optional: no answer is fine. Never shown to the teammate:
//   reactions/{pid}/{n}      every press, with time and context
//   feedback/{event}/{pid}   the player's final rating for that round
// No client listens to either path.
let _reactionCount = 0;
let _reactionFlashId = null;
let _feedbackWindow = null;   // { event, openedAt, value, presses }
let _feedbackBarId = null;

function setFeedbackCard(active) {
  const card = document.getElementById('reactionCard');
  const hint = document.getElementById('reactionFlash');
  ['likeBtn', 'dislikeBtn'].forEach(id => {
    const b = document.getElementById(id);
    if (!b) return;
    const usable = active || FEEDBACK_ANYTIME;
    b.disabled = !usable;
    b.style.opacity = usable ? '1' : '.35';
    b.style.outline = '';
  });
  if (card) card.style.borderColor = active ? 'var(--exit)' : '';
  if (hint) {
    hint.style.color = '';
    hint.textContent = active ? 'Rate your teammate\'s move (optional)' : 'You can rate after each round';
  }
  const bar = document.getElementById('reactionBar');
  if (bar) bar.style.width = active ? '100%' : '0%';
}

function openFeedbackWindow(event) {
  _feedbackWindow = { event, openedAt: serverNow(), value: 0, presses: 0 };
  setFeedbackCard(true);
  clearInterval(_feedbackBarId);
  const endT = Number(currentPhaseSnap?.endTime || (serverNow() + MOVING_MS));
  const total = Math.max(1, endT - serverNow());
  _feedbackBarId = setInterval(() => {
    const bar = document.getElementById('reactionBar');
    if (bar) bar.style.width = Math.max(0, 100 * (endT - serverNow()) / total) + '%';
  }, 100);
}

function closeFeedbackWindow() {
  clearInterval(_feedbackBarId);
  _feedbackWindow = null;
  setFeedbackCard(false);
}

function sendReaction(value, source) {
  if (document.getElementById('gameScreen').style.display === 'none') return;
  if (currentLevelSnap?.state !== 'play') return;
  const inWindow = !!_feedbackWindow;
  if (!inWindow && !FEEDBACK_ANYTIME) return;
  const now = serverNow();
  const n = _reactionCount++;
  updateStateDirect(`reactions/${thisPlayerId}/${n}`, {
    value,                                   // +1 like, -1 dislike
    source,                                  // 'key' | 'button'
    t: now,
    level: currentLevel,
    // the round being rated: during the pause, the round that just ended
    event: inWindow ? _feedbackWindow.event : (currentLevelSnap?.eventNumber || 0),
    inWindow,
    phase: currentPhaseSnap?.current || null,
    frame: currentFrame(),
  }, value > 0 ? 'like' : 'dislike');
  if (inWindow) {
    const fw = _feedbackWindow;
    fw.presses += 1;
    fw.value = value;     // last press counts if they change their mind
    updateStateDirect(`feedback/${fw.event}/${thisPlayerId}`, {
      value, presses: fw.presses, t: now, rtMs: now - fw.openedAt,
      level: currentLevel, frame: currentFrame(),
    }, 'feedback');
    ['likeBtn', 'dislikeBtn'].forEach(id => {
      const b = document.getElementById(id);
      if (b) b.style.outline = (id === 'likeBtn') === (value > 0) ? '2px solid ' + (value > 0 ? '#2a9d8f' : '#e63946') : '';
    });
  }
  const fl = document.getElementById('reactionFlash');
  if (fl) {
    fl.textContent = value > 0 ? '👍 noted' : '👎 noted';
    fl.style.color = value > 0 ? '#2a9d8f' : '#e63946';
  }
}

document.getElementById('likeBtn').addEventListener('click', () => sendReaction(1, 'button'));
document.getElementById('dislikeBtn').addEventListener('click', () => sendReaction(-1, 'button'));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  if (document.getElementById('gameScreen').style.display === 'none') return;
  // Arrow keys on a focused slider/field (e.g. in a probe) adjust that field.
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  e.preventDefault();          // don't scroll the page
  if (e.repeat) return;        // holding the key counts once
  sendReaction(e.key === 'ArrowUp' ? 1 : -1, 'key');
});

// ─────────────────────────────────────────
//  BFS solver (used by AI player)
// ─────────────────────────────────────────

function buildBlockMeta(levelBlocks) {
  const meta = {};
  levelBlocks.forEach(b => { meta[b.id] = { dir: b.dir, size: b.size, type: b.type }; });
  return meta;
}

function blockMetaFromDOM() {
  const meta = {};
  document.querySelectorAll('.rh-block').forEach(el => {
    meta[el.dataset.bid] = { dir: el.dataset.dir, size: parseInt(el.dataset.size), type: el.dataset.type };
  });
  return meta;
}

function encodeBoardState(positions) {
  return Object.keys(positions).sort().map(id => {
    const p = positions[id];
    return `${id}:${p.col},${p.row}`;
  }).join(';');
}

function getValidMoves(positions, meta) {
  const moves = [];
  for (const [bid, pos] of Object.entries(positions)) {
    if (pos.col >= COLS) continue;
    const { dir, size, type } = meta[bid] || {};
    if (!dir) continue;
    const candidates = dir === 'h'
      ? [{ dc:  1, dr: 0, label: 'fwd' }, { dc: -1, dr: 0, label: 'back' }]
      : [{ dc: 0, dr:  1, label: 'fwd' }, { dc: 0, dr: -1, label: 'back' }];
    for (const { dc, dr, label } of candidates) {
      const nc = pos.col + dc, nr = pos.row + dr;
      if (dir === 'h') {
        if (dc < 0 && nc < 0) continue;
        if (dc > 0 && type !== 'target' && nc + size > COLS) continue;
        if (dc > 0 && type === 'target' && nc > COLS) continue;
      } else {
        if (dr < 0 && nr < 0) continue;
        if (dr > 0 && nr + size > ROWS) continue;
      }
      let blocked = false;
      for (const [oid, opos] of Object.entries(positions)) {
        if (oid === bid || opos.col >= COLS) continue;
        const om = meta[oid]; if (!om) continue;
        const os = om.size, od = om.dir;
        if (dir === 'h') {
          if (od === 'h') { if (opos.row === pos.row && nc < opos.col + os && nc + size > opos.col) { blocked = true; break; } }
          else            { if (pos.row >= opos.row && pos.row < opos.row + os && nc < opos.col + 1 && nc + size > opos.col) { blocked = true; break; } }
        } else {
          if (od === 'v') { if (opos.col === pos.col && nr < opos.row + os && nr + size > opos.row) { blocked = true; break; } }
          else            { if (pos.col >= opos.col && pos.col < opos.col + os && nr < opos.row + 1 && nr + size > opos.row) { blocked = true; break; } }
        }
      }
      if (blocked) continue;
      moves.push({ blockId: bid, dir: label, dc, dr, newPositions: { ...positions, [bid]: { col: nc, row: nr } } });
    }
  }
  return moves;
}

function bfsDistance(positions, meta) {
  const b0size = meta['b0']?.size ?? 2;
  // Solved only once the target has slid past the edge (same as the game
  // and bfs_table.json). '>=' here used to stop one step early, so the
  // initiator/follower AI never voted the winning move.
  if ((positions['b0']?.col ?? 0) + b0size > COLS) return 0;
  const startKey = encodeBoardState(positions);
  const visited = new Set([startKey]);
  const queue = [{ positions, dist: 0 }];
  while (queue.length > 0) {
    const { positions: cur, dist } = queue.shift();
    for (const move of getValidMoves(cur, meta)) {
      const np = move.newPositions, key = encodeBoardState(np);
      if (visited.has(key)) continue;
      visited.add(key);
      if ((np['b0']?.col ?? 0) + b0size > COLS) return dist + 1;
      queue.push({ positions: np, dist: dist + 1 });
    }
  }
  return Infinity;
}

function bfsImprovingMoves(positions, meta) {
  const curDist = bfsDistance(positions, meta);
  if (!isFinite(curDist)) return [];
  return getValidMoves(positions, meta).filter(m => bfsDistance(m.newPositions, meta) < curDist);
}

// Pre-compute BFS good moves for each level's initial state at script load time
const LEVEL_INITIAL_GOOD_MOVES = LEVELS.map(level => {
  const meta = buildBlockMeta(level.blocks);
  const positions = {};
  level.blocks.forEach(b => { positions[b.id] = { col: b.col, row: b.row }; });
  return bfsImprovingMoves(positions, meta);
});
console.log('[AI] precomputed initial good moves:', LEVEL_INITIAL_GOOD_MOVES.map(m => m.length));

// ─────────────────────────────────────────
//  AI player
// ─────────────────────────────────────────

function registerAIPlayer() {
  if (!AI_MODE || _aiRegistered) return;
  _aiRegistered = true;
  // humanName: what the AI is called when it is shown as a person
  // (same name pool as participants, never the same as yours).
  let humanName = generateRandomName();
  while (humanName === playerName) humanName = generateRandomName();
  updateStateDirect(`players/${AI_PLAYER_ID}`,
    { name: AI_PLAYER_NAME, humanName, isAI: true },
    'register AI player');
  playerColorMap[AI_PLAYER_ID] = { name: AI_PLAYER_NAME, humanName };
  applyFraming();
}

async function scheduleAIVote() {
  if (!AI_MODE) return;
  // Fresh atomic confirmation, not a check against a possibly-stale local
  // snapshot -- see the comment above attemptLeaseRenewal() for why.
  if (!(await attemptLeaseRenewal())) return;
  clearTimeout(aiVoteTimeoutId);
  // Schedule from local arrival time — avoids server/client clock offset issues.
  // Initiator: 500ms into the window. Follower: 4500ms.
  const delay = AI_MODE === 'initiator' ? 500 : 4100;
  console.log(`[AI] scheduling ${AI_MODE} vote in ${delay}ms`);
  aiVoteTimeoutId = setTimeout(castAIVote, delay);
}

async function castAIVote() {
  if (!AI_MODE) return;
  if (currentLevelSnap?.state !== 'play') return;
  // Re-confirm at cast time too -- scheduleAIVote's confirmation was up to
  // 4100ms ago; control could have legitimately changed hands since then.
  if (!(await attemptLeaseRenewal())) return;
  const eventNum = currentLevelSnap?.eventNumber || 0;
  const startAt  = currentLevelSnap?.startAt || 0;

  let goodMoves;
  if (eventNum === startAt && LEVEL_INITIAL_GOOD_MOVES[currentLevel]) {
    goodMoves = LEVEL_INITIAL_GOOD_MOVES[currentLevel];
  } else {
    goodMoves = bfsImprovingMoves({ ...blockPositions }, blockMetaFromDOM());
  }
  console.log(`[AI] casting ${AI_MODE} vote for event ${eventNum}, ${goodMoves.length} good moves`);

  let chosen = null;
  if (AI_MODE === 'initiator') {
    if (goodMoves.length > 0) chosen = goodMoves[Math.floor(Math.random() * goodMoves.length)];
  } else {
    const humanVotes = Object.entries(currentRawVoteCache)
      .filter(([pid]) => pid !== AI_PLAYER_ID).map(([, v]) => v).filter(Boolean);
    const humanVoteKeys = new Set(humanVotes.map(v => `${v.blockId}|${v.dir}`));
    const uncovered = goodMoves.filter(m => !humanVoteKeys.has(`${m.blockId}|${m.dir}`));
    if (uncovered.length > 0) {
      chosen = uncovered[Math.floor(Math.random() * uncovered.length)];
    } else {
      // All BFS-improving moves already covered by humans — pick one at random (will stack)
      chosen = goodMoves.length > 0
        ? goodMoves[Math.floor(Math.random() * goodMoves.length)]
        : null;
    }
  }

  if (!chosen) return;
  updateStateDirect(`votes/${eventNum}/${AI_PLAYER_ID}`,
    { blockId: chosen.blockId, dir: chosen.dir, timestamp: Date.now(), level: currentLevel, isAI: true },
    'AI vote');
}

// ─────────────────────────────────────────
//  Bayesian agent scheduler (shared: static + dynamic-FZ)
// ─────────────────────────────────────────
// Two-checkpoint design, mirroring the initiator (500ms) / follower (4100ms)
// timing above, but adapted for the fact that (a) a human can revise their
// vote within the 5s window, and a revision is real evidence worth
// incorporating — not double-counted as a second independent vote (that
// would overweight anyone who changes their mind) and not silently ignored
// either (that would throw away exactly the signal a revision carries) —
// handled via correctVote(), which undoes the old observation's effect on
// belief and applies the new one, (b) there can be more than one human, so
// "a vote appeared" isn't the same as "nobody's left to wait for", and (c)
// the AI's OWN vote is itself valid prior context for judging a human who
// votes after it (social conformity only means something if the human's
// vote is compared against whatever was already on the table when they
// voted — including the AI's).
//
// _bayesianCommittedVotes tracks every vote (human or AI) in the actual
// chronological order it happened this round, each tagged with its pid so a
// revision can find and update its own slot by identity — not by matching
// blockId/dir content, which could target the wrong slot if two different
// people (or the AI) happen to cast the same vote. Pid tags are stripped
// (via _stripPid) before anything gets passed to the agent, whose API is
// intentionally content-only. So:
//   ~500ms  : decide() with zero human info — model can preempt on its own.
//             Re-reads the live player list first (Firebase's onChildAdded
//             may not have fired for all humans yet when scheduleBayesianVote
//             ran, so the humanIds captured then could be short a player);
//             if still short, retries once 100ms later before deciding.
//   on each human's FIRST vote this round: observeVote() once with the
//             real prior-votes list, then decide() with whichever humans
//             haven't voted yet as the remaining-players list. A SUBSEQUENT
//             revision by that same human this round calls correctVote()
//             instead, and updates their entry in _bayesianCommittedVotes
//             in place.
//   ~4100ms as a safety net: observe anyone who voted but wasn't caught
//             above, then force a decision with an empty remaining-players
//             list — which per the agent's own contract forces a vote.
//
// Once the AI casts, its own vote is pushed into _bayesianCommittedVotes so
// any human who votes AFTER that point still gets observed WITH the AI's
// vote as context — observation (including revisions) keeps running
// post-cast purely for belief accuracy, even though that round's move is
// already locked in.
//
// Every decide() call that produces something new (early checkpoint, a
// newly-observed or revised human, or the safety net) gets logged to
// aiDebug/{eventNum}/{seq} — belief state per human, per-candidate EVs, the
// chosen vote's τ/σ, and the board state — for offline analysis without
// needing to recompute any of it from raw vote/phase timestamps. The SAME
// belief snapshot is also written to aiBeliefState/{level} (see
// _persistBeliefState) — a separate, READ-scoped path, not the write-only
// debug log — so that if controller ever hands off to a different client
// mid-level, the new controller can restore where the previous one left
// off instead of starting every player's belief over from the fresh prior.

async function scheduleBayesianVote() {
  if (!AI_MODE) return;
  // Fresh atomic confirmation, not a check against a possibly-stale local
  // snapshot -- see the comment above attemptLeaseRenewal() for why. This
  // is the fix for the confirmed dual-controller race: without it, two
  // clients whose local currentPhaseSnap hadn't yet caught up with each
  // other could both believe they were controller and both run everything
  // below independently.
  if (!(await attemptLeaseRenewal())) return;
  clearTimeout(bayesianEarlyTimeoutId);
  clearTimeout(bayesianLateTimeoutId);
  _bayesianCastThisRound     = false;
  _bayesianObservedPids      = new Set();
  _bayesianCommittedVotes    = [];
  _bayesianDecideSeq         = 0;
  _bayesianLastObservedVote  = new Map();
  _bayesianLastObservedPrior = new Map();

  await loadBayesianAssets();
  const priorReady = (AI_MODE === 'bayesian_dynamic_fz') ? !!dynamicPrior : !!staticPrior;
  if (!bfsTable || !priorReady) {
    console.error('[bayesian] assets not available, skipping AI vote this round');
    return;
  }
  // Re-confirm, freshly, not from the earlier attempt's now-stale result --
  // real time (an asset fetch) has passed since then, and control could
  // genuinely have changed hands in the meantime (only relevant on the very
  // first round of a session, when assets aren't preloaded yet).
  if (!(await attemptLeaseRenewal())) return;

  if (!bayesianAgent || bayesianAgentLevel !== currentLevel) {
    bayesianAgent = createBayesianAgentForMode(currentLevel);
    bayesianAgentLevel = currentLevel;
    console.log(`[bayesian] created new agent for level ${currentLevel}`, { mode: AI_MODE });
  }

  // Always check for a newer persisted snapshot before this agent does
  // anything, not just right after creating a fresh one -- a client can
  // also REGAIN controller status with an existing-but-stale agent (e.g.
  // controller went A -> B -> A: A's own agent object never went away
  // while B was in charge, so it would never hit the "just created"
  // branch above, but B may have learned real things A doesn't know
  // about). _scheduleRestoreCheck is a no-op if the persisted state isn't
  // actually newer than what's already in memory (see its timestamp
  // gate), so this is safe to call unconditionally here.
  await _scheduleRestoreCheck(bayesianAgentLevel);

  const humanIds = getHumanPlayerIds();
  const round = currentLevelSnap?.eventNumber || 0;
  // Best-effort immediate startRound() so the agent (_choiceSet, board state,
  // zoned beliefs) is ready even if a human votes before the 500ms checkpoint
  // below gets a chance to re-check for late-registering players. The
  // checkpoint re-calls startRound with a corrected list if needed — that's
  // a second, cheap call (re-zones existing beliefs, creates any new ones),
  // not a problem to do twice.
  bayesianAgent.startRound({ ...blockPositions }, humanIds, round);

  bayesianEarlyTimeoutId = setTimeout(async () => {
    if (_bayesianCastThisRound) return;
    // A heartbeat-triggered restore (controller regained mid-round) can
    // start independently of the await above -- wait for it before this
    // checkpoint touches belief.
    if (_beliefRestorePromise) await _beliefRestorePromise;
    // Re-read player list live — Firebase onChildAdded may not have fired
    // for all humans yet when scheduleBayesianVote ran, so the humanIds
    // captured at that point could be missing someone who's actually
    // already in the session by the time this checkpoint fires.
    const liveHumanIds = getHumanPlayerIds();
    // getHumanPlayerIds() already includes THIS client's own pid (set
    // locally/instantly by assignColors(), no network round-trip needed),
    // so the correct completeness check is against the FULL expected
    // count (NUM_PLAYERS), not NUM_PLAYERS - 1. The old "- 1" threshold
    // meant a controller could already satisfy the check by seeing only
    // itself, before any other human's registration had even arrived --
    // proceeding with an incomplete roster and never re-checking again
    // this round, silently missing that player's belief tracking entirely
    // (confirmed live: a human who registered a beat late still cast a
    // real vote that round, and it was never observed at all).
    if (liveHumanIds.length < NUM_PLAYERS) {
      // Not all players registered yet; retry in 100ms.
      bayesianEarlyTimeoutId = setTimeout(async () => {
        if (_bayesianCastThisRound) return;
        // A heartbeat-triggered restore (controller regained mid-round) can
        // start independently of scheduleBayesianVote's own await above --
        // wait for it before touching belief, same reasoning as
        // finalizeBayesianRound.
        if (_beliefRestorePromise) await _beliefRestorePromise;
        const freshIds = getHumanPlayerIds();
        bayesianAgent.startRound({ ...blockPositions }, freshIds, round);
        const result = bayesianAgent.decide([], freshIds);
        console.log('[bayesian] early checkpoint (retry)', result);
        _logBayesianDecision('early', result, { remainingIds: freshIds, committedVotes: [] });
        if (result.shouldVoteNow) castBayesianVote(result.vote);
      }, 100);
      return;
    }
    bayesianAgent.startRound({ ...blockPositions }, liveHumanIds, round);
    const result = bayesianAgent.decide([], liveHumanIds);
    console.log('[bayesian] early checkpoint', result);
    _logBayesianDecision('early', result, { remainingIds: liveHumanIds, committedVotes: [] });
    if (result.shouldVoteNow) castBayesianVote(result.vote);
  }, 500);

  bayesianLateTimeoutId = setTimeout(() => {
    if (_bayesianCastThisRound) return;
    console.log('[bayesian] late safety-net checkpoint firing');
    finalizeBayesianRound({ force: true });
  }, 4100);
}

/** Snapshot every tracked human's belief state (λ/α distributions + current zone). */
function _bayesianBeliefSnapshot() {
  const snap = {};
  if (bayesianAgent && bayesianAgent._beliefs) {
    for (const [pid, belief] of bayesianAgent._beliefs.entries()) {
      snap[pid] = {
        lambdaBelief: [...belief._lambdaBelief],
        alphaBelief:  [...belief._alphaBelief],
        zone:         belief._currentZone,
      };
    }
  }
  return snap;
}

/**
 * Persist the current belief snapshot to a path a NEW (or returning)
 * controller can read back (aiDebug is write-only/append-style and not
 * meant to be read by the live client itself). Called every time belief
 * changes, alongside the debug log, so a mid-level controller handoff has
 * the freshest possible state to restore from.
 *
 * Tagged with the same timestamp used locally in _localBeliefUpdatedAt, so
 * a restorer (this client later, or a different one) can tell whether this
 * snapshot is actually newer than whatever it already has in memory,
 * rather than blindly overwriting possibly-fresher local state.
 */
function _persistBeliefState(snap) {
  const updatedAt = serverNow();  // compared across clients
  _localBeliefUpdatedAt = updatedAt;
  updateStateDirect(`aiBeliefState/${currentLevel}`, { beliefs: snap, updatedAt }, 'persist AI belief state');
}

/**
 * Check Firebase for a persisted belief snapshot for `level` and restore it
 * into the current agent ONLY if it's actually newer than what this
 * client's agent already has (_localBeliefUpdatedAt) -- otherwise this
 * would risk overwriting fresher local state with stale data, e.g. if this
 * client itself wrote the most recent snapshot.
 *
 * Safe to call unconditionally and often: on a genuinely fresh level (or
 * once already up to date) this simply finds nothing newer and no-ops.
 */
async function _maybeRestoreBelief(level) {
  if (!bayesianAgent || typeof bayesianAgent.restoreBeliefs !== 'function') return;
  try {
    const persisted = await readState(`aiBeliefState/${level}`);
    if (persisted && typeof persisted.updatedAt === 'number' && persisted.updatedAt > _localBeliefUpdatedAt) {
      bayesianAgent.restoreBeliefs(persisted.beliefs);
      _localBeliefUpdatedAt = persisted.updatedAt;
      console.log(`[bayesian] restored belief state for level ${level} (persisted was newer than local)`, persisted);
    }
  } catch (e) {
    // No persisted state yet, or a transient read error -- normal on a
    // genuinely fresh level; proceed with whatever's already in memory.
  }
}

/**
 * Wraps _maybeRestoreBelief in a tracked promise so any caller about to
 * touch belief (observeVote/correctVote/decide, via finalizeBayesianRound
 * or the early-checkpoint timeouts) can await _beliefRestorePromise first.
 * This closes the race where a vote could otherwise be processed against
 * fresh-prior belief WHILE a restore is in flight, only to have that
 * restore silently overwrite the belief moments later and discard the
 * vote's effect. With this, restoration always completes before any vote
 * gets processed against the agent it targets.
 */
function _scheduleRestoreCheck(level) {
  _beliefRestorePromise = _maybeRestoreBelief(level).finally(() => {
    _beliefRestorePromise = null;
  });
  return _beliefRestorePromise;
}

/** Write one decide()-call's full context to Firebase for offline analysis. */
function _logBayesianDecision(trigger, result, extra) {
  const eventNum = currentLevelSnap?.eventNumber || 0;
  const seq = _bayesianDecideSeq++;
  const snap = _bayesianBeliefSnapshot();
  // Firebase throws on `undefined` values. ai_bayesian_static.js's decide()
  // doesn't (yet) return vNow/vWait/candidateEVs/chosenFeatures the way the
  // dynamic-fz agent's does, so default anything missing to null rather than
  // letting a mode switch to 'bayesian_static' crash this logging call.
  const payload = {
    trigger,
    t: Date.now(),
    level: currentLevel,
    shouldVoteNow: result.shouldVoteNow ?? null,
    vote: result.vote ?? null,
    vNow: result.vNow ?? null,
    vWait: result.vWait ?? null,
    choiceSetSize: result.choiceSetSize ?? null,
    candidateEVs: result.candidateEVs ?? null,
    chosenFeatures: result.chosenFeatures ?? null,
    boardState: { ...blockPositions },
    beliefs: snap,
    ...extra,
  };
  updateStateDirect(`aiDebug/${eventNum}/${seq}`, payload, `AI debug (${trigger})`);
  _persistBeliefState(snap);
}

/**
 * Observe any human vote(s) that have appeared since the last call — first
 * observation uses observeVote(), a later revision within the same round
 * uses correctVote() to undo the old observation's effect on belief and
 * apply the new one (rather than double-counting it as independent evidence
 * or silently ignoring the change) — using the REAL chronological
 * prior-votes context (anyone, human or AI, already committed this round),
 * then decide whether the AI should vote now given whoever (if anyone) is
 * still outstanding.
 *
 * Called either the moment any human's vote first appears or changes this
 * round (see receiveStateChange's votes handler — safe to call on every
 * revision, since a revision that doesn't actually change blockId/dir is a
 * no-op here), or by the late safety-net timeout with force=true.
 *
 * Keeps running (observation only) even after the AI has already cast this
 * round — a late-voting human's evidence still updates belief for future
 * rounds, it just can't change this round's already-locked-in move.
 *
 * force=true collapses remainingPlayerIds to [] regardless of who's still
 * unobserved, so the agent is forced to commit — per its own contract, an
 * empty remaining list always returns shouldVoteNow:true.
 */
/** Strip internal pid tags before handing votes to the agent — its API is
 * intentionally content-only (σ/conformity cares whether the same option
 * was chosen, not who chose it), so it always expects plain {blockId,dir}. */
function _stripPid(entries) {
  return entries.map(({ blockId, dir }) => ({ blockId, dir }));
}

async function finalizeBayesianRound({ force = false } = {}) {
  if (!bayesianAgent) return;

  // If a restore is in flight (this agent was just created, or this client
  // just regained controller status), wait for it before touching belief.
  // Without this, a vote arriving in that window would get processed
  // against fresh-prior belief via observeVote()'s own defensive fallback,
  // only for the restore to silently overwrite that belief moments later
  // and discard the vote's effect entirely.
  if (_beliefRestorePromise) await _beliefRestorePromise;

  const humanIds = getHumanPlayerIds();

  // Observe any human whose vote has appeared but hasn't been fed to the
  // belief model yet, AND handle revisions from humans already observed
  // this round (correctVote undoes the old observation's effect on belief
  // and applies the new one, rather than either double-counting it as a
  // second independent vote or silently ignoring the change). Prior-votes
  // context is whatever's actually accumulated in _bayesianCommittedVotes
  // so far this round — other humans' votes AND the AI's own vote, in real
  // order. Each entry carries its own pid so a revision's in-place update
  // finds the RIGHT slot by identity, not by matching blockId/dir content
  // — two different people (or the AI) can legitimately cast the same
  // vote, and content-matching would risk overwriting the wrong one's slot.
  const newlyObserved = [];
  humanIds.forEach(pid => {
    const v = currentRawVoteCache[pid];
    if (!v) return;
    const voteObj = { blockId: v.blockId, dir: v.dir };

    if (_bayesianObservedPids.has(pid)) {
      // Already observed this round — check if they changed their vote.
      const lastVote = _bayesianLastObservedVote.get(pid);
      if (lastVote && (lastVote.blockId !== voteObj.blockId || lastVote.dir !== voteObj.dir)) {
        const originalPrior = _bayesianLastObservedPrior.get(pid);
        bayesianAgent.correctVote(pid, lastVote, voteObj, originalPrior, _stripPid(_bayesianCommittedVotes));
        // Update this pid's own slot in place, by identity, so future
        // observers see the revised vote as prior context, not the old one.
        const slotIdx = _bayesianCommittedVotes.findIndex(cv => cv.pid === pid);
        if (slotIdx !== -1) {
          _bayesianCommittedVotes[slotIdx] = { pid, blockId: voteObj.blockId, dir: voteObj.dir };
        }
        _bayesianLastObservedVote.set(pid, voteObj);
        newlyObserved.push(pid);
      }
      return;
    }

    // First time seeing this player vote this round.
    _bayesianObservedPids.add(pid);
    const priorSnapshot = _stripPid(_bayesianCommittedVotes);
    bayesianAgent.observeVote(pid, voteObj, priorSnapshot);
    _bayesianCommittedVotes.push({ pid, blockId: voteObj.blockId, dir: voteObj.dir });
    _bayesianLastObservedVote.set(pid, voteObj);
    _bayesianLastObservedPrior.set(pid, priorSnapshot);
    newlyObserved.push(pid);
  });

  if (_bayesianCastThisRound) {
    // AI already decided this round. Still worth logging the observation
    // above (belief keeps updating for next round's sake), but there's no
    // decision left to make — the move is locked in.
    if (newlyObserved.length > 0) {
      _logBayesianDecision('lateObserve', { shouldVoteNow: null, vote: null }, {
        newlyObserved,
        remainingIds: humanIds.filter(pid => !_bayesianObservedPids.has(pid)),
        committedVotes: [..._bayesianCommittedVotes], // pid-tagged, for debug readability
      });
    }
    return;
  }

  // Nothing new since the last call, and not forced — skip recomputing and
  // logging an identical decision (e.g. a revision by an already-observed
  // human, or a deselect leaving nobody new to observe).
  if (!force && newlyObserved.length === 0) return;

  const remainingIds = force
    ? []
    : humanIds.filter(pid => !_bayesianObservedPids.has(pid));

  const result = bayesianAgent.decide(_stripPid(_bayesianCommittedVotes), remainingIds);
  console.log('[bayesian] finalize', { newlyObserved, remainingIds, ...result });
  _logBayesianDecision(force ? 'safetyNet' : 'voteObserved', result, {
    newlyObserved,
    remainingIds,
    committedVotes: [..._bayesianCommittedVotes], // pid-tagged, for debug readability
  });
  if (result.shouldVoteNow) castBayesianVote(result.vote);
}

function castBayesianVote(vote) {
  if (!vote || _bayesianCastThisRound) return;
  _bayesianCastThisRound = true;
  clearTimeout(bayesianEarlyTimeoutId);
  clearTimeout(bayesianLateTimeoutId);
  // Push the AI's own vote into the chronological record so any human who
  // votes AFTER this point still gets it as prior context when observed.
  _bayesianCommittedVotes.push({ pid: AI_PLAYER_ID, blockId: vote.blockId, dir: vote.dir });
  const eventNum = currentLevelSnap?.eventNumber || 0;
  updateStateDirect(`votes/${eventNum}/${AI_PLAYER_ID}`,
    { blockId: vote.blockId, dir: vote.dir, timestamp: Date.now(), level: currentLevel, isAI: true },
    `AI vote (${AI_MODE})`);
}

// ─────────────────────────────────────────
//  Controller loop
// ─────────────────────────────────────────
// canIBeController() (removed) used to gate scheduleAIVote/scheduleBayesianVote
// on a check against currentPhaseSnap -- this client's own LOCAL, CACHED copy
// of the phase state. That cache can be stale: right after a different client
// wins controllerId, this client's own currentPhaseSnap may not have caught
// up yet (Firebase propagation isn't instant), so BOTH clients' pre-checks
// could return true at once, and BOTH would proceed to run scheduleBayesianVote
// independently -- two live belief-tracking processes racing on the same
// Firebase paths (confirmed directly in real session data: two full,
// interleaved sequences of early/safetyNet/lateObserve aiDebug entries for
// the same round, from two different clients).
//
// attemptLeaseRenewal() replaces that pattern: every caller always ATTEMPTS
// the real atomic 'phase'/'lease' transaction, and only proceeds if THAT
// SPECIFIC ATTEMPT actually won. Firebase transactions are atomic against
// the same path, and evaluateUpdate's 'lease' rule already only allows the
// current holder (controller === me) or a renewal after the lease has
// expired to succeed -- so when two clients call this in the same narrow
// window, only one can actually come back true. There's no more cached
// snapshot to be stale about, because nothing is decided before asking
// Firebase directly.
//
// This also fixes a second bug in what used to be renewLease(): a FAILED
// transaction (someone else holds the lease) returns false from
// updateStateTransaction, it does not throw -- so the old try/catch, which
// only ever reset iAmController on a thrown error, was setting
// iAmController = true unconditionally whenever the call didn't literally
// error, regardless of whether this client's attempt actually won.
async function attemptLeaseRenewal() {
  try {
    const currentEvent = currentLevelSnap?.eventNumber || 0;
    const won = await updateStateTransaction('phase', 'lease', { currentEvent });
    iAmController = !!won;
    if (iAmController) txBackoffMs = 0;
    return iAmController;
  } catch (e) {
    iAmController = false;
    txBackoffMs = Math.min((txBackoffMs || 500) * 2, 8000);
    return false;
  }
}

function startLeaseHeartbeat() {
  if (leaseHeartbeatId) return;
  leaseHeartbeatId = setInterval(async () => {
    const wasController = iAmController;
    const nowController = await attemptLeaseRenewal();

    // Detect (re)gaining controller status -- iAmController's own
    // before/after comparison here IS the authoritative signal now (it's
    // only ever set from an actual transaction result), so a separate
    // _wasController tracker is no longer needed. scheduleBayesianVote()'s
    // own restore check only runs when it happens to fire (a new voting
    // round starting) and only really matters for a freshly-created agent
    // -- it doesn't cover a client that already has an agent object (from
    // earlier in this same level) regaining control after losing it to a
    // different client for a while. That agent's in-memory belief would
    // otherwise sit stale and never get rechecked. Catching the transition
    // here, independent of whether a voting round happens to be starting,
    // closes that gap.
    if (nowController && !wasController && IS_BAYESIAN_MODE && bayesianAgent) {
      _scheduleRestoreCheck(bayesianAgentLevel);
    }

    if (nowController) {
      maybeAdvancePhase();
    }
  }, PHASE_TICK_MS);
}

async function maybeAdvancePhase() {
  const p = currentPhaseSnap;
  if (!p || !iAmController) return;
  if (currentLevelSnap?.state === 'intro') {
    if (serverNow() >= Number(currentLevelSnap.playAt || 0)) {
      const ok = await updateStateTransaction('level', 'startPlay', {});
      if (ok) await updateStateTransaction('phase', 'restartVoting', { eventNumber: currentLevelSnap?.eventNumber || 0 });
    }
    return;
  }
  if (currentLevelSnap?.state === 'survey' || currentLevelSnap?.state === 'ended' || currentLevelSnap?.state === 'redirecting') return;

  try {
    const expectVersion = Number(p.version || 0);

    if (p.current === 'voting') {
      if (serverNow() < Number(p.endTime || 0) + VOTE_GRACE_MS) return;
      const currentEvent = currentLevelSnap?.eventNumber || 0;
      const res = await updateStateTransaction('phase', 'advance', {
        expectVersion,
        nextPhase: 'moving',
        durationMs: MOVING_MS,
        eventNumber: currentEvent,
      });

      if (res) {
        // Only count votes that belong to this round (a client that just
        // became controller may still hold an older round's cache).
        const roundVotes = (_rawVoteCacheEvent === currentEvent) ? { ...currentRawVoteCache } : {};
        const { moves, newPositions, won } = computeRound(roundVotes);
        // Round type + probe decision (see rh_probes.js)
        const humans  = getHumanPlayerIds().sort();
        const players = POOL === 'ai' ? [...humans, AI_PLAYER_ID] : humans;
        const cls = classifyRound(roundVotes, players, humans, POOL);
        const endAt = currentLevelSnap?.endAt || MAX_ROUNDS_PER_LEVEL;
        const dec = PROBES_ENABLED
          ? decideProbe(_probeStats, cls.stratum, STRATA[POOL], currentEvent, {
              won, lastRoundOfLevel: (currentEvent + 1) >= endAt,
            })
          : { probe: false, p: 0, stats: _probeStats };
        _probeStats = dec.stats;
        const meta = levelMeta(currentLevel);
        const bfsBefore = cachedBfs(blockPositions, meta);
        const bfsAfter  = won ? 0 : cachedBfs(newPositions, meta);
        // moves/{event} kept in the same format as before, for the analysis pipeline
        for (const [bid, move] of Object.entries(moves)) {
          await updateStateDirect(`moves/${currentEvent}/${bid}`, move, 'computed move');
        }
        // Increment before publishing the board so a winning round still
        // advances eventNumber before toSurvey (same numbering as Project 2).
        await updateStateTransaction('level', 'incrementEvent', {});
        // Authoritative board: every client renders from this, every round,
        // even when nothing moved.
        await updateStateDirect(`blocks/${currentEvent}`,
          { level: currentLevel, positions: newPositions, won,
            // exactly the votes this round was resolved with (pid -> vote);
            // any vote in the log for this event that isn't here was late
            counted: Object.fromEntries(Object.entries(roundVotes)
              .filter(([, v]) => v && v.blockId)
              .map(([pid, v]) => [pid, { blockId: v.blockId, dir: v.dir }])),
            voteEndTime: Number(p.endTime || 0),
            frame: currentFrame(),
            roundRelation: cls.relation,          // agree | different | conflict | solo | none
            roundTypes: cls.perspective,          // per participant: ... | partner_only | you_only
            stratum: cls.stratum,
            bfsBefore: Number.isFinite(bfsBefore) ? bfsBefore : -1,
            bfsAfter:  Number.isFinite(bfsAfter)  ? bfsAfter  : -1,
            probe: dec.probe, probeP: dec.p, probeStats: dec.stats,
            probeOpenedAt: dec.probe ? serverNow() : 0 },
          'board state');
        currentRawVoteCache = {};
        await updateStateDirect(`votes/${currentEvent}`, null, 'clear votes');
      }

    } else if (p.current === 'moving') {
      const currentEvent = currentLevelSnap?.eventNumber || 0;
      // A probe opened after the last round: wait until every participant
      // answered (or the timeout passes) before starting the next round.
      const pe = currentEvent - 1;
      if (_activeProbe && _activeProbe.event === pe) {
        const answers = _probeAnswers[pe] || {};
        const allDone = getHumanPlayerIds().every(h => answers[h]);
        if (!allDone && serverNow() < _activeProbe.openedAt + PROBE_TIMEOUT_MS) return;
      }
      if (currentEvent >= (currentLevelSnap?.endAt || MAX_ROUNDS_PER_LEVEL)) {
        await updateStateTransaction('level', 'toSurvey', { reason: 'time' });
        return;
      }
      await updateStateTransaction('phase', 'advance', {
        expectVersion,
        nextPhase: 'voting',
        durationMs: VOTING_DURATION * 1000,
        eventNumber: currentEvent,
      });
    }
    txBackoffMs = 0;
  } catch (e) {
    txBackoffMs = Math.min((txBackoffMs || 500) * 2, 8000);
    console.warn('[ADVANCE ERROR]', e);
  }
}

// ─────────────────────────────────────────
//  receiveStateChange
// ─────────────────────────────────────────
function receiveStateChange(pathNow, nodeName, newState, typeChange) {

  if (pathNow === 'players' && (typeChange === 'onChildAdded' || typeChange === 'onChildChanged')) {
    const pid = nodeName;
    const data = newState;
    if (data && data.name) {
      if (!playerColorMap[pid]) playerColorMap[pid] = {};
      playerColorMap[pid].name = data.name;
      if (data.humanName) playerColorMap[pid].humanName = data.humanName;
      // Colors/labels depend on the condition; applyFraming sets them once
      // the condition is known (and again whenever a player arrives).
      if (currentFrame()) applyFraming();
      if (currentFrame()) updatePlayerNameDisplay(pid);
    }
    return;
  }

  if (pathNow === 'probeAnswers') {
    _probeAnswers[parseInt(nodeName)] = newState || {};
    return;
  }

  if (pathNow === 'condition') {
    conditionSnap[nodeName] = newState;
    if (nodeName === 'aiType' && POOL === 'ai' && ['initiator', 'follower'].includes(newState)) AI_MODE = newState;
    if (nodeName === 'frame') applyFraming();
    return;
  }

  if (pathNow.startsWith('votes')) {
    const eventNum = parseInt(nodeName);
    const votesForEvent = newState;
    // Same event source castVote() writes under (level.eventNumber).
    const currentEvent = currentLevelSnap?.eventNumber ?? currentPhaseSnap?.eventNumber ?? 0;
    if (eventNum === currentEvent) {
      currentRawVoteCache = {};
      _rawVoteCacheEvent = eventNum;
      Object.entries(votesForEvent || {}).forEach(([pid, v]) => {
        if (v) currentRawVoteCache[pid] = v;
      });
      updateVoteDisplay(currentRawVoteCache);

      // Bayesian agent (static or dynamic-FZ): re-run the observe+decide flow
      // on every votes change, even after the AI has already cast this round
      // — finalizeBayesianRound keeps observing late voters for belief
      // accuracy, it just skips decision-making once cast. Safe to call
      // unconditionally: each human is only ever observed once per round
      // (internally deduped), so a revision by an already-observed human,
      // or a deselect (no active vote in the cache), is a harmless no-op.
      if (IS_BAYESIAN_MODE && bayesianAgent) {
        finalizeBayesianRound();
      }
    }
    return;
  }

  if (pathNow === 'moves') {
    // moves/{event} is a log of what moved (for analysis only). The board
    // itself is driven by blocks/{event}, below.
    return;
  }

  if (pathNow === 'blocks') {
    applyBoardState(parseInt(nodeName), newState);
    return;
  }

  if (pathNow === 'phase') {
    currentPhaseSnap = currentPhaseSnap || {};
    if (nodeName === 'current')      currentPhaseSnap.current = newState;
    if (nodeName === 'endTime')      currentPhaseSnap.endTime = newState;
    if (nodeName === 'controllerId') currentPhaseSnap.controllerId = newState;
    if (nodeName === 'leaseUntil')   currentPhaseSnap.leaseUntil = newState;
    if (nodeName === 'version')      currentPhaseSnap.version = newState;
    if (nodeName === 'eventNumber')  currentPhaseSnap.eventNumber = newState;
    renderPhase(currentPhaseSnap);
    return;
  }

  if (pathNow === 'level') {
    currentLevelSnap = currentLevelSnap || {};
    if (nodeName === 'index')       currentLevelSnap.index = newState;
    if (nodeName === 'state')       currentLevelSnap.state = newState;
    if (nodeName === 'startAt')     currentLevelSnap.startAt = newState;
    if (nodeName === 'endAt')       currentLevelSnap.endAt = newState;
    if (nodeName === 'reason')      currentLevelSnap.reason = newState;
    if (nodeName === 'surveyDone')  currentLevelSnap.surveyDone = newState;
    if (nodeName === 'playAt')      currentLevelSnap.playAt = newState;
    if (nodeName === 'eventNumber') {
      currentLevelSnap.eventNumber = newState;
      if (currentPhaseSnap) currentPhaseSnap.eventNumber = newState;
      updateRoundCounter(newState);
    }

    clearTimeout(_levelRenderDebounceId);
    _levelRenderDebounceId = setTimeout(() => {
      const stateChanged = currentLevelSnap.state !== _lastLevelState;
      const endAtChanged = currentLevelSnap.endAt !== _lastLevelEndAt;
      if (stateChanged || (currentLevelSnap.state === 'play' && endAtChanged)) {
        _lastLevelState = currentLevelSnap.state;
        _lastLevelEndAt = currentLevelSnap.endAt;
        renderLevelFromAuthority(currentLevelSnap);
      }
    }, 50);
    return;
  }
}

function updatePlayerNameDisplay(pid) {
  const info = playerColorMap[pid];
  if (!info || typeof info.color !== 'number') return;
  const nameEl = document.getElementById('pname' + (info.color + 1));
  if (nameEl) nameEl.textContent = displayNameFor(pid) + (pid === thisPlayerId ? ' (you)' : '');
}

function renderLevelFromAuthority(L) {
  if (!L) return;
  currentLevel = L.index;

  if (L.state === 'intro') {
    initGrid();
    renderLevel(L.index || 0);
    setButtonsEnabled(false);
    showTeamIntro();
    return;
  }

  if (L.state === 'play') {
    hideTeamIntro();
    const lcScreen = document.getElementById('levelCompleteScreen');
    if (lcScreen) lcScreen.style.display = 'none';
    initGrid();
    renderLevel(L.index);
    clearVoteDisplay();
    updateRoundCounter(L.eventNumber || 0);
    _lastAIScheduledKey = ''; // allow AI to schedule fresh for next voting phase
  } else if (L.state === 'survey') {
    clearTimeout(aiVoteTimeoutId);
    closeFeedbackWindow();
    showBetweenLevelSurvey(L.index);
  } else if (L.state === 'ended') {
    clearTimeout(aiVoteTimeoutId);
    showFinalSurvey();
  } else if (L.state === 'redirecting') {
    redirectToProlific();
  }
}

// ─────────────────────────────────────────
//  evaluateUpdate
// ─────────────────────────────────────────
function evaluateUpdate(path, state, action, args) {
  // Server time, so endTime / leaseUntil mean the same moment on every client.
  const now = serverNow();
  const me  = thisPlayerId;

  if (path === 'phase') {
    const p = state || {};
    const current    = p.current ?? null;
    const endTime    = Number(p.endTime || 0);
    const controller = p.controllerId ?? null;
    const leaseUntil = Number(p.leaseUntil || 0);
    const version    = Number(p.version || 0);

    if (action === 'lease') {
      const { currentEvent } = args || {};
      const leaseOk = !state || now > (leaseUntil - PHASE_DRIFT_MS) || controller === me;
      if (!leaseOk) return { isAllowed: false, newState: null };
      return {
        isAllowed: true,
        newState: {
          current: current || 'voting',
          endTime: endTime || (now + VOTING_DURATION * 1000),
          controllerId: me,
          leaseUntil: now + PHASE_LEASE_MS,
          version,
          eventNumber: currentEvent !== undefined ? currentEvent : (state?.eventNumber || 0),
        },
      };
    }

    if (action === 'advance') {
      const { expectVersion, nextPhase, durationMs, eventNumber: passedEvent } = args || {};
      const expV      = Number(expectVersion ?? version);
      const holderOk  = controller === me;
      const leaseOk   = now <= (leaseUntil + PHASE_DRIFT_MS);
      const phaseOk   = nextPhase === 'moving' || nextPhase === 'voting';
      const versionOk = version === expV || (version === 0 && expV === 0);
      const timeOk    = now >= endTime;

      if (!holderOk || !leaseOk || !phaseOk || !versionOk || !timeOk) {
        return { isAllowed: false, newState: null };
      }
      return {
        isAllowed: true,
        newState: {
          current: nextPhase,
          endTime: now + Number(durationMs || 1500),
          controllerId: me,
          leaseUntil: now + PHASE_LEASE_MS,
          version: version + 1,
          eventNumber: passedEvent !== undefined ? passedEvent : (state?.eventNumber || 0),
        },
      };
    }
    if (action === 'restartVoting') {
      // Fresh 5s voting round right when play starts (after the intro), so
      // round 0 isn't cut short by time that passed during the intro.
      const { eventNumber: passedEvent } = args || {};
      if (controller !== me || now > (leaseUntil + PHASE_DRIFT_MS)) return { isAllowed: false, newState: null };
      return {
        isAllowed: true,
        newState: {
          current: 'voting',
          endTime: now + VOTING_DURATION * 1000,
          controllerId: me,
          leaseUntil: now + PHASE_LEASE_MS,
          version: version + 1,
          eventNumber: passedEvent !== undefined ? passedEvent : (state?.eventNumber || 0),
        },
      };
    }
    return { isAllowed: false, newState: null };
  }

  if (path === 'condition') {
    // First client to seed wins; everyone else reads the same condition.
    if (action === 'seed' && !(state && state.frame)) {
      const a = args || {};
      return { isAllowed: true, newState: {
        pool: a.pool, frame: a.frame, aiType: a.aiType || 'none',
        condIndex: a.condIndex ?? -1, assignment: a.assignment || 'unknown',
        seededBy: me, seededAt: now,
      } };
    }
    return { isAllowed: false, newState: null };
  }

  if (path === 'level') {
    const L = state || {};
    const index      = Number.isFinite(L.index) ? L.index : 0;
    const stateName  = L.state || null;
    const surveyDone = L.surveyDone || {};

    if (action === 'seed') {
      if (!state) {
        return {
          isAllowed: true,
          newState: {
            index: 0, state: 'intro', playAt: now + INTRO_MS,
            startAt: 0, endAt: MAX_ROUNDS_PER_LEVEL,
            reason: null, controllerId: null, leaseUntil: 0,
            surveyDone: {}, eventNumber: 0,
          },
        };
      }
      return { isAllowed: false, newState: null };
    }

    if (action === 'startPlay') {
      if (stateName === 'intro') return { isAllowed: true, newState: { ...L, state: 'play' } };
      return { isAllowed: false, newState: null };
    }

    if (action === 'incrementEvent') {
      if (stateName === 'play') {
        return { isAllowed: true, newState: { ...L, eventNumber: Number(L.eventNumber || 0) + 1 } };
      }
      return { isAllowed: false, newState: null };
    }

    if (action === 'toSurvey') {
      const reason = args?.reason === 'cleared' ? 'cleared' : 'time';
      if (stateName === 'play') {
        return { isAllowed: true, newState: { ...L, state: 'survey', reason, surveyDone: {} } };
      }
      if (stateName === 'survey') return { isAllowed: true, newState: L };
      return { isAllowed: false, newState: null };
    }

    if (action === 'markDone') {
      if (stateName === 'survey') {
        return { isAllowed: true, newState: { ...L, surveyDone: { ...surveyDone, [me]: true } } };
      }
      return { isAllowed: false, newState: null };
    }

    if (action === 'finalDone') {
      if (stateName === 'ended') {
        const finalDone = L.finalDone || {};
        const updated = { ...finalDone, [me]: true };
        const ids = Object.keys(playerColorMap).filter(id => id !== AI_PLAYER_ID);
        const allDone = ids.length > 0 && ids.every(id => !!updated[id]);
        return {
          isAllowed: true,
          newState: { ...L, finalDone: updated, state: allDone ? 'redirecting' : 'ended' },
        };
      }
      return { isAllowed: false, newState: null };
    }

    if (action === 'advance') {
      if (stateName === 'survey') {
        const ids = Object.keys(playerColorMap).filter(id => id !== AI_PLAYER_ID);
        const allDone = ids.length > 0 && ids.every(id => !!surveyDone[id]);
        if (!allDone) return { isAllowed: false, newState: null };
        const nextIndex = index + 1;
        if (nextIndex >= NUM_LEVELS) {
          return { isAllowed: true, newState: { ...L, index: NUM_LEVELS, state: 'ended' } };
        }
        const t0 = Number(L.eventNumber || 0);
        return {
          isAllowed: true,
          newState: {
            ...L, index: nextIndex, state: 'play',
            startAt: t0, endAt: t0 + MAX_ROUNDS_PER_LEVEL,
            reason: null, surveyDone: {},
          },
        };
      }
      return { isAllowed: false, newState: null };
    }

    return { isAllowed: false, newState: null };
  }

  return { isAllowed: false, newState: null };
}

// ─────────────────────────────────────────
//  Between-level survey
// ─────────────────────────────────────────
function showBetweenLevelSurvey(levelIdx) {
  stopLocalTimer();
  const lcScreen = document.getElementById('levelCompleteScreen');
  lcScreen.innerHTML = '';
  lcScreen.style.display = 'flex';
  lcScreen.style.flexDirection = 'column';
  lcScreen.style.alignItems = 'center';
  lcScreen.style.justifyContent = 'center';

  const isLast = levelIdx >= NUM_LEVELS - 1;

  const card = document.createElement('div');
  card.className = 'survey-card';
  card.innerHTML = `
    <div class="lc-title" style="font-size:22px; margin-bottom:10px;">${isLast ? 'All Levels Complete!' : 'Level ' + (levelIdx + 1) + ' Complete!'}</div>
    <p style="margin-bottom:16px;">${isLast ? 'Please answer a few final questions about your experience.' : 'Before Level ' + (levelIdx + 2) + ', please answer a few quick questions.'}</p>
    <div class="mb-3">
      <label><strong>How satisfied are you with the gameplay?</strong></label>
      <div class="likert-row">
        <span>Not at all</span>
        ${[1,2,3,4,5,6,7].map(v => `<label><input type="radio" name="bl-satisfaction" value="${v}"> ${v}</label>`).join(' ')}
        <span>Very satisfied</span>
      </div>
    </div>
    <div class="mb-3">
      <label><strong>How difficult was the level?</strong></label>
      <div class="likert-row">
        <span>Not difficult</span>
        ${[1,2,3,4,5,6,7].map(v => `<label><input type="radio" name="bl-difficulty" value="${v}"> ${v}</label>`).join(' ')}
        <span>Extremely difficult</span>
      </div>
    </div>
    <div class="mb-3">
      <label><strong>Did you feel like you contributed?</strong></label>
      <div class="likert-row">
        <span>Not at all</span>
        ${[1,2,3,4,5,6,7].map(v => `<label><input type="radio" name="bl-contribution" value="${v}"> ${v}</label>`).join(' ')}
        <span>A lot</span>
      </div>
    </div>
  `;

  const submitBtn = document.createElement('button');
  submitBtn.textContent = isLast ? 'Submit & Continue to Final Survey' : 'Submit & Continue';
  submitBtn.onclick = () => submitBetweenLevel(levelIdx);
  card.appendChild(submitBtn);
  lcScreen.appendChild(card);
}

function submitBetweenLevel(levelIdx) {
  const satisfaction = document.querySelector('input[name="bl-satisfaction"]:checked')?.value || null;
  const difficulty   = document.querySelector('input[name="bl-difficulty"]:checked')?.value || null;
  const contribution = document.querySelector('input[name="bl-contribution"]:checked')?.value || null;
  if (!satisfaction || !difficulty || !contribution) {
    alert('Please answer all questions before continuing.');
    return;
  }

  updateStateDirect(`players/${thisPlayerId}`, { level: levelIdx, satisfaction, difficulty, contribution }, 'betweenLevel');

  const lcScreen = document.getElementById('levelCompleteScreen');
  lcScreen.innerHTML = `<div class="lc-sub">Thanks! Waiting for other players…</div>`;

  (async () => {
    await updateStateTransaction('level', 'markDone', {});
    for (let attempt = 0; attempt < 10; attempt++) {
      const ok = await updateStateTransaction('level', 'advance', {});
      if (ok) return;
      if (currentLevelSnap?.state === 'play') return;
      await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
    }
  })();
}

// ─────────────────────────────────────────
//  Final survey
// ─────────────────────────────────────────
function showFinalSurvey() {
  document.getElementById('gameScreen').style.display = 'none';
  document.getElementById('levelCompleteScreen').style.display = 'none';
  document.getElementById('finishScreen').style.display = 'block';
  window.scrollTo(0, 0);

  const container = document.getElementById('teammate-questions');
  container.innerHTML = '';

  Object.entries(playerColorMap).forEach(([pid, info]) => {
    if (pid === thisPlayerId) return;
    const colorIdx = info.color ?? 0;
    const name = displayNameFor(pid);   // the name this player saw in the game

    const block = document.createElement('div');
    const colorValues = ['#f4c400', '#44cc44', '#9b59ff'];
    const colorVal = colorValues[colorIdx] || '#aaa';
    block.className = 'teammate-block';
    block.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
        <div style="width:18px;height:18px;border-radius:50%;background:${colorVal};box-shadow:0 0 6px ${colorVal};flex-shrink:0;"></div>
        <div style="font-weight:bold;">${name}</div>
      </div>
      <label><strong>This player is a good teammate.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="collab-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>This player and I were a team.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="team-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>This player was competent.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="competent-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>I understood this player's intentions.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="intentionthem-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>This player understood my intentions.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="intentionmy-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>This player was easy to play with.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="easy-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>This player was fun to play with.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="fun-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>This player and I had a similar playing style.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="similar-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>This player was human-like.</strong></label>
      <div class="likert-row mb-2"><span>Completely disagree</span>
        ${[1,2,3,4,5,6,7].map(v=>`<label><input type="radio" name="human-${pid}" value="${v}"> ${v}</label>`).join(' ')}
        <span>Completely agree</span></div>
      <label><strong>Do you think this teammate was a person or a computer program?</strong></label>
      <div class="likert-row mb-2">
        <label><input type="radio" name="perceived-${pid}" value="person"> A person</label>
        <label><input type="radio" name="perceived-${pid}" value="computer"> A computer program</label>
        <label><input type="radio" name="perceived-${pid}" value="unsure"> Not sure</label>
      </div>
      <label><strong>How would you describe this teammate? (min 20 chars)</strong></label><br>
      <textarea id="desc-${pid}" rows="3" style="width:100%;max-width:500px;margin-top:5px;background:#111;border:1px solid #333;color:#eee;border-radius:4px;padding:8px;"></textarea>
    `;
    container.appendChild(block);
  });

  const prolificCard = document.createElement('div');
  prolificCard.className = 'teammate-block';
  prolificCard.innerHTML = `
    <label><strong>Please enter your Prolific ID:</strong></label><br>
    <input type="text" id="prolific-id-input" placeholder="e.g. 5f3e2a1b9c7d4e8f2a0b1c3d"
      style="width:100%;max-width:500px;margin-top:8px;background:#111;border:1px solid #333;
      color:#eee;border-radius:4px;padding:8px;font-family:'Space Mono',monospace;font-size:13px;">
  `;
  document.getElementById('postTrialForm').appendChild(prolificCard);

  const submitBtn = document.createElement('button');
  submitBtn.className = 'submit-btn';
  submitBtn.textContent = 'Submit';
  submitBtn.onclick = submitFinalSurvey;
  document.getElementById('postTrialForm').appendChild(submitBtn);
}

function submitFinalSurvey() {
  const prolificId = document.getElementById('prolific-id-input')?.value.trim() || '';
  if (!prolificId) {
    alert('Please enter your Prolific ID before submitting.');
    return;
  }

  const teammateResponses = {};
  let incomplete = false;

  Object.entries(playerColorMap).forEach(([pid, info]) => {
    if (pid === thisPlayerId) return;
    const colorIdx = typeof info.color === 'number' ? info.color : 0;
    const fields = ['collab','team','competent','intentionthem','intentionmy','easy','fun','similar','human','perceived'];
    const responses = {};
    fields.forEach(f => {
      const el = document.querySelector(`input[name="${f}-${pid}"]:checked`);
      responses[f] = el ? el.value : null;
      if (!el) incomplete = true;
    });
    const desc = document.getElementById(`desc-${pid}`)?.value.trim() || '';
    if (desc.length < 20) incomplete = true;
    teammateResponses[pid] = {
      teammateId: pid,
      teammateName: info.name,
      nameShown: displayNameFor(pid),
      labelShown: shownAsRobot(pid) ? 'robot' : 'person',
      actualType: pid === AI_PLAYER_ID ? 'computer' : 'person',
      displayColor: colorIdx,
      ...responses,
      description: desc
    };
  });

  if (incomplete) {
    alert('Please answer all questions about your teammates. Descriptions must be at least 20 characters.');
    return;
  }

  // Disable submit button to prevent double-submit
  document.querySelectorAll('.submit-btn').forEach(b => {
    b.disabled = true;
    b.textContent = 'Submitting…';
  });

  // Save this player's responses
  updateStateDirect(`players/${thisPlayerId}`, { prolificId, teammates: teammateResponses }, 'finalSurvey');

  document.getElementById('messageFinish').innerHTML =
    `<p>Thank you! Your responses have been recorded. Please keep this tab open, the next page will load in a moment…</p>`;

  // Mark this player done; when all players are done the state flips to 'redirecting'
  // and renderLevelFromAuthority fires redirectToProlific() on every client simultaneously.
  // Retry because Firebase transactions can silently return isSuccess=false on first attempt
  // (known null-state quirk) and unlike between-level surveys there's no heartbeat to retry.
  (async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const ok = await updateStateTransaction('level', 'finalDone', {});
      if (ok) return;
      // If state already flipped to redirecting (other player finished first), stop retrying
      if (currentLevelSnap?.state === 'redirecting') return;
      await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
    }
  })();
}

// Debrief, shown to everyone at the very end (after the final survey and the
// person/computer question). Tells each player what their teammate really
// was. REPLACE DEBRIEF_TEXT with the IRB-approved wording.
const PROLIFIC_URL = 'https://app.prolific.com/submissions/complete?cc=C1QNECVZ';
const DEBRIEF_TEXT = `In this study we are interested in how people work with teammates
  they believe are people or computer programs. To study this, in some sessions the
  teammate was described differently from what it really was. [IRB-approved debrief
  text goes here, including contact information and the option to withdraw your data.]`;

function redirectToProlific() {
  finalizeConditionSlot();   // this session counts as completed for balancing
  const mate = getTeammateId();
  const actual = mate === AI_PLAYER_ID ? 'a computer program (the robot player AI)' : 'another participant';
  const shown = mate && shownAsRobot(mate) ? 'a robot player' : 'another participant';
  document.getElementById('postTrialForm').style.display = 'none';
  document.getElementById('messageFinish').innerHTML = `
    <div class="teammate-block">
      <h4 style="color:#eee;">Thank you, and about this study</h4>
      <p style="color:#ccc;">${DEBRIEF_TEXT}</p>
      <p style="color:#ccc;">During the game, your teammate was shown to you as <b>${shown}</b>.
         Your teammate was actually <b>${actual}</b>.</p>
      <a class="submit-btn" style="display:inline-block;text-decoration:none;" href="${PROLIFIC_URL}">Return to Prolific to complete the study</a>
    </div>`;
  window.scrollTo(0, 0);
}

function generateRandomName() {
  const adj = ['Swift','Bold','Bright','Cool','Sharp','Calm','Quick','Keen','Brave','Clever'];
  const noun = ['Fox','Owl','Bear','Hawk','Wolf','Lynx','Deer','Crow','Pike','Seal'];
  return adj[Math.floor(Math.random()*adj.length)] + noun[Math.floor(Math.random()*noun.length)];
}