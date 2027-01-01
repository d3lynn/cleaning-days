// Encryption and phone alerts. No outside packages.
import crypto from 'node:crypto';
import {Buffer} from 'node:buffer';
export const b64 = x => Buffer.from(x).toString('base64url'), un = x => Buffer.from(x, 'base64url');
const sha = t => crypto.createHash('sha256').update(t).digest();
export const idOf = t => b64(sha(t)).slice(0, 16);
export const vaultKey = cfg => sha('subs|' + cfg.topic + '|' + Object.values(cfg.feeds).join('|'));
const name = key => key.length === 16 ? 'aes-128-gcm' : 'aes-256-gcm';
export function open(key, x) {
  const raw = un(x.ct), d = crypto.createDecipheriv(name(key), key, un(x.iv), {authTagLength: 16});
  d.setAuthTag(raw.subarray(-16));
  return Buffer.concat([d.update(raw.subarray(0, -16)), d.final()]);
}
export function shut(key, data) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv(name(key), key, iv);
  return {iv: b64(iv), ct: b64(Buffer.concat([c.update(data), c.final(), c.getAuthTag()]))};
}
// The schedule is locked with a new key every time, and that key is locked once per person.
export function pack(keys, data) {
  const text = JSON.stringify(data), inner = crypto.randomBytes(16);
  const box = shut(inner, Buffer.from(text.padEnd(Math.ceil(text.length / 8192) * 8192))); // hides how many bookings there are
  box.keys = keys.map(k => shut(un(k), inner));
  return box;
}
export function unpack(keys, box) {
  for (const k of keys) for (const w of box.keys) {
    let inner;
    try { inner = open(un(k), w); } catch { continue; }
    return JSON.parse(open(inner, box).toString('utf8'));
  }
  return null;
}

const HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
export function goodPhone(s, test) {
  try {
    const u = new URL(s.endpoint);
    return un(s.keys.p256dh).length === 65 && un(s.keys.auth).length === 16 && (test || (u.protocol === 'https:' && !u.port && HOSTS.test(u.hostname)));
  } catch { return false; }
}
export const newSigner = () => crypto.generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey.export({format: 'jwk'});
export const pub = jwk => Buffer.concat([Buffer.from([4]), un(jwk.x), un(jwk.y)]);
// Message encryption: RFC 8291 and RFC 8188. Only the phone can read it.
export function seal(sub, text) {
  const e = crypto.createECDH('prime256v1'), mine = e.generateKeys(), theirs = un(sub.keys.p256dh), salt = crypto.randomBytes(16);
  const hk = (ikm, s, i, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, i, n));
  const ikm = hk(e.computeSecret(theirs), un(sub.keys.auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, mine]), 32);
  const c = crypto.createCipheriv('aes-128-gcm', hk(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hk(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([mine.length]), mine, c.update(Buffer.from(text)), c.update(Buffer.from([2])), c.final(), c.getAuthTag()]);
}
export async function sign(jwk, endpoint, site, now = Date.now()) {
  const part = o => b64(JSON.stringify(o)), body = part({typ: 'JWT', alg: 'ES256'}) + '.' + part({aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 43200, sub: site});
  const {kty, crv, x, y, d} = jwk, key = await globalThis.crypto.subtle.importKey('jwk', {kty, crv, x, y, d}, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign']);
  const sig = await globalThis.crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, key, Buffer.from(body));
  return `vapid t=${body}.${b64(sig)}, k=${b64(pub(jwk))}`;
}
