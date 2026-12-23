#!/usr/bin/env python3
"""
Alpha Radar — Independent Trend Quality Score Engine (0 - 100) & Lifecycle Classifier.
Independent of RS Ranking; explicitly parameterized via config/trend_score_config.json.
Sudden volume strictly uses RS Scanner's definition: current_volume / previous_bar_volume.
"""
from __future__ import annotations

import math
from statistics import mean, pstdev
from typing import Any


def compute_sma(values: list[float], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    if period <= 0 or len(values) < period:
        return out
    running = 0.0
    for i, v in enumerate(values):
        running += v
        if i >= period:
            running -= values[i - period]
        if i >= period - 1:
            out[i] = running / period
    return out


def compute_atr(candles: list[list[Any]], period: int = 14) -> list[float | None]:
    """candles format: [date_or_ts, open, high, low, close, volume]"""
    n = len(candles)
    trs: list[float] = []
    for i in range(n):
        h, l, c = float(candles[i][2]), float(candles[i][3]), float(candles[i][4])
        if i == 0:
            trs.append(max(h - l, 1e-9))
        else:
            pc = float(candles[i - 1][4])
            trs.append(max(h - l, abs(h - pc), abs(l - pc), 1e-9))
    return compute_sma(trs, period)


def compute_sudden_volume(candles: list[list[Any]], mult1: float = 2.5, mult2: float = 5.0) -> list[dict[str, Any]]:
    """STRICT RS Scanner rule: current bar volume / immediately preceding bar volume."""
    out: list[dict[str, Any]] = []
    for i, bar in enumerate(candles):
        vol = float(bar[5] or 0.0)
        if i == 0:
            out.append({"level": 0, "ratio": 0.0})
            continue
        prev_vol = float(candles[i - 1][5] or 0.0)
        if prev_vol <= 0:
            out.append({"level": 0, "ratio": 0.0})
            continue
        ratio = vol / prev_vol
        level = 2 if ratio >= mult2 else 1 if ratio >= mult1 else 0
        out.append({"level": level, "ratio": round(ratio, 2)})
    return out


def evaluate_trend_quality(
    d1_candles: list[list[Any]],
    h1_candles: list[list[Any]] | None,
    cfg: dict[str, Any],
    end_idx: int | None = None,
) -> dict[str, Any]:
    """
    Scores a symbol's trend quality up to `end_idx` (inclusive, zero look-ahead).
    Returns total score (0-100), 7 component subscores, diagnostic metrics, and 6-stage classification.
    """
    w = cfg["weights"]
    params = cfg["parameters"]
    sv_cfg = cfg["sudden_volume"]
    st_cfg = cfg["stage_thresholds"]
    p1, p2, p3 = cfg.get("ma_periods", [30, 45, 60])

    bars = d1_candles if end_idx is None else d1_candles[: end_idx + 1]
    min_bars = int(params.get("min_bars_daily", 75))
    if len(bars) < min_bars:
        return {
            "score": 0.0,
            "stage": "資料不足",
            "eligible": False,
            "breakdown": {},
            "metrics": {"bars_count": len(bars)},
        }

    closes = [float(b[4]) for b in bars]
    highs = [float(b[2]) for b in bars]
    lows = [float(b[3]) for b in bars]
    opens = [float(b[1]) for b in bars]
    vols = [float(b[5] or 0.0) for b in bars]

    ma30 = compute_sma(closes, p1)
    ma45 = compute_sma(closes, p2)
    ma60 = compute_sma(closes, p3)
    atr = compute_atr(bars, int(params.get("atr_period", 14)))
    sv_flags = compute_sudden_volume(bars, float(sv_cfg["level_1_mult"]), float(sv_cfg["level_2_mult"]))

    i = len(bars) - 1
    c_now = closes[i]
    m30, m45, m60 = ma30[i], ma45[i], ma60[i]
    atr_now = atr[i] or max(c_now * 0.02, 1e-6)
    if m30 is None or m45 is None or m60 is None or c_now <= 0:
        return {"score": 0.0, "stage": "資料不足", "eligible": False, "breakdown": {}, "metrics": {}}

    # 1. MA30 > MA45 > MA60 (15 pts)
    ma_order_full = (m30 > m45 > m60)
    if ma_order_full:
        s_order = float(w["ma_order"])
    elif m30 > m45 and c_now > m60:
        s_order = float(w["ma_order"]) * 0.55
    elif c_now > m30 and m30 > m60:
        s_order = float(w["ma_order"]) * 0.35
    else:
        s_order = 0.0

    # 2. All 3 MAs synchronously rising (15 pts)
    lb = min(int(params.get("slope_lookback_bars", 10)), i - p3)
    lb = max(lb, 3)
    slope30 = ((m30 / ma30[i - lb]) - 1.0) * 100.0 if ma30[i - lb] else 0.0
    slope45 = ((m45 / ma45[i - lb]) - 1.0) * 100.0 if ma45[i - lb] else 0.0
    slope60 = ((m60 / ma60[i - lb]) - 1.0) * 100.0 if ma60[i - lb] else 0.0
    rising_cnt = sum(1 for sl in (slope30, slope45, slope60) if sl > 0.15)
    # Check smoothness (fraction of recent bars where MA30 ticked upward)
    up_ticks = sum(1 for k in range(i - lb + 1, i + 1) if ma30[k] and ma30[k - 1] and ma30[k] >= ma30[k - 1])
    smooth_ratio = up_ticks / lb
    if rising_cnt == 3:
        s_rising = float(w["ma_rising"]) * (0.7 + 0.3 * smooth_ratio)
    elif rising_cnt == 2:
        s_rising = float(w["ma_rising"]) * 0.55 * (0.7 + 0.3 * smooth_ratio)
    elif rising_cnt == 1:
        s_rising = float(w["ma_rising"]) * 0.2
    else:
        s_rising = 0.0

    # 3. Stable & near-equidistant MA spacing (20 pts)
    gap1 = m30 - m45
    gap2 = m45 - m60
    gap1_atr = gap1 / atr_now if atr_now > 0 else 0.0
    gap2_atr = gap2 / atr_now if atr_now > 0 else 0.0
    gap_ratio = (gap1 / gap2) if (gap1 > 0 and gap2 > 0) else 0.0

    sp_lb = min(int(params.get("spacing_lookback_bars", 15)), i - p3)
    total_gaps: list[float] = []
    for k in range(i - sp_lb + 1, i + 1):
        if ma30[k] is not None and ma60[k] is not None and ma60[k] > 0:
            total_gaps.append((ma30[k] - ma60[k]) / ma60[k])
    gap_cv = (pstdev(total_gaps) / abs(mean(total_gaps))) if (len(total_gaps) >= 5 and abs(mean(total_gaps)) > 1e-6) else 1.5

    if gap1 > 0 and gap2 > 0:
        # Ideal gap_ratio near 1.0 (0.6..1.65)
        dist_from_one = abs(math.log(max(gap_ratio, 0.1)))
        equidist_factor = max(0.0, 1.0 - dist_from_one / 0.85)
        # Ideal ATR spacing: not tangled (<0.15 ATR) and not extreme (>3.5 ATR)
        avg_gap_atr = (gap1_atr + gap2_atr) / 2.0
        if 0.25 <= avg_gap_atr <= 2.2:
            atr_factor = 1.0
        elif avg_gap_atr < 0.25:
            atr_factor = max(0.2, avg_gap_atr / 0.25)
        else:
            atr_factor = max(0.45, 1.0 - (avg_gap_atr - 2.2) / 4.0)
        # Spacing regularity (CV <= 0.45 is steady fan expansion)
        cv_factor = max(0.2, min(1.0, 1.15 - gap_cv * 0.9))
        s_spacing = float(w["ma_spacing_equidistant"]) * (0.45 * equidist_factor + 0.30 * atr_factor + 0.25 * cv_factor)
    else:
        s_spacing = 0.0

    # 4. Price stair-step advance along MAs (20 pts)
    win = 20
    recent_c = closes[i - win + 1 : i + 1]
    recent_m30 = [ma30[k] for k in range(i - win + 1, i + 1)]
    above_ma30_pct = sum(1 for c, m in zip(recent_c, recent_m30) if m and c >= m) / win
    dist_ma30_pct = ((c_now / m30) - 1.0) * 100.0
    # Higher highs / higher lows progression over 3 sub-windows of 7 bars
    w_highs = [max(highs[i - 20 : i - 13]), max(highs[i - 13 : i - 6]), max(highs[i - 6 : i + 1])]
    w_lows = [min(lows[i - 20 : i - 13]), min(lows[i - 13 : i - 6]), min(lows[i - 6 : i + 1])]
    hh_score = (0.5 if w_highs[1] >= w_highs[0] * 0.99 else 0.0) + (0.5 if w_highs[2] >= w_highs[1] * 0.99 else 0.0)
    hl_score = (0.5 if w_lows[1] >= w_lows[0] * 0.99 else 0.0) + (0.5 if w_lows[2] >= w_lows[1] * 0.99 else 0.0)
    # Healthy extension score: best when 1%..18% above MA30, gently penalized if too far extended or below MA30
    if 0.5 <= dist_ma30_pct <= float(params.get("ideal_extension_above_ma30_max_pct", 18.0)):
        ext_score = 1.0
    elif dist_ma30_pct > 18.0:
        ext_score = max(0.55, 1.0 - (dist_ma30_pct - 18.0) / 55.0)
    elif -2.0 <= dist_ma30_pct < 0.5:
        ext_score = 0.65
    else:
        ext_score = 0.15
    s_stair = float(w["price_stair_step"]) * (0.35 * above_ma30_pct + 0.35 * ((hh_score + hl_score) / 2.0) + 0.30 * ext_score)

    # 5. Pullback depth & consolidation quality (15 pts)
    # Check max close dip below MA45 in last 20 bars + down-day volume contraction vs up-day volume
    min_vs_ma45 = min(((closes[k] / ma45[k]) - 1.0) * 100.0 for k in range(i - win + 1, i + 1) if ma45[k])
    max_pb_allowed = float(params.get("max_pullback_below_ma45_pct", 3.5))
    if min_vs_ma45 >= 0:
        pb_depth_score = 1.0
    elif min_vs_ma45 >= -max_pb_allowed:
        pb_depth_score = 0.72
    else:
        pb_depth_score = max(0.0, 0.5 + (min_vs_ma45 + max_pb_allowed) / 15.0)

    up_vols = [vols[k] for k in range(i - win + 1, i + 1) if closes[k] >= opens[k] and vols[k] > 0]
    dn_vols = [vols[k] for k in range(i - win + 1, i + 1) if closes[k] < opens[k] and vols[k] > 0]
    if up_vols and dn_vols:
        vol_dry_ratio = mean(dn_vols) / max(mean(up_vols), 1e-6)
        vol_dry_score = 1.0 if vol_dry_ratio <= 0.75 else 0.75 if vol_dry_ratio <= 0.95 else 0.45
    else:
        vol_dry_ratio = 1.0
        vol_dry_score = 0.65
    # Volatility contraction (recent 5-bar average range vs 20-bar range)
    rng_20 = mean((highs[k] - lows[k]) / max(closes[k], 1e-6) for k in range(i - win + 1, i + 1))
    rng_5 = mean((highs[k] - lows[k]) / max(closes[k], 1e-6) for k in range(i - 4, i + 1))
    vcp_score = 1.0 if rng_20 <= 0.065 else 0.75 if rng_20 <= 0.095 else 0.5
    s_pullback = float(w["pullback_and_consolidation"]) * (0.45 * pb_depth_score + 0.35 * vol_dry_score + 0.20 * vcp_score)

    # 6. Sudden volume at breakout/key level (10 pts) — STRICT vol / prev_vol
    sv_lb = int(sv_cfg.get("lookback_bars", 12))
    best_sv = {"level": 0, "ratio": 0.0, "date": None}
    for k in range(max(1, i - sv_lb + 1), i + 1):
        fl = sv_flags[k]
        if fl["level"] > 0 and closes[k] >= opens[k] and fl["ratio"] > best_sv["ratio"]:
            best_sv = {"level": fl["level"], "ratio": fl["ratio"], "date": str(bars[k][0])}
    if best_sv["level"] == 2:
        s_sv = float(w["breakout_sudden_volume"])
    elif best_sv["level"] == 1:
        s_sv = float(w["breakout_sudden_volume"]) * 0.8
    else:
        # Check any recent sudden vol even if neutral bar
        any_sv = max((sv_flags[k]["ratio"] for k in range(max(1, i - sv_lb + 1), i + 1)), default=0.0)
        s_sv = float(w["breakout_sudden_volume"]) * 0.35 if any_sv >= 2.0 else 0.0

    # 7. Dual-timeframe structural alignment (5 pts)
    h1_aligned = False
    h1_available = bool(h1_candles and len(h1_candles) >= int(params.get("min_bars_intraday", 65)))
    if h1_available and end_idx is None:
        h1_c = [float(b[4]) for b in h1_candles]
        h1_m30 = compute_sma(h1_c, p1)[-1]
        h1_m45 = compute_sma(h1_c, p2)[-1]
        h1_m60 = compute_sma(h1_c, p3)[-1]
        if h1_m30 and h1_m45 and h1_m60 and h1_m30 > h1_m45 > h1_m60 and h1_c[-1] >= h1_m45:
            h1_aligned = True
            s_dual = float(w["dual_tf_alignment"])
        elif h1_m30 and h1_m45 and h1_c[-1] >= h1_m30 and h1_m30 > h1_m45:
            s_dual = float(w["dual_tf_alignment"]) * 0.6
        else:
            s_dual = 0.0
    else:
        # When evaluating historical daily bar (where 1H doesn't span full year) or 1H missing, do not fabricate
        s_dual = 0.0

    total_score = round(s_order + s_rising + s_spacing + s_stair + s_pullback + s_sv + s_dual, 1)

    # 6-stage lifecycle classification
    # Check prior state 10 bars ago to detect 結構升級 (upgrade)
    prev_ordered = False
    if i >= p3 + 10 and ma30[i - 10] and ma45[i - 10] and ma60[i - 10]:
        prev_ordered = ma30[i - 10] > ma45[i - 10] > ma60[i - 10]

    if c_now < m60 or (m30 < m45 and c_now < m45):
        stage = "結構破壞"
    elif ma_order_full and dist_ma30_pct >= float(st_cfg.get("overextended_ma30_pct", 22.0)) and slope30 > 4.0:
        stage = "趨勢加速"
    elif ma_order_full and total_score >= float(st_cfg.get("preferred_trend_min_score", 70)) and 0.0 <= dist_ma30_pct <= float(st_cfg.get("pullback_zone_ma30_pct", 4.5)) and rng_5 <= rng_20 * 1.1:
        stage = "突破後回踩"
    elif ma_order_full and not prev_ordered and total_score >= 60:
        stage = "結構升級"
    elif ma_order_full and total_score >= float(st_cfg.get("preferred_trend_min_score", 70)):
        stage = "偏好走勢"
    elif total_score >= float(st_cfg.get("emerging_min_score", 52)):
        stage = "結構萌芽"
    else:
        stage = "一般整理"

    return {
        "score": total_score,
        "stage": stage,
        "eligible": True,
        "breakdown": {
            "ma_order": round(s_order, 1),
            "ma_rising": round(s_rising, 1),
            "ma_spacing_equidistant": round(s_spacing, 1),
            "price_stair_step": round(s_stair, 1),
            "pullback_and_consolidation": round(s_pullback, 1),
            "breakout_sudden_volume": round(s_sv, 1),
            "dual_tf_alignment": round(s_dual, 1),
        },
        "metrics": {
            "as_of": str(bars[i][0]),
            "close": round(c_now, 2),
            "sma30": round(m30, 2),
            "sma45": round(m45, 2),
            "sma60": round(m60, 2),
            "slope30_pct": round(slope30, 2),
            "slope45_pct": round(slope45, 2),
            "slope60_pct": round(slope60, 2),
            "gap1_atr": round(gap1_atr, 2),
            "gap2_atr": round(gap2_atr, 2),
            "gap_ratio": round(gap_ratio, 2),
            "gap_cv": round(gap_cv, 2),
            "dist_ma30_pct": round(dist_ma30_pct, 2),
            "vol_dry_ratio": round(vol_dry_ratio, 2),
            "recent_sudden_vol_ratio": best_sv["ratio"],
            "recent_sudden_vol_level": best_sv["level"],
            "recent_sudden_vol_date": best_sv["date"],
            "h1_available": h1_available,
            "h1_aligned": h1_aligned,
        },
    }


def backtest_first_discovery(
    d1_candles: list[list[Any]],
    cfg: dict[str, Any],
    bench_map: dict[str, float] | None = None,
    lookback_days: int = 90,
) -> dict[str, Any] | None:
    """
    Walk-forward zero-lookahead historical scan over the last `lookback_days` bars.
    Finds the FIRST bar where the symbol entered preferred/upgrade/emerging trend,
    records first sudden volume and any subsequent structure breakdown, and calculates
    exact forward 1/3/5/10/20d returns, MFE, MAE, and benchmark-relative 20d return.
    """
    n = len(d1_candles)
    min_bars = int(cfg["parameters"].get("min_bars_daily", 75))
    if n < min_bars + 5:
        return None

    start_i = max(min_bars, n - lookback_days)
    sv_flags = compute_sudden_volume(
        d1_candles,
        float(cfg["sudden_volume"]["level_1_mult"]),
        float(cfg["sudden_volume"]["level_2_mult"]),
    )

    first_pref_i: int | None = None
    first_upgrade_i: int | None = None
    first_sv_i: int | None = None
    breakdown_i: int | None = None

    for idx in range(start_i, n):
        res = evaluate_trend_quality(d1_candles, None, cfg, end_idx=idx)
        st = res["stage"]
        sc = res["score"]
        if first_upgrade_i is None and st == "結構升級":
            first_upgrade_i = idx
        if first_pref_i is None and (st in {"偏好走勢", "結構升級", "突破後回踩"} and sc >= 65.0):
            first_pref_i = idx
        if first_pref_i is not None and first_sv_i is None:
            if sv_flags[idx]["level"] > 0 and float(d1_candles[idx][4]) >= float(d1_candles[idx][1]):
                first_sv_i = idx
        if first_pref_i is not None and idx > first_pref_i and breakdown_i is None:
            if st == "結構破壞":
                breakdown_i = idx

    disc_i = first_pref_i if first_pref_i is not None else first_upgrade_i
    if disc_i is None:
        return None

    # Check if there was a sudden vol within 5 bars before disc_i too
    if first_sv_i is None:
        for k in range(max(1, disc_i - 5), min(n, disc_i + 1)):
            if sv_flags[k]["level"] > 0 and float(d1_candles[k][4]) >= float(d1_candles[k][1]):
                first_sv_i = k
                break

    entry_price = float(d1_candles[disc_i][4])
    disc_date = str(d1_candles[disc_i][0])

    def fwd_ret(days: int) -> float | None:
        t = disc_i + days
        if t < n and entry_price > 0:
            return round(((float(d1_candles[t][4]) / entry_price) - 1.0) * 100.0, 2)
        return None

    fwd_end = min(n, disc_i + 21)
    if disc_i + 1 < fwd_end and entry_price > 0:
        max_h = max(float(d1_candles[k][2]) for k in range(disc_i + 1, fwd_end))
        min_l = min(float(d1_candles[k][3]) for k in range(disc_i + 1, fwd_end))
        mfe_pct = round(((max_h / entry_price) - 1.0) * 100.0, 2)
        mae_pct = round(((min_l / entry_price) - 1.0) * 100.0, 2)
    else:
        mfe_pct, mae_pct = None, None

    ret20 = fwd_ret(20)
    rel_bench_20d = None
    if ret20 is not None and bench_map and disc_date in bench_map and (disc_i + 20) < n:
        end_date = str(d1_candles[disc_i + 20][0])
        if end_date in bench_map and bench_map[disc_date] > 0:
            b_ret = ((bench_map[end_date] / bench_map[disc_date]) - 1.0) * 100.0
            rel_bench_20d = round(ret20 - b_ret, 2)

    if breakdown_i is not None:
        outcome = "broken" if (ret20 is None or ret20 < 0) else "completed_with_breakdown"
    elif ret20 is not None and ret20 >= 10.0:
        outcome = "outperformed"
    elif ret20 is not None and ret20 < -5.0:
        outcome = "failed"
    else:
        outcome = "tracking"

    return {
        "discovery_date": disc_date,
        "discovery_price": round(entry_price, 2),
        "first_preferred_trend_at": disc_date,
        "first_upgrade_at": str(d1_candles[first_upgrade_i][0]) if first_upgrade_i is not None else None,
        "first_sudden_vol_at": str(d1_candles[first_sv_i][0]) if first_sv_i is not None else None,
        "breakdown_at": str(d1_candles[breakdown_i][0]) if breakdown_i is not None else None,
        "ret_1d": fwd_ret(1),
        "ret_3d": fwd_ret(3),
        "ret_5d": fwd_ret(5),
        "ret_10d": fwd_ret(10),
        "ret_20d": ret20,
        "mfe_pct": mfe_pct,
        "mae_pct": mae_pct,
        "rel_bench_20d": rel_bench_20d,
        "outcome_status": outcome,
    }
