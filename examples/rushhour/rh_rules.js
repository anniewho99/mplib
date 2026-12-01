/*
  rh_rules.js
  Rush Hour move resolution: pure functions, no DOM, no Firebase.
  Used by rushhour.js. ai_bayesian_dynamic_fz.js has a copy of resolveMoves
  inside _applyProfile; keep the two in sync.

  Rule for one round (all blocks move at the same time):
  1. Votes on a block net out (fwd - back). |net| is how far it wants to go,
     clamped by the walls. The target (b0) may slide off the right edge.
  2. Blocks that are not moving are fixed. A mover stops before the first
     fixed cell on its path.
  3. A mover may enter cells another mover is leaving this round.
  4. Conflicts between two movers A and B
     - same lane, same direction (a train)         -> the one behind stops
                                                      right behind the other
     - otherwise, paths share any new cell         -> both cancelled
     - otherwise, each runs into the other's end   -> both cancelled
     - only A runs into B's end position           -> A stops short of it
  5. A cancelled mover becomes fixed at its start; repeat until stable.
*/

export const COLS = 6;
export const ROWS = 6;

const cellKey = (c, r) => c + ',' + r;
const isTarget = (id, m) => id === 'b0' || (m && m.type === 'target');
const onBoard = (c, r) => c >= 0 && c < COLS && r >= 0 && r < ROWS;

function footprint(pos, m) {
  const out = [];
  for (let i = 0; i < m.size; i++) {
    const c = m.dir === 'h' ? pos.col + i : pos.col;
    const r = m.dir === 'h' ? pos.row : pos.row + i;
    if (onBoard(c, r)) out.push(cellKey(c, r));
  }
  return out;
}

// The cell a block's leading edge enters on step k (k >= 1).
function leadCell(pos, m, sign, k) {
  if (m.dir === 'h') {
    const c = sign > 0 ? pos.col + m.size - 1 + k : pos.col - k;
    return [c, pos.row];
  }
  const r = sign > 0 ? pos.row + m.size - 1 + k : pos.row - k;
  return [pos.col, r];
}

// Cells newly entered over n steps (on-board only).
function newCells(pos, m, sign, n) {
  const out = [];
  for (let k = 1; k <= n; k++) {
    const [c, r] = leadCell(pos, m, sign, k);
    if (onBoard(c, r)) out.push(cellKey(c, r));
  }
  return out;
}

function shifted(pos, m, sign, n) {
  return m.dir === 'h'
    ? { col: pos.col + sign * n, row: pos.row }
    : { col: pos.col, row: pos.row + sign * n };
}

// How many of the first `max` steps are free of `blocked` cells.
function runLength(pos, m, sign, max, blocked) {
  for (let k = 1; k <= max; k++) {
    const [c, r] = leadCell(pos, m, sign, k);
    if (onBoard(c, r) && blocked.has(cellKey(c, r))) return k - 1;
  }
  return max;
}

const anyIn = (arr, set) => arr.some(x => set.has(x));

/** votes: iterable of {blockId, dir} (nulls ignored) -> { bid: signed net } */
export function netVotes(votes) {
  const net = {};
  for (const v of votes || []) {
    if (!v || !v.blockId) continue;
    if (v.dir !== 'fwd' && v.dir !== 'back') continue;
    net[v.blockId] = (net[v.blockId] || 0) + (v.dir === 'fwd' ? 1 : -1);
  }
  return net;
}

/**
 * positions: { bid: {col,row} }   (exited target has col >= COLS)
 * net:       { bid: signed steps }
 * meta:      { bid: {dir, size, type?} }
 * returns    { newPositions, moves: { bid: {dc,dr} }, won }
 */
export function resolveMoves(positions, net, meta) {
  const live = id => positions[id] && meta[id] && positions[id].col < COLS;

  // 1. Wall clamp
  const want = {}; // bid -> { sign, n }
  for (const [id, s] of Object.entries(net || {})) {
    if (!s || !live(id)) continue;
    const m = meta[id], p = positions[id], sign = s > 0 ? 1 : -1;
    let room;
    if (m.dir === 'h') {
      room = sign > 0 ? (isTarget(id, m) ? COLS - p.col : COLS - m.size - p.col) : p.col;
    } else {
      room = sign > 0 ? ROWS - m.size - p.row : p.row;
    }
    const n = Math.min(Math.abs(s), room);
    if (n > 0) want[id] = { sign, n };
  }

  const sameLaneSameWay = (a, b) => {
    const ma = meta[a], mb = meta[b];
    if (ma.dir !== mb.dir || want[a].sign !== want[b].sign) return false;
    return ma.dir === 'h' ? positions[a].row === positions[b].row : positions[a].col === positions[b].col;
  };

  const cancelled = new Set();
  let steps = {};

  outer: for (;;) {
    const movers = Object.keys(want).filter(id => !cancelled.has(id));
    const moverSet = new Set(movers);

    // 2. Clamp against fixed blocks
    const fixed = new Set();
    for (const id of Object.keys(positions)) {
      if (live(id) && !moverSet.has(id)) footprint(positions[id], meta[id]).forEach(c => fixed.add(c));
    }
    steps = {};
    for (const id of movers) {
      const n = runLength(positions[id], meta[id], want[id].sign, want[id].n, fixed);
      if (n === 0) { cancelled.add(id); continue outer; }
      steps[id] = n;
    }

    // 3-4. Resolve movers against each other
    for (;;) {
      const ids = Object.keys(steps);
      const N = {}, D = {}, Dset = {};
      for (const id of ids) {
        const p = positions[id], m = meta[id], sg = want[id].sign;
        N[id] = newCells(p, m, sg, steps[id]);
        D[id] = footprint(shifted(p, m, sg, steps[id]), m);
        Dset[id] = new Set(D[id]);
      }
      // crossing paths or mutual run-in -> cancel both
      // (two blocks in the same lane going the same way are a train: the
      //  one behind just gets shortened below, never cancelled here)
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = ids[i], b = ids[j];
          if (sameLaneSameWay(a, b)) continue;
          const cross = anyIn(N[a], new Set(N[b]));
          const mutual = anyIn(N[a], Dset[b]) && anyIn(N[b], Dset[a]);
          if (cross || mutual) { cancelled.add(a); cancelled.add(b); continue outer; }
        }
      }
      // one-sided run-in -> shorten the one at fault, then re-check
      let changed = false;
      for (const a of ids) {
        for (const b of ids) {
          if (a === b || !anyIn(N[a], Dset[b])) continue;
          const n = runLength(positions[a], meta[a], want[a].sign, steps[a], Dset[b]);
          if (n === 0) { cancelled.add(a); continue outer; }
          steps[a] = n;
          changed = true;
          break;
        }
        if (changed) break;
      }
      if (!changed) break outer;
    }
  }

  const newPositions = {};
  for (const [id, p] of Object.entries(positions)) newPositions[id] = { col: p.col, row: p.row };
  const moves = {};
  let won = false;
  for (const [id, n] of Object.entries(steps)) {
    const m = meta[id], sg = want[id].sign;
    let np = shifted(positions[id], m, sg, n);
    if (isTarget(id, m) && m.dir === 'h' && np.col + m.size > COLS) {
      np = { col: COLS, row: np.row };
      won = true;
    }
    newPositions[id] = np;
    moves[id] = m.dir === 'h' ? { dc: sg * n, dr: 0 } : { dc: 0, dr: sg * n };
  }
  return { newPositions, moves, won };
}
