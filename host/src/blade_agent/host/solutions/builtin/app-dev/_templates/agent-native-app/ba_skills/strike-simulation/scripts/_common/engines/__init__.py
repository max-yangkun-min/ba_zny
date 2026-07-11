"""Naval combat calculation engines."""
from .naval_formation import (
    build_ring_formation,
    build_sector_screen,
    build_strike_formation,
    evaluate_coverage,
    distance,
    polar_to_cartesian,
)
from .ballistic import calc_missile_trajectory
from .intercept import (
    calc_intercept_envelope,
    simulate_layered_defense,
    assess_directional_threat,
)
from .sonar import (
    calc_sonar_performance,
    calc_search_efficiency,
    simulate_submarine_penetration,
    assess_penetration_all_bearings,
)
from .salvo import (
    salvo_exchange,
    multi_round_salvo,
    weapon_target_assignment,
)
from .missile_route import (
    plan_missile_routes,
    calc_tot_synchronization,
)
from .missile_types import (
    MISSILE_CATALOG,
    SHIP_LOADOUTS,
    get_ship_loadout,
    assign_combo,
    calc_combo_bonus,
    calc_total_cost,
    generate_3d_trajectories,
)
from .plot_utils import (
    setup_chinese_font,
    save_fig,
    save_markdown,
    make_output_dir,
)
