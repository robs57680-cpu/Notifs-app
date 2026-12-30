/* Envoie les notifications push de Box Score, aux navigateurs (Web Push) et aux applis iPhone / Android (Firebase Cloud Messaging) : message du coach, réaction reçue,
   séance validée par un autre athlète (avec ses points, au plus une notification par heure, séances regroupées), défis des pas (rappels à 12 h et 20 h, classements figés, podium prévenu),
   rappel du mercredi à 18 h pour ceux qui n'ont fait aucune séance de la semaine, résumé de la semaine — à tous les abonnés, coach compris — et, pour le coach seulement, nouvelle inscription.
   2026-12-08 : message de bienvenue du coach écrit dans la conversation privée (dm) de chaque athlète qui n'a encore validé aucune séance (une seule fois).
   2026-12-08 : supprimés à la demande de Robin — « nouvelle séance publiée », rappel du bonus quotidien de 16 h, nouvel abonnement payant (Stripe abandonné).
   2026-12-13 : défi par lien (parrainage) — le parrain est prévenu quand quelqu'un relève son défi (et s'il l'a dépassé), puis quand son filleul
   a fait sa 3e séance (50 coins de parrainage à récupérer dans l'appli). Les comptes anonymes de la page défi ne comptent pas comme des inscrits.
   Lancé toutes les 15 minutes par .github/workflows/notify.yml. L'état (dernier passage, notifications déjà envoyées)
   est gardé dans Firestore : config/pushState. Il est enregistré AVANT l'envoi : en cas de plantage pendant l'envoi, mieux vaut une notification
   manquée que des doublons à chaque passage suivant. (Ce fichier remplace notify-weekly-recap.mjs : ne pas l'importer en plus.)
   2026-12-18 (demandé par Robin : moins de lectures Firebase) : les fiches logs ne sont plus toutes relues à chaque passage.
   - D'habitude : seulement les fiches modifiées depuis le passage précédent (champ upd, écrit par l'appli 2026-12-18.2 ou plus récente).
   - Lecture complète de secours une fois par jour, au 1er passage après 18 h (heure de Paris) ; elle sert aussi au rappel du mercredi.
   - Tant que des athlètes enregistrent des séances avec une ancienne appli (fiche sans upd, séance de moins de 3 jours : « legacy »),
     la lecture complète a lieu aussi toutes les heures, pour que leurs séances soient quand même annoncées.
   - Les pseudos sont gardés dans pushState.ps, les séances en attente de l'envoi horaire dans pushState.sessPend,
     les filleuls déjà vérifiés (3 séances) dans pushState.rfSeen ; activity n'est lue qu'aux heures des défis des pas ;
   wods : seulement les séances nommées dans les notifications.
   2026-12-24 (demandé par Robin) : RIVALITÉ — duels de la semaine, résultat figé et notifications (voir rival.mjs). */
import admin from 'firebase-admin';
import webpush from 'web-push';
import { makeGroups, freeze, rankOf, mondayOf as rvMonday } from './rival.mjs';

const need = n => { const v = process.env[n]; if (!v) { console.error('Secret manquant : ' + n); process.exit(1); } return v; };
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(need('FIREBASE_SERVICE_ACCOUNT'))) });
webpush.setVapidDetails(need('VAPID_SUBJECT'), need('VAPID_PUBLIC_KEY'), need('VAPID_PRIVATE_KEY'));
const db = admin.firestore();

const OVERLAP_MS = 15 * 60 * 1000; /* marge pour l'horloge des téléphones ; les doublons sont évités par la liste « sent » */
const KEEP = 400;
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const now = new Date();
const stRef = db.doc('config/pushState');
const st = await stRef.get();
if (!st.exists) {
  await stRef.set({ lastRun: now.toISOString(), sent: [] });
  console.log('Première exécution : état initialisé, aucune notification envoyée.');
  process.exit(0);
}
const { lastRun, sent = [], sessLast, welcomed = [], opened = [], logsSince, lastFull, fullDay, legacy = false, ps = {}, sessPend = [], rfSeen = [], rv: rvState = {} } = st.data();
const since = new Date(new Date(lastRun).getTime() - OVERLAP_MS).toISOString();
const done = new Set(sent);
const parisParts = dt => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  .formatToParts(dt).map(x => [x.type, x.value]));
const pNow = parisParts(now), todayP = `${pNow.year}-${pNow.month}-${pNow.day}`, hourP = Number(pNow.hour);

/* ---------- fiches logs : complètes ou seulement les modifiées (2026-12-18) ---------- */
const FULL_HOUR = 18, LEGACY_EVERY_MS = 55 * 60 * 1000;
let full = !logsSince || !lastFull || (hourP >= FULL_HOUR && fullDay !== todayP)
  || (legacy && now.getTime() - new Date(lastFull).getTime() >= LEGACY_EVERY_MS);
/* rivalité : config/features.rival = 'coach' (test : seul le coach est prévenu) ou 'on'. Les duels de la semaine (rival/{lundi}) sont créés le lundi
   au 1er passage après 4 h (le temps que les téléphones envoient leurs derniers points), ou tout de suite si la rivalité vient d'être activée. */
const RV_HOUR = 4, rvMon = rvMonday(todayP);
let rvMode = 'off', rvDoc = null, rvMake = false;
try {
  const f = await db.doc('config/features').get();
  rvMode = (f.exists && f.data().rival) || 'off';
  if (rvMode === 'coach' || rvMode === 'on') {
    const d = await db.doc('rival/' + rvMon).get();
    rvDoc = d.exists ? d.data() : null;
    rvMake = !rvDoc && (todayP !== rvMon || hourP >= RV_HOUR);
    if (rvMake) full = true;
  } else rvMode = 'off';
} catch (e) { rvMode = 'off'; console.error('Rivalité illisible : ' + (e.message || e)); }
let logDocs;
if (!full) {
  try {
    const updSince = new Date(new Date(logsSince).getTime() - OVERLAP_MS).toISOString();
    logDocs = (await db.collection('logs').where('upd', '>', updSince).get()).docs;
  } catch (e) { console.error('Lecture des fiches modifiées impossible, lecture complète : ' + (e.message || e)); full = true; }
}
if (full) logDocs = (await db.collection('logs').get()).docs;
/* séances d'une ancienne appli (sans upd) : vues seulement par les lectures complètes → on les relit toutes les heures tant qu'il y en a */
const legacyNext = full
  ? logDocs.some(d => { const l = d.data(); return !l.upd && Object.values(l.entries || {}).some(e => e && e.at && now.getTime() - Date.parse(e.at) < 3 * 864e5); })
  : legacy;
