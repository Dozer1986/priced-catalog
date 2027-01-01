# Room requests

Use one Access application, Worker, database and jobs directory per household. Everyone admitted by the household policy can see that page's requests and pictures. Keep the room file, price book, signing details, service credentials, logs and pictures outside the checkout.

## Page

In app.js, when the owner enables sending, submit the current normalized state. The Worker accepts the existing email payload and discards its room, title and unpriced fields. The page can send just the three fields below. The Worker checks the browser's Origin and JSON content type.

```js
const response = await fetch('/request', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({state, total, link: location.href}),
});
if (!response.ok) throw Error('Please try again.');
const {id} = await response.json();
```

Keep the state on failure. Check the response before showing success. Use the returned id to find the row in the array from `GET /requests`. Refresh while the page is open. The newest row comes first. Show `note` as text. Each entry in `photos` gives the suffix for `/photo/<suffix>`. Pictures appear together when all three pass. The service keeps pictures for the last 200 requests.

To reopen a row, use `normalize(room, {...row.state, extra: row.extra ?? row.state.extra})`, then build and encode that state. Keep extra with subsequent changes. Render labels, notes and pin text with textContent. For each nonblank pin, use `row.prices[pin.n]` if it is a number. Otherwise show “Aaron will price this” and leave the wish out of the total. Add each priced wish once to the model total. Pricing only applies to that request. The Worker treats the submitted total as a snapshot. The signing sheet recalculates it.

## Worker

Copy the settings from wrangler.example.toml into a private setup. Put just the bundled index.html in the asset directory. The Worker must run before assets on every path. Bind DB to the household's D1 database and apply schema.sql. Protect the entire hostname with Access. Allow the household by email and the fetcher by a Service Auth rule. Set TEAM to the Access team domain, AUD to this application's audience and FETCHER to the service token's exact common_name claim. Keep both service secrets on the fetcher.

The Worker serves the page and the three household routes above. It checks signed Access tokens on every route. The machine calls GET /queue for pending work, POST /queue/<id> for status and prices, and PUT /queue/<id>/photo/<index> with a JPEG. Indexes start at zero. The status values are new, working, waiting, ready and failed. After 30 minutes a working job returns to new on the next queue read.

## Fetcher

Use Python 3.11 or later on Linux, Node with --permission, the live project's Playwright and Chromium, and the existing render command. Keep the trusted room module and its imports separate from the job cache. Run one poller per queue. The timer and owner commands share a file lock.

Set ROOM_CONFIG to a private JSON file readable only by the service user. Use absolute paths. The url is the HTTPS origin. client_id and client_secret belong to the Access service token. imports lists any other trusted files room.mjs needs to read. notify is a command and fixed arguments. The fetcher appends one argument: the id and why a request is held, or the id, number and words of each new wish that needs a price.

```json
{
  "url": "https://room.example.invalid",
  "client_id": "REPLACE_ME",
  "client_secret": "REPLACE_ME",
  "room": "/srv/job",
  "jobs": "/var/lib/room-requests",
  "imports": [],
  "notify": ["/usr/local/bin/owner-notice"],
  "limits": {"tokens": 16000, "output": 2048, "daily": 5}
}
```

Without a new wish, the fetcher builds the scene and renders three pictures locally when RENDER_CPU=1. The render command's normal mode may copy the render folder to another machine. Only that folder holds the files the renderer needs. The scene is in the job's render/scene.json. views.json holds the three cameras. Uploads resume from saved JPEGs and replace the same numbered slot if a reply gets lost. Keep the jobs directory between runs. It holds the render history, decisions, patch and upload progress.

For new pin text, the fetcher runs claude -p with tools disabled. It sends the pins, nearby scene details, material names and patch format. It estimates the prompt and reserves the output cap before each call. A rejected answer gets one correction attempt. The patch validator and the room checks run before rendering. Keep this service under a dedicated user with the intended model credentials.

Run these commands from the live directory with ROOM_CONFIG set.

```sh
python3 requests/fetch.py list
python3 requests/fetch.py approve ID
python3 requests/fetch.py retry ID
python3 requests/fetch.py price ID PIN_NUMBER DOLLARS
```

List shows the private reason for a hold. Approve releases a budget hold for that request. Retry requeues a failed check after you correct the cause. Price records the amount for one wish, including a zero amount if it is included. The next poll processes released jobs.

Set limits.seconds to cap total rendering time. By default the first job gets 15 minutes. Later jobs get twice the average of the last 20 finished renders, with a two-minute minimum. Set approved_seconds for the extra time an approval grants. Token and time limits notify the owner. Jobs above the daily custom allowance wait quietly until the next UTC day.

### systemd

Example room-requests.service

```ini
[Unit]
Description=Make requested room pictures
After=network-online.target

[Service]
Type=oneshot
User=room
Environment=ROOM_CONFIG=/etc/room-requests.json
Environment=RENDER_CPU=1
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 /srv/live/requests/fetch.py
UMask=0077
MemoryMax=8G
TimeoutStartSec=infinity
```

Example room-requests.timer

```ini
[Unit]
Description=Check for room requests every minute

[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
```

## Signing sheet

Save the finished row from /requests in a private file. Use the matching photos. Supply a private JSON file with name, address and company. The sheet also accepts a link with #d= or a state JSON string. For those forms, put the private price map by pin number under wishes in the price book. Check each pin against the signed choices. The command refuses a room check failure or any missing price.

```sh
node requests/sheet.mjs --room "$JOB/room.mjs" --prices "$JOB/prices.json" \
  --state "$JOB/request.json" --photos "$JOB/0.jpg,$JOB/1.jpg,$JOB/2.jpg" \
  --who "$JOB/who.json" --out "$JOB/sign.pdf"
```

## Local checks

From live, run `node --test tests/requests.test.mjs tests/patch.test.mjs` and `python3 -B -m unittest tests.test_fetch`. The tests use SQLite, local signing keys, a loopback server and fake commands. For a CPU render against that server, set LOCAL_RENDER_ROOM to the folder and LOCAL_RENDER_SHAPES to the shapes.js that room imports, then run `python3 -B -m unittest tests.test_fetch.Fetch.test_real`.
