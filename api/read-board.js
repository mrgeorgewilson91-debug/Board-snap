// Vercel serverless function: POST /api/read-board
// Body (JSON): { image: "<base64 JPEG/PNG/WebP, no data: prefix>", mediaType: "image/jpeg", side: "w" | "b", tier?: "quick"|"default"|"complex", code?: "<access code>" }
// Returns:     { fen, placement, side, unsure: ["d6", ...], pgn }
//
// Environment variables (set them in Vercel > Project > Settings > Environment Variables):
//   ANTHROPIC_API_KEY  (required) your Claude API key. Never put it in the web page.
//   ANTHROPIC_MODEL    (optional) model for "Normal photo", default claude-sonnet-5-5
//   MODEL_CLEAR / MODEL_BLURRY (optional) models for "Clear photo" (default claude-haiku-5-5) and "Blurry photo" (default claude-opus-5-5)
//   ACCESS_CODE        (optional) if set, callers must send the same code, so strangers can't spend your credit

const PROMPT = `This is a photo of a physical chess board. Work out which piece stands on each of the 64 squares.
Orient the board with the coordinate letters/numbers printed on the board edge if visible (files a-h, ranks 1-8). With no labels, assume White started at the bottom of the photo.
Ignore pieces standing off the board. Light pieces are White, dark pieces are Black.
Piece shapes: king = tallest with cross/knob on top, queen = crown, bishop = slit/mitre head, knight = horse head, rook = castle top, pawn = small round head.

Reply in exactly this format and nothing else:
FEN: <piece-placement field of a FEN, rank 8 first, e.g. rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR>
UNSURE: <comma-separated squares you are not confident about, e.g. d6, d7, or none>`;

