"""Hughes Salvo Model engine for naval surface combat."""
import math
from typing import Any, Dict, List


def salvo_exchange(
    A_ships: float, B_ships: float,
    alpha: float, beta: float,
    d_A: float, d_B: float,
    gamma_A: float, gamma_B: float,
) -> Dict[str, Any]:
    """Single-round salvo exchange using Hughes model.

    alpha: A's offensive power per ship (missiles × hit_prob)
    beta:  B's offensive power per ship
    d_A:   A's defensive power per ship (SAMs × intercept_prob)
    d_B:   B's defensive power per ship
    gamma: staying power (hits to sink one ship)
    """
    # A attacks B
    A_attack = alpha * A_ships
    B_defense = d_B * B_ships
    leaked_to_B = max(0, A_attack - B_defense)
    delta_B = leaked_to_B / gamma_B if gamma_B > 0 else 0

    # B attacks A
    B_attack = beta * B_ships
    A_defense = d_A * A_ships
    leaked_to_A = max(0, B_attack - A_defense)
    delta_A = leaked_to_A / gamma_A if gamma_A > 0 else 0

    saturation_A_to_B = A_attack / max(B_defense, 0.01)
    saturation_B_to_A = B_attack / max(A_defense, 0.01)

    return {
        "A_missiles_fired": round(A_attack, 1),
        "B_defense_used": round(min(B_defense, A_attack), 1),
        "leaked_to_B": round(leaked_to_B, 1),
        "delta_B": round(delta_B, 2),
        "B_missiles_fired": round(B_attack, 1),
        "A_defense_used": round(min(A_defense, B_attack), 1),
        "leaked_to_A": round(leaked_to_A, 1),
        "delta_A": round(delta_A, 2),
        "saturation_A_to_B": round(saturation_A_to_B, 2),
        "saturation_B_to_A": round(saturation_B_to_A, 2),
        "A_defense_saturated": saturation_B_to_A > 1,
        "B_defense_saturated": saturation_A_to_B > 1,
    }


def multi_round_salvo(
    A_ships: float, B_ships: float,
    A_params: Dict, B_params: Dict,
    max_rounds: int = 5,
) -> Dict[str, Any]:
    """Multi-round salvo exchange with ammunition depletion.

    params keys: alpha, beta/alpha, defense, staying_power, total_missiles, total_sams
    """
    alpha = A_params.get("alpha", 6.4)
    beta = B_params.get("alpha", B_params.get("beta", 5.6))
    d_A = A_params.get("defense", 12.8)
    d_B = B_params.get("defense", 8.4)
    gamma_A = A_params.get("staying_power", 3)
    gamma_B = B_params.get("staying_power", 3)

    a_missiles = A_params.get("total_missiles", 64)
    b_missiles = B_params.get("total_missiles", 32)
    a_sams = A_params.get("total_sams", 160)
    b_sams = B_params.get("total_sams", 80)

    a = float(A_ships)
    b = float(B_ships)
    rounds = []

    for rnd in range(1, max_rounds + 1):
        if a <= 0 or b <= 0:
            break
        if a_missiles <= 0 and b_missiles <= 0:
            break

        # Effective alpha limited by remaining missiles
        eff_alpha = min(alpha, a_missiles / max(a, 0.01))
        eff_beta = min(beta, b_missiles / max(b, 0.01))
        eff_dA = min(d_A, a_sams / max(a, 0.01))
        eff_dB = min(d_B, b_sams / max(b, 0.01))

        exch = salvo_exchange(a, b, eff_alpha, eff_beta, eff_dA, eff_dB, gamma_A, gamma_B)

        # Deplete ammunition
        a_missiles_used = exch["A_missiles_fired"]
        b_missiles_used = exch["B_missiles_fired"]
        a_sams_used = exch["A_defense_used"]
        b_sams_used = exch["B_defense_used"]

        a_missiles = max(0, a_missiles - a_missiles_used)
        b_missiles = max(0, b_missiles - b_missiles_used)
        a_sams = max(0, a_sams - a_sams_used)
        b_sams = max(0, b_sams - b_sams_used)

        a_before, b_before = a, b
        a = max(0, a - exch["delta_A"])
        b = max(0, b - exch["delta_B"])

        event = ""
        if exch["B_defense_saturated"]:
            event = f"敌方防御饱和(饱和度{exch['saturation_A_to_B']}x), {round(exch['leaked_to_B'],1)}枚突防"
        if b <= 0:
            event += " 敌方编队全灭"
        elif a <= 0:
            event += " 己方编队全灭"

        rounds.append({
            "round": rnd,
            "A_ships_before": round(a_before, 1), "A_ships_after": round(a, 1),
            "B_ships_before": round(b_before, 1), "B_ships_after": round(b, 1),
            "A_missiles_fired": round(a_missiles_used, 1),
            "B_missiles_fired": round(b_missiles_used, 1),
            "leaked_to_B": round(exch["leaked_to_B"], 1),
            "leaked_to_A": round(exch["leaked_to_A"], 1),
            "A_missiles_remaining": round(a_missiles, 1),
            "B_missiles_remaining": round(b_missiles, 1),
            "saturation_ratio": exch["saturation_A_to_B"],
            "key_event": event.strip(),
        })

    if a <= 0:
        outcome = "防御方胜利"
    elif b <= 0:
        outcome = "攻击方决定性胜利"
    elif a > b:
        outcome = "攻击方优势"
    else:
        outcome = "僵持"

    total_missiles_used = A_params.get("total_missiles", 64) - a_missiles
    return {
        "rounds": rounds,
        "final_result": {
            "A_remaining": round(a, 1), "A_lost": round(A_ships - a, 1),
            "B_remaining": round(b, 1), "B_lost": round(B_ships - b, 1),
            "rounds_played": len(rounds), "outcome": outcome,
            "total_missiles_used": round(total_missiles_used, 1),
            "missile_efficiency": round((B_ships - b) / max(total_missiles_used, 1), 3),
        },
    }