console.log(`Fiches lues : ${logDocs.length} (${full ? 'lecture complète' : 'modifiées seulement'})${legacyNext ? ' · anciennes applis encore actives : lecture complète toutes les heures' : ''}`);
/* séances cherchées depuis : le dernier passage (fiches modifiées) ou la lecture complète précédente (séances des anciennes applis) */
const scanSince = full && lastFull && logsSince
  ? new Date(Math.min(new Date(lastFull).getTime(), new Date(lastRun).getTime()) - OVERLAP_MS).toISOString() : since;

const [rSnap, aSnap] = await Promise.all([
  db.collection('reactions').where('at', '>', since).get(),
  db.doc('config/announcement').get()
]);
/* 2026-12-14 (demandé par Robin) : message privé d'un athlète → notification au coach. En-tête dm/{uid} : lastFrom 'ath', lastAt récent,
   pas encore lu par le coach (coachSeen < lastAt). Une notification par conversation et par message (clé uid + lastAt). */
let newDm = [];
try {
  const dSnap = await db.collection('dm').where('lastAt', '>', since).get();
  newDm = dSnap.docs.map(d => ({ ...d.data(), id: d.id }))
    .filter(x => x.lastFrom === 'ath' && x.lastAt && !(x.coachSeen && x.coachSeen >= x.lastAt))
    .map(x => ({ uid: x.uid || x.id, pseudo: x.pseudo, text: x.lastText, key: 'dm:' + (x.uid || x.id) + ':' + x.lastAt }))
    .filter(x => !done.has(x.key));
} catch (e) { console.error('Messages privés illisibles : ' + (e.message || e)); }
const newRx = rSnap.docs.map(d => ({ ...d.data(), id: d.id, key: 'r:' + d.id + ':' + d.data().at })).filter(x => !done.has(x.key) && x.to && x.from !== x.to);
/* séances validées par les athlètes (apparues dans le fil) : logs/{uid}.entries[date].at. Une séance n'est notifiée qu'une fois (clé uid + date),
   même si l'athlète la modifie ensuite. Les REDO ne sont pas dans entries. Points : entries[date].pts, enregistrés par l'appli à la saisie (2026-12-08.1).
   2026-12-08 : au plus UNE notification de séances validées par heure (sessLast = dernier envoi) ; entre deux envois, les séances s'accumulent
   et partent regroupées au premier passage où l'heure est écoulée (on les cherche depuis le dernier envoi, pas depuis le dernier passage). */
const SESS_GAP_MS = 60 * 60 * 1000;
const sessReady = !sessLast || now.getTime() - new Date(sessLast).getTime() >= SESS_GAP_MS - 60 * 1000;
/* 2026-12-18 : les fiches ne sont plus relues en entier → les séances trouvées entre deux envois sont gardées dans pushState.sessPend */
const pend = new Map(sessPend.filter(x => x && x.key && !done.has(x.key)).map(x => [x.key, x]));
for (const d of logDocs) {
  const lg = d.data(), entries = lg.entries || {};
  for (const [date, e] of Object.entries(entries)) {
    if (!e || !e.at || e.at <= scanSince) continue;
    const key = 's:' + d.id + ':' + date;
    const pts = Number(e.pts);
    if (!done.has(key)) pend.set(key, { uid: d.id, pseudo: lg.pseudo || '', date, key, pts: Number.isFinite(pts) && pts > 0 ? pts : null });
  }
}
const newSess = sessReady ? [...pend.values()] : [];
const sessPendNext = sessReady ? [] : [...pend.values()].slice(-200);
/* message du coach : document unique config/announcement. Notifié une seule fois par id, seulement si le coach a laissé « notify:true »
   (une simple correction du message est enregistrée avec notify:false), si le message est actif et publié depuis moins de 24 h. */
const ANN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ann = aSnap.exists ? aSnap.data() : null;
const newAnn = (ann && ann.id && ann.active !== false && ann.notify === true && String(ann.text || '').trim()
  && Date.now() - new Date(ann.at).getTime() < ANN_MAX_AGE_MS)
  ? [{ ...ann, key: 'a:' + ann.id }].filter(x => !done.has(x.key)) : [];
/* nouveaux comptes : liste des comptes Firebase Authentication créés depuis le dernier passage (une seule notification par compte, clé « u:uid »).
   Le nom affiché est le pseudo s'il existe déjà, sinon le nom du compte, sinon le début de l'adresse e-mail. Une erreur de droits ne bloque pas les autres notifications. */
/* pseudos : gardés d'un passage à l'autre (pushState.ps), refaits à neuf à chaque lecture complète */
const pseudoOf = full ? {} : { ...ps };
for (const d of logDocs) { const p = d.data().pseudo; if (typeof p === 'string' && p) pseudoOf[d.id] = p.slice(0, 30); }
const newUsers = [];
try {
  let token;
  do {
    const page = await admin.auth().listUsers(1000, token);
    for (const u of page.users) {
      const key = 'u:' + u.uid;
      if (done.has(key) || !u.metadata || !u.metadata.creationTime) continue;
      /* 2026-12-13 : compte anonyme de la page défi (pas encore de connexion Apple / Google / e-mail) : pas un inscrit. Une fois relié, il garde
         sa date de création (l'ouverture du lien, souvent plus de 15 min avant) : on prend donc les comptes reliés créés depuis moins de 3 jours. */
      if (!u.providerData || !u.providerData.length) continue;
      const cAt = new Date(u.metadata.creationTime).toISOString();
      if (cAt <= since && cAt <= new Date(now.getTime() - 3 * 864e5).toISOString()) continue;
      if (cAt <= since && !pseudoOf[u.uid]) continue; /* compte relié mais pas encore de pseudo : au passage suivant */
      newUsers.push({ uid: u.uid, key, name: pseudoOf[u.uid] || u.displayName || (u.email || '').split('@')[0] });
    }
    token = page.pageToken;
  } while (token);
} catch (e) {
  console.error('Liste des comptes impossible (droits du compte de service ?) : ' + (e.message || e));
}
/* résumé de la semaine : le lundi de 5 h à 12 h (heure de Paris), une seule fois par lundi (clé « m:AAAA-MM-JJ » = ce lundi),
   seulement si la semaine écoulée (lundi → dimanche) avait au moins une séance. Passé 12 h, on ne l'envoie plus (la bannière du Fil prend le relais dans l'appli). */
