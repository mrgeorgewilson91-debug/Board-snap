// Vercel serverless function: POST /api/store  — the shared database for members, games and highlights.
// Uses Upstash Redis over its REST API (add it free from Vercel > Storage / Marketplace > Upstash Redis).
//
// Environment variables (added for you when you connect Upstash Redis to the project):
//   KV_REST_API_URL + KV_REST_API_TOKEN   (or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
//   ACCESS_CODE  (optional) if set, saving anything needs this code; reading stays open.
//
// Requests (JSON):
//   { op: "info" }                                   -> { storage: true|false, codeRequired }
//   { op: "get", path: "matches/m-abc" }               -> { exists, data }
//   { op: "set", path, data, code? }                   -> { ok: true }   (replace the whole document)
//   { op: "update", path, data, code? }                -> { ok: true }   (merge; 404 if missing)
//   { op: "list", collection: "matches", orderBy?, dir?, limit? } -> { docs: [{ id, data }] }
//   Usernames (unique, case-insensitive) with a PIN so a name can be claimed on another device:
//   { op: "register", name, pin, code? }  -> { id, name }        (409 if the name is taken)
//   { op: "claim", name, pin, code? }     -> { id, name }        (401 wrong PIN, 404 no such name)
//   { op: "login", name, pin, code? }     -> { id, name, created }  one step: creates the account if the name is new,
//                                            sets the PIN if an older name has none, otherwise checks the PIN
//   { op: "hasPin", id }                  -> { hasPin }
//   { op: "setPin", id, pin, code? }      -> { ok }              (only for older names that have no PIN yet)
//   { op: "touch", id, code? }            -> { ok }              (updates "last seen")
// Member documents can't be written with set/update; PINs are stored hashed and never returned.
//
// Paths: collection/doc[/collection/doc...]; segments use letters, digits, - and _ only.
// Allowed top-level collections: members, matches, games.

const crypto = require('crypto');
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const MAX_DOC = 900_000; // bytes of JSON per document (photos are stored as their own documents)
const SEG = /^[A-Za-z0-9_-]{1,64}$/;
const ROOTS = new Set(['members', 'matches', 'games']);

