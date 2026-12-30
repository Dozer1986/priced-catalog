"""Runs in the kamo-ledger-uno image (see README.md): a copy of the ledger, a throwaway CouchDB database, a fake Syncthing."""
import base64
import http.server
import json
import os
import secrets
import shutil
import socket
import threading
import zipfile

import pytest

import importer

SOURCE = os.environ["LEDGER_SOURCE"]  # a copy of the real ledger; this test copies it again
ENV_FILE = os.environ.get("COUCH_ENV_FILE", "/run/couch.env")
COUCH = os.environ.get("COUCH_URL", "http://127.0.0.1:5984")
LEDGER = "KAMOTec Expenses.ods"
LISTS = importer.read_lists(SOURCE)
PROJECT, CARD = LISTS["projects"][0], LISTS["paidWith"][0]  # whatever the ledger copy has: no real names in this file
PHOTO = b"\xff\xd8 fake jpeg"


class FakeSyncthing(http.server.BaseHTTPRequestHandler):
    completion = 100

    def do_GET(self):
        assert self.headers["X-API-Key"] == "test-key"
        if self.path.startswith("/rest/db/completion"):
            assert "device=LAPTOPID" in self.path
            body = {"completion": FakeSyncthing.completion, "remoteState": "valid"}
        else:
            body = {"state": "idle", "needTotalItems": 0, "receiveOnlyChangedFiles": 0}
        data = json.dumps(body).encode()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


@pytest.fixture(scope="session")
def syncthing():
    server = http.server.HTTPServer(("127.0.0.1", 0), FakeSyncthing)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


@pytest.fixture
def setup(tmp_path, syncthing):
    folder = tmp_path / "KAMOTec"
    (folder / "Receipts" / "2026").mkdir(parents=True)
    shutil.copy(SOURCE, folder / LEDGER)
    config = tmp_path / "config.xml"
    config.write_text('<configuration><device id="LAPTOPID" name="hp-640-laptop"/><gui><apikey>test-key</apikey></gui></configuration>')
    db = f"kamotec-test-{secrets.token_hex(4)}"
    couch = importer.Couch(COUCH, db, ENV_FILE)
    couch.call("PUT", "")
    FakeSyncthing.completion = 100
    args = ["--ledger", str(folder / LEDGER), "--couch-url", COUCH, "--db", db, "--env-file", ENV_FILE,
            "--syncthing-url", syncthing, "--syncthing-config", str(config), "--rates", str(folder / "no rates.ods")]
    yield folder, couch, args
    couch.call("DELETE", "")


def add_receipt(couch, n, project=PROJECT, date="2026-11-14", lines=None):
    doc = {
        "_id": f"receipt:{n}", "type": "receipt", "status": "confirmed", "createdAt": f"2026-11-20T10:00:0{n}Z",
        "date": date, "vendor": "Menards", "storeCity": "Carmel", "storeState": "IN", "paidWith": CARD,
        "subtotalCents": 1500, "taxCents": 105, "totalCents": 1605, "notes": "Date from the return slip.",
        "lines": lines if lines is not None else [
            {"item": "SCREWS 50CT", "description": "Screws", "sku": "2302134", "qty": 2, "unitPriceCents": 1000,
             "taxRate": 0.07, "category": "Fasteners & Anchors", "project": project, "billable": True},
            {"item": "RTN SILL", "description": "Return: sill", "sku": "", "qty": -1, "unitPriceCents": 500,
             "taxRate": 0.07, "category": "Doors & Hardware", "project": project, "billable": True},
        ],
        "_attachments": {"original.jpg": {"content_type": "image/jpeg", "data": base64.b64encode(PHOTO).decode()}},
    }
    couch.call("PUT", f"/receipt:{n}", doc)


def snapshot(folder):
    path = folder / LEDGER
    return os.stat(path).st_mtime_ns, path.read_bytes()