const RECAP_FROM_H = 5, RECAP_UNTIL_H = 12;
const addDays = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const newRecap = [];
try {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(now).map(x => [x.type, x.value]));
  const hour = Number(p.hour), monday = `${p.year}-${p.month}-${p.day}`, key = 'm:' + monday;
  if (p.weekday === 'Mon' && hour >= RECAP_FROM_H && hour < RECAP_UNTIL_H && !done.has(key)) {
    const FP = admin.firestore.FieldPath;
    const prev = await db.collection('wods').where(FP.documentId(), '>=', addDays(monday, -7)).where(FP.documentId(), '<=', addDays(monday, -1)).limit(1).get();
    if (!prev.empty) newRecap.push({ key, monday });
    else console.log('Résumé de la semaine : aucune séance la semaine passée, pas de notification.');
  }
} catch (e) {
  console.error('Résumé de la semaine impossible : ' + (e.message || e));
}
/* rappel du mercredi (2026-12-08) : le mercredi de 18 h à 20 h (heure de Paris), une seule fois (clé « wed:AAAA-MM-JJ »),
   aux athlètes (pas au coach) qui n'ont validé AUCUNE séance depuis lundi 0 h (date du 1er enregistrement e.at, heure de Paris),
   y compris ceux qui n'ont encore jamais fait de séance. */
const WED_FROM_H = 18, WED_UNTIL_H = 20;
const newWed = [];
try {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(now).map(x => [x.type, x.value]));
  const hour = Number(p.hour), today = `${p.year}-${p.month}-${p.day}`, key = 'wed:' + today;
  /* 2026-12-18 : seulement avec une lecture complète (celle de 18 h) : il faut toutes les fiches */
  if (full && p.weekday === 'Wed' && hour >= WED_FROM_H && hour < WED_UNTIL_H && !done.has(key)) {
    const monday = addDays(today, -2);
    const dayP = iso => { const t = new Date(iso); if (isNaN(t)) return ''; const q = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(t).map(x => [x.type, x.value])); return `${q.year}-${q.month}-${q.day}`; };
    const users = [];
    for (const d of logDocs) {
      const lg = d.data();
      if (!lg.pseudo) continue;
      const did = Object.values(lg.entries || {}).some(e => e && e.at && dayP(e.at) >= monday);
      if (!did) users.push(d.id);
    }
    newWed.push({ key, users });
  }
} catch (e) {
  console.error('Rappel du mercredi impossible : ' + (e.message || e));
}
/* message de bienvenue du coach (2026-12-08, demandé par Robin) : écrit UNE fois dans la conversation privée dm/{uid} (m/{id} + en-tête, comme dmSend
   côté coach, started:true pour que l'athlète puisse répondre), à chaque athlète qui a un pseudo, aucune séance validée et pas encore de conversation.
   Les uid déjà traités sont gardés dans pushState.welcomed (sans la limite KEEP) : ensuite, plus aucune lecture pour eux. */
const WELCOME_TEXT = "Salut et bienvenue dans la box ! 👋 Moi c'est Robin, le coach. Chaque semaine, je publie 3 séances (+ 1 bonus) à faire quand tu veux, en salle ou à la maison grâce à la version 🏠 sans matériel. "
  + "Commence par la séance 1 de la semaine, au niveau que l'appli te conseille, puis enregistre ton résultat pour entrer dans le classement. "
  + "Un doute sur un mouvement, une question ? Réponds-moi ici, je te réponds dès que possible. 💪";
const coachSnap0 = await db.doc('config/coach').get();
const coachUid0 = coachSnap0.exists ? coachSnap0.data().uid : null;
const welSet = new Set(welcomed);
const newWelcome = [];
try {
  const cand = logDocs.filter(d => d.id !== coachUid0 && !welSet.has(d.id) && d.data().pseudo
    && !Object.values(d.data().entries || {}).some(e => e && e.at)).map(d => d.id);
  for (let i = 0; i < cand.length; i += 100) {
    const part = cand.slice(i, i + 100);
    const heads = await db.getAll(...part.map(u => db.doc('dm/' + u)));
    heads.forEach((h, k) => { welSet.add(part[k]); if (!h.exists) newWelcome.push(part[k]); });
  }
} catch (e) {
  console.error('Message de bienvenue impossible : ' + (e.message || e));
}
/* 2026-12-30 (Robin) : conversation ouverte une fois aux ANCIENS athlètes (séances faites avant le message de bienvenue, jamais contactés), pour qu'ils puissent écrire au coach.
   OLD_DM = 'count' : écrit seulement le nombre de destinataires dans le journal · 'send' : envoie · '' : éteint.
   Seulement pendant une lecture complète (full), athlètes avec une séance dans les 28 derniers jours. Déjà traités : pushState.opened. */
const OLD_DM = 'send', OLD_MAX = 100; /* plus de 100 destinataires : rien n'est envoyé, seulement signalé dans le journal */
const OLD_TEXT = "Salut ! 👋 Tu peux maintenant m'écrire ici. Une question sur une séance, un mouvement ou l'appli ? Réponds à ce message, je te réponds dès que possible. 💪 Robin";
const openSet = new Set(opened);
const newOpen = [];
if (OLD_DM && full) try {
  const min = new Date(now.getTime() - 28 * 864e5).toISOString();
  const cand = logDocs.filter(d => d.id !== coachUid0 && !openSet.has(d.id) && !newWelcome.includes(d.id) && d.data().pseudo
    && Object.values(d.data().entries || {}).some(e => e && e.at && e.at >= min)).map(d => d.id);
  for (let i = 0; i < cand.length; i += 100) {
    const part = cand.slice(i, i + 100);
    const heads = await db.getAll(...part.map(u => db.doc('dm/' + u)));
    heads.forEach((h, k) => { if (h.exists && h.data().started) { if (OLD_DM === 'send') openSet.add(part[k]); } else newOpen.push(part[k]); });
  }
  console.log('Anciens athlètes sans conversation : ' + newOpen.length + (OLD_DM === 'send' ? ' (envoi)' : ' (compte seulement, rien envoyé)'));
  if (newOpen.length > OLD_MAX) { console.error('Trop de destinataires, aucun envoi.'); newOpen.length = 0; }
  if (OLD_DM === 'send') newOpen.forEach(u => openSet.add(u)); else newOpen.length = 0;
} catch (e) { newOpen.length = 0; console.error('Anciens athlètes : ' + (e.message || e)); }
/* ---------- DÉFI PAR LIEN (2026-12-13) ----------
   challenges/{code} = { uid (parrain), pseudo, name (metcon), t: { uid: { p (pseudo), over (passé devant le parrain), at } }, tAt } : écrit par la page web du défi.
   refs/{uid du filleul} = { by (parrain), code, date, at } : écrit à la création du compte sur la page du défi.
   - « X a relevé ton défi » (clé « df:code:uid ») ; « … et t'a dépassé » si over.
   - « X a fait sa 3e séance : +50 coins » (clé « rf3:uid ») quand le filleul a 3 séances enregistrées (l'appli verse les coins à l'ouverture). */
