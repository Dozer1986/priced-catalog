"""Room Studio background worker, pipeline runner, CLI, and HTTP server."""
from __future__ import annotations

import argparse
import datetime
import http.server
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from PIL import Image, UnidentifiedImageError

from claude_steps import _write_bytes_atomic, _write_json_atomic
from partslib import PARTS
from price import validate_prices
from schema import SIZE_TOL, ValidationError as SchemaValidationError, validate_design
from walk import DEFAULT_AVATAR_DIR, REQUIRED_AVATAR_FILES

ENGINE_DIR = Path(__file__).resolve().parent
ENGINE_FILES = ("jobs.py", "layers.py", "check_layers.py", "render.py", "scene.py", "schema.py", "walk.py")

JOB_ID_RE = re.compile(r"^[a-z0-9-]{3,60}$")
SLOT_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
ENCODED_DOT_OR_SLASH_RE = re.compile(r"%2e|%2f|%5c", re.IGNORECASE)

ALLOWED_ORIGIN = "https://dozer1986.github.io"
ALLOWED_USER = "kamotec"
MAX_PHOTO_BYTES = 25 * 1024 * 1024
MAX_JSON_BYTES = 4 * 1024 * 1024
IMAGE_SUFFIXES = frozenset({".jpg", ".jpeg", ".png"})
FILE_BUCKETS = frozenset({"proof", "site", "doc", "shots"})

RUNNABLE_STEPS = ("observe", "solve", "design", "prices", "render", "layers", "page", "check")
STEP_TIMEOUTS = {
    "observe": 20 * 60,
    "design": 20 * 60,
    "render": 4 * 3600,
    "solve": 15 * 60,
    "prices": 15 * 60,
    "layers": 15 * 60,
    "page": 15 * 60,
    "check": 15 * 60,
}
WALK_RENDER_TIMEOUT_SEC: float = 30 * 60

EXTRA_MIME_TYPES = {
    ".webp": "image/webp",
    ".html": "text/html; charset=utf-8",
    ".pdf": "application/pdf",
    ".json": "application/json",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
}


class StepFailure(RuntimeError):
    """Plain-sentence error when a pipeline step fails."""


class SolveRefusal(StepFailure):
    """Solver refused due to missing scale, unplaceable photo, or undetermined value."""


class BadRequestError(ValueError):
    """HTTP 400 plain-sentence error."""


class NotFoundError(LookupError):
    """HTTP 404 plain-sentence error."""


class ConflictError(RuntimeError):
    """HTTP 409 plain-sentence error."""


class LengthRequiredError(RuntimeError):
    """HTTP 411 plain-sentence error."""


class PayloadTooLargeError(RuntimeError):
    """HTTP 413 plain-sentence error."""


STATUS_LOCK = threading.RLock()


def jobs_root() -> Path:
    return Path(os.environ.get("ROOM_STUDIO_JOBS", "/root/work/rooms"))


def couch_url() -> str:
    return os.environ.get("COUCH_URL", "http://127.0.0.1:5984").rstrip("/")


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _reject_json_constant(val: str) -> Any:
    raise ValueError(f"Invalid JSON constant {val!r}")


def _plain_sentence(raw: str, fallback: str) -> str:
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    fail_lines = [ln for ln in lines if ln.startswith(("FAIL ", "[FAIL]"))]
    errors = re.findall(r"^(?:\w+\.)*\w*(?:Error|Exception): .+", raw, re.M)
    if fail_lines:
        chosen = "; ".join(fail_lines)
    elif errors:  # the last line of a traceback, wherever other output stands
        chosen = errors[-1]
    else:
        # Prefer the final exception line if Python printed a traceback
        chosen = ""
        for ln in reversed(lines):
            if ln.startswith("Traceback ") or ln.startswith('File "') or ln.startswith("^"):
                continue
            chosen = ln
            break
    for prefix in ("RefusalError:", "ClaudeStepError:", "ValidationError:", "RuntimeError:", "ValueError:", "FileNotFoundError:"):
        if prefix in chosen:
            chosen = chosen.split(prefix, 1)[1].strip()
            break
    txt = " ".join((chosen or fallback).split())
    if len(txt) > 260:
        txt = txt[:257].rstrip() + "..."
    if txt and txt[-1] not in ".!?":
        txt += "."
    return txt or fallback


def copy_engine(job_dir: Path) -> None:
    """Copy Room Studio engine files and partslib into ``job_dir``."""
    job_dir.mkdir(parents=True, exist_ok=True)
    for fname in ENGINE_FILES:
        shutil.copy2(ENGINE_DIR / fname, job_dir / fname)

    src_parts = ENGINE_DIR / "partslib"
    dst_parts = job_dir / "partslib"
    dst_parts.mkdir(parents=True, exist_ok=True)
    want_names = {p.name for p in src_parts.glob("*.py")}
    for old in dst_parts.glob("*.py"):
        if old.name not in want_names:
            old.unlink()
    for src in src_parts.glob("*.py"):
        shutil.copy2(src, dst_parts / src.name)


def resolve_job_dir(job_id: str) -> Path:
    """Validate ``job_id`` and return its directory inside ``jobs_root()``."""
    if not JOB_ID_RE.match(job_id):
        raise BadRequestError("Invalid job id.")
    root = jobs_root().resolve()
    candidate = (root / job_id).resolve()
    if not candidate.is_relative_to(root) or candidate == root:
        raise BadRequestError("Invalid job id.")
    if not candidate.is_dir() or not (candidate / "job.json").is_file():
        raise NotFoundError("Job not found.")
    return candidate


def _default_status() -> dict[str, Any]:
    return {
        "step": "intake",
        "state": "waiting",
        "message": "Upload at least 4 photos and start the job.",
        "updated": _utc_now(),
        "history": [],
    }


def load_status(job_dir: Path) -> dict[str, Any]:
    p = job_dir / "status.json"
    if not p.is_file():
        return _default_status()
    return _read_json(p)


def save_status(job_dir: Path, status: dict[str, Any]) -> dict[str, Any]:
    status["updated"] = _utc_now()
    _write_json_atomic(job_dir / "status.json", status)
    return status


