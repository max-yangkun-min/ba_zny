"""Missile route planning and TOT synchronization engine (经纬度版)."""
from typing import Any, Dict, List, Tuple

from .naval_formation import haversine_km, geo_bearing, offset_position


def plan_missile_routes(
    launchers: List[Dict],
    target_pos: Tuple[float, float],
    missile_speed_mps: float = 260.0,
    terminal_speed_mps: float = 860.0,
    terminal_range_km: float = 40.0,
    waypoint_offset_km: float = 20.0,
) -> Dict[str, Any]:
    """Plan cruise missile routes from each launcher to target (经纬度版).

    target_pos = (lon, lat)
    launcher keys: id, attack_lon, attack_lat (or lon, lat), missiles, axis
    Waypoints are in (lon, lat).
    """
    routes = []
    for launcher in launchers:
        l_lon = launcher.get("attack_lon", launcher.get("lon", 110))
        l_lat = launcher.get("attack_lat", launcher.get("lat", 18))
        t_lon, t_lat = target_pos
        n_missiles = launcher.get("missiles", launcher.get("assigned_missiles", 8))

        direct_dist = haversine_km(l_lon, l_lat, t_lon, t_lat)
        if direct_dist < 1:
            continue
        brng = geo_bearing(l_lon, l_lat, t_lon, t_lat)

        # Waypoint: 40% along path, offset perpendicular
        mid_lon, mid_lat = offset_position(l_lon, l_lat, brng, direct_dist * 0.4)
        perp_brng = (brng + 90) % 360
        wp_lon, wp_lat = offset_position(mid_lon, mid_lat, perp_brng, waypoint_offset_km)

        # Terminal start point: terminal_range_km before target
        reverse_brng = (brng + 180) % 360
        term_lon, term_lat = offset_position(t_lon, t_lat, reverse_brng, terminal_range_km)

        leg1 = haversine_km(l_lon, l_lat, wp_lon, wp_lat)
        leg2 = haversine_km(wp_lon, wp_lat, term_lon, term_lat)
        leg3 = terminal_range_km

        cruise_time = (leg1 + leg2) / (missile_speed_mps / 1000)
        terminal_time = leg3 / (terminal_speed_mps / 1000)
        total_time = cruise_time + terminal_time

        for mi in range(n_missiles):
            routes.append({
                "missile_id": f"M-{launcher['id']}-{mi+1:02d}",
                "source_ship": launcher["id"],
                "axis": launcher.get("axis", 1),
                "waypoints": [
                    {"label": "launch", "lon": l_lon, "lat": l_lat},
                    {"label": "wp1", "lon": wp_lon, "lat": wp_lat},
                    {"label": "terminal", "lon": term_lon, "lat": term_lat},
                    {"label": "impact", "lon": t_lon, "lat": t_lat},
                ],
                "legs": [
                    {"from": "launch", "to": "wp1", "distance_km": round(leg1, 1),
                     "speed_mps": missile_speed_mps, "time_s": round(leg1 / (missile_speed_mps / 1000), 1)},
                    {"from": "wp1", "to": "terminal", "distance_km": round(leg2, 1),
                     "speed_mps": missile_speed_mps, "time_s": round(leg2 / (missile_speed_mps / 1000), 1)},
                    {"from": "terminal", "to": "impact", "distance_km": round(leg3, 1),
                     "speed_mps": terminal_speed_mps, "time_s": round(terminal_time, 1)},
                ],
                "total_distance_km": round(leg1 + leg2 + leg3, 1),
                "total_flight_time_s": round(total_time, 1),
                "cruise_time_s": round(cruise_time, 1),
                "terminal_time_s": round(terminal_time, 1),
            })

    flight_times = [r["total_flight_time_s"] for r in routes]
    return {
        "routes": routes,
        "route_summary": {
            "total_routes": len(routes),
            "min_flight_time_s": round(min(flight_times), 1) if flight_times else 0,
            "max_flight_time_s": round(max(flight_times), 1) if flight_times else 0,
            "avg_flight_time_s": round(sum(flight_times) / len(flight_times), 1) if flight_times else 0,
            "spread_s": round(max(flight_times) - min(flight_times), 1) if flight_times else 0,
        },
    }


def calc_tot_synchronization(
    routes: List[Dict],
) -> Dict[str, Any]:
    """Calculate Time-on-Target synchronization schedule.

    All missiles must arrive at the same time -> compute launch delays.
    """
    ship_groups = {}
    for r in routes:
        ship = r["source_ship"]
        if ship not in ship_groups:
            ship_groups[ship] = {"flight_times": [], "missiles": 0, "axis": r.get("axis", 1)}
        ship_groups[ship]["flight_times"].append(r["total_flight_time_s"])
        ship_groups[ship]["missiles"] += 1

    all_times = [r["total_flight_time_s"] for r in routes]
    t_impact = max(all_times) if all_times else 0

    schedule = []
    for ship, info in ship_groups.items():
        avg_time = sum(info["flight_times"]) / len(info["flight_times"])
        delay = t_impact - avg_time
        schedule.append({
            "ship": ship,
            "axis": info["axis"],
            "missiles": info["missiles"],
            "flight_time_s": round(avg_time, 1),
            "launch_delay_s": round(max(0, delay), 1),
            "launch_time_s": round(max(0, delay), 1),
            "arrival_time_s": round(max(0, delay) + avg_time, 1),
            "arrival_error_s": round(abs(max(0, delay) + avg_time - t_impact), 1),
        })

    schedule.sort(key=lambda s: s["launch_time_s"])
    launch_times = [s["launch_time_s"] for s in schedule]
    arrival_errors = [s["arrival_error_s"] for s in schedule]

    return {
        "t_impact_s": round(t_impact, 1),
        "schedule": schedule,
        "sync_metrics": {
            "launch_window_s": round(max(launch_times) - min(launch_times), 1) if launch_times else 0,
            "max_arrival_error_s": round(max(arrival_errors), 1) if arrival_errors else 0,
            "total_missiles": sum(s["missiles"] for s in schedule),
        },
    }
