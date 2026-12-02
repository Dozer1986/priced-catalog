# Room Designer (KAMO Services) - spec

Status: draft for Aaron's review, 2026-11-30. Phases 1-4 built; phase 5 (homepage tile) not yet.
First real job: Ryan's Barffice (`~/sites/smith-home/projects/ryans-barffice/`).

## Goal
Make room-remodel design jobs repeatable: capture the room, collect what the client likes, lay out the new room
in a 2D editor, have Claude write the full design, then turn it into a KAMO Services quote when Aaron asks.

## Decided (2026-11-30)
- Lives inside KAMO Services as its own page, `room-design.html`, like `handrail-measure.html` (Measure page).
  Same PouchDB/CouchDB sync, same login. KAMO Homepage (homelab-dashboard) gets a tile linking to it.
- Aaron only for v1. Tailnet-only; clients never open it.
- Room input: manual entry v1. Scan import (from a LiDAR scan app's export file) is a later phase.
- Design output: Claude text + drawings only. No photo-style renders in v1 (would need an image model).

## Data: one `room:` doc per design job (src/tracker/types.ts)
- `jobId` (links to a KAMO Services job; the quote hangs off the same job), name, site, date.
- `existing`: the room as it is. Walls as a polygon in inches (each wall: length, kind stud | block | stair,
  notes); openings on a wall (door / closet / window / pass-through: offset from the wall start, width, height,
  door swing); ceiling height + kind (drop | drywall | sloped with low/high heights); floor kind; existing
  outlets, switches, lights, HVAC vents (point on a wall or ceiling).
- `proposed`: starts as a copy of `existing`, then edited. Walls flagged removed / new; placed items.
- `inspiration`: photos attached to the doc, each tagged design | furniture | color | material | other,
  with a note and a "reference only" flag (e.g. Ryan's render).
- `requirements`: plain list ("conference table for 4-6, counter height", "bar hidden during work").
- `decisions`: list of { question, answer, date } from the interactive design chat.
- `design`: the generated design (see below), with model and date.
- Photos as CouchDB attachments, same as receipts. Measurements stay in inches internally; shown as ft-in.

## Screens
1. Room list + new room (pick or create the job).
2. Existing room: enter walls one by one ("12'0\" then turn right ..."), drop doors/closets/outlets on walls;
   live 2D SVG preview. Phone-first.
3. Inspiration board: add photos from the phone camera roll, tag them, note them.
4. Requirements + decisions: the interactive Q&A. "Ask me" sends the room + photos + requirements to Claude,
   which returns the next 3-5 questions with choices; Aaron answers; answers land in `decisions`.
5. 2D configurator (proposed plan): SVG, snap 1", pinch zoom. Tools: remove/add wall, move opening,
   place item from the catalog (furniture, built-ins, electronics, lighting, outlets/switches), set flooring
   per area. Shows clearances (walkway 36", stool pull-out 24", TV viewing distance). Tablet/laptop is the
   comfortable size; phone works for small edits.
6. Generate design: Claude writes the full design from the room doc.
7. Quote: "Make quote" turns the design's parts and labor lines into a draft `quote:` doc (existing quote screen).
   The room must be linked to a job. Parts become materials lines at $0 marked "price needed"; Aaron prices them there.

## Item catalog
Plain TS data file (like `src/data/services.ts`): name, category, default W x D x H, clearance needs.
Starts with what the Barffice needs (high-top table, stools, lounge chair, TV,
under-counter fridge, base/upper cabinets, file drawers, can lights, LED strip, dimmer). Grows per job.

## Claude
- Calls go through the existing `services/receipt-reader` server (rename later if it bothers anyone):
  two new endpoints, `/room/questions` and `/room/design`, same auth, same key, same per-hour cap.
- Model: `claude-fable-5-2` for the full design (most capable; one call per job, est. ~$1 at $8/$40 per MTok),
  `claude-opus-5-5` for the question rounds. Server-side refusal fallback on, structured output (JSON schema).
- Design output: written concept, zone plan, final 2D plan (item positions -> rendered by the app's SVG,
  not drawn by Claude), wall elevations as simple SVG, lighting plan with scenes (work / evening),
  electrical changes, materials + finishes, parts list, labor tasks with hours. Every number traceable to
  the room doc; unknowns listed as questions, never guessed.

## Phases (each ships on its own, each has a check)
1. Room doc + existing-room entry + inspiration photos. Check: enter the Barffice room on the phone, photos sync to
   a second device.
2. 2D configurator + item catalog. Check: lay out the Barffice proposed plan; clearance warnings fire on a
   too-close stool.
3. Claude questions + full design. Check: generate the Barffice design; every dimension in it matches the doc.
4. Design -> draft quote. Check: quote lines total matches the design's parts + labor.
5. Homepage tile. Check: tile opens the page from the phone.
Later: scan import; photo renders; client share link.

## Not doing (v1)
Native iOS app, 3D view, client accounts, photo renders, pricing lookups from stores.
