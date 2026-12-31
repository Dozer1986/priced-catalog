# Room Studio Engine

Data-driven room geometry, Blender rendering, WebP layer composer, pricing, interactive page, PDF proposal, and browser checks.

## Run tests

```bash
cd services/room-studio
PYTHONPATH=. uv run --python 3.11 --with pytest,numpy,scipy,pillow,opencv-python-headless pytest -q tests/ solve/test_solve.py
```

## Worker (`worker.py` + `claude_steps.py`)

Runs the automated pipeline (`observe -> solve -> confirm -> design -> prices -> render -> layers -> page -> check -> ready`) one job at a time (oldest first) and serves the app API on `127.0.0.1:8470`.

### Run locally

```bash
cd services/room-studio
ROOM_STUDIO_JOBS=/root/work/rooms uv run --python 3.11 --with pillow,numpy,scipy,opencv-python-headless,playwright python worker.py serve
```

Run a single step or continue an existing job from its current step:

```bash
uv run --python 3.11 --with pillow,numpy,scipy,opencv-python-headless,playwright python worker.py step <job-id> <step>
uv run --python 3.11 --with pillow,numpy,scipy,opencv-python-headless,playwright python worker.py run <job-id>

# what the app does, from a shell: both only queue, the running server does the work
uv run --python 3.11 --with pillow,numpy,scipy,opencv-python-headless,playwright python worker.py new <job.json> <photo> <photo> <photo> <photo>
uv run --python 3.11 --with pillow,numpy,scipy,opencv-python-headless,playwright python worker.py confirm <job-id> [wall.back=96 ...]
```

### Install & restart with systemd

The service runs from a dedicated clone of `master` at `/opt/room-studio` that is only updated on purpose (never from a development worktree):

```bash
sudo git clone --branch master https://github.com/Dozer1986/priced-catalog.git /opt/room-studio
sudo cp /opt/room-studio/services/room-studio/room-studio-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now room-studio-worker
```

Update `/opt/room-studio` and restart the service when ready:

```bash
sudo git -C /opt/room-studio pull --ff-only origin master
sudo systemctl restart room-studio-worker
```

### Logs

- Service logs: `journalctl -u room-studio-worker -f`
- Per-step logs and raw Claude answers: `$ROOM_STUDIO_JOBS/<job-id>/logs/` (`observe.log`, `observe_attempt_*.txt`, `solve.log`, `design.log`, `design_attempt_*.txt`, `prices.log`, `render.log`, `layers.log`, `page.log`, `check.log`)

## Run on a job folder

1. Fetch rates into `prices.json` (or copy `example/prices.json` for a dry run):

```bash
python3 price.py /root/work/rooms/example2 fetch <area>
```

2. Render views/stops (and optional walk frames) and cut WebP layers (`gen/`, `site/img/`, `site/boxes.json`):

```bash
cd /root/work/rooms/example2
SPP=64 render render.py --full-looks
SPP=64 render render.py --walk   # optional; uses $ROOM_STUDIO_AVATAR (default /root/work/room-studio-avatar)
uv run layers.py
uv run check_layers.py
```

3. Build the self-contained page (`site/index.html`) and PDF (`doc/proposal.pdf`), then run all checks (`check.json`):

```bash
cd services/room-studio
uv run --with numpy,pillow,opencv-python-headless python build_page.py /root/work/rooms/example2
uv run --with playwright,numpy,pillow,opencv-python-headless python build_pdf.py /root/work/rooms/example2
uv run --with playwright,numpy,pillow,opencv-python-headless python check_page.py /root/work/rooms/example2
```
