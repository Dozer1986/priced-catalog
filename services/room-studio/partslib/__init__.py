"""Registry of parametric room parts and surface finishes.

A new room type only needs a new module inside ``partslib/`` that calls
``register_part`` / ``register_finish``. Modules here must not import ``bpy``
at import time so validation, job planning, and tests run without Blender.
"""
from __future__ import annotations

import importlib
import inspect
import pkgutil
from dataclasses import dataclass, field
from typing import Any, Callable


@dataclass(frozen=True)
class PartSpec:
    name: str
    default_size: tuple[float, float, float]  # (W, D, H) in inches
    resizable: tuple[bool, bool, bool]  # whether (W, D, H) may differ from default
    build: Callable[..., list[Any]]
    solid: bool = True
    surface_mount: bool = False  # e.g. outlet plate: furniture may sit in front of it
    light: bool = False
    ceiling_mounted: bool = False
    extra_params: tuple[str, ...] = field(default_factory=tuple)


@dataclass(frozen=True)
class FinishSpec:
    name: str
    build: Callable[..., list[Any]]

    @property
    def option_params(self) -> set[str] | None:
        """What an option may set besides wall, from and to; None for a finish of the room's own surfaces."""
        names = set(inspect.signature(self.build).parameters)
        return names - {"wall", "openings", "z_from", "z_to", "group"} if "z_from" in names else None


PARTS: dict[str, PartSpec] = {}
FINISHES: dict[str, FinishSpec] = {}


def register_part(
    name: str,
    default_size: tuple[float, float, float],
    resizable: tuple[bool, bool, bool],
    *,
    solid: bool = True,
    surface_mount: bool = False,
    light: bool = False,
    ceiling_mounted: bool = False,
    extra_params: tuple[str, ...] = (),
):
    """Decorator registering a part builder in ``PARTS``."""
    def deco(fn: Callable[..., list[Any]]):
        if name in PARTS:
            raise ValueError(f"Duplicate part registration: {name}")
        PARTS[name] = PartSpec(
            name=name,
            default_size=tuple(float(x) for x in default_size),
            resizable=tuple(bool(x) for x in resizable),
            build=fn,
            solid=solid,
            surface_mount=surface_mount,
            light=light,
            ceiling_mounted=ceiling_mounted,
            extra_params=tuple(extra_params),
        )
        return fn
    return deco


def register_finish(name: str):
    """Decorator registering a finish builder in ``FINISHES``."""
    def deco(fn: Callable[..., list[Any]]):
        if name in FINISHES:
            raise ValueError(f"Duplicate finish registration: {name}")
        FINISHES[name] = FinishSpec(name=name, build=fn)
        return fn
    return deco


def _discover() -> None:
    for mod in pkgutil.iter_modules(__path__):
        if not mod.name.startswith("_"):
            importlib.import_module(f"{__name__}.{mod.name}")


_discover()
