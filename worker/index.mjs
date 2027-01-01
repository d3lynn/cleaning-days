// The updater. Cloudflare runs it every 15 minutes: it reads the booking calendars, keeps the list and alerts phones.
//   GET  /data     the schedule, encrypted. Only a personal link opens it.
//   POST /alerts   a phone asking for alerts, encrypted with that person's key.
//   GET  /health   is it running? Says nothing about units, dates or people.
import {DurableObject} from 'cloudflare:workers';
import {Buffer} from 'node:buffer';
import {UNITS, Skip, stays, merge} from './schedule.mjs';
import {b64, un, idOf, vaultKey, open, pack, unpack, goodPhone, newSigner, pub, seal, sign} from './lock.mjs';
const wait = ms => new Promise(ok => setTimeout(ok, ms));

export default {
  async scheduled(_, env) { await home(env).tick(); },
  async fetch(req, env) {
    const path = new URL(req.url).pathname, origin = new URL(env.SITE).origin;
    const head = {'access-control-allow-origin': origin, vary: 'origin', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-type': 'application/json'};
    const say = (status, body) => new Response(JSON.stringify(body), {status, headers: head});
    if (req.method === 'GET' && path === '/data') {
      const box = await home(env).data();
      return box ? new Response(box, {headers: head}) : say(503, {ok: false});
    }
    if (req.method === 'GET' && path === '/health') { const h = await home(env).health(); return say(h.ok ? 200 : 503, h); }
    if (req.method === 'POST' && path === '/alerts') {
      if (req.headers.get('origin') !== origin || +(req.headers.get('content-length') || 1e9) > 4096) return say(403, {ok: false});
      const ok = await home(env).join(await req.text());
      return say(ok ? 200 : 403, {ok});
    }
    return say(404, {ok: false});
  },
};
const home = env => env.HOME.get(env.HOME.idFromName('main'));

export class Schedule extends DurableObject {
  cfg() {
    try {
      const c = JSON.parse(Buffer.from(this.env.CLEANING_CONFIG.trim(), 'base64').toString('utf8'));
      if (c.topic && UNITS.every(u => c.feeds[u]) && c.keys.length && c.keys.every(k => /^[\w-]{22}$/.test(k))) return c;
    } catch {}
    return null;
  }
  get(k) { return this.ctx.storage.get(k); }
  put(k, v) { return this.ctx.storage.put(k, v); }
  async data() { return await this.get('box') || null; }
  async health() {
    if (!this.cfg()) return {ok: false, why: this.env.CLEANING_CONFIG ? 'CLEANING_CONFIG is not right' : 'CLEANING_CONFIG is missing'};
    if (!await this.get('list')) await this.tick(); // first visit after setup
    const list = await this.get('list'), minutes = list ? Math.floor((Date.now() - Date.parse(list.checked)) / 6e4) : null;
    return {ok: minutes !== null && minutes < 60, minutes, why: await this.get('why') || ''};
  }

  // One run at a time. A second caller waits for the first one.
  tick() { return this.running ||= this.run().finally(() => { this.running = null; }); }
  async run() {
    const cfg = this.cfg();
    if (!cfg) return;
    try {
      const people = await this.people(cfg), prev = await this.get('list') || await this.seed(cfg, people.keys);
      const all = () => Promise.all(UNITS.map(u => this.feed(cfg.feeds[u])));
      const feeds = await all();
      await wait(+this.env.WAIT || 15000);
      if (JSON.stringify(feeds) !== JSON.stringify(await all())) throw new Skip('two reads disagreed');
      const {alert, ...next} = merge(prev, feeds, Date.now(), people.early), queue = await this.get('queue') || [];
      if (alert) queue.push({at: Date.now(), ...alert});
      await this.ctx.storage.put({list: {who: prev.who, checked: new Date().toISOString(), ...next}, queue, why: ''});
      await this.publish(cfg, people.keys);
      await this.flush(people.keys);
    } catch (e) {
      const why = e instanceof Skip ? e.message : 'unexpected problem';
      console.warn(why, e instanceof Skip ? '' : e.name);
      await this.put('why', why);
    }
  }
  async load(url, type) {
    for (let n = 0; ; n++) {
      let status = 'no answer';
      try {
        const res = await fetch(url, {headers: {'user-agent': 'Mozilla/5.0 (calendar sync)', accept: type}, signal: AbortSignal.timeout(20000)});
        if (res.ok) return await res.text();
        status = res.status;
      } catch {}
      if (n > 1) throw new Skip(`${type === 'text/calendar' ? 'calendar' : 'site'} read failed (${status})`);
      await wait((+this.env.WAIT || 4000) * (n + 1));
    }
  }
  async feed(url) { return stays(await this.load(url, 'text/calendar')); }
  // People added or removed after setup, and early exits the owner reported, sit in an encrypted file beside the app.
  async people(cfg) {
    let extra;
    try { extra = JSON.parse(open(vaultKey(cfg), JSON.parse(await this.load(this.env.SITE + 'people.json?t=' + Date.now(), 'application/json')))); await this.put('people', extra); }
    catch { extra = await this.get('people'); }
    if (!extra) throw new Skip('could not read the list of people');
    return {keys: [...new Set([...cfg.keys, ...extra.add])].filter(k => !extra.drop.includes(k)), early: extra.early || []};
  }
  // The first run picks up where the old updater left off, so nothing shows as new by mistake.
  async seed(_, keys) {
    const old = unpack(keys, JSON.parse(await this.load(this.env.SITE + 'data.json?t=' + Date.now(), 'application/json')));
    if (!old) throw new Skip('could not open the old list');
    return {who: old.who, cleans: old.cleans, removed: old.removed, early: old.early || []};
  }
  async signer() {
    let jwk = await this.get('signer');
    if (!jwk) await this.put('signer', jwk = newSigner());
    return jwk;
  }
  async publish(_, keys) {
    const subs = await this.get('subs') || [], list = await this.get('list');
    await this.put('box', JSON.stringify(pack(keys, {...list, staleHours: 2, src: 'airbnb', push: {key: b64(pub(await this.signer())), on: subs.map(s => idOf(s.endpoint)).sort()}})));
  }

  async join(text) {
    const cfg = this.cfg();
    if (!cfg || !await this.get('list')) return false;
    const {keys} = await this.people(cfg).catch(() => ({keys: []}));
    for (const k of keys) {
      let s;
      try { s = JSON.parse(open(un(k), JSON.parse(text)).toString('utf8')); } catch { continue; }
      if (!goodPhone(s, this.env.TEST === '1')) return false;
      const subs = await this.get('subs') || [];
      if (subs.some(x => x.endpoint === s.endpoint)) { await this.publish(cfg, keys); return true; }
      if (subs.length >= 20) return false;
      const phone = {endpoint: s.endpoint, keys: {p256dh: s.keys.p256dh, auth: s.keys.auth}, who: idOf(k)};
      await this.put('subs', [...subs, phone]);
      await this.publish(cfg, keys);
      await this.send(phone, {title: 'Alerts are on', body: 'You’ll get a message here when the cleaning schedule changes.', soon: true});
      return true;
    }
    return false;
  }
  // Each alert stays in the queue until every phone has it, for up to 12 hours.
  async flush(keys) {
    const ids = keys.map(idOf), before = await this.get('subs') || [], dead = new Set(before.filter(s => !ids.includes(s.who)).map(s => s.endpoint)), left = [];
    for (const m of await this.get('queue') || []) {
      if (Date.now() - m.at > 432e5) continue;
      const got = new Set(m.got || []);
      for (const s of before) {
        const id = idOf(s.endpoint);
        if (dead.has(s.endpoint) || got.has(id)) continue;
        const r = await this.send(s, {title: m.title, body: m.body, soon: m.soon});
        if (r === 'gone') dead.add(s.endpoint); else if (r === 'ok') got.add(id);
      }
      if (before.some(s => !dead.has(s.endpoint) && !got.has(idOf(s.endpoint)))) left.push({...m, got: [...got]});
    }
    await this.put('queue', left);
    if (dead.size) await this.put('subs', (await this.get('subs')).filter(s => !dead.has(s.endpoint)));
  }
  async send(sub, msg) {
    try {
      const res = await fetch(sub.endpoint, {method: 'POST', body: seal(sub, JSON.stringify(msg)), signal: AbortSignal.timeout(15000), headers: {
        authorization: await sign(await this.signer(), sub.endpoint, this.env.SITE), 'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream', ttl: '86400', urgency: msg.soon ? 'high' : 'normal'}});
      if (res.ok) return 'ok';
      if (res.status === 404 || res.status === 410) return 'gone';
      console.warn('alert refused', res.status);
    } catch { console.warn('alert failed'); }
    return 'retry';
  }
}
