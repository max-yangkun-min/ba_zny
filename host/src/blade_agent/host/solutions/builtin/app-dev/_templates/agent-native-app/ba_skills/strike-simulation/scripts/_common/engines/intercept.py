"""Layered missile interception probability engine."""
import math
from typing import Any, Dict, List



def calc_intercept_envelope(
    ship: Dict,
    trajectory: List[Dict],
    layer: Dict,
) -> Dict[str, Any]:
    """Calculate intercept window for one ship × one defense layer against a trajectory.

    layer keys: name, range_min_km, range_max_km, alt_min_km, alt_max_km, sspk, reload_time_s, reaction_time_s
    """
    sx, sy = ship["x"], ship["y"]
    rng_min = layer["range_min_km"]
    rng_max = layer["range_max_km"]
    alt_min = layer.get("alt_min_km", 0)
    alt_max = layer.get("alt_max_km", 100)
    reaction_s = layer.get("reaction_time_s", 10)
    reload_s = layer.get("reload_time_s", 5)
    sspk = layer.get("sspk", 0.7)

    in_window = []
    for pt in trajectory:
        # Distance from ship to missile ground projection
        horiz_dist = math.hypot(pt["x_km"] - sx, pt.get("y_km_ground", 0) - sy)
        # For side-view trajectory, x_km is horizontal range from launch, we need distance from ship
        # Simplified: use x_km offset from target (ship cluster near x=0)
        missile_x = pt["x_km"]
        missile_alt = pt["y_km"]
        dist_to_ship = math.hypot(missile_x - sx, missile_alt)

        # Check if missile is within this layer's engagement envelope
        horiz_range = abs(missile_x - sx)
        if rng_min <= horiz_range <= rng_max and alt_min <= missile_alt <= alt_max:
            in_window.append(pt)

    if not in_window:
        return {"ship_id": ship["id"], "layer": layer["name"], "window_duration_s": 0,
                "max_attempts": 0, "p_kill": 0.0, "in_window_points": 0}

    t_enter = in_window[0]["t"]
    t_exit = in_window[-1]["t"]
    window_s = max(0, t_exit - t_enter)
    available_s = max(0, window_s - reaction_s)
    max_attempts = max(0, int(available_s / max(reload_s, 1)) + 1)
    p_kill = 1 - (1 - sspk) ** max_attempts

    return {
        "ship_id": ship["id"], "layer": layer["name"],
        "t_enter_s": round(t_enter, 1), "t_exit_s": round(t_exit, 1),
        "window_duration_s": round(window_s, 1),
        "max_attempts": max_attempts, "sspk": sspk,
        "p_kill": round(p_kill, 4),
        "in_window_points": len(in_window),
    }


def simulate_layered_defense(
    ships: List[Dict],
    trajectory: List[Dict],
    defense_layers: List[Dict],
    incoming_count: int = 24,
) -> Dict[str, Any]:
    """Simulate incoming missiles passing through layered defense.

    Layers should be ordered far → mid → close.
    """
    layer_results = []
    remaining = float(incoming_count)

    for layer in defense_layers:
        # For each layer, compute how many ships can engage and combined intercept prob
        ship_probs = []
        for ship in ships:
            env = calc_intercept_envelope(ship, trajectory, layer)
            if env["p_kill"] > 0:
                ship_probs.append(env["p_kill"])

        if not ship_probs:
            layer_results.append({
                "layer": layer["name"], "entering": round(remaining, 1),
                "p_layer": 0.0, "intercepted": 0, "leaked": round(remaining, 1),
                "ships_engaged": 0,
            })
            continue

        # Combined probability: at least one ship kills it
        p_miss_all = 1.0
        for p in ship_probs:
            p_miss_all *= (1 - p)
        p_layer = 1 - p_miss_all

        intercepted = remaining * p_layer
        leaked = remaining - intercepted
        layer_results.append({
            "layer": layer["name"], "entering": round(remaining, 1),
            "p_layer": round(p_layer, 4),
            "intercepted": round(intercepted, 1), "leaked": round(leaked, 1),
            "ships_engaged": len(ship_probs),
        })
        remaining = leaked

    total_intercepted = incoming_count - remaining
    return {
        "incoming_missiles": incoming_count,
        "layer_results": layer_results,
        "total_intercepted": round(total_intercepted, 1),
        "total_leaked": round(remaining, 1),
        "overall_intercept_rate": round(total_intercepted / max(incoming_count, 1), 4),
        "carrier_survival_prob": round(max(0, 1 - remaining / max(incoming_count, 1)), 4),
    }


def assess_directional_threat(
    ships: List[Dict],
    defense_layers: List[Dict],
    missile_params: Dict,
    bearing_step_deg: float = 10.0,
) -> Dict[str, Any]:
    """Evaluate interception probability from all bearings (0-360)."""
    from .ballistic import calc_missile_trajectory

    bearings = []
    probs = []
    for b in range(0, 360, int(bearing_step_deg)):
        # Simplified: for each bearing, compute trajectory approaching from that direction
        # and see how many ships can intercept
        traj_result = calc_missile_trajectory(
            launch_range_km=missile_params.get("launch_range_km", 1500),
            v_terminal_mps=missile_params.get("v_terminal_mps", 4000),
            gamma_deg=missile_params.get("gamma_deg", 60),
        )
        traj = traj_result["trajectory"]

        # Rotate trajectory to approach from bearing b
        # Ships that are closer to this bearing intercept more effectively
        total_p_miss = 1.0
        for ship in ships:
            ship_bearing_deg = math.degrees(math.atan2(ship["y"], ship["x"])) % 360
            angle_diff = abs((ship_bearing_deg - b + 180) % 360 - 180)
            # Ships facing the threat are more effective
            effectiveness = max(0, 1 - angle_diff / 180)
            for layer in defense_layers:
                layer_sspk = layer["sspk"] * effectiveness
                attempts = layer.get("max_attempts", 2)
                p_kill = 1 - (1 - layer_sspk) ** attempts
                total_p_miss *= (1 - p_kill)

        intercept_prob = 1 - total_p_miss
        bearings.append(b)
        probs.append(round(intercept_prob, 4))

    weakest_idx = probs.index(min(probs))
    strongest_idx = probs.index(max(probs))
    return {
        "bearings": bearings,
        "intercept_probs": probs,
        "weakest_bearing_deg": bearings[weakest_idx],
        "weakest_prob": probs[weakest_idx],
        "strongest_bearing_deg": bearings[strongest_idx],
        "strongest_prob": probs[strongest_idx],
        "average_prob": round(sum(probs) / len(probs), 4),
    }
