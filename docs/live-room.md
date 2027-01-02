# Live room - spec

A page where the client changes a room in live 3D: picks options, sets counts and widths, drags small things, pins requests.
Photo-quality pictures of the picks are rendered afterwards. Code: `services/room-studio/live/`. It sits beside the picture-layer page
(`build_page.py`), which stays as it is.

**One rule above all: there is one geometry source.** `model.js` turns choices into a list of plain shapes, the *scene list*. The
live page draws that list and Blender renders that same list. Nothing else may invent or move geometry.

This repo is public. No client name, address, photo, size or price in it: a job's `room.mjs` and `prices.json` live in its job folder.
`live/example/` holds a made-up room.

## Coordinates
Inches. x along the main wall from its left end, y from that wall into the room, z up from the floor. All three always in this order.

## Files
| File | What |
|---|---|
| `live/model.js` | Engine, no three.js, no DOM, runs in node: `build(room, state)`, `price(room, prices, state)`, `normalize(room, state)`, `encode(state)` / `decode(text)` |
| `live/shapes.js` | Helpers that return primitives: shaker front, carcass, knob, drawer, grille, outlet |
| `live/view.js` | three.js: scene list -> meshes, materials, lights, camera, picking, dragging |
| `live/app.js`, `live/app.css`, `live/index.html` | The page: options, total, undo, slider, pins, send |
| `live/build.mjs` | Bundles everything and one job's data into ONE html file with esbuild. No request to any other server at run time |
| `live/photo.py` | Blender: scene list + camera -> picture |
| `<job>/room.mjs` | The job's room: sizes, fixed things, options, rules. Exports `default` |
| `<job>/prices.json` | `{ "<price id>": {"amount": 123 } }` or `{"amount": null}` = "Aaron will price this" |

## State (what the client chose; small, plain JSON)
```json
{"v":1, "pick":{"<option id>":"<choice id>" | number | true | false},
 "at":{"<item id>":{"on":"<surface id>","u":12.5,"v":8,"rot":0}},
 "pins":[{"n":1,"thing":"<thing id or empty>","p":[x,y,z],"text":"..."}]}
```
Missing keys mean the room's default. `normalize` drops unknown keys, clamps numbers, limits pins to 20 and text to 500 characters:
state arrives from links, so treat it as untrusted. `encode` gives a URL-safe text for `#d=...`.

## room.mjs
```js
export default {
  id, title, size:{wall, depth}, ceil:(x)=>height, views:{front:{from:[x,y,z],to:[x,y,z],fov}, ...},
  options:[{id, area, group?, label, help?, type:'choice'|'count'|'width'|'toggle', choices?:[{id,label,help?}], min?,max?,step?, default,
            when?:(pick)=>boolean,                   // hidden and ignored when false
            viewOnly?:true}],                        // only changes what the page shows: no price on any option type, left off the signing sheet, never turns the eye
  looks:[{id,label,pick:{...}}],                      // starting points
  looksNote?:text,                                    // shown once above looks instead of per-tile prices when all looks share one price label
  // an option may have with:(value)=>({otherOption:value}): what changes along with that choice, so the newest choice wins
  fix:(pick)=>({pick, notes:[{option,text}]}),       // settles picks that cannot go together; notes say in plain words what changed
  shell:()=>[thing...],                               // walls, floor, ceiling, windows
  today:()=>[thing...],                               // what stands there now (before/after)
  things:(pick)=>[thing...],                          // the new work
  items:(pick)=>[item...],                            // small things the client may drag
  surfaces:(pick)=>[surface...],                      // where items may stand or hang
  lines:(pick, at)=>[{id,area,label,qty?}],           // price ids; amounts come from prices.json
  pictures?:[view id...],                             // the angles for requested pictures, best first, taken as they are; changed areas come after the first
  notes?:(pick)=>[text],                              // price terms, shown under the price list and on the signing sheet
  checks:(pick, at)=>[{thing,text}],                  // job rules that are broken, in plain words
}
```
Surface: `{id,label,plane:'floor'|'top'|'wall'|'inside', origin:[x,y,z], u:[1,0,0], v:[0,1,0], w, h, headroom?:(u,v)=>inches}`. Item:
`{id,area,label,size:[w,d,h],on:[surface ids], home:{on,u,v,rot}, rots?:[0,90,...], needs?:{power?:true,data?:true}, build:()=>[prim...]}` with
its prims around its own origin (center of its footprint; back against the wall for wall items).

