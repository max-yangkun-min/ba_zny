"""Operations Center editor for the platform questionnaire."""

from fastapi import APIRouter, Depends

from blade_agent.host.questionnaire import Questionnaire
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.onboarding_settings import QuestionnaireSettingsStore, default_questionnaire
from blade_agent.server import deps

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/onboarding", tags=["admin-onboarding"])


@router.get("")
def read_onboarding(
    _admin: AuthenticatedUser = Depends(_require_admin),
    store: QuestionnaireSettingsStore = Depends(deps.get_questionnaire_settings_store),
) -> Questionnaire:
    return store.questionnaire() or default_questionnaire()


@router.put("")
def save_onboarding(
    definition: Questionnaire,
    _admin: AuthenticatedUser = Depends(_require_admin),
    store: QuestionnaireSettingsStore = Depends(deps.get_questionnaire_settings_store),
) -> Questionnaire:
    return store.save(definition)
