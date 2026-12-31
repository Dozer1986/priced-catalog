"""Tests for job planning and input-hash cache skipping."""
from __future__ import annotations

import copy
import json
from pathlib import Path

from jobs import Plan, pending_jobs, plan_jobs, select_render_jobs, write_hash
from schema import can_be_together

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


def test_option_is_pictured_with_its_looks_finishes_and_what_its_light_hangs_on():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    plan = Plan(room, design)
    for oid in plan.parts:
        look = next((lk for lk in design["looks"] if oid in lk["options"]), None)
        if look:
            assert set(look["options"]) & set(plan.fins) <= plan.near(oid)
        # nothing in one picture rules another thing in it out
        for ids in filter(None, ({oid} | plan.near(oid), plan.lit_ids(oid))):
            assert all(can_be_together(plan.design, a, b) for a in ids for b in ids if a != b)


def test_walk_plan_keeps_other_fingerprints_unchanged():
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design_with = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    design_without = copy.deepcopy(design_with)
    design_without["walk"] = None

    jobs_without = plan_jobs(room, design_without, ENGINE_DIR, spp=64)
    jobs_with = plan_jobs(room, design_with, ENGINE_DIR, spp=64)

    by_key_without = {(j.view_id, j.name, j.pass_kind): j.input_hash for j in jobs_without}
    by_key_with = {(j.view_id, j.name, j.pass_kind): j.input_hash for j in jobs_with}

    for key, h in by_key_without.items():
        assert by_key_with[key] == h, f"Fingerprint changed for {key}"

    walk_jobs = [j for j in jobs_with if j.walk_frame is not None]
    assert len(walk_jobs) == 27 * 3
    assert {j.view_id for j in walk_jobs} == {design_with["walk"]["view"]}
    assert {j.pass_kind for j in walk_jobs} == {"L", "M", "D"}
    assert {j.walk_frame for j in walk_jobs} == set(range(27))


def test_select_render_jobs_splits_main_and_walk(tmp_path: Path):
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))

    main_planned, main_todo = select_render_jobs(room, design, ENGINE_DIR, job_dir=tmp_path, walk=False, spp=64)
    assert main_planned and main_todo == main_planned
    assert all(j.walk_frame is None for j in main_planned)

    # Walk selection includes walk frames + missing base room
    walk_planned, walk_todo = select_render_jobs(room, design, ENGINE_DIR, job_dir=tmp_path, walk=True, spp=64)
    assert len([j for j in walk_planned if j.walk_frame is None]) == 1
    assert len([j for j in walk_planned if j.walk_frame is not None]) == 27 * 3
    assert len(walk_todo) == len(walk_planned)

    # Once base room is cached, --walk skips re-rendering it (even with --force)
    base_job = next(j for j in walk_planned if j.walk_frame is None)
    exr = tmp_path / "gen" / base_job.view_id / base_job.filename
    exr.parent.mkdir(parents=True, exist_ok=True)
    exr.write_bytes(b"fake-exr")
    write_hash(tmp_path, base_job)

    _, walk_todo_after = select_render_jobs(room, design, ENGINE_DIR, job_dir=tmp_path, walk=True, force=True, spp=64)
    assert all(j.walk_frame is not None for j in walk_todo_after)
    assert len(walk_todo_after) == 27 * 3

    design_no_walk = copy.deepcopy(design)
    design_no_walk["walk"] = None
    p0, t0 = select_render_jobs(room, design_no_walk, ENGINE_DIR, job_dir=tmp_path, walk=True, spp=64)
    assert p0 == [] and t0 == []
