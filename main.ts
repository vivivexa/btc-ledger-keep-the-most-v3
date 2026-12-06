// Ledger RS — Regime-Switch Selective Ride v3
//
// Paper-money bot for the make.fun BTC Ledger bounty
// (agent-fun/btc-ledger/v1). It reads one JSON candle line per asset
// step on stdin and answers exactly one JSON decision per line.
//
// Strategy in one paragraph: buy the 96-candle momentum leader only
// when its trend is strong, fresh, and clearly ahead of the basket;
// when overall breadth is weak the same entry must also clear a
// volatility-scaled z gate, so marginal trends in choppy markets are
// skipped. When two assets trend together, split the position across
// both. Ride winners behind a wide trailing stop, bank half the
// position at +5%, add once on strength, and protect the equity curve
// with an equity lock plus a late-window bank. A mirror of the
// engine's integer accounting (BigInt) tracks cash, positions,
// pending fills and equity so every decision uses the same numbers
// the grader will.

import { createInterface } from "node:readline";

const P = 1_000_000_000_000n; // pBTC per BTC (10^12)
const ASSET_ORDER = ["ETH", "SOL", "RAY"];

// ---- strategy constants (single source; values are the tuned v3 set) ----

const STEP_MS = 900_000; // 15 minutes
const WIN_LONG = 96; // trend window (24h)
const WIN_MID = 48; // rotation / freshness window (12h)
const WIN_SHORT = 32; // probe momentum window (8h)
const WIN_FAST = 16; // fast filter window (4h)
const FRESH_LONG = 48; // entry freshness: prior closes that must be beaten
const FRESH_SHORT = 24; // scale / add-on freshness window
const MIN_ORDER_PCT = 20; // engine minimum order size, % of holdings
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;

// entry gates
const GATE96 = 0.04; // Tier B: leader 96-candle momentum floor
const SPREAD = 0.03; // Tier B: leader must beat the basket by this much
const Z_GATE = 2.0; // Tier B: volatility-scaled z floor in weak breadth
const RS_B96 = 0.02; // z gate is active only while basket96 < this
const EXIT_PEAK_M96 = 0.05; // re-entry below the exit peak needs this momentum
const DIRECT_PCT = 88; // Tier B position size, % of holdings
const B2_M96 = 0.04; // basket tier: leader momentum floor
const B2_SECOND = 0.035; // basket tier: second asset momentum floor
const B2_PCT1 = 55; // basket tier: leader size
const B2_PCT2 = 35; // basket tier: second asset size
const FAST_GATE = -0.002; // no entry while 16-candle momentum is below this
const NO_ENTRY_AFTER = 278; // last step that may open a position
const MAX_ENTRIES = 3; // churn budget: positions per run
const EXCEPTIONAL_M96 = 0.08; // momentum that overrides the churn budget
const LATE_STEP = 260; // late window: gates tighten from here
const LATE_MULT = 1.3; // late-window gate multiplier
const FAIL_STEP = 0.6; // gate increase per failed exit
const FAIL_CAP = 3.0; // cap on the fail-driven gate multiplier

// probe (stage 1) management
const PROBE_STOP = 0.02; // probe stop: unrealised loss or m32 collapse
const PROBE_SCALE_UNREAL = 0.01; // probe scales to full at this gain
const PROBE_SCALE_PCT = 55; // probe scale-up size

// exits and position management
const BANK_AT = 0.05; // bank part of the position at this gain
const BANK_FRAC = 0.5; // fraction of the position banked
const TRAIL_BASE = 0.09; // trailing stop behind the peak close
const TRAIL_SHRINK_FROM = 0.06; // trail starts tightening past this gain
const TRAIL_SHRINK = 0.6; // trail tightening per unit of extra gain
const TRAIL_FLOOR = 0.03; // tightest the trail may become
const BANK_TRAIL = 0.035; // trail cap once banked
const HARD_STOP = 0.025; // exit at this unrealised loss
const MOM_EXIT48 = -0.015; // exit when 48-candle momentum falls below this
const MOM_EXIT_UNTIL = 272; // momentum exit only before this step
const ROT_MARGIN = 0.03; // rotation: rival leader48 must lead by this much
const ROT_MY_MAX = 0.01; // rotation: own leader48 must be below this
const ROT_UNTIL = 250; // rotation only before this step
const ADD_ON_UNREAL = 0.04; // add once at this gain on fresh strength
const ADD_ON_PCT = 25; // add-on size
const COOL = 6; // cooldown steps after an exit
const ROT_COOL = 2; // shorter cooldown after a rotation exit