def weapon_target_assignment(
    launchers: List[Dict],
    targets: List[Dict],
    hit_probability: float = 0.8,
) -> Dict[str, Any]:
    """Greedy weapon-target assignment.

    launcher keys: id, axis, missiles, type
    target keys: id, type, priority, defense_per_ship, staying_power
    """
    sorted_targets = sorted(targets, key=lambda t: t.get("priority", 5))
    assignments = []
    launcher_remaining = {l["id"]: l.get("missiles", 8) for l in launchers}
    launcher_axis = {l["id"]: l.get("axis", 1) for l in launchers}

    for tgt in sorted_targets:
        defense = tgt.get("defense_per_ship", 8)
        gamma = tgt.get("staying_power", 3)
        # Missiles needed: enough to overwhelm defense and deliver gamma hits
        # N × hit_prob - defense >= gamma  →  N >= (gamma + defense) / hit_prob
        needed = math.ceil((gamma + defense) / max(hit_probability, 0.01))
        needed = max(needed, 4)

        assigned_from = []
        total_assigned = 0
        # Spread across axes for multi-direction arrival
        for lid in sorted(launcher_remaining.keys(), key=lambda x: -launcher_remaining[x]):
            if total_assigned >= needed:
                break
            avail = launcher_remaining[lid]
            give = min(avail, needed - total_assigned)
            if give > 0:
                assigned_from.append({"ship": lid, "axis": launcher_axis[lid], "missiles": give})
                launcher_remaining[lid] -= give
                total_assigned += give

        # Expected kills
        leaked = max(0, total_assigned * hit_probability - defense)
        p_kill = 1 - max(0, 1 - leaked / gamma) if gamma > 0 else 1
        assignments.append({
            "target_id": tgt["id"], "target_type": tgt.get("type", "unknown"),
            "priority": tgt.get("priority", 5),
            "required_missiles": needed, "assigned_missiles": total_assigned,
            "assigned_from": assigned_from,
            "expected_hits": round(leaked, 1), "expected_kill_prob": round(min(p_kill, 1), 3),
        })

    total_assigned = sum(a["assigned_missiles"] for a in assignments)
    total_available = sum(l.get("missiles", 8) for l in launchers)
    return {
        "assignments": assignments,
        "summary": {
            "total_missiles_assigned": total_assigned,
            "total_missiles_available": total_available,
            "missiles_reserve": total_available - total_assigned,
            "all_targets_covered": all(a["assigned_missiles"] >= a["required_missiles"] for a in assignments),
        },
    }