def _validate_job_payload(data: Any) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise BadRequestError("Send job details as a JSON object.")
    title = data.get("title")
    if not isinstance(title, str) or not title.strip():
        raise BadRequestError("Provide a non-empty job title.")
    area = data.get("area")
    if not isinstance(area, str) or not area.strip():
        raise BadRequestError("Provide a non-empty service area.")
    client = data.get("client", "")
    if not isinstance(client, str):
        raise BadRequestError("Client must be a string.")
    wishes = data.get("wishes", "")
    if not isinstance(wishes, str):
        raise BadRequestError("Wishes must be a string.")
    pays_travel = data.get("pays_travel", True)
    if not isinstance(pays_travel, bool):
        raise BadRequestError("pays_travel must be true or false.")

    raw_taped = data.get("taped_lengths", [])
    if not isinstance(raw_taped, list):
        raise BadRequestError("taped_lengths must be a list of {what, inches} items.")
    taped_lengths: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_taped):
        if not isinstance(item, dict):
            raise BadRequestError(f"taped_lengths[{idx}] must be an object with what and inches.")
        what = item.get("what")
        inches = item.get("inches")
        if not isinstance(what, str) or not what.strip():
            raise BadRequestError(f"taped_lengths[{idx}].what must be a non-empty string.")
        if not isinstance(inches, (int, float)) or isinstance(inches, bool) or inches <= 0:
            raise BadRequestError(f"taped_lengths[{idx}].inches must be a positive number.")
        taped_lengths.append({"what": what.strip(), "inches": float(inches)})

    job: dict[str, Any] = {
        "title": title.strip(),
        "client": client.strip(),
        "wishes": wishes.strip(),
        "area": area.strip(),
        "taped_lengths": taped_lengths,
        "pays_travel": pays_travel,
        "created": _utc_now(),
    }
    for extra in ("from", "email", "good_until"):
        if extra in data and data[extra] is not None:
            if not isinstance(data[extra], str):
                raise BadRequestError(f"{extra} must be a string.")
            job[extra] = data[extra].strip()
    return job


def _make_job_id(title: str, root: Path) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:36].strip("-")
    if len(slug) < 3:
        slug = "room"
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d%H%M%S")
    for _ in range(10):
        cand = f"{slug}-{stamp}-{secrets.token_hex(2)}"[:60].strip("-")
        if JOB_ID_RE.match(cand) and not (root / cand).exists():
            return cand
    return f"job-{secrets.token_hex(6)}"


def create_job(data: Any) -> tuple[str, dict[str, Any], dict[str, Any]]:
    job = _validate_job_payload(data)
    root = jobs_root()
    root.mkdir(parents=True, exist_ok=True)
    job_id = _make_job_id(job["title"], root)
    job_dir = root / job_id
    job_dir.mkdir(parents=True, exist_ok=False)
    (job_dir / "photos").mkdir(parents=True, exist_ok=True)
    (job_dir / "logs").mkdir(parents=True, exist_ok=True)
    copy_engine(job_dir)
    _write_json_atomic(job_dir / "job.json", job)
    with STATUS_LOCK:
        status = save_status(job_dir, _default_status())
    return job_id, job, status


def _require_idle(job_dir: Path) -> dict[str, Any]:
    with STATUS_LOCK:
        status = load_status(job_dir)
        if status.get("state") == "running":
            raise ConflictError("Job is currently running.")
        return status


def update_job(job_dir: Path, data: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    new_job = _validate_job_payload(data)
    with STATUS_LOCK:
        status = _require_idle(job_dir)
        old_job = _read_json(job_dir / "job.json")
        if isinstance(old_job, dict) and old_job.get("created"):
            new_job["created"] = old_job["created"]
        _write_json_atomic(job_dir / "job.json", new_job)
        return new_job, status


def delete_job_photo(job_dir: Path, filename: str) -> dict[str, Any]:
    with STATUS_LOCK:
        _require_idle(job_dir)
        listed = {p.name: p for p in _list_photos(job_dir)}
        if filename not in listed:
            raise NotFoundError("Photo not found.")
        listed[filename].unlink()
        remaining = [p.name for p in _list_photos(job_dir)]
        return {"deleted": filename, "photos": remaining, "count": len(remaining)}


def _list_photos(job_dir: Path) -> list[Path]:
    pdir = job_dir / "photos"
    if not pdir.is_dir():
        return []
    return sorted(p for p in pdir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_SUFFIXES)


def save_uploaded_photo(job_dir: Path, slot: str, raw_bytes: bytes) -> dict[str, Any]:
    if not SLOT_RE.match(slot):
        raise BadRequestError("Invalid photo slot name.")
    if not raw_bytes:
        raise BadRequestError("Photo body is empty.")
    if len(raw_bytes) > MAX_PHOTO_BYTES:
        raise PayloadTooLargeError("The photo is too big (over 25 MB).")

    try:
        with Image.open(io.BytesIO(raw_bytes)) as im:
            fmt = (im.format or "").upper()
            im.verify()
        with Image.open(io.BytesIO(raw_bytes)) as im2:
            im2.load()
            size = list(im2.size)
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError) as exc:
        raise BadRequestError("Upload must be a valid JPEG or PNG image.") from exc

    if fmt not in ("JPEG", "PNG"):
        raise BadRequestError("Upload must be a JPEG or PNG image (convert HEIC to JPEG first).")

    ext = ".jpg" if fmt == "JPEG" else ".png"
    prefix = f"photo_{int(slot):02d}" if slot.isdigit() else f"photo_{slot}"
    filename = f"{prefix}{ext}"
    photos_dir = job_dir / "photos"
    photos_dir.mkdir(parents=True, exist_ok=True)
    for old in photos_dir.glob(f"{prefix}.*"):
        old.unlink()
    _write_bytes_atomic(photos_dir / filename, raw_bytes)
    return {"photo": filename, "size": size, "count": len(_list_photos(job_dir))}


def _uv_bin() -> str:
    return os.environ.get("UV_BIN") or shutil.which("uv") or "uv"


def _render_bin() -> str:
    return os.environ.get("RENDER_BIN") or shutil.which("render") or "/root/.local/bin/render"


