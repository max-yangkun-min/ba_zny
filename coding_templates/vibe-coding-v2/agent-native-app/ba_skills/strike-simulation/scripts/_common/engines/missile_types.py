"""Missile type catalog, ship loadouts, and multi-trajectory combination engine."""
import math
from typing import Any, Dict, List

MISSILE_CATALOG = {
    "YJ-18": {
        "name": "鹰击-18", "trajectory": "low",  # 掠海
        "cruise_speed_mps": 260, "terminal_speed_mps": 860,
        "range_km": 200, "cost_wan_usd": 150,
        "warhead_kg": 300, "sspk_bonus": 0.0,
        "description": "亚超结合反舰导弹，掠海突防",
    },
    "YJ-21": {
        "name": "鹰击-21", "trajectory": "high",  # 高弹道
        "cruise_speed_mps": 2000, "terminal_speed_mps": 3400,
        "range_km": 400, "cost_wan_usd": 800,
        "warhead_kg": 500, "sspk_bonus": 0.15,  # harder to intercept
        "description": "高超音速反舰弹道导弹，弹道式突防",
    },
    "YJ-83": {
        "name": "鹰击-83", "trajectory": "mid",  # 中弹道
        "cruise_speed_mps": 300, "terminal_speed_mps": 300,
        "range_km": 180, "cost_wan_usd": 80,
        "warhead_kg": 165, "sspk_bonus": -0.05,  # easier to intercept
        "description": "亚音速反舰导弹，数量优势饱和攻击",
    },
}

# Ship loadouts: what each ship type carries
SHIP_LOADOUTS = {
    "055": {"YJ-18": 8, "YJ-21": 4, "YJ-83": 4},   # total 16
    "052D": {"YJ-18": 4, "YJ-83": 4},                # total 8
    "054A": {"YJ-83": 8},                             # total 8
}


def get_ship_loadout(ship_type: str) -> Dict[str, int]:
    """Return missile type → count mapping for a given ship type."""
    return dict(SHIP_LOADOUTS.get(ship_type, {"YJ-83": 8}))


