"""Tests for job planning and input-hash cache skipping."""
from __future__ import annotations

import copy
import json
from pathlib import Path

from jobs import Plan, pending_jobs, plan_jobs, write_hash

EXAMPLE_DIR = Path(__file__).resolve().parent.parent / "example"
ENGINE_DIR = Path(__file__).resolve().parent.parent


def test_job_plan_and_hash_cache(tmp_path: Path):
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))

    jobs = plan_jobs(room, design, ENGINE_DIR, spp=64)
    views_in_jobs = {j.view_id for j in jobs}
    assert views_in_jobs == {"sink", "counter", "middle"}

    # Before rendering, all jobs are pending
    assert len(pending_jobs(tmp_path, jobs)) == len(jobs)

    # Mark one job rendered with its hash -> it should be skipped even with old mtime
    j0 = jobs[0]
    exr = tmp_path / "gen" / j0.view_id / j0.filename
    exr.parent.mkdir(parents=True, exist_ok=True)
    exr.write_bytes(b"fake-exr")
    write_hash(tmp_path, j0)
    rem = pending_jobs(tmp_path, jobs)
    assert len(rem) == len(jobs) - 1
    assert j0 not in rem

    # Changing a relevant input invalidates its hash
    room2 = copy.deepcopy(room)
    room2["ceiling"]["value"] = 100
    jobs2 = plan_jobs(room2, design, ENGINE_DIR, spp=64)
    assert jobs2[0].input_hash != j0.input_hash
    assert len(pending_jobs(tmp_path, jobs2)) == len(jobs2)

    # Words and prices are not in the picture
    design2 = copy.deepcopy(design)
    design2["options"][0].update(name="New name", hours=99)
    assert [j.input_hash for j in plan_jobs(room, design2, ENGINE_DIR, spp=64)] == [j.input_hash for j in jobs]


def test_lit_render_and_its_base_differ_by_the_option_only():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    upper = next(o for o in design["options"] if o["id"] == "upper")
    upper["near"] = ["counter"]
    plan = Plan(room, design)
    assert plan.lit_ids("counter") - plan.lit_base_ids("counter") == {"counter"}
    # the light hangs under `upper`: no render of the light without it
    assert plan.lit_base_ids("upper") is None
    planned = {(j.name, j.pass_kind) for j in plan_jobs(room, design, ENGINE_DIR)}
    assert all((plan.base_name(b), "lit") in planned for o in plan.parts if plan.lit_ids(o)
               for b in [plan.lit_base_ids(o)] if b is not None)