def _run_subproc(
    cmd: list[str],
    *,
    cwd: Path,
    log_path: Path,
    step: str,
    env: dict[str, str] | None = None,
    timeout_sec: int,
    allow_nonzero: bool = False,
) -> tuple[int, str, str]:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    run_env = os.environ.copy() if env is None else env
    with log_path.open("a", encoding="utf-8") as lf:
        lf.write(f"=== {_utc_now()} {step}: {' '.join(cmd)} (cwd={cwd}) ===\n")

    try:
        proc = subprocess.Popen(
            cmd,
            cwd=str(cwd),
            env=run_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
    except FileNotFoundError as exc:
        msg = f"Required command not found: {cmd[0]}."
        with log_path.open("a", encoding="utf-8") as lf:
            lf.write(f"[error] {msg}\n")
        raise StepFailure(msg) from exc

    try:
        stdout, stderr = proc.communicate(timeout=timeout_sec)
    except subprocess.TimeoutExpired as exc:
        pgid = proc.pid
        try:
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        deadline = time.monotonic() + 0.5
        while proc.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        out, err = proc.communicate()
        with log_path.open("a", encoding="utf-8") as lf:
            if out:
                lf.write(out)
            if err:
                lf.write(err)
            lf.write(f"\n[timeout] exceeded {timeout_sec}s\n")
        raise StepFailure(f"The {step} step timed out.") from exc

    with log_path.open("a", encoding="utf-8") as lf:
        if stdout:
            lf.write(stdout)
            if not stdout.endswith("\n"):
                lf.write("\n")
        if stderr:
            lf.write("[stderr]\n")
            lf.write(stderr)
            if not stderr.endswith("\n"):
                lf.write("\n")
        lf.write(f"[exit] {proc.returncode}\n")

    if proc.returncode != 0 and not allow_nonzero:
        combined = "\n".join(x for x in (stderr, stdout) if x)
        if step == "solve" and "RefusalError:" in combined:
            raise SolveRefusal(_plain_sentence(combined, "Could not solve room measurements."))
        raise StepFailure(_plain_sentence(combined, f"The {step} step failed."))
    return proc.returncode, stdout, stderr


def _run_claude_step(job_dir: Path, step: str, ok_msg: str) -> str:
    env = os.environ.copy()
    env["CLAUDE_TIMEOUT_SEC"] = str(max(1.0, STEP_TIMEOUTS[step] - 30))
    _run_subproc(
        [sys.executable, str(ENGINE_DIR / "claude_steps.py"), step, str(job_dir)],
        cwd=ENGINE_DIR,
        log_path=job_dir / "logs" / f"{step}.log",
        step=step,
        env=env,
        timeout_sec=STEP_TIMEOUTS[step],
    )
    return ok_msg


def _run_uv(args: list[str], *, cwd: Path, log_path: Path, step: str, allow_nonzero: bool = False) -> tuple[int, str, str]:
    return _run_subproc(
        [_uv_bin(), "run", *args],
        cwd=cwd,
        log_path=log_path,
        step=step,
        timeout_sec=STEP_TIMEOUTS[step],
        allow_nonzero=allow_nonzero,
    )


def _step_observe(job_dir: Path) -> str:
    return _run_claude_step(job_dir, "observe", "Observed room features from photos.")


def _step_solve(job_dir: Path) -> str:
    obs_path = job_dir / "observations.json"
    seed_path = job_dir / "seed_room.json"
    room_path = job_dir / "room.json"
    if not obs_path.is_file():
        raise StepFailure("Missing observations.json; run observe first.")
    use_seed = not room_path.is_file() or (
        seed_path.is_file() and seed_path.stat().st_mtime > room_path.stat().st_mtime
    )
    room_in = seed_path if use_seed else room_path
    if not room_in.is_file():
        raise StepFailure("Missing seed_room.json; run observe first.")

    _run_subproc(
        [
            sys.executable, "-m", "solve.solve", str(obs_path),
            "--room", str(room_in), "--out-room", str(room_path), "--proof-dir", str(job_dir / "proof"),
        ],
        cwd=ENGINE_DIR,
        log_path=job_dir / "logs" / "solve.log",
        step="solve",
        timeout_sec=STEP_TIMEOUTS["solve"],
    )
    return "Solved room measurements and generated proof pictures."


def _step_design(job_dir: Path) -> str:
    return _run_claude_step(job_dir, "design", "Generated design options and camera views.")


def _step_prices(job_dir: Path) -> str:
    job = _read_json(job_dir / "job.json")
    area = str(job.get("area") or "").strip()
    if not area:
        raise StepFailure("Job is missing service area for rates lookup.")
    prices_path = job_dir / "prices.json"
    if prices_path.exists():
        prices_path.unlink()
    _run_subproc(
        [sys.executable, str(ENGINE_DIR / "price.py"), str(job_dir), "fetch", area],
        cwd=ENGINE_DIR,
        log_path=job_dir / "logs" / "prices.log",
        step="prices",
        timeout_sec=STEP_TIMEOUTS["prices"],
    )
    if not job.get("pays_travel", True):
        prices = _read_json(prices_path)
        prices["drive"] = 0
        validate_prices(prices)
        _write_json_atomic(prices_path, prices)
    return f"Fetched rates for {area}."


def _has_walk(job_dir: Path) -> bool:
    design_path = job_dir / "design.json"
    if not design_path.is_file():
        return False
    try:
        design = _read_json(design_path)
    except (OSError, json.JSONDecodeError):
        return False
    return isinstance(design, dict) and design.get("walk") is not None


def _step_render(job_dir: Path) -> str:
    copy_engine(job_dir)
    avatar_dir = job_dir / "avatar"
    shutil.rmtree(avatar_dir, ignore_errors=True)
    log_path = job_dir / "logs" / "render.log"
    env = os.environ.copy()
    env.setdefault("SPP", "64")
    _run_subproc(
        [_render_bin(), "render.py", "--full-looks"],
        cwd=job_dir,
        log_path=log_path,
        step="render",
        env=env,
        timeout_sec=STEP_TIMEOUTS["render"],
    )

    if _has_walk(job_dir):
        src_dir = Path(os.environ.get("ROOM_STUDIO_AVATAR", str(DEFAULT_AVATAR_DIR)))
        missing = [f for f in REQUIRED_AVATAR_FILES if not (src_dir / f).is_file()]
        if missing:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            with log_path.open("a", encoding="utf-8") as lf:
                lf.write(f"[walk] avatar files missing in {src_dir} ({', '.join(missing)}); skipping walk renders\n")
        else:
            try:
                avatar_dir.mkdir(parents=True, exist_ok=True)
                for fname in REQUIRED_AVATAR_FILES:
                    shutil.copy2(src_dir / fname, avatar_dir / fname)
                walk_timeout = WALK_RENDER_TIMEOUT_SEC
                walk_env = env.copy()
                if walk_timeout > 90:
                    walk_env["RENDER_TIMEOUT"] = str(max(1, int(walk_timeout) - 60))
                _run_subproc(
                    [_render_bin(), "render.py", "--walk"],
                    cwd=job_dir,
                    log_path=log_path,
                    step="render-walk",
                    env=walk_env,
                    timeout_sec=walk_timeout,
                )
            except Exception as exc:
                log_path.parent.mkdir(parents=True, exist_ok=True)
                with log_path.open("a", encoding="utf-8") as lf:
                    lf.write(f"[walk] walk render failed, continuing without walk: {exc}\n")
            finally:
                shutil.rmtree(avatar_dir, ignore_errors=True)
    return "Rendered all views and 360 stops."


def _step_layers(job_dir: Path) -> str:
    log_path = job_dir / "logs" / "layers.log"
    _run_uv(["layers.py"], cwd=job_dir, log_path=log_path, step="layers")
    _run_uv(["check_layers.py"], cwd=job_dir, log_path=log_path, step="layers")
    return "Cut and verified WebP layers."


def _step_page(job_dir: Path) -> str:
    log_path = job_dir / "logs" / "page.log"
    _run_uv(["--with", "numpy,pillow,opencv-python-headless", "python", "build_page.py", str(job_dir)], cwd=ENGINE_DIR, log_path=log_path, step="page")
    _run_uv(["--with", "playwright,numpy,pillow,opencv-python-headless", "python", "build_pdf.py", str(job_dir)], cwd=ENGINE_DIR, log_path=log_path, step="page")
    return "Built client page and PDF proposal."


def _step_check(job_dir: Path) -> str:
    rc, stdout, stderr = _run_uv(
        ["--with", "playwright,numpy,pillow,opencv-python-headless", "python", "check_page.py", str(job_dir)],
        cwd=ENGINE_DIR,
        log_path=job_dir / "logs" / "check.log",
        step="check",
        allow_nonzero=True,
    )
    check_path = job_dir / "check.json"
    if check_path.is_file():
        try:
            data = _read_json(check_path)
        except (OSError, json.JSONDecodeError) as exc:
            raise StepFailure("Could not read check.json results.") from exc
        if not data.get("ok"):
            red = [str(c.get("name", "unknown")) for c in data.get("checks", []) if not c.get("ok")]
            names = ", ".join(red) if red else "unknown"
            raise StepFailure(f"Checks failed: {names}.")
        if rc == 0:
            return "All preview and PDF checks passed."
    combined = "\n".join(x for x in (stderr, stdout) if x)
    raise StepFailure(_plain_sentence(combined, "Preview checks failed."))


STEP_HANDLERS = {
    "observe": _step_observe,
    "solve": _step_solve,
    "design": _step_design,
    "prices": _step_prices,
    "render": _step_render,
    "layers": _step_layers,
    "page": _step_page,
    "check": _step_check,
}


def _next_after(step: str, *, confirmed: bool) -> tuple[str, str, str]:
    if step == "observe":
        return "solve", "queued", "Observed room; solving measurements."
    if step == "solve":
        if confirmed:
            return "design", "queued", "Solved updated measurements; designing options."
        return "confirm", "waiting", "Review proof pictures and confirm measurements."
    if step == "design":
        return "prices", "queued", "Design ready; fetching prices."
    if step == "prices":
        return "render", "queued", "Prices fetched; rendering views."
    if step == "render":
        return "layers", "queued", "Renders complete; cutting layers."
    if step == "layers":
        return "page", "queued", "Layers ready; building page and PDF."
    if step == "page":
        return "check", "queued", "Page and PDF built; running checks."
    if step == "check":
        return "ready", "ready", "Preview is ready."
    raise ValueError(f"Unknown step {step!r}")


def execute_single_step(job_dir: Path, step: str, *, standalone: bool = False) -> dict[str, Any]:
    """Run one pipeline step for ``job_dir``, updating ``status.json``."""
    if step not in STEP_HANDLERS:
        raise BadRequestError(f"Unknown step {step!r}.")
    with STATUS_LOCK:
        status = load_status(job_dir)
        if not standalone and (status.get("state") != "queued" or status.get("step") != step):
            return status
        if standalone and status.get("state") == "running":
            raise ConflictError("Job is currently running.")
        confirmed = bool(status.get("confirmed"))
        started = _utc_now()
        status["step"] = step
        status["state"] = "running"
        status["message"] = f"Running {step}."
        save_status(job_dir, status)

    try:
        msg = STEP_HANDLERS[step](job_dir)
    except Exception as exc:
        ended = _utc_now()
        wait_confirm = isinstance(exc, SolveRefusal) and confirmed and not standalone
        plain = str(exc) if isinstance(exc, StepFailure) else _plain_sentence(str(exc), f"The {step} step failed.")
        if not isinstance(exc, StepFailure):
            log_path = job_dir / "logs" / f"{step}.log"
            log_path.parent.mkdir(parents=True, exist_ok=True)
            with log_path.open("a", encoding="utf-8") as lf:
                lf.write(traceback.format_exc())
        with STATUS_LOCK:
            status = load_status(job_dir)
            status.setdefault("history", []).append({"step": step, "started": started, "ended": ended, "ok": False, "message": plain})
            status["step"] = "confirm" if wait_confirm else step
            status["state"] = "waiting" if wait_confirm else "failed"
            status["message"] = plain
            return save_status(job_dir, status)

    ended = _utc_now()
    nxt_step, nxt_state, nxt_msg = _next_after(step, confirmed=False if step == "observe" else confirmed)
    with STATUS_LOCK:
        status = load_status(job_dir)
        if step == "observe":
            status["confirmed"] = False
        status.setdefault("history", []).append(
            {"step": step, "started": started, "ended": ended, "ok": True, "message": msg}
        )
        status["step"] = nxt_step
        if standalone and nxt_state == "queued":
            status["state"] = "waiting"
            status["message"] = f"Finished {step}; next step is {nxt_step}."
        else:
            status["state"] = nxt_state
            status["message"] = nxt_msg if nxt_state in ("waiting", "ready") else msg
        return save_status(job_dir, status)


def run_job_pipeline(job_dir: Path, *, stop_flag: threading.Event | None = None) -> dict[str, Any]:
    """Run ``job_dir`` from its current step until waiting, failed, or ready."""
    with STATUS_LOCK:
        status = load_status(job_dir)
    if status.get("state") == "ready":
        return status
    if status.get("step") == "intake":
        raise BadRequestError("Start the job first.")
    if status.get("step") == "confirm" and status.get("state") == "waiting":
        return status

    while True:
        if stop_flag is not None and stop_flag.is_set():
            with STATUS_LOCK:
                return load_status(job_dir)
        with STATUS_LOCK:
            status = load_status(job_dir)
        cur_step = status.get("step")
        if status.get("state") != "queued" or cur_step not in STEP_HANDLERS:
            return status
        status = execute_single_step(job_dir, cur_step, standalone=False)
        if status.get("state") in ("waiting", "failed", "ready"):
            return status


def _check_positive_num(val: Any, label: str, *, allow_zero: bool = False) -> float:
    if not isinstance(val, (int, float)) or isinstance(val, bool):
        raise BadRequestError(f"{label} must be a number.")
    f = float(val)
    if (allow_zero and f < 0) or (not allow_zero and f <= 0):
        raise BadRequestError(f"{label} must be {'non-negative' if allow_zero else 'positive'}.")
    return f


def apply_confirm(job_dir: Path, payload: Any) -> tuple[dict[str, Any], bool]:
    """Apply confirmed/corrected measurements as ``taped`` in ``room.json``; return (room, changed)."""
    room_path = job_dir / "room.json"
    if not room_path.is_file():
        raise BadRequestError("Room measurements are not ready yet.")
    if payload is None or payload == "":
        payload = {}
    if not isinstance(payload, dict):
        raise BadRequestError("Confirm payload must be a JSON object.")
    extra = set(payload.keys()) - {"numbers"}
    if extra:
        raise BadRequestError(f"Unknown confirm key(s): {', '.join(sorted(extra))}.")
    numbers = payload.get("numbers", {})
    if not isinstance(numbers, dict):
        raise BadRequestError("numbers must be an object.")

    room = _read_json(room_path)
    walls_by_id = {w["id"]: w for w in room.get("walls", [])}
    openings_by_id = {o["id"]: o for o in room.get("openings", [])}
    things_by_id = {t["id"]: t for t in room.get("things", [])}
    changed = False

    for key, raw in numbers.items():
        if key == "ceiling":
            val = _check_positive_num(raw, "ceiling")
            changed = changed or abs(val - float(room["ceiling"]["value"])) > 1e-6
            room["ceiling"] = {"value": val, "source": "taped"}
            continue
        parts = key.split(".")
        kind = parts[0]
        if kind == "wall" and len(parts) == 2:
            if parts[1] not in walls_by_id:
                raise BadRequestError(f"Unknown wall {parts[1]!r}.")
            val = _check_positive_num(raw, key)
            w = walls_by_id[parts[1]]
            changed = changed or abs(val - float(w["length"]["value"])) > 1e-6
            w["length"] = {"value": val, "source": "taped"}
        elif kind == "opening" and len(parts) == 3:
            oid, fk = parts[1], parts[2]
            if oid not in openings_by_id:
                raise BadRequestError(f"Unknown opening {oid!r}.")
            if fk not in ("at", "width", "height", "z"):
                raise BadRequestError(f"Unknown opening field {fk!r}.")
            val = _check_positive_num(raw, key, allow_zero=(fk in ("at", "z")))
            op = openings_by_id[oid]
            changed = changed or abs(val - float(op[fk])) > 1e-6
            op[fk] = val
            taped = set(op.get("taped", [])) | {fk}
            op["taped"] = sorted(taped)
            op["guessed"] = [k for k in op.get("guessed", []) if k not in taped]
            if isinstance(op.get("pm"), dict):
                op["pm"].pop(fk, None)
            if taped >= {"at", "width", "height", "z"}:
                op["source"] = "taped"
                op.pop("pm", None)
            elif op.get("pm") == {}:
                op.pop("pm", None)
        elif kind == "thing" and len(parts) == 3:
            tid, fk = parts[1], parts[2]
            if tid not in things_by_id:
                raise BadRequestError(f"Unknown thing {tid!r}.")
            if fk not in ("at", "z", "w", "d", "h", "off"):
                raise BadRequestError(f"Unknown thing field {fk!r}.")
            val = _check_positive_num(raw, key, allow_zero=(fk in ("at", "z", "off")))
            th = things_by_id[tid]
            if fk in ("at", "z", "off"):
                cur = float(th.get(fk, 0.0))
                changed = changed or abs(val - cur) > 1e-6
                th[fk] = val
                if isinstance(th.get("pm"), dict):
                    th["pm"].pop(fk, None)
            else:
                idx = ("w", "d", "h").index(fk)
                spec = PARTS.get(th.get("part", ""))
                if spec is not None and not spec.resizable[idx] and abs(val - float(spec.default_size[idx])) > SIZE_TOL:
                    axis = ("width", "depth", "height")[idx]
                    raise BadRequestError(
                        f"{th.get('part', tid)} {axis} is fixed at {spec.default_size[idx]:g}\" and cannot be changed."
                    )
                changed = changed or abs(val - float(th["size"][idx])) > 1e-6
                th["size"][idx] = val
                if isinstance(th.get("pm"), dict) and isinstance(th["pm"].get("size"), list):
                    th["pm"]["size"][idx] = 0.0
                    if all(v == 0.0 for v in th["pm"]["size"]):
                        th["pm"].pop("size", None)
            taped = set(th.get("taped", [])) | {fk}
            th["taped"] = sorted(taped)
            th["guessed"] = [k for k in th.get("guessed", []) if k not in taped]
            need = {"at", "z", "w", "d", "h"} | ({"off"} if float(th.get("off", 0) or 0) > 0 else set())
            if taped >= need or ("size" in taped and taped >= (need - {"w", "d", "h"})):
                th["source"] = "taped"
                th.pop("pm", None)
            elif th.get("pm") == {}:
                th.pop("pm", None)
        else:
            raise BadRequestError(f"Unknown measurement key {key!r}.")

    _write_json_atomic(room_path, room)
    return room, changed


def start_job(job_dir: Path) -> dict[str, Any]:
    """Queue a job from its first step."""
    with STATUS_LOCK:
        status = _require_idle(job_dir)
        if len(_list_photos(job_dir)) < 4:
            raise BadRequestError("Upload at least 4 photos before starting.")
        if not (_read_json(job_dir / "job.json")).get("taped_lengths"):
            raise BadRequestError("Provide at least one taped length before starting.")
        status.update(step="observe", state="queued", confirmed=False, message="Queued for observation.")
        save_status(job_dir, status)
    return status


def confirm_job(job_dir: Path, payload: Any) -> tuple[dict[str, Any], dict[str, Any], bool]:
    """Take the confirmed measurements and queue what comes next; returns (status, room, solve again)."""
    with STATUS_LOCK:
        status = load_status(job_dir)
        if status.get("state") != "waiting" or status.get("step") != "confirm":
            raise ConflictError("Job is not waiting for measurement confirmation.")
        room, changed = apply_confirm(job_dir, payload)
        last_solve = next(
            (h for h in reversed(status.get("history", [])) if isinstance(h, dict) and h.get("step") == "solve"),
            None,
        )
        re_solve = changed or (last_solve is not None and last_solve.get("ok") is False)
        now = _utc_now()
        status.setdefault("history", []).append({
            "step": "confirm", "started": now, "ended": now, "ok": True,
            "message": "Updated measurements; re-solving." if changed else ("Re-solving room." if re_solve else "Measurements confirmed."),
        })
        status.update(
            confirmed=True,
            step="solve" if re_solve else "design",
            state="queued",
            message="Re-solving room with updated measurements." if re_solve else "Measurements confirmed; designing options.",
        )
        save_status(job_dir, status)
    return status, room, re_solve


class WorkerQueue:
    """Single-job-at-a-time oldest-first background worker."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def recover_running(self) -> None:
        root = jobs_root()
        if not root.is_dir():
            return
        for entry in sorted(root.iterdir()):
            if not entry.is_dir() or not JOB_ID_RE.match(entry.name) or not (entry / "job.json").is_file():
                continue
            try:
                with STATUS_LOCK:
                    job = _read_json(entry / "job.json")
                    status = load_status(entry)
                    if not isinstance(job, dict) or not isinstance(status, dict):
                        raise ValueError("job.json and status.json must be JSON objects.")
                    if status.get("state") == "running":
                        status["state"] = "queued"
                        status["message"] = f"Restarting interrupted {status.get('step', 'job')} step."
                        save_status(entry, status)
            except (OSError, ValueError, TypeError, AttributeError) as exc:
                print(f"Skipping broken job {entry.name}: {exc}", flush=True)

    def start(self) -> None:
        self.recover_running()
        if self._thread is None or not self._thread.is_alive():
            self._stop.clear()
            self._thread = threading.Thread(target=self._loop, name="room-studio-worker", daemon=True)
            self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        with self._cond:
            self._cond.notify_all()
        if self._thread is not None:
            self._thread.join(timeout=timeout)

    def wake(self) -> None:
        with self._cond:
            self._cond.notify_all()

    def _oldest_queued_job(self) -> Path | None:
        root = jobs_root()
        if not root.is_dir():
            return None
        cands: list[tuple[str, str, str, Path]] = []
        for entry in root.iterdir():
            if not entry.is_dir() or not JOB_ID_RE.match(entry.name) or not (entry / "job.json").is_file():
                continue
            try:
                job = _read_json(entry / "job.json")
                status = load_status(entry)
                if not isinstance(job, dict) or not isinstance(status, dict):
                    continue
            except (OSError, ValueError):
                continue
            if status.get("state") == "queued":
                cands.append((str(job.get("created") or ""), str(status.get("updated") or ""), entry.name, entry))
        if not cands:
            return None
        cands.sort(key=lambda item: (item[0], item[1], item[2]))
        return cands[0][3]

    def _loop(self) -> None:
        while not self._stop.is_set():
            job_dir = self._oldest_queued_job()
            if job_dir is None:
                with self._cond:
                    if not self._stop.is_set():
                        self._cond.wait(timeout=1.0)
                continue
            try:
                run_job_pipeline(job_dir, stop_flag=self._stop)
            except Exception as exc:
                with STATUS_LOCK:
                    status = load_status(job_dir)
                    status["state"] = "failed"
                    status["message"] = _plain_sentence(str(exc), "Job failed unexpectedly.")
                    save_status(job_dir, status)


def _check_couch_login(auth_header: str | None) -> tuple[bool, int]:
    """Return (ok, error_status) using CouchDB Basic _session for user ``kamotec``."""
    if not auth_header or not auth_header.startswith("Basic "):
        return False, 401
    req = urllib.request.Request(f"{couch_url()}/_session", headers={"Authorization": auth_header})
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status != 200:
                return False, 401
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError:
        return False, 401
    except urllib.error.URLError:
        return False, 503
    except Exception:
        return False, 401
    user = (body.get("userCtx") or {}).get("name")
    return (user == ALLOWED_USER), 401


def _list_bucket_files(bucket_dir: Path) -> list[str]:
    if not bucket_dir.is_dir():
        return []
    out = [
        p.relative_to(bucket_dir).as_posix()
        for p in sorted(bucket_dir.rglob("*"))
        if p.is_file()
    ]
    return out


def _job_summary(job_dir: Path) -> dict[str, Any]:
    job = _read_json(job_dir / "job.json")
    status = load_status(job_dir)
    if not isinstance(job, dict) or not isinstance(status, dict):
        raise ValueError("job.json and status.json must be JSON objects.")
    return {
        "id": job_dir.name,
        "title": job.get("title", ""),
        "client": job.get("client", ""),
        "area": job.get("area", ""),
        "created": job.get("created", ""),
        "status": status,
    }


def _read_unfinished(path: Path) -> Any:
    """A step's own output; None while it is missing or the step is still writing it."""
    try:
        return _read_json(path)
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def _job_detail(job_dir: Path) -> dict[str, Any]:
    job = _read_json(job_dir / "job.json")
    status = load_status(job_dir)
    is_ready = status.get("state") == "ready"

    room_path = job_dir / "room.json"
    seed_path = job_dir / "seed_room.json"
    room = _read_unfinished(room_path) or _read_unfinished(seed_path)
    design_path = job_dir / "design.json"
    design = _read_unfinished(design_path)
    worst_path = job_dir / "proof" / "worst_marks.json"
    worst_marks = _read_unfinished(worst_path)
    check_path = job_dir / "check.json"
    check_data = _read_unfinished(check_path)

    proof_all = _list_bucket_files(job_dir / "proof")
    proof_imgs = [f for f in proof_all if Path(f).suffix.lower() in IMAGE_SUFFIXES]
    files = {
        "proof": proof_all,
        "shots": _list_bucket_files(job_dir / "shots"),
        "site": _list_bucket_files(job_dir / "site") if is_ready else [],
        "doc": _list_bucket_files(job_dir / "doc") if is_ready else [],
    }
    return {
        "id": job_dir.name,
        "job": job,
        "status": status,
        "photos": [p.name for p in _list_photos(job_dir)],
        "room": room,
        "design": design,
        "proof": proof_imgs,
        "worst_marks": worst_marks,
        "check": check_data,
        "files": files,
        "preview": "site/index.html" if (is_ready and (job_dir / "site" / "index.html").is_file()) else None,
    }


def _safe_bucket_file(job_dir: Path, bucket: str, raw_rest: str) -> Path:
    if bucket not in FILE_BUCKETS:
        raise NotFoundError("Unknown file group.")
    if not raw_rest or raw_rest.startswith("/") or "\\" in raw_rest or "\x00" in raw_rest:
        raise BadRequestError("Invalid file path.")
    if ENCODED_DOT_OR_SLASH_RE.search(raw_rest):
        raise BadRequestError("Invalid file path.")
    decoded = urllib.parse.unquote(raw_rest)
    if not decoded or decoded.startswith("/") or "\\" in decoded or "\x00" in decoded:
        raise BadRequestError("Invalid file path.")
    parts = decoded.split("/")
    if any(seg in ("", ".", "..") for seg in parts):
        raise BadRequestError("Invalid file path.")

    bucket_dir = (job_dir / bucket).resolve()
    target = (bucket_dir / Path(*parts)).resolve()
    if not target.is_relative_to(bucket_dir) or target == bucket_dir:
        raise BadRequestError("Invalid file path.")
    if not target.is_file():
        raise NotFoundError("File not found.")
    return target


class RoomStudioHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "RoomStudioWorker/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress default stderr logging; we emit sanitized one-line logs without headers.
        return

    _body_read = True  # _dispatch sets it to False for each request

    _ERROR_CODES = (
        (BadRequestError, 400),
        (NotFoundError, 404),
        (ConflictError, 409),
        (LengthRequiredError, 411),
        (PayloadTooLargeError, 413),
    )

    def _cors_headers(self) -> None:
        self.send_header("Vary", "Origin")
        if self.headers.get("Origin") == ALLOWED_ORIGIN:
            self.send_header("Access-Control-Allow-Origin", ALLOWED_ORIGIN)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Max-Age", "600")

    def _send_json(self, code: int, payload: Any, started: float) -> None:
        self._send_bytes(code, "application/json", json.dumps(payload).encode("utf-8"), started)

    def _skip_unread_body(self) -> None:
        """Bytes of a body no handler read would be taken for the start of the next request on this connection."""
        if self._body_read or self.close_connection:
            return
        self._body_read = True
        cl = self.headers.get("Content-Length", "0")
        if cl.isdecimal() and int(cl) <= MAX_PHOTO_BYTES:
            self.rfile.read(int(cl))
        else:
            self.close_connection = True

    def _send_bytes(self, code: int, content_type: str, data: bytes, started: float) -> None:
        self._skip_unread_body()
        self.send_response(code)
        self._cors_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        ms = int((time.monotonic() - started) * 1000)
        print(f"{self.command} {self.path.split('?', 1)[0]} {code} {ms}ms", flush=True)

    def _raw_path(self) -> str:
        return self.path.split("?", 1)[0]

    def _require_auth(self, started: float) -> bool:
        ok, err_code = _check_couch_login(self.headers.get("Authorization"))
        if ok:
            return True
        self.close_connection = True
        msg = "Authentication service unavailable." if err_code == 503 else "Login rejected."
        self._send_json(err_code, {"error": msg}, started)
        return False

    def _read_body(self, max_bytes: int, too_big_msg: str, *, required: bool = True) -> bytes:
        cl_raw = self.headers.get("Content-Length")
        if cl_raw is None:
            if required:
                raise LengthRequiredError("Content-Length header is required.")
            return b""
        try:
            cl = int(cl_raw)
        except ValueError as exc:
            raise BadRequestError("Invalid Content-Length header.") from exc
        if cl < 0:
            raise BadRequestError("Invalid Content-Length header.")
        if cl > max_bytes:
            self.close_connection = True
            raise PayloadTooLargeError(too_big_msg)
        self._body_read = True
        data = self.rfile.read(cl)
        if len(data) != cl:
            raise BadRequestError("Incomplete request body.")
        return data

    def _read_json_body(self, *, allow_empty: bool = False) -> Any:
        raw = self._read_body(MAX_JSON_BYTES, "Request body is too large.", required=not allow_empty)
        if not raw.strip():
            if allow_empty:
                return {}
            raise BadRequestError("Request body must be valid JSON.")
        try:
            return json.loads(raw.decode("utf-8"), parse_constant=_reject_json_constant)
        except (UnicodeDecodeError, ValueError) as exc:
            raise BadRequestError("Request body must be valid JSON.") from exc

    def _parse_segments(self) -> list[str]:
        raw = self._raw_path()
        if not raw.startswith("/") or "\\" in raw or "\x00" in raw:
            raise BadRequestError("Invalid request path.")
        segs = raw[1:].split("/") if len(raw) > 1 else []
        for seg in segs:
            if ENCODED_DOT_OR_SLASH_RE.search(seg):
                raise BadRequestError("Invalid request path.")
        decoded = [urllib.parse.unquote(s) for s in segs]
        if any(s in (".", "..") or "/" in s or "\\" in s or "\x00" in s for s in decoded):
            raise BadRequestError("Invalid request path.")
        return decoded

    def do_OPTIONS(self) -> None:
        started = time.monotonic()
        origin = self.headers.get("Origin")
        code = 204 if origin == ALLOWED_ORIGIN else 403
        self.send_response(code)
        self._cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()
        ms = int((time.monotonic() - started) * 1000)
        print(f"OPTIONS {self._raw_path()} {code} {ms}ms", flush=True)

    def _dispatch(self, handler) -> None:
        started = time.monotonic()
        self._body_read = False
        if not self._require_auth(started):
            return
        try:
            handler(started)
        except tuple(cls for cls, _ in self._ERROR_CODES) as exc:
            code = next(c for cls, c in self._ERROR_CODES if isinstance(exc, cls))
            self._send_json(code, {"error": str(exc)}, started)
        except Exception:
            traceback.print_exc()
            self._send_json(500, {"error": "Internal server error."}, started)

    def do_GET(self) -> None:
        if self._raw_path() == "/health":
            self._send_json(200, {"ok": True}, time.monotonic())
            return
        self._dispatch(self._handle_get)

    def do_POST(self) -> None:
        self._dispatch(self._handle_post)

    def do_PUT(self) -> None:
        self._dispatch(self._handle_put)

    def do_DELETE(self) -> None:
        self._dispatch(self._handle_delete)

    def _handle_get(self, started: float) -> None:
        raw_path = self._raw_path()
        # Handle /jobs/<id>/files/<bucket>/<rest...> preserving slashes in <rest>
        if raw_path.startswith("/jobs/"):
            after_jobs = raw_path[len("/jobs/"):]
            parts = after_jobs.split("/", 3)
            if len(parts) == 4 and parts[1] == "files":
                raw_id, _, bucket, raw_rest = parts
                if ENCODED_DOT_OR_SLASH_RE.search(raw_id) or ENCODED_DOT_OR_SLASH_RE.search(bucket):
                    raise BadRequestError("Invalid file path.")
                job_id = urllib.parse.unquote(raw_id)
                job_dir = resolve_job_dir(job_id)
                if bucket in ("site", "doc") and load_status(job_dir).get("state") != "ready":
                    raise NotFoundError("Preview is not ready.")
                target = _safe_bucket_file(job_dir, bucket, raw_rest)
                ctype = EXTRA_MIME_TYPES.get(target.suffix.lower()) or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                self._send_bytes(200, ctype, target.read_bytes(), started)
                return

        segs = self._parse_segments()
        if segs == ["jobs"]:
            root = jobs_root()
            items: list[dict[str, Any]] = []
            if root.is_dir():
                for entry in root.iterdir():
                    if entry.is_dir() and JOB_ID_RE.match(entry.name) and (entry / "job.json").is_file():
                        try:
                            items.append(_job_summary(entry))
                        except (OSError, ValueError, TypeError, AttributeError) as exc:
                            print(f"Skipping broken job {entry.name}: {exc}", flush=True)
            items.sort(key=lambda j: (j["created"], j["id"]))
            self._send_json(200, {"jobs": items}, started)
            return

        if len(segs) == 2 and segs[0] == "jobs":
            job_dir = resolve_job_dir(segs[1])
            self._send_json(200, _job_detail(job_dir), started)
            return

        self._send_json(404, {"error": "Not found."}, started)

    def _handle_post(self, started: float) -> None:
        segs = self._parse_segments()
        if segs == ["jobs"]:
            payload = self._read_json_body()
            job_id, job, status = create_job(payload)
            self._send_json(201, {"id": job_id, "job": job, "status": status}, started)
            return

        if len(segs) == 3 and segs[0] == "jobs" and segs[2] == "start":
            status = start_job(resolve_job_dir(segs[1]))
            self.server.queue.wake()  # type: ignore[attr-defined]
            self._send_json(200, {"status": status}, started)
            return

        if len(segs) == 3 and segs[0] == "jobs" and segs[2] == "confirm":
            job_dir = resolve_job_dir(segs[1])
            status, room, changed = confirm_job(job_dir, self._read_json_body(allow_empty=True))
            self.server.queue.wake()  # type: ignore[attr-defined]
            self._send_json(200, {"status": status, "room": room, "re_solve": changed}, started)
            return

        if len(segs) == 3 and segs[0] == "jobs" and segs[2] == "retry":
            job_dir = resolve_job_dir(segs[1])
            with STATUS_LOCK:
                status = _require_idle(job_dir)
                state, step = status.get("state"), status.get("step")
                if state == "ready":
                    raise BadRequestError("Job is already ready.")
                if step == "intake":
                    raise BadRequestError("Start the job first.")
                if step == "confirm" and state == "waiting":
                    raise BadRequestError("Confirm the measurements instead of retrying.")
                status.update(state="queued", message=f"Retrying {step}.")
                save_status(job_dir, status)
            self.server.queue.wake()  # type: ignore[attr-defined]
            self._send_json(200, {"status": status}, started)
            return

        self._send_json(404, {"error": "Not found."}, started)

    def _handle_put(self, started: float) -> None:
        segs = self._parse_segments()
        if len(segs) == 2 and segs[0] == "jobs":
            job_dir = resolve_job_dir(segs[1])
            _require_idle(job_dir)
            job, status = update_job(job_dir, self._read_json_body())
            self._send_json(200, {"id": job_dir.name, "job": job, "status": status}, started)
            return

        if len(segs) == 4 and segs[0] == "jobs" and segs[2] == "photos":
            job_dir = resolve_job_dir(segs[1])
            _require_idle(job_dir)
            raw = self._read_body(MAX_PHOTO_BYTES, "The photo is too big (over 25 MB).")
            with STATUS_LOCK:
                _require_idle(job_dir)
                info = save_uploaded_photo(job_dir, segs[3], raw)
            self._send_json(200, info, started)
            return

        if len(segs) == 3 and segs[0] == "jobs" and segs[2] == "design":
            job_dir = resolve_job_dir(segs[1])
            _require_idle(job_dir)
            design = self._read_json_body()
            with STATUS_LOCK:
                status = _require_idle(job_dir)
                if status.get("step") in ("intake", "observe", "solve", "confirm"):
                    raise ConflictError("Confirm the room measurements before editing the design.")
                room_path = job_dir / "room.json"
                if not room_path.is_file():
                    raise BadRequestError("Room measurements are not ready yet.")
                try:
                    validate_design(design, _read_json(room_path))
                except SchemaValidationError as exc:
                    raise BadRequestError(_plain_sentence(str(exc), "Invalid design.")) from exc
                _write_json_atomic(job_dir / "design.json", design)
                status.update(step="prices", state="queued", message="Design saved; updating prices and rendering.")
                save_status(job_dir, status)
            self.server.queue.wake()  # type: ignore[attr-defined]
            self._send_json(200, {"status": status, "design": design}, started)
            return

        self._send_json(404, {"error": "Not found."}, started)

    def _handle_delete(self, started: float) -> None:
        segs = self._parse_segments()
        if len(segs) == 4 and segs[0] == "jobs" and segs[2] == "photos":
            job_dir = resolve_job_dir(segs[1])
            self._send_json(200, delete_job_photo(job_dir, segs[3]), started)
            return
        self._send_json(404, {"error": "Not found."}, started)


class RoomStudioServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], queue: WorkerQueue):
        self.queue = queue
        super().__init__(server_address, RoomStudioHandler)


