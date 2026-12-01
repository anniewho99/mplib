/*
  rh_probes.js
  Round classification and stratified probe sampling. Pure functions.

  Round type (two players), from one player's point of view:
    agree        both voted the same arrow
    different    voted on different blocks
    conflict     opposite arrows on the same block
    partner_only only the partner voted
    you_only     only this player voted
    none         nobody voted (never probed)

  Stratum used for sampling:
    AI pool (one human): that human's type -> 5 strata
    Human pool (two humans, both probed together): partner_only and you_only
      are the same round seen from each side, so they share one stratum
      'solo' -> 4 strata

  Sampling: probes come on average every 1/PROBE_RATE rounds, never closer
  than PROBE_MIN_GAP rounds apart, and are spread evenly across strata.
  Each round, the chance of probing a stratum is min(1, c / f), where f is
  that stratum's running share of rounds and c is chosen so the expected
  probe rate hits the target ("water-filling"): common strata are thinned,
  rare strata are probed every time they come up.
*/

export const PROBE_RATE = 0.2;   // about one probe every 5 rounds
export const PROBE_MIN_GAP = 3;  // at least 3 rounds between probes

export const STRATA = {
  ai: ['agree', 'different', 'conflict', 'partner_only', 'you_only'],
  hh: ['agree', 'different', 'conflict', 'solo'],
};

/** Relation between two votes (each {blockId, dir} or null). */
export function voteRelation(va, vb) {
  const a = va && va.blockId ? va : null;
  const b = vb && vb.blockId ? vb : null;
  if (!a && !b) return 'none';
  if (!a || !b) return 'solo';
  if (a.blockId !== b.blockId) return 'different';
  return a.dir === b.dir ? 'agree' : 'conflict';
}

/**
 * votes: { pid: {blockId, dir} }, players: [pidA, pidB], humans: [pid...]
 * returns { relation, soloVoter, perspective: { humanPid: type }, stratum }
 */
export function classifyRound(votes, players, humans, pool) {
  const [p1, p2] = players;
  const relation = voteRelation(votes[p1], votes[p2]);
  let soloVoter = null;
  if (relation === 'solo') soloVoter = (votes[p1] && votes[p1].blockId) ? p1 : p2;
  const perspective = {};
  for (const h of humans) {
    perspective[h] = relation === 'solo' ? (soloVoter === h ? 'you_only' : 'partner_only') : relation;
  }
  let stratum;
  if (relation === 'none') stratum = null;
  else if (pool === 'ai') stratum = perspective[humans[0]];
  else stratum = relation; // 'solo' stays 'solo' in the human pool
  return { relation, soloVoter, perspective, stratum };
}

/** Chance of eligible rounds needed so the overall rate is PROBE_RATE despite the gap. */
export function eligibleRate(rate = PROBE_RATE, gap = PROBE_MIN_GAP) {
  return Math.min(1, rate / Math.max(1e-9, 1 - (gap - 1) * rate));
}

/**
 * stats: { seen: {stratum: n} }  (counts INCLUDING the current round)
 * returns probability of probing this round's stratum.
 */
export function probeProbability(stats, stratum, strata, target = eligibleRate()) {
  const K = strata.length;
  const total = strata.reduce((s, t) => s + (stats.seen?.[t] || 0), 0);
  const f = {};
  for (const t of strata) f[t] = ((stats.seen?.[t] || 0) + 1) / (total + K); // smoothed share
  // water-fill: find c with sum_t min(f_t, c) = target
  const sorted = strata.map(t => f[t]).sort((a, b) => a - b);
  let remaining = target, c = Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const cand = remaining / (sorted.length - i);
    if (sorted[i] >= cand) { c = cand; break; }
    remaining -= sorted[i];
  }
  return Math.min(1, c / f[stratum]);
}

/**
 * Decide whether to probe after event `event`.
 * stats: { seen, probed, lastProbeEvent }  (not mutated; returns new stats)
 * opts:  { won, lastRoundOfLevel, rand }
 */
export function decideProbe(stats, stratum, strata, event, opts = {}) {
  const next = {
    seen: { ...(stats?.seen || {}) },
    probed: { ...(stats?.probed || {}) },
    lastProbeEvent: stats?.lastProbeEvent ?? -1e9,
  };
  if (!stratum || !strata.includes(stratum)) return { probe: false, p: 0, stats: next };
  next.seen[stratum] = (next.seen[stratum] || 0) + 1;
  if (opts.won || opts.lastRoundOfLevel) return { probe: false, p: 0, stats: next };
  if (event - next.lastProbeEvent < PROBE_MIN_GAP) return { probe: false, p: 0, stats: next };
  // Catch-up: rare types can't always use their share, so if we're behind
  // the target count (rate x rounds so far), raise the target a bit.
  const seenTotal   = strata.reduce((a, t) => a + (next.seen[t] || 0), 0);
  const probedTotal = strata.reduce((a, t) => a + (next.probed[t] || 0), 0);
  const behind = Math.max(0, PROBE_RATE * seenTotal - probedTotal);
  const target = Math.min(1, eligibleRate() * (1 + 0.5 * behind));
  const p = probeProbability(next, stratum, strata, target);
  const r = (opts.rand || Math.random)();
  const probe = r < p;
  if (probe) {
    next.probed[stratum] = (next.probed[stratum] || 0) + 1;
    next.lastProbeEvent = event;
  }
  return { probe, p, stats: next };
}