## Scene list (output of `build`)
```js
{things:[{id,label,group,movable:boolean,box:[[x0,y0,z0],[x1,y1,z1]],
          solid?:[[[x0,y0,z0],[x1,y1,z1]],...],                              // item-collision boxes when prim boxes are too big
          open?:{type:'hinge',axis:[x,y],deg}|{type:'slide',by:[dx,dy,dz]},   // what a tap does
          at?:{pos:[x,y,z],rot},                                             // movable things: prims are around their own origin
          prims:[prim...]}],
 lights:[{type:'strip'|'lamp'|'window',p:[..],size:[..],dir:[..],warm:boolean}],
 notes:[...], problems:[{thing,text}]}
```
Prims, all JSON:
- `{"t":"box","a":[x0,y0,z0],"b":[x1,y1,z1],"m":"paint","bev":0.05}`
- `{"t":"prism","ax":"y","p":[[x,z]...],"from":0,"to":4,"m":"wall"}` (`ax` x: p=(y,z); y: p=(x,z); z: p=(x,y))
- `{"t":"mesh","v":[[x,y,z]...],"f":[[i...]...],"m":"paint","bev":0}`
- `{"t":"cyl","a":[..],"b":[..],"r":0.5,"m":"black"}`
- `{"t":"tube","p":[[x,y,z]...],"r":3,"m":"duct"}` (smooth curve through the points)

A prim's `m` names a material of `live/materials.json`: `{"paint":{"color":"#rrggbb","rough":0.4,"metal":0,"glow":0,"grain":null|"wood"|"carpet"|"cloth"}}`.
A choice may recolor by `"m":"paint:#8a9a86"` (base material, other color).

## Rules for the page
- Every button, tile, card and row works from any point on it, edges and empty space too.
- Works with a finger on a 390 px wide phone and with a mouse on a desktop. Text 16 px or larger on phones. Keyboard reaches every control.
- A pick that changes other picks says so first, with "Undo". Undo and redo cover every change.
- No hours, rate or single material price anywhere. A line without an amount says "Aaron will price this" and stays out of the total.
- Nothing is ever lost: the state is kept in the browser on every change, and in the link.
- Without WebGL the page still shows a picture, all the options, the total and the send button.
- Plain words, short sentences.

## Sending a room

The default build opens an email with the room link. Build with `--post` to use the
[request service](../services/room-studio/live/requests/README.md#page) on the same site.
Send saves the design first. The client can then email the same version. If sending fails,
the page keeps the picks and offers email and a retry.

Your pictures lists the newest request first. Each card shows the total when the client sent it.
Open this version loads the finished changes too. Undo restores the previous design. The current
total includes Aaron's prices for nonblank pins only while the design matches the submitted or
reopened version. Changing a note drops those prices.

From `services/room-studio/live`, run `node tests/requests.page.mjs` to check both builds
with the example room and a local server. Screenshots go in `tests/out/`.

## Standing in the room (second version)

The page puts the visitor inside the room at eye height. It is no longer a model seen from outside.

`room.walk = {eye:62, start:'<area id>', floor:[[x0,y0,x1,y1], ...]}`: where one can stand. The eye is at `min(walk.eye, ceil(x) - 6)`, so
one ducks under a slope. Nobody walks through a thing: the page keeps 10 inches from every box of `build().things` that starts below 40 inches
and is not an open door.

`room.areas = [{id, label, blurb, key?, none?, also?, icon?, at:[x,y], look:[x,y,z], eye?, fov?, mark:[x,y,z] | (pick)=>[x,y,z], things:(thing)=>boolean, when?}]`, in the
order a visitor meets them. An area is a place in the room AND a section of choices:
- `at` / `look`: where one stands and looks when the area is picked. `mark`: where its numbered marker floats in the room.
  `eye`: crouch to this height there, for something low. Walking away stands up again.
- `key`: `[{color, label}]`, optional color key shown under `blurb`.
- `none`: what its card says while it has no price line, in place of "included". For work the customer does.
- `also`: ids of toggles from another area that stand at the top of this section too, like a switch that shows what it is about.
- `things`: which things belong to it; they get a soft outline when the section is opened.
- Every option has `area:'<id>'` and, where a section is long, `group:'<subheading>'`. `section` is gone.
- Every line of `lines()` has `area`. The price list is grouped by area with a subtotal.
- Items have `area` too, mostly one area for small things.

Angles (`fov`) are horizontal. `views` stay for the photo renderer only.
