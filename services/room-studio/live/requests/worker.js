import { safeId, validatePatch } from '../patch.js';

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const jobPath = new RegExp('^/queue/(' + uuid + ')(?:/photo/([0-2]))?$');
const photoPath = new RegExp('^/photo/(' + uuid + ')/([0-2])$');
const notes = {
  new: 'We got your request.',
  working: 'We are making your pictures.',
  waiting: 'We are looking at this one',
  ready: 'Your pictures are ready.',
  failed: 'We could not make these pictures.',
};
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const fields = (x, names) => object(x) && Object.keys(x).every(k => names.includes(k));
const money = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER / 100;
const bytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const decode = b => new TextDecoder('utf-8', { fatal: true }).decode(b);
const json = (value, status = 200) => Response.json(value, { status });

function requireThat(ok, status = 400) {
  if (!ok) throw new Response('Request refused', { status });
}

let cached;
async function identity(request, env) {
  try {
    const parts = request.headers.get('Cf-Access-Jwt-Assertion').split('.');
    if (parts.length !== 3 || !env.AUD || !env.FETCHER || !/^[\w-]+\.cloudflareaccess\.com$/.test(env.TEAM)) return;
    const [h, p, s] = parts;
    const { alg, kid } = JSON.parse(decode(bytes(h)));
    if (alg !== 'RS256' || typeof kid !== 'string') return;
    const issuer = 'https://' + env.TEAM;
    const now = Date.now() / 1000;
    if (cached?.issuer !== issuer || cached.until <= now) {
      const res = await fetch(issuer + '/cdn-cgi/access/certs', { redirect: 'manual' });
      if (!res.ok) return;
      const { keys } = await res.json();
      cached = { issuer, keys, until: now + 300 };
    }
    const jwk = cached.keys.find(k => k.kid === kid && k.kty === 'RSA');
    if (!jwk) return;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    if (!await crypto.subtle.verify(key.algorithm.name, key, bytes(s), new TextEncoder().encode(h + '.' + p))) return;
    const c = JSON.parse(decode(bytes(p)));
    if (c.iss !== issuer || ![c.aud].flat().includes(env.AUD) || !Number.isFinite(c.exp) || c.exp <= now ||
        (c.nbf !== undefined && (!Number.isFinite(c.nbf) || c.nbf > now))) return;
    if (c.common_name) return c.common_name === env.FETCHER ? { machine: true } : null;
    if (typeof c.email === 'string' && c.email.trim()) return { email: c.email.trim().toLowerCase() };
  } catch {
    return null;
  }
}

async function body(req, max, type = 'application/json') {
  requireThat(req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === type, 415);
  requireThat(Number(req.headers.get('content-length')) <= max, 413);
  requireThat(req.body);
  const reader = req.body.getReader(), chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    requireThat(size <= max, 413);
    chunks.push(value);
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  if (type === 'image/jpeg') {
    requireThat(data[0] === 255 && data[1] === 216 && data[2] === 255 && data.at(-2) === 255 && data.at(-1) === 217);
    return data.buffer;
  }
  try {
    return JSON.parse(decode(data));
  } catch {
    requireThat(false);
  }
}

function validState(s) {
  if (!fields(s, ['v', 'pick', 'at', 'pins', 'extra']) || s.v !== 1) return false;
  const { pick = {}, at = {}, pins = [] } = s;
  if (!object(pick) || !object(at) || !Array.isArray(pins) || pins.length > 20) return false;
  for (const [id, v] of Object.entries(pick)) {
    if (!safeId(id) || !(typeof v === 'boolean' || Number.isFinite(v) || safeId(v))) return false;
  }
  for (const [id, a] of Object.entries(at)) {
    if (!safeId(id) || !fields(a, ['on', 'u', 'v', 'rot']) || !safeId(a.on) ||
        ![a.u, a.v, a.rot].every(Number.isFinite)) return false;
  }
  const seen = new Set();
  for (const p of pins) {
    if (!fields(p, ['n', 'thing', 'p', 'text']) || !Number.isInteger(p.n) || p.n < 1 || p.n > 999 ||
        seen.has(p.n) || !(p.thing === '' || safeId(p.thing)) ||
        !Array.isArray(p.p) || p.p.length !== 3 || !p.p.every(n => Number.isFinite(n) && Math.abs(n) <= 2000) ||
        typeof p.text !== 'string' || p.text.length > 500 || /[<>\x00-\x1f]/.test(p.text)) return false;
    seen.add(p.n);
  }
  if (s.extra !== undefined) validatePatch(s.extra);
  return true;
}

