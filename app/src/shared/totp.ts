// One-time codes (RFC 6238) for accounts that belong to a license. Computed here instead of
// with crypto.subtle: browsers offer that only over https, and many servers run at home over http.

export interface Totp {
  secret: Uint8Array;
  digits: number;
  period: number;
  algorithm: 'SHA1' | 'SHA256';
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Bytes(text: string): Uint8Array | null {
  const clean = text.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  return bytes.length > 0 ? new Uint8Array(bytes) : null;
}

/** Reads a secret (base32) or an otpauth:// link; throws an Error with a German message. */
export function parseTotp(input: unknown): Totp {
  const text = String(input ?? '').trim();
  const totp = { digits: 6, period: 30, algorithm: 'SHA1' as Totp['algorithm'] };
  let secret = text;
  if (/^otpauth:/i.test(text)) {
    if (!/^otpauth:\/\/totp[/?]/i.test(text)) throw new Error('Nur zeitbasierte Codes (TOTP) werden unterstützt.');
    const query = new URLSearchParams(text.slice(text.indexOf('?') + 1));
    secret = query.get('secret') ?? '';
    totp.digits = Number(query.get('digits') ?? 6);
    totp.period = Number(query.get('period') ?? 30);
    const algorithm = (query.get('algorithm') ?? 'SHA1').toUpperCase().replace('-', '');
    if (algorithm !== 'SHA1' && algorithm !== 'SHA256') throw new Error(`Das Verfahren ${algorithm} wird nicht unterstützt.`);
    totp.algorithm = algorithm;
    if (![6, 7, 8].includes(totp.digits) || !Number.isInteger(totp.period) || totp.period < 1 || totp.period > 300) {
      throw new Error('Der Link enthält ungültige Angaben.');
    }
  }
  const bytes = base32Bytes(secret);
  if (!bytes) throw new Error('Das 2FA-Geheimnis ist nicht lesbar. Es besteht aus Buchstaben und den Ziffern 2 bis 7.');
  return { ...totp, secret: bytes };
}

/** What gets stored: the bare secret, or a short link if the account differs from the usual settings. */
export function normalizeTotp(input: string): string {
  const text = input.trim();
  if (text === '') return '';
  const { digits, period, algorithm } = parseTotp(text);
  const raw = /^otpauth:/i.test(text) ? new URLSearchParams(text.slice(text.indexOf('?') + 1)).get('secret')! : text;
  const secret = raw.replace(/[\s=-]/g, '').toUpperCase();
  if (digits === 6 && period === 30 && algorithm === 'SHA1') return secret;
  return `otpauth://totp/LiVault?secret=${secret}&algorithm=${algorithm}&digits=${digits}&period=${period}`;
}

const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n));
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** Message with the padding both hashes use, as big-endian words. */
function paddedWords(message: Uint8Array): Uint32Array {
  const words = new Uint32Array((((message.length + 8) >> 6) + 1) * 16);
  message.forEach((byte, i) => { words[i >> 2] |= byte << (24 - (i % 4) * 8); });
  words[message.length >> 2] |= 0x80 << (24 - (message.length % 4) * 8);
  words[words.length - 1] = message.length * 8;
  return words;
}

function toBytes(words: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(words.length * 4);
  for (let i = 0; i < out.length; i++) out[i] = (words[i >> 2] >>> (24 - (i % 4) * 8)) & 255;
  return out;
}

function sha1(message: Uint8Array): Uint8Array {
  const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const words = paddedWords(message);
  const w = new Uint32Array(80);
  for (let block = 0; block < words.length; block += 16) {
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      w[i] = i < 16 ? words[block + i] : rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5a827999]
        : i < 40 ? [b ^ c ^ d, 0x6ed9eba1]
          : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
            : [b ^ c ^ d, 0xca62c1d6];
      const next = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      [a, b, c, d, e] = [next, a, rotl(b, 30), c, d];
    }
    [a, b, c, d, e].forEach((v, i) => { h[i] += v; });
  }
  return toBytes(h);
}

/** First 32 bits of the fractional part of a root of the first primes, as SHA-256 defines its constants. */
const primes = (count: number): number[] => {
  const found: number[] = [];
  for (let n = 2; found.length < count; n++) if (found.every((p) => n % p !== 0)) found.push(n);
  return found;
};
const fraction = (x: number) => Math.floor((x - Math.floor(x)) * 2 ** 32);

function sha256(message: Uint8Array): Uint8Array {
  const k = primes(64).map((p) => fraction(Math.cbrt(p)));
  const h = new Uint32Array(primes(8).map((p) => fraction(Math.sqrt(p))));
  const words = paddedWords(message);
  const w = new Uint32Array(64);
  for (let block = 0; block < words.length; block += 16) {
    let [a, b, c, d, e, f, g, i7] = h;
    for (let i = 0; i < 64; i++) {
      if (i < 16) w[i] = words[block + i];
      else {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
      }
      const t1 = (i7 + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [a, b, c, d, e, f, g, i7] = [(t1 + t2) >>> 0, a, b, c, (d + t1) >>> 0, e, f, g];
    }
    [a, b, c, d, e, f, g, i7].forEach((v, i) => { h[i] += v; });
  }
  return toBytes(h);
}

function hmac(hash: (m: Uint8Array) => Uint8Array, key: Uint8Array, message: Uint8Array): Uint8Array {
  const block = new Uint8Array(64);
  block.set(key.length > 64 ? hash(key) : key);
  const joined = (pad: number, rest: Uint8Array) => {
    const out = new Uint8Array(64 + rest.length);
    out.set(block.map((b) => b ^ pad));
    out.set(rest, 64);
    return out;
  };
  return hash(joined(0x5c, hash(joined(0x36, message))));
}

export function totpCode(totp: Totp, now: number): string {
  const counter = Math.floor(now / 1000 / totp.period);
  const message = toBytes([Math.floor(counter / 2 ** 32), counter >>> 0]);
  const mac = hmac(totp.algorithm === 'SHA256' ? sha256 : sha1, totp.secret, message);
  const offset = mac[mac.length - 1] & 15;
  const number = ((mac[offset] & 127) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(number % 10 ** totp.digits).padStart(totp.digits, '0');
}

/** Seconds until the code changes, 1 up to the period. */
export function totpSecondsLeft(totp: Totp, now: number): number {
  return totp.period - (Math.floor(now / 1000) % totp.period);
}
