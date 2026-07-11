"""Sonar detection and ASW search engine."""
import math
import random
from typing import Any, Dict, List


def calc_transmission_loss(range_km: float, alpha: float = 0.08, k: float = 15.0) -> float:
    """TL = k·log10(R_meters) + α·R_km  (practical spreading + absorption).

    k=20 for spherical spreading, k=15 for practical, k=10 for cylindrical.
    Default k=15 gives realistic passive sonar detection ranges (10-40km).
    """
    if range_km <= 0.01:
        return 0.0
    r_m = range_km * 1000
    return k * math.log10(r_m) + alpha * range_km


def calc_signal_excess(
    range_km: float,
    SL: float = 115.0,
    NL: float = 70.0,
    DI: float = 20.0,
    DT: float = 10.0,
    alpha: float = 0.08,
) -> float:
    """Signal Excess: SE = SL - TL - (NL - DI) - DT."""
    if range_km <= 0:
        return SL - (NL - DI) - DT
    tl = calc_transmission_loss(range_km, alpha)
    return SL - tl - (NL - DI) - DT


def detection_probability(se: float, k: float = 0.5) -> float:
    """P_detect = sigmoid(k × SE)."""
    return 1.0 / (1.0 + math.exp(-k * se))


def calc_sonar_performance(
    target_SL_dB: float = 120.0,
    NL_dB: float = 60.0,
    DI_dB: float = 25.0,
    DT_dB: float = 5.0,
    alpha: float = 0.05,
    sea_state: int = 3,
    max_range_km: float = 60.0,
    range_step_km: float = 0.5,
) -> Dict[str, Any]:
    """Compute detection probability curve vs range."""
    nl_adjusted = NL_dB + sea_state * 3
    curve = []
    r50 = r90 = r10 = 0
    for r in [i * range_step_km for i in range(1, int(max_range_km / range_step_km) + 1)]:
        se = calc_signal_excess(r, target_SL_dB, nl_adjusted, DI_dB, DT_dB, alpha)
        p = detection_probability(se)
        curve.append({"range_km": round(r, 1), "SE_dB": round(se, 1), "P_detect": round(p, 4)})
        if p >= 0.9 and r90 == 0:
            r90 = r
        if p >= 0.5 and r50 == 0:
            r50 = r
        if p >= 0.1 and r10 == 0:
            r10 = r
    # Take the LAST range meeting each threshold (working backwards for 50/90)
    r90 = max((pt["range_km"] for pt in curve if pt["P_detect"] >= 0.9), default=0)
    r50 = max((pt["range_km"] for pt in curve if pt["P_detect"] >= 0.5), default=0)
    r10 = max((pt["range_km"] for pt in curve if pt["P_detect"] >= 0.1), default=0)

    return {
        "detection_curve": curve,
        "key_ranges": {"R_90pct_km": r90, "R_50pct_km": r50, "R_10pct_km": r10},
        "environment": {"sea_state": sea_state, "NL_adjusted_dB": nl_adjusted, "alpha": alpha},
        "sonar_params": {"SL": target_SL_dB, "NL": NL_dB, "DI": DI_dB, "DT": DT_dB},
    }


def calc_search_efficiency(
    sweep_width_km: float,
    fleet_speed_kts: float = 15.0,
    search_area_km2: float = 10000.0,
    max_time_hours: float = 12.0,
    time_step_hours: float = 0.5,
) -> Dict[str, Any]:
    """Random search model: P_cum(t) = 1 - exp(-sweep_rate × t / A)."""
    speed_kmh = fleet_speed_kts * 1.852
    sweep_rate = sweep_width_km * speed_kmh
    series = []
    t50 = t80 = t90 = 0
    t = 0
    while t <= max_time_hours + 0.01:
        area_swept = sweep_rate * t
        p_cum = 1 - math.exp(-area_swept / search_area_km2) if search_area_km2 > 0 else 0
        series.append({"time_hours": round(t, 1), "area_swept_km2": round(area_swept, 1),
                        "P_cumulative": round(p_cum, 4)})
        if p_cum >= 0.5 and t50 == 0:
            t50 = t
        if p_cum >= 0.8 and t80 == 0:
            t80 = t
        if p_cum >= 0.9 and t90 == 0:
            t90 = t
        t += time_step_hours

    return {
        "sweep_width_km": sweep_width_km,
        "sweep_rate_km2_per_hour": round(sweep_rate, 1),
        "time_series": series,
        "key_times": {"T_50pct_hours": t50, "T_80pct_hours": t80, "T_90pct_hours": t90},
    }


