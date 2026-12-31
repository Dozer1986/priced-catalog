"""Render job planner with content-hash caching."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from partslib import PARTS
from schema import WALK_FRAMES, can_be_together, expr_vars, selected, split_removable, validate_design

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
    walk_frame: int | None = None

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
    """Hash the engine files that make the picture, so code edits invalidate stale EXRs."""
    h = hashlib.sha256()
    for p in [*(engine_dir / f for f in ("render.py", "scene.py", "schema.py")),
              *sorted((engine_dir / "partslib").glob("*.py"))]:
        h.update(p.name.encode("utf-8"))
        h.update(p.read_bytes())
    return h.hexdigest()[:16]


def _walk_fingerprint(engine_dir: Path) -> str:
    """Hash ``walk.py`` separately so walk edits only invalidate walk EXRs."""
    wp = engine_dir / "walk.py"
    return hashlib.sha256(wp.read_bytes()).hexdigest()[:16] if wp.is_file() else ""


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
        # Paint first: boards and tile stand out from the wall, over the edge of the paint next to them
        self.fins = sorted((o["id"] for o in self.options if option_is_finish(o)),
                           key=lambda i: self.by_id[i]["finish"]["kind"] != "wall_paint")
        self.lights = [o["id"] for o in self.options if option_is_light(o)]
        self.parts = [o["id"] for o in self.options if o.get("parts")]

        # What else is in an option's picture, unless something it shares the picture with rules it out:
        # - a room thing that is there whenever the option is (their shadows are one), or that its light hangs on
        # - the wall and floor finishes of the first look with the option, for the color of the light on it
        keeps = [k for k in self.by_id if k.startswith("keep_")]
        looks = [selected(self.design, [*look["options"], *keeps]) for look in self.design.get("looks") or ()]
        #   (by day of any look, with the lights on of one with a light)
        lit_looks = [on for on in looks if on & set(self.lights)]
        self.extra, self.extra_lit = (
            {oid: self._always(self.by_id[oid], keeps)
             | (next((on for on in some if oid in on), set()) & set(self.fins)) for oid in self.parts}
            for some in (looks, lit_looks + looks))

    def _always(self, opt: dict[str, Any], keeps: list[str]) -> set[str]:
        if opt["id"] in keeps:
            return set()
        return {k for k in keeps if self._hangs_on(opt, self.by_id[k]["parts"][0]) or not any(
            can_be_together(self.design, opt["id"], x) for x in expr_vars(self.by_id[k]["needs"]))}

    @staticmethod
    def _hangs_on(opt: dict[str, Any], thing: dict[str, Any]) -> bool:
        """A light of the option is right under the thing."""
        return any(
            PARTS[p["part"]].light and p["wall"] == thing["wall"] and abs(p["z"] - thing["z"]) < 2
            and thing["at"] - 1 < p["at"] < thing["at"] + (thing.get("size") or PARTS[thing["part"]].default_size)[0]
            for p in opt.get("parts") or ())

    def near(self, oid: str, lit: bool = False) -> set[str]:
        ids = set(self.by_id[oid].get("near") or ())
        return ids | self._fitting((self.extra_lit if lit else self.extra).get(oid, set()), ids | {oid})

    def dimmed_name(self, oid: str) -> str:
        """The day render that is dimmed for its picture with the lights on."""
        return f"opt_{oid}" if self.near(oid, True) == self.near(oid) else f"opt_{oid}_in_lit_look"

    def _fitting(self, extra: set[str], ids: set[str]) -> set[str]:
        return {k for k in extra if all(can_be_together(self.design, k, i) for i in ids)}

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
        ids = {oid} | self.near(oid, True)
        for lid in self.lights:
            more = {lid} | set(self.by_id[lid].get("near") or ())
            if all(can_be_together(self.design, a, b) for a in ids for b in more):
                ids |= more | self._fitting(self.extra_lit[lid], ids | more)
        return ids if self.lights_in(ids) else None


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
            add(f"U_{lid}", "U", {lid} | plan.near(lid, True), 0.0, (lid,))
        for oid in plan.parts:
            near = plan.near(oid)
            add(plan.base_name(near), "L", near)
            add(f"opt_{oid}", "M", {oid} | near, mask=(f"opt:{oid}",))
            add(f"opt_{oid}", "D", {oid} | near)
            add(f"opt_{oid}", "L", {oid} | near)
            if plan.lights:
                near = plan.near(oid, True)
                add(plan.base_name(near), "L", near)
                add(plan.dimmed_name(oid), "L", {oid} | near)
            lit = plan.lit_ids(oid)
            if lit:
                add(f"opt_{oid}", "lit", lit, DIM, plan.lights_in(lit))

    wcfg = design.get("walk")
    if wcfg is not None:
        wvid = wcfg["view"]
        if view_filter is None or wvid in view_filter:
            wvcfg = next(v for v in design["views"] if v["id"] == wvid)
            keeps = {k for k in plan.by_id if k.startswith("keep_")}
            base_name = plan.base_name(keeps)
            base_show = plan.groups(keeps)
            base_blob = json.dumps(_picture_data({
                "engine": engine_fp, "room": plan.room, "view_kind": "view", "view": wvcfg, "pass": "L",
                "show": base_show, "mask": (), "ceiling_mult": 1.0, "light_opts": (), "spp": spp, "pct": pct,
                "opts": [[plan.by_id[i].get("parts"), plan.by_id[i].get("finish")] for i in sorted(keeps)],
            }), sort_keys=True)
            jobs.setdefault((wvid, base_name, "L"), RenderJob(
                view_id=wvid, view_kind="view", name=base_name, pass_kind="L", show_groups=base_show, mask_groups=(),
                lights_ceiling=1.0, active_light_opts=(),
                input_hash=hashlib.sha256(base_blob.encode("utf-8")).hexdigest(),
            ))
            walk_fp = _walk_fingerprint(engine_dir or Path(__file__).resolve().parent)
            walk_show = base_show + ("walk",)
            for i in range(WALK_FRAMES):
                wname = f"walk_{i:02d}"
                for pass_kind, mask in (("L", ()), ("M", ("walk",)), ("D", ())):
                    wblob = json.dumps(_picture_data({
                        "engine": engine_fp, "walk_engine": walk_fp, "room": plan.room, "view_kind": "view",
                        "view": wvcfg, "pass": pass_kind, "show": walk_show, "mask": mask, "ceiling_mult": 1.0,
                        "light_opts": (), "spp": spp, "pct": pct, "walk": wcfg, "walk_frame": i,
                        "opts": [[plan.by_id[k].get("parts"), plan.by_id[k].get("finish")] for k in sorted(keeps)],
                    }), sort_keys=True)
                    jobs[(wvid, wname, pass_kind)] = RenderJob(
                        view_id=wvid, view_kind="view", name=wname, pass_kind=pass_kind,
                        show_groups=walk_show, mask_groups=mask, lights_ceiling=1.0, active_light_opts=(),
                        input_hash=hashlib.sha256(wblob.encode("utf-8")).hexdigest(), walk_frame=i,
                    )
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


def select_render_jobs(
    room: dict[str, Any],
    design: dict[str, Any],
    engine_dir: Path | None = None,
    *,
    job_dir: Path | None = None,
    walk: bool = False,
    force: bool = False,
    spp: int = 64,
    pct: int = 100,
    view_filter: set[str] | None = None,
) -> tuple[list[RenderJob], list[RenderJob]]:
    """Return ``(planned, todo)`` jobs for either main renders (``walk=False``) or ``--walk``."""
    all_jobs = plan_jobs(room, design, engine_dir, spp=spp, pct=pct, view_filter=view_filter)
    if not walk:
        planned = [j for j in all_jobs if j.walk_frame is None]
        todo = planned if (force or job_dir is None) else pending_jobs(job_dir, planned)
        return planned, todo

    wcfg = design.get("walk")
    if wcfg is None:
        return [], []

    plan = Plan(room, design)
    keeps = {k for k in plan.by_id if k.startswith("keep_")}
    base_key = (wcfg["view"], plan.base_name(keeps), "L")
    base_job = next((j for j in all_jobs if (j.view_id, j.name, j.pass_kind) == base_key), None)
    walk_jobs = [j for j in all_jobs if j.walk_frame is not None]
    planned = ([base_job] if base_job is not None else []) + walk_jobs

    if job_dir is None:
        return planned, planned
    base_todo = [base_job] if (base_job is not None and not is_cached(job_dir, base_job)) else []
    walk_todo = walk_jobs if force else pending_jobs(job_dir, walk_jobs)
    return planned, base_todo + walk_todo


def write_hash(job_dir: Path, job: RenderJob) -> None:
    out_dir = job_dir / "gen" / job.view_id
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / job.hash_filename).write_text(job.input_hash + "\n", encoding="utf-8")