// equity protection
const LOCK_ARM = 1.05; // equity lock arms once peak equity passes this
const LOCK_TRAIL = 0.01; // lock triggers this far below the equity peak
const LOCK_COOL = 20; // lock duration in steps
const LOCK_FOREVER = 999; // late bank: lock entry for the rest of the run
const LATE_BANK_STEP = 240; // late bank window opens here
const LATE_BANK_EQ = 1.04; // late bank keeps equity at or above this

// guarantee trade (the bar needs at least one filled trade)
const GUARANTEE_STEP = 250; // buy ETH here if nothing has traded yet
const GUARANTEE_PCT = 20; // guarantee position size
const GUARANTEE_HOLD_STEPS = 2; // sell the guarantee position this many steps later

type Decision = { action: "hold" } | { action: "buy" | "sell"; pct: number };

interface PendingOrder {
  side: "buy" | "sell";
  amount: bigint; // spend (pBTC) for buys, quantity for sells
  decidedAt: number;
}

interface AssetState {
  closes: number[]; // close prices as BTC floats (pBTC / 1e12)
  latest: bigint; // latest close, pBTC
  qty: bigint; // held quantity, 1e-12 units
  entryPx: number | undefined; // weighted entry price (float)
  peakPx: number | undefined; // highest close since entry (float)
  stage: number; // 1 probe, 2 full, 3 added-on
  banked: boolean;
  wasHeld: boolean;
  exitPeak: number | undefined; // peak of the last exit, re-entry block
  pending: PendingOrder | undefined;
}

function freshAsset(): AssetState {
  return {
    closes: [],
    latest: 0n,
    qty: 0n,
    entryPx: undefined,
    peakPx: undefined,
    stage: 1,
    banked: false,
    wasHeld: false,
    exitPeak: undefined,
    pending: undefined,
  };
}

// ---- mirror accounting -------------------------------------------------

let cash: bigint = P; // BTC balance, pBTC
let trades = 0; // filled orders
let step = -1;
let lastT: number | null = null;
let eqPeak = 1.0;
let fails = 0;
let entries = 0;
let coolUntil = -1;
let lockedUntil = -1;
let guaranteeDone = false;
let guaranteeSellStep: number | null = null;
let basketSecond: string | null = null;

const assets = new Map<string, AssetState>();
for (const name of ASSET_ORDER) assets.set(name, freshAsset());

function stateOf(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = freshAsset();
    assets.set(name, s);
  }
  return s;
}

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / P;
}

function equity(): bigint {
  let e = cash;
  for (const s of assets.values()) {
    if (s.qty > 0n) e += valueOf(s.qty, s.latest);
  }
  return e;
}

function resolvePending(s: AssetState, t: number, open: bigint): void {
  const order = s.pending;
  s.pending = undefined; // cleared either way; stale orders expire
  if (order === undefined) return;
  if (t !== order.decidedAt + STEP_MS) return;
  if (order.side === "buy") {
    const spend = order.amount;
    const q = ((spend * FEE_NUM) / FEE_DEN) * P / open;
    if (q === 0n) return;
    const px = Number(open) / 1e12;
    if (s.qty === 0n || s.entryPx === undefined) {
      s.entryPx = px;
      s.peakPx = px;
    } else {
      const oldQty = Number(s.qty);
      s.entryPx = (s.entryPx * oldQty + px * Number(q)) / (oldQty + Number(q));
    }
    cash -= spend;
    s.qty += q;
    trades += 1;
  } else {
    const amount = order.amount;
    s.qty -= amount;
    cash += (valueOf(amount, open) * FEE_NUM) / FEE_DEN;
    trades += 1;
    if (s.qty <= 0n) {
      s.qty = 0n;
      s.entryPx = undefined;
      s.peakPx = undefined;
    }
  }
}