def test_lock_present_means_no_write_but_lists_publish(setup):
    folder, couch, args = setup
    add_receipt(couch, 1)
    (folder / f".~lock.{LEDGER}#").write_text("someone,laptop")
    before = snapshot(folder)
    importer.main(args)
    assert snapshot(folder) == before
    assert "importedAt" not in couch.get("receipt:1")
    assert not list(folder.glob(".*.bak-*"))
    lists = couch.get("lists")
    assert PROJECT in lists["projects"] and "Tools" in lists["categories"] and CARD in lists["paidWith"]


def test_syncthing_behind_means_no_write(setup):
    folder, couch, args = setup
    add_receipt(couch, 1)
    FakeSyncthing.completion = 97
    before = snapshot(folder)
    importer.main(args)
    assert snapshot(folder) == before
    assert "importedAt" not in couch.get("receipt:1")


@pytest.mark.parametrize("step", ["write_rows", "backup"])
def test_ledger_saved_meanwhile_means_no_write(setup, monkeypatch, step):
    folder, couch, args = setup
    add_receipt(couch, 1)
    module, name = (importer, "write_rows") if step == "write_rows" else (importer.shutil, "copy2")
    original = getattr(module, name)

    def step_then_laptop_saves(*a, **k):
        original(*a, **k)
        os.utime(folder / LEDGER, ns=(1, 1))

    monkeypatch.setattr(module, name, step_then_laptop_saves)
    content = (folder / LEDGER).read_bytes()
    importer.main(args)
    assert (folder / LEDGER).read_bytes() == content
    assert "importedAt" not in couch.get("receipt:1")
    assert not list((folder / "Receipts" / "2026").iterdir())
    assert sorted(os.listdir(folder)) == [LEDGER, "Receipts"]


def test_receipt_edited_meanwhile_goes_in_next_run_with_the_edit(setup, monkeypatch):
    folder, couch, args = setup
    add_receipt(couch, 1)
    original = importer.write_rows

    def write_then_price_changes(*a):
        original(*a)
        receipt = couch.get("receipt:1")
        receipt["lines"][0]["unitPriceCents"] = 2000
        couch.call("PUT", "/receipt:1", receipt)

    monkeypatch.setattr(importer, "write_rows", write_then_price_changes)
    before = snapshot(folder)
    importer.main(args)
    assert snapshot(folder) == before and "importedAt" not in couch.get("receipt:1")

    monkeypatch.setattr(importer, "write_rows", original)
    importer.main(args)
    rows, _ = read_ledger(folder / LEDGER)
    assert rows[couch.get("receipt:1")["ledgerRows"][0]][importer.K][1] == 20


def test_receipt_conflicted_meanwhile_changes_nothing(setup, monkeypatch):
    folder, couch, args = setup
    add_receipt(couch, 1)
    original = importer.write_rows

    def write_then_losing_conflict(*a):
        original(*a)
        phone = couch.get("receipt:1")
        n, _ = phone["_rev"].split("-")
        phone.pop("_attachments", None)
        phone.update(notes="typed offline", _rev=f"{n}-{'0' * 32}",
                     _revisions={"start": int(n), "ids": ["0" * 32]})
        couch.call("POST", "/_bulk_docs", {"docs": [phone], "new_edits": False})

    monkeypatch.setattr(importer, "write_rows", write_then_losing_conflict)
    before = snapshot(folder)
    importer.main(args)
    assert snapshot(folder) == before and "importedAt" not in couch.get("receipt:1")
    assert not list((folder / "Receipts" / "2026").iterdir())
    assert sorted(os.listdir(folder)) == [LEDGER, "Receipts"]


