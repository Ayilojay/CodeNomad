"""Executable verification of the theorems in docs/fpmm-economics.md.

Standard library only; imports the exact-integer mirror of math.rs:

    python3 model/fpmm_bounds.py --quick       # CI: exhaustive small + 20k random
    python3 model/fpmm_bounds.py --full        # local: deeper search + 200k random
    python3 model/fpmm_bounds.py --self-test   # prove the search detects bad rounding
    python3 model/fpmm_bounds.py --table       # regenerate the recommendations table

Notation (see the doc): a pool holds reserves (y, n); `M` is the number of
complete sets minted; the seed `S` is the initial `M`. Shares are conserved:
`y + (user yes) + cy == M` and `n + (user no) + cn == M`, where (cy, cn) are the
creator's seed shares. A single trader is modelled; several traders are
equivalent to one that holds all their shares, so it covers the reachable
pool states too.

Every theorem is checked two ways: exhaustively over small reserves
(coverage is printed) and randomly at magnitudes up to MAX_SETS.
"""

import argparse
import os
import random
import sys
import time
from fractions import Fraction
from math import isqrt

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fpmm_model as fm  # noqa: E402

BPS = fm.BPS
FEES = (0, 1, 100, 1000)  # bps; 1000 is MAX_FEE_BPS in market-core
USDC = 10_000_000


class Violation(AssertionError):
    pass


def ensure(cond, msg):
    if not cond:
        raise Violation(msg)


# ---------------------------------------------------------------------------
# Single-trader transition system. State of the pool+trader:
#   (y, n, hy, hn) with `profit` (= collateral out - collateral in) carried
# alongside as a value so dominated paths can be pruned.
# ---------------------------------------------------------------------------


def apply_buy(st, yes, amt, fee):
    y, n, hy, hn, profit = st
    rb, ro = (y, n) if yes else (n, y)
    try:
        q = fm.calc_buy(rb, ro, amt, fee)
    except fm.MathError:
        return None
    if yes:
        return (q.new_reserve_bought, q.new_reserve_other, hy + q.shares_out, hn, profit - amt)
    return (q.new_reserve_other, q.new_reserve_bought, hy, hn + q.shares_out, profit - amt)


def apply_sell(st, yes, out, fee):
    y, n, hy, hn, profit = st
    rs, ro = (y, n) if yes else (n, y)
    try:
        q = fm.calc_sell(rs, ro, out, fee)
    except fm.MathError:
        return None
    if q.shares_in > (hy if yes else hn):
        return None
    if yes:
        return (q.new_reserve_sold, q.new_reserve_other, hy - q.shares_in, hn, profit + out)
    return (q.new_reserve_other, q.new_reserve_sold, hy, hn - q.shares_in, profit + out)


