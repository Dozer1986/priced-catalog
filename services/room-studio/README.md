# Room Studio Engine (Phase 1)

Data-driven room geometry, Blender rendering, and WebP layer composer.

## Run tests

```bash
cd services/room-studio
uv run --with pytest,numpy,pillow,opencv-python-headless pytest
```

## Run on the example room

1. Copy the engine and example inputs into a job folder (outside the repo):

```bash
mkdir -p /root/work/rooms/example
cp -r services/room-studio/*.py services/room-studio/partslib services/room-studio/example/*.json /root/work/rooms/example/
```

2. Render all views and 360 stops via `render` (skips renders whose input hash matches):

```bash
cd /root/work/rooms/example
SPP=64 render render.py --full-looks
```

3. Cut EXRs into WebP layers and `site/boxes.json`, then verify `compose()` against full renders:

```bash
uv run layers.py
uv run check_layers.py
```
