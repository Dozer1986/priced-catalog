"""Render job planner with content-hash caching."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from partslib import PARTS
from schema import can_be_together, split_removable, validate_design

DEFAULT_STOP_SIZE = (2048, 1024)
DIM = 0.62  # the room lights, when a light the client picked is on
NOT_IN_PICTURE = {"name", "title", "text", "source", "pm", "taped", "photos"}  # a change here needs no new render


@dataclass(frozen=True)
class RenderJob:
    view_id: str
    view_kind: str  # "view" or "stop"
    name: str       # logical name (e.g. "room", "fin_tile", "opt_upper", "U_lights", "ctx_counter")
    pass_kind: str  # "L", "M", "D", "U", "lit"
    show_groups: tuple[str, ...]
    mask_groups: tuple[str, ...]
    lights_ceiling: float       # multiplier for room ceiling lights (0.0, DIM, or 1.0)
    active_light_opts: tuple[str, ...]  # light option ids turned on
    input_hash: str

    @property
    def filename(self) -> str:
        return f"{self.name}.{self.pass_kind}.exr"

    @property
    def hash_filename(self) -> str:
        return f"{self.name}.{self.pass_kind}.sha256"


def option_is_light(opt: dict[str, Any]) -> bool:
    return any(PARTS[p["part"]].light for p in opt.get("parts") or ())


def option_is_finish(opt: dict[str, Any]) -> bool:
    return opt.get("finish") is not None


def _engine_fingerprint(engine_dir: Path) -> str:
    """Hash engine source files so code edits invalidate stale EXRs."""
    h = hashlib.sha256()
    files = sorted(
        list(engine_dir.glob("*.py")) + list((engine_dir / "partslib").glob("*.py"))
    )
    for p in files:
        if p.name in ("jobs.py", "layers.py", "check_layers.py"):
            continue
        h.update(p.name.encode("utf-8"))
        h.update(p.read_bytes())
    return h.hexdigest()[:16]


def _picture_data(x: Any) -> Any:
    if isinstance(x, dict):
        return {k: _picture_data(v) for k, v in x.items() if k not in NOT_IN_PICTURE}
    return [_picture_data(v) for v in x] if isinstance(x, (list, tuple)) else x


class Plan:
    """What is in the room for each render, shared by the planner, the renderer and the layer cutter."""

    def __init__(self, room: dict[str, Any], design: dict[str, Any]):
        validate_design(design, room)
        self.design, self.room = split_removable(design, room)
        self.options = self.design["options"]
        self.by_id = {o["id"]: o for o in self.options}
        self.fins = [o["id"] for o in self.options if option_is_finish(o)]
        self.lights = [o["id"] for o in self.options if option_is_light(o)]
        self.parts = [o["id"] for o in self.options if o.get("parts")]

    def near(self, oid: str) -> set[str]:
        return set(self.by_id[oid].get("near") or ())

    def lights_in(self, ids: set[str]) -> tuple[str, ...]:
        return tuple(sorted(ids & set(self.lights)))

    def groups(self, ids: set[str]) -> tuple[str, ...]:
        """Object groups to show for these options."""
        out = ["shell", "room_lights"] + [f"thing:{t['id']}" for t in self.room.get("things", [])]
        for oid in sorted(ids):
            if self.by_id[oid].get("finish"):
                out.append(f"fin:{oid}")
            if self.by_id[oid].get("parts"):
                out.append(f"opt:{oid}")
        return tuple(out)

    @staticmethod
    def base_name(ids: set[str]) -> str:
        return "ctx_" + "+".join(sorted(ids)) if ids else "room"

    def lit_ids(self, oid: str) -> set[str] | None:
        """The option, what is near it, and every light that fits with those (with what is near the light)."""
        ids = {oid} | self.near(oid)
        for lid in self.lights:
            more = {lid} | self.near(lid)
            if all(can_be_together(self.design, a, b) for a in ids for b in more):
                ids |= more
        return ids if self.lights_in(ids) else None

    def lit_base_ids(self, oid: str) -> set[str] | None:
        """The same room without the option; None when a light needs the option next to it, so
        that room does not exist (then: the room dimmed plus each light's own render)."""
        ids = self.lit_ids(oid)
        if oid in self.lights:
            return ids
        if any(oid in self.near(lid) for lid in self.lights_in(ids)):
            return None
        return ids - {oid}


def plan_jobs(
    room: dict[str, Any],
    design: dict[str, Any],
    engine_dir: Path | None = None,
    *,
    spp: int = 64,
    pct: int = 100,
    view_filter: set[str] | None = None,
) -> list[RenderJob]:
    """Return the full ordered list of render jobs across views and 360 stops."""
    plan = Plan(room, design)
    engine_fp = _engine_fingerprint(engine_dir or Path(__file__).resolve().parent)
    targets = [("view", v) for v in design.get("views", [])] + [("stop", s) for s in design.get("stops", [])]
    jobs: dict[tuple[str, str, str], RenderJob] = {}

    for vkind, vcfg in targets:
        vid = vcfg["id"]
        if view_filter is not None and vid not in view_filter:
            continue

        def add(name: str, pass_kind: str, ids: set[str], ceiling: float = 1.0,
                lights: tuple[str, ...] = (), mask: tuple[str, ...] = ()) -> None:
            show = plan.groups(ids)
            blob = json.dumps(_picture_data({
                "engine": engine_fp, "room": plan.room, "view_kind": vkind, "view": vcfg, "pass": pass_kind,
                "show": show, "mask": mask, "ceiling_mult": ceiling, "light_opts": lights, "spp": spp, "pct": pct,
                "opts": [[plan.by_id[i].get("parts"), plan.by_id[i].get("finish")] for i in sorted(ids)],
            }), sort_keys=True)
            jobs.setdefault((vid, name, pass_kind), RenderJob(
                view_id=vid, view_kind=vkind, name=name, pass_kind=pass_kind, show_groups=show, mask_groups=mask,
                lights_ceiling=ceiling, active_light_opts=lights,
                input_hash=hashlib.sha256(blob.encode("utf-8")).hexdigest(),
            ))

        add("room", "L", set())
        for fid in plan.fins:
            add(f"fin_{fid}", "L", {fid})
            add(f"fin_{fid}", "M", {fid}, mask=(f"fin:{fid}",))
        for lid in plan.lights:
            add(f"U_{lid}", "U", {lid} | plan.near(lid), 0.0, (lid,))
        for oid in plan.parts:
            near = plan.near(oid)
            add(plan.base_name(near), "L", near)
            add(f"opt_{oid}", "M", {oid} | near, mask=(f"opt:{oid}",))
            add(f"opt_{oid}", "D", {oid} | near)
            add(f"opt_{oid}", "L", {oid} | near)
            lit = plan.lit_ids(oid)
            if lit:
                add(f"opt_{oid}", "lit", lit, DIM, plan.lights_in(lit))
                base = plan.lit_base_ids(oid)
                if base:
                    add(plan.base_name(base), "lit", base, DIM, plan.lights_in(base))
    return list(jobs.values())


def is_cached(job_dir: Path, job: RenderJob) -> bool:
    """Return True iff the output EXR exists and its stored input hash matches."""
    out_dir = job_dir / "gen" / job.view_id
    exr = out_dir / job.filename
    hfile = out_dir / job.hash_filename
    if not exr.exists() or not hfile.exists():
        return False
    return hfile.read_text(encoding="utf-8").strip() == job.input_hash


def pending_jobs(job_dir: Path, jobs: list[RenderJob]) -> list[RenderJob]:
    return [j for j in jobs if not is_cached(job_dir, j)]


def write_hash(job_dir: Path, job: RenderJob) -> None:
    out_dir = job_dir / "gen" / job.view_id
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / job.hash_filename).write_text(job.input_hash + "\n", encoding="utf-8")