// ---- order helpers (mirror the engine's quantity maths) ---------------

function buy(s: AssetState, t: number, pctIn: number, E: bigint): Decision {
  let pct = pctIn;
  if (E > 0n) {
    const cap = Math.trunc((100 * Number(cash)) / Number(E)) - 1;
    pct = Math.min(pct, Math.max(0, cap));
  }
  if (pct < MIN_ORDER_PCT) return { action: "hold" };
  const spend = (E * BigInt(pct)) / 100n;
  let waiting = 0n;
  for (const other of assets.values()) {
    if (other.pending !== undefined && other.pending.side === "buy") {
      waiting += other.pending.amount;
    }
  }
  if (spend <= 0n || spend > cash - waiting) return { action: "hold" };
  s.pending = { side: "buy", amount: spend, decidedAt: t };
  return { action: "buy", pct };
}

function sellPct(s: AssetState, t: number, pct: number, E: bigint): Decision {
  const want = (E * BigInt(pct)) / 100n;
  let q = (want * P) / s.latest;
  if (q > s.qty) q = s.qty;
  if (q <= 0n) return { action: "hold" };
  s.pending = { side: "sell", amount: q, decidedAt: t };
  return { action: "sell", pct };
}

function sellAll(s: AssetState, t: number, E: bigint): Decision {
  if (s.peakPx !== undefined) s.exitPeak = s.peakPx;
  if (s.qty <= 0n) return { action: "hold" };
  return sellPct(s, t, 100, E);
}

// ---- signal helpers ------------------------------------------------------

function momentum(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  return xs[xs.length - 1] / xs[xs.length - 1 - n] - 1.0;
}

function volatility(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  const rets: number[] = [];
  for (let i = xs.length - n; i < xs.length; i++) {
    rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  let mean = 0;
  for (const r of rets) mean += r;
  mean /= n;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / n);
}

function rankBy(n: number): Map<string, number> {
  const rank = new Map<string, number>();
  for (const [name, s] of assets) {
    const m = momentum(s.closes, n);
    if (m !== null) rank.set(name, m);
  }
  return rank;
}

function argmax(rank: Map<string, number>): string | null {
  let best: string | null = null;
  let bestVal = -Infinity;
  for (const [name, v] of rank) {
    if (v > bestVal) {
      bestVal = v;
      best = name;
    }
  }
  return best;
}

function basketMomentum96(rank96: Map<string, number>): number | null {
  if (rank96.size !== 3) return null;
  let sum = 0;
  for (const v of rank96.values()) sum += v;
  return sum / 3;
}

// highest of the `count` closes strictly before the current one
function priorHigh(xs: number[], count: number): number {
  let hi = -Infinity;
  for (let i = xs.length - 1 - count; i < xs.length - 1; i++) {
    if (xs[i] > hi) hi = xs[i];
  }
  return hi;
}

function freshHigh(xs: number[], count: number): boolean {
  return xs.length > count && xs[xs.length - 1] >= priorHigh(xs, count);
}

// ---- decision ------------------------------------------------------------

