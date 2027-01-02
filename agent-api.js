const crypto = require('crypto');
const express = require('express');
const { parseMultipartPhoto } = require('./media-storage');

const MEALS = ['Midi', 'Soir'];
const PARTS = ['Entrée', 'Plat', 'Dessert'];
function validPaniersOf(cfg) {
  const stores = cfg && Array.isArray(cfg.stores) ? cfg.stores : [];
  return ['Vide', ...stores.filter((s) => typeof s === 'string' && s && s !== 'Vide' && s !== 'Tous' && s !== 'À répartir')];
}
const FREQUENCES = ['Non définie', 'Récurrent', 'Rare'];
const RECETTE_CATS = ['Apéro', 'Entrée', 'Plat', 'Dessert', 'Boisson'];
const RECETTE_STATUTS = ['Idée', 'Dans le panier'];
// Unités des articles de courses (#109) : liste contrôlée. Revue du
// 2026-12-30 (#115) : gousse, lamelle, bocal, botte, pincée, noisette,
// laitue, pain, paquet et sachet retirées (remplacées surtout par
// « pièce », ou par le nom pour gousse/pincée) ; « boîte » ajoutée.
// 6e série : référentiel UNIQUE partagé articles + ingrédients —
// ING_UNITS EST COURSE_UNITS (« tranche » comprise), comme dans l'app.
const COURSE_UNITS = ['g', 'kg', 'cl', 'ml', 'l', 'pièce', 'bouteille', 'boîte', 'c.c.', 'c.s.', 'tranche', ''];
const ING_UNITS = COURSE_UNITS;

// Types de repas du semainier (#118) : liste unique et ordonnée, partagée avec
// les événements (#122). Dans les événements, l'ancien libellé « Soir » est
// converti en « Dîner » à la lecture comme à l'écriture (mapping dans le code,
// aucune réécriture des données existantes).
const MEAL_TYPES = ['Petit déjeuner', 'Brunch', 'Midi', 'Goûter', 'Dîner'];

function mapRepasType(v) {
  const s = String(v || '').trim();
  return s === 'Soir' ? 'Dîner' : s;
}

// Un créneau « repas de jour » : nouveau vocabulaire ou ancien (Midi/Soir).
function isMealSlot(v) {
  const m = mapRepasType(v);
  return MEAL_TYPES.includes(m) || MEALS.includes(m);
}

function shiftDate_(iso, days) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function cleanPersonnes(v, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1 || n > 99) return null;
  return n;
}

// Liste d'identifiants (6e série : ingredientsExclus des placements) —
// mêmes bornes que les règles Firestore (isValidStringList 0..200,
// éléments de 1..128 caractères, sans doublon). Renvoie null si la
// valeur fournie n'est pas une liste valide.
function cleanIdList(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string' || x.length < 1 || x.length > 128) return null;
    if (!out.includes(x)) out.push(x);
  }
  return out.length <= 200 ? out : null;
}

// Carte d'ajustements de quantités (7e série : ingredientsAjustes des
// placements) — { identifiant d'ingrédient : quantité TOTALE à acheter
// pour le placement, dans l'unité de l'ingrédient }. Validation stricte
// à l'écriture (objet simple, 200 entrées max, clés de 1..128 caractères,
// valeurs NOMBRES finis dans [0, 1000000] — aucune coercition : une
// chaîne ou un booléen sont rejetés —, arrondies à 3 décimales) :
// renvoie null si la valeur fournie n'est pas une carte valide.
function cleanQtyMap(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const keys = Object.keys(v);
  if (keys.length > 200) return null;
  const out = {};
  for (const k of keys) {
    if (k.length < 1 || k.length > 128) return null;
    const n = v[k];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1000000) return null;
    out[k] = Math.round(n * 1000) / 1000;
  }
  return out;
}

// Assainissement à la LECTURE d'une carte d'ajustements : ne retient que
// les entrées valides (mêmes bornes que cleanQtyMap, nombres stricts
// sans coercition), sans échouer — les règles Firestore ne bornent les
// valeurs que structurellement.
function sanitizeQtyMap(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  let n = 0;
  for (const k of Object.keys(v)) {
    if (n >= 200) break;
    if (k.length < 1 || k.length > 128) continue;
    const num = v[k];
    if (typeof num !== 'number' || !Number.isFinite(num) || num < 0 || num > 1000000) continue;
    out[k] = Math.round(num * 1000) / 1000;
    n++;
  }
  return out;
}

// Quantité d'un ingrédient pour un placement du semainier — calcul
// PARTAGÉ avec l'app cliente (planIngQty_ dans src/app.js), à garder
// identique : un ajustement propre au placement (ingredientsAjustes)
// remplace la quantité calculée ; sinon quantité par personne ×
// personnes du placement. (#136 : ne lit plus ing.mode/ing.adj — les
// achats hors calendrier et calendrier sont découplés.)
function planPlacementIngQty(p, ing, pers) {
  const aj = p ? p.ingredientsAjustes : null;
  if (aj && typeof aj === 'object' && Object.prototype.hasOwnProperty.call(aj, ing.id)) {
    const v = aj[ing.id];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000000) return v;
  }
  return (Number(ing.base) || 0) * pers;
}

// Quantité d'un ingrédient pour l'achat HORS CALENDRIER d'une recette —
// symétrique de planPlacementIngQty (#136/#137), partagé avec
// recetteBuyIngQty_ dans src/app.js.
function recetteBuyIngQty(rec, ing, pers) {
  const aj = rec ? rec.ingredientsAjustes : null;
  if (aj && typeof aj === 'object' && Object.prototype.hasOwnProperty.call(aj, ing.id)) {
    const v = aj[ing.id];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000000) return v;
  }
  return (Number(ing.base) || 0) * pers;
}

function cleanQteNombre(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(1000000, Math.round(n * 100) / 100);
}

function cleanQteUnite(v) {
  if (v === undefined) return undefined;
  const u = String(v == null ? '' : v).trim().slice(0, 40);
  return COURSE_UNITS.includes(u) ? u : '';
}

// Compose le libellé `quantite` à partir du nombre et de l'unité structurés.
function composeQuantite(qteNombre, qteUnite) {
  if (qteNombre == null) return qteUnite || '';
  const n = String(Math.round(Number(qteNombre) * 100) / 100).replace('.', ',');
  return qteUnite ? `${n} ${qteUnite}` : n;
}
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const MAX_ACTIVE_TOKENS = 60;
const MAX_TOKENS_PER_USER = 10;
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_IP_FAILS = 20;

function foldText(s) {
  return String(s == null ? '' : s)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

function cleanDocId(raw) {
  const id = String(raw == null ? '' : raw).trim();
  if (!id || id.length > 128 || id.includes('/') || id === '.' || id === '..') {
    return '';
  }
  return id;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex');
}

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'hex');
  const bufB = Buffer.from(String(b || ''), 'hex');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email || email.length > 320 || !EMAIL_RE.test(email)) {
    throw httpError(400, 'Adresse e-mail invalide.');
  }
  return email;
}

function unitFam(u) {
  const s = String(u == null ? '' : u).trim().toLowerCase() || 'pièce';
  if (s === 'g' || s === 'kg' || s === 'mg') return { fam: 'masse', f: s === 'kg' ? 1000 : (s === 'mg' ? 0.001 : 1) };
  if (s === 'cl' || s === 'ml' || s === 'l') return { fam: 'volume', f: s === 'l' ? 100 : (s === 'ml' ? 0.1 : 1) };
  return { fam: `unité:${s}`, f: 1 };
}

function convertUnit(qty, from, to) {
  const a = unitFam(from);
  const b = unitFam(to);
  if (a.fam !== b.fam) return null;
  return qty * a.f / b.f;
}

function parseCourseQty(txt) {
  const t = String(txt || '').trim();
  if (!t) return null;
  const m = t.match(/^(\d+)\s*\/\s*(\d+)|^(\d+(?:[.,]\d+)?)/);
  if (!m) return null;
  const qty = m[1] !== undefined ? Number(m[1]) / Number(m[2]) : Number(String(m[3]).replace(',', '.'));
  if (!(qty > 0)) return null;
  const rest = t.slice(m[0].length).trim();
  if (!rest) return { qty, unit: 'pièce' };
  const words = rest.split(/\s+/);
  if (words.length > 1) return null;
  const w0 = words[0].toLowerCase().replace(/[,;]$/, '');
  const conv = {
    g: ['g', 1], gramme: ['g', 1], grammes: ['g', 1], kg: ['g', 1000], mg: ['g', 0.001],
    cl: ['cl', 1], l: ['cl', 100], litre: ['cl', 100], litres: ['cl', 100], ml: ['cl', 0.1],
    'pièce': 'pièce', 'pièces': 'pièce', gousse: 'gousse', gousses: 'gousse',
    bouteille: 'bouteille', bouteilles: 'bouteille', bocal: 'bocal', bocaux: 'bocal',
    botte: 'botte', bottes: 'botte', 'pincée': 'pincée', 'pincées': 'pincée',
    laitue: 'laitue', laitues: 'laitue', noisette: 'noisette', noisettes: 'noisette',
    lamelle: 'lamelle', lamelles: 'lamelle', pain: 'pain', pains: 'pain',
    'c.c.': 'c.c.', 'c.s.': 'c.s.',
  };
  const c = conv[w0];
  if (!c) return null;
  if (typeof c === 'string') return { qty, unit: c };
  return { qty: qty * c[1], unit: c[0] };
}

function personsOf(portions) {
  const m = String(portions == null ? '' : portions).match(/\d+/);
  return m ? Math.max(1, parseInt(m[0], 10)) : 4;
}

function tsToIso(val) {
  if (!val) return null;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  if (val instanceof Date) return val.toISOString();
  return null;
}