def simulate_submarine_penetration(
    ships: List[Dict],
    sonar_params: Dict,
    submarine: Dict,
    duration_minutes: int = 180,
    dt_minutes: float = 1.0,
) -> Dict[str, Any]:
    """Simulate a submarine approaching a formation step by step."""
    bearing_rad = math.radians(submarine.get("start_bearing_deg", 45))
    start_r = submarine.get("start_range_km", 60)
    speed_kts = submarine.get("speed_kts", 8)
    noise_dB = submarine.get("noise_level_dB", 115)
    target = submarine.get("target_pos", (0, 0))

    sx = target[0] + start_r * math.cos(bearing_rad)
    sy = target[1] + start_r * math.sin(bearing_rad)

    speed_kmpm = speed_kts * 1.852 / 60  # km per minute
    dx = (target[0] - sx)
    dy = (target[1] - sy)
    dist = math.hypot(dx, dy)
    if dist > 0:
        ux, uy = dx / dist, dy / dist
    else:
        ux, uy = 0, 0

    NL = sonar_params.get("NL_dB", 70) + sonar_params.get("sea_state", 3) * 5
    DI = sonar_params.get("DI_dB", 20)
    DT = sonar_params.get("DT_dB", 10)
    alpha = sonar_params.get("alpha", 0.08)

    track = []
    cum_p = 0.0
    detected = False
    detect_time = None
    detect_range = None
    detect_ship = None

    t = 0.0
    while t <= duration_minutes:
        ship_probs = []
        for ship in ships:
            r = math.hypot(sx - ship["x"], sy - ship["y"])
            se = calc_signal_excess(r, noise_dB, NL, DI, DT, alpha)
            p = detection_probability(se)
            ship_probs.append({"ship_id": ship["id"], "range_km": round(r, 1), "p": round(p, 4)})

        p_miss_all = 1.0
        for sp in ship_probs:
            p_miss_all *= (1 - sp["p"])
        p_any = 1 - p_miss_all
        cum_p = 1 - (1 - cum_p) * (1 - p_any)

        carrier_dist = math.hypot(sx - target[0], sy - target[1])
        track.append({
            "t_min": round(t, 1), "x": round(sx, 2), "y": round(sy, 2),
            "carrier_dist_km": round(carrier_dist, 1),
            "P_instant": round(p_any, 4), "P_cumulative": round(cum_p, 4),
        })

        if cum_p >= 0.8 and not detected:
            detected = True
            detect_time = t
            detect_range = carrier_dist
            best = max(ship_probs, key=lambda s: s["p"])
            detect_ship = best["ship_id"]

        sx += ux * speed_kmpm * dt_minutes
        sy += uy * speed_kmpm * dt_minutes
        t += dt_minutes

    weapon_range = submarine.get("weapon_range_km", 15)
    reached_weapon = any(pt["carrier_dist_km"] <= weapon_range for pt in track)

    return {
        "submarine_track": track,
        "outcome": {
            "detected": detected,
            "first_detection_time_min": detect_time,
            "first_detection_range_km": detect_range,
            "detecting_ship": detect_ship,
            "reached_weapon_range": reached_weapon,
            "closest_approach_km": min(pt["carrier_dist_km"] for pt in track),
        },
    }


def assess_penetration_all_bearings(
    ships: List[Dict],
    sonar_params: Dict,
    submarine_base: Dict,
    bearing_step_deg: float = 15.0,
    runs_per_bearing: int = 5,
) -> Dict[str, Any]:
    """Monte Carlo penetration assessment for all bearings."""
    results = []
    for b in range(0, 360, int(bearing_step_deg)):
        successes = 0
        for _ in range(runs_per_bearing):
            sub = dict(submarine_base)
            sub["start_bearing_deg"] = b + random.uniform(-5, 5)
            sim = simulate_submarine_penetration(ships, sonar_params, sub, duration_minutes=120)
            if sim["outcome"]["reached_weapon_range"]:
                successes += 1
        pen_prob = successes / runs_per_bearing
        results.append({"bearing_deg": b, "penetration_prob": round(pen_prob, 3)})

    weakest = max(results, key=lambda r: r["penetration_prob"])
    strongest = min(results, key=lambda r: r["penetration_prob"])
    avg = sum(r["penetration_prob"] for r in results) / len(results)
    return {
        "bearing_results": results,
        "weakest_bearing_deg": weakest["bearing_deg"],
        "weakest_penetration_prob": weakest["penetration_prob"],
        "strongest_bearing_deg": strongest["bearing_deg"],
        "strongest_penetration_prob": strongest["penetration_prob"],
        "average_penetration_prob": round(avg, 3),
    }