def serve(host: str = "127.0.0.1", port: int = 8470) -> None:
    q = WorkerQueue()
    q.start()
    srv = RoomStudioServer((host, port), q)
    print(f"room-studio worker on http://{host}:{port}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        q.stop()
        srv.server_close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Room Studio background worker and HTTP API.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_serve = sub.add_parser("serve", help="Run HTTP server and job queue")
    p_serve.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    p_serve.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8470")))

    p_step = sub.add_parser("step", help="Run a single step for a job")
    p_step.add_argument("job_id", help="Job ID inside $ROOM_STUDIO_JOBS")
    p_step.add_argument("step_name", choices=RUNNABLE_STEPS, help="Step to run")

    p_run = sub.add_parser("run", help="Continue running a job from its current step")
    p_run.add_argument("job_id", help="Job ID inside $ROOM_STUDIO_JOBS")

    p_new = sub.add_parser("new", help="Make a job from photos and queue it (the running server does it)")
    p_new.add_argument("job_json", type=Path, help="File with title, wishes, area, taped_lengths, pays_travel")
    p_new.add_argument("photos", type=Path, nargs="+", help="4 or more photos")

    p_confirm = sub.add_parser("confirm", help="Confirm a job's measurements and queue the rest")
    p_confirm.add_argument("job_id", help="Job ID inside $ROOM_STUDIO_JOBS")
    p_confirm.add_argument("numbers", nargs="*", metavar="KEY=INCHES", help="Taped numbers, e.g. wall.back=96")

    args = parser.parse_args(argv)
    if args.cmd == "serve":
        serve(host=args.host, port=args.port)
        return 0

    try:
        if args.cmd == "new":
            photos = [p.read_bytes() for p in args.photos]
            args.job_id, _, _ = create_job(_read_json(args.job_json))
        job_dir = resolve_job_dir(args.job_id)
        if args.cmd == "new":
            for i, raw in enumerate(photos, 1):
                save_uploaded_photo(job_dir, str(i), raw)
            st = start_job(job_dir)
        elif args.cmd == "confirm":
            pairs = [n.partition("=") for n in args.numbers]
            st, _, _ = confirm_job(job_dir, {"numbers": {k: float(v) for k, _, v in pairs}})
        elif args.cmd == "step":
            st = execute_single_step(job_dir, args.step_name, standalone=True)
        else:
            with STATUS_LOCK:
                st0 = load_status(job_dir)
                if (
                    st0.get("state") in ("waiting", "failed")
                    and st0.get("step") in STEP_HANDLERS
                ):
                    st0["state"] = "queued"
                    save_status(job_dir, st0)
            st = run_job_pipeline(job_dir)
    except (BadRequestError, NotFoundError, ConflictError, OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 1

    print(f"{args.job_id}: step={st['step']} state={st['state']} - {st['message']}")
    return 1 if st["state"] == "failed" else 0


if __name__ == "__main__":
    raise SystemExit(main())