async function redis(commands) {
  const r = await fetch(URL_.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(commands),
  });
  const out = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(out)) throw new Error('Database error ' + r.status);
  return out.map(x => { if (x && x.error) throw new Error(x.error); return x ? x.result : null; });
}
const normName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 30);
const nameKey = n => 'name:' + normName(n).toLowerCase();
const PIN = /^[0-9]{4,8}$/;
const hashPin = (pin, salt) => crypto.createHash('sha256').update(salt + ':' + pin).digest('hex');
const newId = () => 'u-' + crypto.randomBytes(6).toString('base64').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8).padEnd(8, '0');
// Older members were saved before names were reserved: find them by scanning the members list.
async function findMemberByName(n) {
  const [byKey] = await redis([['GET', nameKey(n)]]);
  if (byKey) return byKey;
  const [ids] = await redis([['SMEMBERS', 'c:members']]);
  if (!ids || !ids.length) return null;
  const [vals] = await redis([['MGET', ...ids.map(id => 'd:members/' + id)]]);
  const want = normName(n).toLowerCase();
  for (let i = 0; i < ids.length; i++) {
    if (!vals[i]) continue;
    try { if (normName(JSON.parse(vals[i]).name).toLowerCase() === want) return ids[i]; } catch {}
  }
  return null;
}
function checkPath(p, wantDoc) {
  const parts = String(p || '').split('/');
  if (!parts.length || parts.length > 8 || !parts.every(s => SEG.test(s)) || !ROOTS.has(parts[0])) return null;
  if (wantDoc !== (parts.length % 2 === 0)) return null;
  return parts;
}
const parentOf = parts => parts.slice(0, -1).join('/');
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  for (const k of Object.keys(b)) {
    if (isObj(b[k]) && isObj(a[k])) merge(a[k], b[k]); else a[k] = b[k];
  }
  return a;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Send JSON.' });

  const op = body.op;
  if (op === 'info') return res.json({ storage: !!(URL_ && TOKEN), codeRequired: !!process.env.ACCESS_CODE });
  if (!URL_ || !TOKEN) return res.status(503).json({ error: 'Shared storage is not set up on this server yet.', code: 'no_storage' });

  const writing = op === 'set' || op === 'update' || op === 'register' || op === 'claim' || op === 'login' || op === 'setPin' || op === 'touch';
  if (writing && process.env.ACCESS_CODE && body.code !== process.env.ACCESS_CODE)
    return res.status(401).json({ error: 'Wrong or missing access code.', code: 'need_code' });

  try {
    if (op === 'register' || op === 'claim' || op === 'login') {
      const name = normName(body.name), pin = String(body.pin || '');
      if (!name) return res.status(400).json({ error: 'Type a name.' });
      if (!PIN.test(pin)) return res.status(400).json({ error: 'The PIN must be 4 to 8 digits.', code: 'bad_pin' });
      const existing = await findMemberByName(name);
      if (op === 'register' || (op === 'login' && !existing)) {
        if (existing) return res.status(409).json({ error: 'That name is already taken.', code: 'name_taken' });
        const id = newId(), salt = crypto.randomBytes(8).toString('hex'), now = Date.now();
        const [ok] = await redis([['SET', nameKey(name), id, 'NX']]);
        if (ok !== 'OK') return res.status(409).json({ error: 'That name is already taken.', code: 'name_taken' });
        await redis([['SET', 'd:members/' + id, JSON.stringify({ name, created: now, lastSeen: now })], ['SADD', 'c:members', id],
          ['SET', 'pin:' + id, JSON.stringify({ s: salt, h: hashPin(pin, salt) })]]);
        return res.json({ id, name, created: true });
      }
      if (!existing) return res.status(404).json({ error: 'No member has that name yet.', code: 'no_name' });
      const [fails] = await redis([['GET', 'fail:' + existing]]);
      if (+fails >= 10) return res.status(429).json({ error: 'Too many wrong PINs. Try again in 15 minutes.', code: 'locked' });
      const [rec, doc] = await redis([['GET', 'pin:' + existing], ['GET', 'd:members/' + existing]]);
      if (!rec && op === 'login') {
        // An older name that never had a PIN: the first person to log in with it sets one.
        const salt = crypto.randomBytes(8).toString('hex');
        await redis([['SET', 'pin:' + existing, JSON.stringify({ s: salt, h: hashPin(pin, salt) })], ['SET', nameKey(name), existing]]);
        return res.json({ id: existing, name: doc ? JSON.parse(doc).name : name, created: false, pinSet: true });
      }
      if (!rec) return res.status(409).json({ error: 'This name has no PIN yet. Open the app on the device that already uses it to set one.', code: 'no_pin' });
      const p = JSON.parse(rec);
      if (hashPin(pin, p.s) !== p.h) {
        await redis([['INCR', 'fail:' + existing], ['EXPIRE', 'fail:' + existing, 900]]);
        return res.status(401).json({ error: 'That PIN isn\u2019t right.', code: 'wrong_pin' });
      }
      await redis([['DEL', 'fail:' + existing], ['SET', nameKey(name), existing]]);
      return res.json({ id: existing, name: doc ? JSON.parse(doc).name : name, created: false });
    }
    if (op === 'hasPin' || op === 'setPin' || op === 'touch') {
      const id = String(body.id || '');
      if (!/^u-[a-z0-9]{4,16}$/.test(id)) return res.status(400).json({ error: 'Bad member.' });
      const [doc, rec] = await redis([['GET', 'd:members/' + id], ['GET', 'pin:' + id]]);
      if (!doc) return res.status(404).json({ error: 'No such member.', code: 'no_member' });
      if (op === 'hasPin') return res.json({ hasPin: !!rec });
      if (op === 'touch') { const d = JSON.parse(doc); d.lastSeen = Date.now(); await redis([['SET', 'd:members/' + id, JSON.stringify(d)], ['SET', nameKey(d.name), id, 'NX']]); return res.json({ ok: true }); }
      if (rec) return res.status(409).json({ error: 'This name already has a PIN.', code: 'has_pin' });
      const pin = String(body.pin || '');
      if (!PIN.test(pin)) return res.status(400).json({ error: 'The PIN must be 4 to 8 digits.', code: 'bad_pin' });
      const salt = crypto.randomBytes(8).toString('hex');
      await redis([['SET', 'pin:' + id, JSON.stringify({ s: salt, h: hashPin(pin, salt) })], ['SET', nameKey(JSON.parse(doc).name), id]]);
      return res.json({ ok: true });
    }
    if (op === 'get') {
      const parts = checkPath(body.path, true); if (!parts) return res.status(400).json({ error: 'Bad path.' });
      const [v] = await redis([['GET', 'd:' + parts.join('/')]]);
      return res.json(v == null ? { exists: false } : { exists: true, data: JSON.parse(v) });
    }
    if (writing) {
      const parts = checkPath(body.path, true); if (!parts) return res.status(400).json({ error: 'Bad path.' });
      if (parts[0] === 'members') return res.status(403).json({ error: 'Member details can only be changed by registering or claiming a name.' });
      if (!isObj(body.data)) return res.status(400).json({ error: 'data must be an object.' });
      const key = 'd:' + parts.join('/');
      let doc = body.data;
      if (op === 'update') {
        const [cur] = await redis([['GET', key]]);
        if (cur == null) return res.status(404).json({ error: 'Not found.', code: 'invalid_argument' });
        doc = merge(JSON.parse(cur), body.data);
      }
      const json = JSON.stringify(doc);
      if (json.length > MAX_DOC) return res.status(413).json({ error: 'Too large.', code: 'too_large' });
      await redis([['SET', key, json], ['SADD', 'c:' + parentOf(parts), parts[parts.length - 1]]]);
      return res.json({ ok: true });
    }
    if (op === 'list') {
      const parts = checkPath(body.collection, false); if (!parts) return res.status(400).json({ error: 'Bad collection.' });
      const col = parts.join('/');
      const [ids] = await redis([['SMEMBERS', 'c:' + col]]);
      const list = (ids || []).filter(id => SEG.test(id)).slice(0, 2000);
      let docs = [];
      if (list.length) {
        const [vals] = await redis([['MGET', ...list.map(id => 'd:' + col + '/' + id)]]);
        docs = list.map((id, i) => vals[i] == null ? null : { id, data: JSON.parse(vals[i]) }).filter(Boolean);
      }
      const f = typeof body.orderBy === 'string' ? body.orderBy : null;
      if (f) docs.sort((a, b) => { const x = a.data[f], y = b.data[f]; return (x > y ? 1 : x < y ? -1 : 0) * (body.dir === 'desc' ? -1 : 1); });
      const n = Math.max(1, Math.min(1000, +body.limit || 1000));
      return res.json({ docs: docs.slice(0, n) });
    }
    return res.status(400).json({ error: 'Unknown op.' });
  } catch (e) {
    return res.status(500).json({ error: 'Database problem: ' + (e && e.message ? e.message : 'unknown') });
  }
};
module.exports.checkPath = checkPath;
module.exports.merge = merge;
