const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { createAgentModule } = require('./agent-api');

const firebaseConfig = require('./firebase-applet-config.json');

const adminApp = getApps().length
  ? getApps()[0]
  : initializeApp({ projectId: firebaseConfig.projectId });

const db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);
const adminAuth = getAuth(adminApp);

const HOUSEHOLD_ID = 'famille-bueno';
const ADMIN_EMAIL = 'ludovicbueno@gmail.com';
const DEFAULT_MEMBER_NAMES = {
  'ludovicbueno@gmail.com': 'Ludovic',
  'marjoriechapuy@gmail.com': 'Marjorie',
  'bueno.milo@gmail.com': 'Milo',
  'mathis.bueno@gmail.com': 'Mathis',
};
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const MEALS = ['Midi', 'Soir'];
const PARTS = ['Entrée', 'Plat', 'Dessert'];
const DEFAULT_THEMES = [
  'Fruits et légumes', 'Viandes et poissons', 'Crèmerie et œufs', 'Boulangerie',
  'Épicerie salée', 'Épicerie sucrée', 'Boissons', 'Surgelés', 'Apéro',
  'Hygiène et maison', 'Autre'
];
const DEFAULT_EVENT_CATS = [
  'Petit déjeuner', 'Goûter', 'Dessert', 'Apéro', 'Boissons',
  'Condiments', 'Hygiène', 'Divers', 'À classer'
];

const seedState = { seeded: false, migrated: false, error: null };

async function commitInChunks(ops) {
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    const batch = db.batch();
    const slice = ops.slice(i, i + CHUNK_SIZE);
    for (const op of slice) {
      batch.set(op.ref, op.data);
    }
    await batch.commit();
  }
}

function normalizeEmailList(list, ensureAdmin) {
  const out = [];
  const seen = new Set();
  for (const raw of (Array.isArray(list) ? list : [])) {
    const em = String(raw || '').trim().toLowerCase();
    if (!em || seen.has(em)) continue;
    seen.add(em);
    out.push(em);
  }
  if (ensureAdmin && !seen.has(ADMIN_EMAIL)) {
    out.unshift(ADMIN_EMAIL);
  }
  return out;
}

async function ensureSeeded() {
  const householdRef = db.collection('households').doc(HOUSEHOLD_ID);
  try {
    const snap = await householdRef.get();
    if (snap.exists) {
      seedState.seeded = true;
      return;
    }
    const seedPath = path.join(__dirname, 'seed-data.json');
    if (!fs.existsSync(seedPath)) {
      seedState.seeded = false;
      return;
    }
    const raw = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    const now = FieldValue.serverTimestamp();
    const ops = [];
    const invitedEmails = normalizeEmailList(raw.household.invitedEmails, true);
    const memberNames = {};
    for (const em of invitedEmails) {
      if (DEFAULT_MEMBER_NAMES[em]) memberNames[em] = DEFAULT_MEMBER_NAMES[em];
    }

    ops.push({
      ref: householdRef,
      data: {
        name: raw.household.name || 'Famille Bueno',
        ownerId: raw.household.ownerId || '',
        memberIds: Array.isArray(raw.household.memberIds) ? raw.household.memberIds : [],
        invitedEmails,
        memberNames,
        themes: Array.isArray(raw.household.themes) && raw.household.themes.length ? raw.household.themes : DEFAULT_THEMES,
        eventCats: Array.isArray(raw.household.eventCats) && raw.household.eventCats.length ? raw.household.eventCats : DEFAULT_EVENT_CATS,
        createdAt: now,
        updatedAt: now,
      },
    });

    const collections = [
      ['courses', raw.courses || {}],
      ['recettes', raw.recettes || {}],
      ['recetteIngredients', raw.recetteIngredients || {}],
      ['events', raw.events || {}],
      ['eventShares', raw.eventShares || {}],
      ['eventItems', raw.eventItems || {}],
      ['mealTitles', raw.mealTitles || {}],
    ];

    for (const [colName, docs] of collections) {
      for (const [docId, docData] of Object.entries(docs)) {
        let data;
        if (colName === 'eventShares') {
          data = { ...docData, updatedAt: now };
        } else if (colName === 'events') {
          data = {
            ...docData,
            invitedEmails: normalizeEmailList(docData.invitedEmails, false),
            invitedNames: docData.invitedNames && typeof docData.invitedNames === 'object' ? docData.invitedNames : {},
            createdAt: now,
            updatedAt: now,
          };
        } else {
          data = { ...docData, createdAt: now, updatedAt: now };
        }
        ops.push({ ref: db.collection(colName).doc(docId), data });
      }
    }

    await commitInChunks(ops);
    seedState.seeded = true;
    console.log(`Seeded ${ops.length} documents into ${firebaseConfig.firestoreDatabaseId}`);
  } catch (err) {
    seedState.error = err && err.message ? err.message : String(err);
    console.error('Seed error:', seedState.error);
  }
}

async function ensureSchemaMigrated() {
  try {
    const now = FieldValue.serverTimestamp();
    const householdRef = db.collection('households').doc(HOUSEHOLD_ID);
    const hhSnap = await householdRef.get();
    if (hhSnap.exists) {
      const hh = hhSnap.data() || {};
      const nextEmails = normalizeEmailList(hh.invitedEmails, true);
      const rawEmails = Array.isArray(hh.invitedEmails) ? hh.invitedEmails : [];
      const emailsChanged = nextEmails.length !== rawEmails.length || nextEmails.some((e, i) => e !== rawEmails[i]);

      let nextNames = hh.memberNames && typeof hh.memberNames === 'object' && !Array.isArray(hh.memberNames)
        ? { ...hh.memberNames }
        : null;
      let namesChanged = false;
      if (!nextNames) {
        nextNames = {};
        for (const em of nextEmails) {
          if (DEFAULT_MEMBER_NAMES[em]) nextNames[em] = DEFAULT_MEMBER_NAMES[em];
        }
        namesChanged = true;
      }

      if (emailsChanged || namesChanged) {
        await householdRef.update({
          invitedEmails: nextEmails,
          memberNames: nextNames,
          updatedAt: now,
        });
      }
    }

    const eventsSnap = await db.collection('events').get();
    const batch = db.batch();
    let updatedEvents = 0;
    for (const doc of eventsSnap.docs) {
      const ev = doc.data() || {};
      const upd = {};
      if (!Array.isArray(ev.invitedEmails)) {
        upd.invitedEmails = [];
      } else {
        const normalized = normalizeEmailList(ev.invitedEmails, false);
        if (normalized.length !== ev.invitedEmails.length || normalized.some((e, i) => e !== ev.invitedEmails[i])) {
          upd.invitedEmails = normalized;
        }
      }
      if (!ev.invitedNames || typeof ev.invitedNames !== 'object' || Array.isArray(ev.invitedNames)) {
        upd.invitedNames = {};
      }
      if (Object.keys(upd).length) {
        upd.updatedAt = now;
        batch.update(doc.ref, upd);
        updatedEvents++;
      }
    }
    if (updatedEvents > 0) {
      await batch.commit();
      console.log(`Migrated ${updatedEvents} event documents with invitedEmails/invitedNames`);
    }
    seedState.migrated = true;
  } catch (err) {
    seedState.error = err && err.message ? err.message : String(err);
    console.error('Migration error:', seedState.error);
  }
}