def test_run_that_dies_after_saving_the_ledger_is_finished_by_the_next(setup, monkeypatch):
    folder, couch, args = setup
    add_receipt(couch, 1)
    original = importer.Couch.update

    def database_goes_away(self, doc_id, change):
        if doc_id.startswith("receipt:"):
            raise OSError("connection reset")
        return original(self, doc_id, change)

    monkeypatch.setattr(importer.Couch, "update", database_goes_away)
    with pytest.raises(OSError):
        importer.main(args)
    monkeypatch.setattr(importer.Couch, "update", original)
    saved = snapshot(folder)

    importer.main(args)
    assert snapshot(folder) == saved  # marked, not added again
    receipt = couch.get("receipt:1")
    assert receipt["importedAt"] and "_attachments" not in receipt
    assert [p.name for p in (folder / "Receipts" / "2026").iterdir()] == [receipt["photoName"]]
    rows, _ = read_ledger(folder / LEDGER)
    assert receipt["ledgerRows"] == [max(rows) - 1, max(rows)]


def test_full_disk_leaves_the_ledger_and_folder_as_they_were(setup, monkeypatch):
    folder, couch, args = setup
    add_receipt(couch, 1)
    before = snapshot(folder)

    def full(fd):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(importer.os, "fsync", full)
    with pytest.raises(OSError):
        importer.main(args)
    assert snapshot(folder) == before and "importedAt" not in couch.get("receipt:1")
    assert not list((folder / "Receipts" / "2026").iterdir())
    assert sorted(os.listdir(folder)) == [LEDGER, "Receipts"]


def test_receipt_with_unmerged_offline_edits_waits(setup):
    folder, couch, args = setup
    add_receipt(couch, 1)
    phone = couch.get("receipt:1")
    importer.main(args)
    # A phone that was offline saved twice from the version before the import: its branch is longer, so it hides importedAt
    n, start = phone["_rev"].split("-")
    del phone["_attachments"]
    phone.update(notes="typed offline", _rev=f"{int(n) + 2}-{'f' * 32}",
                 _revisions={"start": int(n) + 2, "ids": ["f" * 32, "e" * 32, start]})
    couch.call("POST", "/_bulk_docs", {"docs": [phone], "new_edits": False})
    assert "importedAt" not in couch.get("receipt:1")
    before = snapshot(folder)
    importer.main(args)
    assert snapshot(folder) == before


def test_database_that_never_answers_ends_the_run(monkeypatch):
    monkeypatch.setattr(importer, "TIMEOUT", 0.2)
    with socket.create_server(("127.0.0.1", 0)) as silent:
        couch = importer.Couch(f"http://127.0.0.1:{silent.getsockname()[1]}", "db", ENV_FILE)
        with pytest.raises(TimeoutError):
            couch.get("lists")


def test_bad_receipts_are_left_out_and_others_go_in(setup, capsys):
    folder, couch, args = setup
    add_receipt(couch, 1, lines=[])
    add_receipt(couch, 2, date="2026-02-30")
    add_receipt(couch, 3)
    no_quantity = couch.get("receipt:3")
    no_quantity["lines"][1]["qty"] = None
    couch.call("PUT", "/receipt:3", no_quantity)
    add_receipt(couch, 4)
    null_date = couch.get("receipt:4")
    null_date.update(date=None, createdAt=None)
    couch.call("PUT", "/receipt:4", null_date)
    add_receipt(couch, 5)
    nan_qty = couch.get("receipt:5")
    nan_qty["lines"][0]["qty"] = "nan"
    couch.call("PUT", "/receipt:5", nan_qty)
    add_receipt(couch, 6)
    null_text = couch.get("receipt:6")
    null_text.update(vendor=None, storeCity=None)
    null_text["lines"][0]["sku"] = None
    couch.call("PUT", "/receipt:6", null_text)
    add_receipt(couch, 7)
    importer.main(args)
    out = capsys.readouterr().out
    assert "receipt:1: left out of the ledger: it has no lines" in out
    for n in (1, 2, 3, 4, 5):
        assert "importedAt" not in couch.get(f"receipt:{n}")
        assert f"receipt:{n}: left out of the ledger" in out
    rows, _ = read_ledger(folder / LEDGER)
    r6, r7 = couch.get("receipt:6"), couch.get("receipt:7")
    assert r6["importedAt"] and r6["photoName"] == "2026-11-14.jpg"
    assert r6["ledgerRows"] == [max(rows) - 3, max(rows) - 2]
    assert r7["ledgerRows"] == [max(rows) - 1, max(rows)]
    assert rows[max(rows) - 4][importer.A][0]  # no gap where the bad ones would have gone


