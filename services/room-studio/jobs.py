"""Render job planner with content-hash caching."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from partslib import PARTS
from schema import can_be_together, validate_design

DEFAULT_STOP_SIZE = (2048, 1024)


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
    crop_from_mask: str | None  # optional mask job name (without pass) to crop around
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


def _job_hash(
    room: dict[str, Any],
    view_cfg: dict[str, Any],
    view_kind: str,
    name: str,
    pass_kind: str,
    show_groups: tuple[str, ...],
    mask_groups: tuple[str, ...],
    lights_ceiling: float,
    active_light_opts: tuple[str, ...],
    options_by_id: dict[str, dict[str, Any]],
    spp: int,
    pct: int,
    engine_fp: str,
    crop_mask: str | None = None,
) -> str:
    relevant_opts = {}
    for g in show_groups:
        if g.startswith(("opt:", "fin:", "light:")):
            oid = g.split(":", 1)[1]
            if oid in options_by_id:
                relevant_opts[oid] = options_by_id[oid]
    payload = {
        "engine": engine_fp,
        "room": room,
        "view_kind": view_kind,
        "view": view_cfg,
        "name": name,
        "pass": pass_kind,
        "show": show_groups,
        "mask": mask_groups,
        "ceiling_mult": lights_ceiling,
        "light_opts": active_light_opts,
        "opts": relevant_opts,
        "spp": spp if pass_kind in ("L", "U", "lit") else (1 if pass_kind == "D" else 16),
        "pct": pct,
        "crop": crop_mask,
    }
    blob = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()


def plan_jobs(
    room: dict[str, Any],
    design: dict[str, Any],
    engine_dir: Path | None = None,
    *,
    spp: int = 64,
    pct: int = 100,
    dim: float = 0.62,
    view_filter: set[str] | None = None,
) -> list[RenderJob]:
    """Return the full ordered list of render jobs across views and 360 stops."""
    validate_design(design, room)
    if engine_dir is None:
        engine_dir = Path(__file__).resolve().parent
    engine_fp = _engine_fingerprint(engine_dir)

    options = design.get("options", [])
    by_id = {o["id"]: o for o in options}
    room_thing_ids = [th["id"] for th in room.get("things", [])]

    light_opts = [o for o in options if option_is_light(o)]
    fin_opts = [o for o in options if option_is_finish(o)]
    part_opts = [o for o in options if o.get("parts")]

    def base_groups_for(active_ids: tuple[str, ...]) -> tuple[str, ...]:
        removed = set()
        for oid in active_ids:
            removed.update(by_id[oid].get("remove") or ())
        grps = ["shell", "room_lights"] + [f"thing:{tid}" for tid in room_thing_ids if tid not in removed]
        for oid in active_ids:
            o = by_id[oid]
            if o.get("finish"):
                grps.append(f"fin:{oid}")
            if o.get("parts"):
                grps.append(f"opt:{oid}")
        return tuple(grps)

    def near_closure(oid: str) -> tuple[str, ...]:
        seen: list[str] = []
        for nid in by_id[oid].get("near") or ():
            if nid not in seen:
                seen.append(nid)
        return tuple(sorted(seen))

    targets: list[tuple[str, str, dict[str, Any]]] = [
        ("view", v["id"], v) for v in design.get("views", [])
    ] + [
        ("stop", s["id"], s) for s in design.get("stops", [])
    ]
    if view_filter is not None:
        targets = [t for t in targets if t[1] in view_filter]

    jobs: list[RenderJob] = []

    def add_job(vkind, vid, vcfg, name, pk, show_g, mask_g, ceil_m, act_lights, crop_mask=None):
        h = _job_hash(
            room, vcfg, vkind, name, pk, show_g, mask_g, ceil_m, act_lights,
            by_id, spp, pct, engine_fp, crop_mask,
        )
        jobs.append(RenderJob(
            view_id=vid,
            view_kind=vkind,
            name=name,
            pass_kind=pk,
            show_groups=show_g,
            mask_groups=mask_g,
            lights_ceiling=ceil_m,
            active_light_opts=act_lights,
            crop_from_mask=crop_mask,
            input_hash=h,
        ))

    for vkind, vid, vcfg in targets:
        # 1. Bare room
        bare = base_groups_for(())
        add_job(vkind, vid, vcfg, "room", "L", bare, (), 1.0, ())
        add_job(vkind, vid, vcfg, "room", "D", bare, (), 1.0, ())

        # 2. Finishes
        for fo in fin_opts:
            fid = fo["id"]
            sg = base_groups_for((fid,))
            add_job(vkind, vid, vcfg, f"fin_{fid}", "L", sg, (), 1.0, ())
            add_job(vkind, vid, vcfg, f"fin_{fid}", "M", sg, (f"fin:{fid}",), 1.0, ())
            add_job(vkind, vid, vcfg, f"fin_{fid}", "D", sg, (), 1.0, ())

        # 3. Unique near-contexts (without the option itself)
        seen_ctx: set[tuple[str, ...]] = set()
        for po in part_opts:
            ctx = near_closure(po["id"])
            if ctx and ctx not in seen_ctx:
                seen_ctx.add(ctx)
                cname = "ctx_" + "+".join(ctx)
                sg = base_groups_for(ctx)
                add_job(vkind, vid, vcfg, cname, "L", sg, (), 1.0, ())
                compat_lights = tuple(
                    lo["id"] for lo in light_opts
                    if all(can_be_together(design, lo["id"], cid) for cid in ctx)
                )
                if compat_lights:
                    lit_ids = tuple(sorted(set(ctx) | set(compat_lights) | {
                        nid for lid in compat_lights for nid in near_closure(lid)
                    }))
                    add_job(vkind, vid, vcfg, cname, "lit", base_groups_for(lit_ids), (), dim, compat_lights)

        # 4. Light-strip isolated :U passes
        for lo in light_opts:
            lid = lo["id"]
            ctx = near_closure(lid)
            active = tuple(sorted(set(ctx) | {lid}))
            sg = base_groups_for(active)
            add_job(vkind, vid, vcfg, f"U_{lid}", "U", sg, (), 0.0, (lid,))

        # 5. Option parts (:M, :D, :L, and :lit when compatible lights exist)
        for po in part_opts:
            oid = po["id"]
            ctx = near_closure(oid)
            active = tuple(sorted(set(ctx) | {oid}))
            sg = base_groups_for(active)
            add_job(vkind, vid, vcfg, f"opt_{oid}", "M", sg, (f"opt:{oid}",), 1.0, ())
            add_job(vkind, vid, vcfg, f"opt_{oid}", "D", sg, (), 1.0, ())
            add_job(vkind, vid, vcfg, f"opt_{oid}", "L", sg, (), 1.0, ())

            compat_lights = tuple(lo["id"] for lo in light_opts if can_be_together(design, oid, lo["id"]))
            if compat_lights:
                lit_ids = tuple(sorted(
                    set(active) | set(compat_lights) | {
                        nid for lid in compat_lights for nid in near_closure(lid)
                    }
                ))
                add_job(
                    vkind, vid, vcfg, f"opt_{oid}", "lit",
                    base_groups_for(lit_ids), (), dim, compat_lights,
                )

    return jobs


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