function hashCode(code, eventId) {
  return crypto
    .createHash('sha256')
    .update(`${String(eventId)}:${String(code || '').trim().toUpperCase()}`, 'utf8')
    .digest('hex');
}

function guestFailKey(code) {
  const digest = crypto
    .createHash('sha256')
    .update(`guest:${String(code || '').trim().toUpperCase()}`, 'utf8')
    .digest('hex');
  return `guestfail_${digest}`;
}

function formatParisDisplay(date) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}`;
}

function norm(s) {
  return String(s == null ? '' : s).trim().toLowerCase();
}

function validDay(day) {
  const s = String(day || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function validPart(p) {
  return PARTS.includes(p) ? p : '';
}

function cleanStr(s, maxLen) {
  return String(s == null ? '' : s).trim().slice(0, maxLen);
}

// Quantité structurée des articles d'événement (3e série, harmonisée
// avec les articles de courses) : nombre fini 0..1000000 ou null, unité
// de 40 caractères max — mêmes bornes que les règles Firestore.
function cleanQteFields_(src) {
  const b = src && typeof src === 'object' ? src : {};
  let n = null;
  if (b.qteNombre !== undefined && b.qteNombre !== null && b.qteNombre !== '') {
    const v = Number(b.qteNombre);
    if (Number.isFinite(v) && v >= 0) n = Math.min(1000000, Math.round(v * 100) / 100);
  }
  return { qteNombre: n, qteUnite: cleanStr(b.qteUnite, 40) };
}

function normalizeValidEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email || email.length > 320 || !EMAIL_RE.test(email)) {
    const err = new Error('Adresse e-mail invalide.');
    err.status = 400;
    throw err;
  }
  return email;
}

function displayNameFrom(email, mapObj, decodedUser) {
  const low = String(email || '').trim().toLowerCase();
  if (mapObj && typeof mapObj === 'object' && mapObj[low]) return String(mapObj[low]);
  if (DEFAULT_MEMBER_NAMES[low]) return DEFAULT_MEMBER_NAMES[low];
  if (decodedUser && decodedUser.name) return String(decodedUser.name).split(/\s+/)[0].slice(0, 80);
  if (low.includes('@')) return low.split('@')[0].slice(0, 80);
  return 'Invité';
}

async function getConfig() {
  const snap = await db.collection('households').doc(HOUSEHOLD_ID).get();
  if (!snap.exists) {
    return {
      themes: DEFAULT_THEMES,
      eventCats: DEFAULT_EVENT_CATS,
      invitedEmails: [ADMIN_EMAIL],
      memberNames: { [ADMIN_EMAIL]: 'Ludovic' },
    };
  }
  const d = snap.data() || {};
  return {
    themes: Array.isArray(d.themes) && d.themes.length ? d.themes : DEFAULT_THEMES,
    eventCats: Array.isArray(d.eventCats) && d.eventCats.length ? d.eventCats : DEFAULT_EVENT_CATS,
    invitedEmails: normalizeEmailList(d.invitedEmails, true),
    memberNames: d.memberNames && typeof d.memberNames === 'object' && !Array.isArray(d.memberNames) ? d.memberNames : {},
  };
}

function validRayon(r, themes) {
  const s = String(r || '').trim();
  return themes.includes(s) ? s : 'Autre';
}

function validSlot(slot, eventCats) {
  // #122 : l'interface famille écrit « Dîner » ; les flux invités restent sur
  // l'ancien vocabulaire Midi/Soir — on normalise à la frontière serveur.
  const s = String(slot || '').trim() === 'Dîner' ? 'Soir' : String(slot || '').trim();
  return MEALS.concat(eventCats).includes(s) ? s : 'À classer';
}

function safeOrigin(req) {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader === 'https' || protoHeader === 'http' ? protoHeader : req.protocol || 'https';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${proto}://${host}`;
}

async function requireVerifiedUser(req, res, next) {
  try {
    const authHeader = String(req.headers.authorization || '');
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentification requise.' });
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      return res.status(401).json({ error: 'Jeton manquant.' });
    }
    const decoded = await adminAuth.verifyIdToken(idToken);
    if (decoded.email_verified !== true || !decoded.email) {
      return res.status(403).json({ error: 'Adresse e-mail Google vérifiée requise.' });
    }
    req.authUser = decoded;
    req.callerEmail = String(decoded.email).trim().toLowerCase();
    return next();
  } catch (_) {
    return res.status(401).json({ error: 'Session invalide ou expirée.' });
  }
}

async function requireFamilyUser(req, res, next) {
  return requireVerifiedUser(req, res, async () => {
    try {
      if (req.callerEmail === ADMIN_EMAIL) return next();
      const cfg = await getConfig();
      if (!cfg.invitedEmails.includes(req.callerEmail)) {
        return res.status(403).json({ error: 'Accès réservé aux personnes autorisées.' });
      }
      return next();
    } catch (err) {
      return handleApiError(res, err);
    }
  });
}

async function requireAdmin(req, res, next) {
  return requireVerifiedUser(req, res, () => {
    if (req.callerEmail !== ADMIN_EMAIL) {
      return res.status(403).json({ error: 'Action réservée à l’administrateur.' });
    }
    return next();
  });
}

async function resolveGuestEvent(codeRaw) {
  const code = String(codeRaw || '').trim().toUpperCase();
  if (!code || code.length > 32) {
    const err = new Error('Code manquant');
    err.status = 400;
    throw err;
  }

  const key = guestFailKey(code);
  const limitRef = db.collection('guestRateLimits').doc(key);
  const limitSnap = await limitRef.get();
  const state = limitSnap.exists ? limitSnap.data() : null;
  if (state && state.until && state.until > Date.now()) {
    const err = new Error('Trop de tentatives, réessaie dans quelques minutes');
    err.status = 429;
    throw err;
  }

  const sharesSnap = await db.collection('eventShares').where('active', '==', true).get();
  const nowMs = Date.now();
  for (const doc of sharesSnap.docs) {
    const share = doc.data() || {};
    if (!share.codeHash || !share.eventId) continue;
    const expMs = Date.parse(share.expirationIso || '');
    if (Number.isFinite(expMs) && expMs < nowMs) continue;
    const candidate = hashCode(code, share.eventId);
    const bufA = Buffer.from(candidate, 'hex');
    const bufB = Buffer.from(String(share.codeHash), 'hex');
    if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
      const evSnap = await db.collection('events').doc(share.eventId).get();
      if (evSnap.exists) {
        const ev = evSnap.data() || {};
        if (ev.partageActif === true) {
          if (limitSnap.exists) {
            await limitRef.delete().catch(() => {});
          }
          return {
            id: evSnap.id,
            name: ev.name || '',
            expiration: share.expirationDisplay || ev.expiration || '',
            dateDebut: ev.dateDebut || '',
            dateFin: ev.dateFin || '',
          };
        }
      }
    }
  }

  const n = (state && typeof state.n === 'number' ? state.n : 0) + 1;
  const until = n >= 10 ? Date.now() + 10 * 60 * 1000 : 0;
  await limitRef.set({ n, until, updatedAt: FieldValue.serverTimestamp() });
  const err = new Error('Code invalide ou expiré');
  err.status = 403;
  throw err;
}

