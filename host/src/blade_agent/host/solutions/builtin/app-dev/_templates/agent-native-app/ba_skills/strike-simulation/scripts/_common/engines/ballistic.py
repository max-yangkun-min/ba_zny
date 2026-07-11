"""Ballistic missile trajectory engine for anti-ship ballistic missiles (ASBM)."""
import math
from typing import Any, Dict


def calc_missile_trajectory(
    launch_range_km: float = 1500.0,
    v0_mps: float = 2000.0,
    theta_deg: float = 45.0,
    h_cruise_km: float = 50.0,
    v_cruise_mps: float = 3000.0,
    gamma_deg: float = 60.0,
    v_terminal_mps: float = 4000.0,
    h_reentry_km: float = 30.0,
    dt: float = 1.0,
) -> Dict[str, Any]:
    """Compute 3-phase ASBM trajectory: boost → cruise → terminal dive."""
    g = 9.81
    theta = math.radians(theta_deg)
    gamma = math.radians(gamma_deg)
    trajectory = []

    # ── Phase 1: Boost (parabolic ascent to cruise altitude) ──
    t = 0.0
    x, y = 0.0, 0.0
    vx, vy = v0_mps * math.cos(theta), v0_mps * math.sin(theta)
    while y < h_cruise_km * 1000 and t < 300:
        trajectory.append({"t": round(t, 1), "x_km": round(x / 1000, 3), "y_km": round(y / 1000, 3),
                           "v_mps": round(math.hypot(vx, vy), 1), "phase": "boost"})
        x += vx * dt
        y += vy * dt
        vy -= g * dt
        t += dt
        if vy < 0 and y >= h_cruise_km * 1000 * 0.8:
            break
    boost_end_t = t
    boost_end_x = x / 1000

    # ── Phase 2: Cruise (level flight) ──
    y = h_cruise_km * 1000
    vx = v_cruise_mps
    vy = 0
    target_x = launch_range_km * 1000
    reentry_x = target_x - (h_reentry_km * 1000 / math.tan(gamma))
    while x < reentry_x and t < 2000:
        trajectory.append({"t": round(t, 1), "x_km": round(x / 1000, 3), "y_km": round(y / 1000, 3),
                           "v_mps": round(v_cruise_mps, 1), "phase": "cruise"})
        x += vx * dt
        t += dt
    cruise_end_t = t
    cruise_end_x = x / 1000

    # ── Phase 3: Terminal dive ──
    vx = v_terminal_mps * math.cos(gamma)
    vy = -v_terminal_mps * math.sin(gamma)
    while y > 0 and t < 3000:
        trajectory.append({"t": round(t, 1), "x_km": round(x / 1000, 3), "y_km": round(y / 1000, 3),
                           "v_mps": round(v_terminal_mps, 1), "phase": "terminal"})
        x += vx * dt
        y += vy * dt
        t += dt
        if y <= 0:
            break
    trajectory.append({"t": round(t, 1), "x_km": round(x / 1000, 3), "y_km": 0.0,
                        "v_mps": round(v_terminal_mps, 1), "phase": "impact"})

    return {
        "trajectory": trajectory,
        "phase_boundaries": {
            "boost_end_t": round(boost_end_t, 1), "boost_end_x_km": round(boost_end_x, 1),
            "cruise_end_t": round(cruise_end_t, 1), "cruise_end_x_km": round(cruise_end_x, 1),
        },
        "total_flight_time_s": round(t, 1),
        "impact_angle_deg": round(math.degrees(gamma), 1),
        "impact_velocity_mps": round(v_terminal_mps, 1),
        "max_altitude_km": round(h_cruise_km, 1),
        "launch_range_km": launch_range_km,
    }