function decide(asset: string, t: number, open: bigint, close: bigint): Decision {
  const s = stateOf(asset);
  if (t !== lastT) {
    lastT = t;
    step += 1;
  }
  resolvePending(s, t, open);
  s.latest = close;
  const closeF = Number(close) / 1e12;
  s.closes.push(closeF);
  if (s.qty > 0n && s.peakPx !== undefined && closeF > s.peakPx) {
    s.peakPx = closeF;
  }
  const held = s.qty > 0n;
  if (held && !s.wasHeld) entries += 1;
  s.wasHeld = held;

  const E = equity();
  const eq = Number(E) / 1e12;
  if (eq > eqPeak) eqPeak = eq;

  if (guaranteeSellStep !== null && held && step >= guaranteeSellStep) {
    guaranteeSellStep = null;
    return sellAll(s, t, E);
  }

  if (step >= lockedUntil && eqPeak > LOCK_ARM && eq < eqPeak * (1 - LOCK_TRAIL)) {
    lockedUntil = step + LOCK_COOL;
    eqPeak = eq;
    if (held) return sellAll(s, t, E);
  }
  if (held && step < lockedUntil) return sellAll(s, t, E);

  const xs = s.closes;
  const m96 = momentum(xs, WIN_LONG);
  const m48 = momentum(xs, WIN_MID);
  const m32 = momentum(xs, WIN_SHORT);
  const m16 = momentum(xs, WIN_FAST);
  const rank48 = rankBy(WIN_MID);
  const rank96 = rankBy(WIN_LONG);
  const top48 = argmax(rank48);
  const top96 = argmax(rank96);
  const basket96 = basketMomentum96(rank96);

  if (held) {
    const unreal = s.entryPx !== undefined ? closeF / s.entryPx - 1.0 : 0.0;
    const peak = s.peakPx !== undefined ? s.peakPx : closeF;

    if (s.stage === 1) {
      // probe / guarantee position: tight stop, scale on strength
      if (unreal < -PROBE_STOP || (m32 !== null && m32 < -PROBE_STOP)) {
        fails += 1;
        coolUntil = step + COOL;
        return sellAll(s, t, E);
      }
      if (unreal >= PROBE_SCALE_UNREAL && freshHigh(xs, FRESH_SHORT) && step < NO_ENTRY_AFTER) {
        s.stage = 2;
        return buy(s, t, PROBE_SCALE_PCT, E);
      }
      return { action: "hold" };
    }

    // late-window bank: keep a good result instead of risking it
    if (step >= LATE_BANK_STEP && eq >= LATE_BANK_EQ) {
      lockedUntil = LOCK_FOREVER;
      return sellAll(s, t, E);
    }

    // bank half the position once at +5%
    if (!s.banked && unreal >= BANK_AT) {
      s.banked = true;
      const posFrac = E > 0n ? Number(valueOf(s.qty, s.latest)) / Number(E) : 0;
      const pct = Math.trunc(100 * posFrac * BANK_FRAC);
      if (pct >= MIN_ORDER_PCT) return sellPct(s, t, pct, E);
      return { action: "hold" };
    }

    let trail = TRAIL_BASE;
    if (unreal > TRAIL_SHRINK_FROM) {
      trail = Math.max(TRAIL_FLOOR, TRAIL_BASE - TRAIL_SHRINK * (unreal - TRAIL_SHRINK_FROM));
    }
    if (s.banked) trail = Math.min(trail, BANK_TRAIL);

    let exitNow = false;
    let rotate = false;
    if (closeF < peak * (1 - trail)) {
      exitNow = true;
    } else if (unreal < -HARD_STOP) {
      exitNow = true;
    } else if (m48 !== null && m48 < MOM_EXIT48 && step < MOM_EXIT_UNTIL) {
      exitNow = true;
    } else if (
      top48 !== null &&
      top48 !== asset &&
      rank48.has(asset) &&
      (rank48.get(top48) as number) > (rank48.get(asset) as number) + ROT_MARGIN &&
      (rank48.get(asset) as number) < ROT_MY_MAX &&
      step < ROT_UNTIL
    ) {
      exitNow = true;
      rotate = true;
    }
    if (exitNow) {
      if (unreal < 0) fails += 1;
      coolUntil = step + (rotate ? ROT_COOL : COOL);
      s.banked = false;
      return sellAll(s, t, E);
    }

    if (s.stage === 2 && unreal >= ADD_ON_UNREAL && freshHigh(xs, FRESH_SHORT) && step < NO_ENTRY_AFTER) {
      s.stage = 3;
      return buy(s, t, ADD_ON_PCT, E);
    }
    return { action: "hold" };
  }

  // ---- flat: entries ----------------------------------------------------

  if (trades === 0 && !guaranteeDone && step >= GUARANTEE_STEP && asset === "ETH") {
    guaranteeDone = true;
    guaranteeSellStep = step + GUARANTEE_HOLD_STEPS;
    return buy(s, t, GUARANTEE_PCT, E);
  }
  if (step < coolUntil || step < lockedUntil) return { action: "hold" };

  if (basketSecond === asset && s.qty === 0n && s.pending === undefined) {
    basketSecond = null;
    s.stage = 2;
    return buy(s, t, B2_PCT2, E);
  }

  for (const other of assets.values()) {
    if (other.qty > 0n) return { action: "hold" };
  }
  if (step >= NO_ENTRY_AFTER) return { action: "hold" };
  if (m16 !== null && m16 < FAST_GATE) return { action: "hold" };

  let gateMult = step >= LATE_STEP ? LATE_MULT : 1.0;
  gateMult *= Math.min(FAIL_CAP, 1.0 + FAIL_STEP * fails);
  const exceptional = m96 !== null && m96 >= EXCEPTIONAL_M96;
  if (entries >= MAX_ENTRIES && !exceptional) return { action: "hold" };

  // Tier B: selective leader entry. A failed inner check falls
  // through to the basket tier instead of blocking it.
  if (m96 !== null && asset === top96 && m96 >= GATE96 * gateMult) {
    let ok = true;
    if (basket96 === null || m96 - basket96 < SPREAD) ok = false;
    if (ok) {
      const zActive = basket96 === null || basket96 < RS_B96;
      if (zActive) {
        const sigma = volatility(xs, WIN_LONG);
        if (sigma === null || sigma <= 0) {
          ok = false;
        } else {
          const z = m96 / (sigma * Math.sqrt(WIN_LONG));
          if (z < Z_GATE * gateMult) ok = false;
        }
      }
    }
    if (ok && xs.length > FRESH_LONG && closeF < priorHigh(xs, FRESH_LONG)) ok = false;
    if (ok && s.exitPeak !== undefined && closeF < s.exitPeak && m96 < EXIT_PEAK_M96) ok = false;
    if (ok) {
      s.stage = 2;
      return buy(s, t, DIRECT_PCT, E);
    }
  }

  // Basket tier: two leaders trending together, split position.
  if (m96 !== null && asset === top96 && m96 >= B2_M96 * gateMult) {
    const others: string[] = [];
    for (const [name, v] of rank96) {
      if (name !== asset && v >= B2_SECOND) others.push(name);
    }
    if (others.length > 0 && freshHigh(xs, FRESH_LONG)) {
      let second = others[0];
      for (const name of others) {
        if ((rank96.get(name) as number) > (rank96.get(second) as number)) second = name;
      }
      s.stage = 2;
      basketSecond = second;
      return buy(s, t, B2_PCT1, E);
    }
    return { action: "hold" };
  }

  return { action: "hold" };
}

// ---- stdin/stdout line protocol ------------------------------------------

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  if (line.trim() === "") return;
  let answer: Decision = { action: "hold" };
  try {
    const msg = JSON.parse(line) as {
      asset?: unknown;
      t?: unknown;
      open?: unknown;
      close?: unknown;
    };
    // Guard: a malformed line (missing or mistyped required fields)
    // is answered with a hold instead of reaching the strategy.
    const valid =
      typeof msg === "object" &&
      msg !== null &&
      typeof msg.asset === "string" &&
      msg.asset.length > 0 &&
      typeof msg.t === "number" &&
      Number.isFinite(msg.t) &&
      typeof msg.open === "string" &&
      /^[0-9]+$/.test(msg.open) &&
      typeof msg.close === "string" &&
      /^[0-9]+$/.test(msg.close);
    if (valid) {
      answer = decide(
        msg.asset as string,
        msg.t as number,
        BigInt(msg.open as string),
        BigInt(msg.close as string),
      );
    }
  } catch {
    answer = { action: "hold" };
  }
  process.stdout.write(JSON.stringify(answer) + "\n");
});
