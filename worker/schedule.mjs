// Works out the cleaning list from the booking calendars. No network and no storage, so it is easy to test.
export const UNITS = [1, 2, 10];
export class Skip extends Error {} // a bad read: keep the last good list and try again next time

export function stays(ics) {
  if (!ics.includes('BEGIN:VCALENDAR') || !ics.includes('END:VCALENDAR')) throw new Skip('calendar read was cut off');
  const day = (e, name) => (e.match(new RegExp(`^${name}[^:\\r\\n]*:(\\d{4})(\\d\\d)(\\d\\d)`, 'm')) || []).slice(1).join('-');
  return ics.replace(/\r?\n[ \t]/g, '').split('BEGIN:VEVENT').slice(1).filter(e => /^SUMMARY[^:\r\n]*:\s*Reserved/mi.test(e))
    .map(e => [day(e, 'DTSTART'), day(e, 'DTEND')]).filter(s => s[0] && s[1]).sort();
}

export function local(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: 'America/Denver', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit'}).formatToParts(new Date(now)).map(x => [x.type, x.value]));
  const today = `${p.year}-${p.month}-${p.day}`;
  return {today, hour: +p.hour, tomorrow: new Date(Date.parse(today + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10)};
}

// prev: the last list. feeds: one list of [checkin, checkout] per unit. told: [{unit, from}] early exits the owner reported.
export function merge(prev, feeds, now, told = []) {
  const {today, hour, tomorrow} = local(now), at = Math.floor(now / 1000), cleans = [], note = [];
  let removed = prev.removed.filter(r => r.out >= today);
  // Guests who left early: {unit, from, was, out}. Kept until the old checkout day passes, in case the calendar lags.
  const early = (prev.early || []).filter(e => e.was >= today);
  const leftEarly = (unit, from, was) => {
    if (early.some(e => e.unit === unit && e.from === from)) return;
    early.push({unit, from, was, out: hour < 18 ? today : tomorrow, at});
    note.push({kind: 'early', unit, out: was});
  };
  UNITS.forEach((unit, i) => {
    const mine = prev.cleans.filter(c => c.unit === unit && c.out >= today);
    if (!feeds[i].length && mine.length > 1) throw new Skip('a calendar came back empty');
    for (const t of told) if (t.unit === unit) {
      const s = feeds[i].find(s => s[0] === t.from && s[0] < today && s[1] > today);
      if (s) leftEarly(unit, ...s);
    }
    // A stay under way that got shorter or vanished means the guest is gone and the unit needs a clean.
    for (const c of mine) if (!c.early && c.from && c.from < today && c.out > today) {
      const s = feeds[i].find(x => x[0] === c.from);
      if (!s || s[1] <= today) leftEarly(unit, c.from, c.out);
    }
    const gone = early.filter(e => e.unit === unit), live = feeds[i].filter(s => !gone.some(e => e.from === s[0]));
    for (const e of gone) if (e.out >= today && !live.some(s => s[1] === e.out)) cleans.push({unit, from: e.from, out: e.out, arrive: live.some(s => s[0] === e.out), at: e.at, early: true});
    for (const [from, out] of live) {
      if (out < today) continue;
      const was = mine.find(c => c.out === out && !c.early);
      if (!was && out === today && hour >= 15) continue;
      if (!was) { note.push({kind: 'new', unit, out}); removed = removed.filter(r => r.unit !== unit || r.out !== out); }
      cleans.push({unit, from, out, arrive: live.some(s => s[0] === out), at: was ? was.at || 0 : at});
    }
    for (const c of mine) if (!c.early && !cleans.some(n => n.unit === unit && n.out === c.out) && !gone.some(e => e.was === c.out)) {
      if (c.out === today) cleans.push(c); // never drop today's cleaning
      else { removed.push({unit, out: c.out, at}); note.push({kind: 'gone', unit, out: c.out}); }
    }
  });
  cleans.sort((a, b) => a.out < b.out ? -1 : a.out > b.out ? 1 : a.unit - b.unit);

  let alert = null;
  if (note.length) {
    const say = o => o === today ? 'today' : new Date(o + 'T12:00:00Z').toLocaleDateString('en-US', {timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric'});
    const body = note.map(n => {
      if (n.kind !== 'early') return `${n.kind === 'new' ? 'New cleaning' : 'Canceled'}: Unit ${n.unit}, ${say(n.out)}.`;
      const e = early.find(x => x.unit === n.unit && x.was === n.out);
      return `Clean Unit ${n.unit} ${say(e.out)}, not ${say(n.out)}. The guest left early.`;
    }).join('\n');
    const left = note.some(n => n.kind === 'early');
    alert = {title: left ? 'A guest left early' : 'Cleaning schedule changed', body, soon: left || note.some(n => n.out <= tomorrow)};
  }
  return {cleans, removed, early, alert};
}
