const crypto = require('crypto');
const express = require('express');

const MEALS = ['Midi', 'Soir'];
const PARTS = ['Entrée', 'Plat', 'Dessert'];
const PANIERS = ['Vide', 'Panier Auchan', 'Panier Leclerc'];
const FREQUENCES = ['Non définie', 'Récurrent', 'Rare'];
const RECETTE_CATS = ['Apéro', 'Entrée', 'Plat', 'Dessert', 'Boisson'];
const RECETTE_STATUTS = ['Idée', 'Dans le panier'];
const ING_UNITS = ['g', 'kg', 'cl', 'ml', 'l', 'pièce', 'bouteille', 'boîte', 'c.c.', 'c.s.', ''];
// Unités des articles de courses (#109) : liste contrôlée alignée sur les ingrédients,
// complétée de l'unité propre aux articles (tranche). Revue du 2026-12-30 (#115) :
// gousse, lamelle, bocal, botte, pincée, noisette, laitue, pain, paquet et sachet
// retirées (remplacées surtout par « pièce », ou par le nom pour gousse/pincée) ;
// « boîte » ajoutée.
const COURSE_UNITS = ['g', 'kg', 'cl', 'ml', 'l', 'pièce', 'bouteille', 'boîte', 'c.c.', 'c.s.', 'tranche', ''];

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
    const cfg = await getConfig();
    const isFamilyOrAdmin = ownerEmail === ADMIN_EMAIL || cfg.invitedEmails.includes(ownerEmail);

    if (scope === 'full') {
      if (!isFamilyOrAdmin) {
        throw httpError(403, 'Le membre associé à ce jeton n’a plus accès complet à l’application.');
      }
    } else {
      if (!eventId) {
        throw httpError(403, 'Événement associé invalide.');
      }
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) {
        throw httpError(403, 'L’événement associé à ce jeton n’existe plus.');
      }
      const evInvited = Array.isArray((evSnap.data() || {}).invitedEmails)
        ? (evSnap.data() || {}).invitedEmails.map((e) => String(e).toLowerCase())
        : [];
      if (!isFamilyOrAdmin && !evInvited.includes(ownerEmail)) {
        throw httpError(403, 'Le membre associé à ce jeton n’a plus accès à cet événement.');
      }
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
      panier: PANIERS.includes(d.panier) ? d.panier : 'Vide',
      theme: d.theme || 'Autre',
      frequence: FREQUENCES.includes(d.frequence) ? d.frequence : 'Non définie',
      notes: d.notes || '',
      ajoutePar: d.ajoutePar || '',
    };
  }

  function serializeRecette(doc, ingsByRecette) {
    const d = doc.data() || {};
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
      repas: validSlot(d.repas, cfg.eventCats),
      partie: d.partie || '',
      commentaire: d.commentaire || '',
    };
  }

  function serializeMealTitle(doc) {
    const d = doc.data() || {};
    return {
      id: doc.id,
      eventId: d.eventId || '',
      jour: d.jour || '',
      repas: d.repas || 'Midi',
      titre: d.titre || '',
      partie: validPart(d.partie) || 'Plat',
      preparation: d.preparation || '',
    };
  }

  // ---------- Shared Domain Operations (REST + MCP) ----------
  const ops = {
    async getContext(agent) {
      return {
        agent: agent.label,
        authorName: agent.authorName,
        ownerEmail: agent.ownerEmail,
        scope: agent.scope,
        eventId: agent.eventId,
        themes: agent.cfg.themes,
        eventCats: agent.cfg.eventCats,
        meals: MEALS,
        parts: PARTS,
        paniers: PANIERS,
        frequences: FREQUENCES,
        categoriesRecettes: RECETTE_CATS,
        unitesIngredients: ING_UNITS,
        unitesArticles: COURSE_UNITS,
      };
    },

    async listCourses(agent, filters = {}) {
      requireFullScope(agent);
      const snap = await db.collection('courses').where('householdId', '==', HOUSEHOLD_ID).get();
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
      requireFullScope(agent);
      const arr = Array.isArray(rawItems) ? rawItems : [rawItems];
      if (!arr.length || arr.length > 50) {
        throw httpError(400, 'Fournis entre 1 et 50 articles.');
      }

      const snap = await db.collection('courses').where('householdId', '==', HOUSEHOLD_ID).get();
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
          } else if (raw.panier !== undefined && PANIERS.includes(raw.panier)) {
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
          const panier = nb === 0 ? 'Vide' : (PANIERS.includes(raw.panier) ? raw.panier : 'Vide');
          const theme = validRayon(raw.theme !== undefined ? raw.theme : raw.rayon, agent.cfg.themes);
          const frequence = FREQUENCES.includes(raw.frequence) ? raw.frequence : 'Non définie';
          const cQn = cleanQteNombre(raw.qteNombre);
          const cQu = cleanQteUnite(raw.qteUnite);
          const docData = {
            householdId: HOUSEHOLD_ID,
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
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('courses').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== HOUSEHOLD_ID) {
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
        if (!PANIERS.includes(fields.panier)) throw httpError(400, 'Panier invalide.');
        upd.panier = fields.panier;
      }

      await ref.update(upd);
      return serializeCourse({ id, data: () => ({ ...cur, ...upd }) });
    },

    async deleteCourse(agent, rawId) {
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('courses').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== HOUSEHOLD_ID) {
        throw httpError(404, 'Article introuvable.');
      }
      await ref.delete();
      return { deleted: true, id };
    },

    async listRecettes(agent, filters = {}) {
      requireFullScope(agent);
      const [recSnap, ingSnap] = await Promise.all([
        db.collection('recettes').where('householdId', '==', HOUSEHOLD_ID).get(),
        db.collection('recetteIngredients').where('householdId', '==', HOUSEHOLD_ID).get(),
      ]);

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
        });
      }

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
      requireFullScope(agent);
      const recette = cleanStr(body.recette || body.name, 200);
      if (!recette) throw httpError(400, 'Nom de la recette manquant.');
      const categorie = RECETTE_CATS.includes(body.categorie) ? body.categorie : 'Plat';
      const statut = RECETTE_STATUTS.includes(body.statut) ? body.statut : 'Idée';
      const now = FieldValue.serverTimestamp();
      const recRef = db.collection('recettes').doc();
      const recData = {
        householdId: HOUSEHOLD_ID,
        aAcheter: body.aAcheter === true,
        recette,
        categorie,
        statut,
        jour: validDay(body.jour),
        occasion: cleanStr(body.occasion, 200),
        portions: cleanStr(body.portions != null ? body.portions : '4', 40),
        ingredients: '',
        etapes: String(body.etapes == null ? '' : body.etapes).slice(0, 10000),
        ajoutePar: agent.authorName,
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };

      const batch = db.batch();
      batch.set(recRef, recData);
      const createdIngs = [];
      const rawIngs = Array.isArray(body.ingredients) ? body.ingredients.slice(0, 60) : [];
      for (const ing of rawIngs) {
        if (!ing || typeof ing !== 'object') continue;
        const name = cleanStr(ing.name, 200);
        const base = Number(ing.base);
        if (!name || !(base >= 0.0001 && base <= 100000)) continue;
        const unit = ING_UNITS.includes(String(ing.unit || '')) ? String(ing.unit || '') : '';
        const rayon = validRayon(ing.rayon, agent.cfg.themes);
        const ingRef = db.collection('recetteIngredients').doc();
        const ingData = {
          householdId: HOUSEHOLD_ID,
          recetteId: recRef.id,
          name,
          base: Math.round(base * 10000) / 10000,
          unit,
          rayon,
          mode: 'suivi',
          adj: 0,
          createdByUid: `agent:${agent.id}`.slice(0, 128),
          createdAt: now,
          updatedAt: now,
        };
        batch.set(ingRef, ingData);
        createdIngs.push({ id: ingRef.id, recetteId: recRef.id, name, base: ingData.base, unit, rayon, mode: 'suivi', adj: 0 });
      }
      await batch.commit();

      const map = new Map([[recRef.id, createdIngs]]);
      return serializeRecette({ id: recRef.id, data: () => recData }, map);
    },

    async updateRecette(agent, rawId, fields = {}) {
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recettes').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== HOUSEHOLD_ID) {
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

      await ref.update(upd);
      const ingSnap = await db.collection('recetteIngredients').where('recetteId', '==', id).get();
      const ings = ingSnap.docs.map((doc) => {
        const d = doc.data() || {};
        return {
          id: doc.id, recetteId: id, name: d.name || '', base: Number(d.base) || 0,
          unit: d.unit || '', rayon: d.rayon || 'Autre', mode: d.mode === 'ajusté' ? 'ajusté' : 'suivi', adj: Number(d.adj) || 0,
        };
      });
      return serializeRecette({ id, data: () => ({ ...(snap.data() || {}), ...upd }) }, new Map([[id, ings]]));
    },

    async deleteRecette(agent, rawId) {
      requireFullScope(agent);
      const id = cleanDocId(rawId);
      if (!id) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recettes').doc(id);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).householdId !== HOUSEHOLD_ID) {
        throw httpError(404, 'Recette introuvable.');
      }
      const ingSnap = await db.collection('recetteIngredients').where('recetteId', '==', id).get();
      const batch = db.batch();
      for (const doc of ingSnap.docs) batch.delete(doc.ref);
      batch.delete(ref);
      await batch.commit();
      return { deleted: true, id, deletedIngredients: ingSnap.size };
    },

    async addRecetteIngredient(agent, rawRecetteId, ing = {}) {
      requireFullScope(agent);
      const recetteId = cleanDocId(rawRecetteId);
      if (!recetteId) throw httpError(400, 'Identifiant de recette invalide.');
      const recSnap = await db.collection('recettes').doc(recetteId).get();
      if (!recSnap.exists || (recSnap.data() || {}).householdId !== HOUSEHOLD_ID) {
        throw httpError(404, 'Recette introuvable.');
      }
      const name = cleanStr(ing.name, 200);
      const base = Number(ing.base);
      if (!name) throw httpError(400, 'Nom de l’ingrédient manquant.');
      if (!(base >= 0.0001 && base <= 100000)) throw httpError(400, 'Quantité par personne invalide.');
      const unit = ING_UNITS.includes(String(ing.unit || '')) ? String(ing.unit || '') : '';
      const rayon = validRayon(ing.rayon, agent.cfg.themes);
      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: HOUSEHOLD_ID,
        recetteId,
        name,
        base: Math.round(base * 10000) / 10000,
        unit,
        rayon,
        mode: ing.mode === 'ajusté' ? 'ajusté' : 'suivi',
        adj: ing.mode === 'ajusté' ? Math.max(0, Math.min(1000000, Number(ing.adj) || 0)) : 0,
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('recetteIngredients').add(data);
      return { id: ref.id, recetteId, name, base: data.base, unit, rayon, mode: data.mode, adj: data.adj };
    },

    async updateRecetteIngredient(agent, rawRecetteId, rawIngId, fields = {}) {
      requireFullScope(agent);
      const recetteId = cleanDocId(rawRecetteId);
      const ingId = cleanDocId(rawIngId);
      if (!recetteId || !ingId) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recetteIngredients').doc(ingId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).recetteId !== recetteId) {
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
      if ((upd.mode !== undefined ? upd.mode : cur.mode) === 'suivi') upd.adj = 0;

      await ref.update(upd);
      const merged = { ...cur, ...upd };
      return {
        id: ingId, recetteId, name: merged.name, base: merged.base,
        unit: merged.unit, rayon: merged.rayon, mode: merged.mode, adj: merged.adj,
      };
    },

    async deleteRecetteIngredient(agent, rawRecetteId, rawIngId) {
      requireFullScope(agent);
      const recetteId = cleanDocId(rawRecetteId);
      const ingId = cleanDocId(rawIngId);
      if (!recetteId || !ingId) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('recetteIngredients').doc(ingId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).recetteId !== recetteId) {
        throw httpError(404, 'Ingrédient introuvable dans cette recette.');
      }
      await ref.delete();
      return { deleted: true, id: ingId };
    },

    async getRecap(agent) {
      requireFullScope(agent);
      const [coursesSnap, recSnap, ingSnap] = await Promise.all([
        db.collection('courses').where('householdId', '==', HOUSEHOLD_ID).get(),
        db.collection('recettes').where('householdId', '==', HOUSEHOLD_ID).get(),
        db.collection('recetteIngredients').where('householdId', '==', HOUSEHOLD_ID).get(),
      ]);

      const checkedRecettes = new Map();
      for (const doc of recSnap.docs) {
        const d = doc.data() || {};
        if (d.aAcheter === true) checkedRecettes.set(doc.id, { name: d.recette || '', pers: personsOf(d.portions) });
      }

      const merged = {};
      const order = [];
      const byName = {};

      for (const doc of ingSnap.docs) {
        const ing = doc.data() || {};
        const rec = checkedRecettes.get(ing.recetteId);
        if (!rec) continue;
        const q = ing.mode === 'ajusté' ? (Number(ing.adj) || 0) : (Number(ing.base) || 0) * rec.pers;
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
        merged[key].sources.push({ type: 'recette', name: rec.name, qty: Math.round(q * 100) / 100 });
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
      const snap = await db.collection('events').where('householdId', '==', HOUSEHOLD_ID).get();
      const events = snap.docs
        .map((doc) => serializeEvent(doc, true))
        .sort((a, b) => String(a.created).localeCompare(String(b.created)));
      return { count: events.length, events };
    },

    async getEvent(agent, rawEventId) {
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
      const [itemsSnap, titlesSnap] = await Promise.all([
        db.collection('eventItems').where('eventId', '==', eventId).get(),
        db.collection('mealTitles').where('eventId', '==', eventId).get(),
      ]);
      return {
        event: serializeEvent(evSnap, agent.scope === 'full'),
        items: itemsSnap.docs.map((doc) => serializeEventItem(doc, agent.cfg)),
        mealTitles: titlesSnap.docs.map(serializeMealTitle),
        themes: agent.cfg.themes,
        eventCats: agent.cfg.eventCats,
      };
    },

    async createEvent(agent, body = {}) {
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
        householdId: HOUSEHOLD_ID,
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
      requireFullScope(agent);
      const eventId = cleanDocId(rawEventId);
      if (!eventId) throw httpError(400, 'Identifiant d’événement invalide.');
      const ref = db.collection('events').doc(eventId);
      const snap = await ref.get();
      if (!snap.exists) throw httpError(404, 'Événement introuvable.');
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
          if (MEALS.includes(it.repas) && (!dateDebut || !it.jour || it.jour < dateDebut || it.jour > dateFin)) {
            batch.update(doc.ref, { jour: '', repas: 'À classer', partie: '', updatedAt: FieldValue.serverTimestamp() });
          }
        }
      }
      await batch.commit();
      return serializeEvent({ id: eventId, data: () => ({ ...cur, ...upd }) }, true);
    },

    async addEventItem(agent, rawEventId, body = {}) {
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
      const ev = evSnap.data() || {};

      const name = cleanStr(body.name || body.article, 200);
      if (!name) throw httpError(400, 'Nom de l’article manquant.');
      const rayon = validRayon(body.rayon || body.theme, agent.cfg.themes);
      let repas = validSlot(body.repas, agent.cfg.eventCats);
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
      const quantite = Math.max(1, Math.min(999, Math.round(Number(body.quantite) || 1)));
      const commentaire = cleanStr(body.commentaire, 1000);

      const existingSnap = await db.collection('eventItems').where('eventId', '==', eventId).get();
      const existing = existingSnap.docs.find((doc) => {
        const it = doc.data() || {};
        if (norm(it.name) !== norm(name) || validRayon(it.rayon, agent.cfg.themes) !== rayon) return false;
        if (validSlot(it.repas, agent.cfg.eventCats) !== repas) return false;
        if (MEALS.includes(repas)) return (it.jour || '') === jour && (it.partie || 'Plat') === partie;
        return true;
      });
      if (existing) {
        return { added: false, item: serializeEventItem(existing, agent.cfg) };
      }

      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: HOUSEHOLD_ID,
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
        createdByUid: `agent:${agent.id}`.slice(0, 128),
        createdAt: now,
        updatedAt: now,
      };
      const ref = await db.collection('eventItems').add(data);
      return { added: true, item: serializeEventItem({ id: ref.id, data: () => data }, agent.cfg) };
    },

    async updateEventItem(agent, rawEventId, rawItemId, fields = {}) {
      const eventId = assertEventScope(agent, rawEventId);
      const itemId = cleanDocId(rawItemId);
      if (!itemId) throw httpError(400, 'Identifiant invalide.');

      const [evSnap, refSnap] = await Promise.all([
        db.collection('events').doc(eventId).get(),
        db.collection('eventItems').doc(itemId).get(),
      ]);
      if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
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
      const nextRepas = fields.repas !== undefined ? validSlot(fields.repas, agent.cfg.eventCats) : validSlot(cur.repas, agent.cfg.eventCats);
      upd.repas = nextRepas;
      const nextJour = fields.jour !== undefined ? validDay(fields.jour) : validDay(cur.jour);
      if (MEALS.includes(nextRepas)) {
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
      const eventId = assertEventScope(agent, rawEventId);
      const itemId = cleanDocId(rawItemId);
      if (!itemId) throw httpError(400, 'Identifiant invalide.');
      const ref = db.collection('eventItems').doc(itemId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).eventId !== eventId) {
        throw httpError(404, 'Article introuvable dans cet événement.');
      }
      await ref.delete();
      return { deleted: true, id: itemId };
    },

    async setMealTitle(agent, rawEventId, body = {}) {
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
      const ev = { id: evSnap.id, ...(evSnap.data() || {}) };
      const slot = validMealSlot(ev, body.jour, body.repas);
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
        return { deleted: Boolean(match), eventId, jour: slot.jour, repas: slot.repas, partie };
      }
      if (match) {
        await match.ref.update({ titre, partie, preparation, updatedAt: FieldValue.serverTimestamp() });
        return { id: match.id, eventId, jour: slot.jour, repas: slot.repas, partie, titre, preparation };
      }
      const now = FieldValue.serverTimestamp();
      const data = {
        householdId: HOUSEHOLD_ID,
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
      return { id: ref.id, eventId, jour: slot.jour, repas: slot.repas, partie, titre, preparation };
    },

    async swapMeals(agent, rawEventId, body = {}) {
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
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
        if (it.jour === a.jour && it.repas === a.repas) dest = b;
        else if (it.jour === b.jour && it.repas === b.repas) dest = a;
        if (dest) {
          batch.update(doc.ref, { jour: dest.jour, repas: dest.repas, modifiePar: agent.authorName, updatedAt: now });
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
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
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
        if (it.jour === a.jour && it.repas === a.repas) {
          batch.update(doc.ref, { jour: b.jour, repas: b.repas, modifiePar: agent.authorName, updatedAt: now });
          count++;
        }
      }
      if (count > 0) await batch.commit();
      return { moved: count };
    },

    async clearMeal(agent, rawEventId, body = {}) {
      const eventId = assertEventScope(agent, rawEventId);
      const evSnap = await db.collection('events').doc(eventId).get();
      if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
      const ev = { id: evSnap.id, ...(evSnap.data() || {}) };
      const slot = validMealSlot(ev, body.jour, body.repas);

      const itemsSnap = await db.collection('eventItems').where('eventId', '==', eventId).get();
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
      return { deleted: count };
    },
  };

  // ---------- 1. Account Token Management Router (/api/account/agent-tokens) ----------
  const accountTokensRouter = express.Router();
  accountTokensRouter.use(requireVerifiedUser);

  async function resolveCallerAccess(req) {
    const email = req.callerEmail;
    const cfg = await getConfig();
    const isFullAccess = email === ADMIN_EMAIL || cfg.invitedEmails.includes(email);
    if (isFullAccess) {
      return { email, isFullAccess: true, allowedEventIds: null };
    }
    const evSnap = await db.collection('events').where('invitedEmails', 'array-contains', email).get();
    const allowedEventIds = new Set(evSnap.docs.map((d) => d.id));
    if (allowedEventIds.size === 0) {
      throw httpError(403, 'Accès non autorisé.');
    }
    return { email, isFullAccess: false, allowedEventIds };
  }

  accountTokensRouter.get('/', async (req, res) => {
    try {
      const access = await resolveCallerAccess(req);
      const snap = await db.collection('agentTokens').where('ownerEmail', '==', req.callerEmail).get();
      const tokens = snap.docs
        .filter((doc) => (doc.data() || {}).active === true)
        .map((doc) => {
          const d = doc.data() || {};
          return {
            id: doc.id,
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
        if (!evSnap.exists) throw httpError(404, 'Événement introuvable.');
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
        title: 'Courses — Famille Bueno (API Agents IA)',
        version: '1.0.0',
        description: 'Passerelle REST sécurisée pour les agents IA familiaux (Gemini, Meta Muse — Lia, Cyrius, Marcy, Scilly). Authentification par jeton personnel Bearer cb_....',
      },
      servers: [{ url: `${origin}/api/agent` }],
      security: [{ BearerAuth: [] }],
      components: {
        securitySchemes: {
          BearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'Jeton personnel généré dans Mon compte → Mes jetons Agents IA (ex. cb_...).',
          },
        },
      },
      paths: {
        '/me': {
          get: {
            operationId: 'getContext',
            summary: 'Contexte de l’agent et listes de référence (rayons, catégories, paniers)',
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
              { name: 'panier', in: 'query', schema: { type: 'string' } },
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
                      panier: { type: 'string', enum: PANIERS },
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
            summary: 'Récapitulatif fusionné par rayon (courses à acheter + recettes cochées)',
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
            responses: { '201': { description: 'Créé' } },
          },
        },
        '/recettes/{id}': {
          patch: {
            operationId: 'updateRecette',
            summary: 'Modifier ou cocher/décocher une recette',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
          delete: {
            operationId: 'deleteRecette',
            summary: 'Supprimer une recette et ses ingrédients',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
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
  agentRestRouter.post('/recettes/:id/ingredients', async (req, res) => {
    try { res.status(201).json(await ops.addRecetteIngredient(req.agent, req.params.id, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.patch('/recettes/:id/ingredients/:ingId', async (req, res) => {
    try { res.json(await ops.updateRecetteIngredient(req.agent, req.params.id, req.params.ingId, req.body || {})); } catch (err) { handleApiError(res, err); }
  });
  agentRestRouter.delete('/recettes/:id/ingredients/:ingId', async (req, res) => {
    try { res.json(await ops.deleteRecetteIngredient(req.agent, req.params.id, req.params.ingId)); } catch (err) { handleApiError(res, err); }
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
      description: 'Retourne l’identité de l’agent, sa portée (full ou event), et les listes valides (rayons, catégories d’événements, paniers, fréquences, unités).',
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
          panier: { type: 'string', enum: ['Tous', ...PANIERS] },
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
                panier: { type: 'string', enum: PANIERS },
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
          panier: { type: 'string', enum: PANIERS },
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
      description: 'Calcule le récapitulatif de courses fusionné par rayon (articles nb > 0 + ingrédients des recettes cochées).',
      inputSchema: { type: 'object', properties: {} },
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
      description: 'Modifie une recette (cocher/décocher aAcheter, changer le nombre de personnes, étapes, etc.).',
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
      description: 'Récupère le détail complet d’un événement (articles, repas, titres et préparations).',
      inputSchema: { type: 'object', required: ['eventId'], properties: { eventId: { type: 'string' } } },
    },
    {
      name: 'add_event_item',
      scope: 'any',
      description: 'Ajoute un article dans un événement (repas Midi/Soir avec date YYYY-MM-DD ou catégorie comme Apéro / À classer).',
      inputSchema: {
        type: 'object',
        required: ['eventId', 'name'],
        properties: {
          eventId: { type: 'string' },
          name: { type: 'string' },
          rayon: { type: 'string' },
          quantite: { type: 'integer', minimum: 1, maximum: 999 },
          jour: { type: 'string', description: 'YYYY-MM-DD (requis pour Midi/Soir).' },
          repas: { type: 'string', description: 'Midi, Soir, ou catégorie (ex. Apéro, À classer).' },
          partie: { type: 'string', enum: PARTS },
          commentaire: { type: 'string' },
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
      case 'list_recettes': return ops.listRecettes(agent, a);
      case 'create_recette': return ops.createRecette(agent, a);
      case 'update_recette': return ops.updateRecette(agent, a.id, a);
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
          serverInfo: { name: 'courses-buenos', version: '1.0.0' },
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

  return { accountTokensRouter, agentRestRouter, mcpRouter };
}

module.exports = { createAgentModule };