const newDefi = [], newRef3 = [];
const rfSet = new Set(rfSeen);
try {
  const chSnap = await db.collection('challenges').where('tAt', '>', since).get();
  for (const d of chSnap.docs) {
    const c = d.data();
    for (const [uid, x] of Object.entries(c.t || {})) {
      const key = 'df:' + d.id + ':' + uid;
      if (!x || done.has(key) || uid === c.uid || !c.uid || String(x.at || '') <= since) continue;
      newDefi.push({ key, to: c.uid, name: x.p || pseudoOf[uid] || 'Un athlète', over: !!x.over, metcon: c.name || 'ton metcon' });
    }
  }
  /* 2026-12-18 : plus de lecture de tous les refs. Seulement refs/{uid} des fiches lues qui ont au moins 3 séances et pas encore vérifiées
     (pushState.rfSeen : vérifiées une fois pour toutes, sauf filleul sans pseudo, revu au passage suivant). */
  const n3 = d => Object.values(d.data().entries || {}).filter(e => e && e.at).length >= 3;
  const cand3 = logDocs.filter(d => !rfSet.has(d.id) && n3(d)).map(d => d.id);
  for (let i = 0; i < cand3.length; i += 100) {
    const part = cand3.slice(i, i + 100);
    const snaps = await db.getAll(...part.map(u => db.doc('refs/' + u)));
    snaps.forEach((s, k) => {
      const id = part[k], key = 'rf3:' + id;
      if (!s.exists) { rfSet.add(id); return; }
      const r = s.data();
      if (!r.by || r.by === id || r.n3 || done.has(key)) { rfSet.add(id); return; } /* n3 : déjà prévenu (noté sur la fiche, la liste « sent » ne garde que les 400 dernières clés) */
      if (!pseudoOf[id]) return;
      rfSet.add(id);
      newRef3.push({ key, to: r.by, name: pseudoOf[id] });
    });
  }
} catch (e) {
  console.error('Défis par lien impossibles : ' + (e.message || e));
}
/* ---------- DÉFIS DES PAS (Top de la communauté) ----------
   activity/{uid} = { day, steps, at, noon (pas de 0 h à 13 h depuis l'appli 2026-12-18.1, de 0 h à 12 h avant), y: { day, steps } (total exact d'hier) }, écrit par l'appli.
   - 2026-12-18 (demandé par Robin : les gens travaillent jusqu'à midi) : défi « avant 13 h » (champ noon) et rappel à midi.
   - Rappels : 12 h → 12 h 59 « avant 13 h » (clé « sn:jour »), 20 h → 20 h 59 « journée » (clé « sd:jour »), aux comptes qui ont relié Santé.
   - Classement « avant 13 h » figé au 1er passage après 13 h ; « journée » figé à minuit (1er passage après 0 h, pas comptés jusqu'à 23 h 59).
     Le podium de la journée n'est prévenu qu'à partir de 8 h (pas de notification la nuit).
     Écrit dans config/stepsWin = { days: { 'AAAA-MM-JJ': { noon: [{uid, steps, spins}], day: [...] } } } (14 derniers jours).
     Les tours de roue (spins) viennent de config/challenges.steps = { on, noon: [1er, 2e, 3e], day: [...] } (1 / 0 / 0 par défaut).
   - Le podium reçoit une notification (clé « swn:jour:noon|day »). */
