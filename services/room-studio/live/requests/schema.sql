CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  updated INTEGER NOT NULL DEFAULT (unixepoch()),
  state TEXT NOT NULL,
  total REAL,
  link TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','working','waiting','ready','failed')),
  note TEXT NOT NULL DEFAULT '',
  extra TEXT,
  prices TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS daily ON requests(email, created);
CREATE INDEX IF NOT EXISTS pending ON requests(status, updated);
CREATE TABLE IF NOT EXISTS photos (
  request_id TEXT NOT NULL REFERENCES requests(id),
  n INTEGER NOT NULL CHECK(n BETWEEN 0 AND 2),
  jpeg BLOB NOT NULL,
  PRIMARY KEY(request_id, n)
);
