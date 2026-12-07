// The local server's voice list: the names typed in its Voices field, and what the server reports.
// Kept free of the page so it can be tested on its own.

const CLOSERS = { '[': ']', '"': '"' };

/**
 * Voice names from text such as "af_heart, af_bella+af_sky, [af_heart,bf_emma]": trimmed, without
 * blanks or repeats, in order. Commas separate the names, except in a name that starts with a square
 * bracket or a double quote: up to the closing one, commas belong to the name. That's how to write a
 * blend for a server built on the Kokoro library, such as LocalAI. The brackets or quotes aren't part
 * of the name, nor are spaces around the voices in its blend. An unclosed one holds the rest of the
 * text. Brackets and quotes later in a name are kept as they are.
 */
export function parseVoiceList(text) {
  const source = String(text ?? '');
  const names = [];
  let i = 0;
  while (i <= source.length) {
    while (i < source.length && /\s/.test(source[i])) i++;
    const closer = CLOSERS[source[i]];
    let name;
    if (closer) {
      const end = source.indexOf(closer, i + 1);
      const close = end < 0 ? source.length : end;
      const comma = source.indexOf(',', close);
      const next = comma < 0 ? source.length : comma;
      name = (source.slice(i + 1, close) + source.slice(close + 1, next)).trim().replace(/\s*([,+])\s*/g, '$1')
        .split(',').filter(Boolean).join(','); // "[a,,b,]" is "a,b"
      i = next + 1;
    } else {
      const comma = source.indexOf(',', i);
      const next = comma < 0 ? source.length : comma;
      name = source.slice(i, next).trim();
      i = next + 1;
    }
    if (name) names.push(name);
  }
  return [...new Set(names)];
}

// --- Voice blends ---------------------------------------------------------------------------------
// Servers write a mix of voices differently. Kokoro-FastAPI joins them with + and takes weights:
// "af_bella(2)+af_sky(1)". The Kokoro library, which LocalAI and others use, joins them with commas and
// averages them evenly, so a voice named twice counts twice: "af_bella,af_bella,af_sky". A saved
// server's `blend` setting turns a blend written one way into the other on the way to the server:
// '' sends it as written, 'plus' and 'comma' as named.

export const BLEND_STYLES = ['', 'plus', 'comma'];
const SEPARATORS = { plus: '+', comma: ',' };
const WEIGHTED = /^(.*?)\(([^()]*)\)$/; // a name, and what's in brackets at its end
const WEIGHT = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*$/; // 2, 0.5 or .5
const MAX_SHARE = 10; // the most times one voice is named when weights become repeats

/** Whether `voice` mixes voices: two or more names joined by + or a comma. */
export function isBlend(voice) {
  return /[^\s+,]\s*[+,]\s*[^\s+,]/.test(String(voice ?? ''));
}

/**
 * The voices in a blend with their weights, merged by name, in order: [{ voice, weight }], or null
 * for anything that isn't a blend in one of the two forms (a single voice, or + and commas mixed) or
 * has a weight that isn't a number above nothing ("a(0)+b", "a(x)+b"): Tellry doesn't rewrite those.
 */
export function blendParts(voice) {
  const text = String(voice ?? '').trim();
  if (!isBlend(text) || (text.includes('+') && text.includes(','))) return null;
  const parts = [];
  for (const piece of text.split(text.includes('+') ? '+' : ',')) {
    const match = WEIGHTED.exec(piece.trim());
    const name = (match ? match[1] : piece).trim();
    const weight = match ? Number(WEIGHT.exec(match[2])?.[1] ?? NaN) : 1;
    if (!name || !(weight > 0)) return null;
    const known = parts.find((part) => part.voice === name);
    if (known) known.weight += weight;
    else parts.push({ voice: name, weight });
  }
  return parts;
}

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

