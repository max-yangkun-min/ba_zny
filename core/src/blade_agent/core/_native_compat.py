"""Runtime compatibility hooks for Cython-compiled modules."""

from __future__ import annotations

from types import FunctionType


def configure_pydantic_for_native_functions() -> None:
    """Teach Pydantic that Cython function descriptors are class methods.

    Pydantic ignores regular Python functions while inspecting a model class
    namespace.  Cython uses its own function type, which must be registered via
    Pydantic's supported ``ignored_types`` configuration before model classes
    are created.
    """

    native_function_type = type(configure_pydantic_for_native_functions)
    if native_function_type is FunctionType:
        return

    from pydantic import BaseModel

    ignored_types = tuple(BaseModel.model_config.get("ignored_types", ()))
    if native_function_type not in ignored_types:
        BaseModel.model_config["ignored_types"] = (
            *ignored_types,
            native_function_type,
        )
