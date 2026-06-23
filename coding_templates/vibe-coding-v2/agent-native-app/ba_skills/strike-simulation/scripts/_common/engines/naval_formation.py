"""Naval formation geometry engine — shared by all three scenarios."""
import math
import random
from typing import Any, Dict, List, Tuple

# ═══════════════════════════════════════════════════════════════════════
# 经纬度工具函数
# ═══════════════════════════════════════════════════════════════════════

EARTH_R_KM = 6371.0


def haversine_km(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    """Distance in km between two (lon, lat) points."""
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = (math.sin(dlat / 2) ** 2 +
         math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) *
         math.sin(dlon / 2) ** 2)
    return 2 * EARTH_R_KM * math.asin(math.sqrt(min(a, 1.0)))


def geo_bearing(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    """Bearing in degrees (0=N, 90=E) from point1 to point2."""
    dlon = math.radians(lon2 - lon1)
    y = math.sin(dlon) * math.cos(math.radians(lat2))
    x = (math.cos(math.radians(lat1)) * math.sin(math.radians(lat2)) -
         math.sin(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.cos(dlon))
    return math.degrees(math.atan2(y, x)) % 360


def offset_position(lon: float, lat: float, bearing_d: float, distance_km: float) -> Tuple[float, float]:
    """Move from (lon, lat) along bearing by distance_km. Returns (lon2, lat2)."""
    d = distance_km / EARTH_R_KM
    brng = math.radians(bearing_d)
    lat1 = math.radians(lat)
    lon1 = math.radians(lon)
    lat2 = math.asin(math.sin(lat1) * math.cos(d) +
                     math.cos(lat1) * math.sin(d) * math.cos(brng))
    lon2 = lon1 + math.atan2(math.sin(brng) * math.sin(d) * math.cos(lat1),
                             math.cos(d) - math.sin(lat1) * math.sin(lat2))
    return (round(math.degrees(lon2), 4), round(math.degrees(lat2), 4))


def km_to_deg_lon(km: float, lat: float) -> float:
    """Approximate km to degrees longitude at given latitude."""
    return km / (EARTH_R_KM * math.cos(math.radians(lat)) * math.pi / 180)


def km_to_deg_lat(km: float) -> float:
    """Approximate km to degrees latitude."""
    return km / (EARTH_R_KM * math.pi / 180)


# ═══════════════════════════════════════════════════════════════════════
# 原有函数
# ═══════════════════════════════════════════════════════════════════════

def polar_to_cartesian(r: float, theta_deg: float, center: Tuple[float, float] = (0, 0)) -> Tuple[float, float]:
    theta = math.radians(theta_deg)
    return (center[0] + r * math.cos(theta), center[1] + r * math.sin(theta))


def cartesian_to_polar(x: float, y: float, center: Tuple[float, float] = (0, 0)) -> Tuple[float, float]:
    dx, dy = x - center[0], y - center[1]
    r = math.hypot(dx, dy)
    theta = math.degrees(math.atan2(dy, dx))
    return (r, theta % 360)


def distance(p1: Tuple[float, float], p2: Tuple[float, float]) -> float:
    return math.hypot(p1[0] - p2[0], p1[1] - p2[1])


def build_ring_formation(
    inner_count: int = 4,
    inner_radius_km: float = 20.0,
    outer_count: int = 4,
    outer_radius_km: float = 50.0,
    inner_offset_deg: float = 0.0,
    outer_offset_deg: float = 30.0,
    carrier_pos: Tuple[float, float] = (0, 0),
    inner_ship_type: str = "054A",
    outer_ship_type: str = "052D",
) -> Dict[str, Any]:
    """Build a dual-ring defensive formation around the carrier."""
    ships = []
    for i in range(inner_count):
        theta = inner_offset_deg + i * (360.0 / inner_count)
        x, y = polar_to_cartesian(inner_radius_km, theta, carrier_pos)
        ships.append({
            "id": f"{inner_ship_type}-{i+1:02d}", "type": inner_ship_type,
            "ring": "inner", "r_km": inner_radius_km, "theta_deg": round(theta % 360, 1),
            "x": round(x, 2), "y": round(y, 2),
        })
    for i in range(outer_count):
        theta = outer_offset_deg + i * (360.0 / outer_count)
        x, y = polar_to_cartesian(outer_radius_km, theta, carrier_pos)
        ships.append({
            "id": f"{outer_ship_type}-{i+1:02d}", "type": outer_ship_type,
            "ring": "outer", "r_km": outer_radius_km, "theta_deg": round(theta % 360, 1),
            "x": round(x, 2), "y": round(y, 2),
        })
    inner_gap = 2 * math.pi * inner_radius_km / max(inner_count, 1)
    outer_gap = 2 * math.pi * outer_radius_km / max(outer_count, 1)
    return {
        "carrier": {"x": carrier_pos[0], "y": carrier_pos[1]},
        "ships": ships,
        "formation_metrics": {
            "total_ships": inner_count + outer_count,
            "inner_arc_gap_km": round(inner_gap, 1),
            "outer_arc_gap_km": round(outer_gap, 1),
        },
    }


def evaluate_coverage(
    ships: List[Dict], aa_range_km: float, defense_radius_km: float = 100.0,
    center: Tuple[float, float] = (0, 0), samples: int = 8000,
) -> Dict[str, Any]:
    """Monte Carlo evaluation of formation coverage area."""
    covered = 0
    total = 0
    bearing_bins = [0] * 36  # 10-degree bins
    for _ in range(samples):
        angle = random.uniform(0, 2 * math.pi)
        r = defense_radius_km * math.sqrt(random.random())
        px = center[0] + r * math.cos(angle)
        py = center[1] + r * math.sin(angle)
        total += 1
        cover_count = sum(1 for s in ships if distance((s["x"], s["y"]), (px, py)) <= aa_range_km)
        if cover_count > 0:
            covered += 1
        b = int(math.degrees(angle) % 360) // 10
        bearing_bins[b] += (1 if cover_count > 0 else 0)

    samples_per_bin = max(1, samples // 36)
    bearing_coverage = [round(b / samples_per_bin, 3) for b in bearing_bins]
    weakest_idx = bearing_coverage.index(min(bearing_coverage))
    return {
        "coverage_rate": round(covered / max(total, 1), 4),
        "blind_spot_rate": round(1 - covered / max(total, 1), 4),
        "bearing_coverage": bearing_coverage,
        "weakest_bearing_deg": weakest_idx * 10,
        "weakest_coverage": bearing_coverage[weakest_idx],
    }


def build_sector_screen(
    ship_count: int = 6,
    screen_radius_km: float = 30.0,
    sector_angle_deg: float = 180.0,
    heading_deg: float = 90.0,
    carrier_pos: Tuple[float, float] = (0, 0),
    ship_type: str = "054A",
) -> Dict[str, Any]:
    """Build a sector screen formation for ASW."""
    ships = []
    start_angle = heading_deg - sector_angle_deg / 2
    step = sector_angle_deg / max(ship_count - 1, 1) if ship_count > 1 else 0
    for i in range(ship_count):
        theta = start_angle + i * step
        x, y = polar_to_cartesian(screen_radius_km, theta, carrier_pos)
        ships.append({
            "id": f"{ship_type}-{i+1:02d}", "type": ship_type,
            "r_km": screen_radius_km, "theta_deg": round(theta % 360, 1),
            "x": round(x, 2), "y": round(y, 2),
        })
    arc_len = 2 * math.pi * screen_radius_km * (sector_angle_deg / 360)
    arc_spacing = arc_len / max(ship_count - 1, 1) if ship_count > 1 else arc_len
    return {
        "carrier": {"x": carrier_pos[0], "y": carrier_pos[1]},
        "ships": ships,
        "formation_type": "sector_screen",
        "formation_metrics": {
            "screen_radius_km": screen_radius_km,
            "sector_angle_deg": sector_angle_deg,
            "heading_deg": heading_deg,
            "arc_spacing_km": round(arc_spacing, 1),
            "total_ships": ship_count,
        },
    }


def build_strike_formation(
    own_ships: List[Dict],
    target_pos: Tuple[float, float],
    formation_type: str = "pincer",
    num_axes: int = 3,
    strike_range_km: float = 200.0,
    sector_angle_deg: float = 240.0,
) -> Dict[str, Any]:
    """Plan a multi-axis strike formation deployment (经纬度版).

    target_pos = (lon, lat), ships have lon/lat fields.
    Attack positions placed laterally around the approach line.
    """
    effective_sector = min(sector_angle_deg, 120.0)

    axes = []
    if formation_type == "fan":
        start = -effective_sector / 2
        step = effective_sector / max(num_axes - 1, 1) if num_axes > 1 else 0
        axis_angles = [start + i * step for i in range(num_axes)]
    elif formation_type == "pincer":
        if num_axes == 3:
            axis_angles = [-effective_sector / 2, 0, effective_sector / 2]
        else:
            step = effective_sector / max(num_axes - 1, 1)
            axis_angles = [-effective_sector / 2 + i * step for i in range(num_axes)]
    else:
        axis_angles = [i * 360.0 / num_axes for i in range(num_axes)]

    # Average position of our ships (lon, lat)
    avg_lon = sum(s.get("lon", 110) for s in own_ships) / len(own_ships)
    avg_lat = sum(s.get("lat", 18) for s in own_ships) / len(own_ships)

    # Bearing from us toward target
    attack_bearing_d = geo_bearing(avg_lon, avg_lat, target_pos[0], target_pos[1])
    perp_bearing_d = (attack_bearing_d + 90) % 360

    spread_km = 50.0

    ship_groups = [[] for _ in range(num_axes)]
    for idx, s in enumerate(own_ships):
        ship_groups[idx % num_axes].append(s)

    attack_positions = []
    for ai, angle_offset in enumerate(axis_angles):
        lateral_km = angle_offset / max(abs(axis_angles[0]), 1) * spread_km if axis_angles[0] != 0 else 0
        ax_lon, ax_lat = offset_position(avg_lon, avg_lat, perp_bearing_d, lateral_km)

        group_ships = ship_groups[ai]
        axis_missiles = sum(s.get("missiles", 8) for s in group_ships)
        ship_ids = [s.get("id", f"ship-{i}") for i, s in enumerate(group_ships)]

        axis_bearing_d = geo_bearing(ax_lon, ax_lat, target_pos[0], target_pos[1])
        axis_dist = haversine_km(ax_lon, ax_lat, target_pos[0], target_pos[1])
        axes.append({
            "axis_id": ai + 1, "bearing_deg": round(axis_bearing_d % 360, 1),
            "ships": ship_ids, "total_missiles": axis_missiles,
        })
        for si, s in enumerate(group_ships):
            offset_km = (si - len(group_ships) / 2) * 5
            s_lon = s.get("lon", 110)
            s_lat = s.get("lat", 18)
            ap_lon, ap_lat = offset_position(ax_lon, ax_lat,
                                              (axis_bearing_d + 90) % 360, offset_km)
            attack_positions.append({
                "id": s.get("id", f"ship-{si}"),
                "cruise_lon": s_lon, "cruise_lat": s_lat,
                "attack_lon": ap_lon, "attack_lat": ap_lat,
                "axis": ai + 1,
                "range_to_target_km": round(axis_dist, 1),
            })

    axis_bearings_list = [ax["bearing_deg"] for ax in axes]
    separations = []
    for i in range(len(axis_bearings_list)):
        for j in range(i + 1, len(axis_bearings_list)):
            diff = abs(axis_bearings_list[i] - axis_bearings_list[j])
            if diff > 180:
                diff = 360 - diff
            separations.append(diff)
    min_sep = min(separations) if separations else 0

    return {
        "attack_positions": attack_positions,
        "axes": axes,
        "target": {"lon": target_pos[0], "lat": target_pos[1]},
        "formation_metrics": {
            "num_axes": num_axes,
            "min_axis_separation_deg": round(min_sep, 1),
            "formation_type": formation_type,
        },
    }
