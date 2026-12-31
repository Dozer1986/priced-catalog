# Room Studio - spec

Upgrade of the Room Designer (`docs/room-designer.md`), decided by Aaron 2026-12-30.
At least 4 photos of a room go in, through the app or through a Claude chat. Out come renderings, a look-around, a
walk-through and a priced page the client can click through, plus a PDF. Rooms: laundry/utility, bathrooms, kitchens,
offices/bars/living. Later: surface-only jobs (a backsplash), so a job has a `kind`: `room` or `surface`.

## Rules
- The room, the options and the prices are DATA. No client, room or option name in the engine's code.
- This repo is public: no client data, photos or addresses here. Jobs live in `$ROOM_STUDIO_JOBS/<job id>/` on CT100
  (default `/root/work/rooms`), never in git.
- Every number in `room.json` says where it came from: `taped`, `fitted` (from the photos) or `guessed`.
  A page can be previewed with fitted numbers; the final price needs every wall length and the ceiling height `taped`, plus every opening and thing (including `off` when `off > 0`) on the option's walls and their two neighbors (or every opening and thing in the room when a part stands free of its wall).
- The client sees one price per job and the working days. Travel is inside each option's price, for its own share of the days; what
  rounding up to full days and drying days add is one line of its own, shown only when it is not zero. Never hours, a rate, single material prices, or a line marked `private`.
- Deterministic code does geometry, rendering, prices and checks. Claude only reads photos and proposes options, and writes
  JSON that a schema check accepts or rejects.
- Claude runs on Aaron's Claude plan (`claude -p` on CT100). No API key.
- A step that fails says so in the job's status and stops. Nothing is published by the pipeline: Aaron publishes.

## Steps (each reads and writes files in the job folder, each can be run again alone)
| Step | In | Out | Who |
|---|---|---|---|
| 1 intake | photos (4+), at least one taped length, wishes | `photos/`, `job.json` | app or chat |
| 2 observe | `photos/`, `job.json` | `observations.json` (corners, edges, openings and things as pixels per photo), `seed_room.json` | Claude |
| 3 solve | `observations.json`, `seed_room.json` (taped lengths) | `room.json`, cameras, `proof/<photo>.jpg` with the model's lines drawn over the photo | code |
| 4 confirm | proof pictures | corrected / taped numbers | **Aaron** |
| 5 design | `room.json`, wishes, the parts list | `design.json` | Claude, then Aaron edits |
| 6 prices | `job.json` area | `prices.json` (via `kamo-rates`) | code |
| 7 render | room, design | `gen/<view>/*.exr` | code, `render` on base-desk |
| 8 layers | renders | `site/img/`, `site/boxes.json` | code |
| 9 page | layers, design, prices | `site/index.html`, `doc/proposal.pdf` | code |
| 10 check | page, PDF | `check.json`; anything red blocks the preview | code |

## Coordinates
Inches. Origin: floor at the start of wall 0. Walls run counter-clockwise seen from above, corner to corner, so the room is on
the left of each wall. A thing on a wall has `wall`, `at` (from the wall's start to the thing's near end), `z` (its underside above
the floor); its depth goes into the room. A free-standing thing also has `off`: from the wall to its back. Right-handed, z up. (The first job's model was left-handed with mirrored cameras: do not copy that.)

## Files
`services/room-studio/example/` holds a made-up room and design; `schema.py` validates both.

`design.json` options:
- `group`: options with the same group exclude each other; no group = an add-on.
- `needs`: an expression over option ids with `and`, `or`, `not`, `()`. The page, the price and the check all read this one expression.
- `parts`: things from the parts library. `finish`: a wall or floor finish. `remove`: existing things that go (the engine gives each its own layer, `keep_<id>`, that is on until an option removes it).
- `hours`, `materials`, `private` never reach the page or the PDF.

## Layers
One render per option and view, with the option and without it, plus its mask and its depth. The picture is made with the finishes of the
first look that has the option (with a light on: of the first look that has a light), so the light on it has the right color.

- The thing itself is color plus alpha, in depth order; two things that each hide a part of the other get an extra layer with only the
  front part.
- What a thing, a finish or a light does to the light around it is not a color but a factor: darker is a `multiply` layer, brighter a
  `color-dodge` layer. So it fits on any wall finish. They lie on the walls, under all the things; a shadow lies on top of a thing only
  when that thing was in the picture (`near`).

`boxes.json` has one list per view, `stack`: `[layer, over | multiply | color-dodge, options that must all be on]`, back to front. The page,
the look-around, `layers.compose()` and the page check all draw from it; with a light on they take `<layer>-lit` where there is one.
`check_layers.py` compares the stacked layers of each look with one full render: median difference under 3 of 255, 95th percentile under 12.

## Walk-through
`design.json` `stops`: places to stand, each a 360 picture; arrows lead from stop to stop. `walk`: a path for a person who walks through the
room (Rocketbox figure, MIT; its files stay outside git, in `ROOM_STUDIO_AVATAR`), or `null`. It renders in its own run after
everything else: if that fails, the page only lacks the button. Views and stops must stay at least 10" from anything solid, checked before rendering.

## Phases
1. Engine: schema, scene, parts for laundry, render jobs, layers. Check: the example room renders and every layer lies where the full
   render of the same options has it.
2. Solver. Check: made-up cameras and a made-up room are found again within 0.25"; then the first job's photos against its taped wall.
3. Page, PDF and checks from data. Check: totals of 500 random choices equal the price code's.
4. Worker, Claude steps and the `room-studio` skill (chat). Check: photos in, preview out, without a hand on it but step 4.
5. App: photos, status, proof pictures, numbers, options, preview, in `room-design.html`. Check: on the phone.
6. Parts for bathrooms, kitchens, offices/bars. Check: one example room each.
7. The first job's room rebuilt as proof, then the first new one.
Later: surface-only jobs with the Tiling page's layouts.
