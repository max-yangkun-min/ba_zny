from __future__ import annotations

import logging

log = logging.getLogger(__name__)


def log_chat_send_setup_timing(
    session_id: str,
    *,
    projection_bootstrap_ms: float,
    total_setup_ms: float,
) -> None:
    log.info(
        "chat_send setup timing session=%s projection_bootstrap_ms=%.3f total_setup_ms=%.3f",
        session_id,
        projection_bootstrap_ms,
        total_setup_ms,
    )


def log_chat_send_run_timing(
    session_id: str,
    *,
    scenario_init_ms: float,
    whatif_plan_ms: float,
    switch_mode_ms: float,
    whatif_apply_ms: float,
    replay_gate_ms: float,
    before_engine_chat_ms: float,
) -> None:
    log.info(
        "chat_send run timing session=%s scenario_init_ms=%.3f whatif_plan_ms=%.3f switch_mode_ms=%.3f whatif_apply_ms=%.3f replay_gate_ms=%.3f before_engine_chat_ms=%.3f",
        session_id,
        scenario_init_ms,
        whatif_plan_ms,
        switch_mode_ms,
        whatif_apply_ms,
        replay_gate_ms,
        before_engine_chat_ms,
    )
