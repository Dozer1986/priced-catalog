# ledger-importer

Every 5 minutes: publishes the ledger's Projects, Categories and "Paid with" values to the CouchDB doc
`lists` and the prices by area in `KAMO Services Rates.ods` to the doc `rates` (a workbook it can't read is logged
and the last published prices stay), then, when confirmed receipts wait, the ledger has no `.~lock` file and Syncthing shows the laptop
(`hp-640-laptop`, connected) at 100% with nothing pending on CT100, appends one Expenses row per receipt line,
files the photo under `Receipts/<year>/`, sets `importedAt`, `ledgerRows`, `photoName` on the receipt and removes
its attached photo, so phones don't keep a copy (they compact once a day after a clean sync).

It writes the new ledger next to the old one with LibreOffice (same folder, so receipt links stay relative), files
the photos, copies the old ledger to `.KAMOTec Expenses.ods.bak-<time>` (newest 5 kept), and swaps the new one in as
the last step. If the ledger, its lock or one of the receipts changed during the run, it takes its files away again
and the next run starts over. It saves only if every new row's Total and the Summary total check out; a receipt that
fails the check (usually a project missing from the Lists sheet) or can't be read (no quantity, a date that doesn't
exist) is left out and logged, and the others still go in. A receipt with offline edits that no device has merged yet
waits.

The ledger names the receipts of the last import, with their rows, in a custom property (File > Properties > Custom
Properties, `KAMO Services last import`). It is saved with the rows, so when a run dies before it marked the receipts
in CouchDB, the next one marks them instead of adding them again.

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
A run that hangs is stopped after 10 minutes. `--init` is what makes that end the container as well; without it the
container keeps running and its name blocks every later run.

Tests (a copy of the ledger, a throwaway `kamotec-test-*` database, a fake Syncthing):

    cp "/opt/docker/syncthing/data/Documents/Work/KAMOTec/KAMOTec Expenses.ods" /root/ledger-copy.ods
    docker run --rm --network host --user 0 --entrypoint python3 -v "$PWD":/app \
      -v /root/ledger-copy.ods:/src/ledger.ods:ro -v /opt/beihl-ai/obsidian-livesync/.env:/run/couch.env:ro \
      -e LEDGER_SOURCE=/src/ledger.ods kamo-ledger-importer -m pytest -q -p no:cacheprovider /app/test_importer.py