// Weights as whole numbers in the same proportions, as near as can be with none above MAX_SHARE:
// 2 and 1 stay; 0.7 and 0.3 become 7 and 3; 1 and 1.5 become 2 and 3. Weights further apart than
// MAX_SHARE to 1 are drawn closer, the largest becoming MAX_SHARE.
function wholeShares(weights) {
  const least = Math.min(...weights);
  const ratios = weights.map((weight) => weight / least);
  let best = null;
  for (let scale = 1; scale <= MAX_SHARE; scale++) {
    const whole = ratios.map((ratio) => Math.max(1, Math.round(ratio * scale)));
    if (Math.max(...whole) > MAX_SHARE) break;
    const error = Math.max(...ratios.map((ratio, i) => Math.abs(whole[i] / scale - ratio) / ratio));
    if (!best || error < best.error - 1e-9) best = { whole, error };
    if (error < 0.01) break;
  }
  if (!best) {
    const most = Math.max(...ratios);
    best = { whole: ratios.map((ratio) => Math.max(1, Math.round((ratio * MAX_SHARE) / most))) };
  }
  const common = best.whole.reduce(gcd);
  return best.whole.map((share) => share / common);
}

/**
 * The voice to send to a server whose blend style is `style` (see BLEND_STYLES): a blend written the
 * other way is rewritten, keeping its proportions (with commas, as near as whole numbers allow);
 * anything else, including a blend already written this way, is sent as it is.
 */
export function serverVoice(voice, style) {
  const separator = SEPARATORS[style];
  if (!separator || typeof voice !== 'string' || voice.includes(separator)) return voice;
  const parts = blendParts(voice);
  if (!parts) return voice;
  if (parts.length === 1) return parts[0].voice;
  if (style === 'comma') {
    const shares = wholeShares(parts.map((part) => part.weight));
    return parts.flatMap((part, i) => Array(shares[i]).fill(part.voice)).join(',');
  }
  // Weights after +, exactly: a voice named eleven times is af_x(11), with no cap as repeats have.
  const weights = parts.map((part) => part.weight);
  if (weights.every((weight) => weight === weights[0])) return parts.map((part) => part.voice).join('+');
  const common = weights.every(Number.isInteger) ? weights.reduce(gcd) : 1;
  return parts.map((part) => `${part.voice}(${part.weight / common})`).join('+');
}

/**
 * The other blend style to try when a server turns down `sent`: 'comma' for a blend joined with +,
 * 'plus' for one joined with commas, or null when there's no other way Tellry would write it (a
 * single voice, or a blend it doesn't rewrite).
 */
export function otherBlendStyle(sent) {
  if (!blendParts(sent)) return null;
  const style = String(sent).includes('+') ? 'comma' : 'plus';
  return serverVoice(sent, style) === sent ? null : style;
}

/**
 * The Voice dropdown's entries, in order: the saved voice when neither list has it (so it's never
 * lost), then the names typed in Voices, then the server's names that weren't typed.
 */
export function voiceChoices(saved, mine = [], server = []) {
  const choices = [];
  const seen = new Set();
  const add = (name) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    choices.push(name);
  };
  if (saved && !mine.includes(saved) && !server.includes(saved)) add(saved);
  mine.forEach(add);
  server.forEach(add);
  return choices;
}

const nameOf = (entry) => (typeof entry === 'string' ? entry : entry?.id ?? entry?.voice_id ?? entry?.name);

function namesIn(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(nameOf).filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()))];
}

/**
 * Voice names from a server's /audio/voices answer. Kokoro-FastAPI sends { voices: ["af_heart", …] };
 * others send objects with an id or name, or the list under `data`, or a bare list.
 */
export function voiceNamesFrom(json) {
  if (Array.isArray(json)) return namesIn(json);
  return namesIn(json?.voices ?? json?.data);
}

/** Model ids from a server's /models answer ({ data: [{ id }, …] }, as OpenAI sends it). */
export function modelIdsFrom(json) {
  return namesIn(Array.isArray(json) ? json : json?.data);
}