function requirePrenom(prenomRaw) {
  const prenom = cleanStr(prenomRaw, 80);
  if (!prenom) {
    const err = new Error('Prénom obligatoire');
    err.status = 400;
    throw err;
  }
  return prenom;
}

function validMealSlot(ev, jourRaw, repasRaw) {
  const jour = validDay(jourRaw);
  const repas = String(repasRaw || '').trim();
  if (!jour || !MEALS.includes(repas)) {
    const err = new Error('Jour ou repas invalide');
    err.status = 400;
    throw err;
  }
  if (!ev.dateDebut || jour < ev.dateDebut || jour > ev.dateFin) {
    const err = new Error('Repas hors des dates de l’événement');
    err.status = 400;
    throw err;
  }
  return { jour, repas };
}

async function buildGuestData(ev) {
  const [cfg, itemsSnap, titlesSnap] = await Promise.all([
    getConfig(),
    db.collection('eventItems').where('eventId', '==', ev.id).get(),
    db.collection('mealTitles').where('eventId', '==', ev.id).get(),
  ]);

  const items = itemsSnap.docs.map((doc) => {
    const d = doc.data() || {};
    return {
      id: doc.id,
      eventId: d.eventId || ev.id,
      name: d.name || '',
      rayon: validRayon(d.rayon, cfg.themes),
      quantite: Math.max(1, Math.min(999, Math.round(Number(d.quantite) || 1))),
      achete: d.achete === true,
      ajoutePar: d.ajoutePar || '',
      modifiePar: d.modifiePar || '',
      jour: d.jour || '',
      repas: validSlot(d.repas, cfg.eventCats),
      image: d.image || '',
      partie: d.partie || '',
      commentaire: d.commentaire || '',
      qteNombre: typeof d.qteNombre === 'number' ? d.qteNombre : null,
      qteUnite: d.qteUnite || '',
    };
  });

  const mealTitles = titlesSnap.docs.map((doc) => {
    const d = doc.data() || {};
    return {
      id: doc.id,
      eventId: d.eventId || ev.id,
      jour: d.jour || '',
      repas: d.repas || '',
      titre: d.titre || '',
      partie: validPart(d.partie) || 'Plat',
      preparation: d.preparation || '',
    };
  });

  return {
    event: {
      id: ev.id,
      name: ev.name,
      expiration: ev.expiration,
      dateDebut: ev.dateDebut,
      dateFin: ev.dateFin,
    },
    items,
    mealTitles,
    themes: cfg.themes,
    eventCats: cfg.eventCats,
    updatedAt: Date.now(),
  };
}

async function buildInvitedEventsPayload(email, decodedUser) {
  const [cfg, eventsSnap] = await Promise.all([
    getConfig(),
    db.collection('events').where('invitedEmails', 'array-contains', email).get(),
  ]);

  const events = eventsSnap.docs.map((doc) => {
    const d = doc.data() || {};
    // Strip invitedEmails / invitedNames so guests cannot see other guests' PII
    return {
      id: doc.id,
      name: d.name || '',
      created: d.created || '',
      createdBy: d.createdBy || '',
      partageActif: d.partageActif === true,
      expiration: d.expiration || '',
      dateDebut: d.dateDebut || '',
      dateFin: d.dateFin || '',
    };
  }).sort((a, b) => String(a.created).localeCompare(String(b.created)));

  let displayName = '';
  for (const doc of eventsSnap.docs) {
    const names = (doc.data() || {}).invitedNames;
    if (names && typeof names === 'object' && names[email]) {
      displayName = String(names[email]);
      break;
    }
  }
  if (!displayName) displayName = displayNameFrom(email, cfg.memberNames, decodedUser);

  const eventItems = [];
  const mealTitles = [];
  if (events.length > 0) {
    const perEventSnaps = await Promise.all(events.map((ev) => Promise.all([
      db.collection('eventItems').where('eventId', '==', ev.id).get(),
      db.collection('mealTitles').where('eventId', '==', ev.id).get(),
    ])));
    for (const [itemsSnap, titlesSnap] of perEventSnaps) {
      for (const doc of itemsSnap.docs) {
        const d = doc.data() || {};
        eventItems.push({
          id: doc.id,
          eventId: d.eventId || '',
          name: d.name || '',
          rayon: validRayon(d.rayon, cfg.themes),
          quantite: Math.max(1, Math.min(999, Math.round(Number(d.quantite) || 1))),
          achete: d.achete === true,
          ajoutePar: d.ajoutePar || '',
          modifiePar: d.modifiePar || '',
          jour: d.jour || '',
          repas: validSlot(d.repas, cfg.eventCats),
          image: d.image || '',
          partie: d.partie || '',
          commentaire: d.commentaire || '',
          qteNombre: typeof d.qteNombre === 'number' ? d.qteNombre : null,
          qteUnite: d.qteUnite || '',
        });
      }
      for (const doc of titlesSnap.docs) {
        const d = doc.data() || {};
        mealTitles.push({
          id: doc.id,
          eventId: d.eventId || '',
          jour: d.jour || '',
          repas: d.repas || 'Midi',
          titre: d.titre || '',
          partie: validPart(d.partie) || 'Plat',
          preparation: d.preparation || '',
        });
      }
    }
  }

  return {
    events,
    eventItems,
    mealTitles,
    themes: cfg.themes,
    eventCats: cfg.eventCats,
    displayName,
  };
}

async function resolveInvitedEvent(req, eventIdRaw) {
  const eventId = cleanStr(eventIdRaw, 128);
  if (!eventId) {
    const err = new Error('Identifiant d’événement invalide.');
    err.status = 400;
    throw err;
  }
  const evSnap = await db.collection('events').doc(eventId).get();
  if (!evSnap.exists) {
    const err = new Error('Événement introuvable.');
    err.status = 404;
    throw err;
  }
  const ev = evSnap.data() || {};
  const invited = normalizeEmailList(ev.invitedEmails, false);
  const cfg = await getConfig();
  const isFamilyOrAdmin = req.callerEmail === ADMIN_EMAIL || cfg.invitedEmails.includes(req.callerEmail);
  if (!isFamilyOrAdmin && !invited.includes(req.callerEmail)) {
    const err = new Error('Accès refusé à cet événement.');
    err.status = 403;
    throw err;
  }
  const displayName = displayNameFrom(
    req.callerEmail,
    isFamilyOrAdmin ? cfg.memberNames : ev.invitedNames,
    req.authUser
  );
  return {
    event: {
      id: evSnap.id,
      name: ev.name || '',
      dateDebut: ev.dateDebut || '',
      dateFin: ev.dateFin || '',
    },
    cfg,
    displayName,
  };
}

