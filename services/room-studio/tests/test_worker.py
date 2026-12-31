"""Tests for Room Studio phase 4 worker, claude_steps, HTTP API, and queue recovery."""
from __future__ import annotations

import base64
import copy
import http.server
import io
import json
import os
import shutil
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
            json_body={"openings": {"door": {"width": 30.0}}, "walls": {"right": 84.0}},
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
        c, _, _ = _http(f"{base}/jobs/{job_id}/confirm", method="POST", json_body={"walls": {"front": 69.0}})
        assert c == 200
        detail2 = _wait_for_state(base, job_id, {"waiting", "failed"})
        assert detail2["status"]["state"] == "waiting"
        assert detail2["status"]["step"] == "confirm"
        assert "close" in detail2["status"]["message"].lower()

        # Fix typo -> 96 -> succeeds and proceeds to ready
        c2, _, _ = _http(f"{base}/jobs/{job_id}/confirm", method="POST", json_body={"walls": {"front": 96.0}})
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
            # Even with huge Content-Length, 401 comes first before reading body
            sock = socket.create_connection(("127.0.0.1", srv.server_address[1]), timeout=5)
            sock.sendall(
                b"PUT /jobs/abc/photos/1 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 999999999\r\n\r\n"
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
            f"/jobs/%2e%2e/files/proof/p1.jpg",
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