async function submit(req, url, db, email) {
  requireThat(req.headers.get('origin') === url.origin, 403);
  const data = await body(req, 32768);
  try {
    // The page also builds an email. Accept its display fields but store only the request.
    requireThat(fields(data, ['state', 'total', 'link', 'room', 'title', 'unpriced']) && validState(data.state) &&
      (data.room === undefined || safeId(data.room)) &&
      (data.title === undefined || (typeof data.title === 'string' && !/[<>\x00-\x1f]/.test(data.title))) &&
      (data.unpriced === undefined || typeof data.unpriced === 'boolean') &&
      (data.total === null || money(data.total)) && typeof data.link === 'string' &&
      new URL(data.link, url).origin === url.origin && !/[<>\x00-\x1f]/.test(data.link));
  } catch {
    requireThat(false);
  }
  const id = crypto.randomUUID();
  const result = await db.prepare(
    "INSERT INTO requests(id,email,state,total,link) SELECT ?,?,?,?,? WHERE " +
    "(SELECT count(*) FROM requests WHERE email=? AND created>=unixepoch('now','start of day')) < 20"
  ).bind(id, email, JSON.stringify(data.state), data.total, data.link, email).run();
  requireThat(result.meta.changes, 429);
  await db.prepare('DELETE FROM photos WHERE request_id NOT IN (SELECT id FROM requests ORDER BY rowid DESC LIMIT 200)').run();
  return json({ id }, 201);
}

async function list(db, machine, all) {
  if (!machine) {
    const { results } = await db.prepare(
      'SELECT id,created,state,total,link,status,note,extra,prices,' +
      '(SELECT group_concat(n) FROM photos WHERE request_id=r.id) AS photos FROM requests r ORDER BY rowid DESC'
    ).all();
    return json(results.map(r => ({
      ...r, state: JSON.parse(r.state), extra: JSON.parse(r.extra), prices: JSON.parse(r.prices),
      note: r.note || notes[r.status],
      photos: r.status === 'ready' && r.photos ? r.photos.split(',').sort().map(n => r.id + '/' + n) : [],
    })));
  }
  await db.prepare("UPDATE requests SET status='new',note='' WHERE status='working' AND updated<=unixepoch()-1800").run();
  const sql = all ? 'SELECT id,status,note,created FROM requests ORDER BY rowid DESC' :
    "SELECT r.id,r.state,r.status,r.prices,p.state AS previous,p.extra AS previousExtra " +
    "FROM requests r LEFT JOIN requests p ON p.rowid=(SELECT max(rowid) FROM requests WHERE rowid<r.rowid) " +
    "WHERE r.status IN ('new','working') ORDER BY r.rowid LIMIT 20";
  const { results } = await db.prepare(sql).all();
  return json(all ? results : results.map(r => {
    const previous = JSON.parse(r.previous);
    if (previous && r.previousExtra) previous.extra = JSON.parse(r.previousExtra);
    return { id: r.id, status: r.status, state: JSON.parse(r.state), previous, prices: JSON.parse(r.prices) };
  }));
}