const SW_DEF = [1, 0, 0]; /* par défaut : 1 tour de roue au 1er seulement */
const swRem = [], swWin = [], swKeys = [];
let actRead = 0;
try {
  const [chSnap, winSnap] = await Promise.all([db.doc('config/challenges').get(), db.doc('config/stepsWin').get()]);
  const stc = (chSnap.exists && chSnap.data().steps) || {};
  const arr = a => [0, 1, 2].map(i => { const v = Math.round(Number((a || [])[i])); return Number.isFinite(v) && v >= 0 ? Math.min(10, v) : SW_DEF[i]; });
  /* actifs seulement quand le coach les a activés (Coach › Défis) ; aucun classement avant leur 1er jour (since) */
  const cfg = { on: stc.on === true, noon: arr(stc.noon), day: arr(stc.day), since: typeof stc.since === 'string' ? stc.since : todayP };
  if (cfg.on) {
    /* 2026-12-18 : activity n'est lue que si un classement est à figer ou un rappel à envoyer (quelques passages par jour, plus 96) */
    const W0 = winSnap.exists ? (winSnap.data().days || {}) : {};
    const yest0 = addDays(todayP, -1);
    const actNeeded = (hourP >= 13 && todayP >= cfg.since && !(W0[todayP] && W0[todayP].noon))
      || (yest0 >= cfg.since && !(W0[yest0] && W0[yest0].day))
      || (hourP === 12 && !done.has('sn:' + todayP)) || (hourP === 20 && !done.has('sd:' + todayP));
    const actDocs = actNeeded ? (await db.collection('activity').get()).docs : [];
    actRead = actDocs.length;
    const acts = actDocs.map(d => ({ uid: d.id, ...d.data() })).filter(a => pseudoOf[a.uid] && Number.isInteger(a.steps));
    const atP = a => { const t = new Date(a.at || ''); if (isNaN(t)) return null; const q = parisParts(t); return { day: `${q.year}-${q.month}-${q.day}`, hour: Number(q.hour) }; };
    const noonVal = (a, D) => { if (a.day !== D) return null; if (Number.isInteger(a.noon)) return a.noon; const t = atP(a); return t && t.day === D && t.hour < 13 ? a.steps : null; };
    const dayVal = (a, D) => (a.y && a.y.day === D && Number.isInteger(a.y.steps)) ? a.y.steps : a.day === D ? a.steps : null;
    const podium = (k, D) => acts.map(a => ({ uid: a.uid, steps: k === 'noon' ? noonVal(a, D) : dayVal(a, D), at: a.at || '' }))
      .filter(x => Number.isInteger(x.steps) && x.steps > 0)
      .sort((a, b) => b.steps - a.steps || (a.at < b.at ? -1 : 1))
      .slice(0, 3).map((x, i) => ({ uid: x.uid, steps: x.steps, spins: cfg[k][i] }));
    /* classements à figer */
    const W = winSnap.exists ? (winSnap.data().days || {}) : {};
    const todo = [];
    if (hourP >= 13 && todayP >= cfg.since && !(W[todayP] && W[todayP].noon)) todo.push(['noon', todayP]);
    const yest = addDays(todayP, -1);
    if (yest >= cfg.since && !(W[yest] && W[yest].day)) todo.push(['day', yest]);
    const days = {};
    for (const [d, o] of Object.entries(W)) if (d >= addDays(todayP, -14)) days[d] = o;
    if (todo.length) {
      for (const [k, D] of todo) {
        const l = podium(k, D);
        days[D] = { ...(days[D] || {}), [k]: l, [k + 'At']: now.toISOString() };
        console.log(`Défi des pas ${k === 'noon' ? 'avant 13 h' : 'journée'} du ${D} : ${l.map(x => (pseudoOf[x.uid] || '?') + ' ' + x.steps).join(', ') || 'personne'}`);
      }
      await db.doc('config/stepsWin').set({ days, at: now.toISOString() });
    }
    /* podium prévenu : avant 13 h dès que le classement est figé ; journée (figée à minuit) à partir de 8 h */
    const warn = [['noon', todayP, true], ['day', yest, hourP >= 8]];
    for (const [k, D, ok] of warn) {
      const l = days[D] && Array.isArray(days[D][k]) ? days[D][k] : null, key = 'swn:' + D + ':' + k;
      if (!ok || !l || done.has(key) || D < cfg.since) continue;
      swKeys.push(key); l.forEach((x, i) => { if (x.spins > 0) swWin.push({ ...x, rank: i + 1, k, D }); });
    }
    /* rappels */
    const remind = (k, key) => {
      if (done.has(key)) return;
      swKeys.push(key);
      const list = acts.filter(a => a.day === todayP).sort((a, b) => b.steps - a.steps);
      for (const a of acts) swRem.push({ uid: a.uid, k, rank: list.findIndex(x => x.uid === a.uid) + 1 });
    };
    if (hourP === 12) remind('noon', 'sn:' + todayP);
    if (hourP === 20) remind('day', 'sd:' + todayP);
  }
} catch (e) {
  console.error('Défis des pas impossibles : ' + (e.message || e));
}

/* ---------- RIVALITÉ (2026-12-24) ----------
   Points lus dans logs/{uid}.chp['lundi:rv'], publiés par l'appli de chaque athlète (le serveur ne sait pas calculer les points).
   Notifications (jamais à ceux qui ont coupé, chp['rv:mute'] ou chp['rv:off']) : nouveau rival le lundi à partir de 8 h ; rival passé devant (1 par jour) ;
   encouragement reçu ; dernier jour, le dimanche à 17 h. En test (« coach »), seul le coach les reçoit. */
const rvMsgs = [], rvNext = { mon: rvMon, lead: (rvState.mon === rvMon && rvState.lead) || {}, day: (rvState.mon === rvMon && rvState.day) || {} };
const RV_ENC = ['tu es sur la bonne voie !', 'continue comme ça !', 'ne lâche rien, la semaine n’est pas finie !', 'belle semaine, tu assures !', 'il reste du temps pour te surpasser !'];
if (rvMode !== 'off') try {
  const F = n => n.toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + (n >= 2 ? ' points' : ' point');
  const nm = u => cut(pseudoOf[u] || 'Un athlète', 24);
  if (rvMake && full) {
    const pm = addDays(rvMon, -7), pRef = db.doc('rival/' + pm), pSnap = await pRef.get(), prev = pSnap.exists ? pSnap.data() : null;
    const logs = Object.fromEntries(logDocs.map(d => [d.id, d.data()]));
    if (prev && !prev.res) await pRef.set(freeze(prev, logs, pm), { merge: true });
    const { g, avg } = makeGroups(logs, rvMon, now, prev);
    rvDoc = { at: now.toISOString(), g, avg };
    await db.doc('rival/' + rvMon).set(rvDoc);
    rvNext.lead = {}; rvNext.day = {};
    console.log('Rivalité, semaine du ' + rvMon + ' : ' + (Object.values(g).map(x => x.m.map(nm).join(' / ')).join(' · ') || 'pas assez d’athlètes'));
  }
  const G = Object.entries((rvDoc && rvDoc.g) || {}), seenL = new Map(logDocs.map(d => [d.id, d.data()]));
  const need = async uids => { /* fiches des membres pas lues à ce passage */
    const miss = [...new Set(uids)].filter(u => !seenL.has(u));
    for (let i = 0; i < miss.length; i += 100) (await db.getAll(...miss.slice(i, i + 100).map(u => db.doc('logs/' + u)))).forEach(x => seenL.set(x.id, x.exists ? x.data() : {}));
  };
  const chp = (u, k) => Number(((seenL.get(u) || {}).chp || {})[k]) || 0;
  const mute = u => chp(u, 'rv:mute') > 0 || chp(u, 'rv:off') > 0;
  const say = (uid, tag, title, body) => { if (!mute(uid)) rvMsgs.push({ uid, tag, title, body }); };
  /* nouveau rival : lundi 8 h → 12 h */
  const kNew = 'rvn:' + rvMon, kEnd = 'rvd:' + rvMon;
  if (todayP === rvMon && hourP >= 8 && hourP < 12 && G.length && !done.has(kNew)) {
    swKeys.push(kNew); await need(G.flatMap(([, x]) => x.m));
    for (const [, x] of G) for (const u of x.m) {
      const o = x.m.filter(v => v !== u);
      say(u, 'rival', '⚔️ Nouveau rival', o.length > 1 ? `Cette semaine, tu affrontes ${nm(o[0])} et ${nm(o[1])}. Que le meilleur gagne !` : `Cette semaine, tu affrontes ${nm(o[0])}. Que le meilleur gagne !`);
    }
  }
  /* dernier jour : dimanche 17 h → 20 h */
  if (todayP === addDays(rvMon, 6) && hourP >= 17 && hourP < 20 && G.length && !done.has(kEnd)) {
    swKeys.push(kEnd); await need(G.flatMap(([, x]) => x.m));
    for (const [, x] of G) {
      const r = rankOf(x.m, seenL, rvMon);
      for (const u of x.m) {
        if (rvNext.day[u] === todayP) continue;
        const me = r.find(y => y.u === u), top = r[0], sec = r.find(y => y.u !== u);
        rvNext.day[u] = todayP;
        say(u, 'rival', '⏳ Dernier jour du duel', me.p === sec.p ? `Égalité avec ${nm(sec.u)} ! Tu as jusqu'à minuit pour faire la différence.`
          : me.p === top.p ? `Tu mènes de ${F(Math.round((me.p - sec.p) * 10) / 10)} devant ${nm(sec.u)}. Tiens jusqu'à minuit !`
          : `Il te manque ${F(Math.round((top.p - me.p) * 10) / 10)} pour rattraper ${nm(top.u)}. Tu as jusqu'à minuit !`);
      }
    }
  }
  /* rival passé devant : seulement les duels dont une fiche vient de changer */
  const chg = new Set(logDocs.map(d => d.id)), moved = G.filter(([, x]) => x.m.some(u => chg.has(u)));
  if (moved.length) await need(moved.flatMap(([, x]) => x.m));
  for (const [id, x] of moved) {
    const r = rankOf(x.m, seenL, rvMon), old = rvNext.lead[id];
    if (!(r[0].p > 0) || (r[1] && r[1].p === r[0].p)) continue; /* égalité : personne n'est passé devant */
    rvNext.lead[id] = r[0].u;
    if (!old || old === r[0].u || rvNext.day[old] === todayP || hourP < 8) continue;
    rvNext.day[old] = todayP;
    const me = r.find(y => y.u === old), f = (seenL.get(r[0].u) || {}).sex === 'F';
    say(old, 'rival', '⚔️ Tu t\'es fait dépasser', `${f ? 'Ta rivale' : 'Ton rival'} ${nm(r[0].u)} t'est passé${f ? 'e' : ''} devant aujourd'hui (${F(Math.round((r[0].p - me.p) * 10) / 10)} d'avance). À toi de jouer !`);
  }
  /* encouragements reçus */
  const eSnap = await db.collection('rvenc').where('at', '>', since).get();
  const enc = eSnap.docs.map(d => ({ ...d.data(), key: 'rve:' + d.id })).filter(x => x.to && x.from && !x.seen && !done.has(x.key));
  if (enc.length) await need(enc.flatMap(x => [x.to, x.from]));
  for (const x of enc) {
    swKeys.push(x.key);
    say(x.to, 'rivalenc', '📣 Encouragement', `${(seenL.get(x.from) || {}).sex === 'F' ? 'Ta rivale' : 'Ton rival'}, ${nm(x.from)}, t'encourage, ${RV_ENC[x.m] || RV_ENC[0]}`);
  }
} catch (e) {
  console.error('Rivalité impossible : ' + (e.message || e));
}

