# ledger-importer

Every 5 minutes: publishes the ledger's Projects, Categories and "Paid with" values to the CouchDB doc
`lists`, then, when confirmed receipts wait, the ledger has no `.~lock` file and Syncthing shows the laptop
(`hp-640-laptop`, connected) at 100% with nothing pending on CT100, appends one Expenses row per receipt line,
files the photo under `Receipts/<year>/`, sets `importedAt`, `ledgerRows`, `photoName` on the receipt and removes
its attached photo, so phones don't keep a copy (they compact once a day after a clean sync).

It edits the ledger in place with LibreOffice (so receipt links stay relative), after copying it to
`.KAMOTec Expenses.ods.bak-<time>` (newest 5 kept). It saves only if the file's mtime and lock are unchanged
and every new row's Total and the Summary total check out; a receipt that fails the check (usually a project
missing from the Lists sheet) is left out and logged, and the others still go in.

It logs in to CouchDB as `kamo-importer`, a member of `kamotec-time` only (no other database, no admin).
Its login is `/root/.config/kamo-services/importer-couch.env` (`COUCHDB_USER=`/`COUCHDB_PASSWORD=`, mode 600).
The tests below still use the admin login, because they create and delete a throwaway database.

    docker build -t kamo-ledger-importer .
    docker run --rm --network host --user 0 ... kamo-ledger-importer --dry-run   # mounts as in the .service, from the original root-only files

It runs as the unprivileged `kamo-importer` (UID/GID 62100, set in the Dockerfile and `--user` in the unit), not root.
One-time setup on CT100 (the unit copies the two root-only credentials into a 0750 runtime directory on each run):

    groupadd --gid 62100 kamo-importer; useradd --uid 62100 --gid 62100 --no-create-home --shell /usr/sbin/nologin kamo-importer

Before each run the unit also runs `setfacl` to give `u:62100` `rwX` on the whole `KAMOTec` folder (plus the
default ACL on directories): the modes Syncthing sets on what it syncs would otherwise mask that access out.

Tests (a copy of the ledger, a throwaway `kamotec-test-*` database, a fake Syncthing):

    cp "/opt/docker/syncthing/data/Documents/KAMOTec/KAMOTec Expenses.ods" /root/ledger-copy.ods
    docker run --rm --network host --user 0 --entrypoint python3 -v "$PWD":/app \
      -v /root/ledger-copy.ods:/src/ledger.ods:ro -v /opt/beihl-ai/obsidian-livesync/.env:/run/couch.env:ro \
      -e LEDGER_SOURCE=/src/ledger.ods kamo-ledger-importer -m pytest -q -p no:cacheprovider /app/test_importer.py
