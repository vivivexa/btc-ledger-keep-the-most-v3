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
const STEP_MS = 900_000; // 15 minutes
const ASSET_ORDER = ["ETH", "SOL", "RAY"];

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
    const q = ((spend * 9970n) / 10000n) * P / open;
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
    cash += (valueOf(amount, open) * 9970n) / 10000n;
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
  if (pct < 20) return { action: "hold" };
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

  if (step >= lockedUntil && eqPeak > 1.05 && eq < eqPeak * 0.99) {
    lockedUntil = step + 20;
    eqPeak = eq;
    if (held) return sellAll(s, t, E);
  }
  if (held && step < lockedUntil) return sellAll(s, t, E);

  const xs = s.closes;
  const m96 = momentum(xs, 96);
  const m48 = momentum(xs, 48);
  const m32 = momentum(xs, 32);
  const m16 = momentum(xs, 16);
  const rank48 = rankBy(48);
  const rank96 = rankBy(96);
  const top48 = argmax(rank48);
  const top96 = argmax(rank96);
  const basket96 = basketMomentum96(rank96);

  if (held) {
    const unreal = s.entryPx !== undefined ? closeF / s.entryPx - 1.0 : 0.0;
    const peak = s.peakPx !== undefined ? s.peakPx : closeF;

    if (s.stage === 1) {
      // probe / guarantee position: tight stop, scale on strength
      if (unreal < -0.02 || (m32 !== null && m32 < -0.02)) {
        fails += 1;
        coolUntil = step + 6;
        return sellAll(s, t, E);
      }
      if (unreal >= 0.01 && freshHigh(xs, 24) && step < 278) {
        s.stage = 2;
        return buy(s, t, 55, E);
      }
      return { action: "hold" };
    }

    // late-window bank: keep a good result instead of risking it
    if (step >= 240 && eq >= 1.04) {
      lockedUntil = 999;
      return sellAll(s, t, E);
    }

    // bank half the position once at +5%
    if (!s.banked && unreal >= 0.05) {
      s.banked = true;
      const posFrac = E > 0n ? Number(valueOf(s.qty, s.latest)) / Number(E) : 0;
      const pct = Math.trunc(100 * posFrac * 0.5);
      if (pct >= 20) return sellPct(s, t, pct, E);
      return { action: "hold" };
    }

    let trail = 0.09;
    if (unreal > 0.06) trail = Math.max(0.03, 0.09 - 0.6 * (unreal - 0.06));
    if (s.banked) trail = Math.min(trail, 0.035);

    let exitNow = false;
    let rotate = false;
    if (closeF < peak * (1 - trail)) {
      exitNow = true;
    } else if (unreal < -0.025) {
      exitNow = true;
    } else if (m48 !== null && m48 < -0.015 && step < 272) {
      exitNow = true;
    } else if (
      top48 !== null &&
      top48 !== asset &&
      rank48.has(asset) &&
      (rank48.get(top48) as number) > (rank48.get(asset) as number) + 0.03 &&
      (rank48.get(asset) as number) < 0.01 &&
      step < 250
    ) {
      exitNow = true;
      rotate = true;
    }
    if (exitNow) {
      if (unreal < 0) fails += 1;
      coolUntil = step + (rotate ? 2 : 6);
      s.banked = false;
      return sellAll(s, t, E);
    }

    if (s.stage === 2 && unreal >= 0.04 && freshHigh(xs, 24) && step < 278) {
      s.stage = 3;
      return buy(s, t, 25, E);
    }
    return { action: "hold" };
  }

  // ---- flat: entries ----------------------------------------------------

  if (trades === 0 && !guaranteeDone && step >= 250 && asset === "ETH") {
    guaranteeDone = true;
    guaranteeSellStep = step + 2;
    return buy(s, t, 20, E);
  }
  if (step < coolUntil || step < lockedUntil) return { action: "hold" };

  if (basketSecond === asset && s.qty === 0n && s.pending === undefined) {
    basketSecond = null;
    s.stage = 2;
    return buy(s, t, 35, E);
  }

  for (const other of assets.values()) {
    if (other.qty > 0n) return { action: "hold" };
  }
  if (step >= 278) return { action: "hold" };
  if (m16 !== null && m16 < -0.002) return { action: "hold" };

  let gateMult = step >= 260 ? 1.3 : 1.0;
  gateMult *= Math.min(3.0, 1.0 + 0.6 * fails);
  const exceptional = m96 !== null && m96 >= 0.08;
  if (entries >= 3 && !exceptional) return { action: "hold" };

  // Tier B: selective leader entry. A failed inner check falls
  // through to the basket tier instead of blocking it.
  if (m96 !== null && asset === top96 && m96 >= 0.04 * gateMult) {
    let ok = true;
    if (basket96 === null || m96 - basket96 < 0.03) ok = false;
    if (ok) {
      const zActive = basket96 === null || basket96 < 0.02;
      if (zActive) {
        const sigma = volatility(xs, 96);
        if (sigma === null || sigma <= 0) {
          ok = false;
        } else {
          const z = m96 / (sigma * Math.sqrt(96));
          if (z < 2.0 * gateMult) ok = false;
        }
      }
    }
    if (ok && xs.length > 48 && closeF < priorHigh(xs, 48)) ok = false;
    if (ok && s.exitPeak !== undefined && closeF < s.exitPeak && m96 < 0.05) ok = false;
    if (ok) {
      s.stage = 2;
      return buy(s, t, 88, E);
    }
  }

  // Basket tier: two leaders trending together, split position.
  if (m96 !== null && asset === top96 && m96 >= 0.04 * gateMult) {
    const others: string[] = [];
    for (const [name, v] of rank96) {
      if (name !== asset && v >= 0.035) others.push(name);
    }
    if (others.length > 0 && freshHigh(xs, 48)) {
      let second = others[0];
      for (const name of others) {
        if ((rank96.get(name) as number) > (rank96.get(second) as number)) second = name;
      }
      s.stage = 2;
      basketSecond = second;
      return buy(s, t, 55, E);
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
      asset: string;
      t: number;
      open: string;
      close: string;
    };
    answer = decide(msg.asset, msg.t, BigInt(msg.open), BigInt(msg.close));
  } catch {
    answer = { action: "hold" };
  }
  process.stdout.write(JSON.stringify(answer) + "\n");
});