if (actRead) console.log(`Activité (pas) lue : ${actRead} fiche(s)`);
console.log(`Nouveau message du coach : ${newAnn.length} · nouvelles réactions : ${newRx.length} · nouvelles séances validées : ${newSess.length}${sessReady ? '' : ' (attente : 1 envoi par heure)'} · nouveaux comptes : ${newUsers.length} · résumé de la semaine : ${newRecap.length} · rappel du mercredi : ${newWed.length ? newWed[0].users.length + ' compte(s)' : 'non'} · défis des pas : ${swRem.length} rappel(s), ${swWin.length} gagnant(s) · bienvenue : ${newWelcome.length} · défis relevés : ${newDefi.length} · parrainages (3 séances) : ${newRef3.length} · messages privés au coach : ${newDm.length}`);

const sessLastNext = newSess.length ? now.toISOString() : (sessLast || null);
const saveState = () => stRef.set({ lastRun: now.toISOString(), sent: [...sent, ...newAnn.map(x => x.key), ...newRx.map(x => x.key), ...newSess.map(x => x.key), ...newUsers.map(x => x.key), ...newRecap.map(x => x.key), ...newWed.map(x => x.key), ...newDefi.map(x => x.key), ...newRef3.map(x => x.key), ...newDm.map(x => x.key), ...swKeys].slice(-KEEP), sessLast: sessLastNext, welcomed: [...welSet].slice(-5000),
  /* 2026-12-18 : lectures allégées */
  logsSince: now.toISOString(), lastFull: full ? now.toISOString() : (lastFull || null), fullDay: full && hourP >= FULL_HOUR ? todayP : (fullDay || null),
  legacy: legacyNext, opened: [...openSet], ps: pseudoOf, sessPend: sessPendNext, rfSeen: [...rfSet].slice(-5000), rv: rvMode === 'off' ? rvState : rvNext });
if (!newWelcome.length && !newOpen.length && !newAnn.length && !newRx.length && !newSess.length && !newUsers.length && !newRecap.length && !newWed.length && !swRem.length && !swWin.length && !newDefi.length && !newRef3.length && !newDm.length && !rvMsgs.length) { await saveState(); process.exit(0); }

const subs = (await db.collection('pushSubs').get()).docs.map(d => ({ ...d.data(), id: d.id }));
const coach = await db.doc('config/coach').get();
const coachUid = coach.exists ? coach.data().uid : null;

/* 2026-12-18 : seulement les séances nommées dans les notifications (avant : toute la collection wods) */
const wodsOf = async dates => {
  const ids = [...new Set(dates.filter(d => typeof d === 'string' && d && !d.includes('/')))];
  if (!ids.length) return {};
  const snaps = await db.getAll(...ids.map(d => db.doc('wods/' + d)));
  return Object.fromEntries(snaps.filter(x => x.exists).map(x => [x.id, x.data()]));
};
const msgs = {};
const add = (uid, m) => (msgs[uid] = msgs[uid] || []).push(m);

