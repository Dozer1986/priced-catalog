# receipt-reader

Reads receipt files and generates room-design questions and plans with Claude for the KAMO Services app.
`POST /extract` takes the file as the raw body with the app's CouchDB Basic login;
only user `kamotec` gets past the login check, which runs before any Claude call. After 30 calls in an hour it
answers 429 until the oldest of them is an hour old. `GET /health` reports
`{"ok": true, "key": <API key loaded>}`. CORS allows only `https://dozer1986.github.io`.

`POST /room/questions` and `POST /room/design` take the item catalog, a room document and up to 20 base64 photos as JSON. They use
the same login and share the 30-call hourly limit with receipt extraction. Room request bodies are limited to 25 MB.

The API key is read at startup from `/root/.config/kamo-services/anthropic-api-key` (`KEY_FILE`). The container runs as
`node` (uid 1000), so that file is owned by 1000 with mode 0600; `/root` (0700) keeps it from host users.

    npm ci && npm test              # mocked Claude
    LIVE=1 npm test                 # one real call on the Menards fixture (costs money)
    docker compose up -d --build    # 127.0.0.1:8446, host network
    tailscale serve --bg --https=8446 http://127.0.0.1:8446   # tailnet HTTPS on :8446, where the app calls it

Server-side refusal fallbacks are on (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`).