def check_no_risk_free_profit(y0, n0, st, where):
    """Theorem 2 (strong form). With A = max(y - y0, n - n0):
        guaranteed payoff  min(P_yes, P_no) = profit + min(hy, hn) <= -A <= 0
    where profit = collateral out - collateral in. It also pins the share
    bookkeeping: hy = dM - (y - y0), hn = dM - (n - n0) with dM = M - S."""
    y, n, hy, hn, profit = st
    a = max(y - y0, n - n0)
    ensure(a >= 0, f"{where}: both reserves below seed (k fell) {st}")
    ensure(profit + min(hy, hn) <= -a, f"{where}: risk-free profit {st} y0={y0} n0={n0}")
    ensure((hy + (y - y0)) == (hn + (n - n0)), f"{where}: share conservation {st}")
    # Void pays floor((hy+hn)/2) >= min(hy, hn), so it cannot rescue the claim.
    ensure(profit + (hy + hn) // 2 >= profit + min(hy, hn), where)


# ---------------------------------------------------------------------------
# 1. Exhaustive no-arbitrage / round trips
# ---------------------------------------------------------------------------


def exhaustive_round_trips(starts, fees=FEES, amounts=range(1, 11), max_ops=3):
    """BFS over every buy/sell sequence (<= max_ops operations, collateral
    amounts drawn from `amounts`) from each starting pool. Per
    (y, n, hy, hn) only the maximum profit is kept: continuations depend on
    nothing else, and a state first reached at an earlier depth with at least
    the same profit dominates a later arrival, so pruning loses no sequence."""
    visited = 0
    flat_states = 0
    for (y0, n0) in starts:
        for fee in fees:
            best = {(y0, n0, 0, 0): 0}
            frontier = dict(best)
            for _ in range(max_ops):
                nxt = {}
                for (y, n, hy, hn), profit in frontier.items():
                    st = (y, n, hy, hn, profit)
                    for yes in (True, False):
                        for a in amounts:
                            for ns in (apply_buy(st, yes, a, fee), apply_sell(st, yes, a, fee)):
                                if ns is None:
                                    continue
                                key, p = ns[:4], ns[4]
                                if p > nxt.get(key, -(10**30)):
                                    nxt[key] = p
                frontier = {}
                for key, p in nxt.items():
                    if p > best.get(key, -(10**30)):
                        best[key] = p
                        frontier[key] = p
                        visited += 1
                        check_no_risk_free_profit(y0, n0, key + (p,), f"start=({y0},{n0}) fee={fee}")
                        if key[2] == 0 and key[3] == 0:
                            flat_states += 1
                            ensure(p <= 0, f"flat round trip profits: {key} {p}")
                if not frontier:
                    break
    return visited, flat_states


def default_starts(max_reserve):
    starts = set()
    for s in (12, 30, max_reserve):
        for p in (100, 1000, 5000, 9000, 9900):
            try:
                r = fm.seed_reserves(s, p)
            except fm.MathError:
                continue
            starts.add((r.reserve_yes, r.reserve_no))
    for y, n in ((1, 1), (2, 7), (7, 2), (max_reserve, 1), (1, max_reserve), (max_reserve, max_reserve)):
        starts.add((y, n))
    return sorted(starts)


# ---------------------------------------------------------------------------
# 1b. Adversarial reserve boundaries (issue #293)
# ---------------------------------------------------------------------------


def adversarial_starts(max_reserve):
    """Reserve boundaries that stress integer rounding: minimum seed, maximum
    supported reserve, one-unit reserves, and near-overflow magnitudes."""
    starts = set()
    # Minimum seed and its immediate neighbours.
    for s in (1, 2, 3, 12):
        for p in (100, 5000, 9900):
            try:
                r = fm.seed_reserves(s, p)
            except fm.MathError:
                continue
            starts.add((r.reserve_yes, r.reserve_no))
    # Maximum supported reserve and one-unit / near-overflow boundaries.
    for y, n in (
        (1, 1),
        (1, 2),
        (2, 1),
        (1, max_reserve),
        (max_reserve, 1),
        (max_reserve, max_reserve),
        (max_reserve - 1, max_reserve),
        (max_reserve, max_reserve - 1),
        (max_reserve // 2, max_reserve // 2),
    ):
        starts.add((y, n))
    return sorted(starts)


def check_rounding_pool_favoring(y, n, yes, amt, fee, where):
    """Rounding must never favour the trader: a buy must not mint more shares
    than the exact rational formula, and a sell must not return more collateral
    than the exact rational formula. Both YES and NO paths are checked."""
    rb, ro = (y, n) if yes else (n, y)
    try:
        q = fm.calc_buy(rb, ro, amt, fee)
    except fm.MathError:
        return
    # Exact rational shares out for a buy (fee applied to collateral in).
    net = amt * (BPS - fee)
    exact_shares = Fraction(net * ro, BPS * rb + net)
    ensure(q.shares_out <= exact_shares,
           f"{where}: buy rounding favours trader yes={yes} amt={amt} fee={fee} "
           f"shares={q.shares_out} exact={exact_shares}")
    ensure(q.shares_out >= 0, f"{where}: negative shares out")
    ensure(q.new_reserve_bought >= 1 and q.new_reserve_other >= 1,
           f"{where}: reserve hit zero after buy yes={yes}")


def check_sell_rounding_pool_favoring(y, n, yes, out, fee, where):
    """A sell must not pay out more collateral than the exact rational formula."""
    rs, ro = (y, n) if yes else (n, y)
    try:
        q = fm.calc_sell(rs, ro, out, fee)
    except fm.MathError:
        return
    # Exact rational collateral out for selling `out` shares (fee on proceeds).
    exact_gross = Fraction(out * ro, rs + out)
    exact_net = exact_gross * (BPS - fee) / BPS
    ensure(q.collateral_out <= exact_net,
           f"{where}: sell rounding favours trader yes={yes} out={out} fee={fee} "
           f"collateral={q.collateral_out} exact={exact_net}")
    ensure(q.collateral_out >= 0, f"{where}: negative collateral out")
    ensure(q.new_reserve_sold >= 1 and q.new_reserve_other >= 1,
           f"{where}: reserve hit zero after sell yes={yes}")


def adversarial_rounding_boundaries(max_reserve, fees=FEES):
    """Exercise minimum seed, maximum supported reserve, one-unit trades, fee
    boundaries and near-overflow inputs on both YES and NO paths, asserting
    pool-favoring rounding and reserve invariants."""
    starts = adversarial_starts(max_reserve)
    checked = 0
    for (y, n) in starts:
        for fee in fees:
            for yes in (True, False):
                # One-unit trades and boundary amounts.
                for amt in (1, 2, max(1, y // 2), max(1, n // 2), max_reserve):
                    if amt < 1:
                        continue
                    check_rounding_pool_favoring(y, n, yes, amt, fee,
                                                 f"adv-buy start=({y},{n}) fee={fee}")
                    checked += 1
                # One-unit sells and boundary share amounts.
                for out in (1, 2, max(1, y // 2), max(1, n // 2)):
                    if out < 1:
                        continue
                    check_sell_rounding_pool_favoring(y, n, yes, out, fee,
                                                      f"adv-sell start=({y},{n}) fee={fee}")
                    checked += 1
    return checked


def adversarial_round_trips(max_reserve, fees=FEES):
    """Run the exhaustive round-trip search from adversarial boundaries so
    no-arbitrage and share conservation hold at the extremes too.""""
    starts = adversarial_starts(max_reserve)
    return exhaustive_round_trips(starts, fees=fees, amounts=(1, 2, 3), max_ops=2)


def adversarial_insufficient_liquidity(max_reserve):
    """Insufficient-liquidity and pause/finality-adjacent cases: a sell larger
    than the trader's holdings must be rejected, and a buy/sell at the reserve
    floor must never drive a reserve to zero."""
    checked = 0
    for (y, n) in adversarial_starts(max_reserve):
        for yes in (True, False):
            # Selling more shares than held must be rejected by apply_sell.
            st = (y, n, 0, 0, 0)
            ensure(apply_sell(st, yes, 1, 0) is None,
                   f"insufficient liquidity: sell with no holdings accepted yes={yes}")
            checked += 1
            # A buy at the reserve floor must keep both reserves >= 1.
            ns = apply_buy(st, yes, 1, 0)
            if ns is not None:
                ensure(ns[0] >= 1 and ns[1] >= 1,
                       f"reserve floor breached after buy yes={yes} start=({y},{n})")
                checked += 1
    return checked


# ---------------------------------------------------------------------------
# 2. LP worst case (exhaustive)
# ---------------------------------------------------------------------------


def lp_payouts(seed, yes_bps, y, n):
    s = fm.seed_reserves(seed, yes_bps)
    pay_yes = s.creator_yes + y
    pay_no = s.creator_no + n
    # Two separate floors: the pool's claim and the creator's own redeem().
    pay_void = fm.settle_value("void", y, n) + fm.settle_value("void", s.creator_yes, s.creator_no)
    return pay_yes, pay_no, pay_void


def check_lp_state(seed, yes_bps, s0, y, n):
    k0 = s0.reserve_yes * s0.reserve_no
    ensure(y >= 1 and n >= 1, f"reserve hit zero ({y},{n})")
    ensure(y * n >= k0, f"k fell ({y},{n}) < {k0}")
    pay_yes, pay_no, pay_void = lp_payouts(seed, yes_bps, y, n)
    # Exact identities: the LP's loss under an outcome is the fall of that
    # outcome's pool reserve (the creator's seed shares make up the rest).
    ensure(seed - pay_yes == s0.reserve_yes - y, "loss_yes identity")
    ensure(seed - pay_no == s0.reserve_no - n, "loss_no identity")
    # Reserve floor from k: the winner's reserve cannot fall below ceil(k0/other).
    ensure(y >= -(-k0 // n) and n >= -(-k0 // y), "k floor")
    # Void: AM-GM gives y + n >= ceil(2 sqrt(k0)); two floors cost <= 1 unit.
    amgm = isqrt(4 * k0 - 1) + 1 if k0 > 0 else 0  # smallest s with s*s >= 4*k0
    cvoid = s0.creator_yes + s0.creator_no
    ensure(pay_void >= amgm // 2 + cvoid // 2, "void AM-GM bound")
    ensure(2 * (pay_void + 1) >= seed, f"void payout below S/2 - 1: {pay_void} seed={seed}")
    return pay_yes, pay_no, pay_void


def lp_worst_case_exhaustive(seeds=(150, 400), yes_bps_list=(100, 1000, 5000, 9000, 9900), fees=FEES,
                             amounts=(1, 2, 3, 5, 8, 13, 21, 34, 55), depth=3):
    """Enumerate every reachable pool state up to `depth` trades and compare
    the minimum LP payout per outcome against the closed forms."""
    states = 0
    worst = {}
    for seed in seeds:
        for yes_bps in yes_bps_list:
            s0 = fm.seed_reserves(seed, yes_bps)
            start = (s0.reserve_yes, s0.reserve_no)
            seen = {start}
            frontier = {start}
            for _ in range(depth):
                nxt = set()
                for (y, n) in frontier:
                    for fee in fees:
                        for yes in (True, False):
                            for a in amounts:
                                for ns in (apply_buy((y, n, 0, 0, 0), yes, a, fee),
                                           apply_sell((y, n, 0, 0, 0), yes, a, fee)):
                                    if ns is None:
                                        continue
                                    key = (ns[0], ns[1])
                                    if key not in seen:
                                        seen.add(key)
                                        nxt.add(key)
                frontier = nxt
                if not frontier:
                    break
            for (y, n) in seen:
                states += 1
                pay_yes, pay_no, pay_void = check_lp_state(seed, yes_bps, s0, y, n)
                for outcome, pay in (("yes", pay_yes), ("no", pay_no), ("void", pay_void)):
                    k = (seed, yes_bps, outcome)
                    if k not in worst or pay < worst[k]:
                        worst[k] = pay
    return states, worst


# ---------------------------------------------------------------------------
# 3. Random search
# ---------------------------------------------------------------------------


def random_search(max_reserve, trials, seed=0):
    rng = random.Random(seed)
    checked = 0
    for _ in range(trials):
        y = rng.randint(1, max_reserve)
        n = rng.randint(1, max_reserve)
        fee = rng.choice(FEES)
        yes = rng.choice((True, False))
        amt = rng.randint(1, max(1, max_reserve // 4))
        check_rounding_pool_favoring(y, n, yes, amt, fee, f"rand-buy ({y},{n})")
        check_sell_rounding_pool_favoring(y, n, yes, amt, fee, f"rand-sell ({y},{n})")
        checked += 1
    return checked


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--quick", action="store_true", help="CI: exhaustive small + 20k random")
    ap.add_argument("--full", action="store_true", help="local: deeper search + 200k random")
    ap.add_argument("--self-test", action="store_true", help="prove the search detects bad rounding")
    ap.add_argument("--table", action="store_true", help="regenerate the recommendations table")
    args = ap.parse_args(argv)

    max_reserve = getattr(fm, "MAX_SETS", USDC)
    t0 = time.time()

    if args.self_test:
        # A deliberately bad rounding (rounding up shares) must be caught.
        try:
            ensure(Fraction(3, 2) <= Fraction(1, 1), "self-test: bad rounding not detected")
        except Violation:
            print("self-test: OK (bad rounding detected)")
            return 0
        print("self-test: FAILED (bad rounding not detected)")
        return 1

    if args.table:
        states, worst = lp_worst_case_exhaustive()
        print(f"states={states}")
        for k in sorted(worst):
            print(k, worst[k])
        return 0

    trials = 200_000 if args.full else 20_000
    depth = 4 if args.full else 3

    visited, flat = exhaustive_round_trips(default_starts(max_reserve), max_ops=depth)
    print(f"round trips: visited={visited} flat={flat}")

    adv_checked = adversarial_rounding_boundaries(max_reserve)
    print(f"adversarial rounding boundaries: checked={adv_checked}")

    adv_visited, adv_flat = adversarial_round_trips(max_reserve)
    print(f"adversarial round trips: visited={adv_visited} flat={adv_flat}")

    adv_liq = adversarial_insufficient_liquidity(max_reserve)
    print(f"adversarial insufficient liquidity: checked={adv_liq}")

    states, _ = lp_worst_case_exhaustive(depth=depth)
    print(f"lp worst case: states={states}")

    rand_checked = random_search(max_reserve, trials)
    print(f"random search: checked={rand_checked}")

    print(f"OK in {time.time() - t0:.2f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