async function change(req, db, id) {
  const data = await body(req, 65536);
  requireThat(fields(data, ['status', 'note', 'extra', 'prices']));
  const row = await db.prepare('SELECT state,prices,status,note FROM requests WHERE id=?').bind(id).first();
  requireThat(row, 404);
  if (data.status === undefined && data.prices !== undefined) {
    data.status = row.status;
    data.note = row.note;
  }
  requireThat(Object.hasOwn(notes, data.status) && typeof data.note === 'string' &&
    data.note.length <= 300 && !/[<>\x00-\x1f]/.test(data.note));
  if (data.extra != null) {
    try { validatePatch(data.extra); } catch { requireThat(false); }
  }
  const prices = JSON.parse(row.prices);
  if (data.prices !== undefined) {
    requireThat(object(data.prices));
    for (const [n, amount] of Object.entries(data.prices)) {
      requireThat(money(amount) && Math.round(amount * 100) / 100 === amount &&
        JSON.parse(row.state).pins?.some(p => String(p.n) === n && p.text.trim()));
      prices[n] = amount;
    }
  }
  const result = await db.prepare(
    "UPDATE requests SET status=?,note=?,extra=coalesce(?,extra),prices=?,updated=unixepoch() " +
    "WHERE id=? AND (?!='ready' OR (SELECT count(*) FROM photos WHERE request_id=?)=3)"
  ).bind(data.status, data.note, data.extra == null ? null : JSON.stringify(data.extra),
    JSON.stringify(prices), id, data.status, id).run();
  requireThat(result.meta.changes, 409);
  return json({ ok: true });
}

async function route(req, env) {
  const who = await identity(req, env);
  requireThat(who, 401);
  const url = new URL(req.url), path = url.pathname, db = env.DB;
  const get = req.method === 'GET';
  const machine = path === '/queue' || path.startsWith('/queue/');
  requireThat(!!who.machine === machine, 403);
  if (path === '/request' && req.method === 'POST') return submit(req, url, db, who.email);
  if (path === '/requests' && get) return list(db, false);
  if (path === '/queue' && get) return list(db, true, url.searchParams.has('all'));
  const job = path.match(jobPath);
  if (job && !job[2] && req.method === 'POST') return change(req, db, job[1]);
  if (job && job[2] && req.method === 'PUT') {
    const jpeg = await body(req, 1_900_000, 'image/jpeg');
    const result = await db.prepare(
      "INSERT INTO photos(request_id,n,jpeg) SELECT id,?,? FROM requests WHERE id=? AND status='working' " +
      "AND id IN (SELECT id FROM requests ORDER BY rowid DESC LIMIT 200) " +
      "ON CONFLICT(request_id,n) DO UPDATE SET jpeg=excluded.jpeg"
    ).bind(Number(job[2]), jpeg, job[1]).run();
    requireThat(result.meta.changes, 409);
    return json({ ok: true });
  }
  const photo = path.match(photoPath);
  if (photo && get) {
    const row = await db.prepare("SELECT jpeg FROM photos JOIN requests ON id=request_id WHERE id=? AND n=? AND status='ready'")
      .bind(photo[1], Number(photo[2])).first();
    requireThat(row, 404);
    return new Response(row.jpeg, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300' } });
  }
  if (get && ['/', '/index.html'].includes(path)) return env.ASSETS.fetch(req);
  requireThat(false, 404);
}

export default {
  async fetch(req, env) {
    try {
      const result = await route(req, env);
      return secure(result);
    } catch (err) {
      return secure(err instanceof Response ? err : new Response('Unavailable', { status: 500 }));
    }
  },
};

function secure(response) {
  const h = new Headers(response.headers);
  h.delete('Access-Control-Allow-Origin');
  h.delete('Access-Control-Allow-Credentials');
  if (!h.get('Cache-Control')?.startsWith('private')) h.set('Cache-Control', 'private, no-store');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'no-referrer');
  h.set('Strict-Transport-Security', 'max-age=31536000');
  h.set('X-Frame-Options', 'DENY');
  h.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  return new Response(response.body, { status: response.status, headers: h });
}