if (newAnn.length) {
  const a = newAnn[0];
  for (const uid of new Set(subs.map(s => s.uid))) if (uid !== coachUid) add(uid, { tag: 'ann', title: cut(a.title, 60) || 'Message du coach', body: cut(a.text, 140), go: 'feed' });
}
/* résumé de la semaine : à tous les appareils abonnés, coach compris (texte à part pour lui) ; s'ouvre sur l'écran du résumé (?go=recap) */
if (newRecap.length) {
  for (const uid of new Set(subs.map(s => s.uid))) {
    add(uid, uid === coachUid
      ? { tag: 'recap', title: 'Résumé de la semaine', body: 'Le résumé de la semaine est prêt : découvre comment le classement a bougé.', go: 'recap' }
      : { tag: 'recap', title: 'Ta semaine', body: 'Ton résumé de la semaine est prêt : découvre comment le classement a bougé.', go: 'recap' });
  }
}
if (newRx.length) {
  const wods = await wodsOf(newRx.map(r => r.date));
  const by = {};
  newRx.forEach(r => (by[r.to] = by[r.to] || []).push(r));
  for (const [uid, l] of Object.entries(by)) {
    const body = l.length === 1
      ? `${cut(l[0].pseudo || 'Un athlète', 24)} a réagi ${l[0].emoji || ''} à ta séance « ${cut((wods[l[0].date] || {}).title || 'séance', 60)} »`
      : `${l.length} nouvelles réactions sur tes séances`;
    add(uid, { tag: 'reaction', body, go: 'feed' });
  }
}

if (newSess.length) {
  const wods = await wodsOf(newSess.map(x => x.date));
  for (const uid of new Set(subs.map(s => s.uid))) {
    const l = newSess.filter(x => x.uid !== uid); /* pas de notification pour sa propre séance */
    if (!l.length) continue;
    const names = [...new Set(l.map(x => cut(x.pseudo || 'Un athlète', 24)))];
    const fpts = n => n.toLocaleString('fr-FR', { maximumFractionDigits: 2 }) + (n >= 2 ? ' points' : ' point');
    const ptsOf = n => l.filter(x => cut(x.pseudo || 'Un athlète', 24) === n && x.pts).reduce((a, x) => a + x.pts, 0);
    const body = l.length === 1
      ? `${names[0]} a validé « ${cut((wods[l[0].date] || {}).title || 'sa séance', 60)} »${l[0].pts ? ` et a marqué ${fpts(l[0].pts)} sur la séance` : ''}`
      : names.length === 1 ? `${names[0]} a validé ${l.length} séances${ptsOf(names[0]) ? ` et a marqué ${fpts(ptsOf(names[0]))}` : ''}`
      : names.length === 2 ? `${names.map(n => n + (ptsOf(n) ? ` (${fpts(ptsOf(n))})` : '')).join(' et ')} ont validé leur séance`
      : `${names[0]}${ptsOf(names[0]) ? ` (${fpts(ptsOf(names[0]))})` : ''} et ${names.length - 1} autres ont validé leur séance`;
    add(uid, { tag: 'session', body, go: 'feed' });
  }
}

/* nouvelle inscription : notification pour le coach uniquement (pas pour son propre compte) */
const joined = newUsers.filter(x => x.uid !== coachUid);
if (joined.length && coachUid) {
  const names = [...new Set(joined.map(x => cut(x.name || '', 24)).filter(Boolean))];
  const body = joined.length === 1
    ? (names[0] ? `${names[0]} vient de s'inscrire.` : 'Un nouvel athlète vient de s\'inscrire.')
    : `${joined.length} nouveaux inscrits${names.length ? ' : ' + names.slice(0, 3).join(', ') + (names.length > 3 ? '…' : '') : ''}.`;
  add(coachUid, { tag: 'signup', title: joined.length === 1 ? 'Nouvel inscrit' : 'Nouveaux inscrits', body, go: 'feed' });
}

/* message privé d'un athlète : notification au coach, ouvre Messages › Privés (go 'msgs', appli 2026-12-14.2 ou plus récente) */
if (coachUid) for (const x of newDm) {
  if (x.uid === coachUid) continue;
  add(coachUid, { tag: 'dmc-' + String(x.uid).slice(0, 40), title: '💬 ' + (cut(x.pseudo, 30) || 'Un athlète') + ' t\'a écrit', body: cut(x.text, 140) || 'Nouveau message privé.', go: 'msgs' });
}

/* rappel du mercredi (seulement aux comptes qui ont un appareil abonné, jamais au coach) */
if (newWed.length) {
  const withDevice = new Set(subs.map(s => s.uid));
  for (const uid of newWed[0].users) {
    if (!withDevice.has(uid) || uid === coachUid) continue;
    add(uid, { tag: 'week', title: '💪 Les séances t\'attendent', body: 'Entraîne-toi cette semaine, les séances t\'attendent !', go: 'today' });
  }
}

/* message de bienvenue : notification à l'athlète s'il a déjà un appareil abonné */
{
  const withDevice = new Set(subs.map(s => s.uid));
  for (const uid of newWelcome) if (withDevice.has(uid)) add(uid, { tag: 'dm', title: '📩 Message du coach', body: 'Bienvenue dans la box ! Robin, le coach, t\'a écrit un message.', go: 'today' });
}

/* anciens athlètes : même notification que tout message du coach */
{
  const withDevice = new Set(subs.map(s => s.uid));
  for (const uid of newOpen) if (withDevice.has(uid)) add(uid, { tag: 'dm', title: '📩 Message du coach', body: 'Une question ? Tu peux maintenant écrire au coach.', go: 'msgs' });
}

