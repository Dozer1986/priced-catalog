"""Room Studio phase 2 solver package."""

from .merge import merge_room
from .observations import (
    DEFAULT_FOCAL_MM_EQ,
    OUTLET_SIZE,
    ValidationError,
    extract_exif_focal_mm_eq,
    load_observations,
    validate_observations,
)
from .proof import render_proof
from .solve import RefusalError, SolveResult, solve_room

__all__ = [
    "DEFAULT_FOCAL_MM_EQ",
    "OUTLET_SIZE",
    "RefusalError",
    "SolveResult",
    "ValidationError",
    "extract_exif_focal_mm_eq",
    "load_observations",
    "merge_room",
    "render_proof",
    "solve_room",
    "validate_observations",
]