function createAgentModule(deps) {
  const {
    db,
    FieldValue,
    DEFAULT_HOUSEHOLD_ID,
    getHouseholdConfig,
    getUserHouseholds,
    resolveMemberRole,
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
    mediaService,
  } = deps;

  // In-memory rate limiting for failed agent auth attempts and lastUsedAt write throttling
  const ipFailures = new Map();
  const lastUsedWriteAt = new Map();

  function getClientIp(req) {
    return String(req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
  }

  function checkIpBlocked(ip) {
    const rec = ipFailures.get(ip);
    if (!rec) return false;
    if (Date.now() - rec.windowStart > FAIL_WINDOW_MS) {
      ipFailures.delete(ip);
      return false;
    }
    return rec.count >= MAX_IP_FAILS;
  }

  function recordIpFailure(ip) {
    const now = Date.now();
    const rec = ipFailures.get(ip);
    if (!rec || now - rec.windowStart > FAIL_WINDOW_MS) {
      ipFailures.set(ip, { count: 1, windowStart: now });
    } else {
      rec.count += 1;
    }
    if (ipFailures.size > 500) {
      for (const [k, v] of ipFailures.entries()) {
        if (now - v.windowStart > FAIL_WINDOW_MS) ipFailures.delete(k);
      }
    }
  }

  function extractToken(req) {
    const authHeader = String(req.headers.authorization || '');
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    const apiKey = req.headers['x-api-key'];
    if (apiKey) return String(apiKey).trim();
    return '';
  }

  async function authenticateAgent(req) {
    const ip = getClientIp(req);
    if (checkIpBlocked(ip)) {
      throw httpError(429, 'Trop de tentatives invalides. Réessaie dans quelques minutes.');
    }

    const rawToken = extractToken(req);
    if (!rawToken || !rawToken.startsWith('cb_') || rawToken.length < 20 || rawToken.length > 128) {
      recordIpFailure(ip);
      throw httpError(401, 'Jeton d’agent manquant ou invalide (attendu : Authorization: Bearer cb_...).');
    }

    const digest = hashToken(rawToken);
    const snap = await db.collection('agentTokens')
      .where('tokenHash', '==', digest)
      .limit(1)
      .get();

    if (snap.empty) {
      recordIpFailure(ip);
      throw httpError(401, 'Jeton d’agent inconnu ou révoqué.');
    }

    const doc = snap.docs[0];
    const data = doc.data() || {};
    if (data.active !== true || !timingSafeHexEqual(digest, data.tokenHash)) {
      recordIpFailure(ip);
      throw httpError(401, 'Jeton d’agent inconnu ou révoqué.');
    }

    const ownerEmail = String(data.ownerEmail || '').trim().toLowerCase();
    const scope = data.scope === 'event' ? 'event' : 'full';
    const eventId = scope === 'event' ? cleanDocId(data.eventId) : null;
    let householdId = cleanDocId(data.householdId) || DEFAULT_HOUSEHOLD_ID;
    let cfg = await getHouseholdConfig(householdId);
    let role = cfg.exists ? resolveMemberRole(cfg, ownerEmail) : null;
    let canWrite = false;

    if (scope === 'full') {
      if (!cfg.exists || !role) {
        throw httpError(403, 'Le membre associé à ce jeton n’a plus accès à ce foyer.');
      }
      canWrite = role !== 'reader';
    } else {
      if (!eventId) {
        throw httpError(403, 'Événement associé invalide.');
      }
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) {
        throw httpError(403, 'L’événement associé à ce jeton n’existe plus.');
      }
      const evData = evSnap.data() || {};
      const evHouseholdId = cleanDocId(evData.householdId) || DEFAULT_HOUSEHOLD_ID;
      if (evHouseholdId !== householdId) {
        householdId = evHouseholdId;
        cfg = await getHouseholdConfig(householdId);
        role = cfg.exists ? resolveMemberRole(cfg, ownerEmail) : null;
      }
      const evInvited = Array.isArray(evData.invitedEmails)
        ? evData.invitedEmails.map((e) => String(e).toLowerCase())
        : [];
      const isEvGuest = evInvited.includes(ownerEmail);
      if (!role && !isEvGuest) {
        throw httpError(403, 'Le membre associé à ce jeton n’a plus accès à cet événement.');
      }
      if (!role && isEvGuest) role = 'event_guest';
      canWrite = role !== 'reader';
    }

    ipFailures.delete(ip);

    // Non-blocking throttled lastUsedAt update (max once every 5 minutes per token)
    const now = Date.now();
    const prev = lastUsedWriteAt.get(doc.id) || 0;
    if (now - prev > LAST_USED_THROTTLE_MS) {
      lastUsedWriteAt.set(doc.id, now);
      doc.ref.update({ lastUsedAt: FieldValue.serverTimestamp() }).catch(() => {});
    }

    return {
      id: doc.id,
      householdId,
      role,
      canWrite,
      label: String(data.label || 'Agent'),
      authorName: String(data.authorName || data.label || 'Agent').slice(0, 80),
      ownerEmail,
      scope,
      eventId,
      cfg,
    };
  }

  function requireFullScope(agent) {
    if (agent.scope !== 'full') {
      throw httpError(403, 'Ce jeton est limité à un seul événement.');
    }
  }

  function requireWriteAccess(agent) {
    if (!agent || agent.canWrite === false || agent.role === 'reader') {
      throw httpError(403, 'Ce jeton est en lecture seule (rôle Lecteur).');
    }
  }

  function assertEventScope(agent, rawEventId) {
    const eventId = cleanDocId(rawEventId);
    if (!eventId) throw httpError(400, 'Identifiant d’événement invalide.');
    if (agent.scope === 'event' && agent.eventId !== eventId) {
      throw httpError(403, 'Ce jeton n’a accès qu’à son événement dédié.');
    }
    return eventId;
  }

  function serializeCourse(doc) {
    const d = doc.data() || {};
    return {
      id: doc.id,
      nb: Math.max(0, Math.min(999, Math.round(Number(d.nb) || 0))),
      article: d.article || '',
      quantite: d.quantite || '',
      qteNombre: typeof d.qteNombre === 'number' ? d.qteNombre : null,
      qteUnite: d.qteUnite || '',
      panier: (typeof d.panier === 'string' && d.panier.trim()) ? d.panier.trim().slice(0, 40) : 'Vide',
      theme: d.theme || 'Autre',
      frequence: FREQUENCES.includes(d.frequence) ? d.frequence : 'Non définie',
      notes: d.notes || '',
      ajoutePar: d.ajoutePar || '',
    };
  }

  function serializeRecette(doc, ingsByRecette) {
    const d = doc.data() || {};
    const photos = mediaService ? mediaService.decoratePhotos(doc.id, d.photos) : [];
    const primary = photos[0] || null;
    return {
      id: doc.id,
      aAcheter: d.aAcheter === true,
      recette: d.recette || '',
      categorie: RECETTE_CATS.includes(d.categorie) ? d.categorie : 'Plat',
      statut: RECETTE_STATUTS.includes(d.statut) ? d.statut : 'Idée',
      jour: d.jour || '',
      occasion: d.occasion || '',
      portions: String(d.portions == null ? '' : d.portions),
      ingredientsTexte: d.ingredients || '',
      etapes: d.etapes || '',
      ingredientsExclus: Array.isArray(d.ingredientsExclus)
        ? d.ingredientsExclus.filter((x) => typeof x === 'string' && x.length >= 1 && x.length <= 128).slice(0, 200)
        : [],
      ingredientsAjustes: sanitizeQtyMap(d.ingredientsAjustes),
      photos,
      photoUrl: primary ? primary.url : '',
      thumbUrl: primary ? primary.thumbUrl : '',
      ajoutePar: d.ajoutePar || '',
      ingredients: ingsByRecette.get(doc.id) || [],
    };
  }

  function serializeEvent(doc, includeInvites) {
    const d = doc.data() || {};
    const out = {
      id: doc.id,
      name: d.name || '',
      created: d.created || '',
      createdBy: d.createdBy || '',
      partageActif: d.partageActif === true,
      expiration: d.expiration || '',
      dateDebut: d.dateDebut || '',
      dateFin: d.dateFin || '',
    };
    if (includeInvites) {
      out.invitedEmails = Array.isArray(d.invitedEmails) ? d.invitedEmails : [];
      out.invitedNames = d.invitedNames && typeof d.invitedNames === 'object' ? d.invitedNames : {};
    }
    return out;
  }

  function serializeEventItem(doc, cfg) {
    const d = doc.data() || {};
    return {
      id: doc.id,
      eventId: d.eventId || '',
      name: d.name || '',
      rayon: validRayon(d.rayon, cfg.themes),
      quantite: Math.max(1, Math.min(999, Math.round(Number(d.quantite) || 1))),
      achete: d.achete === true,
      ajoutePar: d.ajoutePar || '',
      modifiePar: d.modifiePar || '',
      jour: d.jour || '',
      repas: slotOf(d.repas, cfg.eventCats),
      partie: d.partie || '',
      commentaire: d.commentaire || '',
      qteNombre: typeof d.qteNombre === 'number' && Number.isFinite(d.qteNombre) ? d.qteNombre : null,
      qteUnite: d.qteUnite || '',
      blocId: d.blocId || '',
      ordre: (typeof d.ordre === 'number' && Number.isInteger(d.ordre) && d.ordre >= 0 && d.ordre <= 100000) ? d.ordre : null,
    };
  }

  function serializeMealTitle(doc) {
    const d = doc.data() || {};
    return {
      id: doc.id,
      eventId: d.eventId || '',
      jour: d.jour || '',
      repas: mapRepasType(d.repas) || 'Midi',
      titre: d.titre || '',
      partie: validPart(d.partie) || 'Plat',
      preparation: d.preparation || '',
    };
  }

  // Créneau repas d'un article d'événement : nouveau vocabulaire (Dîner…)
  // prioritaire, repli sur la validation historique (catégories du foyer).
  function slotOf(v, cats) {
    const m = mapRepasType(v);
    if (MEAL_TYPES.includes(m)) return m;
    return validSlot(v, cats);
  }

  function serializeEventBlock(doc) {
    const d = doc.data() || {};
    return {
      id: doc.id,
      eventId: d.eventId || '',
      jour: d.jour || '',
      repas: mapRepasType(d.repas) || '',
      titre: d.titre || '',
      categorie: RECETTE_CATS.includes(d.categorie) ? d.categorie : 'Plat',
      recetteId: d.recetteId || '',
      personnes: Math.max(1, Math.min(99, Math.round(Number(d.personnes) || 4))),
      preparation: d.preparation || '',
      ordre: Number(d.ordre) || 0,
    };
  }

  function serializePlanningMeal(doc) {
    const d = doc.data() || {};
    return {
      id: doc.id,
      date: d.date || '',
      type: MEAL_TYPES.includes(d.type) ? d.type : 'Midi',
      ordre: Number(d.ordre) || 0,
    };
  }

  function serializePlanningPlacement(doc, recById) {
    const d = doc.data() || {};
    const rec = recById ? recById.get(d.recetteId) : null;
    return {
      id: doc.id,
      repasId: d.repasId || '',
      date: d.date || '',
      recetteId: d.recetteId || '',
      recette: rec ? (rec.recette || '') : '',
      categorie: rec && RECETTE_CATS.includes(rec.categorie) ? rec.categorie : 'Plat',
      personnes: Math.max(1, Math.min(99, Math.round(Number(d.personnes) || 4))),
      aAcheter: d.aAcheter === true,
      // 6e série : ingrédients exclus du récap pour ce placement
      // (identifiants d'ingrédients de la recette) — défaut : aucun.
      ingredientsExclus: Array.isArray(d.ingredientsExclus)
        ? d.ingredientsExclus.filter((x) => typeof x === 'string' && x.length >= 1 && x.length <= 128).slice(0, 200)
        : [],
      // 7e série : quantités ajustées pour ce placement
      // ({ identifiant d'ingrédient : quantité totale }) — défaut : aucune.
      ingredientsAjustes: sanitizeQtyMap(d.ingredientsAjustes),
      ordre: Number(d.ordre) || 0,
    };
  }

  // ---------- Shared Domain Operations (REST + MCP) ----------
  const ops = {
    async getContext(agent) {
      return {
        agent: agent.label,
        authorName: agent.authorName,
        householdId: agent.householdId,
        householdName: agent.cfg.householdName || "",
        role: agent.role,
        canWrite: agent.canWrite,
        ownerEmail: agent.ownerEmail,
        scope: agent.scope,
        eventId: agent.eventId,
        themes: agent.cfg.themes,
        eventCats: agent.cfg.eventCats,
        meals: MEALS,
        parts: PARTS,
        stores: Array.isArray(agent.cfg.stores) ? agent.cfg.stores : [],
        paniers: validPaniersOf(agent.cfg),
        frequences: FREQUENCES,
        categoriesRecettes: RECETTE_CATS,
        unitesIngredients: ING_UNITS,
        unitesArticles: COURSE_UNITS,
        mealTypes: MEAL_TYPES,
      };
    },

    async listCourses(agent, filters = {}) {
      requireFullScope(agent);
      const snap = await db.collection('courses').where('householdId', '==', agent.householdId).get();
      let items = snap.docs.map(serializeCourse);

      const rayonFilter = filters.rayon || filters.theme;
      if (rayonFilter && rayonFilter !== 'Tous') {
        const rf = foldText(rayonFilter);
        items = items.filter((it) => foldText(it.theme) === rf);
      }
      if (filters.aAcheter === true || filters.aAcheter === 'true' || filters.aAcheter === '1') {
        items = items.filter((it) => it.nb > 0);
      } else if (filters.aAcheter === false || filters.aAcheter === 'false' || filters.aAcheter === '0') {
        items = items.filter((it) => it.nb === 0);
      }
      if (filters.panier && filters.panier !== 'Tous') {
        const pf = foldText(filters.panier);
        items = items.filter((it) => foldText(it.panier) === pf);
      }
      if (filters.frequence && filters.frequence !== 'Toutes') {
        const ff = foldText(filters.frequence);
        items = items.filter((it) => foldText(it.frequence) === ff);
      }
      if (filters.q) {
        const q = foldText(filters.q);
        items = items.filter((it) => foldText(it.article).includes(q) || foldText(it.notes).includes(q));
      }

      items.sort((a, b) => a.theme.localeCompare(b.theme, 'fr') || a.article.localeCompare(b.article, 'fr'));
      return { count: items.length, items };
    },

    async upsertCourses(agent, rawItems) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const arr = Array.isArray(rawItems) ? rawItems : [rawItems];
      if (!arr.length || arr.length > 50) {
        throw httpError(400, 'Fournis entre 1 et 50 articles.');
      }

      const snap = await db.collection('courses').where('householdId', '==', agent.householdId).get();
      const byFoldedName = new Map();
      for (const doc of snap.docs) {
        const d = doc.data() || {};
        byFoldedName.set(foldText(d.article), { ref: doc.ref, id: doc.id, data: d });
      }

      const now = FieldValue.serverTimestamp();
      const batch = db.batch();
      const results = [];
      let created = 0;
      let updated = 0;

      for (const raw of arr) {
        if (!raw || typeof raw !== 'object') throw httpError(400, 'Article invalide.');
        const article = cleanStr(raw.article || raw.name, 200);
        if (!article) throw httpError(400, 'Nom de l’article manquant.');
        const key = foldText(article);
        const existing = byFoldedName.get(key);
        const mode = raw.mode === 'add' ? 'add' : 'set';

        if (existing) {
          const curNb = Math.max(0, Math.min(999, Math.round(Number(existing.data.nb) || 0)));
          let nextNb;
          if (raw.nb !== undefined) {
            const delta = Math.round(Number(raw.nb) || 0);
            nextNb = mode === 'add' ? curNb + delta : delta;
          } else {
            nextNb = mode === 'add' ? curNb + 1 : Math.max(1, curNb);
          }
          nextNb = Math.max(0, Math.min(999, nextNb));

          const upd = { nb: nextNb, updatedAt: now };
          if (raw.quantite !== undefined) upd.quantite = cleanStr(raw.quantite, 100);
          const bQn = cleanQteNombre(raw.qteNombre);
          const bQu = cleanQteUnite(raw.qteUnite);
          if (bQn !== undefined) upd.qteNombre = bQn;
          if (bQu !== undefined) upd.qteUnite = bQu;
          if (raw.quantite === undefined && (bQn !== undefined || bQu !== undefined)) {
            upd.quantite = composeQuantite(
              bQn !== undefined ? bQn : existing.data.qteNombre,
              bQu !== undefined ? bQu : (existing.data.qteUnite || ''));
          }
          if (raw.theme !== undefined || raw.rayon !== undefined) {
            upd.theme = validRayon(raw.theme !== undefined ? raw.theme : raw.rayon, agent.cfg.themes);
          }
          if (raw.frequence !== undefined && FREQUENCES.includes(raw.frequence)) {
            upd.frequence = raw.frequence;
          }
          if (raw.notes !== undefined) upd.notes = cleanStr(raw.notes, 1000);
          if (nextNb === 0) {
            upd.panier = 'Vide';
          } else if (raw.panier !== undefined && validPaniersOf(agent.cfg).includes(raw.panier)) {
            upd.panier = raw.panier;
          }

          batch.update(existing.ref, upd);
          const merged = { ...existing.data, ...upd };
          existing.data = merged;
          updated += 1;
          results.push({
            action: 'updated',
            item: {
              id: existing.id,
              nb: nextNb,
              article: merged.article,
              quantite: merged.quantite || '',
              qteNombre: typeof merged.qteNombre === 'number' ? merged.qteNombre : null,
              qteUnite: merged.qteUnite || '',
              panier: merged.panier || 'Vide',
              theme: merged.theme || 'Autre',
              frequence: merged.frequence || 'Non définie',
              notes: merged.notes || '',
              ajoutePar: merged.ajoutePar || '',
            },
          });
        } else {
          const nb = raw.nb !== undefined
            ? Math.max(0, Math.min(999, Math.round(Number(raw.nb) || 0)))
            : 1;
          const panier = nb === 0 ? 'Vide' : (validPaniersOf(agent.cfg).includes(raw.panier) ? raw.panier : 'Vide');
          const theme = validRayon(raw.theme !== undefined ? raw.theme : raw.rayon, agent.cfg.themes);
          const frequence = FREQUENCES.includes(raw.frequence) ? raw.frequence : 'Non définie';
          const cQn = cleanQteNombre(raw.qteNombre);
          const cQu = cleanQteUnite(raw.qteUnite);
          const docData = {
            householdId: agent.householdId,
            nb,
            article,
            quantite: raw.quantite !== undefined ? cleanStr(raw.quantite, 100) : composeQuantite(cQn, cQu),
            qteNombre: cQn === undefined ? null : cQn,
            qteUnite: cQu === undefined ? '' : cQu,
            panier,
            theme,
            frequence,
            notes: cleanStr(raw.notes, 1000),
            ajoutePar: agent.authorName,
            image: '',
            createdByUid: `agent:${agent.id}`.slice(0, 128),
            createdAt: now,
            updatedAt: now,
          };
          const newRef = db.collection('courses').doc();
          batch.set(newRef, docData);
          byFoldedName.set(key, { ref: newRef, id: newRef.id, data: docData });
          created += 1;
          results.push({
            action: 'created',
            item: {
              id: newRef.id,
              nb,
              article,
              quantite: docData.quantite,
              qteNombre: docData.qteNombre,
              qteUnite: docData.qteUnite,
              panier,
              theme,
              frequence,
              notes: docData.notes,
              ajoutePar: docData.ajoutePar,
            },
          });
        }
      }

      await batch.commit();
      return { created, updated, items: results };
    },

    async updateCourse(agent, rawId, fields = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('courses').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Article introuvable.');
      }

      const cur = snap.data() || {};
      const upd = { updatedAt: FieldValue.serverTimestamp() };
      if (fields.article !== undefined) {
        const a = cleanStr(fields.article, 200);
        if (!a) throw httpError(400, 'Nom de l’article manquant.');
        upd.article = a;
      }
      if (fields.nb !== undefined) {
        upd.nb = Math.max(0, Math.min(999, Math.round(Number(fields.nb) || 0)));
      }
      if (fields.quantite !== undefined) upd.quantite = cleanStr(fields.quantite, 100);
      const pQn = cleanQteNombre(fields.qteNombre);
      const pQu = cleanQteUnite(fields.qteUnite);
      if (pQn !== undefined) upd.qteNombre = pQn;
      if (pQu !== undefined) upd.qteUnite = pQu;
      if (fields.quantite === undefined && (pQn !== undefined || pQu !== undefined)) {
        upd.quantite = composeQuantite(
          pQn !== undefined ? pQn : cur.qteNombre,
          pQu !== undefined ? pQu : (cur.qteUnite || ''));
      }
      if (fields.theme !== undefined || fields.rayon !== undefined) {
        upd.theme = validRayon(fields.theme !== undefined ? fields.theme : fields.rayon, agent.cfg.themes);
      }
      if (fields.frequence !== undefined) {
        if (!FREQUENCES.includes(fields.frequence)) throw httpError(400, 'Fréquence invalide.');
        upd.frequence = fields.frequence;
      }
      if (fields.notes !== undefined) upd.notes = cleanStr(fields.notes, 1000);
      const effectiveNb = upd.nb !== undefined ? upd.nb : cur.nb;
      if (effectiveNb === 0) {
        upd.panier = 'Vide';
      } else if (fields.panier !== undefined) {
        if (!validPaniersOf(agent.cfg).includes(fields.panier)) throw httpError(400, 'Panier invalide.');
        upd.panier = fields.panier;
      }

      await ref.update(upd);
      return serializeCourse({ id, data: () => ({ ...cur, ...upd }) });
    },

    async deleteCourse(agent, rawId) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('courses').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Article introuvable.');
      }
      await ref.delete();
      return { deleted: true, id };
    },

    async listRecettes(agent, filters = {}) {
      requireFullScope(agent);
      const [recSnap, ingSnap] = await Promise.all([
        db.collection('recettes').where('householdId', '==', agent.householdId).get(),
        db.collection('recetteIngredients').where('householdId', '==', agent.householdId).get(),
      ]);

      const cleanIngOrdre = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100000) ? Math.round(v) : null;
      const sortRecetteIngs = (arr) => arr.sort((a, b) => {
        const hasA = a.ordre != null, hasB = b.ordre != null;
        if (hasA && hasB && a.ordre !== b.ordre) return a.ordre - b.ordre;
        if (hasA !== hasB) return hasA ? -1 : 1;
        return String(a.rayon || '').localeCompare(String(b.rayon || '')) || String(a.name || '').localeCompare(String(b.name || ''));
      });
      const ingsByRecette = new Map();
      for (const doc of ingSnap.docs) {
        const d = doc.data() || {};
        const rid = d.recetteId || '';
        if (!ingsByRecette.has(rid)) ingsByRecette.set(rid, []);
        ingsByRecette.get(rid).push({
          id: doc.id,
          recetteId: rid,
          name: d.name || '',
          base: Number(d.base) || 0,
          unit: d.unit || '',
          rayon: d.rayon || 'Autre',
          mode: d.mode === 'ajusté' ? 'ajusté' : 'suivi',
          adj: Number(d.adj) || 0,
          ordre: cleanIngOrdre(d.ordre),
        });
      }
      for (const arr of ingsByRecette.values()) sortRecetteIngs(arr);

      let items = recSnap.docs.map((doc) => serializeRecette(doc, ingsByRecette));
      if (filters.categorie && filters.categorie !== 'Toutes') {
        const cf = foldText(filters.categorie);
        items = items.filter((r) => foldText(r.categorie) === cf);
      }
      if (filters.aAcheter === true || filters.aAcheter === 'true' || filters.aAcheter === '1') {
        items = items.filter((r) => r.aAcheter === true);
      } else if (filters.aAcheter === false || filters.aAcheter === 'false' || filters.aAcheter === '0') {
        items = items.filter((r) => r.aAcheter === false);
      }
      if (filters.q) {
        const q = foldText(filters.q);
        items = items.filter((r) => foldText(r.recette).includes(q) || foldText(r.occasion).includes(q));
      }
      items.sort((a, b) => a.recette.localeCompare(b.recette, 'fr'));
      return { count: items.length, items };
    },

    async createRecette(agent, body = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const recette = cleanStr(body.recette || body.name, 200);
      if (!recette) throw httpError(400, 'Nom de la recette manquant.');
      const categorie = RECETTE_CATS.includes(body.categorie) ? body.categorie : 'Plat';
      const statut = RECETTE_STATUTS.includes(body.statut) ? body.statut : 'Idée';
      let ingredientsExclus;
      if (body.ingredientsExclus !== undefined) {
        ingredientsExclus = cleanIdList(body.ingredientsExclus);
        if (ingredientsExclus === null) throw httpError(400, 'ingredientsExclus invalide (liste d’identifiants, 200 max).');
      }
      let ingredientsAjustes;
      if (body.ingredientsAjustes !== undefined) {
        ingredientsAjustes = cleanQtyMap(body.ingredientsAjustes);
        if (ingredientsAjustes === null) throw httpError(400, 'ingredientsAjustes invalide (carte identifiant → quantité totale, 200 entrées max, valeurs 0..1000000).');
      }
      const now = FieldValue.serverTimestamp();
      const recRef = db.collection('recettes').doc();
      const recData = {
        householdId: agent.householdId,
        aAcheter: body.aAcheter === true,
        recette,
        categorie,
        statut,
        jour: validDay(body.jour),
        occasion: cleanStr(body.occasion, 200),
        portions: cleanStr(body.portions != null ? body.portions : '4', 40),
        ingredients: '',
        etapes: String(body.etapes == null ? '' : body.etapes).slice(0, 10000),
        ...(ingredientsExclus !== undefined ? { ingredientsExclus } : {}),
        ...(ingredientsAjustes !== undefined ? { ingredientsAjustes } : {}),
        ajoutePar: agent.authorName,
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };

      const batch = db.batch();
      batch.set(recRef, recData);
      const createdIngs = [];
      const rawIngs = Array.isArray(body.ingredients) ? body.ingredients.slice(0, 60) : [];
      let ingIdx = 0;
      for (const ing of rawIngs) {
        if (!ing || typeof ing !== 'object') continue;
        const name = cleanStr(ing.name, 200);
        const base = Number(ing.base);
        if (!name || !(base >= 0.0001 && base <= 100000)) continue;
        const unit = ING_UNITS.includes(String(ing.unit || '')) ? String(ing.unit || '') : '';
        const rayon = validRayon(ing.rayon, agent.cfg.themes);
        const ordre = Math.min(100000, ingIdx++);
        const ingRef = db.collection('recetteIngredients').doc();
        const ingData = {
          householdId: agent.householdId,
          recetteId: recRef.id,
          name,
          base: Math.round(base * 10000) / 10000,
          unit,
          rayon,
          mode: 'suivi',
          adj: 0,
          ordre,
          createdByUid: `agent:${agent.id}`.slice(0, 128),
          createdAt: now,
          updatedAt: now,
        };
        batch.set(ingRef, ingData);
        createdIngs.push({ id: ingRef.id, recetteId: recRef.id, name, base: ingData.base, unit, rayon, mode: 'suivi', adj: 0, ordre });
      }
      await batch.commit();

      const map = new Map([[recRef.id, createdIngs]]);
      return serializeRecette({ id: recRef.id, data: () => recData }, map);
    },

    async updateRecette(agent, rawId, fields = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recettes').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Recette introuvable.');
      }

      const upd = { updatedAt: FieldValue.serverTimestamp() };
      if (fields.recette !== undefined || fields.name !== undefined) {
        const r = cleanStr(fields.recette !== undefined ? fields.recette : fields.name, 200);
        if (!r) throw httpError(400, 'Nom de la recette manquant.');
        upd.recette = r;
      }
      if (fields.aAcheter !== undefined) upd.aAcheter = fields.aAcheter === true;
      if (fields.categorie !== undefined) {
        if (!RECETTE_CATS.includes(fields.categorie)) throw httpError(400, 'Catégorie invalide.');
        upd.categorie = fields.categorie;
      }
      if (fields.statut !== undefined) {
        if (!RECETTE_STATUTS.includes(fields.statut)) throw httpError(400, 'Statut invalide.');
        upd.statut = fields.statut;
      }
      if (fields.portions !== undefined) upd.portions = cleanStr(fields.portions, 40);
      if (fields.jour !== undefined) upd.jour = validDay(fields.jour);
      if (fields.occasion !== undefined) upd.occasion = cleanStr(fields.occasion, 200);
      if (fields.etapes !== undefined) upd.etapes = String(fields.etapes == null ? '' : fields.etapes).slice(0, 10000);
      if (fields.ingredientsExclus !== undefined) {
        const list = cleanIdList(fields.ingredientsExclus);
        if (list === null) throw httpError(400, 'ingredientsExclus invalide (liste d’identifiants, 200 max).');
        upd.ingredientsExclus = list;
      }
      if (fields.ingredientsAjustes !== undefined) {
        const map = cleanQtyMap(fields.ingredientsAjustes);
        if (map === null) throw httpError(400, 'ingredientsAjustes invalide (carte identifiant → quantité totale, 200 entrées max, valeurs 0..1000000).');
        upd.ingredientsAjustes = map;
      }

      await ref.update(upd);
      const ingSnap = await db.collection('recetteIngredients').where('recetteId', '==', id).get();
      const ings = ingSnap.docs.map((doc) => {
        const d = doc.data() || {};
        return {
          id: doc.id, recetteId: id, name: d.name || '', base: Number(d.base) || 0,
          unit: d.unit || '', rayon: d.rayon || 'Autre', mode: d.mode === 'ajusté' ? 'ajusté' : 'suivi', adj: Number(d.adj) || 0,
          ordre: (typeof d.ordre === 'number' && Number.isFinite(d.ordre) && d.ordre >= 0 && d.ordre <= 100000) ? Math.round(d.ordre) : null,
        };
      }).sort((a, b) => {
        const hasA = a.ordre != null, hasB = b.ordre != null;
        if (hasA && hasB && a.ordre !== b.ordre) return a.ordre - b.ordre;
        if (hasA !== hasB) return hasA ? -1 : 1;
        return String(a.rayon || '').localeCompare(String(b.rayon || '')) || String(a.name || '').localeCompare(String(b.name || ''));
      });
      return serializeRecette({ id, data: () => ({ ...(snap.data() || {}), ...upd }) }, new Map([[id, ings]]));
    },

    async deleteRecette(agent, rawId) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recettes').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Recette introuvable.');
      }
      const existingPhotos = (snap.data() || {}).photos;
      const ingSnap = await db.collection('recetteIngredients').where('recetteId', '==', id).get();
      const batch = db.batch();
      for (const doc of ingSnap.docs) batch.delete(doc.ref);
      batch.delete(ref);
      await batch.commit();
      if (mediaService && Array.isArray(existingPhotos) && existingPhotos.length) {
        await mediaService.deleteAllRecettePhotos(agent.householdId, id, existingPhotos).catch(() => {});
      }
      return { deleted: true, id, deletedIngredients: ingSnap.size };
    },

    async addRecettePhoto(agent, rawRecetteId, input) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      if (!mediaService) throw httpError(503, 'Stockage média non configuré.');
      return mediaService.addRecettePhoto(agent.householdId, rawRecetteId, input);
    },

    async reorderRecettePhotos(agent, rawRecetteId, payload) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      if (!mediaService) throw httpError(503, 'Stockage média non configuré.');
      return mediaService.reorderRecettePhotos(agent.householdId, rawRecetteId, payload);
    },

    async deleteRecettePhoto(agent, rawRecetteId, rawPhotoId) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      if (!mediaService) throw httpError(503, 'Stockage média non configuré.');
      return mediaService.deleteRecettePhoto(agent.householdId, rawRecetteId, rawPhotoId);
    },

    async addRecetteIngredient(agent, rawRecetteId, ing = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const recetteId = cleanDocId(rawRecetteId);
      if (!recetteId) throw httpError(400, 'Identifiant de recette invalide.');
      const recSnap = await db.collection('recettes').doc(recetteId).get();
      if (!recSnap.exists || (recSnap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Recette introuvable.');
      }
      const name = cleanStr(ing.name, 200);
      const base = Number(ing.base);
      if (!name) throw httpError(400, 'Nom de l’ingrédient manquant.');
      if (!(base >= 0.0001 && base <= 100000)) throw httpError(400, 'Quantité par personne invalide.');
      const unit = ING_UNITS.includes(String(ing.unit || '')) ? String(ing.unit || '') : '';
      const rayon = validRayon(ing.rayon, agent.cfg.themes);
      let ordre;
      if (ing.ordre !== undefined && ing.ordre !== null) {
        if (typeof ing.ordre !== 'number' || !Number.isInteger(ing.ordre) || ing.ordre < 0 || ing.ordre > 100000) {
          throw httpError(400, 'ordre invalide (entier 0..100000).');
        }
        ordre = ing.ordre;
      }
      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: agent.householdId,
        recetteId,
        name,
        base: Math.round(base * 10000) / 10000,
        unit,
        rayon,
        mode: ing.mode === 'ajusté' ? 'ajusté' : 'suivi',
        adj: ing.mode === 'ajusté' ? Math.max(0, Math.min(1000000, Number(ing.adj) || 0)) : 0,
        ...(ordre !== undefined ? { ordre } : {}),
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('recetteIngredients').add(data);
      return { id: ref.id, recetteId, name, base: data.base, unit, rayon, mode: data.mode, adj: data.adj, ordre: ordre !== undefined ? ordre : null };
    },

    async updateRecetteIngredient(agent, rawRecetteId, rawIngId, fields = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const recetteId = cleanDocId(rawRecetteId);
      const ingId = cleanDocId(rawIngId);
      if (!recetteId || !ingId) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recetteIngredients').doc(ingId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).recetteId !== recetteId || (snap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Ingrédient introuvable dans cette recette.');
      }
      const cur = snap.data() || {};
      const upd = { updatedAt: FieldValue.serverTimestamp() };
      if (fields.name !== undefined) {
        const n = cleanStr(fields.name, 200);
        if (!n) throw httpError(400, 'Nom de l’ingrédient manquant.');
        upd.name = n;
      }
      if (fields.base !== undefined) {
        const b = Number(fields.base);
        if (!(b >= 0.0001 && b <= 100000)) throw httpError(400, 'Quantité par personne invalide.');
        upd.base = Math.round(b * 10000) / 10000;
      }
      if (fields.unit !== undefined && ING_UNITS.includes(String(fields.unit || ''))) {
        upd.unit = String(fields.unit || '');
      }
      if (fields.rayon !== undefined) upd.rayon = validRayon(fields.rayon, agent.cfg.themes);
      if (fields.mode !== undefined) upd.mode = fields.mode === 'ajusté' ? 'ajusté' : 'suivi';
      if (fields.adj !== undefined) upd.adj = Math.max(0, Math.min(1000000, Number(fields.adj) || 0));
      if (fields.ordre !== undefined && fields.ordre !== null) {
        if (typeof fields.ordre !== 'number' || !Number.isInteger(fields.ordre) || fields.ordre < 0 || fields.ordre > 100000) {
          throw httpError(400, 'ordre invalide (entier 0..100000).');
        }
        upd.ordre = fields.ordre;
      }
      if ((upd.mode !== undefined ? upd.mode : cur.mode) === 'suivi') upd.adj = 0;

      await ref.update(upd);
      const merged = { ...cur, ...upd };
      return {
        id: ingId, recetteId, name: merged.name, base: merged.base,
        unit: merged.unit, rayon: merged.rayon, mode: merged.mode, adj: merged.adj,
        ordre: (typeof merged.ordre === 'number' && Number.isFinite(merged.ordre) && merged.ordre >= 0 && merged.ordre <= 100000) ? Math.round(merged.ordre) : null,
      };
    },

    async deleteRecetteIngredient(agent, rawRecetteId, rawIngId) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const recetteId = cleanDocId(rawRecetteId);
      const ingId = cleanDocId(rawIngId);
      if (!recetteId || !ingId) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recetteIngredients').doc(ingId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).recetteId !== recetteId || (snap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Ingrédient introuvable dans cette recette.');
      }
      await ref.delete();
      return { deleted: true, id: ingId };
    },

    async getRecap(agent) {
      requireFullScope(agent);
      const [coursesSnap, recSnap, ingSnap, planMealsSnap, planPlSnap] = await Promise.all([
        db.collection('courses').where('householdId', '==', agent.householdId).get(),
        db.collection('recettes').where('householdId', '==', agent.householdId).get(),
        db.collection('recetteIngredients').where('householdId', '==', agent.householdId).get(),
        db.collection('planningMeals').where('householdId', '==', agent.householdId).get(),
        db.collection('planningPlacements').where('householdId', '==', agent.householdId).get(),
      ]);

      const checkedRecettes = new Map();
      const recById = new Map();
      for (const doc of recSnap.docs) {
        const d = doc.data() || {};
        recById.set(doc.id, d);
        if (d.aAcheter === true) {
          checkedRecettes.set(doc.id, {
            name: d.recette || '',
            pers: personsOf(d.portions),
            excl: Array.isArray(d.ingredientsExclus)
              ? d.ingredientsExclus.filter((x) => typeof x === 'string' && x.length >= 1 && x.length <= 128).slice(0, 200)
              : [],
            ingredientsAjustes: sanitizeQtyMap(d.ingredientsAjustes),
          });
        }
      }

      const merged = {};
      const order = [];
      const byName = {};

      const addLine = (ing, q, source) => {
        const unit = ing.unit || '';
        const name = String(ing.name || '').trim();
        const nk = name.toLowerCase();
        const key = `${nk}|${unit}`;
        if (!merged[key]) {
          merged[key] = { name, unit, rayon: ing.rayon || 'Autre', total: 0, sources: [] };
          order.push(key);
          (byName[nk] = byName[nk] || []).push(merged[key]);
        }
        merged[key].total += q;
        merged[key].sources.push(source);
      };

      for (const doc of ingSnap.docs) {
        const ing = doc.data() || {};
        const rec = checkedRecettes.get(ing.recetteId);
        if (!rec) continue;
        if (rec.excl.includes(doc.id)) continue;
        const q = recetteBuyIngQty(rec, { ...ing, id: doc.id }, rec.pers);
        if (Math.round(q * 1e6) <= 0) continue;
        addLine(ing, q, { type: 'recette', name: rec.name, qty: Math.round(q * 100) / 100 });
      }

      // Placements du semainier cochés « à acheter » (#119) : ils S'AJOUTENT aux
      // recettes cochées du catalogue (décision de Ludovic, aucun dédoublonnage
      // entre les deux mécanismes). Quantités recalculées au nombre de
      // personnes du placement ; un ingrédient « ajusté » garde sa quantité
      // absolue, comme pour le mécanisme catalogue.
      const mealById = new Map(planMealsSnap.docs.map((doc) => [doc.id, doc.data() || {}]));
      const ingsByRecette = new Map();
      for (const doc of ingSnap.docs) {
        const ing = doc.data() || {};
        if (!ingsByRecette.has(ing.recetteId)) ingsByRecette.set(ing.recetteId, []);
        // L'identifiant du document est joint : la sélection
        // d'ingrédients d'un placement (ingredientsExclus, 6e série)
        // référence les ingrédients par leur identifiant.
        ingsByRecette.get(ing.recetteId).push({ ...ing, id: doc.id });
      }
      for (const doc of planPlSnap.docs) {
        const p = doc.data() || {};
        if (p.aAcheter !== true) continue;
        const rec = recById.get(p.recetteId);
        if (!rec) continue;
        const meal = mealById.get(p.repasId) || {};
        const pers = Math.max(1, Math.min(99, Math.round(Number(p.personnes) || 4)));
        const label = `${rec.recette || ''} · ${meal.date || p.date || ''} ${meal.type || ''}`.trim();
        // 6e série : seuls les ingrédients NON exclus du placement
        // entrent dans le récap (même calcul que l'app cliente).
        // 7e série : une quantité ajustée propre au placement
        // (ingredientsAjustes) remplace la quantité calculée — calcul
        // partagé planPlacementIngQty, identique à celui de l'app.
        // Le document est lu BRUT : la carte d'ajustements est assainie
        // ici avant exploitation (audit de la 7e série — les règles ne
        // bornent pas les valeurs, l'assainissement à la lecture est la
        // parade, il doit couvrir CE chemin comme les autres).
        const pSan = { ...p, ingredientsAjustes: sanitizeQtyMap(p.ingredientsAjustes) };
        const excl = Array.isArray(p.ingredientsExclus) ? p.ingredientsExclus : [];
        for (const ing of ingsByRecette.get(p.recetteId) || []) {
          if (excl.includes(ing.id)) continue;
          const q = planPlacementIngQty(pSan, ing, pers);
          if (Math.round(q * 1e6) <= 0) continue;
          addLine(ing, q, { type: 'planning', name: label, qty: Math.round(q * 100) / 100 });
        }
      }

      for (const doc of coursesSnap.docs) {
        const c = doc.data() || {};
        const nb = Math.max(0, Math.round(Number(c.nb) || 0));
        if (nb <= 0) continue;
        const name = String(c.article || '').trim();
        const nk = name.toLowerCase();
        const p = (typeof c.qteNombre === 'number' && c.qteNombre > 0)
          ? { qty: c.qteNombre, unit: c.qteUnite || 'pièce' }
          : parseCourseQty(c.quantite);
        let done = false;
        if (p) {
          const candidates = byName[nk] || [];
          for (const cand of candidates) {
            const conv = convertUnit(p.qty, p.unit, cand.unit);
            if (conv != null) {
              cand.total += conv * nb;
              cand.sources.push({ type: 'courses', name: 'Courses', qty: Math.round(conv * nb * 100) / 100, rawQty: c.quantite || '', nb });
              done = true;
              break;
            }
          }
          if (!done) {
            const key = `direct|${nk}|${p.unit}`;
            if (!merged[key]) {
              merged[key] = { name, unit: p.unit, rayon: c.theme || 'Autre', total: 0, sources: [] };
              order.push(key);
              (byName[nk] = byName[nk] || []).push(merged[key]);
            }
            merged[key].total += p.qty * nb;
            merged[key].sources.push({ type: 'courses', name: 'Courses', qty: Math.round(p.qty * nb * 100) / 100, rawQty: c.quantite || '', nb });
            done = true;
          }
        }
        if (!done) {
          merged[`raw|${doc.id}`] = {
            name, unit: '', rayon: c.theme || 'Autre', total: null, rawQty: c.quantite || '', nb,
            sources: [{ type: 'courses', name: 'Courses', rawQty: c.quantite || '', nb }],
          };
          order.push(`raw|${doc.id}`);
        }
      }

      const byRayon = {};
      for (const k of order) {
        const m = merged[k];
        if (m.total !== null && Math.round(m.total * 1e6) === 0) continue;
        if (m.total !== null) m.total = Math.round(m.total * 100) / 100;
        (byRayon[m.rayon] = byRayon[m.rayon] || []).push(m);
      }

      const rayonOrder = agent.cfg.themes.slice();
      for (const ray of Object.keys(byRayon)) {
        if (!rayonOrder.includes(ray)) rayonOrder.push(ray);
      }
      const sections = [];
      for (const rayon of rayonOrder) {
        const lines = byRayon[rayon];
        if (!lines || !lines.length) continue;
        lines.sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
        sections.push({ rayon, items: lines });
      }
      return { sections, totalLines: sections.reduce((acc, s) => acc + s.items.length, 0) };
    },

    async listEvents(agent) {
      if (agent.scope === 'event') {
        const evSnap = await db.collection('events').doc(agent.eventId).get();
        if (!evSnap.exists) return { count: 0, events: [] };
        return { count: 1, events: [serializeEvent(evSnap, false)] };
      }
      const snap = await db.collection('events').where('householdId', '==', agent.householdId).get();
      const events = snap.docs
        .map((doc) => serializeEvent(doc, true))
        .sort((a, b) => String(a.created).localeCompare(String(b.created)));
      return { count: events.length, events };
    },

    async getEvent(agent, rawEventId) {
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists || (evSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      const [itemsSnap, titlesSnap, blocksSnap] = await Promise.all([
        db.collection('eventItems').where('eventId', '==', eventId).get(),
        db.collection('mealTitles').where('eventId', '==', eventId).get(),
        db.collection('eventRecipeBlocks').where('eventId', '==', eventId).get(),
      ]);
      const items = itemsSnap.docs
        .map((doc) => serializeEventItem(doc, agent.cfg))
        .sort((a, b) => {
          const ao = typeof a.ordre === 'number' ? a.ordre : null;
          const bo = typeof b.ordre === 'number' ? b.ordre : null;
          if (ao !== null && bo !== null) return ao - bo;
          if (ao !== null) return -1;
          if (bo !== null) return 1;
          return String(a.rayon).localeCompare(String(b.rayon), 'fr') || String(a.name).localeCompare(String(b.name), 'fr');
        });
      return {
        event: serializeEvent(evSnap, agent.scope === 'full'),
        items,
        mealTitles: titlesSnap.docs.map(serializeMealTitle),
        recipeBlocks: blocksSnap.docs.map(serializeEventBlock),
        themes: agent.cfg.themes,
        eventCats: agent.cfg.eventCats,
      };
    },

    async createEvent(agent, body = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const name = cleanStr(body.name, 200);
      if (!name) throw httpError(400, 'Nom de l’événement manquant.');
      let dateDebut = validDay(body.dateDebut);
      let dateFin = validDay(body.dateFin);
      if (dateDebut && !dateFin) dateFin = dateDebut;
      if (!dateDebut && dateFin) dateDebut = dateFin;
      if (dateDebut && dateFin < dateDebut) throw httpError(400, 'Date de fin avant la date de début.');
      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: agent.householdId,
        name,
        created: new Date().toISOString().slice(0, 16).replace('T', ' '),
        createdBy: agent.authorName,
        partageActif: false,
        expiration: '',
        dateDebut,
        dateFin,
        invitedEmails: [],
        invitedNames: {},
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('events').add(data);
      return serializeEvent({ id: ref.id, data: () => data }, true);
    },

    async updateEvent(agent, rawEventId, fields = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const eventId = cleanDocId(rawEventId);
      if (!eventId) throw httpError(400, 'Identifiant d’événement invalide.');
      const ref = db.collection('events').doc(eventId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      const cur = snap.data() || {};

      let dateDebut = fields.dateDebut !== undefined ? validDay(fields.dateDebut) : (cur.dateDebut || '');
      let dateFin = fields.dateFin !== undefined ? validDay(fields.dateFin) : (cur.dateFin || '');
      if (dateDebut && !dateFin) dateFin = dateDebut;
      if (!dateDebut && dateFin) dateDebut = dateFin;
      if (dateDebut && dateFin < dateDebut) throw httpError(400, 'Date de fin avant la date de début.');

      const upd = {
        dateDebut,
        dateFin,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (fields.name !== undefined) {
        const n = cleanStr(fields.name, 200);
        if (!n) throw httpError(400, 'Nom de l’événement manquant.');
        upd.name = n;
      }

      const batch = db.batch();
      batch.update(ref, upd);
      if (dateDebut !== (cur.dateDebut || '') || dateFin !== (cur.dateFin || '')) {
        const itemsSnap = await db.collection('eventItems').where('eventId', '==', eventId).get();
        for (const doc of itemsSnap.docs) {
          const it = doc.data() || {};
          if (isMealSlot(it.repas) && (!dateDebut || !it.jour || it.jour < dateDebut || it.jour > dateFin)) {
            batch.update(doc.ref, { jour: '', repas: 'À classer', partie: '', updatedAt: FieldValue.serverTimestamp() });
          }
        }
      }
      await batch.commit();
      return serializeEvent({ id: eventId, data: () => ({ ...cur, ...upd }) }, true);
    },

    async addEventItem(agent, rawEventId, body = {}) {
      requireWriteAccess(agent);
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists || (evSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      const ev = evSnap.data() || {};

      const name = cleanStr(body.name || body.article, 200);
      if (!name) throw httpError(400, 'Nom de l’article manquant.');
      const rayon = validRayon(body.rayon || body.theme, agent.cfg.themes);
      let repas = slotOf(body.repas, agent.cfg.eventCats);
      let jour = validDay(body.jour);
      if (isMealSlot(repas)) {
        if (!ev.dateDebut || !jour || jour < ev.dateDebut || jour > ev.dateFin) {
          repas = 'À classer';
          jour = '';
        }
      } else {
        jour = '';
      }
      const partie = isMealSlot(repas) ? (validPart(body.partie) || 'Plat') : '';
      const blocId = cleanDocId(body.blocId) || '';
      const quantite = Math.max(1, Math.min(999, Math.round(Number(body.quantite) || 1)));
      const commentaire = cleanStr(body.commentaire, 1000);

      const existingSnap = await db.collection('eventItems').where('eventId', '==', eventId).get();
      const existing = existingSnap.docs.find((doc) => {
        const it = doc.data() || {};
        if (norm(it.name) !== norm(name) || validRayon(it.rayon, agent.cfg.themes) !== rayon) return false;
        if (slotOf(it.repas, agent.cfg.eventCats) !== repas) return false;
        if (isMealSlot(repas)) return (it.jour || '') === jour && (it.partie || 'Plat') === partie;
        return true;
      });
      if (existing) {
        return { added: false, item: serializeEventItem(existing, agent.cfg) };
      }

      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: agent.householdId,
        eventId,
        name,
        rayon,
        quantite,
        achete: body.achete === true,
        ajoutePar: agent.authorName,
        modifiePar: '',
        jour,
        repas,
        image: '',
        partie,
        commentaire,
        blocId,
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('eventItems').add(data);
      return { added: true, item: serializeEventItem({ id: ref.id, data: () => data }, agent.cfg) };
    },

    async updateEventItem(agent, rawEventId, rawItemId, fields = {}) {
      requireWriteAccess(agent);
      const eventId = assertEventScope(agent, rawEventId);
      const itemId = cleanDocId(rawItemId);
      if (!itemId) throw httpError(400, 'Identifiant invalide.');

      const [evSnap, refSnap] = await Promise.all([
        db.collection('events').doc(eventId).get(),
        db.collection('eventItems').doc(itemId).get(),
      ]);
      if (!evSnap.exists || (evSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      if (!refSnap.exists || (refSnap.data() || {}).eventId !== eventId) {
        throw httpError(404, 'Article introuvable dans cet événement.');
      }

      const ev = evSnap.data() || {};
      const cur = refSnap.data() || {};
      const upd = {
        modifiePar: agent.authorName,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (fields.name !== undefined) {
        const n = cleanStr(fields.name, 200);
        if (!n) throw httpError(400, 'Nom de l’article manquant.');
        upd.name = n;
      }
      if (fields.rayon !== undefined || fields.theme !== undefined) {
        upd.rayon = validRayon(fields.rayon !== undefined ? fields.rayon : fields.theme, agent.cfg.themes);
      }
      if (fields.quantite !== undefined) {
        upd.quantite = Math.max(1, Math.min(999, Math.round(Number(fields.quantite) || 1)));
      }
      if (fields.achete !== undefined) upd.achete = fields.achete === true;
      const nextRepas = fields.repas !== undefined ? slotOf(fields.repas, agent.cfg.eventCats) : slotOf(cur.repas, agent.cfg.eventCats);
      upd.repas = nextRepas;
      if (fields.blocId !== undefined) upd.blocId = cleanDocId(fields.blocId) || '';
      const nextJour = fields.jour !== undefined ? validDay(fields.jour) : validDay(cur.jour);
      if (isMealSlot(nextRepas)) {
        if (!ev.dateDebut || !nextJour || nextJour < ev.dateDebut || nextJour > ev.dateFin) {
          throw httpError(400, 'Date hors des limites de l’événement.');
        }
        upd.jour = nextJour;
        upd.partie = validPart(fields.partie !== undefined ? fields.partie : cur.partie) || 'Plat';
      } else {
        upd.jour = '';
        upd.partie = '';
      }
      if (fields.commentaire !== undefined) upd.commentaire = cleanStr(fields.commentaire, 1000);

      await refSnap.ref.update(upd);
      return serializeEventItem({ id: itemId, data: () => ({ ...cur, ...upd }) }, agent.cfg);
    },

    async deleteEventItem(agent, rawEventId, rawItemId) {
      requireWriteAccess(agent);
      const eventId = assertEventScope(agent, rawEventId);
      const itemId = cleanDocId(rawItemId);
      if (!itemId) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('eventItems').doc(itemId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).eventId !== eventId || (snap.data() || {}).householdId !== agent.householdId) {
        throw httpError(404, 'Article introuvable dans cet événement.');
      }
      await ref.delete();
      return { deleted: true, id: itemId };
    },

    async setMealTitle(agent, rawEventId, body = {}) {
      requireWriteAccess(agent);
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists || (evSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      const ev = { id: evSnap.id, ...(evSnap.data() || {}) };
      // Les titres restent stockés dans l'ancien vocabulaire (Midi/Soir) : le
      // nouveau libellé « Dîner » est traduit avant validation/stockage, et
      // retraduit à la lecture (serializeMealTitle).
      const repasStore = mapRepasType(body.repas) === 'Dîner' ? 'Soir' : body.repas;
      const slot = validMealSlot(ev, body.jour, repasStore);
      const partie = validPart(body.partie) || 'Plat';
      const titre = cleanStr(body.titre, 200);
      const preparation = String(body.preparation == null ? '' : body.preparation).slice(0, 10000);

      const existingSnap = await db.collection('mealTitles').where('eventId', '==', eventId).get();
      const match = existingSnap.docs.find((doc) => {
        const d = doc.data() || {};
        return d.jour === slot.jour && d.repas === slot.repas && (validPart(d.partie) || 'Plat') === partie;
      });

      if (!titre && !preparation) {
        if (match) await match.ref.delete();
        return { deleted: Boolean(match), eventId, jour: slot.jour, repas: mapRepasType(slot.repas), partie };
      }
      if (match) {
        await match.ref.update({ titre, partie, preparation, updatedAt: FieldValue.serverTimestamp() });
        return { id: match.id, eventId, jour: slot.jour, repas: mapRepasType(slot.repas), partie, titre, preparation };
      }
      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: agent.householdId,
        eventId,
        jour: slot.jour,
        repas: slot.repas,
        titre,
        partie,
        preparation,
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('mealTitles').add(data);
      return { id: ref.id, eventId, jour: slot.jour, repas: mapRepasType(slot.repas), partie, titre, preparation };
    },

    async swapMeals(agent, rawEventId, body = {}) {
      requireWriteAccess(agent);
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists || (evSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      const ev = { id: evSnap.id, ...(evSnap.data() || {}) };
      const a = validMealSlot(ev, body.aJour, body.aRepas);
      const b = validMealSlot(ev, body.bJour, body.bRepas);
      if (a.jour === b.jour && a.repas === b.repas) throw httpError(400, 'Choisis un autre repas.');

      const [itemsSnap, titlesSnap] = await Promise.all([
        db.collection('eventItems').where('eventId', '==', eventId).get(),
        db.collection('mealTitles').where('eventId', '==', eventId).get(),
      ]);
      const batch = db.batch();
      let count = 0;
      const now = FieldValue.serverTimestamp();
      for (const doc of itemsSnap.docs) {
        const it = doc.data() || {};
        let dest = null;
        if (it.jour === a.jour && mapRepasType(it.repas) === mapRepasType(a.repas)) dest = b;
        else if (it.jour === b.jour && mapRepasType(it.repas) === mapRepasType(b.repas)) dest = a;
        if (dest) {
          batch.update(doc.ref, { jour: dest.jour, repas: mapRepasType(dest.repas), modifiePar: agent.authorName, updatedAt: now });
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
      return { swapped: true, updatedDocs: count };
    },

    async moveMealItems(agent, rawEventId, body = {}) {
      requireWriteAccess(agent);
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists || (evSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      const ev = { id: evSnap.id, ...(evSnap.data() || {}) };
      const a = validMealSlot(ev, body.aJour, body.aRepas);
      const b = validMealSlot(ev, body.bJour, body.bRepas);
      if (a.jour === b.jour && a.repas === b.repas) throw httpError(400, 'Choisis un autre repas.');

      const itemsSnap = await db.collection('eventItems').where('eventId', '==', eventId).get();
      const batch = db.batch();
      let count = 0;
      const now = FieldValue.serverTimestamp();
      for (const doc of itemsSnap.docs) {
        const it = doc.data() || {};
        if (it.jour === a.jour && mapRepasType(it.repas) === mapRepasType(a.repas)) {
          batch.update(doc.ref, { jour: b.jour, repas: mapRepasType(b.repas), modifiePar: agent.authorName, updatedAt: now });
          count++;
        }
      }
      if (count > 0) await batch.commit();
      return { moved: count };
    },

    async clearMeal(agent, rawEventId, body = {}) {
      requireWriteAccess(agent);
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists || (evSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Événement introuvable.');
      const ev = { id: evSnap.id, ...(evSnap.data() || {}) };
      const slot = validMealSlot(ev, body.jour, body.repas);

      const itemsSnap = await db.collection('eventItems').where('eventId', '==', eventId).get();
      const batch = db.batch();
      let count = 0;
      for (const doc of itemsSnap.docs) {
        const it = doc.data() || {};
        if (it.jour === slot.jour && mapRepasType(it.repas) === mapRepasType(slot.repas)) {
          batch.delete(doc.ref);
          count++;
        }
      }
      if (count > 0) await batch.commit();
      return { deleted: count };
    },

    // ---------- Semainier : repas et placements (#118 / #119) ----------
    async getPlanning(agent, filters = {}) {
      requireFullScope(agent);
      const today = new Date().toISOString().slice(0, 10);
      const from = validDay(filters.from) || shiftDate_(today, -7);
      const to = validDay(filters.to) || shiftDate_(today, 15);
      if (to < from) throw httpError(400, 'Plage de dates invalide : « to » précède « from ».');
      if (shiftDate_(from, 370) < to) throw httpError(400, 'Plage de dates trop large (370 jours maximum).');
      const [mealsSnap, plSnap, recSnap] = await Promise.all([
        db.collection('planningMeals').where('householdId', '==', agent.householdId).get(),
        db.collection('planningPlacements').where('householdId', '==', agent.householdId).get(),
        db.collection('recettes').where('householdId', '==', agent.householdId).get(),
      ]);
      const recById = new Map(recSnap.docs.map((doc) => [doc.id, doc.data() || {}]));
      const meals = mealsSnap.docs
        .map(serializePlanningMeal)
        .filter((m) => m.date >= from && m.date <= to)
        .sort((a, b) => a.date.localeCompare(b.date)
          || (MEAL_TYPES.indexOf(a.type) - MEAL_TYPES.indexOf(b.type))
          || (a.ordre - b.ordre));
      const mealIds = new Set(meals.map((m) => m.id));
      const plByMeal = new Map();
      for (const doc of plSnap.docs) {
        const p = serializePlanningPlacement(doc, recById);
        if (!mealIds.has(p.repasId)) continue;
        if (!plByMeal.has(p.repasId)) plByMeal.set(p.repasId, []);
        plByMeal.get(p.repasId).push(p);
      }
      for (const list of plByMeal.values()) list.sort((a, b) => a.ordre - b.ordre);
      const days = [];
      for (let d = from; d <= to; d = shiftDate_(d, 1)) {
        days.push({
          date: d,
          meals: meals.filter((m) => m.date === d).map((m) => ({ ...m, placements: plByMeal.get(m.id) || [] })),
        });
      }
      return { from, to, mealTypes: MEAL_TYPES, days };
    },

    async createPlanningMeal(agent, body = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const date = validDay(body.date);
      if (!date) throw httpError(400, 'Date du repas manquante ou invalide (YYYY-MM-DD).');
      const type = String(body.type || '').trim();
      if (!MEAL_TYPES.includes(type)) {
        throw httpError(400, `Type de repas invalide. Valeurs : ${MEAL_TYPES.join(', ')}.`);
      }
      const snap = await db.collection('planningMeals').where('householdId', '==', agent.householdId).get();
      const ordre = snap.docs.filter((doc) => (doc.data() || {}).date === date).length;
      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: agent.householdId,
        date,
        type,
        ordre,
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('planningMeals').add(data);
      return { ...serializePlanningMeal({ id: ref.id, data: () => data }), placements: [] };
    },

    async deletePlanningMeal(agent, rawMealId) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const mealId = cleanDocId(rawMealId);
      if (!mealId) throw httpError(400, 'Identifiant de repas invalide.');
      const ref = db.collection('planningMeals').doc(mealId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Repas introuvable.');
      const plSnap = await db.collection('planningPlacements').where('householdId', '==', agent.householdId).get();
      if (plSnap.docs.some((doc) => (doc.data() || {}).repasId === mealId)) {
        throw httpError(400, 'Repas non vide : retire d’abord ses recettes.');
      }
      await ref.delete();
      return { deleted: true, id: mealId };
    },

    async createPlacement(agent, body = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const repasId = cleanDocId(body.repasId);
      const recetteId = cleanDocId(body.recetteId);
      if (!repasId || !recetteId) throw httpError(400, 'repasId et recetteId sont requis.');
      const personnes = cleanPersonnes(body.personnes, 4);
      if (personnes === null) throw httpError(400, 'Nombre de personnes invalide (1 à 99).');
      let ingredientsExclus;
      if (body.ingredientsExclus !== undefined) {
        ingredientsExclus = cleanIdList(body.ingredientsExclus);
        if (ingredientsExclus === null) throw httpError(400, 'ingredientsExclus invalide (liste d’identifiants, 200 max).');
      }
      let ingredientsAjustes;
      if (body.ingredientsAjustes !== undefined) {
        ingredientsAjustes = cleanQtyMap(body.ingredientsAjustes);
        if (ingredientsAjustes === null) throw httpError(400, 'ingredientsAjustes invalide (carte identifiant → quantité totale, 200 entrées max, valeurs 0..1000000).');
      }
      const [mealSnap, recSnap] = await Promise.all([
        db.collection('planningMeals').doc(repasId).get(),
        db.collection('recettes').doc(recetteId).get(),
      ]);
      if (!mealSnap.exists || (mealSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Repas introuvable.');
      if (!recSnap.exists || (recSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Recette introuvable.');
      const meal = mealSnap.data() || {};
      const plSnap = await db.collection('planningPlacements').where('householdId', '==', agent.householdId).get();
      const ordre = plSnap.docs.filter((doc) => (doc.data() || {}).repasId === repasId).length;
      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: agent.householdId,
        repasId,
        date: meal.date || '',
        recetteId,
        personnes,
        aAcheter: body.aAcheter === true,
        ...(ingredientsExclus !== undefined ? { ingredientsExclus } : {}),
        ...(ingredientsAjustes !== undefined ? { ingredientsAjustes } : {}),
        ordre,
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('planningPlacements').add(data);
      const recById = new Map([[recetteId, recSnap.data() || {}]]);
      return serializePlanningPlacement({ id: ref.id, data: () => data }, recById);
    },

    async updatePlacement(agent, rawId, fields = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant de placement invalide.');
      const ref = db.collection('planningPlacements').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Placement introuvable.');
      const cur = snap.data() || {};
      const upd = { updatedAt: FieldValue.serverTimestamp() };
      if (fields.personnes !== undefined) {
        const p = cleanPersonnes(fields.personnes, null);
        if (p === null) throw httpError(400, 'Nombre de personnes invalide (1 à 99).');
        upd.personnes = p;
      }
      if (fields.aAcheter !== undefined) upd.aAcheter = fields.aAcheter === true;
      if (fields.ingredientsExclus !== undefined) {
        const list = cleanIdList(fields.ingredientsExclus);
        if (list === null) throw httpError(400, 'ingredientsExclus invalide (liste d’identifiants, 200 max).');
        upd.ingredientsExclus = list;
      }
      if (fields.ingredientsAjustes !== undefined) {
        const map = cleanQtyMap(fields.ingredientsAjustes);
        if (map === null) throw httpError(400, 'ingredientsAjustes invalide (carte identifiant → quantité totale, 200 entrées max, valeurs 0..1000000).');
        upd.ingredientsAjustes = map;
      }
      if (fields.ordre !== undefined) {
        const o = Number(fields.ordre);
        if (!Number.isFinite(o) || o < 0 || o > 100000) throw httpError(400, 'Ordre invalide.');
        upd.ordre = o;
      }
      await ref.update(upd);
      const recSnap = await db.collection('recettes').doc(cur.recetteId).get();
      const recById = new Map([[cur.recetteId, recSnap.exists ? (recSnap.data() || {}) : {}]]);
      return serializePlanningPlacement({ id, data: () => ({ ...cur, ...upd }) }, recById);
    },

    async movePlacement(agent, rawId, body = {}) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      const repasId = cleanDocId(body.repasId);
      if (!id || !repasId) throw httpError(400, 'Placement ou repas de destination invalide.');
      const [plSnap, mealSnap] = await Promise.all([
        db.collection('planningPlacements').doc(id).get(),
        db.collection('planningMeals').doc(repasId).get(),
      ]);
      if (!plSnap.exists || (plSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Placement introuvable.');
      if (!mealSnap.exists || (mealSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Repas de destination introuvable.');
      const meal = mealSnap.data() || {};
      const allSnap = await db.collection('planningPlacements').where('householdId', '==', agent.householdId).get();
      const ordre = allSnap.docs.filter((doc) => (doc.data() || {}).repasId === repasId).length;
      const upd = {
        repasId,
        date: meal.date || '',
        ordre,
        updatedAt: FieldValue.serverTimestamp(),
      };
      await plSnap.ref.update(upd);
      const cur = plSnap.data() || {};
      const recSnap = await db.collection('recettes').doc(cur.recetteId).get();
      const recById = new Map([[cur.recetteId, recSnap.exists ? (recSnap.data() || {}) : {}]]);
      return serializePlanningPlacement({ id, data: () => ({ ...cur, ...upd }) }, recById);
    },

    async deletePlacement(agent, rawId) {
      requireWriteAccess(agent);
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant de placement invalide.');
      const ref = db.collection('planningPlacements').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Placement introuvable.');
      await ref.delete();
      return { deleted: true, id };
    },

    async listRecettePlacements(agent, rawRecetteId, filters = {}) {
      requireFullScope(agent);
      const recetteId = cleanDocId(rawRecetteId);
      if (!recetteId) throw httpError(400, 'Identifiant de recette invalide.');
      const recSnap = await db.collection('recettes').doc(recetteId).get();
      if (!recSnap.exists || (recSnap.data() || {}).householdId !== agent.householdId) throw httpError(404, 'Recette introuvable.');
      const [mealsSnap, plSnap] = await Promise.all([
        db.collection('planningMeals').where('householdId', '==', agent.householdId).get(),
        db.collection('planningPlacements').where('householdId', '==', agent.householdId).get(),
      ]);
      const mealById = new Map(mealsSnap.docs.map((doc) => [doc.id, doc.data() || {}]));
      const today = new Date().toISOString().slice(0, 10);
      const onlyFuture = filters.futurs === true || filters.futurs === 'true' || filters.futurs === '1';
      const placements = plSnap.docs
        .filter((doc) => (doc.data() || {}).recetteId === recetteId)
        .map((doc) => {
          const p = serializePlanningPlacement(doc, null);
          const meal = mealById.get(p.repasId) || {};
          return { ...p, type: meal.type || '' };
        })
        .filter((p) => !onlyFuture || p.date >= today)
        .sort((a, b) => a.date.localeCompare(b.date) || (a.ordre - b.ordre));
      return { recetteId, count: placements.length, placements };
    },
  };

  // ---------- 1. Account Token Management Router (/api/account/agent-tokens) ----------
  const accountTokensRouter = express.Router();
  accountTokensRouter.use(requireVerifiedUser);

  async function resolveCallerAccess(req) {
    const email = req.callerEmail;
    const requestedHhId = cleanDocId(req.headers['x-household-id'] || (req.query && req.query.householdId) || (req.body && req.body.householdId) || '');
    const households = await getUserHouseholds(email);
    if (requestedHhId) {
      const target = households.find((h) => h.id === requestedHhId);
      if (target) {
        return {
          email,
          householdId: target.id,
          role: target.role,
          canWrite: target.role !== 'reader',
          isFullAccess: true,
          allowedEventIds: null,
        };
      }
      // If user is not a member of requestedHhId, check if they are an event_guest there
      const evSnap = await db.collection('events').where('invitedEmails', 'array-contains', email).get();
      const allowedEventIds = new Set(evSnap.docs.filter((d) => (d.data() || {}).householdId === requestedHhId).map((d) => d.id));
      if (allowedEventIds.size > 0) {
        return { email, householdId: requestedHhId, role: 'event_guest', canWrite: true, isFullAccess: false, allowedEventIds };
      }
      throw httpError(403, 'Accès non autorisé à ce foyer.');
    }
    if (households.length > 0) {
      const first = households[0];
      return {
        email,
        householdId: first.id,
        role: first.role,
        canWrite: first.role !== 'reader',
        isFullAccess: true,
        allowedEventIds: null,
      };
    }
    const evSnap = await db.collection('events').where('invitedEmails', 'array-contains', email).get();
    const allowedEventIds = new Set(evSnap.docs.map((d) => d.id));
    if (allowedEventIds.size === 0) {
      throw httpError(403, 'Accès non autorisé.');
    }
    const firstEvHh = cleanDocId((evSnap.docs[0].data() || {}).householdId) || DEFAULT_HOUSEHOLD_ID;
    return { email, householdId: firstEvHh, role: 'event_guest', canWrite: true, isFullAccess: false, allowedEventIds };
  }

  accountTokensRouter.get('/', async (req, res) => {
    try {
      const access = await resolveCallerAccess(req);
      const snap = await db.collection('agentTokens').where('ownerEmail', '==', req.callerEmail).get();
      const tokens = snap.docs
        .filter((doc) => {
          const d = doc.data() || {};
          if (d.active !== true) return false;
          const th = cleanDocId(d.householdId) || DEFAULT_HOUSEHOLD_ID;
          return !access.isFullAccess || th === access.householdId;
        })
        .map((doc) => {
          const d = doc.data() || {};
          return {
            id: doc.id,
            householdId: cleanDocId(d.householdId) || DEFAULT_HOUSEHOLD_ID,
            label: d.label || '',
            authorName: d.authorName || d.label || '',
            ownerEmail: d.ownerEmail || '',
            scope: d.scope === 'event' ? 'event' : 'full',
            eventId: d.eventId || null,
            tokenPrefix: d.tokenPrefix || '',
            createdAtIso: tsToIso(d.createdAt),
            lastUsedAtIso: tsToIso(d.lastUsedAt),
          };
        })
        .sort((a, b) => String(a.createdAtIso || '').localeCompare(String(b.createdAtIso || '')));
      const origin = safeOrigin(req);
      return res.json({
        tokens,
        householdId: access.householdId,
        role: access.role,
        canWrite: access.canWrite,
        ownerEmail: req.callerEmail,
        isFullAccess: access.isFullAccess,
        mcpUrl: `${origin}/mcp`,
        restBaseUrl: `${origin}/api/agent`,
        openApiUrl: `${origin}/api/agent/openapi.json`,
      });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  accountTokensRouter.post('/', async (req, res) => {
    try {
      const access = await resolveCallerAccess(req);
      if (!access.canWrite || access.role === 'reader') {
        throw httpError(403, 'Le rôle Lecteur ne permet pas de créer de jeton Agent IA sur ce foyer.');
      }
      const body = req.body || {};
      const label = cleanStr(body.label, 80);
      if (!label) throw httpError(400, 'Nom de l’agent manquant.');
      const authorName = cleanStr(body.authorName || label, 80);
      const ownerEmail = req.callerEmail;
      const requestedScope = body.scope === 'event' ? 'event' : 'full';
      let scope = requestedScope;
      let eventId = null;

      if (!access.isFullAccess) {
        if (requestedScope === 'full') {
          throw httpError(403, 'Ton compte est limité aux événements partagés avec toi.');
        }
        eventId = cleanDocId(body.eventId);
        if (!eventId || !access.allowedEventIds.has(eventId)) {
          throw httpError(403, 'Tu ne peux créer un jeton que pour un événement auquel tu as accès.');
        }
        scope = 'event';
      } else if (scope === 'event') {
        eventId = cleanDocId(body.eventId);
        if (!eventId) throw httpError(400, 'Événement manquant pour un jeton limité.');
        const evSnap = await db.collection('events').doc(eventId).get();
        if (!evSnap.exists || (evSnap.data() || {}).householdId !== access.householdId) throw httpError(404, 'Événement introuvable.');
      }

      const [ownSnap, allActiveSnap] = await Promise.all([
        db.collection('agentTokens').where('ownerEmail', '==', ownerEmail).get(),
        db.collection('agentTokens').where('active', '==', true).get(),
      ]);
      const ownActiveCount = ownSnap.docs.filter((doc) => (doc.data() || {}).active === true).length;
      if (ownActiveCount >= MAX_TOKENS_PER_USER) {
        throw httpError(400, `Nombre maximum de jetons actifs atteint pour ton compte (${MAX_TOKENS_PER_USER}).`);
      }
      if (allActiveSnap.size >= MAX_ACTIVE_TOKENS) {
        throw httpError(400, `Nombre maximum global de jetons actifs atteint (${MAX_ACTIVE_TOKENS}).`);
      }

      const rawToken = `cb_${crypto.randomBytes(24).toString('hex')}`;
      const tokenHash = hashToken(rawToken);
      const tokenPrefix = rawToken.slice(0, 11);
      const now = FieldValue.serverTimestamp();
      const docData = {
        householdId: access.householdId,
        label,
        authorName,
        ownerEmail,
        scope,
        eventId,
        tokenPrefix,
        tokenHash,
        active: true,
        createdAt: now,
        createdByEmail: ownerEmail,
        lastUsedAt: null,
      };
      const ref = await db.collection('agentTokens').add(docData);
      const origin = safeOrigin(req);
      return res.status(201).json({
        token: rawToken,
        meta: {
          id: ref.id,
          householdId: access.householdId,
          label,
          authorName,
          ownerEmail,
          scope,
          eventId,
          tokenPrefix,
          createdAtIso: new Date().toISOString(),
          lastUsedAtIso: null,
        },
        mcpUrl: `${origin}/mcp`,
        restBaseUrl: `${origin}/api/agent`,
        openApiUrl: `${origin}/api/agent/openapi.json`,
      });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  accountTokensRouter.delete('/:tokenId', async (req, res) => {
    try {
      await resolveCallerAccess(req);
      const tokenId = cleanDocId(req.params.tokenId);
      if (!tokenId) throw httpError(400, 'Identifiant de jeton invalide.');
      const ref = db.collection('agentTokens').doc(tokenId);
      const snap = await ref.get();
      if (!snap.exists) throw httpError(404, 'Jeton introuvable.');
      const owner = String((snap.data() || {}).ownerEmail || '').trim().toLowerCase();
      if (owner !== req.callerEmail) {
        throw httpError(403, 'Tu ne peux révoquer que tes propres jetons.');
      }
      await ref.delete();
      lastUsedWriteAt.delete(tokenId);
      return res.json({ revoked: true, id: tokenId });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // ---------- 2. OpenAPI 3.1 Spec Builder ----------
  function buildOpenApiSpec(origin) {
    return {
      openapi: '3.1.0',
      info: {
        title: 'Lia fait tes repas — API Agents IA',
        version: '1.0.0',
        description: 'Passerelle REST sécurisée pour les assistants IA personnels (Gemini, MCP, agents REST). Authentification par jeton personnel Bearer cb_....',
      },
      servers: [{ url: `${origin}/api/agent` }],
      security: [{ BearerAuth: [] }],
      components: {
        securitySchemes: {
          BearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'Jeton personnel généré dans Moi → Mes jetons Agents IA (ex. cb_...).',
          },
        },
      },
      paths: {
        '/me': {
          get: {
            operationId: 'getContext',
            summary: 'Contexte de l’agent et listes de référence (rayons, catégories, magasins/paniers, types de repas du semainier dans mealTypes)',
            responses: { '200': { description: 'OK' } },
          },
        },
        '/courses': {
          get: {
            operationId: 'listCourses',
            summary: 'Lister ou filtrer les articles de courses',
            parameters: [
              { name: 'rayon', in: 'query', schema: { type: 'string' } },
              { name: 'aAcheter', in: 'query', schema: { type: 'boolean' } },
              { name: 'panier', in: 'query', schema: { type: 'string', maxLength: 40 } },
              { name: 'frequence', in: 'query', schema: { type: 'string' } },
              { name: 'q', in: 'query', schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'upsertCourse',
            summary: 'Ajouter ou mettre à jour un article de courses (déduplication automatique sans accents)',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['article'],
                    properties: {
                      article: { type: 'string' },
                      nb: { type: 'integer', minimum: 0, maximum: 999 },
                      mode: { type: 'string', enum: ['set', 'add'] },
                      quantite: { type: 'string' },
                      qteNombre: { type: 'number', nullable: true, description: 'Quantité structurée : nombre (ex. 500).' },
                      qteUnite: { type: 'string', description: 'Quantité structurée : unité de la liste unitesArticles (ex. "g"). Si qteNombre/qteUnite sont fournis sans quantite, le libellé quantite est composé automatiquement.' },
                      theme: { type: 'string' },
                      panier: { type: 'string', maxLength: 40, description: 'Vide ou un magasin configuré du foyer (cf. GET /me → paniers).' },
                      frequence: { type: 'string', enum: FREQUENCES },
                      notes: { type: 'string' },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
        '/courses/bulk': {
          post: {
            operationId: 'upsertCoursesBulk',
            summary: 'Ajouter ou mettre à jour jusqu’à 50 articles en une seule requête',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['items'],
                    properties: {
                      items: { type: 'array', maxItems: 50, items: { type: 'object' } },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
        '/courses/{id}': {
          patch: {
            operationId: 'updateCourse',
            summary: 'Modifier un article de courses par ID',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
          delete: {
            operationId: 'deleteCourse',
            summary: 'Supprimer un article de courses',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/recap': {
          get: {
            operationId: 'getRecap',
            summary: 'Récapitulatif fusionné par rayon (courses à acheter + recettes cochées du catalogue + placements du semainier cochés, hors ingrédients exclus par placement, cumulés sans dédoublonnage)',
            responses: { '200': { description: 'OK' } },
          },
        },
        '/recettes': {
          get: {
            operationId: 'listRecettes',
            summary: 'Lister les recettes avec leurs ingrédients structurés',
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'createRecette',
            summary: 'Créer une recette avec ses ingrédients structurés',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      recette: { type: 'string' },
                      categorie: { type: 'string', enum: RECETTE_CATS },
                      portions: { type: 'string' },
                      occasion: { type: 'string' },
                      etapes: { type: 'string' },
                      aAcheter: { type: 'boolean' },
                      ingredientsExclus: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Identifiants des ingrédients exclus du récap hors calendrier.' },
                      ingredientsAjustes: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 1000000 }, description: 'Carte identifiant d’ingrédient → quantité totale hors calendrier.' },
                    },
                  },
                },
              },
            },
            responses: { '201': { description: 'Créé' } },
          },
        },
        '/recettes/{id}': {
          patch: {
            operationId: 'updateRecette',
            summary: 'Modifier ou cocher/décocher une recette (et ses exclusions/ajustements hors calendrier)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      recette: { type: 'string' },
                      categorie: { type: 'string', enum: RECETTE_CATS },
                      portions: { type: 'string' },
                      occasion: { type: 'string' },
                      etapes: { type: 'string' },
                      aAcheter: { type: 'boolean' },
                      ingredientsExclus: { type: 'array', items: { type: 'string' }, maxItems: 200 },
                      ingredientsAjustes: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 1000000 } },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
          delete: {
            operationId: 'deleteRecette',
            summary: 'Supprimer une recette, ses ingrédients et ses photos',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/recettes/{id}/photos': {
          post: {
            operationId: 'addRecettePhoto',
            summary: 'Ajouter une photo à une recette (max 5 : multipart/form-data, image/* brute, base64 ou URL https:// vérifiée SSRF)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: {
              required: true,
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    properties: { file: { type: 'string', format: 'binary' }, photo: { type: 'string', format: 'binary' } },
                  },
                },
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      url: { type: 'string', description: 'URL https:// publique vers une image' },
                      imageBase64: { type: 'string', description: 'Image encodée en base64 (ou data URI)' },
                      dataBase64: { type: 'string', description: 'Alias de imageBase64' },
                    },
                  },
                },
              },
            },
            responses: { '201': { description: 'Photo créée et convertie en WebP + miniature 240px' } },
          },
        },
        '/recettes/{id}/photos/reorder': {
          patch: {
            operationId: 'reorderRecettePhotos',
            summary: 'Réordonner les photos d’une recette ou définir la photo principale (primaryId)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      primaryId: { type: 'string' },
                      order: { type: 'array', items: { type: 'string' }, maxItems: 5 },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
        '/recettes/{id}/photos/{photoId}': {
          delete: {
            operationId: 'deleteRecettePhoto',
            summary: 'Supprimer une photo d’une recette (métadonnées Firestore + objets WebP GCS)',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'photoId', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/planning': {
          get: {
            operationId: 'getPlanning',
            summary: 'Semainier : jours, repas et placements sur une plage de dates (défaut : −7 j / +15 j, 370 j max)',
            parameters: [
              { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
              { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/planning/meals': {
          post: {
            operationId: 'createPlanningMeal',
            summary: 'Créer un repas du semainier (date + type parmi mealTypes)',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['date', 'type'],
                    properties: {
                      date: { type: 'string', format: 'date' },
                      type: { type: 'string', enum: MEAL_TYPES },
                    },
                  },
                },
              },
            },
            responses: { '201': { description: 'Créé' } },
          },
        },
        '/planning/meals/{mealId}': {
          delete: {
            operationId: 'deletePlanningMeal',
            summary: 'Supprimer un repas du semainier (refusé s’il contient encore des recettes)',
            parameters: [{ name: 'mealId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/planning/placements': {
          post: {
            operationId: 'createPlacement',
            summary: 'Placer une recette dans un repas du semainier (personnes, aAcheter, ingredientsExclus et ingredientsAjustes optionnels)',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['repasId', 'recetteId'],
                    properties: {
                      repasId: { type: 'string' },
                      recetteId: { type: 'string' },
                      personnes: { type: 'integer', minimum: 1, maximum: 99 },
                      aAcheter: { type: 'boolean' },
                      ingredientsExclus: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Identifiants des ingrédients de la recette à exclure du récap pour ce placement (défaut : aucun).' },
                      ingredientsAjustes: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 1000000 }, description: 'Carte identifiant d’ingrédient → quantité TOTALE à acheter pour ce placement, dans l’unité de l’ingrédient ; remplace la quantité calculée dans le récap (défaut : aucune).' },
                    },
                  },
                },
              },
            },
            responses: { '201': { description: 'Créé' } },
          },
        },
        '/planning/placements/{id}': {
          patch: {
            operationId: 'updatePlacement',
            summary: 'Modifier un placement (personnes, aAcheter, ordre, ingredientsExclus, ingredientsAjustes)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
          delete: {
            operationId: 'deletePlacement',
            summary: 'Retirer un placement du semainier',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/planning/placements/{id}/move': {
          post: {
            operationId: 'movePlacement',
            summary: 'Déplacer un placement vers un autre repas (autre jour et/ou autre type)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['repasId'],
                    properties: { repasId: { type: 'string' } },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
        '/recettes/{id}/placements': {
          get: {
            operationId: 'listRecettePlacements',
            summary: 'Lister les placements d’une recette dans le semainier (paramètre futurs=true pour ne garder que les dates à venir)',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'futurs', in: 'query', schema: { type: 'boolean' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/events': {
          get: {
            operationId: 'listEvents',
            summary: 'Lister les événements accessibles au jeton',
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'createEvent',
            summary: 'Créer un événement (accès complet uniquement)',
            responses: { '201': { description: 'Créé' } },
          },
        },
        '/events/{eventId}': {
          get: {
            operationId: 'getEvent',
            summary: 'Détail complet d’un événement (articles, repas, titres)',
            parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
          patch: {
            operationId: 'updateEvent',
            summary: 'Modifier nom ou dates d’un événement',
            parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/events/{eventId}/items': {
          post: {
            operationId: 'addEventItem',
            summary: 'Ajouter un article à un événement',
            parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/events/{eventId}/items/{itemId}': {
          patch: {
            operationId: 'updateEventItem',
            summary: 'Modifier un article d’événement',
            parameters: [
              { name: 'eventId', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'itemId', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
          delete: {
            operationId: 'deleteEventItem',
            summary: 'Supprimer un article d’événement',
            parameters: [
              { name: 'eventId', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'itemId', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/events/{eventId}/meal-title': {
          put: {
            operationId: 'setMealTitle',
            summary: 'Définir ou effacer le titre et la préparation d’un repas',
            parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
  }

  // ---------- 3. REST API Router (/api/agent) ----------
  const agentRestRouter = express.Router();

  agentRestRouter.get('/openapi.json', (req, res) => {
    res.json(buildOpenApiSpec(safeOrigin(req)));
  });

  agentRestRouter.use(async (req, res, next) => {
    try {
      req.agent = await authenticateAgent(req);
      return next();
    } catch (err) {
      if (err && err.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      return handleApiError(res, err);
    }
  });

  agentRestRouter.get('/me', async (req, res) => {
    try { res.json(await ops.getContext(req.agent)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.get('/courses', async (req, res) => {
    try { res.json(await ops.listCourses(req.agent, req.query || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/courses', async (req, res) => {
    try { res.json(await ops.upsertCourses(req.agent, [req.body])); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/courses/bulk', async (req, res) => {
    try {
      const items = req.body && Array.isArray(req.body.items) ? req.body.items : req.body;
      res.json(await ops.upsertCourses(req.agent, items));
    } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.patch('/courses/:id', async (req, res) => {
    try { res.json(await ops.updateCourse(req.agent, req.params.id, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/courses/:id', async (req, res) => {
    try { res.json(await ops.deleteCourse(req.agent, req.params.id)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.get('/recap', async (req, res) => {
    try { res.json(await ops.getRecap(req.agent)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.get('/recettes', async (req, res) => {
    try { res.json(await ops.listRecettes(req.agent, req.query || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/recettes', async (req, res) => {
    try { res.status(201).json(await ops.createRecette(req.agent, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.patch('/recettes/:id', async (req, res) => {
    try { res.json(await ops.updateRecette(req.agent, req.params.id, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/recettes/:id', async (req, res) => {
    try { res.json(await ops.deleteRecette(req.agent, req.params.id)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post(
    '/recettes/:id/photos',
    express.raw({ type: 'image/*', limit: '12mb' }),
    express.json({ limit: '16mb' }),
    async (req, res) => {
      try {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        let input;
        if (ct.startsWith('multipart/form-data')) {
          input = { buffer: await parseMultipartPhoto(req) };
        } else if (ct.startsWith('image/') && Buffer.isBuffer(req.body)) {
          input = { buffer: req.body };
        } else {
          const b = req.body && typeof req.body === 'object' ? req.body : {};
          if (b.imageBase64 || b.dataBase64 || b.base64) {
            input = { base64: b.imageBase64 || b.dataBase64 || b.base64 };
          } else if (b.url) {
            input = { url: b.url };
          } else {
            input = {};
          }
        }
        res.status(201).json(await ops.addRecettePhoto(req.agent, req.params.id, input));
      } catch (err) { handleApiError(res, err); }
    }
  );
  agentRestRouter.patch('/recettes/:id/photos/reorder', async (req, res) => {
    try { res.json(await ops.reorderRecettePhotos(req.agent, req.params.id, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/recettes/:id/photos/:photoId', async (req, res) => {
    try { res.json(await ops.deleteRecettePhoto(req.agent, req.params.id, req.params.photoId)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/recettes/:id/ingredients', async (req, res) => {
    try { res.status(201).json(await ops.addRecetteIngredient(req.agent, req.params.id, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.patch('/recettes/:id/ingredients/:ingId', async (req, res) => {
    try { res.json(await ops.updateRecetteIngredient(req.agent, req.params.id, req.params.ingId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/recettes/:id/ingredients/:ingId', async (req, res) => {
    try { res.json(await ops.deleteRecetteIngredient(req.agent, req.params.id, req.params.ingId)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.get('/planning', async (req, res) => {
    try { res.json(await ops.getPlanning(req.agent, req.query || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/planning/meals', async (req, res) => {
    try { res.status(201).json(await ops.createPlanningMeal(req.agent, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/planning/meals/:mealId', async (req, res) => {
    try { res.json(await ops.deletePlanningMeal(req.agent, req.params.mealId)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/planning/placements', async (req, res) => {
    try { res.status(201).json(await ops.createPlacement(req.agent, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.patch('/planning/placements/:id', async (req, res) => {
    try { res.json(await ops.updatePlacement(req.agent, req.params.id, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/planning/placements/:id/move', async (req, res) => {
    try { res.json(await ops.movePlacement(req.agent, req.params.id, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/planning/placements/:id', async (req, res) => {
    try { res.json(await ops.deletePlacement(req.agent, req.params.id)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.get('/recettes/:id/placements', async (req, res) => {
    try { res.json(await ops.listRecettePlacements(req.agent, req.params.id, req.query || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.get('/events', async (req, res) => {
    try { res.json(await ops.listEvents(req.agent)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/events', async (req, res) => {
    try { res.status(201).json(await ops.createEvent(req.agent, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.get('/events/:eventId', async (req, res) => {
    try { res.json(await ops.getEvent(req.agent, req.params.eventId)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.patch('/events/:eventId', async (req, res) => {
    try { res.json(await ops.updateEvent(req.agent, req.params.eventId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/events/:eventId/items', async (req, res) => {
    try { res.json(await ops.addEventItem(req.agent, req.params.eventId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.patch('/events/:eventId/items/:itemId', async (req, res) => {
    try { res.json(await ops.updateEventItem(req.agent, req.params.eventId, req.params.itemId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/events/:eventId/items/:itemId', async (req, res) => {
    try { res.json(await ops.deleteEventItem(req.agent, req.params.eventId, req.params.itemId)); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.put('/events/:eventId/meal-title', async (req, res) => {
    try { res.json(await ops.setMealTitle(req.agent, req.params.eventId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/events/:eventId/meals/swap', async (req, res) => {
    try { res.json(await ops.swapMeals(req.agent, req.params.eventId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/events/:eventId/meals/move', async (req, res) => {
    try { res.json(await ops.moveMealItems(req.agent, req.params.eventId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.post('/events/:eventId/meals/clear', async (req, res) => {
    try { res.json(await ops.clearMeal(req.agent, req.params.eventId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });

  // ---------- 4. Stateless Remote MCP Router (/mcp) ----------
  const ALL_MCP_TOOLS = [
    {
      name: 'get_context',
      scope: 'any',
      description: 'Retourne l’identité de l’agent, sa portée (full ou event), et les listes valides (rayons, catégories d’événements, paniers, fréquences, unités, types de repas du semainier dans mealTypes).',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'list_courses',
      scope: 'full',
      description: 'Liste et filtre les articles de courses familiaux.',
      inputSchema: {
        type: 'object',
        properties: {
          rayon: { type: 'string', description: 'Filtrer par rayon exact.' },
          aAcheter: { type: 'boolean', description: 'true = nb > 0 uniquement.' },
          panier: { type: 'string', maxLength: 40, description: 'Tous, Vide ou un magasin configuré du foyer (cf. get_context → paniers).' },
          frequence: { type: 'string', enum: ['Toutes', ...FREQUENCES] },
          q: { type: 'string', description: 'Recherche texte (insensible aux accents).' },
        },
      },
    },
    {
      name: 'upsert_courses',
      scope: 'full',
      description: 'Ajoute ou met à jour 1 à 50 articles de courses. Déduplique automatiquement par nom sans accents : met à jour nb/quantité/rayon/panier si l’article existe déjà.',
      inputSchema: {
        type: 'object',
        required: ['items'],
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: {
              type: 'object',
              required: ['article'],
              properties: {
                article: { type: 'string' },
                nb: { type: 'integer', minimum: 0, maximum: 999 },
                mode: { type: 'string', enum: ['set', 'add'], description: 'set remplace nb, add additionne à nb existant.' },
                quantite: { type: 'string', description: 'Conditionnement, ex. "1 L", "500 g", "×6".' },
                qteNombre: { type: 'number', description: 'Quantité structurée : nombre (ex. 500).' },
                qteUnite: { type: 'string', description: 'Quantité structurée : unité de la liste unitesArticles (ex. "g").' },
                theme: { type: 'string', description: 'Rayon (ex. Fruits et légumes).' },
                panier: { type: 'string', maxLength: 40, description: 'Vide ou un magasin configuré du foyer (cf. get_context → paniers).' },
                frequence: { type: 'string', enum: FREQUENCES },
                notes: { type: 'string' },
              },
            },
          },
        },
      },
    },
    {
      name: 'update_course',
      scope: 'full',
      description: 'Modifie un article de courses existant via son ID (nb, panier, quantite, qteNombre, qteUnite, theme, frequence, notes, article).',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          article: { type: 'string' },
          nb: { type: 'integer', minimum: 0, maximum: 999 },
          quantite: { type: 'string' },
          qteNombre: { type: 'number', nullable: true },
          qteUnite: { type: 'string' },
          theme: { type: 'string' },
          panier: { type: 'string', maxLength: 40, description: 'Vide ou un magasin configuré du foyer (cf. get_context → paniers).' },
          frequence: { type: 'string', enum: FREQUENCES },
          notes: { type: 'string' },
        },
      },
    },
    {
      name: 'delete_course',
      scope: 'full',
      description: 'Supprime définitivement un article de courses par ID.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    },
    {
      name: 'get_recap',
      scope: 'full',
      description: 'Calcule le récapitulatif de courses fusionné par rayon (articles nb > 0 + ingrédients des recettes cochées du catalogue + ingrédients des placements du semainier cochés, hors ingrédients exclus par placement via ingredientsExclus, quantités ajustées par placement via ingredientsAjustes, cumulés sans dédoublonnage).',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_planning',
      scope: 'full',
      description: 'Semainier familial : retourne les jours, repas (Petit déjeuner, Brunch, Midi, Goûter, Dîner) et placements de recettes sur une plage de dates (défaut : −7 j / +15 j, 370 j max). Quand l’utilisateur parle des recettes de la semaine ou des repas à venir, place les recettes dans ce calendrier plutôt que de seulement cocher le catalogue.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Date de début YYYY-MM-DD.' },
          to: { type: 'string', description: 'Date de fin YYYY-MM-DD.' },
        },
      },
    },
    {
      name: 'create_planning_meal',
      scope: 'full',
      description: 'Crée un repas du semainier pour une date et un type (plusieurs repas du même type possibles le même jour).',
      inputSchema: {
        type: 'object',
        required: ['date', 'type'],
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD' },
          type: { type: 'string', enum: MEAL_TYPES },
        },
      },
    },
    {
      name: 'delete_planning_meal',
      scope: 'full',
      description: 'Supprime un repas du semainier (refusé s’il contient encore des recettes : retire d’abord ses placements).',
      inputSchema: { type: 'object', required: ['mealId'], properties: { mealId: { type: 'string' } } },
    },
    {
      name: 'add_placement',
      scope: 'full',
      description: 'Place une recette dans un repas du semainier, avec un nombre de personnes propre au placement et une coche « à acheter » propre au placement (cumulée avec la coche du catalogue dans le récapitulatif). ingredientsExclus (optionnel) : identifiants des ingrédients de la recette à exclure du récap pour ce placement. ingredientsAjustes (optionnel) : carte identifiant d’ingrédient → quantité TOTALE à acheter pour ce placement (dans l’unité de l’ingrédient), qui remplace la quantité calculée dans le récap.',
      inputSchema: {
        type: 'object',
        required: ['repasId', 'recetteId'],
        properties: {
          repasId: { type: 'string' },
          recetteId: { type: 'string' },
          personnes: { type: 'integer', minimum: 1, maximum: 99 },
          aAcheter: { type: 'boolean' },
          ingredientsExclus: { type: 'array', items: { type: 'string' } },
          ingredientsAjustes: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 1000000 } },
        },
      },
    },
    {
      name: 'update_placement',
      scope: 'full',
      description: 'Modifie un placement du semainier (personnes, aAcheter, ordre, ingredientsExclus, ingredientsAjustes).',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          personnes: { type: 'integer', minimum: 1, maximum: 99 },
          aAcheter: { type: 'boolean' },
          ordre: { type: 'number' },
          ingredientsExclus: { type: 'array', items: { type: 'string' } },
          ingredientsAjustes: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 1000000 } },
        },
      },
    },
    {
      name: 'move_placement',
      scope: 'full',
      description: 'Déplace un placement vers un autre repas du semainier (autre jour et/ou autre type de repas).',
      inputSchema: {
        type: 'object',
        required: ['id', 'repasId'],
        properties: { id: { type: 'string' }, repasId: { type: 'string' } },
      },
    },
    {
      name: 'delete_placement',
      scope: 'full',
      description: 'Retire un placement du semainier (la recette du catalogue n’est pas touchée).',
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    },
    {
      name: 'list_recette_placements',
      scope: 'full',
      description: 'Liste les placements d’une recette dans le semainier (futurs=true pour ne garder que les dates à venir).',
      inputSchema: {
        type: 'object',
        required: ['recetteId'],
        properties: {
          recetteId: { type: 'string' },
          futurs: { type: 'boolean' },
        },
      },
    },
    {
      name: 'list_recettes',
      scope: 'full',
      description: 'Liste les recettes familiales avec leurs ingrédients structurés.',
      inputSchema: {
        type: 'object',
        properties: {
          categorie: { type: 'string', enum: ['Toutes', ...RECETTE_CATS] },
          aAcheter: { type: 'boolean' },
          q: { type: 'string' },
        },
      },
    },
    {
      name: 'create_recette',
      scope: 'full',
      description: 'Crée une nouvelle recette avec des ingrédients structurés optionnels (quantités par personne).',
      inputSchema: {
        type: 'object',
        required: ['recette'],
        properties: {
          recette: { type: 'string' },
          categorie: { type: 'string', enum: RECETTE_CATS },
          portions: { type: 'string' },
          jour: { type: 'string', description: 'YYYY-MM-DD' },
          occasion: { type: 'string' },
          etapes: { type: 'string' },
          aAcheter: { type: 'boolean' },
          ingredientsExclus: { type: 'array', items: { type: 'string' }, maxItems: 200 },
          ingredientsAjustes: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 1000000 } },
          ingredients: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'base'],
              properties: {
                name: { type: 'string' },
                base: { type: 'number', description: 'Quantité par personne.' },
                unit: { type: 'string', enum: ING_UNITS },
                rayon: { type: 'string' },
              },
            },
          },
        },
      },
    },
    {
      name: 'update_recette',
      scope: 'full',
      description: 'Modifie une recette (cocher/décocher aAcheter, changer le nombre de personnes, étapes, exclusions/ajustements hors calendrier, etc.).',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          recette: { type: 'string' },
          aAcheter: { type: 'boolean' },
          categorie: { type: 'string', enum: RECETTE_CATS },
          statut: { type: 'string', enum: RECETTE_STATUTS },
          portions: { type: 'string' },
          jour: { type: 'string' },
          occasion: { type: 'string' },
          etapes: { type: 'string' },
          ingredientsExclus: { type: 'array', items: { type: 'string' }, maxItems: 200 },
          ingredientsAjustes: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 1000000 } },
        },
      },
    },
    {
      name: 'add_recette_photo',
      scope: 'full',
      description: 'Ajoute une photo à une recette (max 5, convertie en WebP <= 1600px + miniature 240px, EXIF supprimé). Fournir soit url (https:// publique) soit imageBase64.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          url: { type: 'string' },
          imageBase64: { type: 'string' },
        },
      },
    },
    {
      name: 'reorder_recette_photos',
      scope: 'full',
      description: 'Réordonne les photos d’une recette ou définit la photo principale (primaryId).',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          primaryId: { type: 'string' },
          order: { type: 'array', items: { type: 'string' }, maxItems: 5 },
        },
      },
    },
    {
      name: 'delete_recette_photo',
      scope: 'full',
      description: 'Supprime une photo d’une recette (métadonnées et stockage GCS).',
      inputSchema: {
        type: 'object',
        required: ['id', 'photoId'],
        properties: {
          id: { type: 'string' },
          photoId: { type: 'string' },
        },
      },
    },
    {
      name: 'list_events',
      scope: 'any',
      description: 'Liste les événements accessibles à ce jeton.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_event',
      scope: 'any',
      description: 'Récupère le détail complet d’un événement (articles, repas, titres, préparations et blocs recette recipeBlocks). Les repas utilisent les types Petit déjeuner, Brunch, Midi, Goûter, Dîner (l’ancien « Soir » est lu « Dîner »).',
      inputSchema: { type: 'object', required: ['eventId'], properties: { eventId: { type: 'string' } } },
    },
    {
      name: 'add_event_item',
      scope: 'any',
      description: 'Ajoute un article dans un événement (type de repas avec date YYYY-MM-DD — Petit déjeuner, Brunch, Midi, Goûter, Dîner — ou catégorie comme Apéro / À classer ; blocId optionnel pour rattacher l’article à un bloc recette).',
      inputSchema: {
        type: 'object',
        required: ['eventId', 'name'],
        properties: {
          eventId: { type: 'string' },
          name: { type: 'string' },
          rayon: { type: 'string' },
          quantite: { type: 'integer', minimum: 1, maximum: 999 },
          jour: { type: 'string', description: 'YYYY-MM-DD (requis pour un type de repas).' },
          repas: { type: 'string', description: 'Type de repas (Petit déjeuner, Brunch, Midi, Goûter, Dîner) ou catégorie (ex. Apéro, À classer).' },
          partie: { type: 'string', enum: PARTS },
          commentaire: { type: 'string' },
          blocId: { type: 'string', description: 'Identifiant d’un bloc recette (recipeBlocks) auquel rattacher l’article.' },
        },
      },
    },
    {
      name: 'update_event_item',
      scope: 'any',
      description: 'Modifie un article d’événement (quantité, coché/acheté, repas, jour, partie, commentaire, nom, rayon).',
      inputSchema: {
        type: 'object',
        required: ['eventId', 'itemId'],
        properties: {
          eventId: { type: 'string' },
          itemId: { type: 'string' },
          name: { type: 'string' },
          rayon: { type: 'string' },
          quantite: { type: 'integer', minimum: 1, maximum: 999 },
          achete: { type: 'boolean' },
          jour: { type: 'string' },
          repas: { type: 'string' },
          partie: { type: 'string', enum: ['', ...PARTS] },
          commentaire: { type: 'string' },
        },
      },
    },
    {
      name: 'delete_event_item',
      scope: 'any',
      description: 'Supprime un article d’un événement.',
      inputSchema: {
        type: 'object',
        required: ['eventId', 'itemId'],
        properties: { eventId: { type: 'string' }, itemId: { type: 'string' } },
      },
    },
    {
      name: 'set_meal_title',
      scope: 'any',
      description: 'Définit (ou efface si titre et preparation sont vides) le nom et la préparation d’une partie de repas.',
      inputSchema: {
        type: 'object',
        required: ['eventId', 'jour', 'repas'],
        properties: {
          eventId: { type: 'string' },
          jour: { type: 'string', description: 'YYYY-MM-DD' },
          repas: { type: 'string', enum: MEALS },
          partie: { type: 'string', enum: PARTS },
          titre: { type: 'string' },
          preparation: { type: 'string' },
        },
      },
    },
  ];

  async function callMcpTool(agent, name, args) {
    const a = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'get_context': return ops.getContext(agent);
      case 'list_courses': return ops.listCourses(agent, a);
      case 'upsert_courses': return ops.upsertCourses(agent, a.items);
      case 'update_course': return ops.updateCourse(agent, a.id, a);
      case 'delete_course': return ops.deleteCourse(agent, a.id);
      case 'get_recap': return ops.getRecap(agent);
      case 'get_planning': return ops.getPlanning(agent, a);
      case 'create_planning_meal': return ops.createPlanningMeal(agent, a);
      case 'delete_planning_meal': return ops.deletePlanningMeal(agent, a.mealId);
      case 'add_placement': return ops.createPlacement(agent, a);
      case 'update_placement': return ops.updatePlacement(agent, a.id, a);
      case 'move_placement': return ops.movePlacement(agent, a.id, a);
      case 'delete_placement': return ops.deletePlacement(agent, a.id);
      case 'list_recette_placements': return ops.listRecettePlacements(agent, a.recetteId, a);
      case 'list_recettes': return ops.listRecettes(agent, a);
      case 'create_recette': return ops.createRecette(agent, a);
      case 'update_recette': return ops.updateRecette(agent, a.id, a);
      case 'add_recette_photo': return ops.addRecettePhoto(agent, a.id, { url: a.url, base64: a.imageBase64 || a.dataBase64 || a.base64 });
      case 'reorder_recette_photos': return ops.reorderRecettePhotos(agent, a.id, a);
      case 'delete_recette_photo': return ops.deleteRecettePhoto(agent, a.id, a.photoId);
      case 'list_events': return ops.listEvents(agent);
      case 'get_event': return ops.getEvent(agent, a.eventId);
      case 'add_event_item': return ops.addEventItem(agent, a.eventId, a);
      case 'update_event_item': return ops.updateEventItem(agent, a.eventId, a.itemId, a);
      case 'delete_event_item': return ops.deleteEventItem(agent, a.eventId, a.itemId);
      case 'set_meal_title': return ops.setMealTitle(agent, a.eventId, a);
      default: throw httpError(404, `Outil inconnu : ${name}`);
    }
  }

  const mcpRouter = express.Router();

  mcpRouter.get('/', (req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method Not Allowed. Use POST for stateless MCP.' });
  });

  mcpRouter.post('/', async (req, res) => {
    let agent;
    try {
      agent = await authenticateAgent(req);
    } catch (err) {
      const status = err && typeof err.status === 'number' ? err.status : 401;
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      return res.status(status).json({
        jsonrpc: '2.0',
        id: (req.body && req.body.id !== undefined) ? req.body.id : null,
        error: { code: -32001, message: err && err.message ? err.message : 'Non autorisé.' },
      });
    }

    const msg = req.body;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: (msg && msg.id !== undefined) ? msg.id : null,
        error: { code: -32600, message: 'Requête JSON-RPC 2.0 invalide.' },
      });
    }

    const { id, method, params } = msg;
    if (method === 'notifications/initialized' || id === undefined) {
      return res.status(202).end();
    }

    if (method === 'initialize') {
      const clientProto = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientProto === '2025-03-26' || clientProto === '2025-06-18' ? clientProto : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'lia-repas', version: '1.0.0' },
        },
      });
    }

    if (method === 'ping') {
      return res.json({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      const tools = ALL_MCP_TOOLS
        .filter((t) => t.scope === 'any' || agent.scope === 'full')
        .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      return res.json({ jsonrpc: '2.0', id, result: { tools } });
    }

    if (method === 'tools/call') {
      const toolName = params && typeof params.name === 'string' ? params.name : '';
      const args = params && params.arguments ? params.arguments : {};
      try {
        const result = await callMcpTool(agent, toolName, args);
        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        });
      } catch (err) {
        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: err && err.message ? err.message : 'Erreur interne.' }],
            isError: true,
          },
        });
      }
    }

    return res.status(400).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Méthode non prise en charge : ${method}` },
    });
  });

  return { accountTokensRouter, agentRestRouter, mcpRouter, authenticateAgentRequest: authenticateAgent };
}

module.exports = { createAgentModule };