/* défi par lien : le parrain est prévenu (s'il a un appareil abonné) */
{
  const withDevice = new Set(subs.map(s => s.uid));
  const byTo = {};
  newDefi.forEach(x => (byTo[x.to] = byTo[x.to] || []).push(x));
  for (const [uid, l] of Object.entries(byTo)) {
    if (!withDevice.has(uid)) continue;
    const ov = l.filter(x => x.over);
    const body = l.length === 1
      ? (l[0].over ? `${cut(l[0].name, 24)} a relevé ton défi sur « ${cut(l[0].metcon, 50)} » et t'a dépassé ! À toi de reprendre ta place.` : `${cut(l[0].name, 24)} a relevé ton défi sur « ${cut(l[0].metcon, 50)} ». Va voir le classement !`)
      : `${l.length} athlètes ont relevé tes défis${ov.length ? ` (${ov.length} t'${ov.length > 1 ? 'ont' : 'a'} dépassé)` : ''}. Va voir le classement !`;
    add(uid, { tag: 'defi', title: ov.length ? '⚔️ Tu t\'es fait dépasser' : '⚔️ Défi relevé', body, go: 'board' });
  }
  for (const x of newRef3) {
    if (!withDevice.has(x.to)) continue;
    add(x.to, { tag: 'parrain', title: '🎁 Parrainage', body: `${cut(x.name, 24)} a fait sa 3e séance : +50 coins de parrainage ! Ouvre Box Score pour les récupérer.`, go: 'feed' });
  }
}
/* rivalité */
for (const m of rvMsgs) if ((rvMode === 'on' || m.uid === coachUid) && subs.some(s => s.uid === m.uid)) add(m.uid, { tag: m.tag, title: m.title, body: m.body, go: 'rival' });
/* défis des pas : rappels (comptes qui ont relié Santé) et podium */
{
  const withDevice = new Set(subs.map(s => s.uid));
  const rk = r => r === 1 ? '1er' : r + 'e';
  for (const r of swRem) {
    if (!withDevice.has(r.uid)) continue;
    const pos = r.rank > 0 ? ` (tu es ${rk(r.rank)} pour l'instant)` : '';
    add(r.uid, r.k === 'noon'
      ? { tag: 'steps', title: '☀️ Défi des pas avant 13 h', body: `Plus qu'une heure ! Ouvre Box Score pendant ta pause pour mettre tes pas à jour${pos}.`, go: 'feed' }
      : { tag: 'steps', title: '🌙 Défi des pas de la journée', body: `Ouvre Box Score ce soir pour mettre tes pas à jour${pos}. Classement arrêté à minuit.`, go: 'feed' });
  }
  for (const w of swWin) {
    if (!withDevice.has(w.uid)) continue;
    const med = ['🥇', '🥈', '🥉'][w.rank - 1];
    add(w.uid, { tag: 'stepswin', title: `${med} Défi des pas ${w.k === 'noon' ? 'avant 13 h' : 'de la journée'}`,
      body: `Tu finis ${rk(w.rank)} avec ${w.steps.toLocaleString('fr-FR')} pas : ${w.spins} tour${w.spins > 1 ? 's' : ''} de roue gratuit${w.spins > 1 ? 's' : ''} t'attend${w.spins > 1 ? 'ent' : ''} !`, go: 'feed' });
  }
}

/* pastille (nombre sur l'icône de l'appli) : un compteur par appareil, pushCount/{id de pushSubs} = { n, at }.
   Il repart de 0 quand l'appli est ouverte : l'appli réenregistre alors son appareil (pushSubs/{id}.at change). */
const cntRef = id => db.doc('pushCount/' + id);
const counts = {};
{
  const ids = subs.filter(s => (msgs[s.uid] || []).length).map(s => s.id);
  for (let i = 0; i < ids.length; i += 300) {
    const snaps = ids.slice(i, i + 300).length ? await db.getAll(...ids.slice(i, i + 300).map(cntRef)) : [];
    for (const sn of snaps) counts[sn.id] = sn.exists ? sn.data() : null;
  }
}
const badgeNext = s => { const c = counts[s.id]; const n = (c && c.at === s.at ? Number(c.n) || 0 : 0) + 1; counts[s.id] = { n, at: s.at }; return n; };

/* état enregistré avant l'envoi (voir l'entête) */
await saveState();

/* parrainage : 3e séance notée sur la fiche refs/{uid} (une seule notification par filleul) */
for (const x of newRef3) { try { await db.doc('refs/' + x.key.slice(4)).set({ n3: now.toISOString() }, { merge: true }); } catch (e) { console.error('refs non noté : ' + (e.message || e)); } }
/* messages de bienvenue écrits dans les conversations privées (après l'état : en cas de plantage, un message manqué plutôt qu'un doublon) */
for (const [uid, WTX] of [...newWelcome.map(u => [u, WELCOME_TEXT]), ...newOpen.map(u => [u, OLD_TEXT])]) {
  try {
    const at = new Date().toISOString(), id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await db.doc('dm/' + uid + '/m/' + id).set({ from: 'coach', text: WTX, at });
    await db.doc('dm/' + uid).set({ uid, pseudo: String(pseudoOf[uid] || 'Athlète').slice(0, 30), started: true, lastAt: at, lastFrom: 'coach', lastText: WTX.replace(/\s+/g, ' ').slice(0, 80) }, { merge: true });
    console.log((WTX === OLD_TEXT ? 'Conversation ouverte : ' : 'Bienvenue envoyée à ') + (pseudoOf[uid] || uid));
  } catch (e) { console.error('Bienvenue non écrite pour ' + uid + ' : ' + (e.message || e)); }
}

let ok = 0, gone = 0, fail = 0;
const FCM_DEAD = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);
for (const s of subs) {
  for (const m of msgs[s.uid] || []) {
    const badge = badgeNext(s);
    if (s.fcm) {
      /* appli iPhone : notification Firebase Cloud Messaging (APNs). « go » part dans les données et ouvre le bon onglet au toucher. */
      try {
        await admin.messaging().send({
          token: s.fcm,
          notification: { title: m.title || 'Box Score', body: m.body || '' },
          data: { go: String(m.go || 'feed'), tag: String(m.tag || ''), badge: String(badge) },
          apns: { headers: { 'apns-collapse-id': String(m.tag || 'bs').slice(0, 60), 'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400) }, payload: { aps: { sound: 'default', badge } } },
          android: { ttl: 86400000, notification: { notificationCount: badge, tag: String(m.tag || 'bs').slice(0, 60) } }
        });
        ok++;
      } catch (e) {
        if (FCM_DEAD.has(e.code)) { try { await db.doc('pushSubs/' + s.id).delete(); } catch (_) {} gone++; break; } /* jeton expiré ou appli désinstallée */
        fail++; console.error('Échec d’envoi iPhone (' + (e.code || '?') + ') : ' + (e.message || e));
      }
      continue;
    }
    if (!s.endpoint) continue;
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title: 'Box Score', ...m, badge }), { TTL: 86400, urgency: 'normal' });
      ok++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) { try { await db.doc('pushSubs/' + s.id).delete(); } catch (_) {} gone++; break; } /* abonnement expiré ou désinscrit (seuls ces deux codes) */
      fail++; console.error('Échec d’envoi (' + (e.statusCode || '?') + ') : ' + (e.body || e.message));
    }
  }
}
console.log(`Envoyées : ${ok} · appareils retirés : ${gone} · échecs : ${fail}`);
/* compteurs des pastilles enregistrés après l'envoi */
try {
  const ids = subs.filter(s => (msgs[s.uid] || []).length && counts[s.id]).map(s => s.id);
  for (let i = 0; i < ids.length; i += 400) {
    const b = db.batch();
    ids.slice(i, i + 400).forEach(id => b.set(cntRef(id), counts[id]));
    await b.commit();
  }
} catch (e) { console.error('Compteurs des pastilles non enregistrés : ' + (e.message || e)); }