function handleApiError(res, err) {
  const status = err && typeof err.status === 'number' ? err.status : 500;
  const message = err && err.message ? err.message : 'Erreur serveur';
  if (status >= 500) {
    console.error('API Error:', err);
  }
  return res.status(status).json({ error: message });
}

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '100kb' }));

app.get('/api/health', (req, res) => {
  const payload = { status: 'ok', seeded: seedState.seeded, migrated: seedState.migrated };
  if (seedState.error) payload.seedError = seedState.error;
  res.json(payload);
});

// #112 : identifiant de la révision Cloud Run en service. La page le lit au
// chargement puis le relit périodiquement : s'il change, une nouvelle version
// a été déployée et la bannière de mise à jour s'affiche.
app.get('/api/version', (req, res) => {
  res.json({ revision: process.env.K_REVISION || 'dev' });
});

app.get('/', (req, res) => {
  if (req.query && req.query.mode === 'invite') {
    return res.sendFile(path.join(__dirname, 'public', 'invite.html'));
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/invite', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'invite.html'));
});

app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// ---------- Role / Bootstrap Endpoint ----------
app.get('/api/me', requireVerifiedUser, async (req, res) => {
  try {
    const cfg = await getConfig();
    if (req.callerEmail === ADMIN_EMAIL) {
      return res.json({
        role: 'admin',
        email: req.callerEmail,
        displayName: displayNameFrom(req.callerEmail, cfg.memberNames, req.authUser),
        themes: cfg.themes,
        eventCats: cfg.eventCats,
      });
    }
    if (cfg.invitedEmails.includes(req.callerEmail)) {
      return res.json({
        role: 'family',
        email: req.callerEmail,
        displayName: displayNameFrom(req.callerEmail, cfg.memberNames, req.authUser),
        themes: cfg.themes,
        eventCats: cfg.eventCats,
      });
    }
    const evSnap = await db.collection('events').where('invitedEmails', 'array-contains', req.callerEmail).limit(1).get();
    if (!evSnap.empty) {
      const names = (evSnap.docs[0].data() || {}).invitedNames;
      return res.json({
        role: 'event_guest',
        email: req.callerEmail,
        displayName: displayNameFrom(req.callerEmail, names, req.authUser),
        themes: cfg.themes,
        eventCats: cfg.eventCats,
      });
    }
    return res.json({ role: 'denied', email: req.callerEmail });
  } catch (err) {
    return handleApiError(res, err);
  }
});

// ---------- Admin Full-App Access Management ----------
app.post('/api/admin/members', requireAdmin, async (req, res) => {
  try {
    const email = normalizeValidEmail(req.body && req.body.email);
    const name = cleanStr(req.body && req.body.name, 80);
    const hhRef = db.collection('households').doc(HOUSEHOLD_ID);
    const snap = await hhRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Configuration familiale introuvable.' });

    const hh = snap.data() || {};
    const invitedEmails = normalizeEmailList(hh.invitedEmails, true);
    const memberNames = hh.memberNames && typeof hh.memberNames === 'object' && !Array.isArray(hh.memberNames)
      ? { ...hh.memberNames }
      : {};

    if (invitedEmails.includes(email)) {
      return res.status(409).json({ error: 'Cette adresse est déjà autorisée.' });
    }
    if (invitedEmails.length >= 20) {
      return res.status(400).json({ error: 'Nombre maximum de personnes autorisées atteint (20).' });
    }
    invitedEmails.push(email);
    if (name) memberNames[email] = name;

    await hhRef.update({
      invitedEmails,
      memberNames,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return res.json({ invitedEmails, memberNames });
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.delete('/api/admin/members/:email', requireAdmin, async (req, res) => {
  try {
    const email = normalizeValidEmail(req.params.email);
    if (email === ADMIN_EMAIL) {
      return res.status(400).json({ error: 'Impossible de retirer l’administrateur.' });
    }
    const hhRef = db.collection('households').doc(HOUSEHOLD_ID);
    const snap = await hhRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Configuration familiale introuvable.' });

    const hh = snap.data() || {};
    const invitedEmails = normalizeEmailList(hh.invitedEmails, true).filter((e) => e !== email);
    const memberNames = hh.memberNames && typeof hh.memberNames === 'object' && !Array.isArray(hh.memberNames)
      ? { ...hh.memberNames }
      : {};
    delete memberNames[email];

    await hhRef.update({
      invitedEmails,
      memberNames,
      memberIds: [],
      updatedAt: FieldValue.serverTimestamp(),
    });
    return res.json({ invitedEmails, memberNames });
  } catch (err) {
    return handleApiError(res, err);
  }
});

// ---------- Per-Event Access Management (Family & Admin) ----------
app.post('/api/events/:eventId/members', requireFamilyUser, async (req, res) => {
  try {
    const eventId = cleanStr(req.params.eventId, 128);
    if (!eventId) return res.status(400).json({ error: 'Identifiant d’événement invalide.' });
    const email = normalizeValidEmail(req.body && req.body.email);
    const name = cleanStr(req.body && req.body.name, 80);

    const evRef = db.collection('events').doc(eventId);
    const evSnap = await evRef.get();
    if (!evSnap.exists) return res.status(404).json({ error: 'Événement introuvable.' });

    const ev = evSnap.data() || {};
    const invitedEmails = normalizeEmailList(ev.invitedEmails, false);
    const invitedNames = ev.invitedNames && typeof ev.invitedNames === 'object' && !Array.isArray(ev.invitedNames)
      ? { ...ev.invitedNames }
      : {};

    if (invitedEmails.includes(email)) {
      return res.status(409).json({ error: 'Cette adresse a déjà accès à cet événement.' });
    }
    if (invitedEmails.length >= 30) {
      return res.status(400).json({ error: 'Nombre maximum de personnes pour cet événement atteint (30).' });
    }
    invitedEmails.push(email);
    if (name) invitedNames[email] = name;

    await evRef.update({
      invitedEmails,
      invitedNames,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return res.json({ invitedEmails, invitedNames });
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.delete('/api/events/:eventId/members/:email', requireFamilyUser, async (req, res) => {
  try {
    const eventId = cleanStr(req.params.eventId, 128);
    if (!eventId) return res.status(400).json({ error: 'Identifiant d’événement invalide.' });
    const email = normalizeValidEmail(req.params.email);

    const evRef = db.collection('events').doc(eventId);
    const evSnap = await evRef.get();
    if (!evSnap.exists) return res.status(404).json({ error: 'Événement introuvable.' });

    const ev = evSnap.data() || {};
    const invitedEmails = normalizeEmailList(ev.invitedEmails, false).filter((e) => e !== email);
    const invitedNames = ev.invitedNames && typeof ev.invitedNames === 'object' && !Array.isArray(ev.invitedNames)
      ? { ...ev.invitedNames }
      : {};
    delete invitedNames[email];

    await evRef.update({
      invitedEmails,
      invitedNames,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return res.json({ invitedEmails, invitedNames });
  } catch (err) {
    return handleApiError(res, err);
  }
});

// ---------- Authenticated Event-Guest Endpoints ----------
app.get('/api/invited-events', requireVerifiedUser, async (req, res) => {
  try {
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

async function applyEventItemMovesBatch({ eventId, ev, cfg, actorName, actorUid, moves, destJour, destRepas, destPartie }) {
  if (!Array.isArray(moves) || !moves.length) {
    const err = new Error('Aucun article sélectionné');
    err.status = 400;
    throw err;
  }
  if (moves.length > 100) {
    const err = new Error('Trop d’articles sélectionnés (maximum 100)');
    err.status = 400;
    throw err;
  }
  let targetRepas = validSlot(destRepas, cfg.eventCats);
  let targetJour = validDay(destJour);
  if (MEALS.includes(targetRepas)) {
    if (!ev.dateDebut || !targetJour || targetJour < ev.dateDebut || targetJour > ev.dateFin) {
      targetRepas = 'À classer';
      targetJour = '';
    }
  } else {
    targetJour = '';
  }
  const fallbackPartie = MEALS.includes(targetRepas) ? (validPart(destPartie) || 'Plat') : '';

  const snap = await db.collection('eventItems').where('eventId', '==', eventId).get();
  const docsById = new Map();
  snap.docs.forEach((d) => docsById.set(d.id, { ref: d.ref, data: { ...(d.data() || {}) } }));

  const destSlotKey = (it) => {
    const r = validSlot(it.repas, cfg.eventCats);
    const j = MEALS.includes(r) ? (it.jour || '') : '';
    const p = MEALS.includes(r) ? (validPart(it.partie) || 'Plat') : '';
    return `${j}|${r}|${p}|${validRayon(it.rayon, cfg.themes)}|${norm(it.name)}`;
  };

  const now = FieldValue.serverTimestamp();
  const batch = db.batch();
  let movedCount = 0;

  for (const mv of moves) {
    const id = cleanStr(mv && mv.id, 128);
    if (!id) continue;
    const entry = docsById.get(id);
    if (!entry) continue;
    const cur = entry.data;
    const curQty = Math.max(1, Math.min(999, Math.round(Number(cur.quantite) || 1)));
    const moveQty = Math.max(1, Math.min(curQty, Math.round(Number(mv.qty) || curQty)));
    const targetPartie = MEALS.includes(targetRepas) ? (validPart(cur.partie) || fallbackPartie || 'Plat') : '';

    // Skip no-op moves (already in destination slot)
    const curRepas = validSlot(cur.repas, cfg.eventCats);
    const curJour = MEALS.includes(curRepas) ? (cur.jour || '') : '';
    if (curRepas === targetRepas && curJour === targetJour) continue;

    if (moveQty >= curQty) {
      cur.jour = targetJour;
      cur.repas = targetRepas;
      cur.partie = targetPartie;
      cur.modifiePar = actorName;
      batch.update(entry.ref, {
        jour: targetJour,
        repas: targetRepas,
        partie: targetPartie,
        modifiePar: actorName,
        updatedAt: now,
      });
    } else {
      const remQty = curQty - moveQty;
      cur.quantite = remQty;
      cur.modifiePar = actorName;
      batch.update(entry.ref, {
        quantite: remQty,
        modifiePar: actorName,
        updatedAt: now,
      });

      const wantedKey = `${targetJour}|${targetRepas}|${targetPartie}|${validRayon(cur.rayon, cfg.themes)}|${norm(cur.name)}`;
      let existingDest = null;
      for (const [otherId, otherEntry] of docsById.entries()) {
        if (otherId === id) continue;
        if (destSlotKey(otherEntry.data) === wantedKey) {
          existingDest = otherEntry;
          break;
        }
      }
      if (existingDest) {
        const nextQty = Math.min(999, Math.max(1, Math.round(Number(existingDest.data.quantite) || 1)) + moveQty);
        existingDest.data.quantite = nextQty;
        existingDest.data.modifiePar = actorName;
        batch.update(existingDest.ref, {
          quantite: nextQty,
          modifiePar: actorName,
          updatedAt: now,
        });
      } else {
        const newRef = db.collection('eventItems').doc();
        const newData = {
          householdId: HOUSEHOLD_ID,
          eventId,
          name: cleanStr(cur.name, 200) || 'Article',
          rayon: validRayon(cur.rayon, cfg.themes),
          quantite: moveQty,
          achete: cur.achete === true,
          ajoutePar: actorName,
          modifiePar: '',
          jour: targetJour,
          repas: targetRepas,
          image: (typeof cur.image === 'string' && cur.image.length <= 2048 && /^https:\/\/[^/\s]+\S*$/.test(cur.image)) ? cur.image : '',
          partie: targetPartie,
          commentaire: cleanStr(cur.commentaire, 1000),
          createdByUid: cleanStr(actorUid, 128) || 'guest',
          createdAt: now,
          updatedAt: now,
        };
        docsById.set(newRef.id, { ref: newRef, data: { ...newData } });
        batch.set(newRef, newData);
      }
    }
    movedCount++;
  }

  if (movedCount > 0) {
    await batch.commit();
  }
  return movedCount;
}

app.post('/api/invited-events/:eventId/items/move-batch', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev, cfg, displayName } = await resolveInvitedEvent(req, req.params.eventId);
    const body = req.body || {};
    await applyEventItemMovesBatch({
      eventId: ev.id,
      ev,
      cfg,
      actorName: displayName,
      actorUid: req.authUser.uid,
      moves: body.moves,
      destJour: body.jour,
      destRepas: body.repas,
      destPartie: body.partie,
    });
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/invited-events/:eventId/items', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev, cfg, displayName } = await resolveInvitedEvent(req, req.params.eventId);
    const body = req.body || {};
    const name = cleanStr(body.name, 200);
    if (!name) return res.status(400).json({ error: 'Nom de l’article manquant' });
    const rayon = validRayon(body.rayon, cfg.themes);
    const quantite = Math.max(1, Math.min(999, Math.round(Number(body.quantite) || 1)));
    const commentaire = cleanStr(body.commentaire, 1000);
    const qte = cleanQteFields_(body);
    let repas = validSlot(body.repas, cfg.eventCats);
    let jour = validDay(body.jour);
    if (MEALS.includes(repas)) {
      if (!ev.dateDebut || !jour || jour < ev.dateDebut || jour > ev.dateFin) {
        repas = 'À classer';
        jour = '';
      }
    } else {
      jour = '';
    }
    const partie = MEALS.includes(repas) ? (validPart(body.partie) || 'Plat') : '';

    const existingSnap = await db.collection('eventItems').where('eventId', '==', ev.id).get();
    const dup = existingSnap.docs.some((doc) => {
      const it = doc.data() || {};
      if (norm(it.name) !== norm(name) || validRayon(it.rayon, cfg.themes) !== rayon) return false;
      if (validSlot(it.repas, cfg.eventCats) !== repas) return false;
      if (MEALS.includes(repas)) {
        return (it.jour || '') === jour && (it.partie || 'Plat') === partie;
      }
      return true;
    });

    if (!dup) {
      const now = FieldValue.serverTimestamp();
      await db.collection('eventItems').add({
        householdId: HOUSEHOLD_ID,
        eventId: ev.id,
        name,
        rayon,
        quantite,
        achete: false,
        ajoutePar: displayName,
        modifiePar: '',
        jour,
        repas,
        image: '',
        partie,
        commentaire,
        qteNombre: qte.qteNombre,
        qteUnite: qte.qteUnite,
        createdByUid: req.authUser.uid,
        createdAt: now,
        updatedAt: now,
      });
    }

    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.patch('/api/invited-events/:eventId/items/:itemId', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev, cfg, displayName } = await resolveInvitedEvent(req, req.params.eventId);
    const itemId = cleanStr(req.params.itemId, 128);
    if (!itemId) return res.status(400).json({ error: 'Identifiant invalide' });

    const ref = db.collection('eventItems').doc(itemId);
    const snap = await ref.get();
    if (!snap.exists || (snap.data() || {}).eventId !== ev.id) {
      return res.status(404).json({ error: 'Article introuvable dans cet événement' });
    }

    const cur = snap.data() || {};
    const fields = req.body && typeof req.body === 'object' ? req.body : {};
    const next = {
      modifiePar: displayName,
      updatedAt: FieldValue.serverTimestamp(),
    };
    let nextRepas = validSlot(cur.repas, cfg.eventCats);
    if (fields.name !== undefined) {
      const n = cleanStr(fields.name, 200);
      if (!n) return res.status(400).json({ error: 'Nom de l’article manquant' });
      next.name = n;
    }
    if (fields.rayon !== undefined) next.rayon = validRayon(fields.rayon, cfg.themes);
    if (fields.quantite !== undefined) next.quantite = Math.max(1, Math.min(999, Math.round(Number(fields.quantite) || 1)));
    if (fields.achete !== undefined) next.achete = fields.achete === true;
    if (fields.repas !== undefined) {
      nextRepas = validSlot(fields.repas, cfg.eventCats);
      next.repas = nextRepas;
    }
    if (fields.jour !== undefined) next.jour = validDay(fields.jour);
    if (!MEALS.includes(nextRepas)) {
      next.jour = '';
      next.partie = '';
    } else if (fields.partie !== undefined || fields.repas !== undefined) {
      next.partie = validPart(fields.partie !== undefined ? fields.partie : cur.partie) || 'Plat';
    }
    if (fields.commentaire !== undefined) next.commentaire = cleanStr(fields.commentaire, 1000);
    if (fields.qteNombre !== undefined || fields.qteUnite !== undefined) {
      const qte = cleanQteFields_({
        qteNombre: fields.qteNombre !== undefined ? fields.qteNombre : cur.qteNombre,
        qteUnite: fields.qteUnite !== undefined ? fields.qteUnite : cur.qteUnite,
      });
      next.qteNombre = qte.qteNombre;
      next.qteUnite = qte.qteUnite;
    }

    await ref.update(next);
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.delete('/api/invited-events/:eventId/items/:itemId', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev } = await resolveInvitedEvent(req, req.params.eventId);
    const itemId = cleanStr(req.params.itemId, 128);
    if (!itemId) return res.status(400).json({ error: 'Identifiant invalide' });

    const ref = db.collection('eventItems').doc(itemId);
    const snap = await ref.get();
    if (!snap.exists || (snap.data() || {}).eventId !== ev.id) {
      return res.status(404).json({ error: 'Article introuvable dans cet événement' });
    }
    await ref.delete();
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.put('/api/invited-events/:eventId/meal-title', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev } = await resolveInvitedEvent(req, req.params.eventId);
    const body = req.body || {};
    const slot = validMealSlot(ev, body.jour, body.repas);
    const partie = validPart(body.partie) || 'Plat';
    const titre = cleanStr(body.titre, 200);
    const preparation = String(body.preparation == null ? '' : body.preparation).slice(0, 10000);

    const existingSnap = await db.collection('mealTitles').where('eventId', '==', ev.id).get();
    const match = existingSnap.docs.find((doc) => {
      const d = doc.data() || {};
      return d.jour === slot.jour && d.repas === slot.repas && (validPart(d.partie) || 'Plat') === partie;
    });

    if (!titre && !preparation) {
      if (match) await match.ref.delete();
    } else if (match) {
      await match.ref.update({ titre, partie, preparation, updatedAt: FieldValue.serverTimestamp() });
    } else {
      const now = FieldValue.serverTimestamp();
      await db.collection('mealTitles').add({
        householdId: HOUSEHOLD_ID,
        eventId: ev.id,
        jour: slot.jour,
        repas: slot.repas,
        titre,
        partie,
        preparation,
        createdByUid: req.authUser.uid,
        createdAt: now,
        updatedAt: now,
      });
    }
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/invited-events/:eventId/meals/swap', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev, displayName } = await resolveInvitedEvent(req, req.params.eventId);
    const body = req.body || {};
    const a = validMealSlot(ev, body.aJour, body.aRepas);
    const b = validMealSlot(ev, body.bJour, body.bRepas);
    if (a.jour === b.jour && a.repas === b.repas) {
      return res.status(400).json({ error: 'Choisis un autre repas' });
    }

    const [itemsSnap, titlesSnap] = await Promise.all([
      db.collection('eventItems').where('eventId', '==', ev.id).get(),
      db.collection('mealTitles').where('eventId', '==', ev.id).get(),
    ]);
    const batch = db.batch();
    let count = 0;
    const now = FieldValue.serverTimestamp();
    for (const doc of itemsSnap.docs) {
      const it = doc.data() || {};
      let dest = null;
      if (it.jour === a.jour && it.repas === a.repas) dest = b;
      else if (it.jour === b.jour && it.repas === b.repas) dest = a;
      if (dest) {
        batch.update(doc.ref, { jour: dest.jour, repas: dest.repas, modifiePar: displayName, updatedAt: now });
        count++;
      }
    }
    for (const doc of titlesSnap.docs) {
      const t = doc.data() || {};
      let dest = null;
      if (t.jour === a.jour && t.repas === a.repas) dest = b;
      else if (t.jour === b.jour && t.repas === b.repas) dest = a;
      if (dest) {
        batch.update(doc.ref, { jour: dest.jour, repas: dest.repas, updatedAt: now });
        count++;
      }
    }
    if (count > 0) await batch.commit();
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/invited-events/:eventId/meals/move', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev, displayName } = await resolveInvitedEvent(req, req.params.eventId);
    const body = req.body || {};
    const a = validMealSlot(ev, body.aJour, body.aRepas);
    const b = validMealSlot(ev, body.bJour, body.bRepas);
    if (a.jour === b.jour && a.repas === b.repas) {
      return res.status(400).json({ error: 'Choisis un autre repas' });
    }
    const itemsSnap = await db.collection('eventItems').where('eventId', '==', ev.id).get();
    const batch = db.batch();
    let count = 0;
    const now = FieldValue.serverTimestamp();
    for (const doc of itemsSnap.docs) {
      const it = doc.data() || {};
      if (it.jour === a.jour && it.repas === a.repas) {
        batch.update(doc.ref, { jour: b.jour, repas: b.repas, modifiePar: displayName, updatedAt: now });
        count++;
      }
    }
    if (count > 0) await batch.commit();
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/invited-events/:eventId/meals/clear', requireVerifiedUser, async (req, res) => {
  try {
    const { event: ev } = await resolveInvitedEvent(req, req.params.eventId);
    const body = req.body || {};
    const slot = validMealSlot(ev, body.jour, body.repas);
    const itemsSnap = await db.collection('eventItems').where('eventId', '==', ev.id).get();
    const batch = db.batch();
    let count = 0;
    for (const doc of itemsSnap.docs) {
      const it = doc.data() || {};
      if (it.jour === slot.jour && it.repas === slot.repas) {
        batch.delete(doc.ref);
        count++;
      }
    }
    if (count > 0) await batch.commit();
    return res.json(await buildInvitedEventsPayload(req.callerEmail, req.authUser));
  } catch (err) {
    return handleApiError(res, err);
  }
});

// ---------- Family Share Endpoints (Authenticated) ----------
app.post('/api/events/:eventId/share', requireFamilyUser, async (req, res) => {
  try {
    const eventId = cleanStr(req.params.eventId, 128);
    if (!eventId) return res.status(400).json({ error: 'Identifiant d’événement invalide.' });
    const evRef = db.collection('events').doc(eventId);
    const evSnap = await evRef.get();
    if (!evSnap.exists) return res.status(404).json({ error: 'Événement introuvable.' });

    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(10);
    let code = '';
    for (let i = 0; i < 10; i++) {
      code += alphabet.charAt(bytes[i] % alphabet.length);
    }

    const expDate = new Date(Date.now() + 30 * 24 * 3600 * 1000);
    const expirationIso = expDate.toISOString();
    const expirationDisplay = formatParisDisplay(expDate);
    const codeHash = hashCode(code, eventId);

    const batch = db.batch();
    batch.set(db.collection('eventShares').doc(eventId), {
      eventId,
      codeHash,
      active: true,
      expirationIso,
      expirationDisplay,
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.update(evRef, {
      partageActif: true,
      expiration: expirationDisplay,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();

    const guestUrl = `${safeOrigin(req)}/invite?code=${encodeURIComponent(code)}`;
    return res.json({ code, expiration: expirationDisplay, guestUrl });
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.delete('/api/events/:eventId/share', requireFamilyUser, async (req, res) => {
  try {
    const eventId = cleanStr(req.params.eventId, 128);
    if (!eventId) return res.status(400).json({ error: 'Identifiant d’événement invalide.' });
    const evRef = db.collection('events').doc(eventId);
    const evSnap = await evRef.get();
    if (!evSnap.exists) return res.status(404).json({ error: 'Événement introuvable.' });

    const batch = db.batch();
    batch.delete(db.collection('eventShares').doc(eventId));
    batch.update(evRef, {
      partageActif: false,
      expiration: '',
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();
    return res.json({ revoked: true });
  } catch (err) {
    return handleApiError(res, err);
  }
});

// ---------- Guest Invite Endpoints (Code-Scoped) ----------
app.post('/api/guest/event', async (req, res) => {
  try {
    const ev = await resolveGuestEvent(req.body && req.body.code);
    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/guest/items/move-batch', async (req, res) => {
  try {
    const body = req.body || {};
    const prenom = requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const cfg = await getConfig();
    await applyEventItemMovesBatch({
      eventId: ev.id,
      ev,
      cfg,
      actorName: prenom,
      actorUid: `guest:${prenom}`.slice(0, 128),
      moves: body.moves,
      destJour: body.jour,
      destRepas: body.repas,
      destPartie: body.partie,
    });
    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/guest/items', async (req, res) => {
  try {
    const body = req.body || {};
    const prenom = requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const cfg = await getConfig();

    const name = cleanStr(body.name, 200);
    if (!name) return res.status(400).json({ error: 'Nom de l’article manquant' });
    const rayon = validRayon(body.rayon, cfg.themes);
    const quantite = Math.max(1, Math.min(999, Math.round(Number(body.quantite) || 1)));
    const commentaire = cleanStr(body.commentaire, 1000);
    const qte = cleanQteFields_(body);
    let repas = validSlot(body.repas, cfg.eventCats);
    let jour = validDay(body.jour);
    if (MEALS.includes(repas)) {
      if (!ev.dateDebut || !jour || jour < ev.dateDebut || jour > ev.dateFin) {
        repas = 'À classer';
        jour = '';
      }
    } else {
      jour = '';
    }
    const partie = MEALS.includes(repas) ? (validPart(body.partie) || 'Plat') : '';

    const existingSnap = await db.collection('eventItems').where('eventId', '==', ev.id).get();
    const dup = existingSnap.docs.some((doc) => {
      const it = doc.data() || {};
      if (norm(it.name) !== norm(name) || validRayon(it.rayon, cfg.themes) !== rayon) return false;
      if (validSlot(it.repas, cfg.eventCats) !== repas) return false;
      if (MEALS.includes(repas)) {
        return (it.jour || '') === jour && (it.partie || 'Plat') === partie;
      }
      return true;
    });

    if (!dup) {
      const now = FieldValue.serverTimestamp();
      await db.collection('eventItems').add({
        householdId: HOUSEHOLD_ID,
        eventId: ev.id,
        name,
        rayon,
        quantite,
        achete: false,
        ajoutePar: prenom,
        modifiePar: '',
        jour,
        repas,
        image: '',
        partie,
        commentaire,
        qteNombre: qte.qteNombre,
        qteUnite: qte.qteUnite,
        createdByUid: `guest:${prenom}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      });
    }

    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.patch('/api/guest/items/:itemId', async (req, res) => {
  try {
    const body = req.body || {};
    const prenom = requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const itemId = cleanStr(req.params.itemId, 128);
    if (!itemId) return res.status(400).json({ error: 'Identifiant invalide' });

    const ref = db.collection('eventItems').doc(itemId);
    const snap = await ref.get();
    if (!snap.exists || (snap.data() || {}).eventId !== ev.id) {
      return res.status(404).json({ error: 'Article introuvable dans cet événement' });
    }

    const cfg = await getConfig();
    const cur = snap.data() || {};
    const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
    const next = {
      modifiePar: prenom,
      updatedAt: FieldValue.serverTimestamp(),
    };

    let nextRepas = validSlot(cur.repas, cfg.eventCats);
    if (fields.name !== undefined) {
      const n = cleanStr(fields.name, 200);
      if (!n) return res.status(400).json({ error: 'Nom de l’article manquant' });
      next.name = n;
    }
    if (fields.rayon !== undefined) next.rayon = validRayon(fields.rayon, cfg.themes);
    if (fields.quantite !== undefined) next.quantite = Math.max(1, Math.min(999, Math.round(Number(fields.quantite) || 1)));
    if (fields.achete !== undefined) next.achete = fields.achete === true;
    if (fields.repas !== undefined) {
      nextRepas = validSlot(fields.repas, cfg.eventCats);
      next.repas = nextRepas;
    }
    if (fields.jour !== undefined) next.jour = validDay(fields.jour);
    if (!MEALS.includes(nextRepas)) {
      next.jour = '';
      next.partie = '';
    } else if (fields.partie !== undefined || fields.repas !== undefined) {
      next.partie = validPart(fields.partie !== undefined ? fields.partie : cur.partie) || 'Plat';
    }
    if (fields.commentaire !== undefined) next.commentaire = cleanStr(fields.commentaire, 1000);
    if (fields.qteNombre !== undefined || fields.qteUnite !== undefined) {
      const qte = cleanQteFields_({
        qteNombre: fields.qteNombre !== undefined ? fields.qteNombre : cur.qteNombre,
        qteUnite: fields.qteUnite !== undefined ? fields.qteUnite : cur.qteUnite,
      });
      next.qteNombre = qte.qteNombre;
      next.qteUnite = qte.qteUnite;
    }

    await ref.update(next);
    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.delete('/api/guest/items/:itemId', async (req, res) => {
  try {
    const body = req.body || {};
    requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const itemId = cleanStr(req.params.itemId, 128);
    if (!itemId) return res.status(400).json({ error: 'Identifiant invalide' });

    const ref = db.collection('eventItems').doc(itemId);
    const snap = await ref.get();
    if (!snap.exists || (snap.data() || {}).eventId !== ev.id) {
      return res.status(404).json({ error: 'Article introuvable dans cet événement' });
    }
    await ref.delete();
    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.put('/api/guest/meal-title', async (req, res) => {
  try {
    const body = req.body || {};
    const prenom = requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const slot = validMealSlot(ev, body.jour, body.repas);
    const partie = validPart(body.partie) || 'Plat';
    const titre = cleanStr(body.titre, 200);
    const preparation = String(body.preparation == null ? '' : body.preparation).slice(0, 10000);

    const existingSnap = await db.collection('mealTitles').where('eventId', '==', ev.id).get();
    const match = existingSnap.docs.find((doc) => {
      const d = doc.data() || {};
      return d.jour === slot.jour && d.repas === slot.repas && (validPart(d.partie) || 'Plat') === partie;
    });

    if (!titre && !preparation) {
      if (match) await match.ref.delete();
    } else if (match) {
      await match.ref.update({ titre, partie, preparation, updatedAt: FieldValue.serverTimestamp() });
    } else {
      const now = FieldValue.serverTimestamp();
      await db.collection('mealTitles').add({
        householdId: HOUSEHOLD_ID,
        eventId: ev.id,
        jour: slot.jour,
        repas: slot.repas,
        titre,
        partie,
        preparation,
        createdByUid: `guest:${prenom}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      });
    }

    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/guest/meals/swap', async (req, res) => {
  try {
    const body = req.body || {};
    const prenom = requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const a = validMealSlot(ev, body.aJour, body.aRepas);
    const b = validMealSlot(ev, body.bJour, body.bRepas);
    if (a.jour === b.jour && a.repas === b.repas) {
      return res.status(400).json({ error: 'Choisis un autre repas' });
    }

    const [itemsSnap, titlesSnap] = await Promise.all([
      db.collection('eventItems').where('eventId', '==', ev.id).get(),
      db.collection('mealTitles').where('eventId', '==', ev.id).get(),
    ]);

    const batch = db.batch();
    let count = 0;
    const now = FieldValue.serverTimestamp();

    for (const doc of itemsSnap.docs) {
      const it = doc.data() || {};
      let dest = null;
      if (it.jour === a.jour && it.repas === a.repas) dest = b;
      else if (it.jour === b.jour && it.repas === b.repas) dest = a;
      if (dest) {
        batch.update(doc.ref, { jour: dest.jour, repas: dest.repas, modifiePar: prenom, updatedAt: now });
        count++;
      }
    }
    for (const doc of titlesSnap.docs) {
      const t = doc.data() || {};
      let dest = null;
      if (t.jour === a.jour && t.repas === a.repas) dest = b;
      else if (t.jour === b.jour && t.repas === b.repas) dest = a;
      if (dest) {
        batch.update(doc.ref, { jour: dest.jour, repas: dest.repas, updatedAt: now });
        count++;
      }
    }
    if (count > 0) await batch.commit();
    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/guest/meals/move', async (req, res) => {
  try {
    const body = req.body || {};
    const prenom = requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const a = validMealSlot(ev, body.aJour, body.aRepas);
    const b = validMealSlot(ev, body.bJour, body.bRepas);
    if (a.jour === b.jour && a.repas === b.repas) {
      return res.status(400).json({ error: 'Choisis un autre repas' });
    }

    const itemsSnap = await db.collection('eventItems').where('eventId', '==', ev.id).get();
    const batch = db.batch();
    let count = 0;
    const now = FieldValue.serverTimestamp();
    for (const doc of itemsSnap.docs) {
      const it = doc.data() || {};
      if (it.jour === a.jour && it.repas === a.repas) {
        batch.update(doc.ref, { jour: b.jour, repas: b.repas, modifiePar: prenom, updatedAt: now });
        count++;
      }
    }
    if (count > 0) await batch.commit();
    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

app.post('/api/guest/meals/clear', async (req, res) => {
  try {
    const body = req.body || {};
    requirePrenom(body.prenom);
    const ev = await resolveGuestEvent(body.code);
    const slot = validMealSlot(ev, body.jour, body.repas);

    const itemsSnap = await db.collection('eventItems').where('eventId', '==', ev.id).get();
    const batch = db.batch();
    let count = 0;
    for (const doc of itemsSnap.docs) {
      const it = doc.data() || {};
      if (it.jour === slot.jour && it.repas === slot.repas) {
        batch.delete(doc.ref);
        count++;
      }
    }
    if (count > 0) await batch.commit();
    return res.json(await buildGuestData(ev));
  } catch (err) {
    return handleApiError(res, err);
  }
});

// ---------- AI Agent Gateway (Account Tokens, REST API + OpenAPI, Remote MCP) ----------
const agentMod = createAgentModule({
  db,
  FieldValue,
  HOUSEHOLD_ID,
  ADMIN_EMAIL,
  getConfig,
  validRayon,
  validSlot,
  validDay,
  validPart,
  validMealSlot,
  cleanStr,
  norm,
  safeOrigin,
  handleApiError,
  requireVerifiedUser,
});
app.use('/api/account/agent-tokens', agentMod.accountTokensRouter);
app.use('/api/agent', agentMod.agentRestRouter);
app.use('/mcp', agentMod.mcpRouter);

const port = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

ensureSeeded()
  .then(() => ensureSchemaMigrated())
  .finally(() => {
    app.listen(port, host, () => {
      console.log(`Server listening on http://localhost:${port}`);
    });
  });
