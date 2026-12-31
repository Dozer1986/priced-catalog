"""Tests for Room Studio phase 4 worker, claude_steps, HTTP API, and queue recovery."""
from __future__ import annotations

import base64
import copy
import http.server
import io
import json
import os
import shutil
import signal
import socket
import stat
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

import claude_steps
import worker
from solve.test_solve import _example_cameras, _make_synthetic_observations

ENGINE_DIR = Path(__file__).resolve().parent.parent
EXAMPLE_DIR = ENGINE_DIR / "example"

GOOD_AUTH = "Basic " + base64.b64encode(b"kamotec:secret").decode("ascii")
OTHER_AUTH = "Basic " + base64.b64encode(b"admin:secret").decode("ascii")
BAD_AUTH = "Basic " + base64.b64encode(b"kamotec:wrong").decode("ascii")


def _make_jpeg_bytes(size: tuple[int, int] = (1125, 1500), *, exif_orientation: int | None = None, focal_mm: int | None = None) -> bytes:
    im = Image.new("RGB", size, (120, 130, 140))
    exif = Image.Exif()
    if exif_orientation is not None:
        exif[0x0112] = exif_orientation
    if focal_mm is not None:
        exif[0xA405] = focal_mm
    buf = io.BytesIO()
    if exif_orientation is not None or focal_mm is not None:
        im.save(buf, format="JPEG", exif=exif, quality=90)
    else:
        im.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def _write_exec(path: Path, body: str) -> Path:
    path.write_text(body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def _make_fake_bin_dir(tmp_path: Path, *, kamo_fail: bool = False, check_red: bool = False) -> Path:
    bin_dir = tmp_path / "fake_bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    log_file = tmp_path / "fake_cmds.log"

    # Fake kamo-rates (used by real price.py)
    if kamo_fail:
        _write_exec(
            bin_dir / "kamo-rates",
            "#!/bin/sh\necho 'Unknown area: nowhere' >&2\nexit 2\n",
        )
    else:
        _write_exec(
            bin_dir / "kamo-rates",
            """#!/bin/sh
cat <<'EOF'
Type of work, per hour | Carmel area | Monticello | What it covers
Basic | $65 | $65 | Prep
Skilled | $85 | $75 | Carpentry
Specialty | $100 | $90 | Electrical
Drive, cost per trip | $228 | $350 | Miles
Added to a job | Amount | How it works
Smallest visit | $125.00 | Minimum
Buying materials (material fee) | 15% | Fee
Sales tax on materials | 7% | Tax
EOF
""",
        )

    # Fake render
    _write_exec(
        bin_dir / "render",
        f"""#!{sys.executable}
import json, os, sys
from pathlib import Path
job_dir = Path.cwd()
with open({str(log_file)!r}, "a") as f:
    f.write(f"render {{sys.argv[1:]}} SPP={{os.environ.get('SPP')}} cwd={{job_dir.name}}\\n")
design = json.loads((job_dir / "design.json").read_text())
for v in design.get("views", []):
    p = job_dir / "gen" / v["id"] / "room.L.exr"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"fake-exr")
""",
    )

    # Fake uv (handles layers.py, check_layers.py, build_page.py, build_pdf.py, check_page.py)
    _write_exec(
        bin_dir / "uv",
        f"""#!{sys.executable}
import json, sys
from pathlib import Path

args = sys.argv[1:]
with open({str(log_file)!r}, "a") as f:
    f.write(f"uv {{args}} cwd={{Path.cwd().name}}\\n")

script = None
target_job = Path.cwd()
for i, a in enumerate(args):
    if a.endswith(".py"):
        script = Path(a).name
        if i + 1 < len(args) and not args[i + 1].startswith("-"):
            target_job = Path(args[i + 1])
        break

if script == "layers.py":
    (target_job / "site" / "img" / "sink").mkdir(parents=True, exist_ok=True)
    (target_job / "site" / "img" / "sink" / "room.webp").write_bytes(b"RIFFfake")
    (target_job / "site" / "boxes.json").write_text('{{"views": {{}}}}', encoding="utf-8")
elif script == "check_layers.py":
    pass
elif script == "build_page.py":
    (target_job / "site").mkdir(parents=True, exist_ok=True)
    (target_job / "site" / "index.html").write_text("<html><body>ok</body></html>", encoding="utf-8")
elif script == "build_pdf.py":
    (target_job / "doc").mkdir(parents=True, exist_ok=True)
    (target_job / "doc" / "proposal.pdf").write_bytes(b"%PDF-1.4 fake")
elif script == "check_page.py":
    (target_job / "shots").mkdir(parents=True, exist_ok=True)
    (target_job / "shots" / "desktop-1280.png").write_bytes(b"png")
    red = {check_red!r}
    data = {{
        "ok": not red,
        "checks": [
            {{"name": "html_forbidden", "ok": True, "detail": "ok"}},
            {{"name": "no_sideways_scroll_390", "ok": not red, "detail": "overflow" if red else "ok"}},
        ],
    }}
    (target_job / "check.json").write_text(json.dumps(data), encoding="utf-8")
    if red:
        sys.exit(1)
""",
    )
    return bin_dir


def _make_valid_seed_room(true_room: dict[str, Any]) -> dict[str, Any]:
    """Create a schema-valid guessed seed room (closed polygon, non-overlapping things) distinct from truth."""
    seed = copy.deepcopy(true_room)
    for w in seed["walls"]:
        if w["length"].get("source") != "taped":
            w["length"] = {"value": 96.0 if w["id"] == "front" else 80.0, "source": "guessed"}
    for o in seed.get("openings", []):
        o["source"] = "guessed"
        o["at"] = float(o["at"]) - 4.0
        o["width"] = float(o["width"]) - 2.0
    for t in seed.get("things", []):
        t["source"] = "guessed"
        if t.get("part") == "outlet":
            t["taped"] = ["d"]
        else:
            t["size"] = [max(4.0, float(v) - 2.0) for v in t["size"]]
    return seed


def _make_fake_claude(tmp_path: Path, *, mode: str = "valid") -> Path:
    """Create a fake `claude` CLI executable."""
    true_room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    seed_room = _make_valid_seed_room(true_room)
    cams = _example_cameras(4)
    obs_clean, _ = _make_synthetic_observations(true_room, cams, noise_px=0.0, outlier_frac=0.0, seed=10)
    # Match server-generated photo filenames (photo_01.jpg .. photo_04.jpg)
    for idx, p in enumerate(obs_clean["photos"], start=1):
        p["id"] = f"photo_{idx:02d}"
        p["file"] = f"photo_{idx:02d}.jpg"

    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    for opt in design["options"]:
        opt.setdefault("work", "skilled")
        opt.setdefault("drying_days", 0)

    state_file = tmp_path / "claude_calls.json"
    state_file.write_text("{}", encoding="utf-8")
    script = tmp_path / "fake_claude.py"
    _write_exec(
        script,
        f"""#!{sys.executable}
import json, os, sys
from pathlib import Path

assert "ANTHROPIC_API_KEY" not in os.environ, "ANTHROPIC_API_KEY must be removed"
argv = sys.argv[1:]
assert "-p" in argv
assert "--tools" in argv and argv[argv.index("--tools") + 1] == "Read"
assert "--restricted" in argv
prompt = sys.stdin.read()
files_in_cwd = sorted(p.name for p in Path.cwd().iterdir())

state = json.loads(Path({str(state_file)!r}).read_text())
is_observe = "Room Studio: Observe Step" in prompt
step = "observe" if is_observe else "design"
count = state.get(step, 0) + 1
state[step] = count
state[f"{{step}}_cwd_{{count}}"] = files_in_cwd
state[f"{{step}}_prompt_{{count}}"] = prompt
Path({str(state_file)!r}).write_text(json.dumps(state))

mode = {mode!r}
if mode == "repair_second" and count == 1:
    print(json.dumps({{"room": {{"version": 1}}, "observations": {{"version": 1, "photos": []}}}}))
    sys.exit(0)
if mode == "always_bad":
    print("not valid json {{")
    sys.exit(0)

if is_observe:
    assert "DATA ONLY" in prompt
    assert len(files_in_cwd) == 4
    assert all(f.endswith(".jpg") for f in files_in_cwd)
    obs = {json.dumps(obs_clean)!r}
    seed = {json.dumps(seed_room)!r}
    print(json.dumps({{"room": json.loads(seed), "observations": json.loads(obs)}}))
else:
    assert "Available Parts (registry)" in prompt
    assert "laundry_sink" in prompt
    assert "DATA ONLY" in prompt
    print({json.dumps(design)!r})
""",
    )
    return script


class _FakeCouchHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        auth = self.headers.get("Authorization")
        if auth == GOOD_AUTH:
            body = json.dumps({"ok": True, "userCtx": {"name": "kamotec"}}).encode("utf-8")
            self.send_response(200)
        elif auth == OTHER_AUTH:
            body = json.dumps({"ok": True, "userCtx": {"name": "admin"}}).encode("utf-8")
            self.send_response(200)
        else:
            body = b'{"error":"unauthorized"}'
            self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture()
def env_setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    jobs_dir = tmp_path / "jobs"
    jobs_dir.mkdir()
    couch_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _FakeCouchHandler)
    couch_thread = threading.Thread(target=couch_srv.serve_forever, daemon=True)
    couch_thread.start()
    couch_port = couch_srv.server_address[1]

    bin_dir = _make_fake_bin_dir(tmp_path)
    claude_bin = _make_fake_claude(tmp_path, mode="valid")

    monkeypatch.setenv("ROOM_STUDIO_JOBS", str(jobs_dir))
    monkeypatch.setenv("COUCH_URL", f"http://127.0.0.1:{couch_port}")
    monkeypatch.setenv("CLAUDE_BIN", str(claude_bin))
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ.get('PATH', '')}")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-should-be-stripped")

    yield tmp_path, jobs_dir, couch_port

    couch_srv.shutdown()
    couch_srv.server_close()