def test_nothing_to_save_means_no_backup(setup):
    folder, couch, args = setup
    add_receipt(couch, 1, project="Not on the Lists sheet")
    before = snapshot(folder)
    importer.main(args)
    assert snapshot(folder) == before
    assert "importedAt" not in couch.get("receipt:1")
    assert not list(folder.glob(".*.bak-*"))


def read_ledger(path):
    office = importer.Office()
    try:
        doc = office.load(str(path))
        sheet = doc.Sheets.getByName("Expenses")
        last = importer.last_used_row(sheet)
        cell = lambda col, row: sheet.getCellByPosition(col, row - 1)
        rows = {r: {c: (cell(c, r).getString(), cell(c, r).getValue(), cell(c, r).getFormula()) for c in range(18)}
                for r in range(importer.FIRST_ROW, last + 1)}
        doc.calculateAll()
        total = importer.summary_total(doc)
        doc.close(True)
        return rows, total
    finally:
        office.close()


def test_import_two_receipts_with_photo_name_clash_and_a_return(setup, capsys):
    folder, couch, args = setup
    year = folder / "Receipts" / "2026"
    (year / "2026-11-14 Menards Carmel.jpg").write_bytes(b"older photo")
    add_receipt(couch, 1)
    add_receipt(couch, 2)
    add_receipt(couch, 3, project="Not on the Lists sheet")  # the Summary would not count it
    rows_before, total_before = read_ledger(folder / LEDGER)
    first = max(rows_before) + 1

    importer.main(args)

    r1, r2, r3 = (couch.get(f"receipt:{n}") for n in (1, 2, 3))
    assert r1["photoName"] == "2026-11-14 Menards Carmel 2.jpg" and r1["ledgerRows"] == [first, first + 1]
    assert r2["photoName"] == "2026-11-14 Menards Carmel 3.jpg" and r2["ledgerRows"] == [first + 2, first + 3]
    assert r1["importedAt"] and r2["importedAt"] and "importedAt" not in r3
    # filed photos leave the app; the receipt left out keeps its photo
    assert "_attachments" not in r1 and "_attachments" not in r2 and "_attachments" in r3
    assert (year / "2026-11-14 Menards Carmel.jpg").read_bytes() == b"older photo"
    assert (year / "2026-11-14 Menards Carmel 2.jpg").read_bytes() == PHOTO
    assert "receipt:3: left out of the ledger" in capsys.readouterr().out
    assert len(list(folder.glob(f".{LEDGER}.bak-*"))) == 1

    rows, total = read_ledger(folder / LEDGER)
    assert max(rows) == first + 3  # receipt 3 was rolled back
    buy, ret = rows[first], rows[first + 1]
    assert buy[importer.A][0] == "11/14/2026" and buy[importer.B][0] == PROJECT and buy[importer.D][0] == "Carmel, IN"
    assert buy[importer.E][0] == "2026-11-14 Menards Carmel 2"
    assert buy[importer.R][0] == "Receipt total $16.05 (subtotal $15.00 + tax $1.05). Date from the return slip."
    assert ret[importer.R][0] == "" and ret[importer.P][0] == "Yes"
    assert ret[importer.J][1] == -1 and round(ret[importer.COL_O][1], 2) == -5.35
    assert round(buy[importer.COL_O][1], 2) == 21.40
    assert ret[importer.COL_O][2].startswith("=IF(")  # the formulas are still there
    assert abs(total - total_before - 2 * (21.40 - 5.35)) < 1e-6
    with zipfile.ZipFile(folder / LEDGER) as z:
        content = z.read("content.xml").decode()
    # relative like the hand-entered links, so they work on the laptop
    assert 'xlink:href="../Receipts/2026/2026-11-14%20Menards%20Carmel%202.jpg"' in content


