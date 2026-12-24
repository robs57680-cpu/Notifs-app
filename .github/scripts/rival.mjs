/* Rivalité (2026-12-24, demandé par Robin) : calculs purs, sans Firebase (testés à part).
   Mêmes règles que l'appli (rvlRank dans index.html) ; cahier des charges : BoxScore-rivalite-cahier-des-charges.md */
const day = dt => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(dt).map(x => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}`; };
const add = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
export const mondayOf = ymd => add(ymd, -((new Date(ymd + 'T00:00:00Z').getUTCDay() + 6) % 7));
const r1 = n => Math.round(n * 10) / 10;

/* points de la semaine : total publié par l'appli, sinon (appli pas à jour) estimation : meilleure séance de chaque jour, sans boosters, + points des défis sportifs */
export function pointsOf(lg, mon) {
  const c = (lg && lg.chp) || {}, v = c[mon + ':rv'];
  if (typeof v === 'number' && v >= 0) return r1(v);
  const end = add(mon, 7), best = {};
  for (const e of Object.values((lg && lg.entries) || {})) {
    if (!e || !e.at || isNaN(new Date(e.at))) continue;
    const d = day(new Date(e.at)); if (d < mon || d >= end) continue;
    let p = Number(e.pts) || 0; if (e.b5) p -= 5; if (e.x2) p /= 2;
    best[d] = Math.max(best[d] || 0, p);
  }
  let t = Object.values(best).reduce((a, x) => a + x, 0); const seen = new Set();
  for (const [k, n] of Object.entries(c)) { const m = k.match(/^(\d{4}-\d\d-\d\d):dp\.(\w+)$/); if (m && m[1] >= mon && m[1] < end && !seen.has(m[2])) { seen.add(m[2]); t += Math.min(5, Number(n) || 0); } }
  for (const x of Object.values((lg && lg.redos) || {})) if (x && typeof x.on === 'string' && x.on >= mon && x.on < end) t += 1; /* REDO : au moins 1 point */
  return r1(t);
}
const fullOf = (lg, mon) => {
  if (Number(((lg && lg.chp) || {})[mon + ':rvf']) > 0) return true;
  const end = add(mon, 7);
  return Object.values((lg && lg.entries) || {}).some(e => { if (!e || !e.at || e.metconOnly || e.noMetcon || e.sw || isNaN(new Date(e.at))) return false; const d = day(new Date(e.at)); return d >= mon && d < end; });
};
/* moyenne sur 4 semaines : publiée par l'appli (avec les coefficients de la semaine à venir), sinon calculée */
export function avgOf(lg, mon) {
  const v = Number(((lg && lg.chp) || {})['rv:avg']);
  return v > 0 ? v : r1([1, 2, 3, 4].reduce((a, i) => a + pointsOf(lg, add(mon, -7 * i)), 0) / 4);
}
/* classement d'un duel : logs = Map uid → fiche */
export const rankOf = (m, logs, mon) => m.map(u => ({ u, p: pointsOf(logs.get(u), mon) })).sort((a, b) => b.p - a.p);
/* résultat figé d'une semaine */
export function freeze(doc, logs, mon) {
  const res = {}, ok = {};
  for (const x of Object.values(doc.g || {})) for (const u of x.m) { res[u] = pointsOf(logs[u], mon); if (fullOf(logs[u], mon)) ok[u] = true; }
  return { res, ok };
}
/* duels de la semaine : athlètes avec au moins 1 séance ou 1 REDO dans les 14 derniers jours, rangés par moyenne, associés à leur voisin ; un trio si nombre impair.
   À niveau équivalent (écart ajouté ≤ 10 points ou 25 % de la moyenne), on évite le rival de la semaine passée. */
export function makeGroups(logs, mon, now, prev) {
  const lim = new Date(now.getTime() - 14 * 864e5).toISOString();
  const L = Object.entries(logs).filter(([, l]) => l && l.pseudo && !(Number((l.chp || {})['rv:off']) > 0)
    && Object.entries(l.entries || {}).some(([d, e]) => e && e.at && e.at >= lim && d !== '2000-01-03' || Object.values(l.redos || {}).some(x => x && typeof x.on === 'string' && x.on >= lim.slice(0, 10))))
    .map(([u, l]) => ({ u, a: avgOf(l, mon) })).sort((x, y) => y.a - x.a || (x.u < y.u ? -1 : 1));
  const avg = Object.fromEntries(L.map(x => [x.u, x.a])), n = L.length;
  if (n < 2) return { g: {}, avg };
  const met = new Set(); for (const x of Object.values((prev && prev.g) || {})) for (const a of x.m) for (const b of x.m) if (a !== b) met.add(a + '|' + b);
  /* meilleur découpage de la liste triée en blocs de 2, 3 (un seul, si impair) ou 4 voisins (deux duels croisés) */
  const pair = (a, b) => { const d = Math.abs(a.a - b.a); return d + (met.has(a.u + '|' + b.u) ? Math.max(10, .25 * Math.max(a.a, b.a)) : 0); };
  const memo = new Map();
  const best = (i, odd) => {
    if (i === n) return odd ? null : { c: 0, g: [] };
    const k = i + '|' + odd; if (memo.has(k)) return memo.get(k);
    let o = null; const tryIt = (len, gs, c, od) => { if (i + len > n) return; const r = best(i + len, od); if (r && (!o || c + r.c < o.c)) o = { c: c + r.c, g: [...gs, ...r.g] }; };
    const [a, b, c, d] = [L[i], L[i + 1], L[i + 2], L[i + 3]];
    if (b) tryIt(2, [[a, b]], pair(a, b), odd);
    if (odd && c) tryIt(3, [[a, b, c]], a.a - c.a, false);
    if (d) { tryIt(4, [[a, c], [b, d]], pair(a, c) + pair(b, d), odd); tryIt(4, [[a, d], [b, c]], pair(a, d) + pair(b, c), odd); }
    memo.set(k, o); return o;
  };
  const r = best(0, n % 2 === 1);
  return { g: Object.fromEntries(r.g.map((m, i) => ['d' + (i + 1), { m: m.map(x => x.u) }])), avg };
}