def assign_combo(
    launchers: List[Dict],
    targets: List[Dict],
    hit_prob: float = 0.8,
    priority_type_map: Dict = None,
) -> Dict[str, Any]:
    """Enhanced weapon-target assignment with multi-trajectory missile combos.

    Launcher keys: id, axis, missiles, type (ship type like '055')
    Target keys: id, type, priority, defense_per_ship, staying_power
    priority_type_map: {1: ["YJ-21","YJ-18"], 2: ["YJ-18","YJ-83"], 3: ["YJ-83"]}
        可由打击风格覆盖默认组合策略
    """
    # 默认弹种组合(可被风格覆盖)
    default_map = {
        1: ["YJ-21", "YJ-18"],
        2: ["YJ-18", "YJ-83"],
        3: ["YJ-83"],
    }
    pmap = priority_type_map or default_map

    sorted_targets = sorted(targets, key=lambda t: t.get("priority", 5))

    launcher_inventory = {}
    launcher_axis = {}
    for l in launchers:
        lid = l["id"]
        ship_type = l.get("type", "052D")
        loadout = get_ship_loadout(ship_type)
        launcher_inventory[lid] = dict(loadout)
        launcher_axis[lid] = l.get("axis", 1)

    # ── 预分配: 稀缺弹种(YJ-21)按目标数均分 ──
    n_targets = len(sorted_targets)
    # 统计每种弹种的全局库存
    global_stock = {}
    for inv in launcher_inventory.values():
        for mt, cnt in inv.items():
            global_stock[mt] = global_stock.get(mt, 0) + cnt

    # 每个目标的稀缺弹种配额(按优先级加权)
    target_quotas = {}  # {target_id: {mtype: max_count}}
    for tgt in sorted_targets:
        tid = tgt.get("id", "")
        priority = tgt.get("priority", 5)
        desired = pmap.get(min(priority, 3), pmap.get(3, ["YJ-83"]))
        quotas = {}
        for mt in desired:
            stock = global_stock.get(mt, 0)
            if stock > 0 and n_targets > 0:
                # 高优先级多分一点: P1得40%, 其余均分60%
                if priority == 1:
                    share = max(1, int(stock * 0.4))
                else:
                    remaining = stock - max(1, int(stock * 0.4))
                    others = max(1, n_targets - 1)
                    share = max(1, remaining // others)
                quotas[mt] = min(share, stock)
        target_quotas[tid] = quotas

    assignments = []
    for tgt in sorted_targets:
        defense = tgt.get("defense_per_ship", 8)
        gamma = tgt.get("staying_power", 3)
        priority = tgt.get("priority", 5)
        tid = tgt.get("id", "")

        desired_types = pmap.get(min(priority, 3), pmap.get(3, ["YJ-83"]))
        quotas = target_quotas.get(tid, {})

        needed = math.ceil((gamma + defense) / max(hit_prob, 0.01))
        needed = max(needed, 4)

        assigned_from = []
        type_breakdown = {}
        total_assigned = 0
        total_cost = 0.0
        total_warhead = 0.0

        # First pass: allocate desired types (受配额限制)
        for mtype in desired_types:
            quota = quotas.get(mtype, needed)  # 有配额限制则用配额
            type_limit = min(quota, needed - total_assigned)
            for lid in sorted(launcher_inventory.keys(),
                              key=lambda x: -launcher_inventory[x].get(mtype, 0)):
                if total_assigned >= needed or type_limit <= 0:
                    break
                avail = launcher_inventory[lid].get(mtype, 0)
                give = min(avail, type_limit)
                if give > 0:
                    launcher_inventory[lid][mtype] -= give
                    total_assigned += give
                    type_limit -= give
                    type_breakdown[mtype] = type_breakdown.get(mtype, 0) + give
                    cat = MISSILE_CATALOG[mtype]
                    total_cost += give * cat["cost_wan_usd"]
                    total_warhead += give * cat["warhead_kg"]
                    assigned_from.append({
                        "ship": lid, "axis": launcher_axis[lid],
                        "missiles": give, "missile_type": mtype,
                    })

        # Second pass: if still short, use any remaining missiles
        if total_assigned < needed:
            for mtype in ["YJ-18", "YJ-83", "YJ-21"]:
                for lid in sorted(launcher_inventory.keys(),
                                  key=lambda x: -launcher_inventory[x].get(mtype, 0)):
                    if total_assigned >= needed:
                        break
                    avail = launcher_inventory[lid].get(mtype, 0)
                    give = min(avail, needed - total_assigned)
                    if give > 0:
                        launcher_inventory[lid][mtype] -= give
                        total_assigned += give
                        type_breakdown[mtype] = type_breakdown.get(mtype, 0) + give
                        cat = MISSILE_CATALOG[mtype]
                        total_cost += give * cat["cost_wan_usd"]
                        total_warhead += give * cat["warhead_kg"]
                        assigned_from.append({
                            "ship": lid, "axis": launcher_axis[lid],
                            "missiles": give, "missile_type": mtype,
                        })

        # Calculate combo bonus
        combo_bonus = calc_combo_bonus(list(type_breakdown.keys()))

        # Expected kills (with sspk_bonus per type and combo bonus)
        effective_hits = 0
        for mtype, cnt in type_breakdown.items():
            cat = MISSILE_CATALOG[mtype]
            eff_prob = min(1.0, hit_prob + cat["sspk_bonus"])
            effective_hits += cnt * eff_prob
        effective_hits *= combo_bonus
        leaked = max(0, effective_hits - defense)
        p_kill = 1 - max(0, 1 - leaked / gamma) if gamma > 0 else 1

        # Trajectory types present
        trajectories = sorted(set(
            MISSILE_CATALOG[mt]["trajectory"] for mt in type_breakdown.keys()
        ))

        assignments.append({
            "target_id": tgt["id"],
            "target_type": tgt.get("type", "unknown"),
            "priority": priority,
            "required_missiles": needed,
            "assigned_missiles": total_assigned,
            "assigned_from": assigned_from,
            "type_breakdown": type_breakdown,
            "trajectories": trajectories,
            "combo_bonus": round(combo_bonus, 2),
            "cost_wan_usd": round(total_cost, 1),
            "total_warhead_kg": round(total_warhead, 1),
            "expected_hits": round(leaked, 1),
            "expected_kill_prob": round(min(p_kill, 1), 3),
        })

    total_assigned_all = sum(a["assigned_missiles"] for a in assignments)
    total_available = sum(
        sum(get_ship_loadout(l.get("type", "052D")).values())
        for l in launchers
    )
    total_cost_all = sum(a["cost_wan_usd"] for a in assignments)
    total_warhead_all = sum(a["total_warhead_kg"] for a in assignments)

    return {
        "assignments": assignments,
        "summary": {
            "total_missiles_assigned": total_assigned_all,
            "total_missiles_available": total_available,
            "missiles_reserve": total_available - total_assigned_all,
            "all_targets_covered": all(
                a["assigned_missiles"] >= a["required_missiles"] for a in assignments
            ),
            "total_cost_wan_usd": round(total_cost_all, 1),
            "total_warhead_kg": round(total_warhead_all, 1),
        },
    }


def calc_combo_bonus(assigned_types: List[str]) -> float:
    """Return a multiplier for simultaneous multi-trajectory arrival.

    high + low = 1.3x (enemy can't defend both trajectories at once)
    high + mid + low = 1.5x
    Other combos: 1.0x (single trajectory), or 1.15x (any two)
    """
    trajectories = set()
    for mt in assigned_types:
        cat = MISSILE_CATALOG.get(mt)
        if cat:
            trajectories.add(cat["trajectory"])

    if {"high", "mid", "low"} <= trajectories:
        return 1.5
    if {"high", "low"} <= trajectories:
        return 1.3
    if len(trajectories) >= 2:
        return 1.15
    return 1.0


def calc_total_cost(assignments: List[Dict]) -> float:
    """Sum up cost in 万美元 from assignment results."""
    return sum(a.get("cost_wan_usd", 0) for a in assignments)


def generate_3d_trajectories_sphere(
    assignment: Dict = None,
    sphere_radius: float = 200.0,
    n_points: int = 120,
) -> Dict:
    """Generate 3D trajectory data on a SPHERICAL ocean surface.

    The ocean is a sphere. Target ship sits on top. Missiles launch from
    various points on the sphere surface and fly along/above great circle
    arcs to converge on the target.

    - YJ-21 (high): climbs to 60km above sphere, steep terminal dive
    - YJ-18 (low):  skims 0.5-1km above sphere surface (sea-skimming)
    - YJ-83 (mid):  flies 5-10km above sphere surface

    Returns dict with sphere params + trajectory list.
    """
    R = sphere_radius  # sphere radius (visual scale, ~200km)

    # Target at "north pole" of sphere: (0, 0, R)
    target_on_sphere = (0.0, 0.0, R)

    # Get type breakdown from assignment
    if assignment:
        type_breakdown = assignment.get("type_breakdown", {"YJ-21": 4, "YJ-18": 8, "YJ-83": 4})
    else:
        type_breakdown = {"YJ-21": 4, "YJ-18": 8, "YJ-83": 4}

    # Distribute launch points on sphere at various bearings and "latitudes"
    # Each type from 3 directions, with angular offset by type
    base_azimuths = [0, 120, 240]  # 3 well-separated directions (degrees)
    type_configs = {
        "high": {"elevation_deg": 75, "azimuth_offset": -5, "alt_peak_ratio": 0.15},
        "low":  {"elevation_deg": 78, "azimuth_offset": 0,  "alt_peak_ratio": 0.003},
        "mid":  {"elevation_deg": 76, "azimuth_offset": 5,  "alt_peak_ratio": 0.02},
    }

    trajectories = []

    for mtype, total_count in type_breakdown.items():
        if total_count <= 0:
            continue
        cat = MISSILE_CATALOG.get(mtype, MISSILE_CATALOG["YJ-83"])
        traj_type = cat["trajectory"]
        cfg = type_configs.get(traj_type, type_configs["mid"])

        n_dirs = min(3, total_count)
        splits = []
        rem = total_count
        for di in range(n_dirs):
            c = rem // (n_dirs - di) if di < n_dirs - 1 else rem
            splits.append(c)
            rem -= c

        for di, cnt in enumerate(splits):
            if cnt <= 0:
                continue

            # Launch point on sphere
            azimuth = math.radians(base_azimuths[di % 3] + cfg["azimuth_offset"])
            elev = math.radians(cfg["elevation_deg"])  # angle from equator

            # Convert to cartesian on sphere
            lx = R * math.cos(elev) * math.cos(azimuth)
            ly = R * math.cos(elev) * math.sin(azimuth)
            lz = R * math.sin(elev)

            # Great circle interpolation from launch to target (0,0,R)
            # Using vector slerp
            v_launch = (lx, ly, lz)
            v_target = (0.0, 0.0, R)

            xs, ys, zs = [], [], []
            for i in range(n_points):
                t = i / (n_points - 1)

                # Slerp on unit sphere
                lx_n, ly_n, lz_n = lx / R, ly / R, lz / R
                tx_n, ty_n, tz_n = 0, 0, 1  # target normalized

                dot = lx_n * tx_n + ly_n * ty_n + lz_n * tz_n
                dot = max(-1, min(1, dot))
                omega = math.acos(dot)

                if omega < 1e-6:
                    sx, sy, sz = lx, ly, lz
                else:
                    s_o = math.sin(omega)
                    a = math.sin((1 - t) * omega) / s_o
                    b = math.sin(t * omega) / s_o
                    sx = a * lx_n + b * tx_n
                    sy = a * ly_n + b * ty_n
                    sz = a * lz_n + b * tz_n

                # Normalize and project back to sphere surface
                norm = math.sqrt(sx * sx + sy * sy + sz * sz)
                if norm > 0:
                    sx, sy, sz = sx / norm, sy / norm, sz / norm

                # Altitude above sphere surface
                peak = cfg["alt_peak_ratio"] * R
                if traj_type == "high":
                    alt = peak * 4 * t * (1 - t)  # parabolic
                    if t > 0.88:
                        dive_t = (t - 0.88) / 0.12
                        alt = peak * 4 * 0.88 * 0.12 * (1 - dive_t ** 2)
                elif traj_type == "low":
                    alt = peak  # constant tiny offset (sea-skimming)
                    if t > 0.9:
                        alt = peak * (1 - (t - 0.9) / 0.1)
                else:  # mid
                    alt = peak
                    if t > 0.75:
                        alt = peak * (1 - (t - 0.75) / 0.25)

                # Final position: surface point + altitude
                total_r = R + alt
                xs.append(sx * total_r)
                ys.append(sy * total_r)
                zs.append(sz * total_r)

            trajectories.append({
                "missile_type": mtype,
                "trajectory_type": traj_type,
                "label": f"轴{di+1}·{cat['name']}×{cnt}",
                "count": cnt,
                "launch": {"x": lx, "y": ly, "z": lz},
                "x": xs, "y": ys, "z": zs,
                "peak_alt_ratio": cfg["alt_peak_ratio"],
                "terminal_speed": cat["terminal_speed_mps"],
            })

    return {
        "sphere_radius": R,
        "target": target_on_sphere,
        "trajectories": trajectories,
        "type_breakdown": type_breakdown,
    }


def generate_3d_trajectories(
    target_pos: tuple = (0, 0, 0),
    launch_positions: List[Dict] = None,
    assignment: Dict = None,
) -> List[Dict]:
    """Generate 3D trajectory data for multi-trajectory coordinated strike on a single target.

    Each missile type follows a different altitude profile:
    - YJ-21 (high): parabolic arc peaking at 50-80km altitude, steep terminal dive
    - YJ-18 (low):  sea-skimming at 10-15m, pop-up to 100m then terminal dive
    - YJ-83 (mid):  cruise at 20-50m, gentle descent

    Returns list of trajectory dicts with x,y,z arrays for 3D plotting.
    """
    if launch_positions is None:
        # Default: each type from 3 different directions for vivid demo
        launch_positions = [
            {"label": "轴1·鹰击-21×4", "bearing_deg": 200, "range_km": 180, "types": ["YJ-21"], "count": 4},
            {"label": "轴1·鹰击-18×6", "bearing_deg": 210, "range_km": 180, "types": ["YJ-18"], "count": 6},
            {"label": "轴2·鹰击-18×5", "bearing_deg": 310, "range_km": 150, "types": ["YJ-18"], "count": 5},
            {"label": "轴2·鹰击-83×4", "bearing_deg": 320, "range_km": 150, "types": ["YJ-83"], "count": 4},
            {"label": "轴3·鹰击-18×5", "bearing_deg": 70, "range_km": 160, "types": ["YJ-18"], "count": 5},
            {"label": "轴3·鹰击-83×6", "bearing_deg": 60, "range_km": 160, "types": ["YJ-83"], "count": 6},
        ]

    # If assignment provided, build launch_positions with multi-axis × multi-type
    if assignment:
        launch_positions = []
        type_breakdown = assignment.get("type_breakdown", {})
        assigned_from = assignment.get("assigned_from", [])

        # Group by axis: each axis launches its missile types from a different bearing
        axis_bearings = {1: 210, 2: 300, 3: 60, 4: 150, 5: 30}
        axis_ranges = {1: 180, 2: 150, 3: 160, 4: 140, 5: 170}

        # Always spread across 3 directions for vivid multi-axis demo
        # Each missile type appears from multiple bearings
        n_directions = 3
        base_bearings = [200, 310, 70]   # 3 well-separated directions
        base_ranges = [180, 155, 165]
        type_offsets = {"high": -15, "low": 0, "mid": 15}  # spread types within each direction

        for mtype, total_count in type_breakdown.items():
            if total_count <= 0:
                continue
            cat = MISSILE_CATALOG.get(mtype, MISSILE_CATALOG["YJ-83"])
            traj = cat["trajectory"]
            offset = type_offsets.get(traj, 0)

            # Split count across directions (more to first direction)
            splits = []
            remaining = total_count
            for di in range(n_directions):
                if di == n_directions - 1:
                    cnt = remaining
                else:
                    cnt = max(1, remaining // (n_directions - di))
                    remaining -= cnt
                if cnt > 0:
                    splits.append(cnt)

            for di, cnt in enumerate(splits):
                bearing = base_bearings[di % len(base_bearings)] + offset
                rng = base_ranges[di % len(base_ranges)]
                launch_positions.append({
                    "label": f"轴{di+1}·{cat['name']}×{cnt}",
                    "bearing_deg": bearing,
                    "range_km": min(cat["range_km"], rng),
                    "types": [mtype],
                    "count": cnt,
                })

    tx, ty, tz = target_pos
    trajectories = []
    n_points = 100

    for lp in launch_positions:
        bearing_rad = math.radians(lp["bearing_deg"])
        rng = lp["range_km"]
        lx = tx + rng * math.cos(bearing_rad)
        ly = ty + rng * math.sin(bearing_rad)

        for mtype in lp.get("types", ["YJ-83"]):
            cat = MISSILE_CATALOG.get(mtype, MISSILE_CATALOG["YJ-83"])
            traj_type = cat["trajectory"]
            count = lp.get("count", 2)

            # Generate altitude profile based on trajectory type
            t_arr = [i / (n_points - 1) for i in range(n_points)]  # 0 to 1
            xs, ys, zs = [], [], []

            for t in t_arr:
                # Horizontal interpolation: launch → target
                x = lx + (tx - lx) * t
                y = ly + (ty - ly) * t

                if traj_type == "high":
                    # Parabolic arc: peak at 60km altitude at t=0.5
                    peak_km = 60.0
                    z = peak_km * 4 * t * (1 - t)  # parabola peaking at t=0.5
                    # Steep terminal dive in last 10%
                    if t > 0.9:
                        dive_t = (t - 0.9) / 0.1
                        z = peak_km * 4 * 0.9 * 0.1 * (1 - dive_t)
                elif traj_type == "low":
                    # Sea-skimming: 0.015km (15m) cruise, pop-up at end
                    base_alt = 0.015
                    if t < 0.85:
                        z = base_alt
                    elif t < 0.92:
                        # Pop-up to 0.1km
                        pop_t = (t - 0.85) / 0.07
                        z = base_alt + 0.085 * pop_t
                    else:
                        # Terminal dive
                        dive_t = (t - 0.92) / 0.08
                        z = 0.1 * (1 - dive_t)
                else:  # mid
                    # Mid-altitude cruise at 0.03-0.05km (30-50m), gentle descent
                    cruise_alt = 0.04
                    if t < 0.8:
                        z = cruise_alt
                    else:
                        descent_t = (t - 0.8) / 0.2
                        z = cruise_alt * (1 - descent_t)

                xs.append(x)
                ys.append(y)
                zs.append(z)

            trajectories.append({
                "missile_type": mtype,
                "trajectory_type": traj_type,
                "label": f'{cat["name"]}({lp["label"]})',
                "count": count,
                "launch": {"x": lx, "y": ly, "z": 0},
                "x": xs, "y": ys, "z": zs,
                "bearing_deg": lp["bearing_deg"],
                "range_km": rng,
                "peak_alt_km": max(zs),
                "terminal_speed": cat["terminal_speed_mps"],
            })

    return trajectories