def test_dry_run_prints_rows_and_changes_nothing(setup, capsys):
    folder, couch, args = setup
    add_receipt(couch, 1)
    before = snapshot(folder)
    importer.main(args + ["--dry-run"])
    out = capsys.readouterr().out
    assert "would publish lists" in out and '"F": "SCREWS 50CT"' in out and '"J": -1' in out and "totals match" in out
    assert snapshot(folder) == before
    assert couch.get("lists") is None and "importedAt" not in couch.get("receipt:1")
    assert not list((folder / "Receipts" / "2026").iterdir()) and not list(folder.glob(".*.bak-*"))


def rates_ods(path, monticello="70", areas=("Carmel", "Monticello", "Frankfort", "Mount Washington")):
    """A small rates workbook with made-up numbers. What a cell shows is rounded; its stored value is not."""
    def cell(v):
        number = str(v).replace(".", "", 1).isdigit()
        return (f'<table:table-cell office:value-type="float" office:value="{v}"><text:p>${float(v):.0f}</text:p></table:table-cell>'
                if number else f"<table:table-cell><text:p>{v}</text:p></table:table-cell>")
    sheets = {
        "Rates": [["Type of work, per hour", *areas], ["Skilled", "82.5", monticello, "71", "72"],
                  ["Drive, cost per trip", "10", "20", "30", "0"], ["Smallest visit", "99", "", "", ""]],
        "Services": [["Service", "Type", "Unit", "Hours", "Set price", "Carmel", "Monticello", "Frankfort", "Mount Washington"],
                     ["Trim", "", "", "", "", "", "", "", ""],
                     ["Baseboard", "Skilled", "linear ft", "", "4.5", "4.5", "4.25", "4.25", "4.25"],
                     ["  add: Paint", "Skilled", "linear ft", "", "1.5", "1.5", "1.25", "1.25", "1.25"]],
    }
    body = "".join(f'<table:table table:name="{n}">' + "".join("<table:table-row>" + "".join(map(cell, r)) + "</table:table-row>" for r in rows)
                   + "</table:table>" for n, rows in sheets.items())
    ns = "urn:oasis:names:tc:opendocument:xmlns:"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("content.xml", f'<x xmlns:table="{ns}table:1.0" xmlns:office="{ns}office:1.0" xmlns:text="{ns}text:1.0">{body}</x>')


def test_rates_publish_and_a_broken_workbook_keeps_the_last_ones(setup, capsys):
    folder, couch, args = setup
    book = folder / "rates.ods"
    args = args + ["--rates", str(book)]
    rates_ods(book)
    assert importer.main(args) == 0
    doc = couch.get("rates")
    assert doc["skilled"] == [82.5, 70, 71, 72] and doc["smallestVisit"] == 99
    assert [(s["group"], s["name"], s["prices"]) for s in doc["services"]] == [
        ("Trim", "Baseboard", [4.5, 4.25, 4.25, 4.25]), ("Trim", "Baseboard: Paint", [1.5, 1.25, 1.25, 1.25]), ("Drive", "Drive", [10, 20, 30, 0])]
    importer.main(args)
    assert couch.get("rates")["_rev"] == doc["_rev"]  # nothing changed, nothing saved

    add_receipt(couch, 1)
    for broken in (lambda: rates_ods(book, monticello="#REF!"), lambda: rates_ods(book, areas=("Carmel", "Elsewhere", "Frankfort", "Mount Washington")),
                   lambda: book.write_bytes(b"half a file"), book.unlink):
        broken()
        assert importer.main(args) == 0
        assert "rates not published" in capsys.readouterr().out and couch.get("rates")["_rev"] == doc["_rev"]
    assert couch.get("receipt:1")["importedAt"]  # the receipts went in all the same