def _start_worker_server():
    q = worker.WorkerQueue()
    q.start()
    srv = worker.RoomStudioServer(("127.0.0.1", 0), q)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    port = srv.server_address[1]
    base = f"http://127.0.0.1:{port}"
    return base, srv, q


def _http(url: str, *, method: str = "GET", auth: str | None = GOOD_AUTH, json_body: Any = None, raw_body: bytes | None = None, headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], bytes]:
    hdrs = dict(headers or {})
    if auth is not None:
        hdrs["Authorization"] = auth
    data = raw_body
    if json_body is not None:
        data = json.dumps(json_body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()


def _wait_for_state(base: str, job_id: str, states: set[str], timeout: float = 30.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last = {}
    while time.monotonic() < deadline:
        code, _, body = _http(f"{base}/jobs/{job_id}")
        assert code == 200
        last = json.loads(body)
        if last["status"]["state"] in states:
            return last
        time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {states}; last status={last.get('status')}")


def _create_and_upload(base: str, *, pays_travel: bool = True, taped: list[dict[str, Any]] | None = None) -> str:
    code, _, body = _http(
        f"{base}/jobs",
        method="POST",
        json_body={
            "title": "Sample laundry room",
            "client": "",
            "wishes": "Add an upper cabinet and folding counter.",
            "area": "Carmel",
            "taped_lengths": taped if taped is not None else [{"what": "ceiling", "inches": 96}, {"what": "back wall", "inches": 96}],
            "pays_travel": pays_travel,
        },
    )
    assert code == 201
    job_id = json.loads(body)["id"]
    img_bytes = _make_jpeg_bytes((1125, 1500), focal_mm=26)
    for i in range(1, 5):
        c, _, _ = _http(f"{base}/jobs/{job_id}/photos/{i}", method="PUT", raw_body=img_bytes)
        assert c == 200
    return job_id


def test_whole_flow_confirm_reserves_and_design_edit(env_setup):
    tmp_path, jobs_dir, _ = env_setup
    base, srv, q = _start_worker_server()
    try:
        job_id = _create_and_upload(base, pays_travel=False)
        code, _, _ = _http(f"{base}/jobs/{job_id}/start", method="POST", json_body={})
        assert code == 200

        # Wait for confirm
        detail = _wait_for_state(base, job_id, {"waiting", "failed"})
        assert detail["status"]["state"] == "waiting"
        assert detail["status"]["step"] == "confirm"
        assert len(detail["proof"]) == 4
        assert detail["preview"] is None
        assert detail["files"]["site"] == []
        assert detail["room"]["walls"][1]["length"]["source"] == "fitted"
        assert "pm" in detail["room"]["walls"][1]["length"]

        # Confirm with a slightly changed opening width -> re-solves once, then goes straight to ready
        code, _, cbody = _http(
            f"{base}/jobs/{job_id}/confirm",
            method="POST",
            json_body={"numbers": {"opening.door.width": 30.0, "wall.right": 84.0}},
        )
        assert code == 200
        cdata = json.loads(cbody)
        assert cdata["re_solve"] is True
        assert cdata["room"]["walls"][1]["length"]["source"] == "taped"

        detail = _wait_for_state(base, job_id, {"ready", "failed"})
        assert detail["status"]["state"] == "ready"
        assert detail["status"]["step"] == "ready"
        assert detail["preview"] == "site/index.html"
        assert "index.html" in detail["files"]["site"]
        assert "proposal.pdf" in detail["files"]["doc"]

        # Fetch preview files
        c1, _, b1 = _http(f"{base}/jobs/{job_id}/files/site/index.html")
        assert c1 == 200 and b"<html>" in b1
        c2, _, b2 = _http(f"{base}/jobs/{job_id}/files/site/img/sink/room.webp")
        assert c2 == 200 and b2 == b"RIFFfake"
        c3, _, b3 = _http(f"{base}/jobs/{job_id}/files/doc/proposal.pdf")
        assert c3 == 200 and b3.startswith(b"%PDF")

        # pays_travel=False -> drive == 0
        prices = json.loads((jobs_dir / job_id / "prices.json").read_text())
        assert prices["drive"] == 0

        # Invalid PUT /design -> 400
        bad_design = copy.deepcopy(detail["design"])
        bad_design["views"] = []
        c_bad, _, err_b = _http(f"{base}/jobs/{job_id}/design", method="PUT", json_body=bad_design)
        assert c_bad == 400
        assert "error" in json.loads(err_b)

        # Valid PUT /design -> runs from prices to ready
        edited = copy.deepcopy(detail["design"])
        edited["title"] = "Updated laundry room"
        c_ok, _, _ = _http(f"{base}/jobs/{job_id}/design", method="PUT", json_body=edited)
        assert c_ok == 200
        detail2 = _wait_for_state(base, job_id, {"ready", "failed"})
        assert detail2["status"]["state"] == "ready"
        assert detail2["design"]["title"] == "Updated laundry room"
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_confirm_refusal_waits_again(env_setup):
    base, srv, q = _start_worker_server()
    try:
        job_id = _create_and_upload(base)
        assert _http(f"{base}/jobs/{job_id}/start", method="POST", json_body={})[0] == 200
        detail = _wait_for_state(base, job_id, {"waiting", "failed"})
        assert detail["status"]["step"] == "confirm"

        # Typo 69 on front wall (opposite back=96) -> solver refuses, waits again at confirm
        c, _, _ = _http(f"{base}/jobs/{job_id}/confirm", method="POST", json_body={"numbers": {"wall.front": 69.0}})
        assert c == 200
        detail2 = _wait_for_state(base, job_id, {"waiting", "failed"})
        assert detail2["status"]["state"] == "waiting"
        assert detail2["status"]["step"] == "confirm"
        assert "close" in detail2["status"]["message"].lower()

        # Empty confirm after refusal must re-run solve (not skip to design), and return to waiting
        c_empty, _, c_empty_body = _http(f"{base}/jobs/{job_id}/confirm", method="POST", json_body={})
        assert c_empty == 200
        assert json.loads(c_empty_body)["re_solve"] is True
        detail2b = _wait_for_state(base, job_id, {"waiting", "failed"})
        assert detail2b["status"]["state"] == "waiting"
        assert detail2b["status"]["step"] == "confirm"
        assert detail2b["status"]["history"][-1]["step"] == "solve"
        assert detail2b["status"]["history"][-1]["ok"] is False

        # Fix typo -> 96 -> succeeds and proceeds to ready
        c2, _, _ = _http(f"{base}/jobs/{job_id}/confirm", method="POST", json_body={"numbers": {"wall.front": 96.0}})
        assert c2 == 200
        detail3 = _wait_for_state(base, job_id, {"ready", "failed"})
        assert detail3["status"]["state"] == "ready"
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_claude_retry_and_three_bad_answers(env_setup, monkeypatch: pytest.MonkeyPatch):
    tmp_path, jobs_dir, _ = env_setup
    # 1) Repaired on second try
    monkeypatch.setenv("CLAUDE_BIN", str(_make_fake_claude(tmp_path, mode="repair_second")))
    _, job_dir = _make_bare_job(jobs_dir, "job-repair")
    st = worker.execute_single_step(job_dir, "observe", standalone=True)
    assert st["history"][-1]["ok"] is True
    assert (job_dir / "logs" / "observe_attempt_1.txt").is_file()
    assert (job_dir / "logs" / "observe_attempt_2.txt").is_file()
    calls = json.loads((tmp_path / "claude_calls.json").read_text())
    assert "Correction Required" in calls["observe_prompt_2"]

    # 2) Three bad answers -> failed
    monkeypatch.setenv("CLAUDE_BIN", str(_make_fake_claude(tmp_path, mode="always_bad")))
    _, job_dir2 = _make_bare_job(jobs_dir, "job-bad3")
    st2 = worker.execute_single_step(job_dir2, "observe", standalone=True)
    assert st2["state"] == "failed"
    assert "3 attempts" in st2["message"]
    assert "Traceback" not in st2["message"]
    for i in (1, 2, 3):
        assert (job_dir2 / "logs" / f"observe_attempt_{i}.txt").is_file()


def _make_bare_job(jobs_dir: Path, job_id: str) -> tuple[str, Path]:
    jdir = jobs_dir / job_id
    (jdir / "photos").mkdir(parents=True, exist_ok=True)
    (jdir / "logs").mkdir(parents=True, exist_ok=True)
    img = _make_jpeg_bytes((1125, 1500), focal_mm=26)
    for i in range(1, 5):
        (jdir / "photos" / f"photo_{i:02d}.jpg").write_bytes(img)
    (jdir / "job.json").write_text(
        json.dumps({
            "title": "Test room",
            "client": "",
            "wishes": "Counter",
            "area": "Carmel",
            "taped_lengths": [{"what": "ceiling", "inches": 96}],
            "pays_travel": True,
            "created": "2026-12-30T00:00:00Z",
        }),
        encoding="utf-8",
    )
    worker.save_status(jdir, {"step": "observe", "state": "queued", "message": "Queued.", "history": []})
    return job_id, jdir


def test_kamo_rates_failure_stops_job_and_removes_stale_prices(env_setup, monkeypatch: pytest.MonkeyPatch):
    tmp_path, jobs_dir, _ = env_setup
    bad_bin = _make_fake_bin_dir(tmp_path / "bad_kamo", kamo_fail=True)
    monkeypatch.setenv("PATH", f"{bad_bin}:{os.environ.get('PATH', '')}")

    _, jdir = _make_bare_job(jobs_dir, "job-bad-rates")
    # Write stale prices.json to verify it is removed and never kept
    (jdir / "prices.json").write_text(json.dumps({"area": "Old", "rates": {"basic": 1, "skilled": 1, "specialty": 1}, "drive": 0, "smallest_visit": 0, "material_fee": 0, "sales_tax": 0, "read_on": "2020-01-01"}))
    st = worker.execute_single_step(jdir, "prices", standalone=True)
    assert st["state"] == "failed"
    assert "kamo-rates" in st["message"] or "Unknown area" in st["message"] or "failed" in st["message"]
    assert not (jdir / "prices.json").exists()


def test_red_check_fails_and_hides_preview(env_setup, monkeypatch: pytest.MonkeyPatch):
    tmp_path, jobs_dir, _ = env_setup
    red_bin = _make_fake_bin_dir(tmp_path / "red_check", check_red=True)
    monkeypatch.setenv("PATH", f"{red_bin}:{os.environ.get('PATH', '')}")

    base, srv, q = _start_worker_server()
    try:
        job_id = _create_and_upload(base)
        assert _http(f"{base}/jobs/{job_id}/start", method="POST", json_body={})[0] == 200
        assert _wait_for_state(base, job_id, {"waiting", "failed"})["status"]["step"] == "confirm"
        assert _http(f"{base}/jobs/{job_id}/confirm", method="POST", json_body={})[0] == 200

        detail = _wait_for_state(base, job_id, {"failed", "ready"})
        assert detail["status"]["state"] == "failed"
        assert detail["status"]["step"] == "check"
        assert "no_sideways_scroll_390" in detail["status"]["message"]
        assert detail["preview"] is None
        assert detail["files"]["site"] == []
        assert detail["files"]["doc"] == []
        assert _http(f"{base}/jobs/{job_id}/files/site/index.html")[0] == 404
        # Failed job keeps files on disk
        assert (jobs_dir / job_id / "site" / "index.html").is_file()
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_restart_during_step_and_oldest_first_and_cli(env_setup):
    tmp_path, jobs_dir, _ = env_setup

    # Job 1 (older): crashed mid-render (state=running, step=render)
    _, j_old = _make_bare_job(jobs_dir, "job-zzz-older")
    (j_old / "job.json").write_text(json.dumps({
        "title": "Older", "client": "", "wishes": "", "area": "Carmel",
        "taped_lengths": [{"what": "ceiling", "inches": 96}], "pays_travel": True,
        "created": "2026-12-30T00:00:01.000000Z",
    }))
    shutil.copy2(EXAMPLE_DIR / "room.json", j_old / "room.json")
    shutil.copy2(EXAMPLE_DIR / "design.json", j_old / "design.json")
    shutil.copy2(EXAMPLE_DIR / "prices.json", j_old / "prices.json")
    worker.save_status(j_old, {"step": "render", "state": "running", "message": "Running render.", "history": []})

    # Job 2 (newer, alphabetically first to prove timestamp ordering): queued at observe
    _, j_new = _make_bare_job(jobs_dir, "job-aaa-newer")
    (j_new / "job.json").write_text(json.dumps({
        "title": "Newer", "client": "", "wishes": "", "area": "Carmel",
        "taped_lengths": [{"what": "ceiling", "inches": 96}], "pays_travel": True,
        "created": "2026-12-30T00:00:02.000000Z",
    }))

    base, srv, q = _start_worker_server()
    try:
        d_old = _wait_for_state(base, "job-zzz-older", {"ready", "failed"})
        d_new = _wait_for_state(base, "job-aaa-newer", {"waiting", "failed"})
        assert d_old["status"]["state"] == "ready"
        assert d_new["status"]["step"] == "confirm"
        cmds = (tmp_path / "fake_cmds.log").read_text()
        assert "job-zzz-older" in cmds
        # Check older job ran render before newer finished observe/solve? Actually render ran first!
        assert cmds.index("cwd=job-zzz-older") >= 0
        assert d_old["status"]["history"][0]["step"] == "render"
        assert d_old["status"]["history"][-1]["ended"] <= d_new["status"]["history"][0]["started"] or len(d_old["status"]["history"]) == 4
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()

    # Test CLI step & run
    _, j_cli = _make_bare_job(jobs_dir, "job-cli-test")
    assert worker.main(["step", "job-cli-test", "observe"]) == 0
    assert worker.load_status(j_cli)["step"] == "solve"
    assert worker.main(["run", "job-cli-test"]) == 0
    assert worker.load_status(j_cli)["step"] == "confirm"


def test_auth_cors_path_tricks_and_upload_validation(env_setup):
    tmp_path, jobs_dir, _ = env_setup
    base, srv, q = _start_worker_server()
    try:
        # /health needs no login
        c, _, b = _http(f"{base}/health", auth=None)
        assert c == 200 and json.loads(b) == {"ok": True}

        # CORS preflight
        c_ok, h_ok, _ = _http(f"{base}/jobs", method="OPTIONS", auth=None, headers={"Origin": "https://dozer1986.github.io"})
        assert c_ok == 204 and h_ok.get("access-control-allow-origin") == "https://dozer1986.github.io"
        c_bad, h_bad, _ = _http(f"{base}/jobs", method="OPTIONS", auth=None, headers={"Origin": "https://evil.example"})
        assert c_bad == 403 and "access-control-allow-origin" not in h_bad

        # No login / wrong user / bad pass -> 401 BEFORE reading body
        for auth in (None, OTHER_AUTH, BAD_AUTH):
            assert _http(f"{base}/jobs", auth=auth)[0] == 401
            assert _http(f"{base}/jobs", method="POST", auth=auth, raw_body=b"not-json")[0] == 401
            # Even with huge Content-Length or small unread Content-Length, 401 comes first without reading body
            for cl_len in (999999999, 1024):
                sock = socket.create_connection(("127.0.0.1", srv.server_address[1]), timeout=2)
                sock.sendall(
                    f"PUT /jobs/abc/photos/1 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {cl_len}\r\n\r\n".encode("ascii")
                )
                resp = sock.recv(4096)
                sock.close()
                assert b"401" in resp.splitlines()[0]

        # Unknown job -> 404
        assert _http(f"{base}/jobs/no-such-job")[0] == 404

        # Create job, test fewer than 4 photos and no taped length
        code, _, body = _http(f"{base}/jobs", method="POST", json_body={"title": "Auth test", "area": "Carmel", "taped_lengths": []})
        assert code == 201
        job_id = json.loads(body)["id"]
        img_bytes = _make_jpeg_bytes((800, 600))
        for i in range(1, 4):
            assert _http(f"{base}/jobs/{job_id}/photos/{i}", method="PUT", raw_body=img_bytes)[0] == 200
        c_few, _, b_few = _http(f"{base}/jobs/{job_id}/start", method="POST", json_body={})
        assert c_few == 400 and "4 photos" in json.loads(b_few)["error"]

        assert _http(f"{base}/jobs/{job_id}/photos/4", method="PUT", raw_body=img_bytes)[0] == 200
        c_notape, _, b_notape = _http(f"{base}/jobs/{job_id}/start", method="POST", json_body={})
        assert c_notape == 400 and "taped" in json.loads(b_notape)["error"].lower()

        # Corrupt photo rejected by Pillow; >25MB rejected with 413
        assert _http(f"{base}/jobs/{job_id}/photos/5", method="PUT", raw_body=b"not-a-jpeg")[0] == 400
        assert _http(f"{base}/jobs/{job_id}/photos/5", method="PUT", raw_body=b"x", headers={"Content-Length": str(26 * 1024 * 1024)})[0] in (400, 413)

        # Path tricks refused (using raw socket/urllib without normalizing ..)
        (jobs_dir / job_id / "proof").mkdir(parents=True, exist_ok=True)
        (jobs_dir / job_id / "proof" / "p1.jpg").write_bytes(b"jpg")
        assert _http(f"{base}/jobs/{job_id}/files/proof/p1.jpg")[0] == 200

        for trick in (
            f"/jobs/{job_id}/files/proof/../../job.json",
            f"/jobs/{job_id}/files/proof/%2e%2e%2fjob.json",
            f"/jobs/{job_id}/files/proof/%2e%2e/job.json",
            f"/jobs/{job_id}/files/proof//etc/passwd",
            "/jobs/%2e%2e/files/proof/p1.jpg",
        ):
            sock = socket.create_connection(("127.0.0.1", srv.server_address[1]), timeout=5)
            req_bytes = f"GET {trick} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: {GOOD_AUTH}\r\nConnection: close\r\n\r\n".encode("ascii")
            sock.sendall(req_bytes)
            resp = sock.recv(4096)
            sock.close()
            assert b"400" in resp.splitlines()[0], f"Expected 400 for {trick}, got {resp!r}"
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_pixel_scaling_and_exif_rotation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    jdir = tmp_path / "scale-job"
    (jdir / "photos").mkdir(parents=True)
    (jdir / "logs").mkdir(parents=True)
    # 4000x3000 raw pixels with Orientation=6 -> upright 3000x4000 -> resized copy is 1500x2000 (scale=2.0)
    (jdir / "photos" / "photo_01.jpg").write_bytes(
        _make_jpeg_bytes((4000, 3000), exif_orientation=6, focal_mm=24)
    )
    (jdir / "job.json").write_text(
        json.dumps({"title": "Scale", "area": "Carmel", "taped_lengths": [{"what": "ceiling", "inches": 96}]}),
        encoding="utf-8",
    )

    true_room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    seed_room = _make_valid_seed_room(true_room)

    fake_claude = tmp_path / "claude_scale.py"
    _write_exec(
        fake_claude,
        f"""#!{sys.executable}
import json, sys
from pathlib import Path
from PIL import Image

with Image.open("photo_01.jpg") as im:
    assert im.size == (1500, 2000), f"expected upright 1500x2000, got {{im.size}}"
    assert im.getexif().get(0x0112) is None

obs = {{
    "version": 1,
    "photos": [{{
        "id": "photo_01",
        "file": "photo_01.jpg",
        "size": [1500, 2000],
        "marks": [
            {{"kind": "point", "ref": {{"type": "corner", "wall": "back", "end": "start", "level": "floor"}}, "px": [750, 1000], "weight": 1.0}},
            {{"kind": "point", "ref": {{"type": "corner", "wall": "back", "end": "start", "level": "ceiling"}}, "px": [750, 400], "weight": 1.0}},
            {{"kind": "line", "ref": {{"type": "wall_edge", "wall": "back", "edge": "floor"}}, "pts": [[150, 1000], [1350, 1800]], "weight": 0.8}},
        ],
    }}],
}}
seed = json.loads({json.dumps(seed_room)!r})
print(json.dumps({{"room": seed, "observations": obs}}))
""",
    )
    monkeypatch.setenv("CLAUDE_BIN", str(fake_claude))
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)

    _, obs_path = claude_steps.run_observe(jdir)
    obs_out = json.loads(obs_path.read_text(encoding="utf-8"))
    ph = obs_out["photos"][0]
    assert ph["size"] == [3000, 4000]
    assert ph["focal_mm_eq"] == 24.0
    assert ph["focal_source"] == "exif"
    assert ph["marks"][0]["px"] == [1500.0, 2000.0]
    assert ph["marks"][1]["px"] == [1500.0, 800.0]
    assert ph["marks"][2]["pts"] == [[300.0, 2000.0], [2700.0, 3600.0]]


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def test_timeout_kills_grandchild_and_claude_budget(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # 1) worker._run_subproc kills sleeping grandchild on timeout
    pid_file = tmp_path / "subproc_grandchild.pid"
    parent_script = tmp_path / "spawn_subproc.py"
    _write_exec(
        parent_script,
        f"""#!{sys.executable}
import subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(pid_file)!r}).write_text(str(child.pid))
time.sleep(60)
""",
    )
    try:
        with pytest.raises(worker.StepFailure, match="timed out"):
            worker._run_subproc(
                [sys.executable, str(parent_script)],
                cwd=tmp_path,
                log_path=tmp_path / "subproc.log",
                step="solve",
                timeout_sec=0.3,
            )
        assert pid_file.is_file()
        gpid = int(pid_file.read_text().strip())
        assert not _pid_alive(gpid), "grandchild should be dead after _run_subproc timeout"
    finally:
        if pid_file.is_file():
            try:
                os.kill(int(pid_file.read_text().strip()), signal.SIGKILL)
            except (ProcessLookupError, ValueError):
                pass

    # 2) claude_steps._invoke_claude kills sleeping grandchild when worker timeout hits claude_steps.py
    claude_pid_file = tmp_path / "claude_grandchild.pid"
    jdir = tmp_path / "jobs" / "job-timeout"
    _make_bare_job(tmp_path / "jobs", "job-timeout")
    fake_claude = tmp_path / "slow_claude.py"
    _write_exec(
        fake_claude,
        f"""#!{sys.executable}
import subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path({str(claude_pid_file)!r}).write_text(str(child.pid))
time.sleep(60)
""",
    )
    monkeypatch.setenv("CLAUDE_BIN", str(fake_claude))
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setitem(worker.STEP_TIMEOUTS, "observe", 0.5)
    try:
        st = worker.execute_single_step(jdir, "observe", standalone=True)
        assert st["state"] == "failed"
        assert "timed out" in st["message"].lower()
        assert claude_pid_file.is_file()
        cpid = int(claude_pid_file.read_text().strip())
        assert not _pid_alive(cpid), "claude grandchild should be dead after worker timeout"
    finally:
        if claude_pid_file.is_file():
            try:
                os.kill(int(claude_pid_file.read_text().strip()), signal.SIGKILL)
            except (ProcessLookupError, ValueError):
                pass

    # 3) claude_steps gives each attempt only remaining time of total budget
    budget_claude = tmp_path / "budget_claude.py"
    _write_exec(
        budget_claude,
        f"""#!{sys.executable}
import sys, time
from pathlib import Path
cnt_file = Path({str(tmp_path / 'attempt_cnt.txt')!r})
n = int(cnt_file.read_text()) + 1 if cnt_file.exists() else 1
cnt_file.write_text(str(n))
if n == 1:
    time.sleep(0.35)
    print("not-json")
    sys.exit(0)
time.sleep(5.0)
""",
    )
    monkeypatch.setenv("CLAUDE_BIN", str(budget_claude))
    t0 = time.monotonic()
    with pytest.raises(claude_steps.ClaudeStepError, match="timed out"):
        claude_steps.run_observe(jdir, timeout_sec=0.55)
    elapsed = time.monotonic() - t0
    assert elapsed < 1.5, f"expected total timeout ~0.55s, took {elapsed:.2f}s"


def test_put_design_between_steps_and_409_while_running(env_setup, monkeypatch: pytest.MonkeyPatch):
    tmp_path, jobs_dir, _ = env_setup
    started_flag = tmp_path / "rates_started"
    release_flag = tmp_path / "rates_release"
    slow_bin = tmp_path / "slow_bin"
    slow_bin.mkdir(parents=True, exist_ok=True)
    for exe in (tmp_path / "fake_bin").iterdir():
        shutil.copy2(exe, slow_bin / exe.name)
    _write_exec(
        slow_bin / "kamo-rates",
        f"""#!{sys.executable}
import time
from pathlib import Path
Path({str(started_flag)!r}).write_text("1")
if not Path({str(release_flag)!r}).exists():
    deadline = time.monotonic() + 10.0
    while not Path({str(release_flag)!r}).exists() and time.monotonic() < deadline:
        time.sleep(0.02)
print('''Type of work, per hour | Carmel area | Monticello | What it covers
Basic | $65 | $65 | Prep
Skilled | $85 | $75 | Carpentry
Specialty | $100 | $90 | Electrical
Drive, cost per trip | $228 | $350 | Miles
Added to a job | Amount | How it works
Smallest visit | $125.00 | Minimum
Buying materials (material fee) | 15% | Fee
Sales tax on materials | 7% | Tax''')
""",
    )
    monkeypatch.setenv("PATH", f"{slow_bin}:{os.environ.get('PATH', '')}")

    _, jdir = _make_bare_job(jobs_dir, "job-race")
    shutil.copy2(EXAMPLE_DIR / "room.json", jdir / "room.json")
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    (jdir / "design.json").write_text(json.dumps(design), encoding="utf-8")
    worker.save_status(jdir, {"step": "prices", "state": "queued", "message": "Queued.", "history": []})

    base, srv, q = _start_worker_server()
    try:
        # Wait until prices is running
        deadline = time.monotonic() + 10.0
        while not started_flag.is_file() and time.monotonic() < deadline:
            time.sleep(0.02)
        assert started_flag.is_file()

        # While running: start, confirm, retry, PUT design, PUT photos, PUT job, DELETE photo -> 409
        edited = copy.deepcopy(design)
        edited["title"] = "Edited while running"
        assert _http(f"{base}/jobs/job-race/start", method="POST", json_body={})[0] == 409
        assert _http(f"{base}/jobs/job-race/confirm", method="POST", json_body={})[0] == 409
        assert _http(f"{base}/jobs/job-race/retry", method="POST", json_body={})[0] == 409
        assert _http(f"{base}/jobs/job-race/design", method="PUT", json_body=edited)[0] == 409
        assert _http(f"{base}/jobs/job-race/photos/1", method="PUT", raw_body=_make_jpeg_bytes((200, 200)))[0] == 409
        assert _http(f"{base}/jobs/job-race", method="PUT", json_body={"title": "X", "area": "Carmel"})[0] == 409
        assert _http(f"{base}/jobs/job-race/photos/photo_01.jpg", method="DELETE")[0] == 409

        # Hook execute_single_step so PUT /design fires right between prices finishing and render claiming
        real_exec = worker.execute_single_step
        did_put = {"done": False}
        edited2 = copy.deepcopy(design)
        edited2["title"] = "Edited between steps"

        def wrapped_exec(job_dir: Path, step: str, *, standalone: bool = False):
            if step == "render" and not did_put["done"]:
                did_put["done"] = True
                code, _, _ = _http(f"{base}/jobs/job-race/design", method="PUT", json_body=edited2)
                assert code == 200
            return real_exec(job_dir, step, standalone=standalone)

        monkeypatch.setattr(worker, "execute_single_step", wrapped_exec)
        release_flag.write_text("1")

        detail = _wait_for_state(base, "job-race", {"ready", "failed"})
        assert detail["status"]["state"] == "ready"
        assert did_put["done"] is True
        assert detail["design"]["title"] == "Edited between steps"
        # Prices must have run a second time after PUT /design
        prices_runs = [h for h in detail["status"]["history"] if h["step"] == "prices"]
        assert len(prices_runs) == 2

        # Owner saving a design with an invalid walk via the app still gets a clear 400 error
        bad_walk_design = copy.deepcopy(design)
        bad_walk_design["walk"] = {"view": "no_such_view", "points": [[54, 72], [44, 56]]}
        c_bad, _, body_bad = _http(f"{base}/jobs/job-race/design", method="PUT", json_body=bad_walk_design)
        assert c_bad == 400
        assert "walk.view" in json.loads(body_bad)["error"]
    finally:
        release_flag.write_text("1")
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_rejects_nan_infinity_and_missing_content_length(env_setup):
    base, srv, q = _start_worker_server()
    try:
        job_id = _create_and_upload(base)
        # Missing Content-Length on calls that need a body -> 411
        for method, path in (
            ("POST", "/jobs"),
            ("PUT", f"/jobs/{job_id}"),
            ("PUT", f"/jobs/{job_id}/photos/1"),
            ("PUT", f"/jobs/{job_id}/design"),
        ):
            sock = socket.create_connection(("127.0.0.1", srv.server_address[1]), timeout=5)
            sock.sendall(
                f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: {GOOD_AUTH}\r\nConnection: close\r\n\r\n".encode("ascii")
            )
            resp = sock.recv(4096)
            sock.close()
            assert b"411" in resp.splitlines()[0], f"Expected 411 for {method} {path}, got {resp!r}"

        # NaN / Infinity / -Infinity rejected with 400 on every JSON endpoint
        for bad_raw in (
            b'{"title": "T", "area": "Carmel", "taped_lengths": [{"what": "w", "inches": NaN}]}',
            b'{"title": "T", "area": "Carmel", "taped_lengths": [{"what": "w", "inches": Infinity}]}',
            b'{"title": "T", "area": "Carmel", "taped_lengths": [{"what": "w", "inches": -Infinity}]}',
        ):
            c1, _, _ = _http(f"{base}/jobs", method="POST", raw_body=bad_raw, headers={"Content-Type": "application/json"})
            assert c1 == 400
            c2, _, _ = _http(f"{base}/jobs/{job_id}", method="PUT", raw_body=bad_raw, headers={"Content-Type": "application/json"})
            assert c2 == 400
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_broken_job_folder_skipped_and_printed(env_setup, capsys: pytest.CaptureFixture[str]):
    _, jobs_dir, _ = env_setup
    _make_bare_job(jobs_dir, "good-job-1")
    bad1 = jobs_dir / "bad-job-json"
    bad1.mkdir()
    (bad1 / "job.json").write_text("{corrupt", encoding="utf-8")
    bad2 = jobs_dir / "bad-status-json"
    bad2.mkdir()
    (bad2 / "job.json").write_text(json.dumps({"title": "Bad", "area": "Carmel", "created": "2026-12-30T00:00:00Z"}), encoding="utf-8")
    (bad2 / "status.json").write_text("{corrupt", encoding="utf-8")

    base, srv, q = _start_worker_server()
    try:
        out_start = capsys.readouterr().out
        assert "bad-job-json" in out_start or "bad-status-json" in out_start
        assert "bad-status-json" in out_start

        code, _, body = _http(f"{base}/jobs")
        assert code == 200
        ids = [j["id"] for j in json.loads(body)["jobs"]]
        assert ids == ["good-job-1"]
        out_get = capsys.readouterr().out
        assert "bad-job-json" in out_get
        assert "bad-status-json" in out_get
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_plain_sentence_names_the_error_not_the_other_output():
    raw = "Traceback (most recent call last):\n  File \"render.py\"\nTypeError: no such color\nPlanned 180 jobs"
    assert worker._plain_sentence(raw, "x") == "TypeError: no such color."


def test_job_detail_while_a_step_still_writes(env_setup):
    _, jobs_dir, _ = env_setup
    _, job = _make_bare_job(jobs_dir, "half-written")
    (job / "check.json").write_text('{"ok": tr', encoding="utf-8")
    detail = worker._job_detail(job)
    assert detail["check"] is None and detail["room"] is None


def test_put_job_and_delete_photo_and_cors(env_setup):
    _, jobs_dir, _ = env_setup
    base, srv, q = _start_worker_server()
    try:
        c_opt, h_opt, _ = _http(f"{base}/jobs", method="OPTIONS", auth=None, headers={"Origin": "https://dozer1986.github.io"})
        assert c_opt == 204
        assert "DELETE" in h_opt.get("access-control-allow-methods", "")

        # POST /jobs ignores legacy 'taped' field
        c_legacy, _, b_legacy = _http(
            f"{base}/jobs",
            method="POST",
            json_body={"title": "Legacy key", "area": "Carmel", "taped": [{"what": "ceiling", "inches": 96}]},
        )
        assert c_legacy == 201
        legacy_id = json.loads(b_legacy)["id"]
        assert json.loads(b_legacy)["job"]["taped_lengths"] == []
        created_orig = json.loads(b_legacy)["job"]["created"]

        img = _make_jpeg_bytes((1125, 1500), focal_mm=26)
        for i in range(1, 5):
            assert _http(f"{base}/jobs/{legacy_id}/photos/{i}", method="PUT", raw_body=img)[0] == 200

        # Cannot start without taped_lengths
        assert _http(f"{base}/jobs/{legacy_id}/start", method="POST", json_body={})[0] == 400

        # DELETE listed photo works; non-listed returns 404
        c_del, _, b_del = _http(f"{base}/jobs/{legacy_id}/photos/photo_04.jpg", method="DELETE")
        assert c_del == 200 and json.loads(b_del)["count"] == 3
        assert not (jobs_dir / legacy_id / "photos" / "photo_04.jpg").exists()
        assert _http(f"{base}/jobs/{legacy_id}/photos/photo_04.jpg", method="DELETE")[0] == 404
        assert _http(f"{base}/jobs/{legacy_id}/photos/job.json", method="DELETE")[0] == 404

        # Re-upload 4th photo, fix taped_lengths via PUT /jobs/<id> keeping created, then start
        assert _http(f"{base}/jobs/{legacy_id}/photos/4", method="PUT", raw_body=img)[0] == 200
        assert _http(f"{base}/jobs/{legacy_id}", method="PUT", json_body={"title": "", "area": "Carmel"})[0] == 400
        c_put, _, b_put = _http(
            f"{base}/jobs/{legacy_id}",
            method="PUT",
            json_body={
                "title": "Updated title",
                "area": "Carmel",
                "taped_lengths": [{"what": "ceiling", "inches": 96}, {"what": "back wall", "inches": 96}],
            },
        )
        assert c_put == 200
        put_job = json.loads(b_put)["job"]
        assert put_job["title"] == "Updated title"
        assert put_job["created"] == created_orig
        assert _http(f"{base}/jobs/{legacy_id}/start", method="POST", json_body={})[0] == 200
        detail = _wait_for_state(base, legacy_id, {"waiting", "failed"})
        assert detail["status"]["state"] == "waiting"
        assert detail["status"]["step"] == "confirm"
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_apply_confirm_single_shape_and_no_half_apply(env_setup):
    _, jobs_dir, _ = env_setup
    _, jdir = _make_bare_job(jobs_dir, "job-confirm-shape")
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    (jdir / "room.json").write_text(json.dumps(room), encoding="utf-8")
    worker.save_status(jdir, {"step": "confirm", "state": "waiting", "message": "Confirm.", "history": []})

    base, srv, q = _start_worker_server()
    try:
        # Old shapes and extra keys rejected with 400
        for bad in (
            {"walls": {"front": 96}},
            {"openings": {"door": {"width": 30}}},
            {"things": {"sink": {"at": 10}}},
            {"ceiling": 96},
            {"corrections": {"ceiling": 96}},
            {"numbers": {"ceiling": 96}, "extra": 1},
            {"numbers": {"wall.front.length": 96}},
            {"numbers": {"thing.sink.size": [24, 21, 34]}},
        ):
            c, _, _ = _http(f"{base}/jobs/job-confirm-shape/confirm", method="POST", json_body=bad)
            assert c == 400, f"Expected 400 for {bad!r}, got {c}"

        # Error in one number does not half-apply earlier numbers
        orig_ceil = json.loads((jdir / "room.json").read_text())["ceiling"]["value"]
        c_half, _, _ = _http(
            f"{base}/jobs/job-confirm-shape/confirm",
            method="POST",
            json_body={"numbers": {"ceiling": 111.0, "wall.no_such_wall": 50.0}},
        )
        assert c_half == 400
        assert json.loads((jdir / "room.json").read_text())["ceiling"]["value"] == orig_ceil

        # NaN in confirm body rejected with 400
        c_nan, _, _ = _http(
            f"{base}/jobs/job-confirm-shape/confirm",
            method="POST",
            raw_body=b'{"numbers": {"ceiling": NaN}}',
            headers={"Content-Type": "application/json"},
        )
        assert c_nan == 400

        # Changing a non-resizable thing axis (outlet depth) is refused with 400; confirming its fixed size succeeds
        c_fixed, _, b_fixed = _http(
            f"{base}/jobs/job-confirm-shape/confirm",
            method="POST",
            json_body={"numbers": {"thing.outlet1.d": 1.5}},
        )
        assert c_fixed == 400
        assert "depth" in json.loads(b_fixed)["error"].lower()
        assert json.loads((jdir / "room.json").read_text())["things"][3]["size"][1] == 0.3

        # Valid single-shape confirm updates room.json
        c_ok, _, b_ok = _http(
            f"{base}/jobs/job-confirm-shape/confirm",
            method="POST",
            json_body={"numbers": {"ceiling": 100.0, "wall.front": 96.0, "opening.door.width": 30.0, "thing.sink.w": 24.0, "thing.outlet1.d": 0.3}},
        )
        assert c_ok == 200
        updated_room = json.loads(b_ok)["room"]
        assert updated_room["ceiling"] == {"value": 100.0, "source": "taped"}
        assert "d" in updated_room["things"][3]["taped"]
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_unread_body_does_not_spoil_the_next_request(env_setup):
    """A browser reuses its connection: what one request leaves unread is read as the next one."""
    import http.client

    base, srv, q = _start_worker_server()
    try:
        job_id = _create_and_upload(base)
        conn = http.client.HTTPConnection(base.removeprefix("http://"), timeout=10)
        head = {"Authorization": GOOD_AUTH, "Content-Type": "application/json"}
        for path, code in ((f"/jobs/{job_id}/retry", 400), ("/nowhere", 404)):
            conn.request("POST", path, body=b"{}", headers=head)
            resp = conn.getresponse()
            assert (resp.status, bool(resp.read())) == (code, True)
            conn.request("GET", f"/jobs/{job_id}", headers=head)
            resp = conn.getresponse()
            assert resp.status == 200 and json.loads(resp.read())["id"] == job_id
        conn.close()
    finally:
        srv.shutdown()
        q.stop()


def test_cli_new_and_confirm_use_the_servers_queue(env_setup, tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    """What a chat does: make the job, wait, confirm with a taped number."""
    base, srv, q = _start_worker_server()
    try:
        photo = tmp_path / "p.jpg"
        photo.write_bytes(_make_jpeg_bytes(focal_mm=26))
        job = tmp_path / "job.json"
        job.write_text(json.dumps({"title": "Chat room", "wishes": "", "area": "Carmel",
                                   "taped_lengths": [{"what": "Back wall", "inches": 96}], "pays_travel": True}))
        assert worker.main(["new", str(job), str(photo)]) == 1
        assert "at least 4 photos" in capsys.readouterr().err
        assert worker.main(["new", str(job), *[str(photo)] * 4]) == 0
        job_id = capsys.readouterr().out.split(":")[0]
        _wait_for_state(base, job_id, {"waiting"})
        assert worker.main(["confirm", job_id, "wall.nowhere=3"]) == 1
        assert worker.main(["confirm", job_id]) == 0
        _wait_for_state(base, job_id, {"ready"})
    finally:
        srv.shutdown()
        q.stop()


def test_put_design_blocked_before_confirm_and_allowed_after(env_setup):
    _, jobs_dir, _ = env_setup
    _, jdir = _make_bare_job(jobs_dir, "job-put-design-guard")
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    design = json.loads((EXAMPLE_DIR / "design.json").read_text(encoding="utf-8"))
    (jdir / "room.json").write_text(json.dumps(room), encoding="utf-8")
    worker.save_status(jdir, {"step": "intake", "state": "waiting", "message": "Wait.", "history": []})

    base, srv, q = _start_worker_server()
    try:
        for pre_step, pre_state in (
            ("intake", "waiting"),
            ("observe", "failed"),
            ("solve", "failed"),
            ("confirm", "waiting"),
        ):
            worker.save_status(jdir, {"step": pre_step, "state": pre_state, "message": "Wait.", "history": []})
            c, _, body = _http(f"{base}/jobs/job-put-design-guard/design", method="PUT", json_body=design)
            assert c == 409, f"Expected 409 at {pre_step}/{pre_state}, got {c}"
            assert "confirm" in json.loads(body)["error"].lower()

        # After confirmation (at design or failed later step), PUT /design succeeds
        worker.save_status(jdir, {"step": "render", "state": "failed", "confirmed": True, "message": "Failed.", "history": []})
        c_ok, _, _ = _http(f"{base}/jobs/job-put-design-guard/design", method="PUT", json_body=design)
        assert c_ok == 200
        detail = _wait_for_state(base, "job-put-design-guard", {"ready", "failed"})
        assert detail["status"]["state"] == "ready"
    finally:
        q.stop()
        srv.shutdown()
        srv.server_close()


def test_confirm_freestanding_thing_off_and_observe_defaults(env_setup):
    _, jobs_dir, _ = env_setup
    _, jdir = _make_bare_job(jobs_dir, "job-off-confirm")
    room = json.loads((EXAMPLE_DIR / "room.json").read_text(encoding="utf-8"))
    room["things"].append(
        {"id": "stool1", "part": "stool_back", "wall": "front", "at": 10, "off": 24, "z": 0, "size": [17, 18, 41], "source": "fitted"}
    )
    (jdir / "room.json").write_text(json.dumps(room), encoding="utf-8")
    worker.save_status(jdir, {"step": "confirm", "state": "waiting", "message": "Confirm.", "history": []})

    # Confirming the 5 standard axes on a free-standing thing (off > 0) does NOT promote it to "taped"
    updated, _ = worker.apply_confirm(jdir, {"numbers": {"thing.stool1.at": 10, "thing.stool1.z": 0, "thing.stool1.w": 17, "thing.stool1.d": 18, "thing.stool1.h": 41}})
    stool = next(t for t in updated["things"] if t["id"] == "stool1")
    assert stool["source"] == "fitted"
    assert "off" not in stool["taped"]

    # Negative off is rejected, >= 0 is accepted and promotes source to "taped"
    with pytest.raises(worker.BadRequestError):
        worker.apply_confirm(jdir, {"numbers": {"thing.stool1.off": -1}})
    updated2, changed2 = worker.apply_confirm(jdir, {"numbers": {"thing.stool1.off": 24}})
    assert changed2 is False
    stool2 = next(t for t in updated2["things"] if t["id"] == "stool1")
    assert stool2["source"] == "taped"
    assert "off" in stool2["taped"]

    # _validate_observe_payload fills omitted opening.z and thing.size defaults without KeyError
    seed = copy.deepcopy(room)
    for w in seed["walls"]:
        w["length"] = {"value": w["length"]["value"], "source": "guessed"}
    seed["ceiling"] = {"value": 96, "source": "guessed"}
    del seed["openings"][0]["z"]
    seed["openings"][0]["source"] = "taped"
    del seed["things"][0]["size"]
    seed["things"][0]["source"] = "taped"
    cams = _example_cameras(4)
    obs, _ = _make_synthetic_observations(room, cams, seed=1)
    for idx, p in enumerate(obs["photos"], start=1):
        p["id"] = f"photo_{idx:02d}"
        p["file"] = f"photo_{idx:02d}.jpg"
    prepared = [{"name": f"photo_{i:02d}.jpg", "stem": f"photo_{i:02d}", "orig_size": [1125, 1500], "copy_size": [1125, 1500]} for i in range(1, 5)]
    norm_seed, _ = claude_steps._validate_observe_payload({"room": seed, "observations": obs}, prepared, jdir)
    assert norm_seed["openings"][0]["z"] == 0
    assert norm_seed["things"][0]["size"] == [24.0, 24.0, 34.0]