const MEDIA = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// Turn whatever Claude wrote into 8 ranks of 8 squares ('.' = empty), or null.
// Accepts a FEN placement, a JSON list of ranks, or a text grid of 8 rows.
function parsePlacement(text) {
  const t = String(text || '');
  const fix = r => {
    r = String(r).replace(/[\s,|`'"]/g, '').replace(/[-_0·x*]/g, '.').replace(/[1-8]/g, d => '.'.repeat(+d));
    r = r.replace(/[^KQRBNPkqrbnp.]/g, '');
    return r.length ? r.padEnd(8, '.').slice(0, 8) : null;
  };
  // 1) FEN placement (also with spaces around the slashes)
  const m = t.replace(/\s*\/\s*/g, '/').match(/[KQRBNPkqrbnp1-8]{1,8}(\/[KQRBNPkqrbnp1-8]{1,8}){7}/);
  if (m) { const rows = m[0].split('/').map(fix); if (rows.every(Boolean)) return rows; }
  // 2) JSON with ranks/board/rows
  try {
    const j = JSON.parse((t.match(/\{[\s\S]*\}/) || [''])[0]);
    const a = j.ranks || j.board || j.rows;
    if (Array.isArray(a) && a.length === 8) { const rows = a.map(x => fix(Array.isArray(x) ? x.join('') : x)); if (rows.every(Boolean)) return rows; }
  } catch {}
  // 3) a text grid: 8 lines that each describe 8 squares
  const lines = t.split('\n')
    .map(l => l.replace(/^\s*(rank\s*)?[1-8]\s*[|:.)-]?\s*/i, '').replace(/[|\s]/g, ''))
    .filter(l => /^[KQRBNPkqrbnp.\-_·x*1-8]+$/.test(l))
    .map(fix).filter(r => r && r.length === 8);
  if (lines.length >= 8) return lines.slice(0, 8);
  return null;
}
const toPlacement = ranks => ranks.map(r => r.replace(/\.+/g, x => x.length)).join('/');
function castling(r) {
  let c = '';
  if (r[7][4] === 'K') { if (r[7][7] === 'R') c += 'K'; if (r[7][0] === 'R') c += 'Q'; }
  if (r[0][4] === 'k') { if (r[0][7] === 'r') c += 'k'; if (r[0][0] === 'r') c += 'q'; }
  return c || '-';
}
function pgnFor(fen) {
  const d = new Date();
  const date = `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}`;
  return `[Event "Board photo"]\n[Date "${date}"]\n[White "?"]\n[Black "?"]\n[Result "*"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n*\n`;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'The server has no ANTHROPIC_API_KEY set.' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Send JSON.' });

  if (process.env.ACCESS_CODE && body.code !== process.env.ACCESS_CODE)
    return res.status(401).json({ error: 'Wrong or missing access code.' });

  const image = String(body.image || '').replace(/^data:[^,]+,/, '');
  const mediaType = MEDIA.has(body.mediaType) ? body.mediaType : 'image/jpeg';
  const side = body.side === 'b' ? 'b' : 'w';
  // The page's photo-clarity setting picks the model: clear -> fast, normal -> balanced, blurry -> most careful.
  const MODELS = {
    quick: process.env.MODEL_CLEAR || 'claude-haiku-5-5',
    default: process.env.ANTHROPIC_MODEL || process.env.MODEL_NORMAL || 'claude-sonnet-5-5',
    complex: process.env.MODEL_BLURRY || 'claude-opus-5-5',
  };
  const tier = ['quick', 'default', 'complex'].includes(body.tier) ? body.tier : 'default';
  const model = MODELS[tier];
  if (!image || !/^[A-Za-z0-9+/=]+$/.test(image)) return res.status(400).json({ error: 'No image, or the image is not base64.' });
  if (image.length > 4_000_000) return res.status(413).json({ error: 'Image too large. Send a smaller photo (the page shrinks it for you).' });

  const ask = async messages => {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 8000, messages }),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: 502, message: out && out.error && out.error.message ? out.error.message : `Claude API error ${r.status}` };
    const text = (out.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (!text) {
      // Explain an empty reply instead of failing silently.
      const kinds = (out.content || []).map(c => c.type).join(', ') || 'nothing';
      const why = out.stop_reason === 'max_tokens' ? 'Claude used up its answer allowance before writing the board.'
        : out.stop_reason === 'refusal' ? 'Claude declined to read this image.'
        : 'Claude returned no text.';
      throw { status: 502, message: why, raw: `stop_reason: ${out.stop_reason || '?'}\nmodel: ${out.model || '?'}\ncontent blocks: ${kinds}` };
    }
    return text;
  };

  try {
    const first = [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
      { type: 'text', text: PROMPT },
    ] }];
    let text = await ask(first);
    let ranks = parsePlacement(text);
    if (!ranks) {
      // One retry: show Claude its own reply and ask for just the FEN line.
      const again = await ask([...first, { role: 'assistant', content: text || '(no text)' },
        { role: 'user', content: 'I could not find a FEN in that reply. Reply with exactly one line and nothing else, in this form:\nFEN: <8 ranks separated by /, rank 8 first, using K Q R B N P for White, k q r b n p for Black and digits 1-8 for empty squares>' }]);
      ranks = parsePlacement(again);
      text = again + '\n' + text;
      if (!ranks) return res.status(422).json({ error: 'Claude replied, but no board could be found in the reply.', raw: text.slice(0, 1500) });
    }

    const unsureLine = (text.match(/UNSURE:\s*(.+)/i) || [])[1] || '';
    const unsure = /^none/i.test(unsureLine.trim()) ? [] : [...new Set(unsureLine.toLowerCase().match(/[a-h][1-8]/g) || [])];
    const placement = toPlacement(ranks);
    const fen = `${placement} ${side} ${castling(ranks)} - 0 1`;
    return res.status(200).json({ fen, placement, side, unsure, pgn: pgnFor(fen) });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message, raw: e.raw });
    return res.status(500).json({ error: 'Could not reach Claude: ' + (e && e.message ? e.message : 'unknown error') });
  }
};

// Exported for local testing.
module.exports.parsePlacement = parsePlacement;
module.exports.pgnFor = pgnFor;
module.exports.castling = castling;
