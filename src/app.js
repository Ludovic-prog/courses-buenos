import {
  collection,
  doc,
  addDoc,
  getDoc,
  getDocsFromServer,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  writeBatch,
  serverTimestamp,
  arrayUnion,
} from 'firebase/firestore';
import {
  db,
  auth,
  onAuthStateChanged,
  signInWithGoogle,
  signOutUser,
  normalizeLocalhostForAuth,
  getStandaloneUrl,
  handleFirestoreError,
  OperationType,
} from './firebase-client.js';

const ACTIVE_HH_STORAGE_KEY = 'lia-active-household-id';
const PENDING_JOIN_KEY = 'lia-pending-join-code';
let activeHouseholdId = '';
let userHouseholds = [];
let isSuperAdmin = false;
let adminInvitesCache = [];
let lastCreatedInviteBundle = null;
const DEFAULT_THEMES = [
  'Fruits et légumes', 'Viandes et poissons', 'Crèmerie et œufs', 'Boulangerie',
  'Épicerie salée', 'Épicerie sucrée', 'Boissons', 'Surgelés', 'Apéro',
  'Hygiène et maison', 'Autre'
];
const DEFAULT_EVENT_CATS = [
  'Petit déjeuner', 'Goûter', 'Dessert', 'Apéro', 'Boissons',
  'Condiments', 'Hygiène', 'Divers', 'À classer'
];
// Semainier (#118) et événements (#122) : liste unique des types de repas,
// dans l'ordre d'affichage. MEALS désigne désormais cette liste côté
// interface. Les titres de repas (mealTitles) restent STOCKÉS dans l'ancien
// vocabulaire ('Midi' | 'Soir') : le mapping Soir <-> Dîner se fait à la
// lecture (mapMealTitle / mapEventItem) et à l'écriture (unmapMealType),
// sans réécriture des données existantes.
const MEAL_TYPES = ['Petit déjeuner', 'Brunch', 'Midi', 'Goûter', 'Dîner'];
const MEALS = MEAL_TYPES;
const RECETTE_CATS = ['Apéro', 'Entrée', 'Plat', 'Dessert', 'Boisson'];
function mapMealType(s) { return s === 'Soir' ? 'Dîner' : s; }
function unmapMealType(s) { return s === 'Dîner' ? 'Soir' : s; }
function mealTypeIdx(t) { const i = MEAL_TYPES.indexOf(t); return i < 0 ? MEAL_TYPES.length : i; }
function recetteCatIdx(c) { const i = RECETTE_CATS.indexOf(c); return i < 0 ? RECETTE_CATS.length : i; }
const PARTS = ['Entrée', 'Plat', 'Dessert'];
// #109 : unités des articles de courses — liste contrôlée (miroir de
// COURSE_UNITS dans agent-api.js). Revue du 2026-12-30 (#115) : 10 unités
// retirées, « boîte » ajoutée.
// 6e série de retours : référentiel UNIQUE partagé par les articles et les
// ingrédients des recettes — ING_UNITS EST COURSE_UNITS (même liste, « tranche »
// comprise). Avant, la liste ingrédients, privée de « tranche », affichait en
// outre l'unité vide '' sous le libellé « pièce », d'où un « pièce » en double
// dans le sélecteur d'unité d'un ingrédient (capture de Ludovic).
const COURSE_UNITS = ['g', 'kg', 'cl', 'ml', 'l', 'pièce', 'bouteille', 'boîte', 'c.c.', 'c.s.', 'tranche', ''];
const ING_UNITS = COURSE_UNITS;
const QTE_PLURALS_ = {
  gousses: 'gousse', bouteilles: 'bouteille', bocaux: 'bocal', bottes: 'botte', pincées: 'pincée',
  laitues: 'laitue', pains: 'pain', noisettes: 'noisette', lamelles: 'lamelle', pièces: 'pièce',
  grammes: 'g', gramme: 'g', litres: 'l', litre: 'l', kilos: 'kg', kilo: 'kg',
  paquets: 'paquet', sachets: 'sachet', tranches: 'tranche',
};

// #109 : analyse un libellé de quantité libre (« 500 g », « ×6 », « 1 paquet », « botte »)
// vers { n, u } structuré. Renvoie { n: null, u: '' } si rien d'exploitable.
function parseQuantiteTexte(txt) {
  const t = String(txt || '').trim();
  if (!t) return { n: null, u: '' };
  let m = t.match(/^[×x]\s*(\d+(?:[.,]\d+)?)\s*(.*)$/);
  if (m) return { n: Number(m[1].replace(',', '.')), u: (m[2] || '').trim().toLowerCase() };
  m = t.match(/^(\d+)\s*\/\s*(\d+)\s*(.*)$/);
  if (m) return { n: Number(m[1]) / Number(m[2]), u: (m[3] || '').trim().toLowerCase() };
  m = t.match(/^(\d+(?:[.,]\d+)?)\s*(.*)$/);
  if (m) {
    const rest = (m[2] || '').trim().toLowerCase().replace(/[.,;]$/, '');
    if (!rest) return { n: Number(m[1].replace(',', '.')), u: 'pièce' };
    return { n: Number(m[1].replace(',', '.')), u: QTE_PLURALS_[rest] || rest };
  }
  const low = t.toLowerCase();
  return { n: null, u: QTE_PLURALS_[low] || low };
}

// #109 : quantité structurée d'un article — champs qteNombre/qteUnite d'abord,
// repli sur l'analyse du libellé libre pour les articles pas encore migrés.
function courseQtyOf(r) {
  if (!r) return { n: null, u: '' };
  if (typeof r.qteNombre === 'number' || (r.qteUnite != null && r.qteUnite !== '')) {
    return { n: typeof r.qteNombre === 'number' ? r.qteNombre : null, u: r.qteUnite || '' };
  }
  return parseQuantiteTexte(r.quantite);
}

// #109 : compose le libellé `quantite` à partir du nombre et de l'unité structurés.
function composeQuantite(qteNombre, qteUnite) {
  if (qteNombre == null) return qteUnite || '';
  const n = fmtQty(qteNombre);
  return qteUnite ? `${n} ${qteUnite}` : n;
}

// #109 : lit un champ de saisie « nombre » (virgule ou point, vide -> null).
function parseQteInput_(v) {
  const t = String(v == null ? '' : v).trim().replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(1000000, Math.round(n * 100) / 100);
}

// #108/#109 : libellé de quantité affiché pour un article (composé si structuré,
// libellé libre historique sinon).
function fmtCourseQty(r) {
  if (r && (typeof r.qteNombre === 'number' || (r.qteUnite != null && r.qteUnite !== ''))) {
    return composeQuantite(r.qteNombre, r.qteUnite || '');
  }
  return (r && r.quantite) || '';
}
const RAYON_ICONS = {
  'Fruits et légumes': '🥦', 'Viandes et poissons': '🍖', 'Crèmerie et œufs': '🧀',
  'Boulangerie': '🥖', 'Épicerie salée': '🥫', 'Épicerie sucrée': '🍪',
  'Boissons': '🥤', 'Surgelés': '🧊', 'Apéro': '🥨', 'Hygiène et maison': '🧴', 'Autre': '🛒'
};
const MEAL_ICONS = {
  'Midi': '☀️', 'Soir': '🌙', 'Dîner': '🌙', 'Brunch': '🥞', 'Petit déjeuner': '🥐', 'Goûter': '🍪', 'Dessert': '🍰',
  'Apéro': '🥨', 'Boissons': '🥤', 'Condiments': '🧂', 'Hygiène': '🧴', 'Divers': '📦', 'À classer': '📥'
};
const PART_ICONS = { 'Entrée': '🥗', 'Plat': '🍽️', 'Dessert': '🍰' };
const PART_SEG_IDS = { 'Entrée': 'sgEntree', 'Plat': 'sgPlat', 'Dessert': 'sgDessert' };

const DEFAULT_STORES = ['Supermarché', 'Marché', 'Bio'];
const LEGACY_STORES = ['Panier Auchan', 'Panier Leclerc'];

function isMemberRole_(r) { return ['owner', 'admin', 'member', 'reader'].includes(r); }
function canWrite_() { return ['owner', 'admin', 'member'].includes(userRole); }
function canManageHousehold_() { return ['owner', 'admin'].includes(userRole); }
function roleDisplayLabel_(r) {
  return ({ owner: 'Propriétaire', admin: 'Admin foyer', member: 'Membre', reader: 'Lecteur', event_guest: 'Invité événement' })[r] || 'Membre';
}
let EVENT_CATS = DEFAULT_EVENT_CATS.slice();
let DATA = {
  courses: [],
  recettes: [],
  recetteIngs: [],
  themes: DEFAULT_THEMES.slice(),
  stores: LEGACY_STORES.slice(),
  householdName: '',
  eventCats: DEFAULT_EVENT_CATS.slice(),
  events: [],
  eventItems: [],
  mealTitles: [],
  eventBlocks: [],
  planningMeals: [],
  planningPlacements: [],
  ownerEmail: '',
  invitedEmails: [],
  memberNames: {},
  memberRoles: {},
  linkedTrousseauHouseholdId: '',
  childProfiles: [],
};

function storeLabel_(val) {
  const s = String(val || '').trim();
  if (!s || s === 'Vide') return 'Vide';
  return s.replace(/^Panier\s+/i, '');
}
function storeColorClass_(val) {
  const s = String(val || '').trim();
  if (!s || s === 'Vide' || s === 'Tous') return '';
  const idx = DATA.stores.indexOf(s);
  if (idx < 0) return '';
  return `store-c${idx % 6}`;
}
function courseStoreOptions_(currentVal) {
  const out = ['Vide'];
  DATA.stores.forEach((s) => { if (s && !out.includes(s)) out.push(s); });
  const cur = String(currentVal || '').trim();
  if (cur && cur !== 'Vide' && !out.includes(cur)) out.push(cur);
  return out;
}

let currentUser = null;
let currentUserName = '';
let userRole = null;
let invitedEventsPollTimer = null;
let invitedSyncBound = false;
let invitedSyncBusy = false;
let unsubs = [];
let initialLoaded = {
  household: false,
  courses: false,
  recettes: false,
  recetteIngs: false,
  events: false,
  eventItems: false,
  mealTitles: false,
  eventBlocks: false,
  planningMeals: false,
  planningPlacements: false,
};
let seenDocIds = { courses: new Set(), recettes: new Set(), eventItems: new Set() };
let _newKeys = {};
let _newKeysTimer = null;

const ME_CACHE_KEY = 'courses-buenos-me-cache';
let _bootedFromCachedMe = false;
let _networkListenersBound = false;
let _planHealFn = null; // réparation des données du semainier (8e série), posée par startFamilySession
let _planHealBound = false;
let _isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

function skeletonHtml(count = 4) {
  let out = '<div class="skeleton-list" aria-busy="true" aria-label="Chargement…">';
  for (let i = 0; i < count; i++) {
    out += '<div class="skeleton-card"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>';
  }
  return out + '</div>';
}

function updateOfflineBanner(isOffline) {
  _isOffline = !!isOffline;
  const el = $('offlineBanner');
  if (el) el.style.display = _isOffline ? 'block' : 'none';
}

function saveMeCache(uid, me) {
  if (!uid || !me || !isMemberRole_(me.role)) return;
  try {
    localStorage.setItem(ME_CACHE_KEY, JSON.stringify({
      uid,
      status: 'member',
      role: me.role,
      isSuperAdmin: !!me.isSuperAdmin,
      activeHouseholdId: me.activeHouseholdId || '',
      ownerEmail: me.ownerEmail || '',
      displayName: me.displayName || '',
      householdName: typeof me.householdName === 'string' ? me.householdName : '',
      themes: Array.isArray(me.themes) ? me.themes : [],
      eventCats: Array.isArray(me.eventCats) ? me.eventCats : [],
      stores: Array.isArray(me.stores) ? me.stores : DEFAULT_STORES.slice(),
      linkedTrousseauHouseholdId: me.linkedTrousseauHouseholdId || '',
      childProfiles: Array.isArray(me.childProfiles) ? me.childProfiles : [],
      households: Array.isArray(me.households) ? me.households : [],
    }));
  } catch (_) {}
}

function loadMeCache(uid) {
  if (!uid) return null;
  try {
    const raw = localStorage.getItem(ME_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.uid === uid && isMemberRole_(parsed.role) && parsed.activeHouseholdId) {
      return parsed;
    }
  } catch (_) {}
  return null;
}

function clearMeCache() {
  try { localStorage.removeItem(ME_CACHE_KEY); } catch (_) {}
}

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
function jsStr(s) {
  return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
let _msgTimer = null;
function hideMsg() {
  if (_msgTimer) { clearTimeout(_msgTimer); _msgTimer = null; }
  const el = $('msg');
  if (el) el.classList.remove('show');
}
function msg(t, opts = {}) {
  const el = $('msg');
  if (!el) return;
  if (_msgTimer) { clearTimeout(_msgTimer); _msgTimer = null; }
  if (!t) {
    el.classList.remove('show');
    el.innerHTML = '';
    return;
  }
  const hasUndo = opts && typeof opts.onUndo === 'function';
  el.innerHTML = `<span class="msg-text">${esc(t)}</span>` + (hasUndo ? `<button type="button" class="msg-undo">${esc(opts.undoLabel || 'Annuler')}</button>` : '');
  if (hasUndo) {
    const btn = el.querySelector('.msg-undo');
    if (btn) {
      btn.addEventListener('click', () => {
        hideMsg();
        opts.onUndo();
      });
    }
  }
  el.classList.add('show');
  const duration = Number(opts && opts.duration) || (hasUndo ? 5000 : 3000);
  _msgTimer = setTimeout(hideMsg, duration);
}
function errorToast(t) {
  const txt = $('toastText'); const box = $('toast');
  if (txt && box) { txt.textContent = t; box.style.display = 'block'; }
}
function syncToast(t) {
  const el = $('syncToast');
  if (!el) return;
  el.textContent = t;
  el.style.display = 'block';
  setTimeout(() => { el.style.display = 'none'; }, 5000);
}
function whoFromUser(u) {
  const em = String(u && u.email || '').toLowerCase();
  const names = DATA.memberNames && typeof DATA.memberNames === 'object' ? DATA.memberNames : {};
  if (names[em]) return names[em];
  if (u && u.displayName) return String(u.displayName).split(/\s+/)[0];
  return em ? em.split('@')[0] : 'Membre';
}
function validRayon(r) {
  const s = String(r || '').trim();
  return DATA.themes.includes(s) ? s : 'Autre';
}
function validSlot(s) {
  const str = String(s || '').trim();
  return MEALS.concat(EVENT_CATS).includes(str) ? str : 'À classer';
}
function validPart(p) {
  return PARTS.includes(p) ? p : '';
}
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function showAuthError(text, showOpenLink = false, showSwitch = false) {
  const err = $('authError');
  if (err) { err.textContent = text; err.style.display = text ? 'block' : 'none'; }
  const openLink = $('authOpenLink');
  if (openLink) {
    openLink.href = getStandaloneUrl().toString();
    openLink.style.display = showOpenLink ? 'inline-block' : 'none';
  }
  const sw = $('authSwitchBtn');
  if (sw) sw.style.display = showSwitch ? 'inline-flex' : 'none';
}

function setAuthUi(state, message = '') {
  const gate = $('authGate');
  const onboard = $('onboardingGate');
  const shell = $('appShell');
  const btn = $('googleSignInBtn');
  if (state === 'signed-in') {
    if (gate) gate.style.display = 'none';
    if (onboard) onboard.style.display = 'none';
    if (shell) shell.style.display = '';
    showAuthError('', false, false);
    return;
  }
  if (state === 'onboarding') {
    if (gate) gate.style.display = 'none';
    if (shell) shell.style.display = 'none';
    if (onboard) onboard.style.display = 'block';
    const sub = $('onboardingSub');
    if (sub && currentUser && currentUser.email) {
      sub.textContent = `Connecté en tant que ${currentUser.email}. Crée ton foyer ou rejoins un foyer existant avec un code d’invitation.`;
    }
    const msgEl = $('onboardingMsg'); if (msgEl) { msgEl.textContent = ''; msgEl.className = 'member-msg'; }
    const pending = getPendingJoinCode_();
    if (pending) {
      setOnboardingTab('join');
      const codeInp = $('onboardJoinCode');
      if (codeInp) codeInp.value = pending;
    } else {
      setOnboardingTab('create');
    }
    loadTrousseauCandidates_();
    return;
  }
  if (onboard) onboard.style.display = 'none';
  if (gate) gate.style.display = 'block';
  if (shell) shell.style.display = 'none';
  if (btn) {
    btn.disabled = state === 'loading';
    btn.style.display = state === 'denied' ? 'none' : 'inline-flex';
    btn.textContent = state === 'loading' ? 'Connexion en cours…' : 'Se connecter avec Google';
  }
  const isEmbedded = window.self !== window.top;
  if (state === 'denied') {
    showAuthError(message || 'Accès non autorisé pour ce compte.', false, true);
  } else if (message) {
    showAuthError(message, isEmbedded || state === 'popup-error', false);
  } else {
    showAuthError('', isEmbedded, false);
  }
}

async function handleGoogleSignIn() {
  setAuthUi('loading');
  try {
    await signInWithGoogle();
  } catch (err) {
    const code = err && err.code ? err.code : '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      setAuthUi('popup-error', 'La fenêtre de connexion Google a été bloquée ou fermée. Utilise le lien ci-dessous pour ouvrir l’application dans un onglet dédié.');
    } else {
      setAuthUi('signed-out', 'Erreur de connexion : ' + (err && err.message ? err.message : String(err)));
    }
  }
}

async function signOutFamily() {
  releaseWakeLock(true);
  cleanupListeners();
  clearMeCache();
  try { localStorage.removeItem(ACTIVE_HH_STORAGE_KEY); } catch (_) {}
  activeHouseholdId = '';
  userHouseholds = [];
  isSuperAdmin = false;
  accountTokensCache = [];
  lastCreatedAccountBundle = null;
  resetAccountTokenReveal_();
  try { await fetch('/api/media/logout', { method: 'POST', credentials: 'same-origin' }); } catch (_) {}
  try { if (typeof caches !== 'undefined') await caches.delete('courses-buenos-media-v1'); } catch (_) {}
  await signOutUser().catch(() => {});
  setAuthUi('signed-out');
}

function cleanupListeners() {
  unsubs.forEach((u) => { try { u(); } catch (_) {} });
  unsubs = [];
  if (invitedEventsPollTimer) { clearInterval(invitedEventsPollTimer); invitedEventsPollTimer = null; }
  userRole = null;
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.remove('role-guest', 'role-reader');
  }
  _bootedFromCachedMe = false;
  Object.keys(initialLoaded).forEach((k) => { initialLoaded[k] = false; });
  seenDocIds = { courses: new Set(), recettes: new Set(), eventItems: new Set() };
  _newKeys = {};
}

function maybeHighlightNew(kind, docs, nameField, byField) {
  const newOnes = [];
  docs.forEach((d) => {
    const key = d.id;
    if (!seenDocIds[kind].has(key)) {
      seenDocIds[kind].add(key);
      if (initialLoaded[kind] && d[byField] && d[byField] !== currentUserName) {
        newOnes.push({ k: `${kind[0]}${d.id}`, name: d[nameField], by: d[byField] });
      }
    }
  });
  if (newOnes.length) {
    newOnes.forEach((n) => { _newKeys[n.k] = true; });
    const n = newOnes[0];
    syncToast(
      newOnes.length === 1
        ? `${n.by ? n.by + ' a' : 'Quelqu’un a'} ajouté « ${n.name} »`
        : `${newOnes.length} nouveaux articles ajoutés`
    );
    if (_newKeysTimer) clearTimeout(_newKeysTimer);
    _newKeysTimer = setTimeout(() => { _newKeys = {}; render(); }, 6000);
  }
  initialLoaded[kind] = true;
}

function mapCourse(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    nb: Math.max(0, Math.min(999, Math.round(Number(d.nb) || 0))),
    article: d.article || '',
    quantite: d.quantite || '',
    qteNombre: typeof d.qteNombre === 'number' ? d.qteNombre : null,
    qteUnite: d.qteUnite || '',
    panier: d.panier || 'Vide',
    theme: d.theme || 'Autre',
    frequence: d.frequence || 'Non définie',
    notes: d.notes || '',
    ajoutePar: d.ajoutePar || '',
    image: d.image || '',
    createdByUid: d.createdByUid || '',
  };
}

function mapRecette(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    aAcheter: d.aAcheter === true,
    recette: d.recette || '',
    categorie: d.categorie || 'Plat',
    statut: d.statut || 'Idée',
    jour: d.jour || '',
    occasion: d.occasion || '',
    portions: String(d.portions == null ? '' : d.portions),
    ingredients: d.ingredients || '',
    etapes: d.etapes || '',
    ingredientsExclus: Array.isArray(d.ingredientsExclus)
      ? d.ingredientsExclus.filter((x) => typeof x === 'string' && x.length >= 1 && x.length <= 128).slice(0, 200)
      : [],
    ingredientsAjustes: sanitizeQtyMap_(d.ingredientsAjustes),
    photos: sanitizeRecettePhotos_(d.photos),
    ajoutePar: d.ajoutePar || '',
    createdByUid: d.createdByUid || '',
  };
}

// ---------- #135 : Helpers photos de recettes ----------
const MAX_RECETTE_PHOTOS_ = 5;
const PHOTO_ID_RE_ = /^[a-zA-Z0-9_-]{8,40}$/;
let _fichePhotoIdxByRecId = {};
let _recPhotoBusy = false;
let _recPhotoStatusText = '';
let _photoLbState = { urls: [], idx: 0 };
let cookShowPhoto_ = (() => {
  try { return localStorage.getItem('cook-show-photo') === '1'; } catch (_) { return false; }
})();

function sanitizeRecettePhotos_(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!PHOTO_ID_RE_.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      w: Number.isInteger(item.w) ? item.w : 1,
      h: Number.isInteger(item.h) ? item.h : 1,
      size: Number.isInteger(item.size) ? item.size : 1,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
    });
    if (out.length >= MAX_RECETTE_PHOTOS_) break;
  }
  return out;
}

function recettePhotoUrl_(recetteId, photoId, variant) {
  if (!recetteId || !photoId || !PHOTO_ID_RE_.test(photoId)) return '';
  const v = variant === 'thumb' ? 'thumb' : 'full';
  return `/api/media/recettes/${encodeURIComponent(recetteId)}/${encodeURIComponent(photoId)}/${v}`;
}

function recettePrimaryPhoto_(r, variant) {
  if (!r || !Array.isArray(r.photos) || !r.photos.length) return '';
  return recettePhotoUrl_(r.id, r.photos[0].id, variant || 'thumb');
}

function recetteAllPhotoUrls_(r, variant) {
  if (!r || !Array.isArray(r.photos) || !r.photos.length) return [];
  return r.photos.map((p) => recettePhotoUrl_(r.id, p.id, variant || 'full')).filter(Boolean);
}

async function authedApiFetch_(path, opts) {
  const options = opts ? { ...opts } : {};
  const headers = new Headers(options.headers || {});
  if (currentUser && typeof currentUser.getIdToken === 'function') {
    const token = await currentUser.getIdToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }
  options.headers = headers;
  options.credentials = 'same-origin';
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur serveur (${res.status})`);
  return data;
}

async function compressPhotoFile_(file) {
  if (!file) throw new Error('Fichier manquant.');
  if (file.type === 'image/webp' && file.size <= 350 * 1024) return file;
  try {
    let bitmap = null;
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file);
    } else {
      const objUrl = URL.createObjectURL(file);
      bitmap = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(objUrl); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(objUrl); reject(new Error('Image illisible')); };
        img.src = objUrl;
      });
    }
    const maxDim = 1600;
    const sw = bitmap.width || 1;
    const sh = bitmap.height || 1;
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const tw = Math.max(1, Math.round(sw * scale));
    const th = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, tw, th);
    if (typeof bitmap.close === 'function') bitmap.close();
    let blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.82));
    if (!blob || blob.type !== 'image/webp') {
      blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    }
    return blob || file;
  } catch (_) {
    // Repli serveur (sharp convertira et réduira l’image)
    return file;
  }
}

function editPhotosCardHtml_(recId) {
  const r = DATA.recettes.find((x) => x.id === recId);
  const photos = r && Array.isArray(r.photos) ? r.photos : [];
  const full = photos.length >= MAX_RECETTE_PHOTOS_;
  const gridHtml = photos.length
    ? `<div class="edit-photo-grid">${photos.map((p, idx) => {
        const thumb = recettePhotoUrl_(recId, p.id, 'thumb');
        const isFirst = idx === 0;
        return `<div class="edit-photo-tile${isFirst ? ' primary' : ''}">` +
          (isFirst ? '<span class="edit-photo-primary-badge">Principale</span>' : '') +
          `<img loading="lazy" src="${esc(thumb)}" alt="Photo ${idx + 1}" onclick="openRecetteLightbox('${jsStr(recId)}',${idx})">` +
          `<div class="edit-photo-actions">` +
            `<button type="button" class="star${isFirst ? ' on' : ''}" title="${isFirst ? 'Photo principale' : 'Définir comme principale'}" ${isFirst || _recPhotoBusy ? 'disabled' : ''} onclick="setRecPhotoPrimary('${jsStr(recId)}','${jsStr(p.id)}')">${isFirst ? '★' : '☆'}</button>` +
            `<button type="button" title="Déplacer à gauche" ${idx === 0 || _recPhotoBusy ? 'disabled' : ''} onclick="moveRecPhoto('${jsStr(recId)}','${jsStr(p.id)}',-1)">‹</button>` +
            `<button type="button" title="Déplacer à droite" ${idx === photos.length - 1 || _recPhotoBusy ? 'disabled' : ''} onclick="moveRecPhoto('${jsStr(recId)}','${jsStr(p.id)}',1)">›</button>` +
            `<button type="button" class="del" title="Supprimer la photo" ${_recPhotoBusy ? 'disabled' : ''} onclick="askDeleteRecPhoto('${jsStr(recId)}','${jsStr(p.id)}')">🗑</button>` +
          `</div>` +
        `</div>`;
      }).join('')}</div>`
    : '<div class="edit-photos-empty">Aucune photo pour le moment. Touchez « ＋ Ajouter » pour en prendre une ou choisir depuis la galerie.</div>';
  return `<div class="edit-photos-head">` +
      `<span class="edit-photos-title">📷 Photos (${photos.length}/${MAX_RECETTE_PHOTOS_})</span>` +
      `<button type="button" class="edit-photos-add" ${full || _recPhotoBusy ? 'disabled' : ''} onclick="triggerRecPhotoUpload()">${full ? 'Max atteint' : '＋ Ajouter'}</button>` +
    `</div>` +
    gridHtml +
    (_recPhotoStatusText ? `<div class="edit-photos-status">${esc(_recPhotoStatusText)}</div>` : '');
}

function refreshEditPhotosCard_() {
  const el = $('editPhotosCard');
  if (!el || !recetteEditDraft || recetteEditDraft.kind === 'block') return;
  el.innerHTML = editPhotosCardHtml_(recetteEditDraft.id);
}

function triggerRecPhotoUpload() {
  if (_recPhotoBusy) return;
  const inp = $('recPhotoFileInput');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

async function onRecPhotoFilesSelected(input) {
  if (!input || !input.files || !input.files.length) return;
  if (!recetteEditDraft || recetteEditDraft.kind === 'block') return;
  const recId = recetteEditDraft.id;
  const r = DATA.recettes.find((x) => x.id === recId);
  if (!r) return;
  const curCount = Array.isArray(r.photos) ? r.photos.length : 0;
  const slots = MAX_RECETTE_PHOTOS_ - curCount;
  if (slots <= 0) { msg(`Maximum ${MAX_RECETTE_PHOTOS_} photos par recette.`); return; }
  const files = Array.from(input.files).slice(0, slots);
  if (input.files.length > slots) msg(`Seules les ${slots} première(s) photo(s) seront ajoutées (max ${MAX_RECETTE_PHOTOS_}).`);
  _recPhotoBusy = true;
  let uploaded = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      _recPhotoStatusText = `Envoi photo ${i + 1}/${files.length}…`;
      refreshEditPhotosCard_();
      const compressed = await compressPhotoFile_(files[i]);
      const fd = new FormData();
      const ext = compressed.type === 'image/webp' ? 'webp' : (compressed.type === 'image/jpeg' ? 'jpg' : 'img');
      fd.append('file', compressed, `photo.${ext}`);
      const resp = await authedApiFetch_(`/api/recettes/${encodeURIComponent(recId)}/photos`, {
        method: 'POST',
        body: fd,
      });
      if (resp && Array.isArray(resp.photos)) {
        r.photos = sanitizeRecettePhotos_(resp.photos);
      }
      uploaded++;
    }
    msg(uploaded === 1 ? 'Photo ajoutée' : `${uploaded} photos ajoutées`);
  } catch (err) {
    errorToast(err && err.message ? err.message : 'Erreur lors de l’envoi de la photo.');
  } finally {
    _recPhotoBusy = false;
    _recPhotoStatusText = '';
    input.value = '';
    refreshEditPhotosCard_();
  }
}

async function setRecPhotoPrimary(recId, photoId) {
  if (_recPhotoBusy) return;
  const r = DATA.recettes.find((x) => x.id === recId); if (!r) return;
  _recPhotoBusy = true;
  _recPhotoStatusText = 'Mise à jour…';
  refreshEditPhotosCard_();
  try {
    const resp = await authedApiFetch_(`/api/recettes/${encodeURIComponent(recId)}/photos/reorder`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryId: photoId }),
    });
    if (resp && Array.isArray(resp.photos)) {
      r.photos = sanitizeRecettePhotos_(resp.photos);
      _fichePhotoIdxByRecId[recId] = 0;
    }
    msg('Photo principale mise à jour');
  } catch (err) {
    errorToast(err && err.message ? err.message : 'Impossible de changer la photo principale.');
  } finally {
    _recPhotoBusy = false;
    _recPhotoStatusText = '';
    refreshEditPhotosCard_();
  }
}

async function moveRecPhoto(recId, photoId, dir) {
  if (_recPhotoBusy) return;
  const r = DATA.recettes.find((x) => x.id === recId); if (!r || !Array.isArray(r.photos)) return;
  const idx = r.photos.findIndex((p) => p.id === photoId);
  const targetIdx = idx + dir;
  if (idx < 0 || targetIdx < 0 || targetIdx >= r.photos.length) return;
  const ids = r.photos.map((p) => p.id);
  const [moved] = ids.splice(idx, 1);
  ids.splice(targetIdx, 0, moved);
  _recPhotoBusy = true;
  _recPhotoStatusText = 'Réorganisation…';
  refreshEditPhotosCard_();
  try {
    const resp = await authedApiFetch_(`/api/recettes/${encodeURIComponent(recId)}/photos/reorder`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: ids }),
    });
    if (resp && Array.isArray(resp.photos)) r.photos = sanitizeRecettePhotos_(resp.photos);
  } catch (err) {
    errorToast(err && err.message ? err.message : 'Impossible de réordonner les photos.');
  } finally {
    _recPhotoBusy = false;
    _recPhotoStatusText = '';
    refreshEditPhotosCard_();
  }
}

function askDeleteRecPhoto(recId, photoId) {
  if (_recPhotoBusy) return;
  deleteTarget = null;
  confirmCallback = async () => {
    const r = DATA.recettes.find((x) => x.id === recId);
    _recPhotoBusy = true;
    _recPhotoStatusText = 'Suppression…';
    refreshEditPhotosCard_();
    try {
      const resp = await authedApiFetch_(`/api/recettes/${encodeURIComponent(recId)}/photos/${encodeURIComponent(photoId)}`, {
        method: 'DELETE',
      });
      if (r && resp && Array.isArray(resp.photos)) {
        r.photos = sanitizeRecettePhotos_(resp.photos);
        if ((_fichePhotoIdxByRecId[recId] || 0) >= r.photos.length) _fichePhotoIdxByRecId[recId] = 0;
      }
      msg('Photo supprimée');
    } catch (err) {
      errorToast(err && err.message ? err.message : 'Impossible de supprimer la photo.');
    } finally {
      _recPhotoBusy = false;
      _recPhotoStatusText = '';
      refreshEditPhotosCard_();
    }
  };
  $('confirmTitle').textContent = 'Supprimer cette photo ?';
  $('confirmText').textContent = 'La photo sera définitivement retirée de cette recette.';
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}

function selectFichePhoto(recId, idx) {
  _fichePhotoIdxByRecId[recId] = idx;
  renderRecetteDetail();
}

let _photoLbLastSwipeAt = 0;
let _photoLbSwipeBound = false;

function bindPhotoLightboxSwipe_() {
  if (_photoLbSwipeBound) return;
  const target = $('photoLightboxOverlay');
  if (!target) return;
  _photoLbSwipeBound = true;

  let drag = null;
  const resetImg = () => {
    const img = $('photoLbImg');
    if (img) {
      img.classList.remove('dragging');
      img.style.transform = '';
      img.style.opacity = '';
    }
  };
  const finishDrag = (dx, dt) => {
    if (!drag) return;
    const locked = drag.locked;
    drag = null;
    resetImg();
    if (!locked) return;
    const vel = dt > 0 ? Math.abs(dx) / dt : 0;
    if (Math.abs(dx) >= 48 || (Math.abs(dx) >= 24 && vel >= 0.4)) {
      _photoLbLastSwipeAt = Date.now();
      stepPhotoLightbox(dx < 0 ? 1 : -1);
    } else if (Math.abs(dx) >= 10) {
      _photoLbLastSwipeAt = Date.now();
    }
  };
  const moveDrag = (x, y, ev) => {
    if (!drag) return;
    const dx = x - drag.x0;
    const dy = y - drag.y0;
    if (!drag.locked) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
        drag.locked = true;
      } else if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        drag = null;
        resetImg();
        return;
      } else {
        return;
      }
    }
    if (ev && ev.cancelable) ev.preventDefault();
    drag.dx = dx;
    const img = $('photoLbImg');
    if (img) {
      img.classList.add('dragging');
      img.style.transform = `translateX(${dx}px)`;
      img.style.opacity = String(Math.max(0.55, 1 - Math.abs(dx) / 500));
    }
  };

  target.addEventListener('touchstart', (e) => {
    if (_photoLbState.urls.length < 2 || e.touches.length !== 1) return;
    if (e.target && e.target.closest && e.target.closest('button')) return;
    const t = e.touches[0];
    drag = { kind: 'touch', x0: t.clientX, y0: t.clientY, dx: 0, t0: Date.now(), locked: false };
  }, { passive: true });
  target.addEventListener('touchmove', (e) => {
    if (!drag || drag.kind !== 'touch' || e.touches.length !== 1) return;
    const t = e.touches[0];
    moveDrag(t.clientX, t.clientY, e);
  }, { passive: false });
  target.addEventListener('touchend', () => {
    if (!drag || drag.kind !== 'touch') return;
    finishDrag(drag.dx, Date.now() - drag.t0);
  });
  target.addEventListener('touchcancel', () => {
    if (!drag || drag.kind !== 'touch') return;
    drag = null;
    resetImg();
  });

  target.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || _photoLbState.urls.length < 2) return;
    if (e.target && e.target.closest && e.target.closest('button')) return;
    drag = { kind: 'mouse', x0: e.clientX, y0: e.clientY, dx: 0, t0: Date.now(), locked: false };
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag || drag.kind !== 'mouse') return;
    moveDrag(e.clientX, e.clientY, e);
  });
  window.addEventListener('mouseup', () => {
    if (!drag || drag.kind !== 'mouse') return;
    finishDrag(drag.dx, Date.now() - drag.t0);
  });
}

function onPhotoLbBackdropClick(ev) {
  if (Date.now() - _photoLbLastSwipeAt <= 350) return;
  const ov = $('photoLightboxOverlay');
  if (ev && (ev.target === ov || (ev.target && ev.target.classList && ev.target.classList.contains('photo-lb-wrap')))) {
    closePhotoLightbox();
  }
}

function openPhotoLightbox(urls, idx) {
  const list = (Array.isArray(urls) ? urls : []).filter((u) => typeof u === 'string' && u);
  if (!list.length) return;
  _photoLbState = { urls: list, idx: Math.max(0, Math.min(list.length - 1, Number(idx) || 0)) };
  bindPhotoLightboxSwipe_();
  renderPhotoLightbox_();
  const ov = $('photoLightboxOverlay');
  if (ov) ov.style.display = 'flex';
}

function openRecetteLightbox(recId, idx) {
  const r = DATA.recettes.find((x) => x.id === recId);
  if (!r) return;
  openPhotoLightbox(recetteAllPhotoUrls_(r, 'full'), idx || 0);
}

function openBlockLightbox(bKey) {
  const b = resolveBlockKey_(bKey);
  if (!b) return;
  const linked = b.recetteId ? DATA.recettes.find((x) => x.id === b.recetteId) : null;
  if (linked && Array.isArray(linked.photos) && linked.photos.length) {
    openPhotoLightbox(recetteAllPhotoUrls_(linked, 'full'), 0);
  } else if (b.inheritedPhotoUrl && /^(\/api\/media\/|https:\/\/)/.test(b.inheritedPhotoUrl)) {
    openPhotoLightbox([b.inheritedPhotoUrl], 0);
  }
}

function renderPhotoLightbox_() {
  const { urls, idx } = _photoLbState;
  const img = $('photoLbImg');
  if (img) {
    img.classList.remove('dragging');
    img.style.transform = '';
    img.style.opacity = '';
    img.src = urls[idx] || '';
  }
  const cnt = $('photoLbCount'); if (cnt) cnt.textContent = urls.length > 1 ? `${idx + 1} / ${urls.length}` : '';
  const prev = $('photoLbPrev'); if (prev) prev.style.display = urls.length > 1 ? 'flex' : 'none';
  const next = $('photoLbNext'); if (next) next.style.display = urls.length > 1 ? 'flex' : 'none';
}

function stepPhotoLightbox(dir) {
  if (_photoLbState.urls.length < 2) return;
  const n = _photoLbState.urls.length;
  _photoLbState.idx = (_photoLbState.idx + dir + n) % n;
  renderPhotoLightbox_();
}

function closePhotoLightbox() {
  const ov = $('photoLightboxOverlay');
  if (ov) ov.style.display = 'none';
  const img = $('photoLbImg');
  if (img) {
    img.classList.remove('dragging');
    img.style.transform = '';
    img.style.opacity = '';
    img.src = '';
  }
}

let _cookPhotoCurrent = { url: '', urls: [], alt: '' };
function syncCookPhoto_(photoUrl, urls, alt) {
  _cookPhotoCurrent = { url: photoUrl || '', urls: Array.isArray(urls) ? urls : (photoUrl ? [photoUrl] : []), alt: alt || '' };
  const btn = $('cookPhotoBtn');
  const banner = $('cookPhotoBanner');
  if (!btn || !banner) return;
  if (!photoUrl) {
    btn.style.display = 'none';
    banner.style.display = 'none';
    banner.innerHTML = '';
    return;
  }
  btn.style.display = '';
  btn.classList.toggle('on', cookShowPhoto_);
  btn.setAttribute('aria-pressed', cookShowPhoto_ ? 'true' : 'false');
  if (cookShowPhoto_) {
    banner.style.display = '';
    banner.innerHTML = `<img src="${esc(photoUrl)}" alt="${esc(alt)}" onclick="openPhotoLightbox(_cookPhotoUrls_(),0)">`;
  } else {
    banner.style.display = 'none';
    banner.innerHTML = '';
  }
}
function _cookPhotoUrls_() { return _cookPhotoCurrent.urls || []; }
function toggleCookPhoto() {
  cookShowPhoto_ = !cookShowPhoto_;
  try { localStorage.setItem('cook-show-photo', cookShowPhoto_ ? '1' : '0'); } catch (_) {}
  syncCookPhoto_(_cookPhotoCurrent.url, _cookPhotoCurrent.urls, _cookPhotoCurrent.alt);
  applyCookSplit_();
}

function mapIng(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    recetteId: d.recetteId || '',
    name: d.name || '',
    base: Number(d.base) || 0,
    unit: d.unit || '',
    rayon: d.rayon || 'Autre',
    mode: d.mode === 'ajusté' ? 'ajusté' : 'suivi',
    adj: Number(d.adj) || 0,
    ordre: (typeof d.ordre === 'number' && Number.isFinite(d.ordre) && d.ordre >= 0 && d.ordre <= 100000) ? Math.round(d.ordre) : null,
    createdByUid: d.createdByUid || '',
  };
}

function mapEvent(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    name: d.name || '',
    created: d.created || '',
    createdBy: d.createdBy || '',
    partageActif: d.partageActif === true,
    expiration: d.expiration || '',
    dateDebut: d.dateDebut || '',
    dateFin: d.dateFin || '',
    invitedEmails: Array.isArray(d.invitedEmails) ? d.invitedEmails.slice() : [],
    invitedNames: d.invitedNames && typeof d.invitedNames === 'object' && !Array.isArray(d.invitedNames) ? { ...d.invitedNames } : {},
    createdByUid: d.createdByUid || '',
  };
}

function mapEventItem(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    eventId: d.eventId || '',
    name: d.name || '',
    rayon: d.rayon || 'Autre',
    quantite: Math.max(1, Math.min(999, Math.round(Number(d.quantite) || 1))),
    achete: d.achete === true,
    ajoutePar: d.ajoutePar || '',
    modifiePar: d.modifiePar || '',
    jour: d.jour || '',
    repas: mapMealType(d.repas || 'À classer'),
    image: d.image || '',
    partie: d.partie || '',
    commentaire: d.commentaire || '',
    // Quantité structurée (3e série, harmonisation avec les articles de
    // courses) : nombre + unité de la liste contrôlée, en plus du compteur.
    qteNombre: typeof d.qteNombre === 'number' ? d.qteNombre : null,
    qteUnite: d.qteUnite || '',
    blocId: d.blocId || '',
    ordre: (typeof d.ordre === 'number' && Number.isInteger(d.ordre) && d.ordre >= 0 && d.ordre <= 100000) ? d.ordre : null,
    createdByUid: d.createdByUid || '',
  };
}

function mapMealTitle(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    eventId: d.eventId || '',
    jour: d.jour || '',
    repas: mapMealType(d.repas || 'Midi'),
    titre: d.titre || '',
    partie: validPart(d.partie) || 'Plat',
    preparation: d.preparation || '',
    createdByUid: d.createdByUid || '',
  };
}

// Bloc recette d'événement (#122) : repas au nouveau vocabulaire, jour ''
// pour les catégories hors repas.
function mapEventBlock(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    eventId: d.eventId || '',
    jour: d.jour || '',
    repas: mapMealType(d.repas || 'À classer'),
    titre: d.titre || '',
    categorie: RECETTE_CATS.includes(d.categorie) ? d.categorie : 'Plat',
    recetteId: d.recetteId || '',
    personnes: Math.max(1, Math.min(99, Math.round(Number(d.personnes) || 4))),
    preparation: d.preparation || '',
    ordre: Number(d.ordre) || 0,
    createdByUid: d.createdByUid || '',
  };
}

// Repas du semainier (#118).
function mapPlanningMeal(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    date: d.date || '',
    type: MEAL_TYPES.includes(d.type) ? d.type : 'Midi',
    ordre: Number(d.ordre) || 0,
    createdByUid: d.createdByUid || '',
  };
}

// Placement d'une recette dans un repas du semainier (#118).
function mapPlanningPlacement(docSnap) {
  const d = docSnap.data() || {};
  return {
    id: docSnap.id,
    repasId: d.repasId || '',
    date: d.date || '',
    recetteId: d.recetteId || '',
    personnes: Math.max(1, Math.min(99, Math.round(Number(d.personnes) || 4))),
    aAcheter: d.aAcheter === true,
    // 6e série : ingrédients exclus du panier pour CE placement
    // (identifiants d'ingrédients de la recette) — absents = tous pris.
    ingredientsExclus: Array.isArray(d.ingredientsExclus)
      ? d.ingredientsExclus.filter((x) => typeof x === 'string' && x.length >= 1 && x.length <= 128).slice(0, 200)
      : [],
    // 7e série : quantités AJUSTÉES pour CE placement — carte
    // { identifiant d'ingrédient : quantité TOTALE à acheter, dans
    // l'unité de l'ingrédient }. Assainie à la lecture : seules les
    // entrées à valeur numérique finie dans [0, 1000000] survivent
    // (les règles Firestore bornent le nombre d'entrées mais ne peuvent
    // pas valider chaque valeur d'une carte).
    ingredientsAjustes: sanitizeQtyMap_(d.ingredientsAjustes),
    ordre: Number(d.ordre) || 0,
    createdByUid: d.createdByUid || '',
  };
}

// Carte d'ajustements de quantités { idIngrédient : quantité totale } :
// ne retient que les entrées valides (clé chaîne 1..128, valeur NOMBRE
// fini 0..1000000 arrondi à 3 décimales — aucune coercition : une
// chaîne, un booléen ou null sont écartés, pas convertis), 200 entrées
// max. Utilisée pour les placements du semainier (ingredientsAjustes).
function sanitizeQtyMap_(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  let n = 0;
  for (const k of Object.keys(v)) {
    if (n >= 200) break;
    if (typeof k !== 'string' || k.length < 1 || k.length > 128) continue;
    const num = v[k];
    if (typeof num !== 'number' || !Number.isFinite(num) || num < 0 || num > 1000000) continue;
    out[k] = Math.round(num * 1000) / 1000;
    n++;
  }
  return out;
}

async function authFetch(url, options = {}) {
  if (!currentUser) throw new Error('Authentification requise.');
  const token = await currentUser.getIdToken();
  const headers = { ...(options.headers || {}), Authorization: `Bearer ${token}` };
  if (activeHouseholdId && !headers['X-Household-Id'] && !headers['x-household-id']) {
    headers['X-Household-Id'] = activeHouseholdId;
  }
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Erreur serveur (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function setRoleUi(role) {
  const isGuest = role === 'event_guest';
  const isReader = role === 'reader';
  const isManager = role === 'owner' || role === 'admin';
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle('role-guest', isGuest);
    document.body.classList.toggle('role-reader', isReader);
  }
  const tabsEl = document.querySelector('.tabs');
  if (tabsEl) tabsEl.style.display = isGuest ? 'none' : '';
  const adminBtn = $('adminBtn');
  if (adminBtn) adminBtn.style.display = (isGuest || isReader) ? 'none' : '';
  const burgerBtn = document.querySelector('.burger');
  if (burgerBtn) burgerBtn.style.display = '';
  const guestBanner = $('eventGuestBanner');
  if (guestBanner) guestBanner.style.display = isGuest ? 'block' : 'none';
  const readerBanner = $('readerBanner');
  if (readerBanner) readerBanner.style.display = isReader ? 'block' : 'none';
  const adminMembersSec = $('adminMembersSection');
  if (adminMembersSec) adminMembersSec.style.display = isManager ? 'block' : 'none';
  const accountAdminSec = $('accountAdminSection');
  if (accountAdminSec) accountAdminSec.style.display = (!isGuest && !isReader) ? 'block' : 'none';
  updateFabVisibility();
}

function applyInvitedEventsPayload(d) {
  if (!d) return;
  if (Array.isArray(d.themes) && d.themes.length) DATA.themes = d.themes.slice();
  if (Array.isArray(d.eventCats) && d.eventCats.length) {
    DATA.eventCats = d.eventCats.slice();
    EVENT_CATS = d.eventCats.slice();
  }
  if (d.displayName) currentUserName = d.displayName;
  const items = (Array.isArray(d.eventItems) ? d.eventItems : []).map((it) => ({
    ...it,
    repas: mapMealType(it.repas || 'À classer'),
    blocId: it.blocId || '',
    ordre: (typeof it.ordre === 'number' && Number.isInteger(it.ordre) && it.ordre >= 0 && it.ordre <= 100000) ? it.ordre : null,
  }));
  maybeHighlightNew('eventItems', items, 'name', 'ajoutePar');
  DATA.events = Array.isArray(d.events) ? d.events : [];
  DATA.eventItems = items;
  DATA.eventBlocks = (Array.isArray(d.eventBlocks) ? d.eventBlocks : []).map((b) => ({
    ...b,
    repas: mapMealType(b.repas || 'Dîner'),
  }));
  DATA.mealTitles = (Array.isArray(d.mealTitles) ? d.mealTitles : []).map((t) => ({
    ...t,
    repas: mapMealType(t.repas || 'Midi'),
  }));
  DATA.courses = [];
  DATA.recettes = [];
  DATA.recetteIngs = [];
  initialLoaded.events = true;
  initialLoaded.eventItems = true;
  initialLoaded.mealTitles = true;
  initialLoaded.eventBlocks = true;
  refreshThemeControls();
  render();
}

async function invitedGuestAction(method, url, body) {
  try {
    // Les anciens endpoints (/meal-title) attendent Midi/Soir ; les endpoints
    // modernes (/blocks, /items, /meals/*) gèrent nativement les 5 MEAL_TYPES.
    let outBody = body;
    const isLegacyTitleRoute = /\/meal-title(\?|$)/.test(String(url || ''));
    if (isLegacyTitleRoute && body && typeof body === 'object') {
      outBody = { ...body };
      ['repas', 'aRepas', 'bRepas'].forEach((k) => {
        if (outBody[k]) outBody[k] = unmapMealType(outBody[k]);
      });
    }
    const data = await authFetch(url, {
      method,
      body: outBody !== undefined ? JSON.stringify(outBody) : undefined,
    });
    applyInvitedEventsPayload(data);
    return data;
  } catch (err) {
    if (err && err.status === 403) {
      cleanupListeners();
      setAuthUi('denied', 'Ton accès à cet événement a été retiré.');
      return null;
    }
    throw err;
  }
}

async function pollInvitedEvents() {
  if (userRole !== 'event_guest' || invitedSyncBusy || recetteEditing || document.visibilityState !== 'visible') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    updateOfflineBanner(true);
    return;
  }
  const ovs = document.querySelectorAll('.overlay');
  for (let i = 0; i < ovs.length; i++) if (ovs[i].style.display === 'flex') return;
  invitedSyncBusy = true;
  try {
    await invitedGuestAction('GET', '/api/invited-events');
  } catch (_) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      updateOfflineBanner(true);
    }
  } finally {
    invitedSyncBusy = false;
  }
}

function getPendingJoinCode_() {
  try { return sessionStorage.getItem(PENDING_JOIN_KEY) || ''; } catch (_) { return ''; }
}
function setPendingJoinCode_(code) {
  try {
    if (code) sessionStorage.setItem(PENDING_JOIN_KEY, String(code).trim().toUpperCase());
    else sessionStorage.removeItem(PENDING_JOIN_KEY);
  } catch (_) {}
}
function captureJoinCodeFromUrl_() {
  try {
    const u = new URL(window.location.href);
    const code = (u.searchParams.get('join') || '').trim().toUpperCase();
    if (!code) return;
    setPendingJoinCode_(code);
    u.searchParams.delete('join');
    window.history.replaceState({}, '', u.pathname + (u.search ? u.search : '') + u.hash);
  } catch (_) {}
}

function setOnboardingTab(tab) {
  const isJoin = tab === 'join';
  const tc = $('onboardTabCreate'); if (tc) { tc.className = isJoin ? '' : 'on'; tc.setAttribute('aria-selected', isJoin ? 'false' : 'true'); }
  const tj = $('onboardTabJoin'); if (tj) { tj.className = isJoin ? 'on' : ''; tj.setAttribute('aria-selected', isJoin ? 'true' : 'false'); }
  const pc = $('onboardCreatePane'); if (pc) pc.style.display = isJoin ? 'none' : '';
  const pj = $('onboardJoinPane'); if (pj) pj.style.display = isJoin ? '' : 'none';
  const m = $('onboardingMsg'); if (m) { m.textContent = ''; m.className = 'member-msg'; }
}

async function loadTrousseauCandidates_() {
  const box = $('trousseauCandidatesBox');
  if (!box || !currentUser) return;
  box.style.display = 'none';
  box.innerHTML = '';
  try {
    const res = await authFetch('/api/households/trousseau-candidates');
    const cands = Array.isArray(res.candidates) ? res.candidates : [];
    if (!cands.length) return;
    box.innerHTML =
      `<div class="flabel" style="padding-left:0;margin-bottom:4px">🧳 Foyer détecté sur Lia fait ta valise</div>` +
      cands.map((c) => {
        const ch = Array.isArray(c.childProfiles) && c.childProfiles.length ? ` · Enfants : ${esc(c.childProfiles.join(', '))}` : '';
        return `<div class="trousseau-cand-row"><div><b>${esc(c.name)}</b><div class="sub">${ch ? ch.slice(3) : 'Profil foyer partagé'}</div></div><button type="button" class="trousseau-cand-btn" onclick="createHouseholdFromOnboarding('${jsStr(c.id)}','${jsStr(c.name)}')">Lier et créer</button></div>`;
      }).join('');
    box.style.display = '';
  } catch (_) {}
}

async function createHouseholdFromOnboarding(trousseauId, trousseauName) {
  const name = (trousseauName || ($('onboardHouseholdName') && $('onboardHouseholdName').value.trim()) || '').trim();
  if (!name) { setMemberMsg('onboardingMsg', 'Indique un nom pour ton foyer.', true); if ($('onboardHouseholdName')) $('onboardHouseholdName').focus(); return; }
  setMemberMsg('onboardingMsg', 'Création du foyer…', false);
  try {
    const res = await authFetch('/api/households', {
      method: 'POST',
      body: JSON.stringify({ name, linkTrousseauHouseholdId: trousseauId || undefined }),
    });
    if (res && res.householdId) {
      setPendingJoinCode_('');
      await startFamilySession(currentUser, res.householdId);
    }
  } catch (err) {
    setMemberMsg('onboardingMsg', err && err.message ? err.message : 'Erreur lors de la création.', true);
  }
}

async function joinHouseholdFromOnboarding() {
  const code = ($('onboardJoinCode') && $('onboardJoinCode').value.trim().toUpperCase()) || '';
  const name = ($('onboardJoinName') && $('onboardJoinName').value.trim()) || '';
  if (!code) { setMemberMsg('onboardingMsg', 'Saisis le code d’invitation.', true); if ($('onboardJoinCode')) $('onboardJoinCode').focus(); return; }
  setMemberMsg('onboardingMsg', 'Vérification du code…', false);
  try {
    const res = await authFetch('/api/households/join', {
      method: 'POST',
      body: JSON.stringify({ code, name }),
    });
    if (res && res.householdId) {
      setPendingJoinCode_('');
      await startFamilySession(currentUser, res.householdId);
    }
  } catch (err) {
    setMemberMsg('onboardingMsg', err && err.message ? err.message : 'Code invalide ou expiré.', true);
  }
}

function renderHouseholdSwitchers_() {
  const sideName = $('sidebarHouseholdName');
  const sideSel = $('sidebarHouseholdSelect');
  if (sideName) {
    sideName.textContent = DATA.householdName || 'Suite Lia fait pour toi';
    sideName.style.display = userHouseholds.length > 1 ? 'none' : '';
  }
  if (sideSel) {
    if (userHouseholds.length > 1) {
      sideSel.innerHTML = userHouseholds.map((h) => (
        `<option value="${esc(h.id)}"${h.id === activeHouseholdId ? ' selected' : ''}>${esc(h.name)}</option>`
      )).join('');
      sideSel.style.display = '';
    } else {
      sideSel.style.display = 'none';
    }
  }
  const hhSec = $('accountHouseholdsSection');
  const hhList = $('accountHouseholdsList');
  if (hhSec && hhList) {
    const showHh = isMemberRole_(userRole);
    hhSec.style.display = showHh ? 'block' : 'none';
    if (showHh) {
      hhList.innerHTML = userHouseholds.map((h) => {
        const isActive = h.id === activeHouseholdId;
        const canLeave = h.role !== 'owner';
        return `<div class="member-row"><div class="member-info"><div class="member-name">${esc(h.name)} <span class="member-badge">${esc(roleDisplayLabel_(h.role))}</span></div><div class="member-email">${h.memberCount || 1} membre${(h.memberCount || 1) > 1 ? 's' : ''}</div></div><div class="hh-row-actions">${isActive ? '<span class="hh-active-pill">Actif</span>' : `<button type="button" class="hh-switch-btn" onclick="switchHousehold('${jsStr(h.id)}')">Basculer</button>`}${canLeave ? `<button type="button" class="hh-leave-btn" onclick="leaveHousehold('${jsStr(h.id)}','${jsStr(h.name)}')">Quitter</button>` : ''}</div></div>`;
      }).join('');
    }
  }
  const childBox = $('accountChildProfiles');
  if (childBox) {
    if (Array.isArray(DATA.childProfiles) && DATA.childProfiles.length > 0 && isMemberRole_(userRole)) {
      childBox.innerHTML = `<span>🧳 Profils enfants (Lia fait ta valise) :</span>` + DATA.childProfiles.map((c) => `<span class="child-pill">${esc(c)}</span>`).join('');
      childBox.style.display = 'flex';
    } else {
      childBox.style.display = 'none';
      childBox.innerHTML = '';
    }
  }
}

async function switchHousehold(hhId) {
  if (!hhId || hhId === activeHouseholdId || !currentUser) return;
  try { localStorage.setItem(ACTIVE_HH_STORAGE_KEY, hhId); } catch (_) {}
  DATA.courses = [];
  DATA.recettes = [];
  DATA.recetteIngs = [];
  DATA.events = [];
  DATA.eventItems = [];
  DATA.mealTitles = [];
  DATA.eventBlocks = [];
  DATA.planningMeals = [];
  DATA.planningPlacements = [];
  DATA.invitedEmails = [];
  DATA.memberNames = {};
  DATA.memberRoles = {};
  DATA.childProfiles = [];
  accountTokensCache = [];
  resetAccountTokenReveal_();
  await startFamilySession(currentUser, hhId);
  msg('Foyer changé');
}

function openHouseholdAction(mode) {
  const isJoin = mode === 'join';
  const title = $('hhActionTitle'); if (title) title.textContent = isJoin ? '🔑 Rejoindre un foyer' : '🏠 Créer un foyer';
  const cp = $('hhActionCreatePane'); if (cp) cp.style.display = isJoin ? 'none' : '';
  const jp = $('hhActionJoinPane'); if (jp) jp.style.display = isJoin ? '' : 'none';
  if ($('hhCreateName')) $('hhCreateName').value = '';
  if ($('hhJoinCode')) $('hhJoinCode').value = isJoin ? (getPendingJoinCode_() || '') : '';
  if ($('hhJoinName')) $('hhJoinName').value = '';
  setMemberMsg('hhActionMsg', '', false);
  const ov = $('householdActionOverlay'); if (ov) ov.style.display = 'flex';
}

function closeHouseholdAction() {
  const ov = $('householdActionOverlay'); if (ov) ov.style.display = 'none';
}

async function submitCreateHousehold() {
  const name = ($('hhCreateName') && $('hhCreateName').value.trim()) || '';
  if (!name) { setMemberMsg('hhActionMsg', 'Nom du foyer manquant.', true); if ($('hhCreateName')) $('hhCreateName').focus(); return; }
  setMemberMsg('hhActionMsg', 'Création…', false);
  try {
    const res = await authFetch('/api/households', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    closeHouseholdAction();
    if (res && res.householdId) {
      await startFamilySession(currentUser, res.householdId);
      msg(`Foyer « ${name} » créé`);
    }
  } catch (err) {
    setMemberMsg('hhActionMsg', err && err.message ? err.message : 'Erreur lors de la création.', true);
  }
}

async function submitJoinHousehold() {
  const code = ($('hhJoinCode') && $('hhJoinCode').value.trim().toUpperCase()) || '';
  const name = ($('hhJoinName') && $('hhJoinName').value.trim()) || '';
  if (!code) { setMemberMsg('hhActionMsg', 'Code d’invitation manquant.', true); if ($('hhJoinCode')) $('hhJoinCode').focus(); return; }
  setMemberMsg('hhActionMsg', 'Vérification…', false);
  try {
    const res = await authFetch('/api/households/join', {
      method: 'POST',
      body: JSON.stringify({ code, name }),
    });
    setPendingJoinCode_('');
    closeHouseholdAction();
    if (res && res.householdId) {
      await startFamilySession(currentUser, res.householdId);
      msg(`Bienvenue dans « ${res.name || 'le foyer'} »`);
    }
  } catch (err) {
    setMemberMsg('hhActionMsg', err && err.message ? err.message : 'Code invalide ou expiré.', true);
  }
}

function leaveHousehold(hhId, hhName) {
  if (!currentUser || !currentUser.email) return;
  openConfirm({
    title: 'Quitter ce foyer ?',
    text: `Veux-tu vraiment quitter le foyer « ${hhName} » ? Tu devras être réinvité pour y revenir.`,
    confirmLabel: 'Quitter',
    onConfirm: async () => {
      try {
        await authFetch(`/api/households/${encodeURIComponent(hhId)}/members/${encodeURIComponent(currentUser.email.toLowerCase())}`, {
          method: 'DELETE',
        });
        if (hhId === activeHouseholdId) {
          try { localStorage.removeItem(ACTIVE_HH_STORAGE_KEY); } catch (_) {}
          activeHouseholdId = '';
        }
        await startFamilySession(currentUser);
        msg(`Tu as quitté « ${hhName} »`);
      } catch (err) {
        errorToast(err && err.message ? err.message : 'Erreur lors de la sortie du foyer.');
      }
    },
  });
}

async function revalidateCachedSession() {
  if (!_bootedFromCachedMe || !currentUser) return;
  try {
    const pref = activeHouseholdId || '';
    const me = await authFetch('/api/me' + (pref ? `?householdId=${encodeURIComponent(pref)}` : ''));
    if (!me || me.role === 'denied') {
      clearMeCache();
      cleanupListeners();
      setAuthUi('denied', `Ton accès a été révoqué (${currentUser.email || ''}).`);
      return;
    }
    if (me.role === 'onboarding') {
      clearMeCache();
      cleanupListeners();
      userRole = 'onboarding';
      setAuthUi('onboarding');
      return;
    }
    saveMeCache(currentUser.uid, me);
    _bootedFromCachedMe = false;
    userRole = me.role;
    isSuperAdmin = !!me.isSuperAdmin;
    if (Array.isArray(me.households)) userHouseholds = me.households;
    setRoleUi(userRole);
    renderHouseholdSwitchers_();
  } catch (err) {
    if (err && err.status === 403) {
      clearMeCache();
      cleanupListeners();
      setAuthUi('denied', `Ton accès a été révoqué (${currentUser.email || ''}).`);
    }
  }
}

function bindNetworkListeners() {
  if (_networkListenersBound) return;
  _networkListenersBound = true;
  updateOfflineBanner(typeof navigator !== 'undefined' && navigator.onLine === false);
  window.addEventListener('offline', () => {
    updateOfflineBanner(true);
  });
  window.addEventListener('online', () => {
    updateOfflineBanner(false);
    const toastEl = $('toast');
    if (toastEl) toastEl.style.display = 'none';
    msg('Connexion rétablie — synchronisation en cours');
    if (_bootedFromCachedMe) revalidateCachedSession();
    if (userRole === 'event_guest') pollInvitedEvents();
  });
}

async function startFamilySession(user, preferredHouseholdId) {
  cleanupListeners();
  bindNetworkListeners();
  currentUser = user;
  currentUserName = whoFromUser(user);

  let prefHh = preferredHouseholdId || '';
  if (!prefHh) {
    try { prefHh = localStorage.getItem(ACTIVE_HH_STORAGE_KEY) || ''; } catch (_) {}
  }

  let me;
  try {
    me = await authFetch('/api/me' + (prefHh ? `?householdId=${encodeURIComponent(prefHh)}` : ''), {
      headers: prefHh ? { 'X-Household-Id': prefHh } : {},
    });
    _bootedFromCachedMe = false;
  } catch (err) {
    const isNetErr = !(err && err.status) || (typeof navigator !== 'undefined' && navigator.onLine === false);
    const cached = isNetErr ? loadMeCache(user.uid) : null;
    if (cached) {
      me = cached;
      _bootedFromCachedMe = true;
      updateOfflineBanner(true);
    } else {
      setAuthUi('signed-out', 'Erreur lors de la vérification du compte : ' + (err && err.message ? err.message : String(err)));
      return;
    }
  }

  if (!me || me.role === 'denied') {
    clearMeCache();
    setAuthUi('denied', `Accès non autorisé (${user.email || 'compte non autorisé'}).`);
    return;
  }

  isSuperAdmin = !!me.isSuperAdmin;

  if (me.role === 'onboarding') {
    clearMeCache();
    activeHouseholdId = '';
    userHouseholds = [];
    userRole = 'onboarding';
    setAuthUi('onboarding');
    return;
  }

  if (!_bootedFromCachedMe && isMemberRole_(me.role)) {
    saveMeCache(user.uid, me);
  }

  userRole = me.role;
  if (me.displayName) currentUserName = me.displayName;
  if (Array.isArray(me.themes) && me.themes.length) DATA.themes = me.themes.slice();
  if (Array.isArray(me.eventCats) && me.eventCats.length) {
    DATA.eventCats = me.eventCats.slice();
    EVENT_CATS = me.eventCats.slice();
  }
  if (Array.isArray(me.stores)) DATA.stores = me.stores.slice();
  if (typeof me.householdName === 'string') DATA.householdName = me.householdName;
  DATA.ownerEmail = me.ownerEmail || '';
  DATA.linkedTrousseauHouseholdId = me.linkedTrousseauHouseholdId || '';
  DATA.childProfiles = Array.isArray(me.childProfiles) ? me.childProfiles.slice() : [];
  userHouseholds = Array.isArray(me.households) ? me.households.slice() : [];

  if (userRole === 'event_guest') {
    activeHouseholdId = '';
    setRoleUi(userRole);
    setAuthUi('signed-in');
    show('events');
    try {
      await invitedGuestAction('GET', '/api/invited-events');
    } catch (err) {
      errorToast('Erreur de chargement des événements : ' + (err && err.message ? err.message : String(err)));
    }
    if (invitedEventsPollTimer) clearInterval(invitedEventsPollTimer);
    invitedEventsPollTimer = setInterval(pollInvitedEvents, 10000);
    if (!invitedSyncBound) {
      invitedSyncBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') pollInvitedEvents();
      });
      window.addEventListener('focus', pollInvitedEvents);
    }
    return;
  }

  activeHouseholdId = me.activeHouseholdId || '';
  try { if (activeHouseholdId) localStorage.setItem(ACTIVE_HH_STORAGE_KEY, activeHouseholdId); } catch (_) {}

  setRoleUi(userRole);
  renderHouseholdSwitchers_();
  setAuthUi('signed-in');
  applyFiltersUi();

  if (getPendingJoinCode_()) {
    openHouseholdAction('join');
  }

  const hhRef = doc(db, 'households', activeHouseholdId);

  const onErr = (op, path) => (err) => {
    handleFirestoreError(err, op, path);
    if (err && err.code === 'permission-denied') {
      clearMeCache();
      cleanupListeners();
      setAuthUi('denied', `Ton accès à ce foyer a été révoqué (${user.email || ''}).`);
    } else if ((typeof navigator !== 'undefined' && navigator.onLine === false) || (err && err.code === 'unavailable')) {
      updateOfflineBanner(true);
    } else {
      errorToast('Synchronisation interrompue. Vérifie ta connexion.');
    }
  };

  unsubs.push(onSnapshot(hhRef, (snap) => {
    if (!snap.exists()) return;
    const d = snap.data() || {};
    if (Array.isArray(d.themes) && d.themes.length) DATA.themes = d.themes.slice();
    if (Array.isArray(d.eventCats) && d.eventCats.length) {
      DATA.eventCats = d.eventCats.slice();
      EVENT_CATS = d.eventCats.slice();
    }
    const fallbackStores = activeHouseholdId === 'famille-bueno' ? LEGACY_STORES : DEFAULT_STORES;
    DATA.stores = Array.isArray(d.stores) ? d.stores.slice() : fallbackStores.slice();
    if (typeof d.name === 'string') {
      DATA.householdName = d.name;
      const curHh = userHouseholds.find((h) => h.id === activeHouseholdId);
      if (curHh) curHh.name = d.name;
    }
    DATA.ownerEmail = typeof d.ownerEmail === 'string' ? d.ownerEmail.toLowerCase() : '';
    DATA.invitedEmails = Array.isArray(d.invitedEmails) ? d.invitedEmails.slice() : [];
    DATA.memberNames = d.memberNames && typeof d.memberNames === 'object' && !Array.isArray(d.memberNames) ? { ...d.memberNames } : {};
    DATA.memberRoles = d.memberRoles && typeof d.memberRoles === 'object' && !Array.isArray(d.memberRoles) ? { ...d.memberRoles } : {};
    DATA.linkedTrousseauHouseholdId = typeof d.linkedTrousseauHouseholdId === 'string' ? d.linkedTrousseauHouseholdId : '';
    DATA.childProfiles = Array.isArray(d.childProfiles) ? d.childProfiles.slice(0, 12) : [];
    const emailLow = String(user.email || '').toLowerCase();
    if (DATA.memberNames[emailLow]) currentUserName = DATA.memberNames[emailLow];
    if (DATA.ownerEmail && emailLow === DATA.ownerEmail) userRole = 'owner';
    else if (isMemberRole_(DATA.memberRoles[emailLow])) userRole = DATA.memberRoles[emailLow];
    setRoleUi(userRole);
    renderHouseholdSwitchers_();
    initialLoaded.household = true;
    refreshThemeControls();
    render();
    if ($('adminOverlay') && $('adminOverlay').style.display === 'flex' && canManageHousehold_()) {
      renderAdminMembers();
    }
    if (currentView === 'account') {
      const roleEl = $('accountUserRole'); if (roleEl) roleEl.textContent = roleDisplayLabel_(userRole);
    }
  }, onErr(OperationType.GET, `households/${activeHouseholdId}`)));

  const qByHh = (colName) => query(collection(db, colName), where('householdId', '==', activeHouseholdId));

  // 8e série — auto-réparation des données du semainier. Après un
  // rechargement complet, les écouteurs peuvent livrer un état PARTIEL
  // issu du cache local persistant (documents évincés du cache, flux
  // d'écoute en reprise différée sur réseau mobile) puis ne plus rien
  // livrer : des repas s'affichaient alors sans leur détail (résumé des
  // jours repliés comme sections dépliées), jusqu'à ce qu'une écriture
  // force la synchronisation. On détecte cet état via
  // `snap.metadata.fromCache` : tant qu'une des collections qui
  // composent le détail d'un jour (repas, placements, recettes) n'a été
  // vue que depuis le cache, une lecture SERVEUR directe
  // (getDocsFromServer — canal indépendant du flux d'écoute) complète
  // DATA, sans aucune action de l'utilisateur. Nouvel essai au retour
  // de la connexion ('online') et au retour au premier plan
  // ('visibilitychange'). Une collection dont le dernier instantané
  // signale des écritures locales en attente (hasPendingWrites) est
  // laissée aux écouteurs : la lecture serveur ne verrait pas encore
  // ces écritures et les ferait disparaître de l'écran.
  const planSnapState = { planningMeals: null, planningPlacements: null, recettes: null };
  let planHealTimer = null;
  let planHealInFlight = false;
  const planHealNeeded_ = () => Object.keys(planSnapState)
    .some((k) => planSnapState[k] && planSnapState[k].fromCache && !planSnapState[k].pending);
  const healPlanningFromServer_ = async () => {
    if (planHealInFlight || !currentUser || !planHealNeeded_()) return;
    planHealInFlight = true;
    try {
      const cols = Object.keys(planSnapState)
        .filter((k) => planSnapState[k] && planSnapState[k].fromCache && !planSnapState[k].pending);
      const snaps = await Promise.all(cols.map((k) => getDocsFromServer(qByHh(k))));
      cols.forEach((k, i) => {
        if (k === 'planningMeals') DATA.planningMeals = snaps[i].docs.map(mapPlanningMeal);
        else if (k === 'planningPlacements') DATA.planningPlacements = snaps[i].docs.map(mapPlanningPlacement);
        else if (k === 'recettes') DATA.recettes = snaps[i].docs.map(mapRecette);
        initialLoaded[k] = true;
        planSnapState[k] = { fromCache: false, pending: false };
      });
      render();
    } catch (_) {
      // Hors ligne ou serveur injoignable : les écouteurs restent la
      // source de vérité ; nouvel essai au prochain signal.
    } finally {
      planHealInFlight = false;
    }
  };
  const notePlanSnap_ = (k, snap) => {
    const md = (snap && snap.metadata) || {};
    planSnapState[k] = { fromCache: md.fromCache === true, pending: md.hasPendingWrites === true };
    if (planHealTimer) { clearTimeout(planHealTimer); planHealTimer = null; }
    if (planHealNeeded_()) planHealTimer = setTimeout(healPlanningFromServer_, 1500);
  };
  _planHealFn = healPlanningFromServer_;
  if (!_planHealBound) {
    _planHealBound = true;
    window.addEventListener('online', () => { if (_planHealFn) _planHealFn(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && _planHealFn) _planHealFn();
    });
  }

  unsubs.push(onSnapshot(qByHh('courses'), (snap) => {
    const docs = snap.docs.map(mapCourse);
    maybeHighlightNew('courses', docs, 'article', 'ajoutePar');
    DATA.courses = docs;
    render();
  }, onErr(OperationType.LIST, 'courses')));

  unsubs.push(onSnapshot(qByHh('recettes'), (snap) => {
    const docs = snap.docs.map(mapRecette);
    maybeHighlightNew('recettes', docs, 'recette', 'ajoutePar');
    DATA.recettes = docs;
    notePlanSnap_('recettes', snap);
    render();
  }, onErr(OperationType.LIST, 'recettes')));

  unsubs.push(onSnapshot(qByHh('recetteIngredients'), (snap) => {
    DATA.recetteIngs = snap.docs.map(mapIng);
    initialLoaded.recetteIngs = true;
    render();
  }, onErr(OperationType.LIST, 'recetteIngredients')));

  unsubs.push(onSnapshot(qByHh('events'), (snap) => {
    DATA.events = snap.docs.map(mapEvent).sort((a, b) => String(a.created).localeCompare(String(b.created)));
    initialLoaded.events = true;
    render();
  }, onErr(OperationType.LIST, 'events')));

  unsubs.push(onSnapshot(qByHh('eventItems'), (snap) => {
    const docs = snap.docs.map(mapEventItem);
    maybeHighlightNew('eventItems', docs, 'name', 'ajoutePar');
    DATA.eventItems = docs;
    render();
  }, onErr(OperationType.LIST, 'eventItems')));

  unsubs.push(onSnapshot(qByHh('mealTitles'), (snap) => {
    DATA.mealTitles = snap.docs.map(mapMealTitle);
    initialLoaded.mealTitles = true;
    render();
  }, onErr(OperationType.LIST, 'mealTitles')));

  unsubs.push(onSnapshot(qByHh('eventRecipeBlocks'), (snap) => {
    DATA.eventBlocks = snap.docs.map(mapEventBlock);
    initialLoaded.eventBlocks = true;
    render();
  }, onErr(OperationType.LIST, 'eventRecipeBlocks')));

  unsubs.push(onSnapshot(qByHh('planningMeals'), (snap) => {
    DATA.planningMeals = snap.docs.map(mapPlanningMeal);
    initialLoaded.planningMeals = true;
    notePlanSnap_('planningMeals', snap);
    render();
  }, onErr(OperationType.LIST, 'planningMeals')));

  unsubs.push(onSnapshot(qByHh('planningPlacements'), (snap) => {
    DATA.planningPlacements = snap.docs.map(mapPlanningPlacement);
    initialLoaded.planningPlacements = true;
    notePlanSnap_('planningPlacements', snap);
    render();
  }, onErr(OperationType.LIST, 'planningPlacements')));
}

// ---------- UI State & Navigation ----------
const FILTERS_STORAGE_KEY = 'courses-buenos-filters-open';
function loadFiltersOpen() {
  try {
    const saved = localStorage.getItem(FILTERS_STORAGE_KEY);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch (_) {}
  return typeof window !== 'undefined' && window.innerWidth >= 640;
}
let currentView = 'courses';
let F = { rayon: 'Tous', acheter: 'Toutes', panier: 'Tous', freq: 'Toutes', cat: 'Toutes', racherter: 'Toutes' };
let filtersOpen = loadFiltersOpen();
let openRecetteId = null;
let recetteReturnTo = 'list';
let _recapHistPushed = false;
let editingCourseId = null;
let editingRecetteId = null;
let deleteTarget = null;
let confirmCallback = null;
let confirmAltCallback = null;
let _lastRenderAt = 0;
let _delPress = null;

document.addEventListener('pointerdown', (e) => {
  let el = e.target;
  while (el && !(el.getAttribute && el.getAttribute('data-del'))) el = el.parentElement;
  _delPress = el ? { k: el.getAttribute('data-del'), t: Date.now() } : null;
}, true);

function deleteTapOk_() { return Date.now() - _lastRenderAt > 400; }
function delPressOk_(k) { return deleteTapOk_() && !!_delPress && _delPress.k === String(k) && (Date.now() - _delPress.t) < 800; }

function refreshThemeControls() {
  const sel = $('nTheme');
  if (sel) {
    const current = sel.value;
    sel.innerHTML = DATA.themes.map((t) => `<option>${esc(t)}</option>`).join('');
    if (DATA.themes.includes(current)) sel.value = current;
  }
  const uSel = $('nQteUnite');
  if (uSel) {
    const curU = uSel.value;
    uSel.innerHTML = COURSE_UNITS.map((u) => `<option value="${esc(u)}">${u ? esc(u) : '—'}</option>`).join('');
    if (COURSE_UNITS.includes(curU)) uSel.value = curU;
  }
  const pSel = $('nPanier');
  if (pSel) {
    const curP = pSel.value || 'Vide';
    const opts = courseStoreOptions_(curP === 'Vide' ? '' : curP);
    pSel.innerHTML = opts.map((s) => `<option value="${esc(s)}">${esc(storeLabel_(s))}</option>`).join('');
    pSel.value = opts.includes(curP) ? curP : 'Vide';
  }
  if (F.rayon !== 'Tous' && !DATA.themes.includes(F.rayon)) F.rayon = 'Tous';
  if (F.panier !== 'Tous' && F.panier !== 'Vide' && !DATA.stores.includes(F.panier)) F.panier = 'Tous';
  if (recapPanier !== 'Tous' && recapPanier !== 'Vide' && !DATA.stores.includes(recapPanier)) recapPanier = 'Tous';
  if (!EVENT_CATS.includes(curMeal) && !MEALS.includes(curMeal)) curMeal = 'À classer';
  buildChips();
}

function activeFiltersFor(view) {
  const out = [];
  if (view === 'courses') {
    if (F.rayon !== 'Tous') out.push(`Rayon : ${F.rayon}`);
    if (F.acheter !== 'Toutes') out.push(`À acheter : ${F.acheter}`);
    if (F.panier !== 'Tous') {
      out.push(`Panier : ${storeLabel_(F.panier)}`);
    }
    if (F.freq !== 'Toutes') out.push(`Fréquence : ${F.freq}`);
  } else if (view === 'recettes') {
    if (F.cat !== 'Toutes') out.push(`Catégorie : ${F.cat}`);
    if (F.racherter !== 'Toutes') out.push(`À acheter : ${F.racherter}`);
  }
  return out;
}

function applyFiltersUi() {
  const fc = $('filtersCourses'); if (fc) fc.style.display = filtersOpen ? '' : 'none';
  const fr = $('filtersRecettes'); if (fr) fr.style.display = filtersOpen ? '' : 'none';
  const et = $('eventTop'); if (et) et.style.display = filtersOpen ? '' : 'none';
  const ceWrap = $('chipsEventsWrap'); if (ceWrap) ceWrap.style.display = filtersOpen ? '' : 'none';
  const ce = $('chipsEvents'); if (ce) ce.style.display = (ceWrap || filtersOpen) ? '' : 'none';
  const es = $('eventSummary'); if (es) es.style.display = filtersOpen ? 'none' : 'block';
  syncPlanFiltersUi_();
  updateSummary();
  syncAllHScroll_();
}

function updateFabVisibility() {
  const fab = $('fabAdd');
  const sideBtn = $('sidebarAddBtn');
  if (!fab && !sideBtn) return;
  const anyOverlayOpen = Array.from(document.querySelectorAll('.overlay')).some((el) => el.style.display === 'flex');
  const canShow = canWrite_() && !anyOverlayOpen && (
    (currentView === 'courses' && !selectingCourses) ||
    (currentView === 'recettes' && openRecetteId === null)
  );
  const label = currentView === 'recettes' ? 'Nouvelle recette' : 'Nouvel article';
  if (fab) {
    fab.style.display = canShow ? 'flex' : 'none';
    if (canShow) {
      fab.title = label;
      fab.setAttribute('aria-label', label);
    }
  }
  if (sideBtn) {
    sideBtn.style.display = canShow ? '' : 'none';
    if (canShow) {
      sideBtn.textContent = '＋ ' + label;
      sideBtn.title = `${label} (N)`;
      sideBtn.setAttribute('aria-label', label);
    }
  }
}

function onFabAdd() {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  if (currentView === 'recettes') openAddRecette();
  else if (currentView === 'courses') openAddCourse();
}

function openAddCourse(prefill = {}) {
  const themeSel = $('nTheme');
  if (themeSel && !themeSel.options.length) {
    themeSel.innerHTML = DATA.themes.map((t) => `<option>${esc(t)}</option>`).join('');
  }
  $('nArticle').value = prefill.article || '';
  // #109 a remplacé le champ libre nQuantite par nQteNombre/nQteUnite :
  // l'ancienne référence levait un TypeError avant l'ouverture de l'overlay
  // (bouton ＋ et « Créer » de la recherche cassés en production).
  $('nQteNombre').value = '';
  if ($('nQteUnite')) $('nQteUnite').value = '';
  $('nNotes').value = '';
  $('nNb').value = 1;
  const defaultTheme = (F.rayon !== 'Tous' && DATA.themes.includes(F.rayon))
    ? F.rayon
    : (DATA.themes.includes('Autre') ? 'Autre' : (DATA.themes[0] || 'Autre'));
  if (themeSel) themeSel.value = defaultTheme;
  $('nPanier').value = F.panier !== 'Tous' ? F.panier : 'Vide';
  $('nFreq').value = F.freq !== 'Toutes' ? F.freq : 'Non définie';
  $('addCourseOverlay').style.display = 'flex';
  updateFabVisibility();
  setTimeout(() => {
    const inp = $('nArticle');
    if (inp) {
      inp.focus();
      if (inp.value) inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  }, 40);
}
function closeAddCourse() {
  $('addCourseOverlay').style.display = 'none';
  updateFabVisibility();
}
function openAddCourseFromSearch() {
  const raw = ($('fSearch') ? $('fSearch').value : '').trim();
  openAddCourse({ article: raw });
}

function openAddRecette(prefill = {}) {
  $('nrNom').value = prefill.recette || '';
  $('nrPortions').value = '';
  $('nrJour').value = '';
  $('nrOccasion').value = '';
  $('nrEtapes').value = '';
  $('nrCat').value = F.cat !== 'Toutes' ? F.cat : 'Plat';
  $('nrAcheter').checked = F.racherter === 'Oui';
  $('addRecetteOverlay').style.display = 'flex';
  updateFabVisibility();
  setTimeout(() => {
    const inp = $('nrNom');
    if (inp) {
      inp.focus();
      if (inp.value) inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  }, 40);
}
function closeAddRecette() {
  $('addRecetteOverlay').style.display = 'none';
  updateFabVisibility();
}
function openAddRecetteFromSearch() {
  const raw = ($('rSearch') ? $('rSearch').value : '').trim();
  openAddRecette({ recette: raw });
}

function show(v) {
  if (openRecetteId) releaseWakeLock(true);
  if (v !== 'account' && (lastCreatedAccountBundle || ($('accountTokenReveal') && $('accountTokenReveal').style.display !== 'none'))) {
    resetAccountTokenReveal_();
  }
  currentView = v; openRecetteId = null; recetteReturnTo = 'list'; _recapHistPushed = false;
  recetteCatMenuOpen = false; ficheFieldEdit = '';
  ficheEtapesEditing = false; ficheEtapesDraft = null;
  recetteEditing = false; recetteEditDraft = null; recetteEditDirty = false;
  ficheSession = null; prepColorMenuOpen = false; editPrepFabOpen = false;
  const detBox = $('viewRecetteDetail'); if (detBox) delete detBox.dataset.editMounted;
  syncEtapesEditingChrome_();
  blockFicheKey = '';
  $('viewCourses').style.display = v === 'courses' ? '' : 'none';
  $('viewRecettes').style.display = v === 'recettes' ? '' : 'none';
  const modeToggle = $('recettesModeToggle');
  if (modeToggle) modeToggle.style.display = v === 'recettes' ? '' : 'none';
  $('viewEvents').style.display = v === 'events' ? '' : 'none';
  $('viewCoursesBody').style.display = v === 'courses' ? '' : 'none';
  $('viewRecettesBody').style.display = v === 'recettes' ? '' : 'none';
  $('viewEventsBody').style.display = v === 'events' ? '' : 'none';
  $('viewRecetteDetail').style.display = 'none';
  $('viewRecapBody').style.display = v === 'recap' ? '' : 'none';
  const accBody = $('viewAccountBody'); if (accBody) accBody.style.display = v === 'account' ? '' : 'none';
  applyFiltersUi();
  $('tabCourses').className = v === 'courses' ? 'on' : '';
  $('tabRecettes').className = v === 'recettes' ? 'on' : '';
  $('tabEvents').className = v === 'events' ? 'on' : '';
  $('tabRecap').className = v === 'recap' ? 'on' : '';
  const tabAcc = $('tabAccount'); if (tabAcc) tabAcc.className = v === 'account' ? 'on' : '';
  if (v === 'account') refreshAccountPage_();
  render();
  // 11e série : à l'entrée dans la vue Événements, la puce du jour
  // sélectionné doit être visible dans sa rangée (voir
  // scrollEvChipsIntoView_).
  if (v === 'events') scrollEvChipsIntoView_(true);
  syncModalHistory();
}

function foldFilters() {
  filtersOpen = !filtersOpen;
  try { localStorage.setItem(FILTERS_STORAGE_KEY, filtersOpen ? '1' : '0'); } catch (_) {}
  applyFiltersUi();
  // 11e série : déplier les filtres en vue Événements révèle les rangées
  // de puces — la puce sélectionnée y est ramenée dans le champ (le
  // repliage rend l'appel inopérant, rangées masquées).
  if (currentView === 'events') scrollEvChipsIntoView_(true);
}

function resetFilters() {
  if (currentView === 'courses') {
    F.rayon = 'Tous'; F.acheter = 'Toutes'; F.panier = 'Tous'; F.freq = 'Toutes';
  } else if (currentView === 'recettes') {
    F.cat = 'Toutes'; F.racherter = 'Toutes';
    // 7e série : en mode calendrier, « Réinitialiser » réinitialise
    // aussi le filtre propre au calendrier (panneau #planFilters).
    if (recettesMode === 'calendrier') planBuyFilter = 'Toutes';
  }
  buildChips();
  // 8e série : en mode calendrier, la réinitialisation change le filtre
  // du calendrier (remis à « Toutes » ci-dessus) — elle recentre donc la
  // vue sur aujourd'hui, comme tout changement de ce filtre.
  if (currentView === 'recettes' && recettesMode === 'calendrier') recenterPlanToday_();
  else render();
  updateSummary();
  msg('Filtres réinitialisés');
}

function updateSummary() {
  const hideToggle = currentView === 'recap' || currentView === 'account' || openRecetteId !== null;
  // 7e série : en mode calendrier, les filtres « actifs » étaient ceux
  // du calendrier (le filtre « à acheter » du panneau #planFilters).
  // 9e série : en mode calendrier, le bouton « Filtres » n'était plus
  // rendu dans le résumé (la ligne « à acheter » est toujours visible).
  // 10e série : en mode calendrier, la ligne de résumé (#filterSummary)
  // n'est plus affichée DU TOUT, quel que soit l'état du filtre — ni
  // le texte « À acheter : Oui », ni le bouton « Réinitialiser » : les
  // puces toujours visibles de #planFilters montrent l'état, et
  // « Toutes » fait office de réinitialisation (retour de Ludovic,
  // capture à l'appui). Le résumé ne sert plus qu'aux vues courses et
  // liste des recettes, dont le comportement est inchangé.
  const inCal = currentView === 'recettes' && recettesMode === 'calendrier';
  const active = hideToggle ? [] : activeFiltersFor(currentView);
  const toggleBtn = $('toggleFilters');
  if (toggleBtn) {
    toggleBtn.style.display = hideToggle ? 'none' : '';
    toggleBtn.textContent = `Filtres${active.length ? ` (${active.length})` : ''} ${filtersOpen ? '▴' : '▾'}`;
    toggleBtn.classList.toggle('has-active', active.length > 0);
  }
  const evToggleBtn = $('toggleFiltersEvents');
  if (evToggleBtn) {
    evToggleBtn.textContent = `Filtres ${filtersOpen ? '▴' : '▾'}`;
  }

  const evSummary = $('eventSummary');
  if (currentView === 'events' && evSummary) {
    const ev = curEvent();
    evSummary.textContent = ev
      ? `${ev.name} · ${curMeal ? slotLabel(curDay, curMeal) : ''} · ${curItems().length} article(s)`
      : 'Aucun événement';
  }

  const el = $('filterSummary');
  if (!el) return;
  if (hideToggle || currentView === 'events' || inCal) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  const textHtml = `<span class="fs-text">${active.length ? esc(active.join(' · ')) : ''}</span>`;
  const resetHtml = active.length ? '<button type="button" class="fs-reset" onclick="resetFilters()">Réinitialiser</button>' : '';
  const filtersBtnHtml = `<button type="button" class="fs-toggle${active.length ? ' has-active' : ''}" onclick="foldFilters()">Filtres${active.length ? ` (${active.length})` : ''} ${filtersOpen ? '▴' : '▾'}</button>`;
  el.innerHTML = textHtml + resetHtml + filtersBtnHtml;
  el.style.display = 'flex';
}

function chipRow(id, key, values, labels) {
  const container = $(id);
  if (!container) return;
  container.innerHTML = values.map((v, i) => {
    const active = F[key] === v;
    const storeCls = key === 'panier' ? storeColorClass_(v) : '';
    const cls = 'chip' + (active ? ' on' : '') + (storeCls ? ' ' + storeCls : '');
    return `<button type="button" class="${cls}" aria-pressed="${active ? 'true' : 'false'}" onclick="pickChip('${jsStr(key)}','${jsStr(v)}')">${esc(labels ? labels[i] : v)}</button>`;
  }).join('');
}
function pickChip(key, v) { F[key] = v; buildChips(); render(); updateSummary(); }
function buildChips() {
  chipRow('chipsRayon', 'rayon', ['Tous'].concat(DATA.themes), ['Tous'].concat(DATA.themes.map((t) => (RAYON_ICONS[t] ? RAYON_ICONS[t] + ' ' : '') + t)));
  chipRow('chipsAcheter', 'acheter', ['Toutes', 'Oui', 'Non']);
  const pVals = ['Tous', 'Vide'].concat(DATA.stores);
  const pLabels = ['Tous', 'Vide'].concat(DATA.stores.map(storeLabel_));
  chipRow('chipsPanier', 'panier', pVals, pLabels);
  chipRow('chipsFreq', 'freq', ['Toutes', 'Non définie', 'Récurrent', 'Rare']);
  chipRow('chipsCat', 'cat', ['Toutes', 'Apéro', 'Entrée', 'Plat', 'Dessert', 'Boisson'], ['Toutes', '🥨 Apéro', '🥗 Entrée', '🍽️ Plat', '🍰 Dessert', '🥤 Boisson']);
  chipRow('chipsRAcheter', 'racherter', ['Toutes', 'Oui', 'Non']);
}

function updateSearchClear(input) {
  const b = input && input.parentNode ? input.parentNode.querySelector('.searchclear') : null;
  if (b) b.style.display = input.value ? 'flex' : 'none';
}
function clearSearch(id) {
  const input = $(id);
  if (!input) return;
  input.value = '';
  updateSearchClear(input);
  render();
  input.focus();
}

function iconHtml(r) {
  if (r.image) return `<img class="thumb" loading="lazy" src="${esc(r.image)}" alt="">`;
  return `<span class="icon">${iconFor(r)}</span>`;
}
function iconFor(r) {
  const n = String(r.article || '').toLowerCase();
  const map = [['banane','🍌'],['pomme de terre','🥔'],['pomme','🍎'],['poire','🍐'],['citron','🍋'],['orange','🍊'],['kiwi','🥝'],['avocat','🥑'],['tomate','🍅'],['carotte','🥕'],['concombre','🥒'],['poivron','🫑'],['oignon','🧅'],['ail','🧄'],['champignon','🍄'],['salade','🥬'],['chou','🥬'],['endive','🥬'],['radis','🌱'],['betterave','🫜'],['haricot','🫘'],['petit pois','🫛'],['maïs','🌽'],['fraise','🍓'],['raisin','🍇'],['mangue','🥭'],['ananas','🍍'],['pêche','🍑'],['cerise','🍒'],['pain','🍞'],['baguette','🥖'],['croissant','🥐'],['fromage','🧀'],['raclette','🧀'],['mont d','🧀'],['comté','🧀'],['chèvre','🧀'],['lait','🥛'],['yaourt','🥛'],['crème','🥛'],['beurre','🧈'],['œuf','🥚'],['oeuf','🥚'],['poulet','🍗'],['viande','🥩'],['bœuf','🥩'],['porc','🥓'],['jambon','🍖'],['saucisson','🍖'],['charcuterie','🍖'],['lardon','🥓'],['saumon','🐟'],['poisson','🐟'],['merlu','🐟'],['crevette','🦐'],['thon','🐟'],['pâte','🍝'],['tagliatelle','🍝'],['tortellini','🍝'],['gnocchi','🍝'],['riz','🍚'],['pizza','🍕'],['farine','🌾'],['sucre','🍬'],['chocolat','🍫'],['café','☕'],['thé','🍵'],['vin','🍷'],['bière','🍺'],['jus','🧃'],['coca','🥤'],['soda','🥤'],['eau','💧'],['huile','🫒'],['vinaigre','🍶'],['moutarde','🌭'],['mayonnaise','🥚'],['ketchup','🍅'],['sauce','🥫'],['cornichon','🥒'],['noix','🌰'],['amande','🌰'],['cajou','🌰'],['houmous','🥣'],['tzatziki','🥣'],['ktipiti','🥣'],['cracker','🍪'],['biscuit','🍪'],['glace','🍦'],['magnum','🍦'],['céréales','🥣'],['confiture','🍓'],['miel','🍯'],['éponge','🧽'],['vaisselle','🧴'],['savon','🧼'],['shampooing','🧴'],['dentifrice','🪥'],['papier','🧻'],['mouchoir','🤧'],['surgelé','🧊'],['frite','🍟']];
  for (const [kw, ic] of map) if (n.includes(kw)) return ic;
  return RAYON_ICONS[r.theme] || '🛒';
}
function iconRecette(r) {
  return { 'Apéro': '🥨', 'Entrée': '🥗', 'Plat': '🍽️', 'Dessert': '🍰', 'Boisson': '🥤' }[r.categorie] || '🍽️';
}

// ---------- Main Render ----------
function render() {
  if (!$('listCourses')) return;
  _lastRenderAt = Date.now();
  const th = F.rayon, ac = F.acheter, pa = F.panier, fr = F.freq;
  const rawSearch = ($('fSearch') ? $('fSearch').value : '').trim();
  const se = findNorm(rawSearch);
  const list = DATA.courses.filter((r) => (
    (th === 'Tous' || r.theme === th) &&
    (ac === 'Toutes' || (ac === 'Oui') === (r.nb > 0)) &&
    (pa === 'Tous' || r.panier === pa) &&
    (fr === 'Toutes' || r.frequence === fr) &&
    (!se || findNorm(r.article).includes(se))
  )).sort((a, b) => a.theme.localeCompare(b.theme) || a.article.localeCompare(b.article));

  if (!initialLoaded.courses) {
    $('countCourses').textContent = 'Chargement…';
    lastCourseIds = [];
    $('toEventCount').textContent = '0 article';
    $('listCourses').innerHTML = skeletonHtml(4);
  } else {
    $('countCourses').textContent = `${list.length} article(s)`;
    lastCourseIds = list.map((r) => r.id);
    const nSel = Object.keys(courseSel).filter((k) => courseSel[k]).length;
    $('toEventCount').textContent = `${nSel} article${nSel > 1 ? 's' : ''}`;

    const exactCourseExists = se ? DATA.courses.some((c) => findNorm(c.article) === se) : false;
    const createCourseHtml = se && !exactCourseExists
      ? `<div class="quick-create-wrap"><button type="button" class="quick-create-btn" onclick="openAddCourseFromSearch()">＋ Créer « ${esc(rawSearch)} »</button></div>`
      : '';
    const renderCourseCard = (r) => {
      const cls = storeColorClass_(r.panier);
      const nb = Number(r.nb) || 0;
      const qty = selectingCourses
        ? `<span class="selcircle${courseSel[r.id] ? ' on' : ''}" onclick="toggleCourseSel('${jsStr(r.id)}')">${courseSel[r.id] ? '✓' : ''}</span>`
        : nb === 0
          ? `<button class="cartbtn" title="Ajouter" aria-label="Ajouter" onclick="setNb('${jsStr(r.id)}',1)">🛒</button>`
          : `<span class="stepper"><button aria-label="Augmenter" onclick="setNb('${jsStr(r.id)}',${nb + 1})">+</button><span class="n">${nb}</span><button aria-label="Diminuer" onclick="setNb('${jsStr(r.id)}',${nb - 1})">−</button></span>`;
      const subtitleParts = [fmtCourseQty(r), th === 'Tous' ? '' : r.theme, r.frequence !== 'Non définie' ? r.frequence : ''].filter(Boolean);
      if (!subtitleParts.length && r.frequence) subtitleParts.push(r.frequence);
      const noteText = String(r.notes || '').trim();
      const growAction = selectingCourses
        ? `onclick="toggleCourseSel('${jsStr(r.id)}')"`
        : `onclick="editCourse('${jsStr(r.id)}')" title="Toucher pour modifier"`;
      const storeOpts = courseStoreOptions_(r.panier).map((s) => `<option value="${esc(s)}" ${s === r.panier ? 'selected' : ''}>${s === 'Vide' ? '—' : esc(storeLabel_(s))}</option>`).join('');
      return `<div class="item${_newKeys['c' + r.id] ? ' newitem' : ''}">${qty}${iconHtml(r)}<div class="grow course-tap" ${growAction}><div class="name">${esc(r.article)}</div><div class="sub">${esc(subtitleParts.join(' · '))}</div>${noteText ? `<div class="cmt course-note">${esc(noteText)}</div>` : ''}</div><div class="side side-compact"><select class="${cls}" aria-label="Panier pour ${esc(r.article)}" onclick="event.stopPropagation()" onchange="setPanier('${jsStr(r.id)}',this.value)">${storeOpts}</select></div></div>`;
    };
    let coursesRowsHtml = '';
    if (!list.length) {
      coursesRowsHtml = '';
    } else if (th === 'Tous') {
      const rayonOrder = DATA.themes.slice();
      list.forEach((r) => { if (r.theme && !rayonOrder.includes(r.theme)) rayonOrder.push(r.theme); });
      rayonOrder.forEach((rayon) => {
        const sub = list.filter((r) => r.theme === rayon)
          .sort((a, b) => a.article.localeCompare(b.article, 'fr'));
        if (!sub.length) return;
        coursesRowsHtml += `<div class="rayonhead">${RAYON_ICONS[rayon] ? RAYON_ICONS[rayon] + ' ' : ''}${esc(rayon)} <span class="rayon-count">(${sub.length})</span></div>` + sub.map(renderCourseCard).join('');
      });
    } else {
      coursesRowsHtml = list.slice().sort((a, b) => a.article.localeCompare(b.article, 'fr')).map(renderCourseCard).join('');
    }
    $('listCourses').innerHTML = createCourseHtml + (coursesRowsHtml || '<div class="count">Aucun article</div>');
  }

  const rc = F.cat, ra = F.racherter;
  const rawRSearch = ($('rSearch') ? $('rSearch').value : '').trim();
  const rse = findNorm(rawRSearch);
  if (!initialLoaded.recettes) {
    $('countRecettes').textContent = 'Chargement…';
    $('listRecettes').innerHTML = skeletonHtml(4);
  } else {
    const rl = DATA.recettes.filter((r) => (
      (rc === 'Toutes' || r.categorie === rc) &&
      (ra === 'Toutes' || (ra === 'Oui') === (r.aAcheter === true)) &&
      (!rse || findNorm(r.recette).includes(rse))
    )).sort((a, b) => a.recette.localeCompare(b.recette, 'fr'));
    $('countRecettes').textContent = `${rl.length} recette(s)`;
    const exactRecetteExists = rse ? DATA.recettes.some((r) => findNorm(r.recette) === rse) : false;
    const createRecetteHtml = rse && !exactRecetteExists
      ? `<div class="quick-create-wrap"><button type="button" class="quick-create-btn" onclick="openAddRecetteFromSearch()">＋ Créer « ${esc(rawRSearch)} »</button></div>`
      : '';
    const recettesRowsHtml = rl.map((r) => {
      const thumbUrl = recettePrimaryPhoto_(r, 'thumb');
      const iconHtml = thumbUrl
        ? `<img class="rec-thumb" loading="lazy" src="${esc(thumbUrl)}" alt="">`
        : `<span class="icon">${iconRecette(r)}</span>`;
      return `<div class="recrow" title="Ouvrir la fiche" onclick="openRecette('${jsStr(r.id)}')">${basketBtnHtml_(r.aAcheter, `event.stopPropagation();toggleRecette('${jsStr(r.id)}',${!r.aAcheter})`, r.aAcheter ? 'Retirer du récap' : 'À acheter (récap)')}${iconHtml}<span class="rtitle">${esc(r.recette)}</span><span class="rpers">👥 ${personsOf(r)}</span></div>`;
    }).join('');
    $('listRecettes').innerHTML = createRecetteHtml + (recettesRowsHtml || '<div class="count">Aucune recette</div>');
  }

  renderPlanning();
  renderRecetteDetail();
  if (blockFicheKey) renderBlockFiche();
  syncEtapesEditingChrome_();
  renderRecap();
  renderEvents();
  updateSummary();
  updateFabVisibility();
  syncAllHScroll_();
}

// ---------- Courses Actions ----------
async function setNb(id, v) {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  v = Math.max(0, Math.min(999, Math.round(Number(v) || 0)));
  const r = DATA.courses.find((x) => x.id === id);
  if (!r) return;
  const prevNb = Number(r.nb) || 0;
  const prevPanier = r.panier || 'Vide';
  const articleName = r.article;
  const update = { nb: v, updatedAt: serverTimestamp() };
  if (v === 0) update.panier = 'Vide';
  try {
    await updateDoc(doc(db, 'courses', id), update);
    if (v === 0 && prevNb > 0) {
      msg(`« ${articleName} » retiré de la liste`, {
        undoLabel: 'Annuler',
        onUndo: async () => {
          try {
            await updateDoc(doc(db, 'courses', id), {
              nb: prevNb,
              panier: prevPanier,
              updatedAt: serverTimestamp(),
            });
            msg(`« ${articleName} » restauré`);
          } catch (err) {
            handleFirestoreError(err, OperationType.UPDATE, `courses/${id}`);
            errorToast(`Erreur : impossible de restaurer « ${articleName} ».`);
          }
        },
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `courses/${id}`);
    errorToast(`Erreur : quantité de « ${r.article} » non enregistrée.`);
  }
}

async function setPanier(id, v) {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  const r = DATA.courses.find((x) => x.id === id);
  if (!r) return;
  const upd = { panier: v, updatedAt: serverTimestamp() };
  if ((Number(r.nb) || 0) === 0 && v !== 'Vide') upd.nb = 1;
  try {
    await updateDoc(doc(db, 'courses', id), upd);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `courses/${id}`);
    errorToast(`Erreur : panier de « ${r.article} » non enregistré.`);
  }
}

async function addCourse() {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  const article = $('nArticle').value.trim();
  if (!article) { msg('Nom de l’article manquant'); $('nArticle').focus(); return; }
  const qteN = parseQteInput_($('nQteNombre').value);
  const qteU = $('nQteUnite').value;
  const nbVal = Math.max(0, Math.min(999, Math.round(Number($('nNb').value) || 0)));
  const payload = {
    householdId: activeHouseholdId,
    nb: nbVal,
    article: article.slice(0, 200),
    quantite: composeQuantite(qteN, qteU).slice(0, 100),
    qteNombre: qteN,
    qteUnite: qteU,
    panier: nbVal === 0 ? 'Vide' : $('nPanier').value,
    theme: validRayon($('nTheme').value),
    frequence: $('nFreq').value,
    notes: $('nNotes').value.trim().slice(0, 1000),
    ajoutePar: currentUserName,
    image: '',
    createdByUid: currentUser.uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  $('nArticle').value = ''; $('nQteNombre').value = ''; $('nQteUnite').value = ''; $('nNotes').value = ''; $('nNb').value = 1;
  closeAddCourse();
  try {
    await addDoc(collection(db, 'courses'), payload);
    msg('Article ajouté');
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'courses');
    errorToast(`Erreur : « ${article} » n’a pas pu être ajouté.`);
  }
}

async function toggleRecette(id, v) {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  const r = DATA.recettes.find((x) => x.id === id);
  if (!r) return;
  try {
    await updateDoc(doc(db, 'recettes', id), { aAcheter: v === true, updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `recettes/${id}`);
    errorToast(`Erreur : « ${r.recette} » non mise à jour.`);
  }
}

async function addRecette() {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  syncEtapesEditor('nrEtapes');
  const name = $('nrNom').value.trim();
  if (!name) { msg('Nom de la recette manquant'); $('nrNom').focus(); return; }
  const payload = {
    householdId: activeHouseholdId,
    aAcheter: $('nrAcheter').checked === true,
    recette: name.slice(0, 200),
    categorie: $('nrCat').value,
    statut: 'Idée',
    jour: $('nrJour').value || '',
    occasion: $('nrOccasion').value.trim().slice(0, 200),
    portions: String($('nrPortions').value || '').slice(0, 40),
    ingredients: '',
    etapes: $('nrEtapes').value.slice(0, 10000),
    ajoutePar: currentUserName,
    createdByUid: currentUser.uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  $('nrNom').value = ''; $('nrPortions').value = ''; $('nrJour').value = ''; $('nrOccasion').value = ''; $('nrEtapes').value = ''; $('nrAcheter').checked = false;
  closeAddRecette();
  try {
    await addDoc(collection(db, 'recettes'), payload);
    msg('Recette ajoutée');
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'recettes');
    errorToast(`Erreur : « ${name} » n’a pas pu être ajoutée.`);
  }
}

// ---------- Edit & Delete Modals ----------
function field(id, label, value, wide) {
  return `<label class="${wide ? 'wide' : ''}" style="font-size:13px;color:#5a6b5a">${label}<input id="${id}" value="${esc(value || '')}" style="margin-top:4px"></label>`;
}
function selectField(id, label, options, value) {
  return `<label style="font-size:13px;color:#5a6b5a">${label}<select id="${id}" style="margin-top:4px">${options.map((o) => `<option ${o === value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;
}
function checkField(id, label, checked) {
  return `<label style="align-self:end;padding-bottom:10px"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''} style="width:auto"> ${label}</label>`;
}
function openEdit() { $('editOverlay').style.display = 'flex'; }
function closeEdit() {
  $('editOverlay').style.display = 'none';
  editingCourseId = null; editingRecetteId = null;
  const nbBox = $('editNbBox');
  if (nbBox) nbBox.style.display = 'none';
}

// #108 : stepper « Nb à acheter » en haut à droite de la pop-up d'édition.
// La valeur est écrite immédiatement (même fonction que le stepper de la liste).
let editNbCurrent = 0;
function editStepNb(d) {
  if (!editingCourseId) return;
  const v = Math.max(0, Math.min(999, editNbCurrent + d));
  if (v === editNbCurrent) return;
  editNbCurrent = v;
  const val = $('editNbVal');
  if (val) val.textContent = String(v);
  setNb(editingCourseId, v);
}

function editCourse(id) {
  const r = DATA.courses.find((x) => x.id === id);
  if (!r) return;
  editingCourseId = id; editingRecetteId = null;
  $('editTitle').textContent = 'Modifier l’article';
  const q = courseQtyOf(r);
  const unitOptions = COURSE_UNITS.includes(q.u) ? COURSE_UNITS : [q.u, ...COURSE_UNITS];
  $('editFields').innerHTML =
    field('eArticle', 'Article *', r.article, true) +
    `<label style="font-size:13px;color:#5a6b5a">Quantité (nombre)<input id="eQteNombre" type="text" inputmode="decimal" value="${q.n == null ? '' : esc(fmtQty(q.n))}" style="margin-top:4px"></label>` +
    selectField('eQteUnite', 'Unité', unitOptions, q.u) +
    selectField('eTheme', 'Rayon', DATA.themes, r.theme) +
    selectField('eFreq', 'Fréquence', ['Non définie', 'Récurrent', 'Rare'], r.frequence) +
    `<label style="font-size:13px;color:#5a6b5a">Panier<select id="ePanier" style="margin-top:4px">${courseStoreOptions_(r.panier).map((s) => `<option value="${esc(s)}"${s === r.panier ? ' selected' : ''}>${esc(storeLabel_(s))}</option>`).join('')}</select></label>` +
    `<label class="wide" style="font-size:13px;color:#5a6b5a">Notes<textarea id="eNotes" rows="3" style="margin-top:4px;resize:vertical">${esc(r.notes || '')}</textarea></label>`;
  editNbCurrent = Number(r.nb) || 0;
  const nbBox = $('editNbBox');
  if (nbBox) {
    nbBox.style.display = '';
    const val = $('editNbVal');
    if (val) val.textContent = String(editNbCurrent);
  }
  const delWrap = $('editDeleteWrap');
  if (delWrap) delWrap.style.display = 'block';
  openEdit();
}

function editRecette(id, focusFieldId) {
  const r = DATA.recettes.find((x) => x.id === id);
  if (!r) return;
  editingRecetteId = id; editingCourseId = null;
  const nbBoxR = $('editNbBox');
  if (nbBoxR) nbBoxR.style.display = 'none';
  $('editTitle').textContent = 'Modifier la recette';
  $('editFields').innerHTML =
    field('eNom', 'Recette *', r.recette, true) +
    selectField('eCat', 'Catégorie', ['Apéro', 'Entrée', 'Plat', 'Dessert', 'Boisson'], r.categorie) +
    `<label style="font-size:13px;color:#5a6b5a">Personnes<input id="ePortions" type="number" min="1" value="${personsOf(r)}" style="margin-top:4px"></label>` +
    `<label style="font-size:13px;color:#5a6b5a">Jour prévu<input id="eJour" type="date" value="${esc(r.jour || '')}" style="margin-top:4px"></label>` +
    field('eOccasion', 'Occasion', r.occasion) +
    `<label class="wide" style="font-size:13px;color:#5a6b5a">Étapes<textarea id="eEtapes" rows="6" style="margin-top:4px">${esc(r.etapes || '')}</textarea></label>` +
    `<div class="wide etapes-tools"><div class="etapes-hint">Chaque ligne ou paragraphe devient une étape numérotée ; un titre &lt;h4&gt;…&lt;/h4&gt; ouvre une section (non numérotée). Mise en forme : &lt;strong&gt;gras&lt;/strong&gt;, &lt;em&gt;italique&lt;/em&gt;, listes &lt;ul&gt;&lt;li&gt;…&lt;/li&gt;&lt;/ul&gt; — ou utilisez le bouton « Éditeur visuel » pour écrire sans balises.</div><div class="etapes-preview-label">Aperçu</div><div class="recette-prep-body etapes-preview" id="eEtapesPreview"></div></div>` +
    checkField('eAcheter', 'À acheter', r.aAcheter === true);
  const delWrap = $('editDeleteWrap');
  if (delWrap) delWrap.style.display = 'none';
  openEdit();
  const etaEl = $('eEtapes');
  if (etaEl) {
    const updPreview = () => {
      const pv = $('eEtapesPreview');
      if (pv) pv.innerHTML = renderEtapesHtml(etaEl.value) || '<span class="etapes-preview-empty">Aucune étape pour le moment.</span>';
    };
    etaEl.addEventListener('input', updPreview);
    updPreview();
  }
  initEtapesEditor('eEtapes');
  if (focusFieldId) {
    setTimeout(() => {
      const target = $(focusFieldId);
      if (target) {
        target.focus();
        if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }, 50);
  }
}

async function saveEdit() {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  if (editingCourseId) {
    const article = $('eArticle').value.trim();
    if (!article) { msg('Nom de l’article manquant'); return; }
    const id = editingCourseId;
    const qteN = parseQteInput_($('eQteNombre').value);
    const qteU = $('eQteUnite').value;
    // Le nb est géré par le stepper de la pop-up (écriture immédiate) ; on ne
    // l'écrit plus ici. Si le nb courant vaut 0, le panier reste « Vide »
    // (même règle que setNb).
    const curCourse = DATA.courses.find((x) => x.id === id);
    const data = {
      article: article.slice(0, 200),
      quantite: composeQuantite(qteN, qteU).slice(0, 100),
      qteNombre: qteN,
      qteUnite: qteU,
      theme: validRayon($('eTheme').value),
      frequence: $('eFreq').value,
      panier: curCourse && (Number(curCourse.nb) || 0) === 0 ? 'Vide' : $('ePanier').value,
      notes: $('eNotes').value.trim().slice(0, 1000),
      updatedAt: serverTimestamp(),
    };
    closeEdit();
    try {
      await updateDoc(doc(db, 'courses', id), data);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `courses/${id}`);
      errorToast('Erreur : modification non enregistrée.');
    }
  } else if (editingRecetteId) {
    syncEtapesEditor('eEtapes');
    const recette = $('eNom').value.trim();
    if (!recette) { msg('Nom de la recette manquant'); return; }
    const id = editingRecetteId;
    const data = {
      recette: recette.slice(0, 200),
      categorie: $('eCat').value,
      portions: String($('ePortions').value || '').slice(0, 40),
      jour: $('eJour').value || '',
      occasion: $('eOccasion').value.trim().slice(0, 200),
      etapes: $('eEtapes').value.slice(0, 10000),
      aAcheter: $('eAcheter').checked === true,
      updatedAt: serverTimestamp(),
    };
    closeEdit();
    try {
      await updateDoc(doc(db, 'recettes', id), data);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `recettes/${id}`);
      errorToast('Erreur : modification de la recette annulée.');
    }
  }
}

function openConfirm({ title, text, confirmLabel = 'Supprimer', confirmClass = 'danger', onConfirm, altLabel = '', altClass = '', onAlt = null, cancelLabel = 'Annuler' }) {
  deleteTarget = null;
  confirmCallback = typeof onConfirm === 'function' ? onConfirm : null;
  confirmAltCallback = typeof onAlt === 'function' ? onAlt : null;
  $('confirmTitle').textContent = title || 'Confirmer ?';
  $('confirmText').textContent = text || '';
  const altBtn = $('confirmAltBtn');
  if (altBtn) {
    if (altLabel && confirmAltCallback) {
      altBtn.textContent = altLabel;
      altBtn.className = altClass || '';
      altBtn.style.display = '';
    } else {
      altBtn.textContent = '';
      altBtn.className = '';
      altBtn.style.display = 'none';
    }
  }
  const btn = $('confirmActionBtn');
  if (btn) {
    btn.textContent = confirmLabel;
    btn.className = confirmClass;
  }
  const cancelBtn = $('confirmCancelBtn');
  if (cancelBtn) cancelBtn.textContent = cancelLabel || 'Annuler';
  $('confirmOverlay').style.display = 'flex';
}
function askDeleteCourse(id, skipPressGuard = false) {
  if (!skipPressGuard && !delPressOk_('c' + id)) return;
  const r = DATA.courses.find((x) => x.id === id); if (!r) return;
  confirmCallback = null;
  deleteTarget = { type: 'course', id };
  $('confirmTitle').textContent = 'Supprimer cet article ?';
  $('confirmText').textContent = `« ${r.article} » sera définitivement retiré de la liste de courses.`;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}
function deleteCourseFromEdit() {
  if (!editingCourseId) return;
  askDeleteCourse(editingCourseId, true);
}
function askDeleteRecette(id, skipGuard) {
  if (!skipGuard && !delPressOk_('r' + id)) return;
  const r = DATA.recettes.find((x) => x.id === id); if (!r) return;
  confirmCallback = null;
  deleteTarget = { type: 'recette', id };
  $('confirmTitle').textContent = 'Supprimer cette recette ?';
  // #121 : avertir si la recette est planifiée dans le semainier (dates à
  // venir listées) ; la confirmation supprime aussi tous ses placements.
  const today = todayIso_();
  const futurs = DATA.planningPlacements
    .filter((p) => p.recetteId === id && p.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  let txt = `« ${r.recette} » et ses ingrédients seront définitivement supprimés.`;
  if (futurs.length) {
    const dates = futurs.map((p) => fmtRecetteDate(p.date)).join(', ');
    txt += ` ⚠️ Elle est planifiée dans le semainier le ${dates} : ses ${futurs.length} placement(s) seront aussi supprimés.`;
  }
  $('confirmText').textContent = txt;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}
function askDeleteIngredient(id) {
  if (!delPressOk_('i' + id)) return;
  const ing = DATA.recetteIngs.find((x) => x.id === id); if (!ing) return;
  confirmCallback = null;
  deleteTarget = { type: 'ing', id };
  $('confirmTitle').textContent = 'Supprimer cet ingrédient ?';
  $('confirmText').textContent = `« ${ing.name} » sera retiré de la recette.`;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}
function closeConfirm() {
  $('confirmOverlay').style.display = 'none';
  deleteTarget = null;
  confirmCallback = null;
  confirmAltCallback = null;
  const altBtn = $('confirmAltBtn');
  if (altBtn) { altBtn.style.display = 'none'; altBtn.textContent = ''; altBtn.className = ''; }
  const cancelBtn = $('confirmCancelBtn');
  if (cancelBtn) cancelBtn.textContent = 'Annuler';
}
async function doConfirmAlt() {
  if (typeof confirmAltCallback === 'function') {
    const fn = confirmAltCallback;
    closeConfirm();
    await fn();
  }
}

async function doDelete() {
  if (typeof confirmCallback === 'function') {
    const fn = confirmCallback;
    closeConfirm();
    await fn();
    return;
  }
  if (!deleteTarget) return;
  const t = deleteTarget; closeConfirm();
  try {
    if (t.type === 'course') {
      await deleteDoc(doc(db, 'courses', t.id));
      if (editingCourseId === t.id) closeEdit();
    } else if (t.type === 'recette') {
      const recObj = DATA.recettes.find((x) => x.id === t.id);
      if (recObj && Array.isArray(recObj.photos) && recObj.photos.length) {
        await authedApiFetch_(`/api/recettes/${encodeURIComponent(t.id)}/photos`, { method: 'DELETE' }).catch(() => {});
      }
      const batch = writeBatch(db);
      DATA.recetteIngs.filter((i) => i.recetteId === t.id).forEach((i) => {
        batch.delete(doc(db, 'recetteIngredients', i.id));
      });
      // #121 : nettoyer aussi les placements du semainier de cette recette.
      DATA.planningPlacements.filter((p) => p.recetteId === t.id).forEach((p) => {
        batch.delete(doc(db, 'planningPlacements', p.id));
      });
      batch.delete(doc(db, 'recettes', t.id));
      await batch.commit();
      if (openRecetteId === t.id) {
        releaseWakeLock(true);
        const fromRecap = recetteReturnTo === 'recap';
        recetteEditing = false; recetteEditDraft = null; recetteEditDirty = false;
        ficheSession = null; prepColorMenuOpen = false; editPrepFabOpen = false;
        const detBox = $('viewRecetteDetail'); if (detBox) delete detBox.dataset.editMounted;
        syncEtapesEditingChrome_();
        openRecetteId = null;
        if (fromRecap) closeRecette();
      }
    } else if (t.type === 'ing') {
      await deleteDoc(doc(db, 'recetteIngredients', t.id));
    } else if (t.type === 'event') {
      const batch = writeBatch(db);
      DATA.eventItems.filter((it) => it.eventId === t.id).forEach((it) => {
        batch.delete(doc(db, 'eventItems', it.id));
      });
      DATA.mealTitles.filter((mt) => mt.eventId === t.id).forEach((mt) => {
        batch.delete(doc(db, 'mealTitles', mt.id));
      });
      DATA.eventBlocks.filter((b) => b.eventId === t.id).forEach((b) => {
        batch.delete(doc(db, 'eventRecipeBlocks', b.id));
      });
      batch.delete(doc(db, 'events', t.id));
      await batch.commit();
      if (curEventId === t.id) curEventId = null;
    } else if (t.type === 'eventItem') {
      if (userRole === 'event_guest') {
        const it = DATA.eventItems.find((x) => x.id === t.id);
        const evId = it ? it.eventId : curEventId;
        await invitedGuestAction('DELETE', `/api/invited-events/${encodeURIComponent(evId)}/items/${encodeURIComponent(t.id)}`);
      } else {
        await deleteDoc(doc(db, 'eventItems', t.id));
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, t.type);
    errorToast('Erreur lors de la suppression.');
  }
}

// ---------- Wake Lock (mode cuisine) ----------
let wakeLockDesired = false;
let wakeLockSentinel = null;

// Re-rend la fiche actuellement ouverte (recette du catalogue ou copie
// d'événement) : les rappels du wake lock et la fermeture du mode
// cuisson s'en servent pour ne pas effacer la fiche bloc en réaffichant
// la fiche recette.
function renderCurrentFiche_() {
  if (blockFicheKey) renderBlockFiche();
  else renderRecetteDetail();
}

function isWakeLockSupported() {
  return typeof navigator !== 'undefined' && !!navigator.wakeLock && typeof navigator.wakeLock.request === 'function';
}
async function acquireWakeLock(silent = false) {
  if (!isWakeLockSupported() || (!openRecetteId && !blockFicheKey)) return false;
  try {
    if (wakeLockSentinel) return true;
    const sentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel = sentinel;
    sentinel.addEventListener('release', () => {
      if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
      if (document.visibilityState === 'visible' && !wakeLockDesired) {
        renderCurrentFiche_();
      }
    });
    if (!silent) msg('☀️ Écran maintenu allumé');
    renderCurrentFiche_();
    return true;
  } catch (_) {
    wakeLockSentinel = null;
    if (!silent) {
      wakeLockDesired = false;
      msg('Impossible de maintenir l’écran allumé');
      renderCurrentFiche_();
    }
    return false;
  }
}
function releaseWakeLock(silent = false) {
  const wasDesired = wakeLockDesired;
  wakeLockDesired = false;
  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  if (sentinel) {
    sentinel.release().catch(() => {});
  }
  if (!silent && wasDesired) {
    msg('Veille normale rétablie');
    renderCurrentFiche_();
  }
}
async function toggleWakeLock() {
  if (!isWakeLockSupported()) return;
  if (wakeLockDesired) {
    releaseWakeLock(false);
  } else {
    wakeLockDesired = true;
    renderCurrentFiche_();
    await acquireWakeLock(false);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (wakeLockDesired && (openRecetteId || blockFicheKey) && !wakeLockSentinel) {
      acquireWakeLock(true);
    }
  } else if (wakeLockSentinel) {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    sentinel.release().catch(() => {});
  }
});

// ---------- Recettes Detail & Ingredients ----------
function personsOf(r) {
  const m = String(r && r.portions != null ? r.portions : '').match(/\d+/);
  return m ? Math.max(1, parseInt(m[0], 10)) : 4;
}
function fmtQty(n) {
  return String(Math.round((Number(n) || 0) * 100) / 100).replace('.', ',');
}
function fmtRecetteDate(iso) {
  const s = String(iso || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(s + 'T12:00:00');
    if (!Number.isNaN(d.getTime())) {
      const f = fmtDay(s);
      return `${f.j} ${f.s}`;
    }
  }
  return s;
}
function recetteIngNaturalQty_(recette, ing) {
  return (Number(ing.base) || 0) * personsOf(recette);
}
function recetteBuyIngQty_(recette, ing) {
  const aj = recette && recette.ingredientsAjustes;
  if (aj && typeof aj === 'object' && Object.prototype.hasOwnProperty.call(aj, ing.id)) {
    const v = aj[ing.id];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000000) return v;
  }
  return recetteIngNaturalQty_(recette, ing);
}
function ingQty(recette, ing) {
  return recetteBuyIngQty_(recette, ing);
}
// Quantité d'un ingrédient POUR LE MODE CUISINE (#127/#136) : la cuisine
// part toujours de la quantité par personne de la recette, jamais des
// exclusions/ajustements d'achat.
function cookIngQty_(r, ing, pers) {
  return (Number(ing.base) || 0) * pers;
}
function ingsOf(recetteId) {
  return DATA.recetteIngs.filter((i) => i.recetteId === recetteId).sort((a, b) => {
    const hasA = a.ordre != null, hasB = b.ordre != null;
    if (hasA && hasB && a.ordre !== b.ordre) return a.ordre - b.ordre;
    if (hasA !== hasB) return hasA ? -1 : 1;
    return a.rayon.localeCompare(b.rayon) || a.name.localeCompare(b.name);
  });
}
function nextFuturePlacementForRecette_(recetteId) {
  const today = todayIso_();
  const mealById = {};
  DATA.planningMeals.forEach((m) => { mealById[m.id] = m; });
  return DATA.planningPlacements
    .filter((p) => p.recetteId === recetteId && p.date >= today)
    .sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      const ma = mealById[a.repasId], mb = mealById[b.repasId];
      const ta = ma ? MEAL_TYPES.indexOf(ma.type) : 99;
      const tb = mb ? MEAL_TYPES.indexOf(mb.type) : 99;
      if (ta !== tb) return ta - tb;
      const oa = ma ? (Number(ma.ordre) || 0) : 0;
      const ob = mb ? (Number(mb.ordre) || 0) : 0;
      if (oa !== ob) return oa - ob;
      return (Number(a.ordre) || 0) - (Number(b.ordre) || 0);
    })[0] || null;
}
function openRecette(id, opts) {
  const fromPlanning = !!(opts && opts.fromPlanning);
  recetteReturnTo = 'list'; _recapHistPushed = false;
  if (!fromPlanning) {
    planCtx = null;
    ficheSession = null;
    ficheAnchorPastPlacementId = null;
    const nextP = nextFuturePlacementForRecette_(id);
    ficheSelectedPlacementId = nextP ? nextP.id : null;
  }
  fichePreviewOpen = false;
  recetteEditing = false;
  recetteEditDraft = null;
  recetteEditDirty = false;
  prepColorMenuOpen = false;
  editPrepFabOpen = false;
  if (!openRecetteId && currentView === 'recettes' && recettesMode === 'calendrier' && planFrom && planTo) {
    _planReturnScroll = { y: window.scrollY, from: planFrom, to: planTo };
    _planWasHidden = true;
  }
  openRecetteId = id;
  syncPlanFiltersUi_();
  syncEtapesEditingChrome_();
  const modeToggleOpen = $('recettesModeToggle'); if (modeToggleOpen) modeToggleOpen.style.display = 'none';
  $('viewRecettes').style.display = 'none';
  $('viewRecettesBody').style.display = 'none';
  renderRecetteDetail();
  updateSummary();
  updateFabVisibility();
  syncModalHistory();
  window.scrollTo(0, 0);
}
function closeRecette() {
  releaseWakeLock(true);
  recetteCatMenuOpen = false; ficheFieldEdit = '';
  ficheEtapesEditing = false; ficheEtapesDraft = null;
  recetteEditing = false; recetteEditDraft = null; recetteEditDirty = false;
  prepColorMenuOpen = false; editPrepFabOpen = false;
  ficheSession = null; ficheSelectedPlacementId = null; ficheAnchorPastPlacementId = null; fichePreviewOpen = false;
  _ficheStage = null; _ficheRenderDeferred = false;
  const detBox = $('viewRecetteDetail'); if (detBox) delete detBox.dataset.editMounted;
  syncEtapesEditingChrome_();
  if (recetteReturnTo === 'recap') {
    backToRecapFromPane();
    return;
  }
  openRecetteId = null;
  planCtx = null;
  $('viewRecetteDetail').style.display = 'none';
  if (currentView === 'recettes') {
    const modeToggleClose = $('recettesModeToggle'); if (modeToggleClose) modeToggleClose.style.display = '';
    $('viewRecettes').style.display = '';
    $('viewRecettesBody').style.display = '';
  }
  applyFiltersUi();
  render();
  syncModalHistory();
}
// ---------- #111 / #137 : déroulement des recettes avec mise en forme HTML sûre ----------
// Assainissement : liste blanche stricte de balises ; seul l'attribut class
// restreint aux 5 couleurs tc-* sur <span> est conservé. Les balises
// dangereuses sont supprimées avec leur contenu ; les balises inconnues
// sont déballées.
const ETAPES_TAGS_OK_ = new Set(['H3', 'H4', 'STRONG', 'B', 'EM', 'I', 'U', 'UL', 'OL', 'LI', 'P', 'BR']);
const ETAPES_TAGS_DROP_ = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEXTAREA', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'FORM', 'SVG', 'MATH', 'LINK', 'META', 'BASE']);
const ETAPES_COLORS_ = [
  { id: '', label: 'Noir', hex: '#1c2b1c' },
  { id: 'tc-red', label: 'Rouge', hex: '#c62828' },
  { id: 'tc-orange', label: 'Orange', hex: '#d84315' },
  { id: 'tc-green', label: 'Vert', hex: '#2e7d32' },
  { id: 'tc-blue', label: 'Bleu', hex: '#1565c0' },
  { id: 'tc-purple', label: 'Violet', hex: '#6a1b9a' },
];
const ETAPES_COLOR_IDS_ = new Set(['tc-red', 'tc-orange', 'tc-green', 'tc-blue', 'tc-purple']);

function mapEtapesColor_(raw) {
  if (!raw) return '';
  const s = String(raw).trim().toLowerCase();
  if (ETAPES_COLOR_IDS_.has(s)) return s;
  let r, g, b;
  const hx = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hx) {
    const h = hx[1].length === 3 ? hx[1].split('').map((c) => c + c).join('') : hx[1];
    r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16);
  } else {
    const rgb = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (!rgb) return '';
    r = parseInt(rgb[1], 10); g = parseInt(rgb[2], 10); b = parseInt(rgb[3], 10);
  }
  const targets = [
    ['tc-red', 198, 40, 40],
    ['tc-orange', 216, 67, 21],
    ['tc-green', 46, 125, 50],
    ['tc-blue', 21, 101, 192],
    ['tc-purple', 106, 27, 154],
  ];
  let best = '', bestD = 999999;
  for (const [id, tr, tg, tb] of targets) {
    const d = (r - tr) ** 2 + (g - tg) ** 2 + (b - tb) ** 2;
    if (d < bestD) { bestD = d; best = id; }
  }
  return bestD <= 1800 ? best : '';
}

function sanitizeEtapesHtml(html) {
  const parsed = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const walk = (node, out) => {
    node.childNodes.forEach((ch) => {
      if (ch.nodeType === 3) { out.appendChild(document.createTextNode(ch.textContent)); return; }
      if (ch.nodeType !== 1) return;
      const tag = ch.tagName;
      if (ETAPES_TAGS_DROP_.has(tag)) return;
      if (tag === 'FONT' || tag === 'SPAN') {
        let colorCls = '';
        if (ch.classList) {
          for (const cls of ch.classList) {
            if (ETAPES_COLOR_IDS_.has(cls)) { colorCls = cls; break; }
          }
        }
        if (!colorCls && tag === 'FONT') colorCls = mapEtapesColor_(ch.getAttribute('color'));
        if (!colorCls && ch.getAttribute('style')) {
          const m = String(ch.getAttribute('style')).match(/(?:^|;)\s*color\s*:\s*([^;]+)/i);
          if (m) colorCls = mapEtapesColor_(m[1]);
        }
        if (colorCls) {
          const sp = document.createElement('span');
          sp.className = colorCls;
          walk(ch, sp);
          out.appendChild(sp);
        } else {
          walk(ch, out);
        }
        return;
      }
      const mapped = (tag === 'H1' || tag === 'H2' || tag === 'H5' || tag === 'H6') ? 'H4' : tag;
      if (ETAPES_TAGS_OK_.has(mapped)) {
        const el = document.createElement(mapped.toLowerCase());
        walk(ch, el);
        out.appendChild(el);
      } else {
        walk(ch, out);
      }
    });
  };
  const root = document.createElement('div');
  walk(parsed.body, root);
  return root.innerHTML;
}

function stripTags_(html) {
  const tmp = document.createElement('div');
  tmp.innerHTML = sanitizeEtapesHtml(html);
  return (tmp.textContent || '').trim();
}

// Découpe un déroulement en étapes (fragments HTML sûrs, un par étape).
// - Avec balises HTML : assainies, puis un élément de bloc (titre, paragraphe, liste) par étape.
// - Texte brut : un paragraphe (ligne vide) par étape ; si le texte n'a qu'un bloc,
//   une ligne par étape ; une suite de lignes « - … » devient une liste.
// Découpe un déroulement en blocs : titres de section (title: true, jamais
// numérotés) et étapes. Retours de test du 2026-12-30 pris en compte :
// - les espaces autour des balises en ligne sont PRÉSERVÉS (aucun trim des
//   nœuds texte, seuls les bords du bloc final sont rognés) ;
// - un <h3>/<h4> est un titre de section, pas une étape ;
// - le texte libre hors balises de bloc est découpé PAR LIGNE (une ligne =
//   une étape), au lieu d'être regroupé en un seul bloc.
// - Texte brut : une ligne = une étape (lignes vides = simples séparateurs) ;
//   une suite de lignes « - … » devient une étape-liste.
function etapesBlocks(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  if (/<\/?[a-z][^>]*>/i.test(t)) {
    const tmp = document.createElement('div');
    tmp.innerHTML = sanitizeEtapesHtml(t);
    const blocks = [];
    let line = '';
    const flushLine = () => {
      const s = line.trim();
      if (s) blocks.push({ title: false, html: s });
      line = '';
    };
    const pushText = (txt) => {
      String(txt).split('\n').forEach((part, i) => {
        if (i > 0) flushLine();
        if (part) line += esc(part);
      });
    };
    tmp.childNodes.forEach((ch) => {
      if (ch.nodeType === 3) { pushText(ch.textContent); return; }
      if (ch.nodeType !== 1) return;
      const tag = ch.tagName;
      if (tag === 'H3' || tag === 'H4') {
        flushLine();
        blocks.push({ title: true, html: ch.outerHTML });
      } else if (tag === 'P' || tag === 'UL' || tag === 'OL') {
        flushLine();
        blocks.push({ title: false, html: ch.outerHTML });
      } else if (tag === 'BR') {
        flushLine();
      } else {
        line += ch.outerHTML;
      }
    });
    flushLine();
    return blocks.length ? blocks : [{ title: false, html: tmp.innerHTML }];
  }
  // Texte brut : une ligne = une étape (les lignes vides ne sont que des
  // séparateurs) ; une suite de lignes « - … » devient une étape-liste.
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  const out = [];
  let listBuf = [];
  const flushList = () => {
    if (!listBuf.length) return;
    if (listBuf.length === 1) out.push({ title: false, html: esc(listBuf[0]) });
    else out.push({ title: false, html: `<ul>${listBuf.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` });
    listBuf = [];
  };
  for (const l of lines) {
    if (/^[-•]\s+/.test(l)) listBuf.push(l.replace(/^[-•]\s+/, ''));
    else { flushList(); out.push({ title: false, html: esc(l) }); }
  }
  flushList();
  return out;
}

// ---------- #110 : mode cuisine (plein écran, écran allumé, suivi au toucher) ----------
let cookState = null; // { rid, ings: {ingId: true}, steps: {index: true} }
let cookWakeWasDesired = false;
// Session « cuisiner tout le repas » (#129, point 4) : enchaîne les
// panneaux de cuisine des recettes d'un repas du semainier.
// { mealId, items: [{ placementId, recetteId, pers }], idx }
let cookSession = null;
let _cookSwipeAt = 0; // fin du dernier glissement de navigation en session (anti-clic parasite)

function cookStorageKey_(rid) { return 'cook:' + rid; }

// L'état coché (ingrédients et étapes) est persisté en localStorage,
// par défaut sous la clé de la recette (« cook:<recetteId> ») — c'est
// le comportement historique de la cuisine d'une recette seule. La
// session de repas passe une clé par PLACEMENT
// (« cook:<recetteId>:<placementId> ») : chaque placement est une
// cuisson distincte (ses personnes, ses cochages), sans mélanger avec
// la cuisine de la même recette ouverte seule.
function loadCookState_(rid, keyOverride) {
  const key = keyOverride || cookStorageKey_(rid);
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p === 'object') return { rid, key, ings: p.ings || {}, steps: p.steps || {} };
    }
  } catch (_) { /* stockage indisponible : état en mémoire seulement */ }
  return { rid, key, ings: {}, steps: {} };
}

function saveCookState_() {
  if (!cookState) return;
  try {
    localStorage.setItem(cookState.key || cookStorageKey_(cookState.rid), JSON.stringify({ ings: cookState.ings, steps: cookState.steps }));
  } catch (_) { /* idem */ }
}

// ---------- #127 : panneau de cuisine en deux zones réglables ----------
// Ingrédients en haut, préparation en bas, séparés par une barre que
// l'on glisse (doigt ou souris, flèches du clavier aussi) ; chaque zone
// défile indépendamment — on laisse les ingrédients affichés pendant
// qu'on lit la préparation. La proportion choisie est mémorisée
// (localStorage 'cook-split', part de la zone haute dans la hauteur
// disponible hors barre) et réappliquée à chaque rendu ; les positions
// de défilement des deux zones sont conservées d'un rendu à l'autre
// (cocher un ingrédient ou une étape ne fait pas perdre sa place).
const COOK_SPLIT_MIN_ = 84; // hauteur minimale d'une zone, en px
let cookSplitRatio_ = (() => {
  try {
    const v = parseFloat(localStorage.getItem('cook-split'));
    return v >= 0.15 && v <= 0.85 ? v : 0.4;
  } catch (_) { return 0.4; }
})();

function cookBodyHtml_(ingsHtml, stepsHtml, pers) {
  return `<div class="cook-zone cook-zone-top"><h3 class="cook-h">Ingrédients <span class="cook-h-sub">pour ${pers} pers.</span></h3><div class="cook-ings">${ingsHtml}</div></div>` +
    `<div class="cook-splitbar" role="separator" aria-orientation="horizontal" tabindex="0" aria-label="Répartir l'espace entre les ingrédients et la préparation"><span class="cook-splitbar-grip"></span></div>` +
    `<div class="cook-zone cook-zone-bottom"><h3 class="cook-h">Préparation</h3><div class="cook-steps">${stepsHtml}</div></div>`;
}

function applyCookSplit_(root) {
  const body = root || $('cookBody');
  if (!body) return;
  const top = body.querySelector('.cook-zone-top');
  const bar = body.querySelector('.cook-splitbar');
  if (!top || !bar) return;
  const avail = body.clientHeight - bar.offsetHeight;
  if (avail <= COOK_SPLIT_MIN_ * 2) return;
  const h = Math.max(COOK_SPLIT_MIN_, Math.min(avail - COOK_SPLIT_MIN_, Math.round(cookSplitRatio_ * avail)));
  top.style.height = h + 'px';
  bar.setAttribute('aria-valuenow', String(Math.round(100 * h / avail)));
}

// À appeler après chaque remplissage de #cookBody : réapplique la
// proportion, restaure les défilements des zones et branche la barre.
function finishCookRender_(prevScroll) {
  applyCookSplit_();
  const body = $('cookBody');
  if (!body) return;
  if (prevScroll) {
    const top = body.querySelector('.cook-zone-top');
    const bot = body.querySelector('.cook-zone-bottom');
    if (top) top.scrollTop = prevScroll.top || 0;
    if (bot) bot.scrollTop = prevScroll.bot || 0;
  }
  const bar = body.querySelector('.cook-splitbar');
  if (bar) bindCookSplitBar_(bar);
  bindCookSwipe_(body);
}

// Branche le glisser de la barre de séparation (une fois par élément
// de barre — la page voisine d'un glissement progressif #131 a la
// sienne). Le glisser se calcule par rapport à #cookBody, dont la
// hauteur est celle de chaque page.
function bindCookSplitBar_(bar) {
  if (!bar || bar.dataset.splitBound) return;
  bar.dataset.splitBound = '1';
  const body = $('cookBody');
  bar.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    try { bar.setPointerCapture(ev.pointerId); } catch (_) { /* capture optionnelle */ }
    const move = (e) => {
      const rect = body.getBoundingClientRect();
      const avail = rect.height - bar.getBoundingClientRect().height;
      if (avail <= COOK_SPLIT_MIN_ * 2) return;
      let top = e.clientY - rect.top;
      top = Math.max(COOK_SPLIT_MIN_, Math.min(avail - COOK_SPLIT_MIN_, top));
      cookSplitRatio_ = top / avail;
      applyCookSplit_();
    };
    const up = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      try { localStorage.setItem('cook-split', String(cookSplitRatio_)); } catch (_) { /* stockage indisponible */ }
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  });
  bar.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    cookSplitRatio_ = Math.max(0.15, Math.min(0.85, cookSplitRatio_ + (ev.key === 'ArrowDown' ? 0.05 : -0.05)));
    applyCookSplit_();
    try { localStorage.setItem('cook-split', String(cookSplitRatio_)); } catch (_) { /* idem */ }
  });
}

// ---------- #131 : swipe progressif (carrousel) de la session de repas ----------
// Pendant un glissement horizontal, la page courante et la page
// voisine se déplacent ENSEMBLE en suivant le doigt : la voisine se
// révèle progressivement depuis le bord. Au relâchement, la
// transition se termine sur la voisine si un seuil est franchi
// (distance : max(56 px, 22 % de la largeur) ou vélocité de balayage),
// sinon la page courante revient en place — dans les deux cas par une
// animation de la piste. La navigation REBOUCLE : la voisine de la
// dernière recette est la première, et inversement.
// Verrouillage de direction : un geste plutôt vertical abandonne le
// candidat dès ~10 px et laisse le défilement natif des zones jouer
// (CSS « touch-action: pan-y » sur les zones : le navigateur garde la
// main sur le vertical et livre les pointermove horizontaux, sans
// pointercancel). Le glissement ne démarre ni de la barre de
// séparation (son propre glisser), ni pendant une transition. Un
// glissement reconnu pose _cookSwipeAt : le clic synthétique qui le
// conclut ne coche/décoche rien (garde dans toggleCookIng/Step) — et
// la capture du pointeur sur #cookBody détourne de toute façon ce
// clic des boutons traversés.
let _cookStage = null; // scène en cours { track, cur, dir, nIdx, W, base } (glissement ou transition des flèches)

function cookAbortStage_() { _cookStage = null; }

function cookNeighborIdx_(dir) {
  const n = cookSession.items.length;
  return (cookSession.idx + dir + n) % n;
}

// Construit la scène : la page courante (ses nœuds DOM sont DÉPLACÉS
// dans la piste, jamais recréés — défilements des zones et barre de
// séparation survivent) et la page voisine (rendue à part via
// cookPageHtml_, état de cochage lu sans toucher cookState), côte à
// côte dans une piste horizontale (.cook-track). dir > 0 = voisine
// suivante (à droite), dir < 0 = précédente (à gauche, piste
// pré-décalée d'une largeur).
function cookBuildStage_(dir) {
  const body = $('cookBody');
  if (!body || !cookSession || cookSession.items.length < 2) return null;
  const nIdx = cookNeighborIdx_(dir);
  const it = cookSession.items[nIdx];
  let neiHtml = '';
  if (cookSession.kind === 'event') {
    const blk = resolveBlockKey_(it.blocKey);
    if (!blk || blk.pseudo) return null;
    const st = loadCookState_('bloc:' + it.blocKey);
    const pers = it.persOverride || (Number(blk.personnes) || planPers_());
    neiHtml = cookBlockPageHtml_(blk, st, pers);
  } else {
    const r = DATA.recettes.find((x) => x.id === it.recetteId);
    if (!r) return null;
    const st = loadCookState_(it.recetteId, cookSessionKey_(it));
    neiHtml = cookPageHtml_(r, st, it.pers);
  }
  const track = document.createElement('div');
  track.className = 'cook-track';
  const cur = document.createElement('div');
  cur.className = 'cook-page';
  while (body.firstChild) cur.appendChild(body.firstChild);
  const nei = document.createElement('div');
  nei.className = 'cook-page';
  nei.innerHTML = neiHtml;
  if (dir > 0) { track.appendChild(cur); track.appendChild(nei); }
  else { track.appendChild(nei); track.appendChild(cur); }
  body.appendChild(track);
  const W = body.clientWidth || 1;
  const base = dir > 0 ? 0 : -W;
  track.style.transform = `translateX(${base}px)`;
  const nBar = nei.querySelector('.cook-splitbar');
  if (nBar) { applyCookSplit_(nei); bindCookSplitBar_(nBar); }
  return { track, cur, dir, nIdx, W, base };
}

function cookMoveStage_(stage, dx) {
  const x = Math.max(-stage.W, Math.min(0, stage.base + dx));
  stage.track.style.transform = `translateX(${x}px)`;
}

// Démontage : la page courante redevient le contenu direct de
// #cookBody (ses nœuds n'ont jamais été recréés), la voisine et la
// piste disparaissent. Si un re-rendu a déjà remplacé le contenu
// entre-temps, il n'y a rien à restaurer.
function cookTeardownStage_(stage) {
  const body = $('cookBody');
  if (!body || !stage || !stage.track.isConnected) return;
  while (stage.cur.firstChild) body.appendChild(stage.cur.firstChild);
  stage.track.remove();
}

// Termine une scène par une animation de la piste : vers la voisine
// (commit — la page cible est ensuite rendue normalement par
// cookShowSessionPage_ : en-tête, compteur « n / total », mémoires)
// ou de retour en place (cancel — aucun re-rendu, la page courante
// est intacte). Partagé par le relâchement du doigt et les flèches.
function cookFinishStage_(stage, commit) {
  const target = commit ? (stage.dir > 0 ? -stage.W : 0) : stage.base;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    stage.track.removeEventListener('transitionend', onEnd);
    cookTeardownStage_(stage);
    if (_cookStage === stage) _cookStage = null;
    if (commit && cookSession) {
      cookSession.idx = stage.nIdx;
      cookShowSessionPage_();
    }
  };
  const onEnd = (ev) => { if (ev.propertyName === 'transform') finish(); };
  stage.track.addEventListener('transitionend', onEnd);
  stage.track.style.transition = 'transform .28s ease';
  stage.track.style.transform = `translateX(${target}px)`;
  setTimeout(finish, 360); // filet si transitionend ne vient pas
}

// Branche le geste une fois sur #cookBody (le conteneur survit aux
// rendus, seul son HTML change). Événements pointeur unifiés
// (tactile et souris).
function bindCookSwipe_(body) {
  if (!body || body.dataset.swipeBound) return;
  body.dataset.swipeBound = '1';
  let cand = null; // geste candidat { id, x0, y0, samples:[{x,t}], stage }
  body.addEventListener('pointerdown', (ev) => {
    if (_cookStage || !cookSession || cookSession.items.length < 2) return;
    if (ev.target && ev.target.closest && ev.target.closest('.cook-splitbar')) return;
    if (ev.button !== undefined && ev.button !== 0) return;
    cand = { id: ev.pointerId, x0: ev.clientX, y0: ev.clientY, samples: [{ x: ev.clientX, t: performance.now() }], stage: null };
  });
  body.addEventListener('pointermove', (ev) => {
    if (!cand || ev.pointerId !== cand.id) return;
    const dx = ev.clientX - cand.x0, dy = ev.clientY - cand.y0;
    cand.samples.push({ x: ev.clientX, t: performance.now() });
    if (cand.samples.length > 14) cand.samples.shift();
    if (!cand.stage) {
      if (Math.abs(dy) >= 10 && Math.abs(dy) >= Math.abs(dx)) { cand = null; return; } // plutôt vertical : défilement natif des zones
      if (Math.abs(dx) >= 10 && Math.abs(dx) > Math.abs(dy)) {
        const stage = cookBuildStage_(dx < 0 ? 1 : -1);
        if (!stage) { cand = null; return; }
        _cookStage = stage;
        cand.stage = stage;
        _cookSwipeAt = Date.now();
        try { body.setPointerCapture(ev.pointerId); } catch (_) { /* capture optionnelle */ }
        cookMoveStage_(stage, dx);
      }
      return;
    }
    cookMoveStage_(cand.stage, dx);
  });
  body.addEventListener('pointerup', (ev) => {
    if (!cand || ev.pointerId !== cand.id) return;
    const c = cand; cand = null;
    if (!c.stage) return; // simple toucher ou geste vertical : rien à terminer
    _cookSwipeAt = Date.now();
    const dx = ev.clientX - c.x0;
    const now = performance.now();
    const s = c.samples.filter((p) => now - p.t <= 120);
    let vel = 0;
    if (s.length >= 2) { const a = s[0], b = s[s.length - 1]; if (b.t > a.t) vel = (b.x - a.x) / (b.t - a.t); }
    const commit = Math.abs(dx) >= Math.max(56, c.stage.W * 0.22)
      || (Math.abs(dx) >= 24 && Math.abs(vel) >= 0.45 && Math.sign(vel) === Math.sign(dx));
    cookFinishStage_(c.stage, commit);
  });
  body.addEventListener('pointercancel', (ev) => {
    if (!cand || ev.pointerId !== cand.id) return;
    const c = cand; cand = null;
    if (c.stage) { _cookSwipeAt = Date.now(); cookFinishStage_(c.stage, false); }
  });
}

function cookScrollState_() {
  const body = $('cookBody');
  if (!body) return null;
  const top = body.querySelector('.cook-zone-top');
  const bot = body.querySelector('.cook-zone-bottom');
  if (!top || !bot) return null;
  return { top: top.scrollTop, bot: bot.scrollTop };
}

function openCook(rid, persOverride) {
  const r = DATA.recettes.find((x) => x.id === rid);
  if (!r) return;
  cookSession = null; // cuisine d'une recette seule : pas de session de repas
  cookState = loadCookState_(rid);
  // #121 : ouvert depuis un placement du semainier, le mode cuisine utilise
  // le nombre de personnes du placement (sans modifier les portions de la
  // recette au catalogue).
  cookState.persOverride = (persOverride && persOverride >= 1 && persOverride <= 99) ? Math.round(persOverride) : null;
  cookWakeWasDesired = wakeLockDesired;
  wakeLockDesired = true;
  acquireWakeLock(true);
  const ov = $('cookOverlay');
  if (ov) ov.style.display = 'flex';
  syncCookMaxBtn_();
  renderCook();
}

function closeCook() {
  const ov = $('cookOverlay');
  if (ov) { ov.style.display = 'none'; ov.classList.remove('cook-max'); } // #131 : la fermeture réinitialise le plein cadre
  cookAbortStage_();
  cookState = null;
  cookSession = null;
  syncCookNav_();
  syncCookMaxBtn_();
  syncCookPhoto_('', [], '');
  if (!cookWakeWasDesired) releaseWakeLock(true);
  renderCurrentFiche_();
}

// ---------- #129 (point 4) : cuisiner tout un repas du semainier ----------
// Le bouton 🍳 d'un en-tête de repas du calendrier ouvre une SESSION :
// les panneaux de cuisine des recettes placées dans ce repas, dans
// l'ordre du repas (celui de planPlacementsOfMeal, le même que
// l'affichage), chacune au nombre de personnes de SON placement.
// Navigation par glissement horizontal sur le panneau et par les
// flèches ‹ › de la barre #cookNav (les deux). Mémoires, toutes en
// localStorage : la POSITION par repas (« cook-session:<repasId> »,
// repérée par placement — rouvrir le même repas ramène à la recette
// quittée) et les COCHAGES par placement (clé de loadCookState_).
// L'écran allumé est pris à l'ouverture de la session et gardé pendant
// toute la session — la navigation entre recettes n'y touche pas —
// puis rendu à la fermeture, exactement comme la cuisine simple
// (cookWakeWasDesired capturé à l'ouverture).
function cookSessionKey_(it) { return 'cook:' + it.recetteId + ':' + it.placementId; }

function saveCookSessionPos_() {
  if (!cookSession) return;
  const it = cookSession.items[cookSession.idx];
  try {
    if (cookSession.kind === 'event') {
      localStorage.setItem('cook-ev-session:' + cookSession.mealId, JSON.stringify({ blocKey: it ? it.blocKey : '', idx: cookSession.idx }));
    } else {
      localStorage.setItem('cook-session:' + cookSession.mealId, JSON.stringify({ placementId: it ? it.placementId : '', idx: cookSession.idx }));
    }
  } catch (_) { /* stockage indisponible : pas de mémoire de position */ }
}

function cookShowSessionPage_() {
  if (!cookSession) return;
  const it = cookSession.items[cookSession.idx];
  if (!it) return;
  if (cookSession.kind === 'event') {
    cookState = loadCookState_('bloc:' + it.blocKey);
    cookState.blocKey = it.blocKey;
    cookState.persOverride = it.persOverride || null;
  } else {
    cookState = loadCookState_(it.recetteId, cookSessionKey_(it));
    cookState.persOverride = it.pers;
  }
  saveCookSessionPos_();
  renderCook();
}

function openCookMeal(mealId, startPlacementId) {
  const pls = planPlacementsOfMeal(mealId)
    .filter((p) => DATA.recettes.some((r) => r.id === p.recetteId));
  if (!pls.length) return;
  cookSession = {
    mealId,
    items: pls.map((p) => ({
      placementId: p.id,
      recetteId: p.recetteId,
      pers: Math.max(1, Math.min(99, Math.round(Number(p.personnes) || planPers_()))),
    })),
    idx: 0,
  };
  const explicitIdx = startPlacementId
    ? cookSession.items.findIndex((it) => it.placementId === startPlacementId)
    : -1;
  if (explicitIdx >= 0) {
    cookSession.idx = explicitIdx;
  } else {
    // Mémoire de position : retrouver la recette quittée à la précédente
    // session de ce repas (par placement si possible — l'ordre a pu
    // changer — sinon par l'index, borné).
    try {
      const raw = localStorage.getItem('cook-session:' + mealId);
      if (raw) {
        const s = JSON.parse(raw);
        const byPlacement = s && s.placementId ? cookSession.items.findIndex((it) => it.placementId === s.placementId) : -1;
        if (byPlacement >= 0) cookSession.idx = byPlacement;
        else if (s && Number.isInteger(s.idx)) cookSession.idx = Math.max(0, Math.min(cookSession.items.length - 1, s.idx));
      }
    } catch (_) { /* stockage indisponible : première recette */ }
  }
  cookWakeWasDesired = wakeLockDesired;
  wakeLockDesired = true;
  acquireWakeLock(true);
  const ov = $('cookOverlay');
  if (ov) ov.style.display = 'flex';
  syncCookMaxBtn_();
  cookShowSessionPage_();
}

// Navigation par les flèches : même transition animée que le
// glissement (#131) — la scène est construite à sa position de
// départ, peinte, puis la piste glisse jusqu'à la voisine. La
// navigation reboucle (cookNeighborIdx_).
function cookSessionGo_(delta) {
  if (!cookSession || cookSession.items.length < 2 || _cookStage) return;
  const stage = cookBuildStage_(delta > 0 ? 1 : -1);
  if (!stage) return;
  _cookStage = stage;
  _cookSwipeAt = Date.now();
  requestAnimationFrame(() => requestAnimationFrame(() => cookFinishStage_(stage, true)));
}
function cookSessionPrev() { cookSessionGo_(-1); }
function cookSessionNext() { cookSessionGo_(1); }

// Barre de navigation de session (flèches + « n / total ») : visible
// uniquement pendant une session de repas, resynchronisée à chaque
// rendu du panneau (elle vit dans l'en-tête de l'overlay, hors
// #cookBody, donc hors du HTML reconstruit à chaque page).
function syncCookNav_() {
  const nav = $('cookNav');
  if (!nav) return;
  if (!cookSession || !cookState) { nav.style.display = 'none'; return; }
  // #131 : repas à une seule recette — aucune navigation, pas de barre.
  if (cookSession.items.length < 2) { nav.style.display = 'none'; return; }
  nav.style.display = '';
  const pos = $('cookNavPos');
  if (pos) pos.textContent = `${cookSession.idx + 1} / ${cookSession.items.length}`;
  // #131 : la navigation reboucle — les flèches ne sont jamais
  // désactivées aux extrémités.
  const prev = $('cookNavPrev'), next = $('cookNavNext');
  if (prev) prev.disabled = false;
  if (next) next.disabled = false;
}

// ---------- #131 : bouton « agrandir » du panneau de cuisine ----------
// À côté de la croix de fermeture, dans l'en-tête commun aux trois
// cuisines (recette seule, session de repas, bloc d'événement).
// Correction de conception du 31/12 (retour de Ludovic, photo de son
// iPad installé à l'appui) : la première version passait par l'API
// Fullscreen sur #cookOverlay — mauvais niveau : c'est la POP-UP
// affichée qui doit s'afficher en plus grand, pas l'application ;
// et sur l'iPad en mode installé, l'API n'est même pas disponible,
// donc le bouton restait absent là où il était voulu.
// Le bouton bascule donc la feuille du panneau en PLEIN CADRE :
// classe .cook-max sur #cookOverlay, la feuille occupe tout le
// viewport (pleine largeur et pleine hauteur, sans marges ni coins
// arrondis, zones de sécurité respectées par le CSS). Bascule
// d'affichage purement interne à l'app : le bouton est visible et
// fonctionne partout — installée ou non, iPad, Android, Safari
// iPhone — SAUF sous 640 px de large, où la feuille est déjà plein
// cadre par défaut et où on ne peut donc pas agrandir plus : il y
// est masqué par le CSS (@media(max-width:639px), condition inverse
// exacte de celle de la feuille ; 3e correction du 31/12, demande
// de Ludovic). Un second toucher ramène la feuille à sa taille
// normale ; la fermeture du panneau réinitialise l'état (prochaine
// ouverture en feuille normale). Session, page en cours, cochages,
// proportion des deux zones et swipe ne sont pas touchés.
const COOK_EXPAND_SVG_ = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/></svg>';
const COOK_REDUCE_SVG_ = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v4a1 1 0 0 1-1 1H4M20 9h-4a1 1 0 0 1-1-1V4M15 20v-4a1 1 0 0 1 1-1h4M4 15h4a1 1 0 0 1 1 1v4"/></svg>';
let _cookMaxState = null;

function cookPanelMaximized_() {
  const ov = $('cookOverlay');
  return !!(ov && ov.classList.contains('cook-max'));
}

function syncCookMaxBtn_() {
  const btn = $('cookMaxBtn');
  if (!btn) return;
  const max = cookPanelMaximized_();
  if (_cookMaxState !== max) {
    _cookMaxState = max;
    btn.innerHTML = max ? COOK_REDUCE_SVG_ : COOK_EXPAND_SVG_;
    btn.setAttribute('aria-label', max ? 'Réduire le panneau' : 'Agrandir le panneau');
    btn.title = max ? 'Réduire le panneau' : 'Agrandir le panneau';
  }
}

function toggleCookMaximize() {
  const ov = $('cookOverlay');
  if (!ov) return;
  ov.classList.toggle('cook-max');
  syncCookMaxBtn_();
  applyCookSplit_(); // la proportion des deux zones se réapplique à la nouvelle hauteur du panneau
}

function toggleCookIng(ingId) {
  if (!cookState) return;
  if (Date.now() - _cookSwipeAt < 400) return; // le « clic » qui conclut un glissement de navigation de session
  if (cookState.ings[ingId]) delete cookState.ings[ingId];
  else cookState.ings[ingId] = true;
  saveCookState_();
  renderCook();
}

function toggleCookStep(idx) {
  if (!cookState) return;
  if (Date.now() - _cookSwipeAt < 400) return; // idem toggleCookIng
  if (cookState.steps[idx]) delete cookState.steps[idx];
  else cookState.steps[idx] = true;
  saveCookState_();
  renderCook();
}

function resetCook() {
  if (!cookState) return;
  cookState.ings = {};
  cookState.steps = {};
  saveCookState_();
  renderCook();
}

function cookStepPersons(d) {
  if (!cookState) return;
  if (cookState.blocKey) {
    // Bloc d'événement : le nombre de personnes du mode cuisson est un
    // simple facteur d'échelle local (les quantités du bloc ne sont pas
    // réécrites).
    const b = resolveBlockKey_(cookState.blocKey);
    if (!b) return;
    const cur = cookState.persOverride || (Number(b.personnes) || planPers_());
    cookState.persOverride = Math.max(1, Math.min(99, cur + d));
    if (cookSession && cookSession.kind === 'event' && cookSession.items[cookSession.idx]) {
      cookSession.items[cookSession.idx].persOverride = cookState.persOverride;
    }
    renderCook();
    return;
  }
  const r = DATA.recettes.find((x) => x.id === cookState.rid);
  if (!r) return;
  if (cookState.persOverride) {
    cookState.persOverride = Math.max(1, Math.min(99, cookState.persOverride + d));
    renderCook();
    return;
  }
  setPersons(r.id, personsOf(r) + d);
}

// HTML complet d'UNE page de cuisine de recette (les deux zones,
// ingrédients + préparation) pour un état de cochage et un nombre de
// personnes donnés. Utilisé pour la page courante (renderCook) et,
// en session de repas, pour rendre la page VOISINE révélée pendant
// un glissement progressif (#131) — sans toucher à cookState.
function cookPageHtml_(r, state, pers) {
  const ings = ingsOf(r.id);
  const ingsHtml = ings.length
    ? ings.map((ing) => {
      const done = !!state.ings[ing.id];
      const q = cookIngQty_(r, ing, pers);
      const unitStr = ing.unit ? ' ' + esc(ing.unit) : '';
      return `<button type="button" class="cook-ing${done ? ' done' : ''}" onclick="toggleCookIng('${jsStr(ing.id)}')"><span class="cook-check">${done ? '✓' : ''}</span><span class="cook-ing-name">${esc(ing.name)}</span><span class="cook-ing-qty">${fmtQty(q)}${unitStr}</span></button>`;
    }).join('')
    : '<div class="cook-empty">Aucun ingrédient.</div>';
  const blocks = etapesBlocks(r.etapes);
  const stepTotal = blocks.filter((b) => !b.title).length;
  let firstOpenStep = -1;
  { let k = -1; for (const b of blocks) { if (b.title) continue; k += 1; if (!state.steps[k]) { firstOpenStep = k; break; } } }
  let stepIdx = -1;
  const stepsHtml = stepTotal
    ? blocks.map((b) => {
      if (b.title) return `<div class="cook-section">${b.html}</div>`;
      stepIdx += 1;
      const done = !!state.steps[stepIdx];
      const cls = `cook-step${done ? ' done' : ''}${stepIdx === firstOpenStep ? ' current' : ''}`;
      return `<div class="${cls}" onclick="toggleCookStep(${stepIdx})"><span class="cook-step-num">${done ? '✓' : stepIdx + 1}</span><div class="cook-step-body">${b.html}</div></div>`;
    }).join('')
    : '<div class="cook-empty">Aucune étape — ajoutez le déroulement depuis la fiche recette.</div>';
  return cookBodyHtml_(ingsHtml, stepsHtml, pers);
}

function renderCook() {
  const box = $('cookBody');
  if (!box || !cookState) return;
  if (cookState.blocKey) { renderCookBlock_(); return; }
  cookAbortStage_(); // un re-rendu remplace le contenu : toute scène de glissement en cours est abandonnée
  const r = DATA.recettes.find((x) => x.id === cookState.rid);
  if (!r) { closeCook(); return; }
  const pers = cookState.persOverride || personsOf(r);
  const title = $('cookTitle');
  if (title) title.textContent = r.recette;
  const persEl = $('cookPers');
  if (persEl) persEl.textContent = String(pers);
  const prevScroll = cookScrollState_();
  box.innerHTML = cookPageHtml_(r, cookState, pers);
  syncCookPhoto_(recettePrimaryPhoto_(r, 'full'), recetteAllPhotoUrls_(r, 'full'), r.recette || '');
  finishCookRender_(prevScroll);
  syncCookNav_();
}

// Mode cuisson d'un bloc recette d'événement (4e série) : mêmes
// composants que le mode cuisson du catalogue (ingrédients cochables,
// étapes numérotées, écran allumé), mais les données sont celles de la
// COPIE de l'événement — quantités mises à l'échelle du nombre de
// personnes choisi, sans rien écrire dans le bloc ni dans la recette
// d'origine.
function openCookEventMeal(jour, repas, startBlockKey) {
  const j = jour || '';
  const blocks = blocksForSlot(j, repas).filter((b) => !b.pseudo);
  if (!blocks.length) return;
  const mealId = evMealKey_(j, repas);
  cookSession = {
    kind: 'event',
    mealId,
    jour: j,
    repas,
    items: blocks.map((b) => ({
      blocKey: blockKey_(b),
      blocId: b.id,
      persOverride: null,
    })),
    idx: 0,
  };
  const explicitIdx = startBlockKey
    ? cookSession.items.findIndex((it) => it.blocKey === startBlockKey)
    : -1;
  if (explicitIdx >= 0) {
    cookSession.idx = explicitIdx;
  } else {
    try {
      const raw = localStorage.getItem('cook-ev-session:' + mealId);
      if (raw) {
        const s = JSON.parse(raw);
        const byKey = s && s.blocKey ? cookSession.items.findIndex((it) => it.blocKey === s.blocKey) : -1;
        if (byKey >= 0) cookSession.idx = byKey;
        else if (s && Number.isInteger(s.idx)) cookSession.idx = Math.max(0, Math.min(cookSession.items.length - 1, s.idx));
      }
    } catch (_) { /* stockage indisponible : première recette */ }
  }
  cookWakeWasDesired = wakeLockDesired;
  wakeLockDesired = true;
  acquireWakeLock(true);
  const ov = $('cookOverlay');
  if (ov) ov.style.display = 'flex';
  syncCookMaxBtn_();
  cookShowSessionPage_();
}

function openCookBlock(key) {
  const b = resolveBlockKey_(key);
  if (!b || b.pseudo) return;
  const bKey = blockKey_(b);
  if (blocksForSlot(b.jour || '', b.repas).some((x) => !x.pseudo && blockKey_(x) === bKey)) {
    openCookEventMeal(b.jour || '', b.repas, bKey);
    return;
  }
  cookSession = null; // repli bloc isolé hors créneau actif
  cookState = loadCookState_('bloc:' + key);
  cookState.blocKey = key;
  cookState.persOverride = null;
  cookWakeWasDesired = wakeLockDesired;
  wakeLockDesired = true;
  acquireWakeLock(true);
  const ov = $('cookOverlay');
  if (ov) ov.style.display = 'flex';
  syncCookMaxBtn_();
  renderCook();
}

function cookBlockPageHtml_(blk, state, pers) {
  const base = Number(blk.personnes) || planPers_();
  const ratio = base > 0 ? pers / base : 1;
  const items = blockItems_(blk, slotItemsOf_(blk.jour || '', blk.repas));
  const ingsHtml = items.length
    ? items.map((it) => {
      const done = !!state.ings[it.id];
      let qtyStr = '';
      if (typeof it.qteNombre === 'number') qtyStr = `${fmtQty(it.qteNombre * ratio)}${it.qteUnite ? ' ' + esc(it.qteUnite) : ''}`;
      else if (it.commentaire) qtyStr = esc(it.commentaire);
      else if (Number(it.quantite)) qtyStr = String(Math.max(0, Math.round(it.quantite * ratio)));
      return `<button type="button" class="cook-ing${done ? ' done' : ''}" onclick="toggleCookIng('${jsStr(it.id)}')"><span class="cook-check">${done ? '✓' : ''}</span><span class="cook-ing-name">${esc(it.name)}</span><span class="cook-ing-qty">${qtyStr}</span></button>`;
    }).join('')
    : '<div class="cook-empty">Aucun ingrédient.</div>';
  const blocks = etapesBlocks(blk.preparation || '');
  const stepTotal = blocks.filter((sb) => !sb.title).length;
  let firstOpenStep = -1;
  { let k = -1; for (const sb of blocks) { if (sb.title) continue; k += 1; if (!state.steps[k]) { firstOpenStep = k; break; } } }
  let stepIdx = -1;
  const stepsHtml = stepTotal
    ? blocks.map((sb) => {
      if (sb.title) return `<div class="cook-section">${sb.html}</div>`;
      stepIdx += 1;
      const done = !!state.steps[stepIdx];
      const cls = `cook-step${done ? ' done' : ''}${stepIdx === firstOpenStep ? ' current' : ''}`;
      return `<div class="${cls}" onclick="toggleCookStep(${stepIdx})"><span class="cook-step-num">${done ? '✓' : stepIdx + 1}</span><div class="cook-step-body">${sb.html}</div></div>`;
    }).join('')
    : '<div class="cook-empty">Aucune étape — ajoutez la préparation depuis la fiche du bloc.</div>';
  return cookBodyHtml_(ingsHtml, stepsHtml, pers);
}

function renderCookBlock_() {
  const box = $('cookBody');
  if (!box || !cookState) return;
  cookAbortStage_();
  const blk = resolveBlockKey_(cookState.blocKey);
  if (!blk || blk.pseudo) { closeCook(); return; }
  const base = Number(blk.personnes) || planPers_();
  const pers = cookState.persOverride || base;
  const title = $('cookTitle');
  if (title) title.textContent = blk.titre || blk.categorie || 'Bloc recette';
  const persEl = $('cookPers');
  if (persEl) persEl.textContent = String(pers);
  const prevScroll = cookScrollState_();
  box.innerHTML = cookBlockPageHtml_(blk, cookState, pers);
  const linked = blk.recetteId ? DATA.recettes.find((x) => x.id === blk.recetteId) : null;
  const blkPhotoUrl = (linked && recettePrimaryPhoto_(linked, 'full'))
    || (typeof blk.inheritedPhotoUrl === 'string' && /^(\/api\/media\/|https:\/\/)/.test(blk.inheritedPhotoUrl) ? blk.inheritedPhotoUrl : '');
  const blkPhotoUrls = (linked && Array.isArray(linked.photos) && linked.photos.length)
    ? recetteAllPhotoUrls_(linked, 'full')
    : (blkPhotoUrl ? [blkPhotoUrl] : []);
  syncCookPhoto_(blkPhotoUrl, blkPhotoUrls, blk.titre || '');
  finishCookRender_(prevScroll);
  syncCookNav_();
}

// Rendu du déroulement pour la fiche recette : les titres de section sont
// affichés tels quels (non numérotés), les étapes sont numérotées dès qu'il
// y en a plusieurs.
function renderEtapesHtml(text) {
  const blocks = etapesBlocks(text);
  if (!blocks.length) return '';
  const nbSteps = blocks.filter((b) => !b.title).length;
  let n = 0;
  return `<div class="prep-flow">${blocks.map((b) => {
    if (b.title) return `<div class="prep-section">${b.html}</div>`;
    n += 1;
    if (nbSteps <= 1) return `<div class="prep-plain">${b.html}</div>`;
    return `<div class="prep-step"><span class="prep-step-num">${n}</span><div class="prep-step-body">${b.html}</div></div>`;
  }).join('')}</div>`;
}

// ---------- #111 : éditeur visuel (WYSIWYG) du déroulement ----------
// Bascule entre le textarea (source lue à l'enregistrement) et un éditeur
// contenteditable muni d'une barre d'outils (Section, Gras, Italique, Liste).
// Rien n'est converti tant que le mode visuel n'est pas activé ; à la
// désactivation et avant chaque enregistrement, le HTML de l'éditeur est
// recopié dans le textarea. Dans l'éditeur, « Entrée » crée un nouveau
// paragraphe, donc une nouvelle étape ; « Section » crée un titre <h4>.
const etapesEditors_ = {}; // textareaId -> { ta, rich, toolbar, btn, active }

function etapesTextToRich_(text) {
  const t = String(text || '').trim();
  if (!t) return '<p><br></p>';
  // Passe par etapesBlocks pour les deux cas (texte et HTML) : chaque étape
  // devient un vrai paragraphe de l'éditeur, chaque titre reste un <h4>.
  return etapesBlocks(t).map((b) => {
    if (b.title) return b.html;
    if (/^<(ul|ol|p)[ >]/i.test(b.html)) return b.html;
    return `<p>${b.html}</p>`;
  }).join('');
}

function etapesRichToStored_(rich) {
  const parts = [];
  let buf = '';
  const flush = () => { const s = buf.trim(); if (s) parts.push(`<p>${s}</p>`); buf = ''; };
  rich.childNodes.forEach((ch) => {
    if (ch.nodeType === 3) {
      String(ch.textContent).split('\n').forEach((part, i) => {
        if (i > 0) flush();
        if (part) buf += esc(part);
      });
      return;
    }
    if (ch.nodeType !== 1) return;
    if (['H3', 'H4', 'P', 'UL', 'OL', 'DIV'].includes(ch.tagName)) { flush(); parts.push(ch.outerHTML); }
    else if (ch.tagName === 'BR') { flush(); }
    else { buf += ch.outerHTML; }
  });
  flush();
  return parts.join('\n').slice(0, 10000);
}

function initEtapesEditor(textareaId) {
  const ta = $(textareaId);
  if (!ta || ta.dataset.wysiwygInit) return;
  ta.dataset.wysiwygInit = '1';
  const anchor = ta.closest('label') || ta;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'etapes-toggle';
  btn.textContent = '✏️ Éditeur visuel';
  btn.addEventListener('click', () => toggleEtapesEditor(textareaId));
  const toolbar = document.createElement('div');
  toolbar.className = 'etapes-toolbar';
  toolbar.style.display = 'none';
  toolbar.innerHTML =
    '<button type="button" data-cmd="h4" title="Mettre en section ; retoucher pour revenir en texte normal">Section</button>' +
    '<button type="button" data-cmd="bold"><strong>Gras</strong></button>' +
    '<button type="button" data-cmd="italic"><em>Italique</em></button>' +
    '<button type="button" data-cmd="list">Liste</button>' +
    '<span class="etapes-toolbar-hint">Entrée = nouvelle étape</span>';
  toolbar.querySelectorAll('button').forEach((b) => {
    b.addEventListener('mousedown', (ev) => { ev.preventDefault(); etapesCmd(textareaId, b.dataset.cmd); });
  });
  const rich = document.createElement('div');
  rich.className = 'etapes-rich recette-prep-body';
  rich.contentEditable = 'true';
  rich.style.display = 'none';
  anchor.insertAdjacentElement('afterend', rich);
  anchor.insertAdjacentElement('afterend', toolbar);
  anchor.insertAdjacentElement('afterend', btn);
  etapesEditors_[textareaId] = { ta, rich, toolbar, btn, active: false };
}

function toggleEtapesEditor(textareaId) {
  const ed = etapesEditors_[textareaId];
  if (!ed) return;
  if (!ed.active) {
    ed.rich.innerHTML = etapesTextToRich_(ed.ta.value);
    ed.ta.style.display = 'none';
    ed.toolbar.style.display = '';
    ed.rich.style.display = '';
    ed.btn.textContent = '⌨️ Mode texte (balises)';
    ed.active = true;
    ed.rich.focus();
  } else {
    syncEtapesEditor(textareaId);
    ed.ta.style.display = '';
    ed.toolbar.style.display = 'none';
    ed.rich.style.display = 'none';
    ed.btn.textContent = '✏️ Éditeur visuel';
    ed.active = false;
    ed.ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  syncEtapesEditingChrome_();
}

function syncEtapesEditor(textareaId) {
  const ed = etapesEditors_[textareaId];
  if (ed && ed.active) ed.ta.value = etapesRichToStored_(ed.rich);
}

// #129 (point 2) : barre d'onglets du bas pendant l'édition des étapes.
// Sur mobile, .tabs est FIXE en bas de l'écran ; le chrome dynamique
// d'iOS (barre d'outils du navigateur qui se masque/affiche selon le
// sens du défilement, clavier qui s'ouvre) fait flotter les éléments
// fixes et la barre se retrouve DEVANT la zone d'édition — les fiches
// recette et bloc vivent dans le flux de la page, pas dans une popup.
// Pendant une session d'édition des étapes (fiche recette ou fiche
// bloc, mode texte ou visuel), on masque donc complètement la barre
// (classe « etapes-editing » sur <body>, CSS dans le bloc mobile) et on
// rend son espace aux contenus (--bottom-nav-h à 0). Hors édition, la
// barre garde son comportement actuel. Un éditeur visuel ne compte que
// si son textarea est encore dans le document (après fermeture d'une
// fiche, le registre garde une entrée périmée dont le DOM a disparu).
function syncEtapesEditingChrome_() {
  const visual = Object.values(etapesEditors_).some((e) => e.active && document.contains(e.ta));
  const on = visual || ficheEtapesEditing || recetteEditing;
  document.body.classList.toggle('etapes-editing', !!on);
}

// Bloc de niveau supérieur contenant le caret dans l'éditeur visuel
function etapesBlockAtCaret_(rich) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  let n = sel.anchorNode;
  while (n && n !== rich) {
    if (n.nodeType === 1 && ['H3', 'H4', 'P', 'LI', 'DIV'].includes(n.tagName)) return n;
    n = n.parentNode;
  }
  return null;
}

function etapesCmd(textareaId, cmd) {
  const ed = etapesEditors_[textareaId];
  if (!ed || !ed.active) return;
  ed.rich.focus();
  if (cmd === 'h4') {
    const block = etapesBlockAtCaret_(ed.rich);
    const isSection = !!block && (block.tagName === 'H4' || block.tagName === 'H3');
    document.execCommand('formatBlock', false, isSection ? 'P' : 'H4');
  }
  else if (cmd === 'bold') document.execCommand('bold', false, null);
  else if (cmd === 'italic') document.execCommand('italic', false, null);
  else if (cmd === 'list') document.execCommand('insertUnorderedList', false, null);
}

// ---------- #137 : nouvelle fiche recette unifiée, swipe calendrier & édition 2 onglets ----------
const CHEF_HAT_SVG_ = '<svg class="chef-ic" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 13.87A4 4 0 0 1 7.41 6a5.11 5.11 0 0 1 1.05-1.54 5 5 0 0 1 7.08 0A5.11 5.11 0 0 1 16.59 6 4 4 0 0 1 18 13.87V21H6Z"/><line x1="6" y1="17" x2="18" y2="17"/></svg>';
let recetteCatMenuOpen = false;
let ficheFieldEdit = '';
let ficheEtapesEditing = false;
let ficheEtapesDraft = null;
let ficheEtapesForId = '';

// État fiche #137
let ficheSelectedPlacementId = null;
let ficheAnchorPastPlacementId = null;
let fichePreviewOpen = false;
let ficheSession = null; // { items: [placementId...], idx }
let _ficheStage = null;
let _ficheSwipeAt = 0;
let _ficheRenderDeferred = false;

// État édition 2 onglets #137
let recetteEditing = false;
let recetteEditTab = 'ings'; // 'ings' | 'prep'
let recetteEditDraft = null;
let recetteEditDirty = false;
let recetteEditRecalcMode = 'recalc'; // 'recalc' | 'keep'
let prepColorMenuOpen = false;
let editPrepFabOpen = false;
let _prepDraftSeq = 1;
let _lastPrepFocusId = null;
let _prepSavedRange = null;

function etapesToStructured_(text) {
  const blocks = etapesBlocks(text);
  return blocks.map((b) => {
    if (b.title) {
      return { id: 'ps-' + (_prepDraftSeq++), type: 'section', text: stripTags_(b.html) };
    }
    let inner = String(b.html || '');
    const m = inner.match(/^<p>([\s\S]*)<\/p>$/i);
    if (m) inner = m[1];
    return { id: 'ps-' + (_prepDraftSeq++), type: 'step', html: sanitizeEtapesHtml(inner) };
  });
}

function structuredToEtapes_(items) {
  if (!Array.isArray(items) || !items.length) return '';
  const parts = [];
  items.forEach((it) => {
    if (!it) return;
    if (it.type === 'section') {
      const t = String(it.text || '').trim();
      if (t) parts.push(`<h4>${esc(t)}</h4>`);
    } else {
      const h = sanitizeEtapesHtml(it.html || '').trim();
      if (stripTags_(h)) parts.push(`<p>${h}</p>`);
    }
  });
  return parts.join('\n').slice(0, 10000);
}

function cookFromFiche() {
  const r = DATA.recettes.find((x) => x.id === openRecetteId);
  if (!r) return;
  const nextP = nextFuturePlacementForRecette_(r.id);
  if (nextP) openCookMeal(nextP.repasId, nextP.id);
  else openCook(r.id);
}

function ficheSessionItems_() {
  const today = todayIso_();
  const dates = [...new Set(DATA.planningPlacements.filter((p) => p.date >= today).map((p) => p.date))].sort();
  const out = [];
  dates.forEach((iso) => {
    planMealsOfDay(iso).forEach((m) => {
      planVisiblePlacements_(m.id, iso, today).forEach((p) => {
        if (DATA.recettes.some((r) => r.id === p.recetteId)) out.push(p.id);
      });
    });
  });
  return out;
}

function fichePlacementsForRecette_(recetteId, selectedId) {
  const today = todayIso_();
  const mealById = {};
  DATA.planningMeals.forEach((m) => { mealById[m.id] = m; });
  const future = DATA.planningPlacements
    .filter((p) => p.recetteId === recetteId && p.date >= today)
    .sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      const ma = mealById[a.repasId], mb = mealById[b.repasId];
      const ta = ma ? MEAL_TYPES.indexOf(ma.type) : 99;
      const tb = mb ? MEAL_TYPES.indexOf(mb.type) : 99;
      if (ta !== tb) return ta - tb;
      return (Number(a.ordre) || 0) - (Number(b.ordre) || 0);
    });
  const pastExtras = [];
  [selectedId, ficheAnchorPastPlacementId].forEach((pid) => {
    if (!pid || pastExtras.some((x) => x.id === pid)) return;
    const found = DATA.planningPlacements.find((p) => p.id === pid && p.recetteId === recetteId);
    if (found && found.date < today) pastExtras.push(found);
  });
  return pastExtras.length ? [...pastExtras, ...future] : future;
}

function fichePageHtml_(r, selPlId) {
  const today = todayIso_();
  const mealById = {};
  DATA.planningMeals.forEach((m) => { mealById[m.id] = m; });
  const placements = fichePlacementsForRecette_(r.id, selPlId);
  const activePl = placements.length
    ? (placements.find((p) => p.id === selPlId) || placements[0])
    : null;
  const activeTarget = activePl || r;
  const activeIsPl = !!activePl;
  const activePers = activePl ? activePl.personnes : personsOf(r);

  const nextCookP = nextFuturePlacementForRecette_(r.id);
  const cookPers = nextCookP ? nextCookP.personnes : personsOf(r);
  const cookTitle = nextCookP
    ? `Cuisiner pour la prochaine date (${fmtRecetteDate(nextCookP.date)}, ${cookPers} pers.)`
    : `Cuisiner pour ${cookPers} personne(s)`;

  const headHtml =
    `<div class="fiche-head">` +
      `<button type="button" class="back" title="Retour" aria-label="Retour" onclick="closeRecette()">‹</button>` +
      `<div class="fiche-head-actions">` +
        `<button type="button" class="fiche-edit-btn" onclick="openRecetteEdit()" aria-label="Éditer la recette">✎ Éditer</button>` +
        `<button type="button" class="fiche-cook-btn" title="${esc(cookTitle)}" onclick="cookFromFiche()">${CHEF_HAT_SVG_}<span>Cuisiner</span><span class="fiche-cook-pers">${cookPers}</span></button>` +
      `</div>` +
    `</div>`;

  const subbarHtml =
    `<div class="fiche-title-block">` +
      `<div class="fiche-title-row"><span class="fiche-title-icon">${iconRecette(r)}</span><h1 class="fiche-title-text">${esc(r.recette)}</h1></div>` +
      `<div class="fiche-title-meta">` +
        (r.occasion && r.occasion.trim() ? `<span class="rmeta-badge">✨ ${esc(r.occasion.trim())}</span>` : '') +
        `<span class="fiche-sec-hint">Base : ${personsOf(r)} pers.</span>` +
      `</div>` +
    `</div>`;

  const addDateBtnHtml = `<button type="button" class="rmeta-badge btnlike fiche-add-date-btn" title="Placer cette recette dans le semainier" onclick="openPlanAddFromFiche()">📅 ＋ Ajouter une date</button>`;

  let datesHtml = '';
  if (placements.length) {
    datesHtml =
      `<div class="fiche-dates-sec">` +
        `<div class="fiche-sec-head"><div class="fiche-sec-head-left"><span class="fiche-sec-label">Dates prévues (${placements.length})</span>${placements.length > 1 ? '<span class="fiche-sec-hint">Touchez une ligne</span>' : ''}</div>${addDateBtnHtml}</div>` +
        `<div class="fiche-date-list">` +
          placements.map((p) => {
            const mt = mealById[p.repasId];
            const isSel = activePl && p.id === activePl.id;
            const isPast = p.date < today;
            return `<div class="fiche-date-card${isSel ? ' selected' : ''}" onclick="selectFichePlacement('${jsStr(p.id)}',event)">` +
              basketBtnHtml_(p.aAcheter, `event.stopPropagation();toggleFicheDateBuy('${jsStr(p.id)}',${!p.aAcheter})`, p.aAcheter ? 'Retirer du panier' : 'Prévoir dans les courses') +
              `<div class="fiche-date-main">` +
                `<div class="fiche-date-title-row">` +
                  `<span class="fiche-date-title">🗓️ ${esc(fmtRecetteDate(p.date))}${mt ? ' · ' + (MEAL_ICONS[mt.type] || '') + ' ' + esc(mt.type) : ''}</span>` +
                  (isPast ? `<span class="fiche-past-badge">Passée</span>` : '') +
                  (isSel && placements.length > 1 ? `<span class="fiche-active-badge">active</span>` : '') +
                `</div>` +
                `<div class="fiche-date-pers-row">` +
                  `<span class="fiche-date-pers"><span aria-label="Personnes">👥</span><button type="button" aria-label="Moins de personnes" onclick="stepPlacementPers('${jsStr(p.id)}',-1)">−</button><span class="n">${p.personnes}</span><button type="button" aria-label="Plus de personnes" onclick="stepPlacementPers('${jsStr(p.id)}',1)">+</button></span>` +
                  `<span class="fiche-buy-state${p.aAcheter ? '' : ' off'}">${p.aAcheter ? 'Au panier' : 'Hors panier'}</span>` +
                `</div>` +
              `</div>` +
              `<div class="fiche-date-actions">` +
                `<button type="button" class="mini-iconbtn" title="Déplacer" aria-label="Déplacer" onclick="openPlanMove('${jsStr(p.id)}')">⇄</button>` +
                `<button type="button" class="mini-iconbtn planctx-del" data-del="p${esc(p.id)}" title="Retirer du semainier" aria-label="Retirer du semainier" onclick="askDeletePlacement('${jsStr(p.id)}')">🗑</button>` +
              `</div>` +
            `</div>`;
          }).join('') +
        `</div>` +
      `</div>`;
  } else {
    datesHtml =
      `<div class="fiche-dates-sec">` +
        `<div class="fiche-sec-head"><span class="fiche-sec-label">Dates prévues</span>${addDateBtnHtml}</div>` +
        `<div class="fiche-date-card${r.aAcheter ? ' selected' : ''}">` +
          basketBtnHtml_(r.aAcheter, `toggleRecette('${jsStr(r.id)}',${!r.aAcheter})`, r.aAcheter ? 'Retirer du panier' : 'Acheter cette recette hors calendrier') +
          `<div class="fiche-date-main">` +
            `<div class="fiche-date-title">Aucune date prévue</div>` +
            `<div class="fiche-empty-note">Coche le caddie pour acheter cette recette hors calendrier.</div>` +
            `<div class="fiche-date-pers-row">` +
              `<span class="fiche-date-pers"><span aria-label="Personnes">👥</span><button type="button" aria-label="Moins de personnes" onclick="setPersons('${jsStr(r.id)}',${personsOf(r) - 1})">−</button><span class="n">${personsOf(r)}</span><button type="button" aria-label="Plus de personnes" onclick="setPersons('${jsStr(r.id)}',${personsOf(r) + 1})">+</button></span>` +
              `<span class="fiche-buy-state${r.aAcheter ? '' : ' off'}">${r.aAcheter ? 'Au panier' : 'Hors panier'}</span>` +
            `</div>` +
          `</div>` +
        `</div>` +
      `</div>`;
  }

  // Zone Ingrédients à acheter (en-tête toujours visible pour éviter le saut de mise en page)
  const ings = ingsOf(r.id);
  const subLabel = activePl
    ? `Pour le ${fmtRecetteDate(activePl.date)} (${activePers} pers.)`
    : `Hors calendrier (${activePers} pers.)`;
  let buyHtml = '';
  if (activeTarget.aAcheter) {
    const excl = Array.isArray(activeTarget.ingredientsExclus) ? activeTarget.ingredientsExclus : [];
    const aj = (activeTarget.ingredientsAjustes && typeof activeTarget.ingredientsAjustes === 'object') ? activeTarget.ingredientsAjustes : {};
    const nSel = ings.filter((i) => !excl.includes(i.id)).length;
    const rows = ings.length
      ? ings.map((ing) => {
          const inc = !excl.includes(ing.id);
          const hasAj = Object.prototype.hasOwnProperty.call(aj, ing.id) && typeof aj[ing.id] === 'number' && Number.isFinite(aj[ing.id]) && aj[ing.id] >= 0 && aj[ing.id] <= 1000000;
          const q = activeIsPl ? planIngQty_(activePl, ing) : recetteBuyIngQty_(r, ing);
          const step = Number(ing.base) > 0 ? Number(ing.base) : 1;
          const atFloor = q <= step + 1e-9;
          const unitStr = ing.unit ? ' ' + esc(ing.unit) : '';
          const topChip = !inc
            ? `<span class="ingchip excl">exclu</span>`
            : !hasAj
              ? `<span class="ingchip follow">×${activePers}</span>`
              : '';
          const adjHtml = inc && hasAj
            ? `<span class="plan-ings-adj"><span class="ingchip adj">ajusté</span><button type="button" class="plan-ing-reset" title="Revenir à la quantité calculée" aria-label="Revenir à la quantité calculée" onclick="resyncFicheBuyIng('${jsStr(ing.id)}')">↺</button></span>`
            : '';
          const dis = inc ? '' : ' disabled';
          const disMinus = (inc && !atFloor) ? '' : ' disabled';
          return `<div class="fiche-buy-row">` +
            basketBtnHtml_(inc, `toggleFicheBuyIng('${jsStr(ing.id)}',${!inc})`, inc ? 'Retirer des courses' : 'Ajouter aux courses', true) +
            `<div class="ingline${inc ? '' : ' excluded'}">` +
              `<div class="ing-row-top">` +
                `<div class="iname"><div class="inametxt">${esc(ing.name)}</div><div class="isub">${fmtQty(ing.base)}${unitStr} / pers. · ${esc(ing.rayon)}</div></div>` +
                `<div class="ing-row-badges">${topChip}</div>` +
              `</div>` +
              `<div class="ing-row-bottom">` +
                `<span class="istep"><button type="button" aria-label="Diminuer" onclick="stepFicheBuyIng('${jsStr(ing.id)}',-1)"${disMinus}>−</button><span class="iqty">${fmtQty(q)}${unitStr}</span><button type="button" aria-label="Augmenter" onclick="stepFicheBuyIng('${jsStr(ing.id)}',1)"${dis}>+</button></span>` +
                adjHtml +
              `</div>` +
            `</div>` +
          `</div>`;
        }).join('')
      : `<div class="count" style="padding:6px 2px">Aucun ingrédient dans cette recette.</div>`;
    buyHtml =
      `<div class="fiche-buy-sec">` +
        `<div class="fiche-buy-head">` +
          `<div><div class="fiche-sec-label green">Ingrédients à acheter${ings.length ? ` · ${nSel}/${ings.length}` : ''}</div><div class="fiche-buy-sub">${esc(subLabel)}</div></div>` +
          (ings.length ? `<div class="fiche-buy-allbtns"><button type="button" class="chip" onclick="setAllFicheBuyIngs(true)">Tout</button><button type="button" class="chip" onclick="setAllFicheBuyIngs(false)">Aucun</button></div>` : '') +
        `</div>` +
        (ings.length && nSel === 0 ? `<div class="plan-ings-none">Rien à acheter pour cette recette</div>` : '') +
        rows +
      `</div>`;
  } else {
    buyHtml =
      `<div class="fiche-buy-sec">` +
        `<div class="fiche-buy-head">` +
          `<div><div class="fiche-sec-label">Ingrédients à acheter</div><div class="fiche-buy-sub">${esc(subLabel)}</div></div>` +
        `</div>` +
        `<div class="fiche-not-in-cart">` +
          `<strong>${activePl ? `Non prévue aux courses pour le ${esc(fmtRecetteDate(activePl.date))}` : 'Recette non prévue aux courses'}</strong><br>` +
          `Coche le caddie 🛒 ci-dessus pour choisir les ingrédients à acheter.` +
        `</div>` +
      `</div>`;
  }

  // Aperçu dépliable de la recette (ingrédients & préparation en lecture seule)
  const etapesText = (r.etapes || '').trim();
  const previewBodyHtml = fichePreviewOpen
    ? `<div class="fiche-preview-body">` +
        `<div>` +
          `<div class="fiche-sec-label">Ingrédients (${activePl ? `pour le ${esc(fmtRecetteDate(activePl.date))} · ${activePers} pers.` : `base ${personsOf(r)} pers.`})</div>` +
          (ings.length
            ? `<ul>${ings.map((i) => `<li><strong>${fmtQty((Number(i.base) || 0) * activePers)}${i.unit ? ' ' + esc(i.unit) : ''}</strong> ${esc(i.name)}</li>`).join('')}</ul>`
            : `<div class="sub">Aucun ingrédient renseigné.</div>`) +
        `</div>` +
        `<div>` +
          `<div class="fiche-sec-label" style="margin-bottom:4px">Préparation</div>` +
          (etapesText ? `<div class="recette-prep-body">${renderEtapesHtml(etapesText)}</div>` : `<div class="sub">Aucune étape renseignée.</div>`) +
        `</div>` +
      `</div>`
    : '';
  const previewHtml =
    `<div class="fiche-preview-card">` +
      `<button type="button" class="fiche-preview-toggle" onclick="toggleFichePreview()"><span>📖 Aperçu de la recette</span><span>${fichePreviewOpen ? '▾' : '▸'}</span></button>` +
      previewBodyHtml +
    `</div>`;

  const rPhotos = Array.isArray(r.photos) ? r.photos : [];
  let photoGalleryHtml = '';
  if (rPhotos.length) {
    const pIdx = Math.max(0, Math.min(rPhotos.length - 1, _fichePhotoIdxByRecId[r.id] || 0));
    const heroUrl = recettePhotoUrl_(r.id, rPhotos[pIdx].id, 'full');
    const stripHtml = rPhotos.length > 1
      ? `<div class="fiche-photo-strip">${rPhotos.map((ph, i) => `<button type="button" class="fiche-photo-thumb${i === pIdx ? ' on' : ''}" aria-label="Voir photo ${i + 1}" onclick="selectFichePhoto('${jsStr(r.id)}',${i})"><img loading="lazy" src="${esc(recettePhotoUrl_(r.id, ph.id, 'thumb'))}" alt=""></button>`).join('')}</div>`
      : '';
    photoGalleryHtml =
      `<div class="fiche-photo-gallery">` +
        `<button type="button" class="fiche-photo-hero" aria-label="Agrandir la photo" onclick="openRecetteLightbox('${jsStr(r.id)}',${pIdx})">` +
          `<img loading="lazy" src="${esc(heroUrl)}" alt="${esc(r.recette)}">` +
          (rPhotos.length > 1 ? `<span class="fiche-photo-count">${pIdx + 1} / ${rPhotos.length}</span>` : '') +
        `</button>` +
        stripHtml +
      `</div>`;
  }

  return headHtml + subbarHtml + photoGalleryHtml + datesHtml + buyHtml + previewHtml;
}

function getFicheActiveTarget_() {
  const r = DATA.recettes.find((x) => x.id === openRecetteId);
  if (!r) return null;
  const pls = fichePlacementsForRecette_(r.id, ficheSelectedPlacementId);
  if (pls.length) {
    const p = pls.find((x) => x.id === ficheSelectedPlacementId) || pls[0];
    return { kind: 'placement', doc: p, recette: r };
  }
  return { kind: 'recette', doc: r, recette: r };
}

function selectFichePlacement(placementId, ev) {
  if (ev && ev.target && ev.target.closest && ev.target.closest('button,input,select,textarea')) return;
  if (Date.now() - _ficheSwipeAt < 250) return;
  const p = DATA.planningPlacements.find((x) => x.id === placementId);
  if (!p) return;
  ficheSelectedPlacementId = p.id;
  planCtx = { recetteId: p.recetteId, placementId: p.id, pers: p.personnes };
  if (ficheSession && Array.isArray(ficheSession.items)) {
    const sIdx = ficheSession.items.indexOf(p.id);
    if (sIdx >= 0) ficheSession.idx = sIdx;
  }
  renderRecetteDetail();
}

function toggleFichePreview() {
  if (Date.now() - _ficheSwipeAt < 400) return;
  fichePreviewOpen = !fichePreviewOpen;
  renderRecetteDetail();
}

async function toggleFicheDateBuy(placementId, v) {
  if (Date.now() - _ficheSwipeAt < 400) return;
  const p = DATA.planningPlacements.find((x) => x.id === placementId);
  ficheSelectedPlacementId = placementId;
  if (p) {
    planCtx = { recetteId: p.recetteId, placementId: p.id, pers: p.personnes };
    if (ficheSession && Array.isArray(ficheSession.items)) {
      const sIdx = ficheSession.items.indexOf(p.id);
      if (sIdx >= 0) ficheSession.idx = sIdx;
    }
    const prev = p.aAcheter;
    p.aAcheter = v === true;
    renderRecetteDetail();
    const ok = await togglePlacementBuy(placementId, v);
    if (ok === false) {
      p.aAcheter = prev;
      renderRecetteDetail();
    }
  } else {
    await togglePlacementBuy(placementId, v);
  }
  if (v && p) {
    const hadSaved = (Array.isArray(p.ingredientsExclus) && p.ingredientsExclus.length > 0)
      || (p.ingredientsAjustes && Object.keys(p.ingredientsAjustes).length > 0);
    if (hadSaved) msg('Choix d’ingrédients restaurés');
  }
}

async function persistFicheTarget_(target, fields, errMsg) {
  const col = target.kind === 'placement' ? 'planningPlacements' : 'recettes';
  try {
    await updateDoc(doc(db, col, target.doc.id), { ...fields, updatedAt: serverTimestamp() });
    Object.assign(target.doc, fields);
    renderRecetteDetail();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `${col}/${target.doc.id}`);
    errorToast(errMsg);
    renderRecetteDetail();
  }
}

async function toggleFicheBuyIng(ingId, included) {
  if (Date.now() - _ficheSwipeAt < 400) return;
  const t = getFicheActiveTarget_(); if (!t) return;
  const excl = new Set(Array.isArray(t.doc.ingredientsExclus) ? t.doc.ingredientsExclus : []);
  if (included) excl.delete(ingId); else excl.add(ingId);
  await persistFicheTarget_(t, { ingredientsExclus: [...excl].slice(0, 200) }, 'Erreur : sélection des ingrédients non enregistrée.');
}

async function setAllFicheBuyIngs(included) {
  if (Date.now() - _ficheSwipeAt < 400) return;
  const t = getFicheActiveTarget_(); if (!t) return;
  const excl = included ? [] : ingsOf(t.recette.id).map((i) => i.id).slice(0, 200);
  await persistFicheTarget_(t, { ingredientsExclus: excl }, 'Erreur : sélection des ingrédients non enregistrée.');
}

async function stepFicheBuyIng(ingId, dir) {
  if (Date.now() - _ficheSwipeAt < 400) return;
  const t = getFicheActiveTarget_(); if (!t) return;
  const ing = DATA.recetteIngs.find((x) => x.id === ingId); if (!ing) return;
  const step = Number(ing.base) > 0 ? Number(ing.base) : 1;
  const cur = t.kind === 'placement' ? planIngQty_(t.doc, ing) : recetteBuyIngQty_(t.doc, ing);
  const nat = t.kind === 'placement' ? planIngNaturalQty_(t.doc, ing) : recetteIngNaturalQty_(t.doc, ing);
  let q;
  if (dir < 0) {
    if (cur <= step + 1e-9) return;
    q = Math.max(step, Math.round((cur - step) * 1000) / 1000);
  } else {
    q = Math.min(1000000, Math.round((cur + step) * 1000) / 1000);
  }
  const aj = { ...((t.doc.ingredientsAjustes && typeof t.doc.ingredientsAjustes === 'object') ? t.doc.ingredientsAjustes : {}) };
  if (Math.abs(q - nat) < 1e-9) delete aj[ing.id];
  else aj[ing.id] = q;
  await persistFicheTarget_(t, { ingredientsAjustes: aj }, 'Erreur : quantité non enregistrée.');
}

async function resyncFicheBuyIng(ingId) {
  if (Date.now() - _ficheSwipeAt < 400) return;
  const t = getFicheActiveTarget_(); if (!t) return;
  const aj = { ...((t.doc.ingredientsAjustes && typeof t.doc.ingredientsAjustes === 'object') ? t.doc.ingredientsAjustes : {}) };
  if (!Object.prototype.hasOwnProperty.call(aj, ingId)) return;
  delete aj[ingId];
  await persistFicheTarget_(t, { ingredientsAjustes: aj }, 'Erreur : quantité non enregistrée.');
}

// ---------- Carrousel swipe calendrier sur la fiche recette (#137) ----------
function ficheNeighborIdx_(dir) {
  const n = ficheSession.items.length;
  return (ficheSession.idx + dir + n) % n;
}
function ficheBuildStage_(dir) {
  const body = $('ficheSwipeBody');
  if (!body || !ficheSession || ficheSession.items.length < 2) return null;
  const nIdx = ficheNeighborIdx_(dir);
  const np = DATA.planningPlacements.find((x) => x.id === ficheSession.items[nIdx]);
  if (!np) return null;
  const nr = DATA.recettes.find((x) => x.id === np.recetteId);
  if (!nr) return null;
  const track = document.createElement('div');
  track.className = 'fiche-track';
  const cur = document.createElement('div');
  cur.className = 'fiche-page';
  while (body.firstChild) cur.appendChild(body.firstChild);
  const nei = document.createElement('div');
  nei.className = 'fiche-page';
  nei.innerHTML = fichePageHtml_(nr, np.id);
  if (dir > 0) { track.appendChild(cur); track.appendChild(nei); }
  else { track.appendChild(nei); track.appendChild(cur); }
  body.appendChild(track);
  const w = body.getBoundingClientRect().width || 320;
  const base = dir > 0 ? 0 : -w;
  track.style.transition = 'none';
  track.style.transform = `translate3d(${base}px,0,0)`;
  return { track, cur, dir, nIdx, w, base };
}
function ficheMoveStage_(stage, dx) {
  const x = Math.max(-stage.w, Math.min(0, stage.base + dx));
  stage.track.style.transition = 'none';
  stage.track.style.transform = `translate3d(${x}px,0,0)`;
}
function ficheTeardownStage_(stage) {
  const body = $('ficheSwipeBody');
  if (!body) return;
  while (stage.cur.firstChild) body.appendChild(stage.cur.firstChild);
  if (stage.track.parentNode === body) body.removeChild(stage.track);
}
function ficheFinishStage_(stage, commit) {
  const target = commit ? (stage.dir > 0 ? -stage.w : 0) : stage.base;
  let done = false;
  const end = () => {
    if (done) return; done = true;
    ficheTeardownStage_(stage);
    if (_ficheStage === stage) _ficheStage = null;
    if (commit && ficheSession) {
      ficheSession.idx = stage.nIdx;
      const np = DATA.planningPlacements.find((x) => x.id === ficheSession.items[stage.nIdx]);
      if (np) {
        openRecetteId = np.recetteId;
        ficheSelectedPlacementId = np.id;
        ficheAnchorPastPlacementId = null;
        fichePreviewOpen = false;
        planCtx = { recetteId: np.recetteId, placementId: np.id, pers: np.personnes };
        window.scrollTo(0, 0);
      }
    }
    if (commit || _ficheRenderDeferred) {
      _ficheRenderDeferred = false;
      renderRecetteDetail();
    }
  };
  stage.track.addEventListener('transitionend', end, { once: true });
  stage.track.style.transition = 'transform 0.28s cubic-bezier(.22,.61,.36,1)';
  stage.track.style.transform = `translate3d(${target}px,0,0)`;
  setTimeout(end, 340);
}
function ficheGo_(delta) {
  if (!ficheSession || ficheSession.items.length < 2 || _ficheStage || recetteEditing) return;
  const stage = ficheBuildStage_(delta > 0 ? 1 : -1);
  if (!stage) return;
  _ficheStage = stage;
  _ficheSwipeAt = Date.now();
  requestAnimationFrame(() => requestAnimationFrame(() => ficheFinishStage_(stage, true)));
}
function ficheSessionPrev() { ficheGo_(-1); }
function ficheSessionNext() { ficheGo_(1); }

function bindFicheSwipe_() {
  const body = $('ficheSwipeBody');
  if (!body || body.dataset.swipeInit) return;
  body.dataset.swipeInit = '1';

  // 1) Tactile : touchstart + touchmove non-passif pour empêcher Chrome de
  // reprendre le défilement vertical en plein geste horizontal (y compris
  // sur la zone défilable des ingrédients et depuis les boutons − / + / 🛒).
  let tCand = null;
  const findTouch_ = (list, id) => {
    for (let i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
    return null;
  };
  body.addEventListener('touchstart', (e) => {
    if (_ficheStage || recetteEditing || !ficheSession || ficheSession.items.length < 2) return;
    if (e.touches.length !== 1) { tCand = null; return; }
    if (e.target && e.target.closest && e.target.closest('input,select,textarea,[contenteditable]')) return;
    const t = e.touches[0];
    tCand = { id: t.identifier, x0: t.clientX, y0: t.clientY, samples: [{ x: t.clientX, t: performance.now() }], mode: null, stage: null };
  }, { passive: true });
  body.addEventListener('touchmove', (e) => {
    if (!tCand) return;
    const t = findTouch_(e.touches, tCand.id);
    if (!t) return;
    if (tCand.mode === 'scroll') return;
    const dx = t.clientX - tCand.x0;
    const dy = t.clientY - tCand.y0;
    tCand.samples.push({ x: t.clientX, t: performance.now() });
    if (tCand.samples.length > 14) tCand.samples.shift();
    if (tCand.mode === null) {
      if (Math.abs(dy) >= 10 && Math.abs(dy) > Math.abs(dx) * 1.1) { tCand.mode = 'scroll'; return; }
      if (Math.abs(dx) < 10 || Math.abs(dx) <= Math.abs(dy) * 1.15) return;
      e.preventDefault();
      const stage = ficheBuildStage_(dx < 0 ? 1 : -1);
      if (!stage) { tCand = null; return; }
      tCand.mode = 'swipe';
      tCand.stage = stage;
      _ficheStage = stage;
      _ficheSwipeAt = Date.now();
      ficheMoveStage_(stage, dx);
      return;
    }
    e.preventDefault();
    ficheMoveStage_(tCand.stage, dx);
  }, { passive: false });
  const endTouch_ = (e, cancelled) => {
    if (!tCand) return;
    const t = findTouch_(e.changedTouches, tCand.id);
    if (!t) return;
    const c = tCand; tCand = null;
    if (!c.stage) return;
    const dx = t.clientX - c.x0;
    const now = performance.now();
    const s = c.samples.filter((pt) => now - pt.t <= 120);
    let vel = 0;
    if (s.length >= 2) { const a = s[0], b = s[s.length - 1]; if (b.t > a.t) vel = (b.x - a.x) / (b.t - a.t); }
    const dist = Math.max(56, c.stage.w * 0.22);
    const sameDir = (c.stage.dir > 0 && dx < 0) || (c.stage.dir < 0 && dx > 0);
    const commit = !cancelled && sameDir && (Math.abs(dx) >= dist || (Math.abs(dx) >= 24 && Math.abs(vel) >= 0.45 && Math.sign(vel) === Math.sign(dx)));
    _ficheSwipeAt = Date.now();
    ficheFinishStage_(c.stage, commit);
  };
  body.addEventListener('touchend', (e) => endTouch_(e, false), { passive: true });
  body.addEventListener('touchcancel', (e) => endTouch_(e, true), { passive: true });

  // 2) Souris (desktop) : glisser horizontal via pointer events.
  let mCand = null;
  body.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (_ficheStage || recetteEditing || !ficheSession || ficheSession.items.length < 2) return;
    if (e.target && e.target.closest && e.target.closest('button,input,select,textarea,[contenteditable]')) return;
    mCand = { id: e.pointerId, x0: e.clientX, y0: e.clientY, samples: [{ x: e.clientX, t: performance.now() }], stage: null };
  });
  body.addEventListener('pointermove', (e) => {
    if (!mCand || e.pointerId !== mCand.id) return;
    const dx = e.clientX - mCand.x0, dy = e.clientY - mCand.y0;
    mCand.samples.push({ x: e.clientX, t: performance.now() });
    if (mCand.samples.length > 14) mCand.samples.shift();
    if (!mCand.stage) {
      if (Math.abs(dy) >= 12 && Math.abs(dy) > Math.abs(dx) * 1.1) { mCand = null; return; }
      if (Math.abs(dx) < 12 || Math.abs(dx) <= Math.abs(dy) * 1.2) return;
      const stage = ficheBuildStage_(dx < 0 ? 1 : -1);
      if (!stage) { mCand = null; return; }
      mCand.stage = stage; _ficheStage = stage;
      try { body.setPointerCapture(mCand.id); } catch (_) {}
      _ficheSwipeAt = Date.now();
    }
    ficheMoveStage_(mCand.stage, dx);
  });
  const endMouse_ = (e, cancelled) => {
    if (!mCand || e.pointerId !== mCand.id) return;
    const c = mCand; mCand = null;
    if (!c.stage) return;
    const dx = e.clientX - c.x0;
    const now = performance.now();
    const s = c.samples.filter((pt) => now - pt.t <= 120);
    let vel = 0;
    if (s.length >= 2) { const a = s[0], b = s[s.length - 1]; if (b.t > a.t) vel = (b.x - a.x) / (b.t - a.t); }
    const dist = Math.max(56, c.stage.w * 0.22);
    const sameDir = (c.stage.dir > 0 && dx < 0) || (c.stage.dir < 0 && dx > 0);
    const commit = !cancelled && sameDir && (Math.abs(dx) >= dist || (Math.abs(dx) >= 24 && Math.abs(vel) >= 0.45 && Math.sign(vel) === Math.sign(dx)));
    _ficheSwipeAt = Date.now();
    ficheFinishStage_(c.stage, commit);
  };
  body.addEventListener('pointerup', (e) => endMouse_(e, false));
  body.addEventListener('pointercancel', (e) => endMouse_(e, true));
  body.addEventListener('lostpointercapture', (e) => endMouse_(e, true));
}

// ---------- Page d'édition unifiée à 2 onglets (recettes #137 & blocs #138) ----------
function openRecetteEdit() {
  const r = DATA.recettes.find((x) => x.id === openRecetteId); if (!r) return;
  recetteEditDraft = {
    kind: 'recette',
    id: r.id,
    titre: r.recette || '',
    categorie: RECETTE_CATS.includes(r.categorie) ? r.categorie : 'Plat',
    occasion: r.occasion || '',
    basePersons: personsOf(r),
    ings: ingsOf(r.id).map((i) => ({ ...i })),
    prep: etapesToStructured_(r.etapes || ''),
    deletedIngIds: [],
  };
  recetteEditDirty = false;
  recetteEditing = true;
  recetteEditTab = 'ings';
  prepColorMenuOpen = false;
  editPrepFabOpen = false;
  syncEtapesEditingChrome_();
  renderRecetteEditNow_();
  syncModalHistory();
  window.scrollTo(0, 0);
}

function openBlockEdit(initialTab) {
  if (!blockFicheKey) return;
  const b = resolveBlockKey_(blockFicheKey);
  if (!b || b.pseudo) return;
  recetteEditDraft = {
    kind: 'block',
    id: b.id,
    eventId: b.eventId,
    jour: b.jour || '',
    repas: b.repas,
    titre: b.titre || '',
    categorie: RECETTE_CATS.includes(b.categorie) ? b.categorie : 'Plat',
    occasion: '',
    basePersons: Math.max(1, Math.min(99, Number(b.personnes) || 4)),
    ings: blockItems_(b, slotItemsOf_(b.jour || '', b.repas)).map((it) => ({ ...it })),
    prep: etapesToStructured_(b.preparation || ''),
    deletedIngIds: [],
  };
  recetteEditDirty = false;
  recetteEditing = true;
  recetteEditTab = initialTab === 'prep' ? 'prep' : 'ings';
  prepColorMenuOpen = false;
  editPrepFabOpen = false;
  syncEtapesEditingChrome_();
  renderRecetteEditNow_();
  syncModalHistory();
  window.scrollTo(0, 0);
}

function returnFromEdit_() {
  const isBlock = recetteEditDraft && recetteEditDraft.kind === 'block';
  recetteEditing = false;
  recetteEditDraft = null;
  recetteEditDirty = false;
  prepColorMenuOpen = false;
  editPrepFabOpen = false;
  syncEtapesEditingChrome_();
  if (isBlock) renderBlockFiche();
  else renderRecetteDetail();
  syncModalHistory();
}

function attemptCloseRecetteEdit() {
  if (!recetteEditing) return;
  if (!recetteEditDirty) {
    returnFromEdit_();
    return;
  }
  const isBlock = recetteEditDraft && recetteEditDraft.kind === 'block';
  openConfirm({
    title: 'Modifications non enregistrées',
    text: isBlock
      ? 'Tu as modifié ce bloc recette sans enregistrer. Que veux-tu faire ?'
      : 'Tu as modifié cette recette sans enregistrer. Que veux-tu faire ?',
    altLabel: 'Enregistrer',
    altClass: 'confirm-save',
    onAlt: async () => {
      await saveRecetteEdit();
    },
    confirmLabel: 'Quitter sans enregistrer',
    confirmClass: 'danger',
    cancelLabel: 'Continuer l’édition',
    onConfirm: async () => {
      returnFromEdit_();
    },
  });
}

function setRecetteEditTab(tab) {
  recetteEditTab = tab === 'prep' ? 'prep' : 'ings';
  prepColorMenuOpen = false;
  editPrepFabOpen = false;
  renderRecetteEditNow_();
}

function setEditRecalcMode(m) {
  recetteEditRecalcMode = m === 'keep' ? 'keep' : 'recalc';
  renderRecetteEditNow_();
}

function stepEditBasePersons(delta) {
  const d = recetteEditDraft; if (!d) return;
  const oldP = d.basePersons;
  const newP = Math.max(1, Math.min(99, oldP + delta));
  if (newP === oldP) return;
  if (d.kind === 'block') {
    if (recetteEditRecalcMode === 'recalc') {
      const ratio = oldP > 0 ? (newP / oldP) : 1;
      d.ings.forEach((ing) => {
        if (typeof ing.qteNombre === 'number' && Number.isFinite(ing.qteNombre) && ing.qteNombre > 0) {
          ing.qteNombre = Math.min(1000000, Math.round(ing.qteNombre * ratio * 100) / 100);
        } else if (ing.qteNombre == null && Number(ing.quantite) > 1) {
          ing.quantite = Math.max(1, Math.min(999, Math.round(Number(ing.quantite) * ratio)));
        }
      });
    }
  } else if (recetteEditRecalcMode === 'keep') {
    d.ings.forEach((ing) => {
      const displayedTotal = (Number(ing.base) || 0) * oldP;
      ing.base = Math.max(0.0001, Math.round((displayedTotal / newP) * 10000) / 10000);
    });
  }
  d.basePersons = newP;
  recetteEditDirty = true;
  renderRecetteEditNow_();
}

function onEditRecetteMetaInput(field, val) {
  if (!recetteEditDraft) return;
  recetteEditDraft[field] = val;
  recetteEditDirty = true;
}

function deleteDraftIng(ingId) {
  const d = recetteEditDraft; if (!d) return;
  const idx = d.ings.findIndex((i) => i.id === ingId);
  if (idx < 0) return;
  const removed = d.ings[idx];
  d.ings.splice(idx, 1);
  if (removed && !String(removed.id).startsWith('tmp-')) d.deletedIngIds.push(removed.id);
  recetteEditDirty = true;
  renderRecetteEditNow_();
}

function onEditFabClick() {
  if (!recetteEditing) return;
  if (recetteEditTab === 'ings') {
    openIngEdit(null);
  } else {
    editPrepFabOpen = !editPrepFabOpen;
    renderRecetteEditNow_();
  }
}

function addPrepItem_(type, insertAt) {
  const d = recetteEditDraft; if (!d) return;
  const id = 'ps-' + (_prepDraftSeq++);
  const item = type === 'section'
    ? { id, type: 'section', text: 'Nouvelle section' }
    : { id, type: 'step', html: '' };
  if (typeof insertAt === 'number' && insertAt >= 0 && insertAt <= d.prep.length) {
    d.prep.splice(insertAt, 0, item);
  } else {
    d.prep.push(item);
  }
  recetteEditDirty = true;
  editPrepFabOpen = false;
  prepColorMenuOpen = false;
  renderRecetteEditNow_();
  requestAnimationFrame(() => {
    const el = document.querySelector(`[data-prep-id="${id}"]`);
    if (el) { el.focus(); if (type === 'section' && el.select) el.select(); }
  });
}

function addDraftPrepStep() { addPrepItem_('step'); }
function addDraftPrepSection() { addPrepItem_('section'); }
function addDraftPrepStepInSection(secId) {
  const d = recetteEditDraft; if (!d) return;
  const idx = d.prep.findIndex((x) => x.id === secId);
  if (idx < 0) { addPrepItem_('step'); return; }
  let end = idx + 1;
  while (end < d.prep.length && d.prep[end].type !== 'section') end++;
  addPrepItem_('step', end);
}

function deleteDraftPrepItem(id) {
  const d = recetteEditDraft; if (!d) return;
  d.prep = d.prep.filter((x) => x.id !== id);
  recetteEditDirty = true;
  renderRecetteEditNow_();
}

function toggleDraftPrepType(id) {
  const d = recetteEditDraft; if (!d) return;
  const idx = d.prep.findIndex((x) => x.id === id); if (idx < 0) return;
  const it = d.prep[idx];
  if (it.type === 'section') {
    d.prep[idx] = { id: it.id, type: 'step', html: esc(it.text || '') };
  } else {
    d.prep[idx] = { id: it.id, type: 'section', text: stripTags_(it.html || '') };
  }
  recetteEditDirty = true;
  renderRecetteEditNow_();
}

function onPrepSecInput(id, val) {
  const d = recetteEditDraft; if (!d) return;
  const it = d.prep.find((x) => x.id === id);
  if (it) { it.text = val; recetteEditDirty = true; }
}

function onPrepStepInput(id, el) {
  const d = recetteEditDraft; if (!d) return;
  const it = d.prep.find((x) => x.id === id);
  if (it && el) { it.html = el.innerHTML; recetteEditDirty = true; }
}

function savePrepSelection_() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return;
  const r = sel.getRangeAt(0);
  const el = r.commonAncestorContainer.nodeType === 1
    ? r.commonAncestorContainer.closest('.prep-ed-body')
    : r.commonAncestorContainer.parentElement && r.commonAncestorContainer.parentElement.closest('.prep-ed-body');
  if (el && el.dataset.prepId) {
    _lastPrepFocusId = el.dataset.prepId;
    _prepSavedRange = r.cloneRange();
  }
}

function restorePrepSelection_() {
  if (!_lastPrepFocusId) return null;
  const el = document.querySelector(`.prep-ed-body[data-prep-id="${_lastPrepFocusId}"]`);
  if (!el) return null;
  el.focus();
  if (_prepSavedRange && document.contains(_prepSavedRange.startContainer)) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(_prepSavedRange);
  }
  return el;
}

function prepFmtCmd(cmd) {
  prepColorMenuOpen = false;
  const pop = $('prepColorPop');
  if (pop) pop.style.display = 'none';
  const el = restorePrepSelection_();
  if (!el) { msg('Clique d’abord dans une étape'); return; }
  document.execCommand(cmd, false, null);
  onPrepStepInput(_lastPrepFocusId, el);
  savePrepSelection_();
}

function togglePrepColorMenu() {
  savePrepSelection_();
  prepColorMenuOpen = !prepColorMenuOpen;
  const pop = $('prepColorPop');
  if (pop) pop.style.display = prepColorMenuOpen ? 'flex' : 'none';
}

function applyPrepColor(colorCls) {
  prepColorMenuOpen = false;
  const pop = $('prepColorPop');
  if (pop) pop.style.display = 'none';
  const el = restorePrepSelection_();
  if (!el) { msg('Sélectionne du texte dans une étape'); return; }
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) { msg('Sélectionne le texte à colorer'); return; }
  const range = sel.getRangeAt(0);
  if (colorCls && ETAPES_COLOR_IDS_.has(colorCls)) {
    const sp = document.createElement('span');
    sp.className = colorCls;
    sp.appendChild(range.extractContents());
    range.insertNode(sp);
  } else {
    const frag = range.extractContents();
    frag.querySelectorAll('span').forEach((s) => {
      if ([...s.classList].some((c) => ETAPES_COLOR_IDS_.has(c))) {
        while (s.firstChild) s.parentNode.insertBefore(s.firstChild, s);
        s.remove();
      }
    });
    range.insertNode(frag);
  }
  onPrepStepInput(_lastPrepFocusId, el);
  savePrepSelection_();
}

function blurPrepEditor_() {
  prepColorMenuOpen = false;
  const pop = $('prepColorPop');
  if (pop) pop.style.display = 'none';
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
}

function openPrepImport() {
  const ov = $('prepImportOverlay');
  if (!ov) return;
  const ta = $('prepImportText');
  if (ta) ta.value = '';
  ov.style.display = 'flex';
  if (ta) requestAnimationFrame(() => ta.focus());
}
function closePrepImport() {
  const ov = $('prepImportOverlay');
  if (ov) ov.style.display = 'none';
}
function doPrepImport(replace) {
  const d = recetteEditDraft; if (!d) return;
  const ta = $('prepImportText');
  const raw = ta ? ta.value : '';
  const items = raw.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    if (/^#+\s+/.test(line)) return { id: 'ps-' + (_prepDraftSeq++), type: 'section', text: line.replace(/^#+\s+/, '') };
    if (line.endsWith(':') && line.length <= 60) return { id: 'ps-' + (_prepDraftSeq++), type: 'section', text: line.slice(0, -1).trim() };
    return { id: 'ps-' + (_prepDraftSeq++), type: 'step', html: esc(line.replace(/^[-•]\s+/, '')) };
  });
  closePrepImport();
  if (!items.length) return;
  if (replace) d.prep = items;
  else d.prep.push(...items);
  recetteEditDirty = true;
  msg(`${items.length} bloc(s) importé(s)`);
  renderRecetteEditNow_();
}

function bindEditPrepDrag_() {
  const listEl = $('prepEdList');
  if (!listEl) return;
  listEl.querySelectorAll('.prep-ed-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      const d = recetteEditDraft; if (!d) return;
      ev.preventDefault();
      const srcIdx = Number(handle.dataset.dragIdx);
      const arr = d.prep;
      const srcItem = arr[srcIdx]; if (!srcItem) return;
      const isSection = srcItem.type === 'section';
      let end = srcIdx + 1;
      if (isSection) { while (end < arr.length && arr[end].type !== 'section') end++; }
      const stepCount = isSection ? (end - srcIdx - 1) : 0;
      const nodes = [...listEl.querySelectorAll('.prep-ed-item')];
      for (let i = srcIdx; i < end; i++) { if (nodes[i]) nodes[i].classList.add('dragging-src'); }
      const ghost = document.createElement('div');
      ghost.className = 'prep-drag-ghost';
      ghost.innerHTML = isSection
        ? `📁 ${esc(srcItem.text || 'Section')} <span style="color:#5a6b5a;font-weight:600">(${stepCount} étape${stepCount > 1 ? 's' : ''})</span>`
        : `${esc(stripTags_(srcItem.html || '') || 'Étape').slice(0, 60)}`;
      ghost.style.left = Math.max(8, ev.clientX - 30) + 'px';
      ghost.style.top = (ev.clientY - 22) + 'px';
      document.body.appendChild(ghost);
      let dropTarget = null;
      const clearMarkers = () => nodes.forEach((n) => n.classList.remove('prep-drop-before', 'prep-drop-after'));
      const onMove = (me) => {
        ghost.style.left = Math.max(8, me.clientX - 30) + 'px';
        ghost.style.top = (me.clientY - 22) + 'px';
        if (me.clientY < 70) window.scrollBy(0, -10);
        else if (me.clientY > window.innerHeight - 70) window.scrollBy(0, 10);
        clearMarkers();
        dropTarget = null;
        for (let i = 0; i < nodes.length; i++) {
          if (i >= srcIdx && i < end) continue;
          const rect = nodes[i].getBoundingClientRect();
          if (me.clientY >= rect.top - 6 && me.clientY <= rect.bottom + 6) {
            const before = me.clientY < rect.top + rect.height / 2;
            nodes[i].classList.add(before ? 'prep-drop-before' : 'prep-drop-after');
            dropTarget = { idx: i, before };
            break;
          }
        }
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        ghost.remove();
        clearMarkers();
        nodes.forEach((n) => n.classList.remove('dragging-src'));
        if (!dropTarget) return;
        const moved = arr.splice(srcIdx, end - srcIdx);
        let insertAt = dropTarget.before ? dropTarget.idx : dropTarget.idx + 1;
        if (dropTarget.idx >= end) insertAt -= moved.length;
        insertAt = Math.max(0, Math.min(arr.length, insertAt));
        arr.splice(insertAt, 0, ...moved);
        recetteEditDirty = true;
        renderRecetteEditNow_();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  });
}

function bindEditIngDrag_() {
  const listEl = $('editIngList');
  if (!listEl) return;
  listEl.querySelectorAll('.edit-ing-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      const d = recetteEditDraft; if (!d) return;
      ev.preventDefault();
      ev.stopPropagation();
      const srcIdx = Number(handle.dataset.dragIdx);
      const arr = d.ings;
      const srcItem = arr[srcIdx]; if (!srcItem) return;
      const nodes = [...listEl.querySelectorAll('.edit-ing-row')];
      if (nodes[srcIdx]) nodes[srcIdx].classList.add('dragging-src');
      const ghost = document.createElement('div');
      ghost.className = 'prep-drag-ghost';
      if (d.kind === 'block') {
        const ql = eventItemQtyLabel_(srcItem);
        ghost.innerHTML = `${esc(srcItem.name || 'Ingrédient')}${ql ? ` <span style="color:#5a6b5a;font-weight:600">(${esc(ql)})</span>` : ''}`;
      } else {
        const tot = (Number(srcItem.base) || 0) * d.basePersons;
        const unitStr = srcItem.unit ? ' ' + esc(srcItem.unit) : '';
        ghost.innerHTML = `${esc(srcItem.name || 'Ingrédient')} <span style="color:#5a6b5a;font-weight:600">(${fmtQty(tot)}${unitStr})</span>`;
      }
      ghost.style.left = Math.max(8, ev.clientX - 30) + 'px';
      ghost.style.top = (ev.clientY - 22) + 'px';
      document.body.appendChild(ghost);
      let dropTarget = null;
      const clearMarkers = () => nodes.forEach((n) => n.classList.remove('prep-drop-before', 'prep-drop-after'));
      const onMove = (me) => {
        ghost.style.left = Math.max(8, me.clientX - 30) + 'px';
        ghost.style.top = (me.clientY - 22) + 'px';
        if (me.clientY < 70) window.scrollBy(0, -10);
        else if (me.clientY > window.innerHeight - 70) window.scrollBy(0, 10);
        clearMarkers();
        dropTarget = null;
        for (let i = 0; i < nodes.length; i++) {
          if (i === srcIdx) continue;
          const rect = nodes[i].getBoundingClientRect();
          if (me.clientY >= rect.top - 6 && me.clientY <= rect.bottom + 6) {
            const before = me.clientY < rect.top + rect.height / 2;
            nodes[i].classList.add(before ? 'prep-drop-before' : 'prep-drop-after');
            dropTarget = { idx: i, before };
            break;
          }
        }
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        ghost.remove();
        clearMarkers();
        nodes.forEach((n) => n.classList.remove('dragging-src'));
        if (!dropTarget) return;
        const [moved] = arr.splice(srcIdx, 1);
        let insertAt = dropTarget.before ? dropTarget.idx : dropTarget.idx + 1;
        if (dropTarget.idx > srcIdx) insertAt -= 1;
        insertAt = Math.max(0, Math.min(arr.length, insertAt));
        arr.splice(insertAt, 0, moved);
        recetteEditDirty = true;
        renderRecetteEditNow_();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  });
}

async function saveBlockEdit_() {
  const d = recetteEditDraft; if (!d || d.kind !== 'block') return;
  const titre = String(d.titre || '').trim().slice(0, 200);
  if (!titre) { msg('Titre du bloc manquant'); return; }
  const categorie = RECETTE_CATS.includes(d.categorie) ? d.categorie : 'Plat';
  const personnes = Math.max(1, Math.min(99, Math.round(Number(d.basePersons) || 4)));
  const preparation = structuredToEtapes_(d.prep).slice(0, 10000);
  const itemsPayload = d.ings.map((ing, idx) => ({
    id: ing.id,
    name: String(ing.name || '').trim().slice(0, 200),
    rayon: validRayon(ing.rayon),
    quantite: Math.max(1, Math.min(999, Math.round(Number(ing.quantite) || 1))),
    qteNombre: typeof ing.qteNombre === 'number' && Number.isFinite(ing.qteNombre) ? Math.min(1000000, Math.max(0, ing.qteNombre)) : null,
    qteUnite: String(ing.qteUnite || '').slice(0, 40),
    commentaire: String(ing.commentaire || '').trim().slice(0, 1000),
    ordre: Math.max(0, Math.min(100000, idx)),
  })).filter((x) => x.name);

  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('PUT', `/api/invited-events/${encodeURIComponent(d.eventId)}/blocks/${encodeURIComponent(d.id)}`, {
        titre,
        categorie,
        personnes,
        preparation,
        deletedItemIds: d.deletedIngIds,
        items: itemsPayload,
      });
    } else {
      const batch = writeBatch(db);
      batch.update(doc(db, 'eventRecipeBlocks', d.id), {
        titre,
        categorie,
        personnes,
        preparation,
        updatedAt: serverTimestamp(),
      });
      d.deletedIngIds.forEach((iid) => {
        batch.delete(doc(db, 'eventItems', iid));
      });
      itemsPayload.forEach((it) => {
        if (String(it.id).startsWith('tmp-')) {
          const ref = doc(collection(db, 'eventItems'));
          batch.set(ref, {
            householdId: activeHouseholdId,
            eventId: d.eventId,
            name: it.name,
            rayon: it.rayon,
            quantite: it.quantite,
            achete: false,
            ajoutePar: currentUserName,
            modifiePar: '',
            jour: d.jour || '',
            repas: d.repas,
            image: '',
            partie: '',
            commentaire: it.commentaire,
            qteNombre: it.qteNombre,
            qteUnite: it.qteUnite,
            blocId: d.id,
            ordre: it.ordre,
            createdByUid: currentUser.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.update(doc(db, 'eventItems', it.id), {
            name: it.name,
            rayon: it.rayon,
            quantite: it.quantite,
            qteNombre: it.qteNombre,
            qteUnite: it.qteUnite,
            commentaire: it.commentaire,
            ordre: it.ordre,
            modifiePar: currentUserName,
            updatedAt: serverTimestamp(),
          });
        }
      });
      await batch.commit();
    }
    msg('Bloc enregistré');
    returnFromEdit_();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `eventRecipeBlocks/${d.id}`);
    errorToast('Erreur : bloc non enregistré.');
  }
}

async function saveRecetteEdit() {
  const d = recetteEditDraft; if (!d) return;
  if (d.kind === 'block') {
    await saveBlockEdit_();
    return;
  }
  const titre = String(d.titre || '').trim().slice(0, 200);
  if (!titre) { msg('Nom de la recette manquant'); return; }
  const categorie = RECETTE_CATS.includes(d.categorie) ? d.categorie : 'Plat';
  const occasion = String(d.occasion || '').trim().slice(0, 200);
  const portions = String(Math.max(1, Math.min(99, Math.round(Number(d.basePersons) || 4))));
  const etapes = structuredToEtapes_(d.prep);
  const batch = writeBatch(db);
  batch.update(doc(db, 'recettes', d.id), {
    recette: titre,
    categorie,
    occasion,
    portions,
    etapes,
    updatedAt: serverTimestamp(),
  });
  d.deletedIngIds.forEach((iid) => {
    batch.delete(doc(db, 'recetteIngredients', iid));
  });
  d.ings.forEach((ing, idx) => {
    const base = Math.max(0.0001, Math.min(100000, Math.round((Number(ing.base) || 0.0001) * 10000) / 10000));
    const ordre = Math.max(0, Math.min(100000, idx));
    if (String(ing.id).startsWith('tmp-')) {
      const ref = doc(collection(db, 'recetteIngredients'));
      batch.set(ref, {
        householdId: activeHouseholdId,
        recetteId: d.id,
        name: String(ing.name || '').trim().slice(0, 200),
        base,
        unit: String(ing.unit || '').slice(0, 20),
        rayon: validRayon(ing.rayon),
        mode: 'suivi',
        adj: 0,
        ordre,
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.update(doc(db, 'recetteIngredients', ing.id), {
        name: String(ing.name || '').trim().slice(0, 200),
        base,
        unit: String(ing.unit || '').slice(0, 20),
        rayon: validRayon(ing.rayon),
        ordre,
        updatedAt: serverTimestamp(),
      });
    }
  });
  try {
    await batch.commit();
    msg('Recette enregistrée');
    returnFromEdit_();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `recettes/${d.id}`);
    errorToast('Erreur : recette non enregistrée.');
  }
}

function renderRecetteEditNow_() {
  const box = $('viewRecetteDetail');
  if (!box || !recetteEditing || !recetteEditDraft) return;
  box.dataset.editMounted = '1';
  renderRecetteEdit_(box);
}

function renderRecetteEdit_(box) {
  const d = recetteEditDraft;
  if (!d) return;
  const isBlock = d.kind === 'block';
  const headHtml =
    `<div class="edit-rec-head">` +
      `<button type="button" class="back" title="Retour" aria-label="Retour" onclick="attemptCloseRecetteEdit()">‹</button>` +
      `<div class="edit-rec-head-title">${isBlock ? 'Éditer le bloc recette' : 'Éditer la recette'}</div>` +
      `<button type="button" class="edit-rec-save" onclick="saveRecetteEdit()">Enregistrer</button>` +
    `</div>`;
  const metaHtml =
    `<div class="edit-rec-meta">` +
      `<div class="edit-rec-meta-row">` +
        `<select aria-label="Catégorie" onchange="onEditRecetteMetaInput('categorie',this.value)">${RECETTE_CATS.map((c) => `<option value="${esc(c)}"${c === d.categorie ? ' selected' : ''}>${iconRecette({ categorie: c })} ${esc(c)}</option>`).join('')}</select>` +
        `<input type="text" value="${esc(d.titre)}" placeholder="${isBlock ? 'Nom du plat' : 'Nom de la recette'}" aria-label="${isBlock ? 'Nom du bloc' : 'Nom de la recette'}" oninput="onEditRecetteMetaInput('titre',this.value)">` +
      `</div>` +
      (isBlock ? '' : `<input type="text" value="${esc(d.occasion)}" placeholder="Occasion (optionnel)" aria-label="Occasion" oninput="onEditRecetteMetaInput('occasion',this.value)">`) +
    `</div>`;
  const stepCount = d.prep.filter((x) => x.type === 'step').length;
  const tabsHtml =
    `<div class="edit-rec-tabs">` +
      `<button type="button" class="${recetteEditTab === 'ings' ? 'on' : ''}" onclick="setRecetteEditTab('ings')">🥕 Ingrédients (${d.ings.length})</button>` +
      `<button type="button" class="${recetteEditTab === 'prep' ? 'on' : ''}" onclick="setRecetteEditTab('prep')">📝 Préparation (${stepCount})</button>` +
    `</div>`;

  let bodyHtml = '';
  if (recetteEditTab === 'ings') {
    const baseCardHtml = isBlock
      ? `<div class="edit-base-card">` +
          `<div class="edit-base-row">` +
            `<span class="edit-base-label">Recette pour :</span>` +
            `<span class="edit-base-stepper"><span>👥</span><button type="button" aria-label="Moins de personnes" onclick="stepEditBasePersons(-1)">−</button><span class="n">${d.basePersons}</span><button type="button" aria-label="Plus de personnes" onclick="stepEditBasePersons(1)">+</button></span>` +
          `</div>` +
          `<div class="edit-base-note">Les quantités ci-dessous sont les quantités totales pour <strong>${d.basePersons} personne${d.basePersons > 1 ? 's' : ''}</strong>.</div>` +
          `<div class="edit-recalc-row"><span>Si je change ${d.basePersons} :</span>` +
            `<button type="button" class="chip${recetteEditRecalcMode === 'recalc' ? ' on' : ''}" onclick="setEditRecalcMode('recalc')">Recalculer</button>` +
            `<button type="button" class="chip${recetteEditRecalcMode === 'keep' ? ' on' : ''}" onclick="setEditRecalcMode('keep')">Garder saisies</button>` +
          `</div>` +
        `</div>`
      : `<div class="edit-base-card">` +
          `<div class="edit-base-row">` +
            `<span class="edit-base-label">Recette classique pour :</span>` +
            `<span class="edit-base-stepper"><span>👥</span><button type="button" aria-label="Moins de personnes" onclick="stepEditBasePersons(-1)">−</button><span class="n">${d.basePersons}</span><button type="button" aria-label="Plus de personnes" onclick="stepEditBasePersons(1)">+</button></span>` +
          `</div>` +
          `<div class="edit-base-note">Les quantités ci-dessous sont saisies pour <strong>${d.basePersons} personne${d.basePersons > 1 ? 's' : ''}</strong>.</div>` +
          `<div class="edit-recalc-row"><span>Si je change ${d.basePersons} :</span>` +
            `<button type="button" class="chip${recetteEditRecalcMode === 'recalc' ? ' on' : ''}" onclick="setEditRecalcMode('recalc')">Recalculer</button>` +
            `<button type="button" class="chip${recetteEditRecalcMode === 'keep' ? ' on' : ''}" onclick="setEditRecalcMode('keep')">Garder saisies</button>` +
          `</div>` +
        `</div>`;
    const rowsHtml = d.ings.length
      ? d.ings.map((ing, idx) => {
          if (isBlock) {
            const ql = eventItemQtyLabel_(ing);
            return `<div class="edit-ing-row" data-ing-idx="${idx}">` +
              `<div class="edit-ing-handle" data-drag-idx="${idx}" title="Glisser pour déplacer" onclick="event.stopPropagation()">⋮⋮</div>` +
              `<div class="edit-ing-content" onclick="openIngEdit('${jsStr(ing.id)}')">` +
                `<div class="edit-ing-main"><div class="edit-ing-name">${esc(ing.name)}</div><div class="edit-ing-sub">${esc(ing.rayon || 'Autre')}</div>${ing.commentaire ? `<div class="edit-ing-cmt">${esc(ing.commentaire)}</div>` : ''}</div>` +
                (ql ? `<div class="edit-ing-tot"><div class="edit-ing-qty">${esc(ql)}</div><div class="edit-ing-for">pour ${d.basePersons}</div></div>` : '') +
                `<button type="button" class="prep-ed-mini del" title="Supprimer" aria-label="Supprimer" onclick="event.stopPropagation();deleteDraftIng('${jsStr(ing.id)}')">🗑</button>` +
              `</div>` +
            `</div>`;
          }
          const tot = (Number(ing.base) || 0) * d.basePersons;
          const unitStr = ing.unit ? ' ' + esc(ing.unit) : '';
          return `<div class="edit-ing-row" data-ing-idx="${idx}">` +
            `<div class="edit-ing-handle" data-drag-idx="${idx}" title="Glisser pour déplacer" onclick="event.stopPropagation()">⋮⋮</div>` +
            `<div class="edit-ing-content" onclick="openIngEdit('${jsStr(ing.id)}')">` +
              `<div class="edit-ing-main"><div class="edit-ing-name">${esc(ing.name)}</div><div class="edit-ing-sub">${fmtQty(ing.base)}${unitStr} / pers. · ${esc(ing.rayon)}</div></div>` +
              `<div class="edit-ing-tot"><div class="edit-ing-qty">${fmtQty(tot)}${unitStr}</div><div class="edit-ing-for">pour ${d.basePersons}</div></div>` +
              `<button type="button" class="prep-ed-mini del" title="Supprimer" aria-label="Supprimer" onclick="event.stopPropagation();deleteDraftIng('${jsStr(ing.id)}')">🗑</button>` +
            `</div>` +
          `</div>`;
        }).join('')
      : `<div class="count" style="text-align:center;padding:18px 8px">Aucun ingrédient — touche le bouton ＋ en bas.</div>`;
    const dangerBtnHtml = isBlock
      ? `<div class="edit-rec-danger-wrap"><button type="button" class="edit-rec-danger-btn" onclick="askDeleteBlock('${jsStr(d.id)}')">🗑 Supprimer ce bloc recette</button></div>`
      : `<div class="edit-rec-danger-wrap"><button type="button" class="edit-rec-danger-btn" onclick="askDeleteRecette('${jsStr(d.id)}',true)">🗑 Supprimer cette recette</button></div>`;
    bodyHtml =
      `<div class="edit-rec-ings-pad">` +
        baseCardHtml +
        (d.ings.length > 1 ? `<div class="prep-ed-hint">Glisse le liseré gauche <strong>⋮⋮</strong> pour réordonner.</div>` : '') +
        `<div class="edit-ing-list" id="editIngList">${rowsHtml}</div>` +
        dangerBtnHtml +
      `</div>`;
  } else {
    const colorPopHtml = `<div class="prep-color-pop" id="prepColorPop" style="display:${prepColorMenuOpen ? 'flex' : 'none'}">${ETAPES_COLORS_.map((c) => `<button type="button" class="prep-color-dot" title="${esc(c.label)}" aria-label="${esc(c.label)}" style="background:${c.hex}" onpointerdown="event.preventDefault()" onclick="applyPrepColor('${c.id}')"></button>`).join('')}</div>`;
    let n = 0;
    const rowsHtml = d.prep.length
      ? d.prep.map((it, idx) => {
          if (it.type === 'section') {
            let cnt = 0;
            for (let k = idx + 1; k < d.prep.length && d.prep[k].type !== 'section'; k++) cnt++;
            return `<div class="prep-ed-item is-section" data-prep-idx="${idx}">` +
              `<div class="prep-ed-handle" data-drag-idx="${idx}" title="Glisser la section et ses étapes">⋮⋮</div>` +
              `<div class="prep-ed-content">` +
                `<input type="text" class="prep-ed-sec-input" data-prep-id="${esc(it.id)}" value="${esc(it.text || '')}" placeholder="Nom de la section…" oninput="onPrepSecInput('${jsStr(it.id)}',this.value)">` +
                `<span class="prep-ed-cnt">${cnt}</span>` +
                `<div class="prep-ed-btns">` +
                  `<button type="button" class="prep-ed-mini" title="Ajouter une étape dans cette section" onclick="addDraftPrepStepInSection('${jsStr(it.id)}')">＋</button>` +
                  `<button type="button" class="prep-ed-mini" title="Convertir en étape" onclick="toggleDraftPrepType('${jsStr(it.id)}')">↕</button>` +
                  `<button type="button" class="prep-ed-mini del" title="Supprimer la section" onclick="deleteDraftPrepItem('${jsStr(it.id)}')">🗑</button>` +
                `</div>` +
              `</div>` +
            `</div>`;
          }
          n++;
          return `<div class="prep-ed-item" data-prep-idx="${idx}">` +
            `<div class="prep-ed-handle" data-drag-idx="${idx}" title="Glisser l’étape">⋮⋮</div>` +
            `<div class="prep-ed-content">` +
              `<span class="prep-step-num" style="margin-top:0">${n}</span>` +
              `<div class="prep-ed-body" contenteditable="true" data-prep-id="${esc(it.id)}" data-placeholder="Décrire l’étape…" onfocus="savePrepSelection_()" onmouseup="savePrepSelection_()" onkeyup="savePrepSelection_()" oninput="onPrepStepInput('${jsStr(it.id)}',this)">${sanitizeEtapesHtml(it.html || '')}</div>` +
              `<div class="prep-ed-btns">` +
                `<button type="button" class="prep-ed-mini" title="Convertir en section" onclick="toggleDraftPrepType('${jsStr(it.id)}')">§</button>` +
                `<button type="button" class="prep-ed-mini del" title="Supprimer l’étape" onclick="deleteDraftPrepItem('${jsStr(it.id)}')">🗑</button>` +
              `</div>` +
            `</div>` +
          `</div>`;
        }).join('')
      : `<div class="count" style="text-align:center;padding:18px 8px">Aucune étape — utilise le bouton ＋ en bas ou « Importer ».</div>`;
    bodyHtml =
      `<div class="prep-top-bar">` +
        `<div class="prep-ed-hint">Glisse le liseré gauche <strong>⋮⋮</strong> pour déplacer.</div>` +
        `<button type="button" class="prep-fmt-btn import-btn" onclick="openPrepImport()">📥 Importer</button>` +
      `</div>` +
      `<div class="prep-ed-list" id="prepEdList">${rowsHtml}</div>` +
      `<div class="prep-fmt-dock" id="prepFmtDock"><div class="prep-fmt-dock-inner">` +
        `<button type="button" class="prep-fmt-btn" title="Gras" onpointerdown="event.preventDefault()" onclick="prepFmtCmd('bold')"><strong>G</strong></button>` +
        `<button type="button" class="prep-fmt-btn" title="Italique" onpointerdown="event.preventDefault()" onclick="prepFmtCmd('italic')"><em>I</em></button>` +
        `<button type="button" class="prep-fmt-btn" title="Souligné" onpointerdown="event.preventDefault()" onclick="prepFmtCmd('underline')"><u>S</u></button>` +
        `<span class="prep-color-wrap"><button type="button" class="prep-fmt-btn" title="Couleur du texte" onpointerdown="event.preventDefault()" onclick="togglePrepColorMenu()">A ▾</button>${colorPopHtml}</span>` +
        `<button type="button" class="prep-fmt-btn kb-done" title="Terminer la saisie" onclick="blurPrepEditor_()">✓</button>` +
      `</div></div>`;
  }

  const fabHtml =
    `<div class="edit-fab-wrap${recetteEditTab === 'prep' ? ' above-dock' : ''}">` +
      (recetteEditTab === 'prep' && editPrepFabOpen
        ? `<div class="edit-fab-menu"><button type="button" onclick="addDraftPrepStep()">＋ Étape</button><button type="button" class="sec" onclick="addDraftPrepSection()">＋ Section</button></div>`
        : '') +
      `<button type="button" class="edit-fab" aria-label="Ajouter" onclick="onEditFabClick()">${(recetteEditTab === 'prep' && editPrepFabOpen) ? '×' : '＋'}</button>` +
    `</div>`;

  const photosHtml = !isBlock ? `<div class="edit-photos-card" id="editPhotosCard">${editPhotosCardHtml_(d.id)}</div>` : '';
  box.innerHTML = headHtml + metaHtml + photosHtml + tabsHtml + bodyHtml + fabHtml;
  box.style.display = '';
  if (recetteEditTab === 'ings') bindEditIngDrag_();
  else if (recetteEditTab === 'prep') bindEditPrepDrag_();
}

function renderRecetteDetail() {
  const box = $('viewRecetteDetail');
  if (!box) return;
  if (!openRecetteId) { if (blockFicheKey) return; delete box.dataset.editMounted; box.classList.remove('has-fiche-nav'); box.style.display = 'none'; box.innerHTML = ''; return; }
  if (recetteEditing && recetteEditDraft && recetteEditDraft.kind !== 'block' && recetteEditDraft.id === openRecetteId) {
    box.classList.remove('has-fiche-nav');
    // Préserve le DOM, le focus et le clavier lors des instantanés Firestore en arrière-plan.
    if (box.dataset.editMounted !== '1') {
      box.dataset.editMounted = '1';
      renderRecetteEdit_(box);
    } else if (!_recPhotoBusy) {
      refreshEditPhotosCard_();
    }
    if (cookState) renderCook();
    return;
  }
  delete box.dataset.editMounted;
  const r = DATA.recettes.find((x) => x.id === openRecetteId);
  if (!r) { releaseWakeLock(true); openRecetteId = null; box.classList.remove('has-fiche-nav'); box.style.display = 'none'; box.innerHTML = ''; return; }
  if (_ficheStage) { _ficheRenderDeferred = true; return; }
  const hasNav = !!(ficheSession && ficheSession.items.length >= 2);
  box.classList.toggle('has-fiche-nav', hasNav);
  const navHtml = hasNav
    ? `<div class="fiche-nav" id="ficheNav">` +
        `<button type="button" class="fiche-nav-btn" id="fichePrevBtn" onclick="ficheSessionPrev()" aria-label="Recette précédente">‹</button>` +
        `<span class="fiche-nav-pos" id="ficheNavPos">${ficheSession.idx + 1} / ${ficheSession.items.length}</span>` +
        `<button type="button" class="fiche-nav-btn" id="ficheNextBtn" onclick="ficheSessionNext()" aria-label="Recette suivante">›</button>` +
      `</div>`
    : '';
  box.innerHTML = navHtml + `<div id="ficheSwipeBody">${fichePageHtml_(r, ficheSelectedPlacementId)}</div>`;
  box.style.display = '';
  bindFicheSwipe_();
  if (cookState) renderCook();
}

// ---------- Anciens helpers conservés en compatibilité ----------
function toggleRecetteCatMenu() { recetteCatMenuOpen = !recetteCatMenuOpen; render(); }
async function setRecetteCategorie(id, cat) {
  recetteCatMenuOpen = false;
  if (!RECETTE_CATS.includes(cat)) { render(); return; }
  const r = DATA.recettes.find((x) => x.id === id);
  if (!r || r.categorie === cat) { render(); return; }
  try { await updateDoc(doc(db, 'recettes', id), { categorie: cat, updatedAt: serverTimestamp() }); }
  catch (err) { handleFirestoreError(err, OperationType.UPDATE, `recettes/${id}`); errorToast('Erreur : type non enregistré.'); render(); }
}
async function saveRecetteTitle(id) {
  const inp = $('recTitleInput'); if (!inp) return;
  const r = DATA.recettes.find((x) => x.id === id); if (!r) return;
  const v = inp.value.trim().slice(0, 200);
  if (!v) { inp.value = r.recette; return; }
  if (v === r.recette) return;
  try { await updateDoc(doc(db, 'recettes', id), { recette: v, updatedAt: serverTimestamp() }); }
  catch (err) { handleFirestoreError(err, OperationType.UPDATE, `recettes/${id}`); errorToast('Erreur : titre non enregistré.'); render(); }
}
function ficheEditField(f) { ficheFieldEdit = f; render(); }
async function saveRecetteOccasion(id) {
  const inp = $('ficheOccasionInput'); if (!inp) return;
  ficheFieldEdit = '';
  const r = DATA.recettes.find((x) => x.id === id); if (!r) return;
  const v = inp.value.trim().slice(0, 120);
  if ((r.occasion || '') === v) { render(); return; }
  try { await updateDoc(doc(db, 'recettes', id), { occasion: v, updatedAt: serverTimestamp() }); }
  catch (err) { handleFirestoreError(err, OperationType.UPDATE, `recettes/${id}`); errorToast('Erreur : occasion non enregistrée.'); render(); }
}
function startFicheEtapesEdit() { openRecetteEdit(); setRecetteEditTab('prep'); }
function cancelFicheEtapes() { attemptCloseRecetteEdit(); }
async function saveFicheEtapes() { await saveRecetteEdit(); }

async function setPersons(id, n) {
  n = Math.max(1, Math.min(99, Math.round(Number(n) || 1)));
  try {
    await updateDoc(doc(db, 'recettes', id), { portions: String(n), updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `recettes/${id}`);
    errorToast('Erreur : nombre de personnes non enregistré.');
  }
}
async function stepIng(id, dir) {
  const ing = DATA.recetteIngs.find((x) => x.id === id); if (!ing) return;
  const rec = DATA.recettes.find((x) => x.id === ing.recetteId); if (!rec) return;
  const q = Math.min(1000000, Math.max(0, Math.round((recetteBuyIngQty_(rec, ing) + dir * (Number(ing.base) || 0)) * 1000) / 1000));
  const aj = { ...((rec.ingredientsAjustes && typeof rec.ingredientsAjustes === 'object') ? rec.ingredientsAjustes : {}) };
  if (Math.abs(q - recetteIngNaturalQty_(rec, ing)) < 1e-9) delete aj[ing.id];
  else aj[ing.id] = q;
  try {
    await updateDoc(doc(db, 'recettes', rec.id), { ingredientsAjustes: aj, updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `recettes/${rec.id}`);
    errorToast('Erreur : quantité non enregistrée.');
  }
}
async function zeroIng(id) {
  const ing = DATA.recetteIngs.find((x) => x.id === id); if (!ing) return;
  const rec = DATA.recettes.find((x) => x.id === ing.recetteId); if (!rec) return;
  const excl = new Set(Array.isArray(rec.ingredientsExclus) ? rec.ingredientsExclus : []);
  excl.add(id);
  try {
    await updateDoc(doc(db, 'recettes', rec.id), { ingredientsExclus: [...excl].slice(0, 200), updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `recettes/${rec.id}`);
    errorToast('Erreur : exclusion impossible.');
  }
}
async function resyncIng(id) {
  const ing = DATA.recetteIngs.find((x) => x.id === id); if (!ing) return;
  const rec = DATA.recettes.find((x) => x.id === ing.recetteId); if (!rec) return;
  const aj = { ...((rec.ingredientsAjustes && typeof rec.ingredientsAjustes === 'object') ? rec.ingredientsAjustes : {}) };
  delete aj[id];
  try {
    await updateDoc(doc(db, 'recettes', rec.id), { ingredientsAjustes: aj, updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `recettes/${rec.id}`);
    errorToast('Erreur : resynchronisation impossible.');
  }
}

let editingIngId = null;
function updateIngPerPersHint_() {
  const hint = $('giPerPersHint');
  if (!hint) return;
  if (!recetteEditing || !recetteEditDraft || recetteEditDraft.kind === 'block') { hint.style.display = 'none'; return; }
  const total = Number($('giBase').value) || 0;
  const u = $('giUnit').value;
  const p = recetteEditDraft.basePersons || 4;
  hint.style.display = '';
  hint.textContent = total > 0
    ? `Équivalent stocké : ${fmtQty(Math.round((total / p) * 10000) / 10000)}${u ? ' ' + u : ''} / personne`
    : `Indique la quantité totale pour ${p} personne${p > 1 ? 's' : ''}.`;
}
function openIngEdit(id) {
  editingIngId = id || null;
  const inDraft = recetteEditing && recetteEditDraft;
  const isBlockDraft = !!(inDraft && recetteEditDraft.kind === 'block');
  const ing = id
    ? (inDraft ? recetteEditDraft.ings.find((x) => x.id === id) : DATA.recetteIngs.find((x) => x.id === id))
    : null;
  if (id && !ing) return;
  $('ingEditTitle').textContent = ing ? 'Modifier l’ingrédient' : 'Nouvel ingrédient';
  const curIngU = ing ? (isBlockDraft ? (ing.qteUnite || '') : (ing.unit || '')) : '';
  const unitRef = isBlockDraft ? COURSE_UNITS : ING_UNITS;
  const ingUnitOptions = unitRef.includes(curIngU) ? unitRef : [curIngU, ...unitRef];
  $('giUnit').innerHTML = ingUnitOptions.map((u) => `<option value="${esc(u)}">${u ? esc(u) : '—'}</option>`).join('');
  $('giRayon').innerHTML = DATA.themes.map((t) => `<option>${esc(t)}</option>`).join('');
  const cmtWrap = $('giCommentWrap');
  const cmtInp = $('giComment');
  if (cmtWrap) cmtWrap.style.display = isBlockDraft ? '' : 'none';
  if (cmtInp) cmtInp.value = isBlockDraft && ing ? (ing.commentaire || '') : '';
  const lbl = $('giQtyLabel');
  if (isBlockDraft) {
    if (lbl) lbl.textContent = 'Quantité (optionnel)';
    $('giBase').value = ing && typeof ing.qteNombre === 'number' ? ing.qteNombre : '';
  } else if (inDraft) {
    const p = recetteEditDraft.basePersons || 4;
    if (lbl) lbl.textContent = `Quantité pour ${p} pers.`;
    $('giBase').value = ing ? Math.round((Number(ing.base) || 0) * p * 100) / 100 : '';
  } else {
    if (lbl) lbl.textContent = 'Quantité / personne';
    $('giBase').value = ing ? ing.base : '';
  }
  $('giNom').value = ing ? ing.name : '';
  if (ing) { $('giUnit').value = curIngU; $('giRayon').value = validRayon(ing.rayon); }
  updateIngPerPersHint_();
  $('ingEditOverlay').style.display = 'flex';
}
function closeIngEdit() { $('ingEditOverlay').style.display = 'none'; editingIngId = null; }
async function saveIngEdit() {
  const name = $('giNom').value.trim();
  const isBlockDraft = !!(recetteEditing && recetteEditDraft && recetteEditDraft.kind === 'block');
  const rawStr = ($('giBase').value || '').trim();
  const rawQty = rawStr === '' ? null : Number(rawStr);
  if (!name) { msg('Nom de l’ingrédient manquant'); return; }
  if (!isBlockDraft && !(Number(rawQty) > 0)) { msg('Quantité manquante'); return; }
  const unit = $('giUnit').value;
  const rayon = validRayon($('giRayon').value);
  if (isBlockDraft) {
    const qteNombre = (rawQty !== null && Number.isFinite(rawQty) && rawQty >= 0)
      ? Math.min(1000000, Math.round(rawQty * 100) / 100)
      : null;
    const commentaire = ($('giComment') ? $('giComment').value : '').trim().slice(0, 1000);
    if (editingIngId) {
      const target = recetteEditDraft.ings.find((x) => x.id === editingIngId);
      if (target) Object.assign(target, { name: name.slice(0, 200), qteNombre, qteUnite: unit, rayon, commentaire });
    } else {
      recetteEditDraft.ings.push({
        id: 'tmp-' + (_prepDraftSeq++),
        eventId: recetteEditDraft.eventId,
        blocId: recetteEditDraft.id,
        name: name.slice(0, 200),
        qteNombre,
        qteUnite: unit,
        quantite: 1,
        rayon,
        commentaire,
        achete: false,
      });
    }
    recetteEditDirty = true;
    closeIngEdit();
    renderRecetteEditNow_();
    return;
  }
  if (recetteEditing && recetteEditDraft) {
    const p = recetteEditDraft.basePersons || 4;
    const base = Math.max(0.0001, Math.round((Number(rawQty) / p) * 10000) / 10000);
    if (editingIngId) {
      const target = recetteEditDraft.ings.find((x) => x.id === editingIngId);
      if (target) Object.assign(target, { name: name.slice(0, 200), base, unit, rayon });
    } else {
      recetteEditDraft.ings.push({ id: 'tmp-' + (_prepDraftSeq++), recetteId: recetteEditDraft.id, name: name.slice(0, 200), base, unit, rayon, mode: 'suivi', adj: 0 });
    }
    recetteEditDirty = true;
    closeIngEdit();
    renderRecetteEditNow_();
    return;
  }
  try {
    if (editingIngId) {
      const id = editingIngId; closeIngEdit();
      await updateDoc(doc(db, 'recetteIngredients', id), { name: name.slice(0, 200), base: rawQty, unit, rayon, updatedAt: serverTimestamp() });
    } else {
      const recetteId = openRecetteId; if (!recetteId) return;
      closeIngEdit();
      await addDoc(collection(db, 'recetteIngredients'), {
        householdId: activeHouseholdId,
        recetteId,
        name: name.slice(0, 200),
        base: rawQty,
        unit,
        rayon,
        mode: 'suivi',
        adj: 0,
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'recetteIngredients');
    errorToast('Erreur lors de l’enregistrement de l’ingrédient.');
  }
}

// ---------- Semainier (#120 vue calendrier, #121 interactions) ----------
let planCtx = null; // { recetteId, pers } quand la fiche recette est ouverte depuis un placement
const PLAN_MODE_KEY = 'courses-buenos-recettes-mode';
const PLAN_PERS_KEY = 'courses-buenos-plan-pers';
let recettesMode = 'liste';
try { if (localStorage.getItem(PLAN_MODE_KEY) === 'calendrier') recettesMode = 'calendrier'; } catch (_) {}
let planFrom = null, planTo = null; // fenêtre de jours affichée (ISO)
let planOpenDays = {}; // iso -> bool (défaut : aujourd'hui déplié, les autres repliés)
let planDidScroll = false;
let planMealChooserDate = null, planMealChooserForMove = null;
let planPickMealId = null;
let planMoveId = null;
let _planObserver = null;
// Dernier jour visible du calendrier : restauré au retour dans la vue (au
// lieu de repartir en haut), persisté entre sessions comme le mode.
const PLAN_ANCHOR_KEY = 'courses-buenos-plan-anchor';
let planAnchorDay = null;
try { planAnchorDay = localStorage.getItem(PLAN_ANCHOR_KEY) || null; } catch (_) {}
let _planWasHidden = true; // la vue calendrier était masquée au dernier rendu
let _planReturnScroll = null; // { y, from, to } — position du calendrier mémorisée à l'ouverture d'une fiche (#129)
let _planRecenterGuardUntil = 0; // anti-extension parasite juste après un recentrage (8e série)
let _planScrollTick = false;
let _lastDragEnd = 0; // fin du dernier glisser-déposer (anti-clic parasite)
function setPlanAnchor_(iso) {
  if (!iso || iso === planAnchorDay) return;
  planAnchorDay = iso;
  try { localStorage.setItem(PLAN_ANCHOR_KEY, iso); } catch (_) {}
}
function stickyHeadH_() {
  const st = document.querySelector('.sticky');
  return st ? st.offsetHeight : 64;
}
function scrollToPlanDay_(iso) {
  [0, 90].forEach((delay) => setTimeout(() => {
    const el = document.getElementById('plan-day-' + iso);
    if (el) window.scrollTo(0, Math.max(0, window.scrollY + el.getBoundingClientRect().top - stickyHeadH_() - 8));
  }, delay));
}
// #129 (point 1) : restauration du défilement exact mémorisé à
// l'ouverture d'une fiche — même double application différée que
// scrollToPlanDay_ (la mise en page se stabilise après le rendu), avec
// plafonnement à la hauteur réelle de la page reconstruite.
function restorePlanScrollY_(y) {
  [0, 90].forEach((delay) => setTimeout(() => {
    const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    window.scrollTo(0, Math.min(y, maxY));
  }, delay));
}
window.addEventListener('scroll', () => {
  if (_planScrollTick) return;
  _planScrollTick = true;
  requestAnimationFrame(() => {
    _planScrollTick = false;
    if (recettesMode !== 'calendrier' || currentView !== 'recettes' || openRecetteId) return;
    let anchor = null;
    const headH = stickyHeadH_();
    document.querySelectorAll('.plan-day').forEach((el) => {
      if (el.getBoundingClientRect().top <= headH + 12) anchor = el.id.replace('plan-day-', '');
    });
    if (anchor) setPlanAnchor_(anchor);
  });
}, { passive: true });

function planPers_() {
  try {
    const n = Math.round(Number(localStorage.getItem(PLAN_PERS_KEY)) || 4);
    return n >= 1 && n <= 99 ? n : 4;
  } catch (_) { return 4; }
}
function setPlanPers_(n) {
  try { localStorage.setItem(PLAN_PERS_KEY, String(Math.max(1, Math.min(99, Math.round(n) || 4)))); } catch (_) {}
}
function shiftIso_(iso, days) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}
function ensurePlanWindow_() {
  if (planFrom && planTo) return;
  const t = todayIso_();
  planFrom = shiftIso_(t, -7);
  planTo = shiftIso_(t, 15);
}
function planDays_() {
  const out = [];
  for (let d = planFrom; d <= planTo; d = shiftIso_(d, 1)) out.push(d);
  return out;
}
function planMealsOfDay(iso) {
  return DATA.planningMeals.filter((m) => m.date === iso)
    .sort((a, b) => mealTypeIdx(a.type) - mealTypeIdx(b.type) || a.ordre - b.ordre);
}
function planPlacementsOfMeal(mealId) {
  return DATA.planningPlacements.filter((p) => p.repasId === mealId)
    .sort((a, b) => {
      const ra = DATA.recettes.find((x) => x.id === a.recetteId);
      const rb = DATA.recettes.find((x) => x.id === b.recetteId);
      return recetteCatIdx(ra ? ra.categorie : '') - recetteCatIdx(rb ? rb.categorie : '') || a.ordre - b.ordre;
    });
}
function planMealById_(id) { return DATA.planningMeals.find((m) => m.id === id) || null; }

// Filtre « à acheter » de la vue calendrier (6e série, même principe que
// celui de la vue liste) : Toutes / Oui (à acheter seulement) / Non (pas
// à acheter). Règle posée par Ludovic : le passé n'est JAMAIS « à
// acheter » — un placement d'un jour passé ne compte pas comme à
// acheter, même s'il est coché.
let planBuyFilter = 'Toutes';
function setPlanBuyFilter(v) {
  planBuyFilter = ['Toutes', 'Oui', 'Non'].includes(v) ? v : 'Toutes';
  // 8e série : TOUT changement du filtre du calendrier recentre la vue
  // sur aujourd'hui (recenterPlanToday_) — y compris le retour à
  // « Toutes », qui laissait la fenêtre et le défilement sur des dates
  // lointaines après un usage du filtre.
  recenterPlanToday_();
}

// 7e série : en vue calendrier, le panneau de filtres vit dans l'en-tête
// épinglé (#planFilters, sous le basculeur Liste/Calendrier et le résumé
// des filtres) — le calendrier défile à l'infini dans les deux sens, un
// panneau rendu en haut du contenu défilant serait inatteignable (retour
// de Ludovic : « je ne peux jamais aller en haut vu que c'est infini »).
// Le panneau ne contient que le filtre propre au calendrier (« à
// acheter », trois états), en mode calendrier, hors fiche recette. La
// vue liste garde son panneau (#filtersRecettes) et son comportement.
// 9e série : cette ligne est désormais TOUJOURS visible en mode
// calendrier — elle ne contient qu'un seul filtre, le bouton
// « Filtres » qui la dépliait/repliait est donc inutile (retour de
// Ludovic : « laisse-la en fixe, ça ne prend pas plus de place que la
// ligne qui contient le bouton filtre »). Le bouton « Filtres » ne
// pilote plus cette ligne, et le résumé des filtres (#filterSummary)
// ne le rend plus en mode calendrier (cf. updateSummary).
// 10e série : le résumé des filtres n'est même plus affiché en mode
// calendrier (cf. updateSummary) — cette ligne de puces est la seule
// chrome de filtre du calendrier.
function syncPlanFiltersUi_() {
  const el = $('planFilters');
  if (!el) return;
  const showPanel = currentView === 'recettes' && recettesMode === 'calendrier' && !openRecetteId;
  el.style.display = showPanel ? '' : 'none';
  if (!showPanel) return;
  el.innerHTML = '<div class="flabel">À acheter</div><div class="chips" role="group" aria-label="Filtre à acheter">' +
    [['Toutes', 'Toutes'], ['Oui', 'À acheter'], ['Non', 'Pas à acheter']].map(([v, l]) =>
      `<button type="button" class="chip${planBuyFilter === v ? ' on' : ''}" onclick="setPlanBuyFilter('${v}')">${l}</button>`).join('') +
    '</div>';
}
function planIsBuy_(p, iso, today) { return p.aAcheter === true && iso >= today; }
function planVisiblePlacements_(mealId, iso, today) {
  const pls = planPlacementsOfMeal(mealId);
  if (planBuyFilter === 'Toutes') return pls;
  const want = planBuyFilter === 'Oui';
  return pls.filter((p) => planIsBuy_(p, iso, today) === want);
}

function setRecettesMode(m) {
  recettesMode = m === 'calendrier' ? 'calendrier' : 'liste';
  try { localStorage.setItem(PLAN_MODE_KEY, recettesMode); } catch (_) {}
  planDidScroll = false;
  render();
}

function planDaySummary_(iso) {
  const meals = planMealsOfDay(iso);
  if (!meals.length) return 'Rien de planifié';
  const today = todayIso_();
  const filtering = planBuyFilter !== 'Toutes';
  const parts = [];
  meals.forEach((m) => {
    const names = planVisiblePlacements_(m.id, iso, today).map((p) => {
      const r = DATA.recettes.find((x) => x.id === p.recetteId);
      return r ? r.recette : '?';
    });
    // Filtre actif : un repas sans placement visible sort du résumé.
    if (filtering && !names.length) return;
    parts.push(`${MEAL_ICONS[m.type] || ''} ${m.type}${names.length ? ' : ' + names.join(', ') : ''}`);
  });
  return parts.length ? parts.join(' · ') : 'Rien de planifié';
}

// Retour de test (3e série, icône revue ensuite à la demande de
// Ludovic) : le « pris / pas pris » se lit d'un coup d'œil sur le
// caddie de la vue Courses — caddie simple quand ce n'est pas pris
// (pas barré), caddie coché (pastille ✓ verte, CSS .on) quand c'est
// pris. Remplace les cases à cocher des placements et de la journée
// entière.
function basketBtnHtml_(taken, onclickJs, title, small) {
  return `<button type="button" class="basketbtn${small ? ' sm' : ''} ${taken ? 'on' : 'off'}" title="${esc(title)}" aria-label="${esc(title)}" aria-pressed="${taken ? 'true' : 'false'}" onclick="${onclickJs}">🛒</button>`;
}

function planDayHtml_(iso, today) {
  const meals = planMealsOfDay(iso);
  const open = planOpenDays[iso] !== undefined ? planOpenDays[iso] : iso === today;
  // 6e série : filtre « à acheter » — les placements visibles sont ceux
  // du filtre ; un jour qui ne contient plus rien après filtrage n'est
  // pas affiché du tout (chaîne vide), et un repas sans placement
  // visible est sauté. Sans filtre, visible = tout (comportement
  // inchangé des séries précédentes).
  const filtering = planBuyFilter !== 'Toutes';
  const visByMeal = meals.map((m) => planVisiblePlacements_(m.id, iso, today));
  const allPl = visByMeal.flat();
  if (filtering && !allPl.length) return '';
  const allChecked = allPl.length > 0 && allPl.every((p) => p.aAcheter);
  // 9e série (ergonomie) : jour replié, toute la carte déplie au clic
  // (expandPlanDay_) — pas seulement la ligne de date.
  let html = `<div class="plan-day${iso === today ? ' today' : ''}" id="plan-day-${iso}" data-droptarget="day" data-date="${iso}"${open ? '' : ` onclick="expandPlanDay_(event,'${iso}')"`}>` +
    `<div class="plan-day-head">` +
      `<button type="button" class="plan-day-toggle" onclick="togglePlanDay('${iso}')"><span class="plan-day-title">${fmtDay(iso).j} ${fmtDay(iso).s}${iso === today ? ' · Aujourd’hui' : ''}</span><span class="plan-day-chev">${open ? '▾' : '▸'}</span></button>` +
      (allPl.length ? basketBtnHtml_(allChecked, `togglePlanDayBuy('${iso}',${!allChecked})`, 'Prendre / retirer toute la journée dans le récap', true) : '') +
      `<button type="button" class="part-add-btn" title="Ajouter un repas" aria-label="Ajouter un repas" onclick="openPlanMealChooser('${iso}')">＋</button>` +
    `</div>`;
  if (!open) {
    html += `<div class="plan-day-summary">${esc(planDaySummary_(iso))}</div>`;
  } else if (!meals.length) {
    html += `<div class="count">Rien ce jour-là. Touche ＋ pour ajouter un repas.</div>`;
  } else {
    meals.forEach((m, mi) => {
      const pls = visByMeal[mi];
      // Filtre actif : un repas sans placement visible est sauté (il
      // n'est pas « vide » pour autant — ni ligne d'ajout, ni corbeille).
      if (filtering && !pls.length) return;
      html += `<div class="plan-meal" data-droptarget="meal" data-meal-id="${esc(m.id)}"><div class="plan-meal-head"><span class="plan-meal-title">${MEAL_ICONS[m.type] || ''} ${esc(m.type)}</span>` +
        // #129 (point 4) : cuisiner tout le repas — dès qu'il contient
        // au moins un placement (liste complète, pas le sous-ensemble
        // du filtre « à acheter » : la session enchaîne TOUTES les
        // recettes du repas).
        (planPlacementsOfMeal(m.id).length ? `<button type="button" class="plan-cook-btn" title="Cuisiner tout le repas" aria-label="Cuisiner tout le repas" onclick="openCookMeal('${jsStr(m.id)}')">${CHEF_HAT_SVG_}<span>Cuisiner</span></button>` : '') +
        `<button type="button" class="part-add-btn" title="Ajouter une recette" aria-label="Ajouter une recette" onclick="openPlanPick('${jsStr(m.id)}')">＋</button>` +
        (pls.length ? '' : `<button type="button" class="delbtn" title="Supprimer ce repas vide" aria-label="Supprimer ce repas vide" onclick="askDeletePlanMeal('${jsStr(m.id)}')">🗑</button>`) +
        `</div>`;
      if (!pls.length) html += '<div class="count">Aucune recette — touche ＋ pour en placer une.</div>';
      pls.forEach((p) => {
        const r = DATA.recettes.find((x) => x.id === p.recetteId);
        if (!r) return;
        // Ligne épurée (retours de test) : panier « à acheter » tout à
        // gauche, aucun autre bouton — le tap ouvre la fiche recette où
        // vivent les actions du placement (personnes, déplacer, retirer).
        // Appui long = glisser. 3e série : plus de type de plat affiché,
        // nombre de personnes à la suite du nom, sans le mot « pers. ».
        // 6e série : placement au panier → bouton 🧾 en bout de ligne
        // pour choisir LES ingrédients à mettre dans le panier (popup
        // openPlanIngs) ; un compteur n/m signale une sélection partielle.
        // 7e série : la popup permet aussi d'ajuster les quantités — un
        // « ✎ » signale des ajustements sans exclusion.
        // C'est un <button> : le moteur de glisser ignore les boutons.
        const pIngs = ingsOf(r.id);
        const pExcl = Array.isArray(p.ingredientsExclus) ? p.ingredientsExclus : [];
        const pSel = pIngs.filter((i) => !pExcl.includes(i.id)).length;
        const pHasAj = p.ingredientsAjustes && typeof p.ingredientsAjustes === 'object' && Object.keys(p.ingredientsAjustes).length > 0;
        const pBadge = pExcl.length ? `<span class="plan-ings-n">${pSel}/${pIngs.length}</span>` : (pHasAj ? '<span class="plan-ings-n">✎</span>' : '');
        const pThumb = recettePrimaryPhoto_(r, 'thumb');
        html += `<div class="item plan-row" data-dragkey="placement:${esc(p.id)}" onpointerdown="dragPointerDown(event,'placement','${jsStr(p.id)}')">` +
          `<span class="pc-drag-handle" aria-hidden="true" title="Glisser pour déplacer">⋮⋮</span>` +
          basketBtnHtml_(p.aAcheter, `togglePlacementBuy('${jsStr(p.id)}',${!p.aAcheter})`, p.aAcheter ? 'Retirer du récap' : 'À acheter (récap)') +
          `<div class="grow plan-row-main" onclick="openRecetteFromPlanning('${jsStr(p.id)}')"><div class="name">${pThumb ? `<img class="plan-thumb" loading="lazy" src="${esc(pThumb)}" alt=""> ` : `${iconRecette(r)} `}${esc(r.recette)} <span class="plan-pers">👥 ${p.personnes}</span></div></div>` +
          `<button type="button" class="pc-move-btn" title="Déplacer vers un autre repas" aria-label="Déplacer cette recette" onclick="event.stopPropagation();openPlanMove('${jsStr(p.id)}')">⇄</button>` +
          (p.aAcheter ? `<button type="button" class="plan-ings-btn" title="Ouvrir la fiche et choisir les ingrédients pour le panier" aria-label="Ouvrir la fiche et choisir les ingrédients pour le panier" onclick="openRecetteFromPlanning('${jsStr(p.id)}')">🧾${pBadge}</button>` : '') +
        `</div>`;
      });
      html += '</div>';
    });
  }
  return html + '</div>';
}

function renderPlanning() {
  const body = $('viewPlanningBody');
  if (!body) return;
  // Geste de glisser en attente ou actif : ne pas reconstruire le DOM
  // sous le doigt (la source et les cibles de dépôt seraient remplacées) ;
  // le rendu est rattrapé à la fin du geste (dragPointerUp_).
  if (_drag) { _planRenderDeferred = true; return; }
  const isCal = recettesMode === 'calendrier' && currentView === 'recettes' && !openRecetteId;
  const listBox = $('listRecettes');
  const count = $('countRecettes');
  const filters = $('viewRecettes');
  const toggle = $('recettesModeToggle');
  if (toggle) {
    const isListe = recettesMode === 'liste';
    toggle.innerHTML =
      `<div class="segctl-track" role="tablist" aria-label="Mode d’affichage des recettes">` +
        `<button type="button" role="tab" aria-selected="${isListe ? 'true' : 'false'}" class="${isListe ? 'on' : ''}" onclick="setRecettesMode('liste')">☰ Liste</button>` +
        `<button type="button" role="tab" aria-selected="${!isListe ? 'true' : 'false'}" class="${!isListe ? 'on' : ''}" onclick="setRecettesMode('calendrier')">🗓️ Calendrier</button>` +
      `</div>`;
  }
  body.style.display = isCal ? '' : 'none';
  // Retour de test (4e série) : tant qu'une fiche recette est ouverte,
  // les filtres et la liste ne doivent JAMAIS réapparaître. Le stepper
  // personnes de la fiche écrit dans Firestore → instantané → render()
  // → cette fonction remettait `#viewRecettes` à `display:''` dès que le
  // mode n'était pas « calendrier », fiche ouverte ou non. On force donc
  // le masquage de toute la chrome de la vue liste quand une fiche est
  // ouverte ; seul le rendu de la fiche a lieu.
  const ficheOpen = !!openRecetteId;
  const recBody = $('viewRecettesBody');
  if (toggle) toggle.style.display = (currentView === 'recettes' && !ficheOpen) ? '' : 'none';
  if (recBody && ficheOpen) recBody.style.display = 'none';
  if (listBox) listBox.style.display = (isCal || ficheOpen) ? 'none' : '';
  if (count) count.style.display = (isCal || ficheOpen) ? 'none' : '';
  if (filters && currentView === 'recettes') filters.style.display = (isCal || ficheOpen) ? 'none' : '';
  const todayBtn = $('planTodayBtn');
  if (todayBtn) todayBtn.style.display = isCal ? '' : 'none';
  // 7e série : le panneau de filtres du calendrier (#planFilters, en-tête
  // épinglé) suit le même cycle de visibilité que le reste de la chrome.
  syncPlanFiltersUi_();
  if (!isCal) {
    _planWasHidden = true;
    if (_planObserver) { _planObserver.disconnect(); _planObserver = null; }
    return;
  }
  if (!initialLoaded.planningMeals || !initialLoaded.planningPlacements || !initialLoaded.recettes) {
    body.innerHTML = skeletonHtml(4);
    return;
  }
  ensurePlanWindow_();
  const today = todayIso_();
  // Au premier affichage et à chaque retour dans la vue (bascule Liste /
  // Calendrier, changement d'onglet), on revient sur le dernier jour
  // consulté — pas en haut du calendrier — en recentrant la fenêtre de
  // jours sur lui s'il en est sorti.
  const restore = !planDidScroll || _planWasHidden;
  let target = today;
  if (restore && planAnchorDay && /^\d{4}-\d{2}-\d{2}$/.test(planAnchorDay)) {
    target = planAnchorDay;
    if (target < planFrom || target > planTo) {
      planFrom = shiftIso_(target, -7);
      planTo = shiftIso_(target, 15);
    }
  }
  // 6e série : filtre « à acheter » trois états, comme la vue liste.
  // 7e série : sa rangée de puces a quitté le haut du contenu défilant —
  // inatteignable en défilement infini — pour le panneau #planFilters de
  // l'en-tête épinglé (syncPlanFiltersUi_). Quand le filtre est actif et
  // qu'aucun jour ne contient rien sur la fenêtre chargée, on n'arme
  // PAS les sentinelles : la liste vide les rendrait toutes visibles et
  // l'observateur étendrait la fenêtre en boucle.
  let html = '<div class="plan-sentinel" id="planSentinelTop"></div>';
  let renderedDays = 0;
  planDays_().forEach((iso) => { const h = planDayHtml_(iso, today); if (h) renderedDays++; html += h; });
  html += '<div class="plan-sentinel" id="planSentinelBottom"></div>';
  if (planBuyFilter !== 'Toutes' && !renderedDays) {
    html += '<div class="count">Aucun jour à afficher avec ce filtre sur la période chargée.</div>';
  }
  body.innerHTML = html;
  if (planBuyFilter !== 'Toutes' && !renderedDays) {
    if (_planObserver) { _planObserver.disconnect(); _planObserver = null; }
  } else {
    bindPlanSentinels_();
  }
  if (restore) {
    planDidScroll = true;
    _planWasHidden = false;
    // #129 (point 1) : retour d'une fiche ouverte par-dessus le
    // calendrier — si la fenêtre de jours n'a pas bougé depuis la
    // capture (openRecette), on restaure le défilement EXACT d'avant
    // l'ouverture, pas seulement le haut du jour ancre. La garde
    // anti-extension (même mécanisme que le recentrage, 8e série)
    // couvre l'application du défilement : à la réouverture, le
    // défilement hérité est en haut de page et la sentinelle haute
    // étendrait la fenêtre (en décalant toutes les coordonnées) avant
    // que la restauration ait eu lieu. Si la fenêtre a changé entre
    //-temps, repli sur l'alignement du jour ancre, comme avant.
    const saved = _planReturnScroll;
    _planReturnScroll = null;
    if (saved && saved.from === planFrom && saved.to === planTo) {
      _planRecenterGuardUntil = Date.now() + 500;
      restorePlanScrollY_(saved.y);
    } else {
      scrollToPlanDay_(target);
    }
  }
}

function bindPlanSentinels_() {
  if (_planObserver) _planObserver.disconnect();
  if (typeof IntersectionObserver === 'undefined') { _planObserver = null; return; }
  _planObserver = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      if (en.target.id === 'planSentinelTop') extendPlan_(-1);
      else if (en.target.id === 'planSentinelBottom') extendPlan_(1);
    });
  }, { rootMargin: '400px 0px' });
  const top = $('planSentinelTop'), bottom = $('planSentinelBottom');
  if (top) _planObserver.observe(top);
  if (bottom) _planObserver.observe(bottom);
}

function extendPlan_(dir) {
  ensurePlanWindow_();
  if (!_drag && Date.now() < _planRecenterGuardUntil) return;
  if (_drag) {
    // Pendant un geste (en attente ou actif), l'auto-défilement peut
    // déclencher la sentinelle : on étend la fenêtre sans reconstruire
    // (rendu différé à la fin du geste).
    if (dir < 0) planFrom = shiftIso_(planFrom, -14); else planTo = shiftIso_(planTo, 14);
    _planRenderDeferred = true;
    return;
  }
  if (dir < 0) {
    const prevH = document.documentElement ? document.documentElement.scrollHeight : 0;
    planFrom = shiftIso_(planFrom, -14);
    render();
    const newH = document.documentElement ? document.documentElement.scrollHeight : 0;
    if (newH > prevH) window.scrollBy(0, newH - prevH);
  } else {
    planTo = shiftIso_(planTo, 14);
    render();
  }
}

// Recentrage déterministe du calendrier sur aujourd'hui : fenêtre
// −7 j / +15 j recréée, jour courant déplié et ancré, défilement sur le
// jour courant (même cible que la restauration d'ancre : décalage =
// hauteur de l'en-tête épinglé — scrollIntoView collait le haut du jour
// sous l'en-tête, « on arrive une ligne trop bas », 2e série).
// Utilisé par le bouton « Aujourd'hui », par tout changement du filtre
// « à acheter » et par « Réinitialiser » en mode calendrier (8e série) :
// en mode filtré, les jours sans rien ne sont pas rendus, la page est
// courte et les sentinelles restent dans la zone d'observation — la
// fenêtre s'étendait alors en boucle (mesuré au banc : 849 jours après
// un aller-retour de filtre) ; sans recentrage, le retour à « Toutes »
// affichait des dates lointaines, passées ou futures.
function recenterPlanToday_() {
  const t = todayIso_();
  // #129 (point 1) : un recentrage volontaire (filtre, « Aujourd'hui »,
  // « Réinitialiser ») prime sur une restauration de retour de fiche
  // encore en attente — on l'efface pour qu'elle ne soit pas consommée
  // par le rendu de ce recentrage.
  _planReturnScroll = null;
  // Pendant le recentrage, la position de défilement héritée (parfois
  // très loin dans la fenêtre dérivée) dépasse la hauteur de la
  // nouvelle page : le navigateur la rabat en bas, la sentinelle basse
  // devient visible et étendrait la fenêtre fraîche de +14 j. On
  // désarme les extensions un court instant, le temps que le
  // défilement sur le jour courant soit appliqué.
  _planRecenterGuardUntil = Date.now() + 500;
  planFrom = shiftIso_(t, -7);
  planTo = shiftIso_(t, 15);
  planOpenDays[t] = true;
  planDidScroll = true;
  setPlanAnchor_(t);
  render();
  scrollToPlanDay_(t);
}

function planToday() {
  recenterPlanToday_();
}

function togglePlanDay(iso) {
  const today = todayIso_();
  const cur = planOpenDays[iso] !== undefined ? planOpenDays[iso] : iso === today;
  planOpenDays[iso] = !cur;
  setPlanAnchor_(iso);
  render();
}

// 9e série (ergonomie) : le « bug des repas qui n'apparaissent pas »
// était une affordance — le jour replié ne se dépliait qu'au clic sur
// la ligne de date, alors que l'utilisateur touche naturellement la
// ligne de résumé des repas (« 🌙 Dîner : Lasagne bolognaise »), qui
// ne réagissait pas. La carte d'un jour replié porte donc ce
// gestionnaire (rendu seulement quand le jour est replié) : tout clic
// sur la carte déplie le jour. Deux gardes : un clic sur un bouton de
// la carte (date, panier de journée, ＋) garde son geste propre — pas
// de dépliage parasite, pas de double basculement via le bouton de la
// date — et le clic qui conclut un glisser-déposer (dépôt sur le jour)
// ne déplie pas. La sémantique du repliage d'un jour déplié est
// inchangée : la ligne de date seule, comme avant.
function expandPlanDay_(ev, iso) {
  if (ev && ev.target && ev.target.closest && ev.target.closest('button')) return;
  if (Date.now() - _lastDragEnd < 350) return; // fin d'un glisser : pas de dépliage parasite
  togglePlanDay(iso);
}

function openPlanMealChooser(iso, forMoveId) {
  planMealChooserDate = iso;
  planMealChooserForMove = forMoveId || null;
  $('planMealTitle').textContent = `Repas du ${fmtDay(iso).j} ${fmtDay(iso).s}`;
  $('planMealTypes').innerHTML = MEAL_TYPES.map((t) => (
    `<button type="button" class="plan-type-btn" onclick="choosePlanMealType('${jsStr(t)}')">${MEAL_ICONS[t] || ''} ${esc(t)}</button>`
  )).join('');
  $('planMealOverlay').style.display = 'flex';
}
function closePlanMealChooser() { $('planMealOverlay').style.display = 'none'; planMealChooserDate = null; planMealChooserForMove = null; }

async function choosePlanMealType(type) {
  const date = planMealChooserDate;
  const forMove = planMealChooserForMove;
  closePlanMealChooser();
  if (!date || !MEAL_TYPES.includes(type)) return;
  // Déplier le jour AVANT l'écriture : le snapshot local (compensation de
  // latence) peut re-rendre avant la fin de l'await addDoc — sans ça, le
  // jour se rendait replié et le repas fraîchement créé n'apparaissait
  // qu'en résumé, sans son bouton ＋ d'ajout de recette (retour de test,
  // 2e série).
  planOpenDays[date] = true;
  setPlanAnchor_(date);
  try {
    const ordre = DATA.planningMeals.filter((m) => m.date === date).length;
    const ref = await addDoc(collection(db, 'planningMeals'), {
      householdId: activeHouseholdId,
      date,
      type,
      ordre,
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    planOpenDays[date] = true;
    setPlanAnchor_(date);
    if (forMove) {
      // Le repas vient d'être créé pour accueillir le placement déplacé.
      setTimeout(() => doPlanMove(forMove, ref.id), 60);
    }
    render();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'planningMeals');
    errorToast('Impossible de créer le repas.');
  }
}

async function askDeletePlanMeal(mealId) {
  const m = planMealById_(mealId); if (!m) return;
  if (planPlacementsOfMeal(mealId).length) { msg('Repas non vide : retire d’abord ses recettes.'); return; }
  confirmCallback = async () => {
    try { await deleteDoc(doc(db, 'planningMeals', mealId)); }
    catch (err) { handleFirestoreError(err, OperationType.DELETE, 'planningMeals'); errorToast('Suppression du repas impossible.'); }
  };
  deleteTarget = null;
  $('confirmTitle').textContent = 'Supprimer ce repas ?';
  $('confirmText').textContent = `Le repas « ${m.type} » du ${fmtRecetteDate(m.date)} (vide) sera supprimé du semainier.`;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}

function openPlanPick(mealId) {
  planPickMealId = mealId;
  const m = planMealById_(mealId); if (!m) return;
  $('planPickTitle').textContent = `Ajouter au ${m.type} du ${fmtDay(m.date).j} ${fmtDay(m.date).s}`;
  const inp = $('planPickSearch');
  if (inp) inp.value = '';
  renderPlanPickList();
  $('planPickOverlay').style.display = 'flex';
  setTimeout(() => { if (inp) inp.focus(); }, 40);
}
function closePlanPick() { $('planPickOverlay').style.display = 'none'; planPickMealId = null; }
function renderPlanPickList() {
  const box = $('planPickList'); if (!box) return;
  const q = findNorm(($('planPickSearch') ? $('planPickSearch').value : '').trim());
  const list = DATA.recettes
    .filter((r) => !q || findNorm(r.recette).includes(q))
    .sort((a, b) => recetteCatIdx(a.categorie) - recetteCatIdx(b.categorie) || a.recette.localeCompare(b.recette, 'fr'));
  if (!list.length) { box.innerHTML = '<div class="count">Aucune recette trouvée.</div>'; return; }
  let html = '', lastCat = null;
  list.forEach((r) => {
    if (r.categorie !== lastCat) { lastCat = r.categorie; html += `<div class="rayonhead">${iconRecette(r)} ${esc(r.categorie || 'Recettes')}</div>`; }
    const th = recettePrimaryPhoto_(r, 'thumb');
    html += `<button type="button" class="import-recette-row" onclick="pickPlanRecette('${jsStr(r.id)}')">${th ? `<img class="pick-thumb" loading="lazy" src="${esc(th)}" alt="">` : `<span>${iconRecette(r)}</span>`}<span class="ir-name">${esc(r.recette)}</span><span class="ir-meta">${ingsOf(r.id).length} ing.</span></button>`;
  });
  box.innerHTML = html;
}

async function pickPlanRecette(recetteId) {
  const mealId = planPickMealId;
  const m = planMealById_(mealId);
  if (!m) { closePlanPick(); return; }
  closePlanPick();
  try {
    const ordre = DATA.planningPlacements.filter((p) => p.repasId === mealId).length;
    await addDoc(collection(db, 'planningPlacements'), {
      householdId: activeHouseholdId,
      repasId: mealId,
      date: m.date,
      recetteId,
      personnes: planPers_(),
      aAcheter: false,
      ordre,
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    planOpenDays[m.date] = true;
    setPlanAnchor_(m.date);
    msg('Recette placée dans le semainier');
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'planningPlacements');
    errorToast('Impossible de placer la recette.');
  }
}

// ---------- Fiche recette : « Ajouter une date » (4e série) ----------
// Le bouton de la fiche ouvre le choix d'une date et d'un repas, puis
// crée l'occurrence (placement) dans le semainier — le repas du jour est
// créé au besoin. C'est ce flux qui remplace l'ancien champ « date » de
// la recette, retiré de la fiche.
let planAddRecetteId = null;
function openPlanAddFromFiche() {
  const r = DATA.recettes.find((x) => x.id === openRecetteId); if (!r) return;
  planAddRecetteId = r.id;
  $('planAddTitle').textContent = `Ajouter « ${r.recette} » au semainier`;
  const inp = $('planAddDate');
  if (inp) inp.value = todayIso_();
  $('planAddTypes').innerHTML = MEAL_TYPES.map((t) => (
    `<button type="button" class="plan-type-btn" onclick="choosePlanAddMeal('${jsStr(t)}')">${MEAL_ICONS[t] || ''} ${esc(t)}</button>`
  )).join('');
  $('planAddOverlay').style.display = 'flex';
}
function closePlanAdd() { $('planAddOverlay').style.display = 'none'; planAddRecetteId = null; }
async function ensurePlanMeal_(date, type) {
  // S'il existe déjà un repas de ce type ce jour-là, on place dedans ;
  // sinon on le crée (plusieurs repas d'un même type restent possibles
  // via le calendrier, mais ce flux évite les doublons).
  const existing = DATA.planningMeals.find((m) => m.date === date && m.type === type);
  if (existing) return existing.id;
  const ordre = DATA.planningMeals.filter((m) => m.date === date).length;
  const ref = await addDoc(collection(db, 'planningMeals'), {
    householdId: activeHouseholdId,
    date,
    type,
    ordre,
    createdByUid: currentUser.uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}
async function choosePlanAddMeal(type) {
  const recetteId = planAddRecetteId;
  const inp = $('planAddDate');
  const date = inp && /^\d{4}-\d{2}-\d{2}$/.test(inp.value) ? inp.value : todayIso_();
  closePlanAdd();
  if (!recetteId || !MEAL_TYPES.includes(type)) return;
  // Déplier le jour et l'ancrer avant l'écriture (même précaution que
  // choosePlanMealType : le snapshot local re-rend aussitôt).
  planOpenDays[date] = true;
  setPlanAnchor_(date);
  try {
    const mealId = await ensurePlanMeal_(date, type);
    const ordre = DATA.planningPlacements.filter((p) => p.repasId === mealId).length;
    const newRef = await addDoc(collection(db, 'planningPlacements'), {
      householdId: activeHouseholdId,
      repasId: mealId,
      date,
      recetteId,
      personnes: planPers_(),
      aAcheter: false,
      ordre,
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    if (openRecetteId === recetteId) ficheSelectedPlacementId = newRef.id;
    msg(`Placée au ${type} du ${fmtRecetteDate(date)}`);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'planningPlacements');
    errorToast('Impossible de placer la recette.');
  }
}

async function togglePlacementBuy(id, v) {
  try {
    await updateDoc(doc(db, 'planningPlacements', id), { aAcheter: v === true, updatedAt: serverTimestamp() });
    return true;
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `planningPlacements/${id}`);
    errorToast('Erreur de mise à jour du placement.');
    return false;
  }
}

async function togglePlanDayBuy(iso, v) {
  const batch = writeBatch(db);
  let n = 0;
  planMealsOfDay(iso).forEach((m) => planPlacementsOfMeal(m.id).forEach((p) => {
    batch.update(doc(db, 'planningPlacements', p.id), { aAcheter: v === true, updatedAt: serverTimestamp() });
    n++;
  }));
  if (!n) return;
  try { await batch.commit(); }
  catch (err) { handleFirestoreError(err, OperationType.UPDATE, 'planningPlacements'); errorToast('Erreur de mise à jour de la journée.'); }
}

// ---------- Sélection des ingrédients d'un placement (6e série, 7e série) ----------
// Quand un placement est au panier, le bouton 🧾 en bout de ligne ouvre
// cette popup. 6e série : liste d'ingrédients cochables, sélection
// propre au placement stockée en EXCLUSIONS (champ `ingredientsExclus` :
// les identifiants des ingrédients à NE PAS mettre dans le panier) —
// défaut : aucun exclu = tous pris, et un ingrédient ajouté plus tard à
// la recette est inclus par défaut.
// 7e série (demande de Ludovic) : la popup reprend la VUE DE LA FICHE
// RECETTE (lignes .ingline : quantité par personne, badge ×N ou
// « ajusté », steppers 0 / − / total / ＋) pour AJUSTER LES QUANTITÉS
// pour ce placement, en plus d'inclure/exclure. Les ajustements vivent
// dans le champ `ingredientsAjustes` du placement : carte
// { identifiant d'ingrédient : quantité TOTALE à acheter pour ce
// placement, dans l'unité de l'ingrédient }. Priorité du récap
// (buildRecapData et API agents, calcul partagé planIngQty_) :
// exclu → ignoré ; ajusté → la quantité ajustée ; sinon la règle de la
// recette (ingrédient « ajusté » → sa quantité absolue, sinon
// quantité par personne × personnes du placement).
// La poubelle de la fiche n'est PAS reprise : elle supprimerait
// l'ingrédient de la recette ; ici l'exclusion passe par la case à cocher.
// #133 (demande de Ludovic) : la fenêtre devient la SESSION
// « Ingrédients à acheter » — navigable entre toutes les recettes à
// commander du futur par swipe progressif et flèches ‹ › avec
// compteur « n / total », en réutilisant le carrousel de la session
// de cuisine (#131 : piste, seuils, rebouclage, garde anti-clic).
// En-tête refait : titre fixe « Ingrédients à acheter », nom de la
// recette seul, date et repas en plus gros, stepper personnes du
// placement, badge n/m des ingrédients cochés ; boutons
// « Tout cocher » / « Tout décocher » côte à côte en demi-largeur,
// portée limitée à la recette affichée ; bouton « 0 » retiré et
// plancher du stepper − à une part d'une personne (descendre à 0 =
// décocher) ; mention « Rien à acheter pour cette recette » quand
// tout est décoché.
function planIngQty_(p, ing) {
  const aj = p.ingredientsAjustes;
  if (aj && typeof aj === 'object' && Object.prototype.hasOwnProperty.call(aj, ing.id)) {
    const v = aj[ing.id];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000000) return v;
  }
  return (Number(ing.base) || 0) * p.personnes;
}
// Quantité « naturelle » d'un ingrédient pour un placement (#136 : ne
// dépend plus de ing.mode/ing.adj de la fiche recette).
function planIngNaturalQty_(p, ing) {
  return (Number(ing.base) || 0) * p.personnes;
}
let planIngsId = null;
// ---------- #133 : session « Ingrédients à acheter » ----------
// Ensemble parcouru : tous les placements futurs (aujourd'hui
// compris) qui affichent le bouton 🧾 dans le calendrier. Le
// prédicat du bouton est `aAcheter` sur la ligne du placement (le
// panier de journée écrit aAcheter sur chaque placement du jour :
// le « via sa journée » est donc déjà matérialisé dans le champ),
// et la ligne n'existe que si la recette existe. Tri « comme le
// calendrier » : jours croissants, repas de planMealsOfDay (type
// puis ordre), placements de planPlacementsOfMeal (catégorie de la
// recette puis ordre) — les mêmes fonctions que l'affichage.
let planIngsSession = null; // { items: [placementId...], idx }
let _planIngsStage = null; // scène de swipe en cours (miroir de _cookStage)
let _planIngsSwipeAt = 0; // fin du dernier glissement (anti-clic parasite, miroir de _cookSwipeAt)
let _planIngsRenderDeferred = false; // un rendu a été demandé pendant un geste

function planIngsSessionItems_() {
  const today = todayIso_();
  const inSet = (p) => p.aAcheter === true && p.date >= today && DATA.recettes.some((r) => r.id === p.recetteId);
  const dates = [...new Set(DATA.planningPlacements.filter(inSet).map((p) => p.date))].sort();
  const out = [];
  dates.forEach((iso) => {
    planMealsOfDay(iso).forEach((m) => {
      planPlacementsOfMeal(m.id).forEach((p) => { if (inSet(p)) out.push(p.id); });
    });
  });
  return out;
}

function openPlanIngs(placementId) {
  const items = planIngsSessionItems_();
  let idx = items.indexOf(placementId);
  if (idx < 0) {
    // Placement hors ensemble : le bouton 🧾 est aussi affiché sur
    // les jours passés, que la session ne parcourt pas — ce placement
    // ouvre alors la session en tête, et le swipe enchaîne sur les
    // recettes à commander du futur.
    items.unshift(placementId);
    idx = 0;
  }
  planIngsSession = { items, idx };
  planIngsId = placementId;
  renderPlanIngs();
  const ov = $('planIngsOverlay');
  if (ov) ov.style.display = 'flex';
  fixPlanIngsHeight_();
  bindPlanIngsSwipe_();
}
// Hauteur de fenêtre FIXE pour toute la session (ajustement
// post-test : la fenêtre ne doit pas être retaillée quand on
// swipe). À l'ouverture, chaque page de la session est mesurée
// (rendus synchrones dans le corps, avant le premier paint) et la
// hauteur du corps est figée à celle de la plus grande page. La
// hauteur est bornée par la hauteur maximale de la feuille
// (max-height) : l'espace des éléments fixes (titre, navigation,
// bouton Fermer, marges de la feuille) est retranché, et si la
// plus grande page dépasse malgré tout, le corps défile alors
// intérieurement (overflow-y: auto) au lieu d'être retaillé.
function fixPlanIngsHeight_() {
  const body = $('planIngsBody');
  const ov = $('planIngsOverlay');
  if (!body || !ov || !planIngsSession) return;
  body.style.height = '';
  body.style.overflowY = '';
  let maxH = 0;
  planIngsSession.items.forEach((id) => {
    const p = DATA.planningPlacements.find((x) => x.id === id);
    const r = p && DATA.recettes.find((x) => x.id === p.recetteId);
    if (!p || !r) return;
    body.innerHTML = planIngsPageHtml_(p, r);
    if (body.scrollHeight > maxH) maxH = body.scrollHeight;
  });
  renderPlanIngs(); // restaure la page d'ouverture
  if (!maxH) return;
  let cap = Infinity;
  const sheet = ov.querySelector('.sheet');
  if (sheet) {
    const maxSheet = parseFloat(getComputedStyle(sheet).maxHeight);
    if (Number.isFinite(maxSheet) && maxSheet > 0) {
      const others = sheet.scrollHeight - body.scrollHeight;
      cap = Math.max(0, maxSheet - others);
    }
  }
  body.style.height = Math.min(maxH, cap) + 'px';
  body.style.overflowY = maxH > cap ? 'auto' : '';
}
function closePlanIngs() {
  const ov = $('planIngsOverlay');
  if (ov) ov.style.display = 'none';
  const body = $('planIngsBody');
  if (body) { body.style.height = ''; body.style.overflowY = ''; }
  planIngsId = null;
  planIngsSession = null;
  _planIngsStage = null;
  _planIngsRenderDeferred = false;
}
function renderPlanIngs() {
  const body = $('planIngsBody');
  if (!body) return;
  const p = DATA.planningPlacements.find((x) => x.id === planIngsId);
  if (!p) { closePlanIngs(); return; }
  const r = DATA.recettes.find((x) => x.id === p.recetteId);
  if (!r) { closePlanIngs(); return; }
  // Geste de swipe en cours : ne pas reconstruire le DOM sous le
  // doigt (la page courante vit dans la piste) ; le rendu est
  // rattrapé à la fin du geste (planIngsFinishStage_).
  if (_planIngsStage) { _planIngsRenderDeferred = true; return; }
  body.innerHTML = planIngsPageHtml_(p, r);
  syncPlanIngsNav_();
}
// Page d'un placement dans la fenêtre : en-tête propre au placement
// (nom de la recette, date et repas, stepper personnes, badge n/m),
// boutons tout cocher/décocher, mention « rien à acheter », lignes
// d'ingrédients. Sert au rendu courant ET à la page voisine pendant
// un swipe (ses boutons portent l'id du placement voisin ; ils sont
// inertes pendant le geste — capture du pointeur et garde anti-clic
// — et la page commise est re-rendue normalement à la fin).
function planIngsPageHtml_(p, r) {
  const meal = planMealById_(p.repasId);
  const excl = Array.isArray(p.ingredientsExclus) ? p.ingredientsExclus : [];
  const aj = (p.ingredientsAjustes && typeof p.ingredientsAjustes === 'object') ? p.ingredientsAjustes : {};
  const ings = ingsOf(r.id);
  const nSel = ings.filter((i) => !excl.includes(i.id)).length;
  const rows = ings.length ? ings.map((ing) => {
    const inc = !excl.includes(ing.id);
    const hasAj = Object.prototype.hasOwnProperty.call(aj, ing.id) && typeof aj[ing.id] === 'number' && Number.isFinite(aj[ing.id]) && aj[ing.id] >= 0 && aj[ing.id] <= 1000000;
    const q = planIngQty_(p, ing);
    const unitStr = ing.unit ? ' ' + esc(ing.unit) : '';
    // Ajustements post-test : le badge « ajusté » et son bouton
    // reset vivent sur la ligne des quantités (ing-row-bottom), en
    // éléments compacts qui ne changent ni la hauteur de la ligne
    // ni celle de la carte (avant, le reset était un gros bouton
    // carré sur la ligne du nom, qui gonflait la carte). La ligne
    // du nom ne garde que les badges « exclu » et « ×N ».
    const topChip = !inc
      ? `<span class="ingchip excl">exclu</span>`
      : (!hasAj && ing.mode !== 'ajusté')
        ? `<span class="ingchip follow">×${p.personnes}</span>`
        : '';
    const adjHtml = inc && (hasAj || ing.mode === 'ajusté')
      ? `<span class="plan-ings-adj"><span class="ingchip adj">ajusté</span>${hasAj ? `<button type="button" class="plan-ing-reset" title="Revenir à la quantité calculée" aria-label="Revenir à la quantité calculée" onclick="resyncPlanIng('${jsStr(p.id)}','${jsStr(ing.id)}')">↺</button>` : ''}</span>`
      : '';
    const dis = inc ? '' : ' disabled';
    return `<div class="plan-ing-wrap">` +
      `<input type="checkbox" class="plan-ing-check" ${inc ? 'checked' : ''} title="${inc ? 'Retirer du panier pour ce placement' : 'Mettre dans le panier pour ce placement'}" aria-label="Ingrédient dans le panier pour ce placement" onchange="togglePlanIng('${jsStr(p.id)}','${jsStr(ing.id)}',this.checked)">` +
      `<div class="ingline${inc ? '' : ' excluded'}">` +
        `<div class="ing-row-top">` +
          `<div class="iname"><div class="inametxt">${esc(ing.name)}</div><div class="isub">${fmtQty(ing.base)}${unitStr} / pers. · ${esc(ing.rayon)}</div></div>` +
          `<div class="ing-row-badges">${topChip}</div>` +
        `</div>` +
        `<div class="ing-row-bottom">` +
          `<span class="istep"><button type="button" aria-label="Diminuer" onclick="stepPlanIng('${jsStr(p.id)}','${jsStr(ing.id)}',-1)"${dis}>−</button><span class="iqty">${fmtQty(q)}${unitStr}</span><button type="button" aria-label="Augmenter" onclick="stepPlanIng('${jsStr(p.id)}','${jsStr(ing.id)}',1)"${dis}>+</button></span>` +
          adjHtml +
        `</div>` +
      `</div>` +
    `</div>`;
  }).join('') : '<div class="count">Aucun ingrédient dans cette recette.</div>';
  return `<div class="plan-ings-recette">${esc(r.recette)}</div>` +
    `<div class="plan-ings-when">${esc(fmtRecetteDate(p.date))}${meal ? ' · ' + (MEAL_ICONS[meal.type] || '') + ' ' + esc(meal.type) : ''}</div>` +
    `<div class="plan-ings-headrow">` +
      `<span class="persStepper"><span>👥</span><button type="button" aria-label="Moins de personnes" onclick="stepPlanIngsPers(-1)">−</button><span>${p.personnes}</span><button type="button" aria-label="Plus de personnes" onclick="stepPlanIngsPers(1)">+</button></span>` +
      (ings.length ? `<span class="plan-ings-n" title="Ingrédients cochés pour ce placement">${nSel}/${ings.length}</span>` : '') +
    `</div>` +
    `<div class="plan-ings-allrow"><button type="button" class="chip" onclick="setAllPlanIngs(true)">Tout cocher</button><button type="button" class="chip" onclick="setAllPlanIngs(false)">Tout décocher</button></div>` +
    (ings.length && nSel === 0 ? '<div class="plan-ings-none">Rien à acheter pour cette recette</div>' : '') +
    rows;
}
// Barre de navigation de session (flèches + « n / total ») : visible
// uniquement si la session compte au moins deux placements (comme
// la session de cuisine à une recette, #129/#131) ; les flèches ne
// sont jamais désactivées — la navigation reboucle.
function syncPlanIngsNav_() {
  const nav = $('planIngsNav');
  if (!nav) return;
  if (!planIngsSession || planIngsSession.items.length < 2 || !planIngsId) { nav.style.display = 'none'; return; }
  nav.style.display = '';
  const pos = $('planIngsNavPos');
  if (pos) pos.textContent = `${planIngsSession.idx + 1} / ${planIngsSession.items.length}`;
  const prev = $('planIngsPrev'), next = $('planIngsNext');
  if (prev) prev.disabled = false;
  if (next) next.disabled = false;
}
// ---------- #133 : carrousel de la session (miroir de celui de la
// cuisine, #131) — pendant un glissement horizontal, la page
// courante et la page voisine se déplacent ensemble en suivant le
// doigt ; au relâchement, la transition se termine sur la voisine
// si un seuil est franchi (distance max(56 px, 22 % de la largeur)
// ou vélocité), sinon la page revient en place. La navigation
// REBOUCLE (voisine calculée modulo le nombre de placements).
// Verrouillage de direction : un geste plutôt vertical abandonne
// le candidat dès ~10 px et laisse le défilement natif de la
// feuille jouer (CSS « touch-action: pan-y » sur #planIngsBody).
function planIngsNeighborIdx_(dir) {
  const n = planIngsSession.items.length;
  return (planIngsSession.idx + dir + n) % n;
}
function planIngsBuildStage_(dir) {
  const body = $('planIngsBody');
  if (!body || !planIngsSession || planIngsSession.items.length < 2) return null;
  const nIdx = planIngsNeighborIdx_(dir);
  const np = DATA.planningPlacements.find((x) => x.id === planIngsSession.items[nIdx]);
  if (!np) return null;
  const nr = DATA.recettes.find((x) => x.id === np.recetteId);
  if (!nr) return null;
  const track = document.createElement('div');
  track.className = 'planings-track';
  const cur = document.createElement('div');
  cur.className = 'planings-page';
  while (body.firstChild) cur.appendChild(body.firstChild);
  const nei = document.createElement('div');
  nei.className = 'planings-page';
  nei.innerHTML = planIngsPageHtml_(np, nr);
  if (dir > 0) { track.appendChild(cur); track.appendChild(nei); }
  else { track.appendChild(nei); track.appendChild(cur); }
  body.appendChild(track);
  const W = body.clientWidth || 1;
  const base = dir > 0 ? 0 : -W;
  track.style.transform = `translateX(${base}px)`;
  return { track, cur, dir, nIdx, W, base };
}
function planIngsMoveStage_(stage, dx) {
  const x = Math.max(-stage.W, Math.min(0, stage.base + dx));
  stage.track.style.transform = `translateX(${x}px)`;
}
function planIngsTeardownStage_(stage) {
  const body = $('planIngsBody');
  if (!body || !stage || !stage.track.isConnected) return;
  while (stage.cur.firstChild) body.appendChild(stage.cur.firstChild);
  stage.track.remove();
}
function planIngsFinishStage_(stage, commit) {
  const target = commit ? (stage.dir > 0 ? -stage.W : 0) : stage.base;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    stage.track.removeEventListener('transitionend', onEnd);
    planIngsTeardownStage_(stage);
    if (_planIngsStage === stage) _planIngsStage = null;
    if (commit && planIngsSession) {
      planIngsSession.idx = stage.nIdx;
      planIngsId = planIngsSession.items[stage.nIdx];
    }
    // Page commise re-rendue normalement (en-tête, compteur, badge) ;
    // à défaut, rattrapage d'un rendu différé pendant le geste. Sans
    // commit ni rendu différé, la page restaurée par le démontage
    // est intacte — on ne la reconstruit pas.
    if (commit || _planIngsRenderDeferred) {
      _planIngsRenderDeferred = false;
      renderPlanIngs();
    }
  };
  const onEnd = (ev) => { if (ev.propertyName === 'transform') finish(); };
  stage.track.addEventListener('transitionend', onEnd);
  stage.track.style.transition = 'transform .28s ease';
  stage.track.style.transform = `translateX(${target}px)`;
  setTimeout(finish, 360); // filet si transitionend ne vient pas
}
function planIngsGo_(delta) {
  if (!planIngsSession || planIngsSession.items.length < 2 || _planIngsStage) return;
  const stage = planIngsBuildStage_(delta > 0 ? 1 : -1);
  if (!stage) return;
  _planIngsStage = stage;
  _planIngsSwipeAt = Date.now();
  requestAnimationFrame(() => requestAnimationFrame(() => planIngsFinishStage_(stage, true)));
}
function planIngsPrev() { planIngsGo_(-1); }
function planIngsNext() { planIngsGo_(1); }
// Branche le geste une fois sur #planIngsBody (le conteneur survit
// aux rendus, seul son HTML change). Événements pointeur unifiés
// (tactile et souris), mêmes seuils que la session de cuisine.
function bindPlanIngsSwipe_() {
  const body = $('planIngsBody');
  if (!body || body.dataset.swipeBound) return;
  body.dataset.swipeBound = '1';
  let cand = null; // geste candidat { id, x0, y0, samples:[{x,t}], stage }
  body.addEventListener('pointerdown', (ev) => {
    if (_planIngsStage || !planIngsSession || planIngsSession.items.length < 2) return;
    if (ev.button !== undefined && ev.button !== 0) return;
    cand = { id: ev.pointerId, x0: ev.clientX, y0: ev.clientY, samples: [{ x: ev.clientX, t: performance.now() }], stage: null };
  });
  body.addEventListener('pointermove', (ev) => {
    if (!cand || ev.pointerId !== cand.id) return;
    const dx = ev.clientX - cand.x0, dy = ev.clientY - cand.y0;
    cand.samples.push({ x: ev.clientX, t: performance.now() });
    if (cand.samples.length > 14) cand.samples.shift();
    if (!cand.stage) {
      if (Math.abs(dy) >= 10 && Math.abs(dy) >= Math.abs(dx)) { cand = null; return; } // plutôt vertical : défilement natif de la feuille
      if (Math.abs(dx) >= 10 && Math.abs(dx) > Math.abs(dy)) {
        const stage = planIngsBuildStage_(dx < 0 ? 1 : -1);
        if (!stage) { cand = null; return; }
        _planIngsStage = stage;
        cand.stage = stage;
        _planIngsSwipeAt = Date.now();
        try { body.setPointerCapture(ev.pointerId); } catch (_) { /* capture optionnelle */ }
        planIngsMoveStage_(stage, dx);
      }
      return;
    }
    planIngsMoveStage_(cand.stage, dx);
  });
  body.addEventListener('pointerup', (ev) => {
    if (!cand || ev.pointerId !== cand.id) return;
    const c = cand; cand = null;
    if (!c.stage) return; // simple toucher ou geste vertical : rien à terminer
    _planIngsSwipeAt = Date.now();
    const dx = ev.clientX - c.x0;
    const now = performance.now();
    const s = c.samples.filter((pt) => now - pt.t <= 120);
    let vel = 0;
    if (s.length >= 2) { const a = s[0], b = s[s.length - 1]; if (b.t > a.t) vel = (b.x - a.x) / (b.t - a.t); }
    const commit = Math.abs(dx) >= Math.max(56, c.stage.W * 0.22)
      || (Math.abs(dx) >= 24 && Math.abs(vel) >= 0.45 && Math.sign(vel) === Math.sign(dx));
    planIngsFinishStage_(c.stage, commit);
  });
  body.addEventListener('pointercancel', (ev) => {
    if (!cand || ev.pointerId !== cand.id) return;
    const c = cand; cand = null;
    if (c.stage) { _planIngsSwipeAt = Date.now(); planIngsFinishStage_(c.stage, false); }
  });
}
// Écriture des champs de sélection du placement (exclusions et/ou
// ajustements), avec mise à jour optimiste de la popup et de la ligne du
// calendrier (le snapshot Firestore confirmera juste après).
async function persistPlanIngs_(p, fields, errMsg) {
  try {
    await updateDoc(doc(db, 'planningPlacements', p.id), { ...fields, updatedAt: serverTimestamp() });
    Object.assign(p, fields);
    if (planIngsId === p.id) renderPlanIngs();
    render();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `planningPlacements/${p.id}`);
    errorToast(errMsg);
    if (planIngsId === p.id) renderPlanIngs();
  }
}
async function savePlanIngsExclus_(p, excl) {
  await persistPlanIngs_(p, { ingredientsExclus: excl }, 'Erreur : sélection des ingrédients non enregistrée.');
}
async function togglePlanIng(placementId, ingId, included) {
  if (Date.now() - _planIngsSwipeAt < 400) return; // le « clic » qui conclut un glissement de navigation de session
  const p = DATA.planningPlacements.find((x) => x.id === placementId); if (!p) return;
  const excl = new Set(Array.isArray(p.ingredientsExclus) ? p.ingredientsExclus : []);
  if (included) excl.delete(ingId); else excl.add(ingId);
  await savePlanIngsExclus_(p, [...excl].slice(0, 200));
}
async function setAllPlanIngs(included) {
  if (Date.now() - _planIngsSwipeAt < 400) return; // idem togglePlanIng
  const p = DATA.planningPlacements.find((x) => x.id === planIngsId); if (!p) return;
  await savePlanIngsExclus_(p, included ? [] : ingsOf(p.recetteId).map((i) => i.id).slice(0, 200));
}
// Stepper de la popup : pas d'une part de personne (comme stepIng de la
// fiche). La quantité écrite est le TOTAL pour ce placement ; retomber
// sur la quantité naturelle retire l'ajustement (retour au « suivi »).
// #133 : le bouton « 0 » a disparu — le stepper − a pour plancher une
// part d'une personne ; descendre à 0 ne se fait plus que par la
// décoche de l'ingrédient.
async function stepPlanIng(placementId, ingId, dir) {
  if (Date.now() - _planIngsSwipeAt < 400) return; // idem togglePlanIng
  const p = DATA.planningPlacements.find((x) => x.id === placementId); if (!p) return;
  const ing = DATA.recetteIngs.find((x) => x.id === ingId); if (!ing) return;
  const step = Number(ing.base) > 0 ? Number(ing.base) : 1;
  const cur = planIngQty_(p, ing);
  let q;
  if (dir < 0) {
    if (cur <= step) return; // déjà au plancher (ou ajustement hérité à 0) : on ne bouge plus
    q = Math.max(step, Math.round((cur - step) * 1000) / 1000);
  } else {
    q = Math.min(1000000, Math.round((cur + step) * 1000) / 1000);
  }
  await setPlanIngQty_(p, ing, q);
}
async function resyncPlanIng(placementId, ingId) {
  if (Date.now() - _planIngsSwipeAt < 400) return; // idem togglePlanIng
  const p = DATA.planningPlacements.find((x) => x.id === placementId); if (!p) return;
  const aj = { ...((p.ingredientsAjustes && typeof p.ingredientsAjustes === 'object') ? p.ingredientsAjustes : {}) };
  if (!Object.prototype.hasOwnProperty.call(aj, ingId)) return;
  delete aj[ingId];
  await persistPlanIngs_(p, { ingredientsAjustes: aj }, 'Erreur : quantité non enregistrée.');
}
async function setPlanIngQty_(p, ing, q) {
  const aj = { ...((p.ingredientsAjustes && typeof p.ingredientsAjustes === 'object') ? p.ingredientsAjustes : {}) };
  if (Math.abs(q - planIngNaturalQty_(p, ing)) < 1e-9) delete aj[ing.id];
  else aj[ing.id] = q;
  await persistPlanIngs_(p, { ingredientsAjustes: aj }, 'Erreur : quantité non enregistrée.');
}
// #133 : stepper personnes DE LA FENÊTRE — il modifie le nombre de
// personnes DU PLACEMENT (la même valeur que celle du calendrier et
// de la fiche, persistée sur le document du placement par le
// mécanisme d'écriture de la fenêtre, persistPlanIngs_). Au
// changement, les ingrédients non ajustés se recalculent tous seuls
// (planIngQty_ multiplie la part par personnes) et les ingrédients
// ajustés gardent leur total (ingredientsAjustes n'est pas touché).
async function stepPlanIngsPers(d) {
  if (Date.now() - _planIngsSwipeAt < 400) return; // idem togglePlanIng
  const p = DATA.planningPlacements.find((x) => x.id === planIngsId); if (!p) return;
  const n = Math.max(1, Math.min(99, p.personnes + d));
  if (n === p.personnes) return;
  setPlanPers_(n); // le dernier nombre utilisé devient le défaut des prochains placements
  await persistPlanIngs_(p, { personnes: n }, 'Erreur : nombre de personnes non enregistré.');
}

async function stepPlacementPers(id, d) {
  const p = DATA.planningPlacements.find((x) => x.id === id); if (!p) return;
  const n = Math.max(1, Math.min(99, p.personnes + d));
  if (n === p.personnes) return;
  const prev = p.personnes;
  const inFiche = openRecetteId && p.recetteId === openRecetteId;
  setPlanPers_(n); // le dernier nombre utilisé devient le défaut des prochains placements
  if (inFiche) {
    ficheSelectedPlacementId = id;
    planCtx = { recetteId: p.recetteId, placementId: p.id, pers: n };
    if (ficheSession && Array.isArray(ficheSession.items)) {
      const sIdx = ficheSession.items.indexOf(p.id);
      if (sIdx >= 0) ficheSession.idx = sIdx;
    }
    p.personnes = n;
    renderRecetteDetail();
  }
  try {
    await updateDoc(doc(db, 'planningPlacements', id), { personnes: n, updatedAt: serverTimestamp() });
  } catch (err) {
    if (inFiche) {
      p.personnes = prev;
      if (planCtx && planCtx.placementId === id) planCtx.pers = prev;
      renderRecetteDetail();
    }
    handleFirestoreError(err, OperationType.UPDATE, `planningPlacements/${id}`);
    errorToast('Erreur : nombre de personnes non enregistré.');
  }
}

async function movePlacementOrdre(id, dir) {
  const p = DATA.planningPlacements.find((x) => x.id === id); if (!p) return;
  const r = DATA.recettes.find((x) => x.id === p.recetteId);
  const sibs = planPlacementsOfMeal(p.repasId).filter((x) => {
    const rx = DATA.recettes.find((y) => y.id === x.recetteId);
    return (rx ? rx.categorie : '') === (r ? r.categorie : '');
  });
  const i = sibs.findIndex((x) => x.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= sibs.length) return;
  const other = sibs[j];
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'planningPlacements', p.id), { ordre: other.ordre, updatedAt: serverTimestamp() });
    batch.update(doc(db, 'planningPlacements', other.id), { ordre: p.ordre, updatedAt: serverTimestamp() });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, 'planningPlacements');
    errorToast('Erreur de réordonnancement.');
  }
}

function openPlanMove(id) {
  planMoveId = id;
  const p = DATA.planningPlacements.find((x) => x.id === id); if (!p) return;
  const r = DATA.recettes.find((x) => x.id === p.recetteId);
  $('planMoveTitle').textContent = `Déplacer « ${r ? r.recette : ''} » vers…`;
  ensurePlanWindow_();
  // Date de départ du placement : son en-tête de jour est repéré
  // (.cur, libellé « · actuel ») et la liste s'ouvre défilée jusqu'à
  // lui — avant, elle repartait du premier jour de la fenêtre et il
  // fallait chercher la date actuelle à la main (retour de test).
  const curDate = p.date;
  let html = '';
  planDays_().forEach((iso) => {
    const meals = planMealsOfDay(iso);
    const cur = iso === curDate;
    html += `<div class="rayonhead plan-move-day${cur ? ' cur' : ''}" data-day="${iso}">${fmtDay(iso).j} ${fmtDay(iso).s}${cur ? ' · actuel' : ''}</div>`;
    meals.forEach((m) => {
      const disabled = m.id === p.repasId;
      html += `<button type="button" class="plan-type-btn" ${disabled ? 'disabled' : ''} onclick="doPlanMove('${jsStr(p.id)}','${jsStr(m.id)}')">${MEAL_ICONS[m.type] || ''} ${esc(m.type)}${disabled ? ' (actuel)' : ''}</button>`;
    });
    html += `<button type="button" class="plan-type-btn ghost" onclick="openPlanMealChooser('${iso}','${jsStr(p.id)}')">＋ Nouveau repas…</button>`;
  });
  $('planMoveList').innerHTML = html;
  $('planMoveOverlay').style.display = 'flex';
  // La feuille (.sheet) est le conteneur défilant : on la défile pour
  // amener l'en-tête du jour actuel en haut de la zone visible.
  requestAnimationFrame(() => {
    const list = $('planMoveList');
    const head = list ? list.querySelector('.plan-move-day.cur') : null;
    const sheet = list ? list.closest('.sheet') : null;
    if (!head || !sheet) return;
    sheet.scrollTop += head.getBoundingClientRect().top - sheet.getBoundingClientRect().top - 6;
  });
}
function closePlanMove() { $('planMoveOverlay').style.display = 'none'; planMoveId = null; }

async function doPlanMove(id, destMealId) {
  closePlanMove();
  const dest = planMealById_(destMealId);
  const p = DATA.planningPlacements.find((x) => x.id === id);
  if (!dest || !p || dest.id === p.repasId) return;
  try {
    const ordre = DATA.planningPlacements.filter((x) => x.repasId === dest.id).length;
    await updateDoc(doc(db, 'planningPlacements', id), {
      repasId: dest.id,
      date: dest.date,
      ordre,
      updatedAt: serverTimestamp(),
    });
    planOpenDays[dest.date] = true;
    setPlanAnchor_(dest.date);
    msg(`Déplacé vers le ${dest.type} du ${fmtRecetteDate(dest.date)}`);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `planningPlacements/${id}`);
    errorToast('Erreur lors du déplacement.');
  }
}

function askDeletePlacement(id) {
  if (!delPressOk_('p' + id)) return;
  const p = DATA.planningPlacements.find((x) => x.id === id); if (!p) return;
  const r = DATA.recettes.find((x) => x.id === p.recetteId);
  confirmCallback = async () => {
    try { await deleteDoc(doc(db, 'planningPlacements', id)); }
    catch (err) { handleFirestoreError(err, OperationType.DELETE, 'planningPlacements'); errorToast('Retrait impossible.'); }
  };
  deleteTarget = null;
  $('confirmTitle').textContent = 'Retirer du semainier ?';
  $('confirmText').textContent = `« ${r ? r.recette : ''} » sera retirée de ce repas. La recette reste au catalogue.`;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Retirer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}

function openRecetteFromPlanning(placementId) {
  if (Date.now() - _lastDragEnd < 350) return; // fin d'un glisser-déposer : pas d'ouverture parasite
  const p = DATA.planningPlacements.find((x) => x.id === placementId); if (!p) return;
  const today = todayIso_();
  planCtx = { recetteId: p.recetteId, placementId: p.id, pers: p.personnes };
  ficheSelectedPlacementId = p.id;
  ficheAnchorPastPlacementId = p.date < today ? p.id : null;
  if (p.date >= today) {
    const items = ficheSessionItems_();
    const idx = items.indexOf(p.id);
    ficheSession = idx >= 0 ? { items, idx } : null;
  } else {
    ficheSession = null; // Pas de swipe sur les recettes du passé (#137)
  }
  openRecette(p.recetteId, { fromPlanning: true });
}

// ---------- Glisser-déposer tactile (placements du semainier, blocs recette
// des événements) ----------
// Appui long (≈300 ms) pour saisir l'élément, suivi du pointeur avec
// fantôme visuel, dépôt sur une cible [data-droptarget] ; dépôt hors
// cible ou simple tap = annulation sans effet. Pointer events uniquement
// (souris + tactile), pas d'HTML5 drag & drop.
//
// 4e série de retours — pourquoi les séries précédentes échouaient sur le
// téléphone de Ludovic (reproduit dans un vrai Chromium, banc
// drag-browser-test : appui long OK, puis `pointercancel` au premier
// mouvement, aucun dépôt) :
// 1. Chrome fige la valeur effective de `touch-action` AU pointerdown
//    (cible + ancêtres). Le `touch-action:none` posé en ligne à
//    l'activation (300 ms plus tard, correctif de la 3e série) est donc
//    sans effet sur le geste en cours : au premier mouvement réel, le
//    navigateur convertit le geste en défilement et émet `pointercancel`.
//    → Les lignes saisissables portent `touch-action:none` EN CSS, dès
//    le rendu (voir .plan-row/.blockhead dans styles.css), ainsi que
//    `user-select:none` (l'appui long ne démarre plus de sélection de
//    texte, autre cause d'annulation du pointeur sur Android).
// 2. Le seuil d'annulation de 10 px pendant l'attente tuait la saisie au
//    moindre tremblement du doigt. → Tolérance élargie : en dessous de
//    24 px on attend ; au-delà, si le geste est tactile et plutôt
//    vertical, c'est une intention de défilement — la page est défilée
//    manuellement (window.scrollBy) jusqu'au relâchement, car
//    `touch-action:none` empêche le défilement natif depuis ces lignes.
// 3. Les rendus sont différés dès l'ATTENTE (et plus seulement une fois
//    le geste actif) : un instantané Firestore qui reconstruisait le DOM
//    pendant les 300 ms détachait la source et l'activation abandonnait
//    en silence. À l'activation, une source détachée est re-résolue via
//    son attribut `data-dragkey`.
//
// 5e série de retours — le calendrier marchait, mais dans les événements
// « le drag emporte et impossible de déposer » (reproduit au banc
// navigateur avec le DOM événement RÉEL, drag-bench5). Deux causes, qui
// n'existent pas dans le calendrier :
// A. Les repas VIDES d'un jour ne sont pas rendus dans la vue événement
//    (evSlotSectionHtml les omet) : les cibles naturelles du dépôt —
//    l'autre repas du jour, le repas d'un autre jour — n'existent tout
//    simplement pas dans le DOM, alors que le calendrier rend tous les
//    repas de tous les jours. → Pendant un glisser de bloc, un rendu
//    contrôlé unique à l'activation « révèle » ces sections (repliées)
//    le temps du geste (dragRevealEventMeals_), puis le rendu normal
//    est restauré à la fin du geste.
// B. L'auto-défilement aux bords n'était déclenché que par les
//    pointermove : doigt IMMOBILE au bord bas = aucun événement = aucun
//    défilement (prouvé au banc : scrollY inchangé après 1,6 s
//    d'immobilité), et la page qui défile sous un doigt immobile change
//    la cible sans qu'aucun pointermove ne la recalcule — la cible
//    mémorisée au relâchement était périmée ou nulle. En mode « Tous »,
//    où la cible est souvent à plus d'un écran, le dépôt devenait
//    impraticable. → Une boucle requestAnimationFrame, active pendant
//    tout le geste, fait défiler la page tant que le doigt est dans une
//    bande de bord ET recalcule la cible à chaque image ; le pointerup
//    recalcule encore la cible depuis les dernières coordonnées.
let _drag = null; // { kind, id, dragKey, pointerType, sx, sy, x, y, lastY, dx, dy, active, scrolling, ghost, target, src, timer, pointerId, raf }
// Renders différés pendant un geste (en attente ou actif) : reconstruire
// la liste (innerHTML) détacherait la source et les cibles de dépôt.
let _planRenderDeferred = false;
let _eventsRenderDeferred = false;
// Révélation des repas vides des événements pendant un glisser de bloc
// (cause A de la 5e série) : quand le drapeau est levé, evSlotSectionHtml
// rend aussi les repas de jour sans contenu (repliés), qui deviennent des
// cibles de dépôt. _dragForceRender autorise LE rendu contrôlé de
// l'activation malgré le différé des rendus pendant un geste de bloc.
let _dragRevealMeals = false;
let _dragForceRender = false;
function dragRevealEventMeals_(on) {
  if (_dragRevealMeals === on) return;
  _dragRevealMeals = on;
  if (typeof renderEvents !== 'function') return;
  _dragForceRender = true;
  try { renderEvents(); } finally { _dragForceRender = false; }
}
function dragContextMenu_(e) { if (_drag) e.preventDefault(); }
function dragFlushDeferred_() {
  if (!_planRenderDeferred && !_eventsRenderDeferred) return;
  _planRenderDeferred = false;
  _eventsRenderDeferred = false;
  render();
}
function dragPointerDown(e, kind, id) {
  if (e.button !== undefined && e.button > 0) return;
  if (e.target && e.target.closest && e.target.closest('button, input, select, textarea, a')) return;
  if (_drag) dragCleanup_();
  _drag = {
    kind, id,
    dragKey: `${kind}:${id}`,
    pointerType: e.pointerType || 'touch',
    sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, lastY: e.clientY,
    dx: 0, dy: 0, active: false, scrolling: false, ghost: null, target: null,
    src: e.currentTarget, timer: null,
    pointerId: e.pointerId != null ? e.pointerId : null,
  };
  _drag.timer = setTimeout(dragActivate_, 300);
  document.addEventListener('pointermove', dragPointerMove_, { passive: false });
  document.addEventListener('pointerup', dragPointerUp_, { passive: false });
  document.addEventListener('pointercancel', dragPointerUp_, { passive: false });
  // L'appui long tactile peut ouvrir le menu contextuel (Android) : il
  // annulerait le pointeur et tuerait le geste.
  document.addEventListener('contextmenu', dragContextMenu_, true);
}
function dragActivate_() {
  if (!_drag || _drag.active || _drag.scrolling) return;
  // 5e série, cause A : révéler les repas vides des événements (cibles
  // de dépôt) par un rendu contrôlé, AVANT de résoudre la source et de
  // créer le fantôme — ce rendu reconstruit la liste, la source est
  // donc re-résolue via data-dragkey juste en dessous.
  if (_drag.kind === 'block') dragRevealEventMeals_(true);
  let src = _drag.src;
  if (!src || !document.contains(src)) {
    // La source a été détachée par un re-rendu malgré le différé :
    // re-résoudre la ligne via sa clé de glisser avant d'abandonner.
    src = document.querySelector(`[data-dragkey="${_drag.dragKey}"]`);
    if (!src) { dragCleanup_(); return; }
    _drag.src = src;
  }
  const r = src.getBoundingClientRect();
  _drag.active = true;
  // Le `touch-action:none` est porté par le CSS des lignes (effectif dès
  // le pointerdown, voir le commentaire de section) : le navigateur ne
  // peut plus reprendre le geste pour défiler. La capture du pointeur
  // garantit en plus la réception des move/up même si le doigt quitte
  // l'élément source.
  if (_drag.pointerId != null && src.setPointerCapture) {
    try { src.setPointerCapture(_drag.pointerId); } catch (_) {}
  }
  _drag.dx = _drag.x - r.left;
  _drag.dy = _drag.y - r.top;
  const ghost = src.cloneNode(true);
  ghost.classList.add('drag-ghost');
  ghost.style.width = r.width + 'px';
  ghost.style.left = r.left + 'px';
  ghost.style.top = r.top + 'px';
  ghost.removeAttribute('id');
  document.body.appendChild(ghost);
  _drag.ghost = ghost;
  src.classList.add('drag-src');
  document.body.classList.add('drag-on');
  if (navigator.vibrate) { try { navigator.vibrate(15); } catch (_) {} }
  // 5e série, cause B : la boucle d'images prend le relais pour
  // l'auto-défilement et le recalcul de la cible (doigt immobile inclus).
  _drag.raf = requestAnimationFrame(dragAutoScrollTick_);
}
// Boucle active pendant tout le geste (5e série, cause B) :
// auto-défilement tant que le doigt est dans une bande de bord — la
// zone haute commence sous l'en-tête épinglé, sinon la page « fuit »
// vers le haut (constat de la 4e série) — et recalcul de la cible à
// chaque image, car la page peut défiler SOUS un doigt immobile.
function dragAutoScrollTick_() {
  if (!_drag || !_drag.active) return;
  const topEdge = (typeof stickyHeadH_ === 'function' ? stickyHeadH_() : 64) + 28;
  if (_drag.y < topEdge) window.scrollBy(0, -16);
  else if (_drag.y > window.innerHeight - 72) window.scrollBy(0, 16);
  dragUpdateTarget_();
  _drag.raf = requestAnimationFrame(dragAutoScrollTick_);
}
function dragUpdateTarget_() {
  if (!_drag) return;
  const under = document.elementFromPoint(_drag.x, _drag.y);
  dragSetTarget_(under && under.closest ? under.closest('[data-droptarget]') : null);
}
function dragPointerMove_(e) {
  if (!_drag) return;
  if (!_drag.active) {
    if (_drag.scrolling) {
      // Défilement manuel (voir la note de section) : la page suit le
      // doigt, delta par delta, jusqu'au relâchement.
      window.scrollBy(0, -(e.clientY - _drag.lastY));
      _drag.lastY = e.clientY;
      _drag.x = e.clientX; _drag.y = e.clientY;
      return;
    }
    const dx = e.clientX - _drag.sx;
    const dy = e.clientY - _drag.sy;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    if (_drag.pointerType === 'mouse' && Math.max(adx, ady) > 6) {
      if (_drag.timer) { clearTimeout(_drag.timer); _drag.timer = null; }
      _drag.x = e.clientX; _drag.y = e.clientY;
      _drag.lastY = e.clientY;
      dragActivate_();
      if (!_drag || !_drag.active) return;
      e.preventDefault();
      if (_drag.ghost) {
        _drag.ghost.style.left = (e.clientX - _drag.dx) + 'px';
        _drag.ghost.style.top = (e.clientY - _drag.dy) + 'px';
      }
      dragUpdateTarget_();
      return;
    }
    if (Math.max(adx, ady) > 24) {
      // Mouvement franc avant la fin de l'appui long. Tactile + plutôt
      // vertical = intention de défiler : on défile à la main. Souris ou
      // mouvement plutôt horizontal = abandon propre du geste.
      if (_drag.pointerType !== 'mouse' && ady >= adx) {
        if (_drag.timer) { clearTimeout(_drag.timer); _drag.timer = null; }
        _drag.scrolling = true;
        window.scrollBy(0, -dy);
        _drag.lastY = e.clientY;
      } else {
        dragCleanup_();
      }
      _drag && (_drag.x = e.clientX, _drag.y = e.clientY);
      return;
    }
    // Tremblement sous le seuil : on attend l'activation, sans annuler
    // (le seuil de 10 px des séries précédentes tuait la saisie).
    _drag.lastY = e.clientY;
    _drag.x = e.clientX; _drag.y = e.clientY;
    return;
  }
  _drag.x = e.clientX;
  _drag.y = e.clientY;
  e.preventDefault();
  if (_drag.ghost) {
    _drag.ghost.style.left = (e.clientX - _drag.dx) + 'px';
    _drag.ghost.style.top = (e.clientY - _drag.dy) + 'px';
  }
  // L'auto-défilement et le recalcul continu de la cible vivent dans la
  // boucle d'images (dragAutoScrollTick_, 5e série) ; ici, un recalcul
  // immédiat pour que la cible suive le doigt sans attendre l'image
  // suivante.
  dragUpdateTarget_();
}
function dragSetTarget_(t) {
  if (!_drag || _drag.target === t) return;
  if (_drag.target) _drag.target.classList.remove('drop-hover');
  _drag.target = t;
  if (t) t.classList.add('drop-hover');
}
function dragPointerUp_() {
  if (!_drag) return;
  const d = _drag;
  let target = d.active ? d.target : null;
  if (d.active) {
    // 5e série, cause B : la cible mémorisée peut être périmée si la
    // page a défilé depuis le dernier pointermove (doigt immobile au
    // bord) — la recalculer depuis les dernières coordonnées connues.
    const under = document.elementFromPoint(d.x, d.y);
    const fresh = under && under.closest ? under.closest('[data-droptarget]') : null;
    if (fresh) target = fresh;
  }
  dragCleanup_();
  if (d.active) {
    _lastDragEnd = Date.now();
    if (target) dragResolveDrop_(d, target);
  }
  // Rattraper les rendus différés pendant le geste (fenêtre du calendrier
  // étendue par l'auto-défilement, instantanés Firestore…).
  dragFlushDeferred_();
}
function dragCleanup_() {
  if (!_drag) return;
  if (_drag.timer) clearTimeout(_drag.timer);
  if (_drag.raf) cancelAnimationFrame(_drag.raf);
  // Fin du geste : restaurer le rendu normal des événements (les repas
  // vides révélés pour le dépôt redeviennent masqués). Le dépôt éventuel
  // est résolu par dragPointerUp_ APRÈS ce nettoyage, à partir des
  // attributs de la cible capturée — la reconstruction ne le gêne pas.
  if (_drag.kind === 'block') dragRevealEventMeals_(false);
  if (_drag.ghost) _drag.ghost.remove();
  if (_drag.target) _drag.target.classList.remove('drop-hover');
  if (_drag.src) {
    _drag.src.classList.remove('drag-src');
    if (_drag.pointerId != null && _drag.src.releasePointerCapture) {
      try { _drag.src.releasePointerCapture(_drag.pointerId); } catch (_) {}
    }
  }
  document.body.classList.remove('drag-on');
  document.removeEventListener('pointermove', dragPointerMove_);
  document.removeEventListener('pointerup', dragPointerUp_);
  document.removeEventListener('pointercancel', dragPointerUp_);
  document.removeEventListener('contextmenu', dragContextMenu_, true);
  _drag = null;
  // Un geste annulé (seuil souris, source perdue…) ne doit pas laisser
  // les rendus différés en plan : rattrapage juste après le traitement
  // de l'événement courant.
  if (_planRenderDeferred || _eventsRenderDeferred) setTimeout(dragFlushDeferred_, 0);
}
function dragResolveDrop_(d, target) {
  const kind = target.getAttribute('data-droptarget');
  if (d.kind === 'placement') {
    const p = DATA.planningPlacements.find((x) => x.id === d.id); if (!p) return;
    if (kind === 'meal') {
      const mid = target.getAttribute('data-meal-id');
      if (mid && mid !== p.repasId) doPlanMove(p.id, mid);
    } else if (kind === 'day') {
      const iso = target.getAttribute('data-date');
      const m = planMealById_(p.repasId);
      if (iso && m && iso !== m.date) openPlanMealChooser(iso, p.id);
    }
    return;
  }
  if (d.kind === 'block') {
    const b = resolveBlockKey_(d.id); if (!b) return;
    if (kind === 'evmeal') {
      const j = target.getAttribute('data-jour') || '';
      const r = target.getAttribute('data-repas');
      if (r && (j !== (b.jour || '') || r !== b.repas)) { moveBlockKey = d.id; doBlockMove(j, r); }
    } else if (kind === 'evday') {
      const j = target.getAttribute('data-jour');
      if (j && (b.jour || '') && j !== (b.jour || '')) { moveBlockKey = d.id; doBlockMove(j, b.repas); }
    }
  }
}

// ---------- Récap (unit conversion fusion + mode En magasin) ----------
const RECAP_TAKEN_STORAGE_KEY = 'courses-buenos-recap-taken';
function recapPanierOptions_() {
  const opts = [{ value: 'Tous', label: 'Tous', cls: '' }];
  DATA.stores.forEach((s) => {
    if (!s || s === 'Vide' || s === 'Tous' || s === 'À répartir') return;
    opts.push({ value: s, label: storeLabel_(s), cls: storeColorClass_(s) });
  });
  opts.push({ value: 'Vide', label: 'À répartir', cls: '' });
  return opts;
}
let _recapLines = [];
let recapPanier = 'Tous';
let recapHideTaken = false;
let recapTaken = loadRecapTaken();

function loadRecapTaken() {
  try {
    const raw = localStorage.getItem(RECAP_TAKEN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}
function saveRecapTaken() {
  try {
    localStorage.setItem(RECAP_TAKEN_STORAGE_KEY, JSON.stringify(recapTaken));
  } catch (_) {}
}
function recapLineKey(m) {
  const unitKey = m.raw
    ? 'raw:' + findNorm((m.srcs[0] && m.srcs[0].rawQty) || '')
    : findNorm(m.unit || '');
  return `${findNorm(m.rayon)}|${findNorm(m.name)}|${unitKey}`;
}
function recapLineQtyText(m) {
  return m.raw
    ? `${m.srcs[0].rawQty || ''}${m.srcs[0].rawQty ? ' · ' : ''}×${m.srcs[0].nb}`
    : `${fmtQty(m.total)}${m.unit ? ' ' + m.unit : ''}`;
}
function recapPanierLabel(val) {
  const opt = recapPanierOptions_().find((o) => o.value === val);
  return opt ? opt.label : storeLabel_(val);
}
function recapMatchesPanier(m, panierFilter) {
  if (panierFilter === 'Tous') return true;
  if (panierFilter === 'Vide') return m.isToAssign;
  return !!(m.stores && m.stores.has(panierFilter));
}
function setRecapPanier(v) {
  recapPanier = v;
  renderRecap();
}
function toggleRecapHideTaken() {
  recapHideTaken = !recapHideTaken;
  renderRecap();
}
function toggleRecapTaken(key, checked) {
  if (checked) recapTaken[key] = true;
  else delete recapTaken[key];
  saveRecapTaken();
  renderRecap();
}
function clearRecapTaken() {
  const { allLines } = buildRecapData();
  const visible = allLines.filter((m) => recapMatchesPanier(m, recapPanier));
  let cleared = 0;
  visible.forEach((m) => {
    if (recapTaken[m.key]) {
      delete recapTaken[m.key];
      cleared++;
    }
  });
  if (cleared) {
    saveRecapTaken();
    renderRecap();
    msg(`${cleared} article(s) décoché(s)`);
  }
}

function unitFam_(u) {
  u = String(u == null ? '' : u).trim().toLowerCase(); if (!u) u = 'pièce';
  if (u === 'g' || u === 'kg' || u === 'mg') return { fam: 'masse', f: u === 'kg' ? 1000 : (u === 'mg' ? 0.001 : 1) };
  if (u === 'cl' || u === 'ml' || u === 'l') return { fam: 'volume', f: u === 'l' ? 100 : (u === 'ml' ? 0.1 : 1) };
  return { fam: 'unité:' + u, f: 1 };
}
function convertUnit_(qty, from, to) {
  const a = unitFam_(from), b = unitFam_(to);
  if (a.fam !== b.fam) return null;
  return qty * a.f / b.f;
}
function parseCourseQty_(txt) {
  const t = String(txt || '').trim(); if (!t) return null;
  const m = t.match(/^(\d+)\s*\/\s*(\d+)|^(\d+(?:[.,]\d+)?)/);
  if (!m) return null;
  const qty = m[1] !== undefined ? Number(m[1]) / Number(m[2]) : Number(String(m[3]).replace(',', '.'));
  if (!(qty > 0)) return null;
  const rest = t.slice(m[0].length).trim();
  if (!rest) return { qty, unit: 'pièce' };
  const words = rest.split(/\s+/);
  if (words.length > 1) return null;
  const w0 = words[0].toLowerCase();
  const conv = {
    'g': ['g', 1], 'gramme': ['g', 1], 'grammes': ['g', 1], 'kg': ['g', 1000], 'mg': ['g', 0.001],
    'cl': ['cl', 1], 'l': ['cl', 100], 'litre': ['cl', 100], 'litres': ['cl', 100], 'ml': ['cl', 0.1],
    'pièce': 'pièce', 'pièces': 'pièce', 'gousse': 'gousse', 'gousses': 'gousse',
    'bouteille': 'bouteille', 'bouteilles': 'bouteille', 'bocal': 'bocal', 'bocaux': 'bocal',
    'botte': 'botte', 'bottes': 'botte', 'pincée': 'pincée', 'pincées': 'pincée',
    'laitue': 'laitue', 'laitues': 'laitue', 'noisette': 'noisette', 'noisettes': 'noisette',
    'lamelle': 'lamelle', 'lamelles': 'lamelle', 'pain': 'pain', 'pains': 'pain',
    'c.c.': 'c.c.', 'c.s.': 'c.s.'
  };
  const c = conv[w0] || conv[w0.replace(/[,;]$/, '')];
  if (!c) return null;
  if (typeof c === 'string') return { qty, unit: c };
  return { qty: qty * c[1], unit: c[0] };
}
function buildRecapData() {
  const merged = {}, order = [], byName = {};
  DATA.recettes.filter((r) => r.aAcheter === true).forEach((r) => {
    const excl = Array.isArray(r.ingredientsExclus) ? r.ingredientsExclus : [];
    ingsOf(r.id).forEach((ing) => {
      if (excl.includes(ing.id)) return;
      const q = recetteBuyIngQty_(r, ing);
      if (Math.round(q * 1e6) <= 0) return;
      const key = `${ing.name.trim().toLowerCase()}|${ing.unit}`;
      if (!merged[key]) {
        merged[key] = { name: ing.name, unit: ing.unit, rayon: ing.rayon, total: 0, srcs: [] };
        order.push(key);
        const nk = ing.name.trim().toLowerCase();
        (byName[nk] = byName[nk] || []).push(merged[key]);
      }
      merged[key].total += q;
      merged[key].srcs.push({ type: 'recette', recetteId: r.id, ingId: ing.id, name: r.recette, qty: q });
    });
  });
  const planMealById = {};
  DATA.planningMeals.forEach((m) => { planMealById[m.id] = m; });
  DATA.planningPlacements.filter((p) => p.aAcheter === true).forEach((p) => {
    const r = DATA.recettes.find((x) => x.id === p.recetteId);
    if (!r) return;
    const meal = planMealById[p.repasId] || {};
    const label = `${r.recette} · ${fmtRecetteDate(p.date)} ${meal.type || ''}`.trim();
    const excl = Array.isArray(p.ingredientsExclus) ? p.ingredientsExclus : [];
    ingsOf(r.id).forEach((ing) => {
      if (excl.includes(ing.id)) return;
      const q = planIngQty_(p, ing);
      if (Math.round(q * 1e6) <= 0) return;
      const key = `${ing.name.trim().toLowerCase()}|${ing.unit}`;
      if (!merged[key]) {
        merged[key] = { name: ing.name, unit: ing.unit, rayon: ing.rayon, total: 0, srcs: [] };
        order.push(key);
        const nk = ing.name.trim().toLowerCase();
        (byName[nk] = byName[nk] || []).push(merged[key]);
      }
      merged[key].total += q;
      merged[key].srcs.push({ type: 'planning', recetteId: r.id, placementId: p.id, ingId: ing.id, name: label, qty: q });
    });
  });
  DATA.courses.filter((c) => c.nb > 0).forEach((c) => {
    const nb = c.nb;
    const name = c.article.trim();
    const nk = name.toLowerCase();
    const panier = c.panier || 'Vide';
    const p = (typeof c.qteNombre === 'number' && c.qteNombre > 0)
      ? { qty: c.qteNombre, unit: c.qteUnite || 'pièce' }
      : parseCourseQty_(c.quantite);
    let done = false;
    if (p) {
      const candidates = byName[nk] || [];
      for (const cand of candidates) {
        const conv = convertUnit_(p.qty, p.unit, cand.unit);
        if (conv != null) {
          cand.total += conv * nb;
          cand.srcs.push({ type: 'courses', courseId: c.id, name: 'Courses', panier, qty: conv * nb, unitQty: conv, rawQty: c.quantite, nb });
          done = true; break;
        }
      }
      if (!done) {
        const key = `direct|${nk}|${p.unit}`;
        if (!merged[key]) {
          merged[key] = { name, unit: p.unit, rayon: c.theme, total: 0, srcs: [] };
          order.push(key);
          (byName[nk] = byName[nk] || []).push(merged[key]);
        }
        merged[key].total += p.qty * nb;
        merged[key].srcs.push({ type: 'courses', courseId: c.id, name: 'Courses', panier, qty: p.qty * nb, unitQty: p.qty, rawQty: c.quantite, nb });
        done = true;
      }
    }
    if (!done) {
      merged['raw|' + c.id] = {
        name, unit: '', rayon: c.theme, total: 0, raw: true,
        srcs: [{ type: 'courses', courseId: c.id, name: 'Courses', panier, qty: null, unitQty: null, rawQty: c.quantite, nb }],
      };
      order.push('raw|' + c.id);
    }
  });

  const byRayon = {};
  const allLines = [];
  order.forEach((k) => {
    const m = merged[k];
    if (!m.raw && Math.round(m.total * 1e6) === 0) return;
    m.stores = new Set();
    m.srcs.forEach((s) => {
      if (s.type === 'courses' && s.panier && s.panier !== 'Vide') m.stores.add(s.panier);
    });
    m.isToAssign = m.stores.size === 0;
    m.key = recapLineKey(m);
    allLines.push(m);
    (byRayon[m.rayon] = byRayon[m.rayon] || []).push(m);
  });

  const rayonOrder = DATA.themes.slice();
  Object.keys(byRayon).forEach((ray) => { if (!rayonOrder.includes(ray)) rayonOrder.push(ray); });
  rayonOrder.forEach((ray) => {
    const lines = byRayon[ray];
    if (lines && lines.length) {
      lines.sort((a, b) => (
        a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }) ||
        a.unit.localeCompare(b.unit, 'fr', { sensitivity: 'base' }) ||
        ((a.total || 0) - (b.total || 0))
      ));
    }
  });
  return { allLines, byRayon, rayonOrder };
}

function renderRecap() {
  const box = $('listRecap'); if (!box) return;
  const toolbar = $('recapToolbar');
  const finishBar = $('recapFinishBar');
  const body = $('viewRecapBody');
  if (!initialLoaded.courses || !initialLoaded.recettes || !initialLoaded.recetteIngs) {
    if (toolbar) toolbar.innerHTML = '';
    if (finishBar) { finishBar.style.display = 'none'; finishBar.innerHTML = ''; }
    if (body) body.classList.remove('has-finish-bar');
    box.innerHTML = skeletonHtml(4);
    return;
  }
  const { allLines, byRayon, rayonOrder } = buildRecapData();

  const visibleAll = allLines.filter((m) => recapMatchesPanier(m, recapPanier));
  const totalCount = visibleAll.length;
  const takenLines = visibleAll.filter((m) => !!recapTaken[m.key]);
  const takenCount = takenLines.length;
  const pct = totalCount ? Math.round((takenCount / totalCount) * 100) : 0;

  if (toolbar) {
    const chipsHtml = recapPanierOptions_().map((opt) => {
      const cnt = allLines.filter((m) => recapMatchesPanier(m, opt.value)).length;
      const cls = `chip${recapPanier === opt.value ? ' on' : ''}${opt.cls ? ' ' + opt.cls : ''}`;
      return `<button type="button" class="${cls}" onclick="setRecapPanier('${jsStr(opt.value)}')">${esc(opt.label)}${cnt ? ` (${cnt})` : ''}</button>`;
    }).join('');
    toolbar.innerHTML =
      `<div class="chips">${chipsHtml}</div>` +
      (allLines.length
        ? `<div class="recap-meta-row">` +
            `<div class="recap-progress-wrap">` +
              `<div class="recap-progress-label">${takenCount} / ${totalCount} pris</div>` +
              `<div class="recetteprogress"><div class="bar" style="width:${pct}%"></div></div>` +
            `</div>` +
            `<div class="recap-tool-actions">` +
              `<button type="button" class="recap-tool-btn${recapHideTaken ? ' on' : ''}" onclick="toggleRecapHideTaken()">${recapHideTaken ? 'Afficher pris' : 'Masquer pris'}</button>` +
              `<button type="button" class="recap-tool-btn" onclick="openExtractChoice('recap')">📄 Exporter</button>` +
            `</div>` +
          `</div>`
        : '');
  }

  let html = ''; _recapLines = [];
  rayonOrder.forEach((ray) => {
    const lines = (byRayon[ray] || []).filter((m) => {
      if (!recapMatchesPanier(m, recapPanier)) return false;
      if (recapHideTaken && recapTaken[m.key]) return false;
      return true;
    });
    if (!lines.length) return;
    html += `<div class="recapRayon">${RAYON_ICONS[ray] ? RAYON_ICONS[ray] + ' ' : ''}${esc(ray)}</div>` + lines.map((m) => {
      const idx = _recapLines.length; _recapLines.push(m);
      const isTaken = !!recapTaken[m.key];
      const seen = {}, provParts = [];
      m.srcs.forEach((s) => {
        const label = s.type === 'courses'
          ? (s.panier && s.panier !== 'Vide' ? `Courses (${storeLabel_(s.panier)})` : 'Courses')
          : s.name;
        if (!seen[label]) { seen[label] = 1; provParts.push(label); }
      });
      const qtyHtml = esc(recapLineQtyText(m));
      return `<div class="recapLine clickable${isTaken ? ' taken' : ''}" title="Quantités" onclick="recapIngClick(${idx})"><label class="recap-check" onclick="event.stopPropagation()"><input type="checkbox" ${isTaken ? 'checked' : ''} aria-label="Marquer ${esc(m.name)} comme pris" onchange="toggleRecapTaken('${jsStr(m.key)}',this.checked)"></label><span class="rname"><div class="rname-text">${esc(m.name)}</div><div class="rprov">${esc(provParts.join(' · '))}</div></span><span class="rqty">${qtyHtml}</span><span class="rchev">›</span></div>`;
    }).join('');
  });

  if (!html) {
    if (!allLines.length) {
      html = '<div class="count">Rien à acheter</div>';
    } else if (!totalCount) {
      html = `<div class="count">Aucun article dans « ${esc(recapPanierLabel(recapPanier))} »</div>`;
    } else if (recapHideTaken && takenCount === totalCount) {
      html = '<div class="count">Tous les articles affichés sont pris 🎉 Valide tes courses ci-dessous ou affiche les pris.</div>';
    } else {
      html = '<div class="count">Rien à afficher</div>';
    }
  }
  box.innerHTML = html;

  const showFinish = takenCount > 0;
  if (finishBar) {
    if (showFinish) {
      const scopeSuffix = recapPanier !== 'Tous' ? ` (${recapPanierLabel(recapPanier)})` : '';
      finishBar.innerHTML =
        `<div class="recap-finish-inner">` +
          `<button type="button" class="recap-finish-btn" onclick="confirmFinishRecap()">✓ Terminer les courses${esc(scopeSuffix)} (${takenCount} pris)</button>` +
          `<button type="button" class="recap-finish-clear" title="Tout décocher" aria-label="Tout décocher" onclick="clearRecapTaken()">↺</button>` +
        `</div>`;
      finishBar.style.display = 'block';
    } else {
      finishBar.style.display = 'none';
      finishBar.innerHTML = '';
    }
  }
  if (body) body.classList.toggle('has-finish-bar', showFinish);
}

function confirmFinishRecap() {
  const { allLines } = buildRecapData();
  const takenLines = allLines.filter((m) => recapMatchesPanier(m, recapPanier) && !!recapTaken[m.key]);
  if (!takenLines.length) return;

  const courseIds = new Set();
  const takenIngIds = new Set();
  const affectedRecetteIds = new Set();
  takenLines.forEach((m) => {
    m.srcs.forEach((s) => {
      if (s.type === 'courses' && s.courseId) courseIds.add(s.courseId);
      else if (s.type === 'recette' && s.ingId) {
        takenIngIds.add(s.ingId);
        if (s.recetteId) affectedRecetteIds.add(s.recetteId);
      }
    });
  });

  const completedRecettes = [];
  const partialExclByRecette = new Map();
  affectedRecetteIds.forEach((rid) => {
    const rec = DATA.recettes.find((r) => r.id === rid && r.aAcheter === true);
    if (!rec) return;
    const allIngs = ingsOf(rid);
    if (!allIngs.length) return;
    const curExcl = new Set(Array.isArray(rec.ingredientsExclus) ? rec.ingredientsExclus : []);
    const allDone = allIngs.every((ing) => (
      takenIngIds.has(ing.id) || curExcl.has(ing.id) || Math.round(recetteBuyIngQty_(rec, ing) * 1e6) <= 0
    ));
    if (allDone) {
      completedRecettes.push(rec);
    } else {
      allIngs.forEach((ing) => { if (takenIngIds.has(ing.id)) curExcl.add(ing.id); });
      partialExclByRecette.set(rid, [...curExcl].slice(0, 200));
    }
  });

  const lines = [`${takenLines.length} article(s) pris seront validés :`];
  if (courseIds.size) lines.push(`• ${courseIds.size} article(s) de courses remis à 0 (panier vidé).`);
  if (takenIngIds.size) lines.push(`• ${takenIngIds.size} ingrédient(s) de recette marqués comme pris (exclus hors calendrier).`);
  if (completedRecettes.length) {
    const names = completedRecettes.map((r) => `« ${r.recette} »`).join(', ');
    lines.push(`• Recette(s) entièrement prise(s) : ${names} — décochée(s) (« À acheter ») et choix réinitialisés pour la prochaine fois.`);
  }

  openConfirm({
    title: 'Terminer les courses ?',
    text: lines.join('\n'),
    confirmLabel: `Valider (${takenLines.length} pris)`,
    confirmClass: '',
    onConfirm: async () => {
      const completedRecetteIds = new Set(completedRecettes.map((r) => r.id));
      const ops = [];
      courseIds.forEach((cid) => {
        ops.push({ ref: doc(db, 'courses', cid), data: { nb: 0, panier: 'Vide', updatedAt: serverTimestamp() } });
      });
      completedRecettes.forEach((rec) => {
        ops.push({ ref: doc(db, 'recettes', rec.id), data: { aAcheter: false, ingredientsExclus: [], ingredientsAjustes: {}, updatedAt: serverTimestamp() } });
      });
      partialExclByRecette.forEach((excl, rid) => {
        if (completedRecetteIds.has(rid)) return;
        ops.push({ ref: doc(db, 'recettes', rid), data: { ingredientsExclus: excl, updatedAt: serverTimestamp() } });
      });

      try {
        for (let i = 0; i < ops.length; i += 450) {
          const batch = writeBatch(db);
          ops.slice(i, i + 450).forEach((op) => batch.update(op.ref, op.data));
          await batch.commit();
        }
        takenLines.forEach((m) => { delete recapTaken[m.key]; });
        saveRecapTaken();
        renderRecap();
        msg(`Courses terminées (${takenLines.length} article(s) validé(s))`);
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, 'recap-finish');
        errorToast('Erreur lors de la validation des courses.');
      }
    },
  });
}

let _recapPickIdx = null, _recapQtyIngId = null, _recapQtyCtx = null, _recapNbId = null, _recapNbUnitQty = null, _recapNbLineUnit = '';
function recapIngClick(idx) {
  const m = _recapLines[idx]; if (!m || !m.srcs || !m.srcs.length) return;
  if (m.srcs.length === 1) { openRecapSrc(idx, 0); return; }
  _recapPickIdx = idx;
  $('recapPickTitle').textContent = m.name;
  $('recapPickList').innerHTML = m.srcs.map((s, i) => {
    const q = s.qty == null ? `${esc(s.rawQty)}${s.rawQty ? ' · ' : ''}×${s.nb}` : `${fmtQty(s.qty)} ${esc(m.unit)}`;
    return `<button class="recapPickBtn" onclick="recapPickChoose(${i})">${esc(s.name)}<span class="pq">${q}</span></button>`;
  }).join('');
  $('recapPickOverlay').style.display = 'flex';
}
function closeRecapPick() { $('recapPickOverlay').style.display = 'none'; _recapPickIdx = null; }
function recapPickChoose(i) {
  const lineIdx = _recapPickIdx; closeRecapPick();
  openRecapSrc(lineIdx, i);
}
function openRecapSrc(lineIdx, srcIdx) {
  const m = _recapLines[lineIdx]; if (!m || !m.srcs[srcIdx]) return;
  const s = m.srcs[srcIdx];
  if (s.type === 'courses') { openRecapNb(m, s); return; }
  openRecapQty(s.ingId, s);
}
function openRecapQty(ingId, src) {
  _recapQtyIngId = ingId;
  _recapQtyCtx = src ? { type: src.type, recetteId: src.recetteId, placementId: src.placementId || null, ingId } : null;
  renderRecapQty();
  if (_recapQtyIngId) $('recapQtyOverlay').style.display = 'flex';
}
function renderRecapQty() {
  const ing = DATA.recetteIngs.find((x) => x.id === _recapQtyIngId);
  if (!ing) { closeRecapQty(); return; }
  const rec = DATA.recettes.find((x) => x.id === ing.recetteId);
  if (!rec) { closeRecapQty(); return; }
  const isPl = _recapQtyCtx && _recapQtyCtx.type === 'planning' && _recapQtyCtx.placementId;
  const pl = isPl ? DATA.planningPlacements.find((x) => x.id === _recapQtyCtx.placementId) : null;
  const pers = pl ? pl.personnes : personsOf(rec);
  const q = pl ? planIngQty_(pl, ing) : recetteBuyIngQty_(rec, ing);
  const aj = (pl ? pl.ingredientsAjustes : rec.ingredientsAjustes) || {};
  const isAdj = Object.prototype.hasOwnProperty.call(aj, ing.id);
  $('recapQtyTitle').textContent = ing.name;
  $('recapQtyRecipe').textContent = pl ? `${rec.recette} · ${fmtRecetteDate(pl.date)}` : rec.recette;
  $('recapQtyBase').textContent = `${fmtQty(ing.base)} ${ing.unit} / pers.`;
  $('recapQtyPers').textContent = pers;
  $('recapQtyTotal').textContent = `${fmtQty(q)} ${ing.unit}`;
  const chip = $('recapQtyChip');
  if (isAdj) { chip.textContent = 'ajusté'; chip.className = 'ingchip adj'; }
  else { chip.textContent = `×${pers} · suit les personnes`; chip.className = 'ingchip follow'; }
  $('recapQtyResync').style.display = isAdj ? '' : 'none';
}
async function recapQtyStep(dir) {
  if (!_recapQtyIngId) return;
  if (_recapQtyCtx && _recapQtyCtx.type === 'planning' && _recapQtyCtx.placementId) {
    const pl = DATA.planningPlacements.find((x) => x.id === _recapQtyCtx.placementId);
    const ing = DATA.recetteIngs.find((x) => x.id === _recapQtyIngId);
    if (pl && ing) {
      const step = Number(ing.base) > 0 ? Number(ing.base) : 1;
      const q = Math.max(step, Math.round((planIngQty_(pl, ing) + dir * step) * 1000) / 1000);
      await setPlanIngQty_(pl, ing, q);
    }
  } else {
    await stepIng(_recapQtyIngId, dir);
  }
  renderRecapQty();
}
async function recapQtyResync() {
  if (!_recapQtyIngId) return;
  if (_recapQtyCtx && _recapQtyCtx.type === 'planning' && _recapQtyCtx.placementId) {
    await resyncPlanIng(_recapQtyCtx.placementId, _recapQtyIngId);
  } else {
    await resyncIng(_recapQtyIngId);
  }
  renderRecapQty();
}
function recapQtyOpenRecette() {
  const ing = DATA.recetteIngs.find((x) => x.id === _recapQtyIngId); if (!ing) return;
  const ctx = _recapQtyCtx;
  closeRecapQty();
  if (ctx && ctx.type === 'planning' && ctx.placementId) {
    openRecetteFromPlanning(ctx.placementId);
    recetteReturnTo = 'recap'; currentView = 'recettes';
    $('viewRecapBody').style.display = 'none';
    $('tabCourses').className = ''; $('tabRecettes').className = 'on';
    $('tabEvents').className = ''; $('tabRecap').className = '';
    syncModalHistory();
  } else {
    openRecetteFromRecap(ing.recetteId);
  }
}
function closeRecapQty() { $('recapQtyOverlay').style.display = 'none'; _recapQtyIngId = null; _recapQtyCtx = null; }
function openRecapNb(line, src) {
  _recapNbId = src.courseId; _recapNbUnitQty = src.unitQty; _recapNbLineUnit = line.unit || '';
  renderRecapNb();
  if (_recapNbId) $('recapNbOverlay').style.display = 'flex';
}
function renderRecapNb() {
  const c = DATA.courses.find((x) => x.id === _recapNbId);
  if (!c) { closeRecapNb(); return; }
  const nb = Number(c.nb) || 0;
  $('recapNbTitle').textContent = c.article;
  $('recapNbUnit').textContent = fmtCourseQty(c) || '—';
  $('recapNbVal').textContent = nb;
  $('recapNbTotal').textContent = _recapNbUnitQty != null
    ? `Total : ${fmtQty(_recapNbUnitQty * nb)} ${_recapNbLineUnit}`
    : `Total : ${fmtCourseQty(c) ? fmtCourseQty(c) + ' · ' : ''}×${nb}`;
}
async function recapNbStep(dir) {
  const c = DATA.courses.find((x) => x.id === _recapNbId); if (!c) return;
  await setNb(c.id, c.nb + dir);
  setTimeout(renderRecapNb, 100);
}
function closeRecapNb() { $('recapNbOverlay').style.display = 'none'; _recapNbId = null; _recapNbUnitQty = null; _recapNbLineUnit = ''; }
function openRecetteFromRecap(rid) {
  closeRecapPick(); openRecette(rid);
  recetteReturnTo = 'recap'; currentView = 'recettes';
  $('viewRecapBody').style.display = 'none';
  $('tabCourses').className = ''; $('tabRecettes').className = 'on';
  $('tabEvents').className = ''; $('tabRecap').className = '';
  syncModalHistory();
}
function backToRecapFromPane() { recetteReturnTo = 'list'; _recapHistPushed = false; show('recap'); }

// ---------- Events ----------
let curEventId = null, selectingCourses = false, courseSel = {}, lastCourseIds = [];
let selectingEvent = false, eventSel = {}, editingItemId = null;
let curDay = '', curMeal = 'À classer', curPart = 'Plat', editingPart = null, editItemPart = 'Plat';
let _recapOpen = {}, _clearSlot = null, _recapTouchX = null, _actionsSlot = null, _moveFrom = null;
let _findOpen = {}, _findPending = {}, _collapsedParts = {}, _addEventItemPart = '', _lastEventRayon = '';
let dupTargetId = null, _evMenuDocBound = false;

function curEvent() { return DATA.events.find((e) => e.id === curEventId) || null; }
function curItems() { return DATA.eventItems.filter((it) => it.eventId === curEventId); }
function isCatMeal(m) { return !MEAL_TYPES.includes(m || curMeal); }
function eventDays(e) {
  const out = []; if (!e || !e.dateDebut || !e.dateFin) return out;
  const d = new Date(e.dateDebut + 'T12:00:00'), end = new Date(e.dateFin + 'T12:00:00');
  while (d <= end && out.length < 62) { out.push(d.toISOString().slice(0, 10)); d.setDate(d.getDate() + 1); }
  return out;
}
function fmtDay(iso) {
  const d = new Date(iso + 'T12:00:00');
  return { j: ['Dim','Lun','Mar','Mer','Jeu','Ven','Sam'][d.getDay()], s: d.getDate() + ' ' + ['janv','févr','mars','avr','mai','juin','juil','août','sept','oct','nov','déc'][d.getMonth()] };
}
function slotLabel(day, meal) { return EVENT_CATS.includes(meal) ? meal : (fmtDay(day).j + ' ' + fmtDay(day).s + ' ' + meal.toLowerCase()); }
function todayIso_() { const d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
function defaultDay_(days) { const t = todayIso_(); if (days.includes(t)) return t; for (const dy of days) if (dy > t) return dy; return days[days.length - 1]; }
function defaultMeal_() { return new Date().getHours() < 14 ? 'Midi' : 'Dîner'; }
function mealPart(day, meal, part) {
  const t = DATA.mealTitles.find((x) => x.eventId === curEventId && x.jour === day && x.repas === meal && (x.partie || 'Plat') === part);
  return t ? { id: t.id, titre: t.titre || '', preparation: t.preparation || '' } : { id: null, titre: '', preparation: '' };
}
function mealTitle(day, meal) { return mealPart(day, meal, 'Plat').titre; }

// ---------- Blocs recette d'événement (#122) ----------
// Un créneau (jour + type de repas, ou catégorie) contient des blocs recette
// (collection eventRecipeBlocks) et des articles libres. Les anciens titres
// de repas (mealTitles, Midi/Dîner uniquement) apparaissent comme des
// « pseudo-blocs » (clé 'mt:<partie>') : les modifier ou les déplacer les
// convertit en vrais blocs, sans perdre ni titres ni articles.
function blocksForSlot(jour, repas) {
  const out = [];
  DATA.eventBlocks
    .filter((b) => b.eventId === curEventId && b.repas === repas && (b.jour || '') === (jour || ''))
    .forEach((b) => out.push({ ...b, pseudo: false }));
  if (repas === 'Midi' || repas === 'Dîner') {
    PARTS.forEach((p) => {
      const t = mealPart(jour, repas, p);
      if (t.titre || t.preparation) {
        out.push({
          pseudo: true, id: 'mt:' + p, titleId: t.id, jour, repas,
          titre: t.titre, categorie: p, partie: p, personnes: null,
          preparation: t.preparation, recetteId: '', ordre: 0,
        });
      }
    });
  }
  return out.sort((a, b) => recetteCatIdx(a.categorie) - recetteCatIdx(b.categorie)
    || (a.ordre - b.ordre)
    || String(a.titre).localeCompare(String(b.titre), 'fr'));
}
function blockItems_(block, slotItems) {
  const list = block.pseudo
    ? slotItems.filter((it) => !it.blocId && (it.partie || 'Plat') === block.partie)
    : slotItems.filter((it) => it.blocId === block.id);
  return list.slice().sort((a, b) => {
    const ao = typeof a.ordre === 'number' ? a.ordre : null;
    const bo = typeof b.ordre === 'number' ? b.ordre : null;
    if (ao !== null && bo !== null) return ao - bo;
    if (ao !== null) return -1;
    if (bo !== null) return 1;
    return String(a.rayon).localeCompare(String(b.rayon), 'fr') || String(a.name).localeCompare(String(b.name), 'fr');
  });
}
function blockCollapseKey_(block) {
  // Les pseudo-blocs partagent leur « id » (mt:<partie>) entre créneaux : la
  // clé d'état embarque jour + repas pour ne pas les confondre quand
  // plusieurs repas d'un jour sont affichés ensemble.
  return block.pseudo
    ? `${curEventId || ''}|blk|mt|${block.jour || ''}|${block.repas}|${block.partie}`
    : `${curEventId || ''}|blk|b|${block.id}`;
}
function toggleBlockCollapse(key) {
  _collapsedParts[key] = !_collapsedParts[key];
  renderEvents();
}
function slotItems_() {
  return curItems().filter((it) => it.repas === curMeal && (isCatMeal() || it.jour === curDay));
}
function slotItemsOf_(jour, repas) {
  if (jour) return curItems().filter((it) => it.repas === repas && it.jour === jour);
  // Créneau sans jour : pour un type de repas, seuls les articles sans jour
  // (héritage des anciennes catégories) ; pour une catégorie, tous les siens.
  if (MEAL_TYPES.includes(repas)) return curItems().filter((it) => it.repas === repas && !(it.jour || ''));
  return curItems().filter((it) => it.repas === repas);
}

// Sections de repas de la page événement : ouvertes/fermées par créneau
// (fermées par défaut, noms des recettes visibles quand c'est fermé).
let _evMealOpen = {};
function evMealKey_(jour, repas) { return `${curEventId || ''}|evm|${jour || ''}|${repas}`; }
function toggleEvMeal(key) {
  _evMealOpen[key] = _evMealOpen[key] !== true;
  renderEvents();
}
function openFindItemTo(jour, repas) {
  if (jour) curDay = jour;
  curMeal = repas;
  openFindItem();
}
function evAddFreeItem(jour, repas) {
  if (jour) curDay = jour;
  curMeal = repas;
  openAddEventItem(jour ? 'Plat' : '');
}

// --- ＋ de la ligne de date : ajouter une recette en choisissant le repas
// concerné (créé au besoin), puis l'éditeur de bloc s'ouvre sur ce repas. ---
function openEvAddRecette(jourOpt) {
  const ev = curEvent(); if (!ev) return;
  if (jourOpt) curDay = jourOpt; // mode « Tous » : le ＋ d'un jour vise ce jour-là
  const days = eventDays(ev);
  $('evAddRecetteTitle').textContent = days.length
    ? `Ajouter une recette — ${fmtDay(curDay).j} ${fmtDay(curDay).s}`
    : 'Ajouter une recette';
  let html = '';
  if (days.length) {
    MEAL_TYPES.forEach((m) => {
      const cnt = blocksForSlot(curDay, m).length;
      html += `<button type="button" class="plan-type-btn" onclick="chooseEvAddMeal('${jsStr(curDay)}','${jsStr(m)}')">${MEAL_ICONS[m] || ''} ${esc(m)}${cnt ? ` (${cnt})` : ''}</button>`;
    });
    html += '<div class="rayonhead">Sans jour (catégories)</div>';
  }
  EVENT_CATS.filter((c) => !MEAL_TYPES.includes(c)).forEach((c) => {
    const cnt = blocksForSlot('', c).length;
    html += `<button type="button" class="plan-type-btn" onclick="chooseEvAddMeal('','${jsStr(c)}')">${MEAL_ICONS[c] || '📦'} ${esc(c)}${cnt ? ` (${cnt})` : ''}</button>`;
  });
  if (!days.length) {
    EVENT_CATS.filter((c) => MEAL_TYPES.includes(c)).forEach((c) => {
      const cnt = blocksForSlot('', c).length;
      html += `<button type="button" class="plan-type-btn" onclick="chooseEvAddMeal('','${jsStr(c)}')">${MEAL_ICONS[c] || '📦'} ${esc(c)}${cnt ? ` (${cnt})` : ''}</button>`;
    });
  }
  $('evAddRecetteList').innerHTML = html || '<div class="sub">Aucun repas disponible.</div>';
  $('evAddRecetteOverlay').style.display = 'flex';
}
function closeEvAddRecette() { $('evAddRecetteOverlay').style.display = 'none'; }
function chooseEvAddMeal(jour, repas) {
  closeEvAddRecette();
  if (jour) curDay = jour;
  curMeal = repas;
  openNewBlock();
}
function blockKey_(b) {
  return b.pseudo ? `mt:${b.jour || ''}|${b.repas}|${b.partie}` : b.id;
}
function resolveBlockKey_(key) {
  const k = String(key);
  if (k.startsWith('mt:')) {
    const parts = k.slice(3).split('|');
    const partie = parts.pop();
    const repas = parts.pop();
    const jour = parts.join('|');
    return blocksForSlot(jour, repas).find((b) => b.pseudo && b.partie === partie) || null;
  }
  return DATA.eventBlocks.find((b) => b.id === k) || null;
}

let _addEventItemBlocId = '';
function openAddEventItemToBlock(key) {
  if (String(key).startsWith('mt:')) {
    const b = resolveBlockKey_(key); if (!b) return;
    curDay = b.jour || curDay;
    curMeal = b.repas;
    _addEventItemBlocId = '';
    openAddEventItem(b.partie);
    return;
  }
  _addEventItemBlocId = key;
  openAddEventItem('');
  const sub = $('addEventItemSub');
  const b = DATA.eventBlocks.find((x) => x.id === key);
  if (sub && b) sub.textContent = `🧱 ${b.titre || b.categorie} · ${slotLabel(b.jour, b.repas)}`;
}

// ---------- Fiche d'un bloc recette d'événement (3e série) ----------
// Cliquer la ligne d'un bloc ouvre sa fiche, harmonisée avec la fiche
// recette du catalogue (même conteneur, même en-tête). Le bloc est une
// COPIE propre à l'événement : titre, personnes, ingrédients et
// préparation vivent dans l'événement (eventRecipeBlocks / eventItems) ;
// rien ici n'écrit dans la recette d'origine du catalogue — le lien
// `recetteId` n'est qu'une mention informative.
let blockFicheKey = '';
let blockPreviewOpen = false;
let blockUiForKey = '';

function openBlockFiche(key) {
  if (Date.now() - _lastDragEnd < 350) return; // fin d'un glisser : pas d'ouverture parasite
  const b = resolveBlockKey_(key); if (!b) return;
  blockFicheKey = key;
  blockPreviewOpen = false;
  recetteEditing = false;
  recetteEditDraft = null;
  recetteEditDirty = false;
  prepColorMenuOpen = false;
  editPrepFabOpen = false;
  $('viewEvents').style.display = 'none';
  $('viewEventsBody').style.display = 'none';
  renderBlockFiche();
  updateSummary();
  updateFabVisibility();
  syncEtapesEditingChrome_();
  syncModalHistory();
  window.scrollTo(0, 0);
}

function closeBlockFiche() {
  blockFicheKey = '';
  blockUiForKey = '';
  blockPreviewOpen = false;
  if (recetteEditDraft && recetteEditDraft.kind === 'block') {
    recetteEditing = false;
    recetteEditDraft = null;
    recetteEditDirty = false;
    prepColorMenuOpen = false;
    editPrepFabOpen = false;
  }
  const box = $('viewRecetteDetail');
  if (box) { delete box.dataset.editMounted; box.style.display = 'none'; box.innerHTML = ''; }
  if (currentView === 'events') {
    $('viewEvents').style.display = '';
    $('viewEventsBody').style.display = '';
  }
  syncEtapesEditingChrome_();
  render();
  syncModalHistory();
}

function toggleBlockPreview() {
  blockPreviewOpen = !blockPreviewOpen;
  renderBlockFiche();
}

function blockFicheItemRowHtml_(it) {
  const qteLabel = eventItemQtyLabel_(it);
  // 11e série : clic sur .grow pour éditer l'article (pas de crayon, pas de texte barré quand coché).
  const nameHtml = `<div class="name">${esc(it.name)}</div>${qteLabel ? `<div class="sub">${esc(qteLabel)}</div>` : ''}${it.commentaire ? `<div class="cmt">${esc(it.commentaire)}</div>` : ''}`;
  return `<div class="item"><input type="checkbox" ${it.achete ? 'checked' : ''} onchange="toggleEventItem('${jsStr(it.id)}',this.checked)"><div class="grow" title="Modifier l'article" onclick="openEditItem('${jsStr(it.id)}')">${nameHtml}</div><button class="delbtn" data-del="e${esc(it.id)}" title="Supprimer" onclick="askDeleteEventItem('${jsStr(it.id)}')">🗑</button></div>`;
}

function renderBlockFiche() {
  const box = $('viewRecetteDetail');
  if (!box || !blockFicheKey) return;
  const b = resolveBlockKey_(blockFicheKey);
  if (!b) { closeBlockFiche(); return; }
  const bKey = blockKey_(b);
  if (blockUiForKey !== bKey) {
    blockUiForKey = bKey;
    blockPreviewOpen = false;
  }
  if (recetteEditing && recetteEditDraft && recetteEditDraft.kind === 'block' && recetteEditDraft.id === b.id) {
    // Préserve le DOM, le focus et le clavier lors des instantanés Firestore en arrière-plan.
    if (box.dataset.editMounted !== '1') {
      box.dataset.editMounted = '1';
      renderRecetteEdit_(box);
    }
    if (cookState && cookState.blocKey && !_cookStage) renderCook();
    return;
  }
  delete box.dataset.editMounted;
  const items = blockItems_(b, slotItemsOf_(b.jour || '', b.repas));
  const linked = b.recetteId ? DATA.recettes.find((x) => x.id === b.recetteId) : null;
  const pers = Math.max(1, Number(b.personnes) || 4);
  const doneCount = items.filter((it) => it.achete).length;

  const headActionsHtml = b.pseudo
    ? `<button type="button" class="fiche-edit-btn" onclick="openBlockHead('${jsStr(bKey)}')">✎ Convertir en bloc</button>`
    : `<button type="button" class="fiche-edit-btn" onclick="openBlockEdit('ings')" aria-label="Éditer le bloc recette">✎ Éditer</button>` +
      `<button type="button" class="fiche-cook-btn" title="Cuisiner pour ${pers} personne(s)" onclick="openCookBlock('${jsStr(bKey)}')">${CHEF_HAT_SVG_}<span>Cuisiner</span><span class="fiche-cook-pers">${pers}</span></button>`;

  const headHtml =
    `<div class="fiche-head">` +
      `<button type="button" class="back" title="Retour" aria-label="Retour" onclick="closeBlockFiche()">‹</button>` +
      `<div class="fiche-head-actions">${headActionsHtml}</div>` +
    `</div>`;

  const badges = [`<span class="rmeta-badge">📅 ${esc(slotLabel(b.jour || '', b.repas))}</span>`];
  if (linked) {
    badges.push(`<span class="rmeta-badge" title="La fiche ci-dessous est la copie propre à l’événement : la modifier ne change pas la recette du catalogue.">🧱 Copie de « ${esc(linked.recette)} »</span>`);
  } else if (b.pseudo) {
    badges.push('<span class="rmeta-badge">Ancien titre de repas — à convertir en bloc</span>');
  }

  const titleHtml =
    `<div class="fiche-title-block">` +
      `<div class="fiche-title-row"><span class="fiche-title-icon">${iconRecette({ categorie: b.categorie })}</span><h1 class="fiche-title-text">${esc(b.titre || b.categorie || 'Bloc recette')}</h1></div>` +
      `<div class="fiche-title-meta"><div class="rmeta-list">${badges.join('')}</div></div>` +
    `</div>`;

  // #135/#138 : héritage photo en lecture seule si le bloc est lié à une recette ayant une photo
  const inheritedPhoto = (linked && recettePrimaryPhoto_(linked, 'full'))
    || (typeof b.inheritedPhotoUrl === 'string' && /^(\/api\/media\/|https:\/\/)/.test(b.inheritedPhotoUrl) ? b.inheritedPhotoUrl : '');
  const photoHtml = inheritedPhoto
    ? `<div class="fiche-block-photo" onclick="openBlockLightbox('${jsStr(bKey)}')"><img loading="lazy" src="${esc(inheritedPhoto)}" alt="${esc(b.titre || '')}"></div>`
    : '';

  const blockCardHtml = b.pseudo
    ? ''
    : `<div class="fiche-block-card">` +
        `<span class="fiche-date-pers"><span aria-label="Personnes">👥</span><button type="button" aria-label="Moins de personnes" onclick="blockFicheStepPers('${jsStr(bKey)}',-1)">−</button><span class="n">${pers}</span><button type="button" aria-label="Plus de personnes" onclick="blockFicheStepPers('${jsStr(bKey)}',1)">+</button></span>` +
        `<div class="fiche-block-actions">` +
          `<button type="button" class="mini-iconbtn" title="Déplacer le bloc" aria-label="Déplacer le bloc" onclick="openBlockMove('${jsStr(bKey)}')">⇄</button>` +
          `<button type="button" class="mini-iconbtn planctx-del" data-del="blk${esc(b.id)}" title="Supprimer le bloc" aria-label="Supprimer le bloc" onclick="askDeleteBlock('${jsStr(bKey)}')">🗑</button>` +
        `</div>` +
      `</div>`;

  const itemsHtml = items.length
    ? items.map(blockFicheItemRowHtml_).join('')
    : '<div class="count" style="padding:6px 2px">Aucun ingrédient dans ce bloc pour le moment.</div>';

  const buySecHtml =
    `<div class="fiche-buy-sec">` +
      `<div class="fiche-buy-head">` +
        `<div><div class="fiche-sec-label green">Ingrédients du bloc${items.length ? ` · ${doneCount}/${items.length} achetés` : ''}</div><div class="fiche-buy-sub">Touchez une ligne pour modifier</div></div>` +
        `<button type="button" class="fiche-buy-addbtn" title="Ajouter un ingrédient au bloc" aria-label="Ajouter un ingrédient au bloc" onclick="openAddEventItemToBlock('${jsStr(bKey)}')">＋ Ajouter</button>` +
      `</div>` +
      itemsHtml +
    `</div>`;

  // Aperçu dépliable de la recette (ingrédients + préparation structurée), aligné #137
  const prepText = (b.preparation || '').trim();
  const previewBodyHtml = blockPreviewOpen
    ? `<div class="fiche-preview-body">` +
        `<div>` +
          `<div class="fiche-sec-label">Ingrédients (${pers} pers.)</div>` +
          (items.length
            ? `<ul>${items.map((it) => { const ql = eventItemQtyLabel_(it); return `<li>${esc(it.name)}${ql ? ` — <strong>${esc(ql)}</strong>` : ''}</li>`; }).join('')}</ul>`
            : `<div class="count" style="padding:4px 0">Aucun ingrédient.</div>`) +
        `</div>` +
        `<div>` +
          `<div class="fiche-sec-label">Préparation</div>` +
          (prepText
            ? `<div class="recette-prep-body" style="margin-top:6px">${renderEtapesHtml(b.preparation)}</div>`
            : `<div class="count" style="padding:4px 0">Aucune étape renseignée.</div>`) +
        `</div>` +
        (!b.pseudo ? `<button type="button" class="fiche-preview-edit-btn" onclick="openBlockEdit('prep')">✎ Modifier la préparation</button>` : '') +
      `</div>`
    : '';

  const previewHtml =
    `<div class="fiche-preview-card">` +
      `<button type="button" class="fiche-preview-toggle" onclick="toggleBlockPreview()" aria-expanded="${blockPreviewOpen}">` +
        `<span>Aperçu de la recette</span><span>${blockPreviewOpen ? '▾' : '▸'}</span>` +
      `</button>` +
      previewBodyHtml +
    `</div>`;

  box.innerHTML = headHtml + titleHtml + photoHtml + blockCardHtml + buySecHtml + previewHtml;
  box.style.display = '';
  if (cookState && cookState.blocKey && !_cookStage) renderCook();
}

async function blockFicheStepPers(key, d) {
  const b = resolveBlockKey_(key); if (!b || b.pseudo) return;
  const n = Math.max(1, Math.min(99, (Number(b.personnes) || planPers_()) + d));
  if (n === b.personnes) return;
  setPlanPers_(n); // même défaut « dernier nombre utilisé » que le semainier
  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('PATCH', `/api/invited-events/${encodeURIComponent(b.eventId)}/blocks/${encodeURIComponent(b.id)}`, { personnes: n });
      return;
    }
    // Hors éditeur : personnes du bloc uniquement (les quantités ajustées à la main sont préservées).
    await updateDoc(doc(db, 'eventRecipeBlocks', b.id), { personnes: n, updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `eventRecipeBlocks/${b.id}`);
    errorToast('Erreur : nombre de personnes non enregistré.');
  }
}

function openBlockHead(key) {
  const b = resolveBlockKey_(key); if (!b) return;
  if (b.pseudo) {
    curDay = b.jour || curDay;
    curMeal = b.repas;
    openPart(b.partie);
    return;
  }
  openBlockEdit('ings');
}

// --- Création / édition rapide de bloc recette ---
let editingBlockId = null, blockRecetteId = '', blockPers = 4;
function openNewBlock() {
  editingBlockId = null;
  blockRecetteId = '';
  blockPers = planPers_();
  $('blockEditorTitle').textContent = 'Nouveau bloc recette';
  $('blockNameInput').value = '';
  $('blockCatSelect').value = 'Plat';
  $('blockPrepInput').value = '';
  $('blockImportIngs').checked = true;
  const wrap = $('blockLinkedRecetteWrap');
  if (wrap) wrap.style.display = userRole === 'event_guest' ? 'none' : '';
  renderBlockEditor_();
  $('blockOverlay').style.display = 'flex';
}
function openBlockEditor(blockId) {
  const b = DATA.eventBlocks.find((x) => x.id === blockId); if (!b) return;
  editingBlockId = blockId;
  blockRecetteId = b.recetteId || '';
  blockPers = b.personnes || 4;
  $('blockEditorTitle').textContent = 'Modifier le bloc recette';
  $('blockNameInput').value = b.titre || '';
  $('blockCatSelect').value = b.categorie || 'Plat';
  $('blockPrepInput').value = b.preparation || '';
  $('blockImportIngs').checked = false;
  const wrap = $('blockLinkedRecetteWrap');
  if (wrap) wrap.style.display = userRole === 'event_guest' ? 'none' : '';
  renderBlockEditor_();
  $('blockOverlay').style.display = 'flex';
}
function closeBlockEditor() { $('blockOverlay').style.display = 'none'; editingBlockId = null; blockRecetteId = ''; }
function blockStepPers(d) {
  blockPers = Math.max(1, Math.min(99, (Number(blockPers) || 4) + d));
  const el = $('blockPersVal'); if (el) el.textContent = String(blockPers);
}
function renderBlockEditor_() {
  const persEl = $('blockPersVal'); if (persEl) persEl.textContent = String(blockPers);
  const sel = blockRecetteId ? DATA.recettes.find((x) => x.id === blockRecetteId) : null;
  const selEl = $('blockRecetteSel');
  if (selEl) selEl.textContent = sel ? `${iconRecette(sel)} ${sel.recette}` : 'Aucune recette liée';
  const listEl = $('blockRecetteList');
  if (listEl) {
    const q = findNorm(($('blockRecetteSearch') ? $('blockRecetteSearch').value : '').trim());
    const list = DATA.recettes
      .filter((r) => !q || findNorm(r.recette).includes(q))
      .sort((a, b) => a.recette.localeCompare(b.recette, 'fr'));
    listEl.innerHTML = list.length
      ? list.map((r) => { const th = recettePrimaryPhoto_(r, 'thumb'); return `<button type="button" class="import-recette-row${r.id === blockRecetteId ? ' on' : ''}" onclick="pickBlockRecette('${jsStr(r.id)}')">${th ? `<img class="pick-thumb" loading="lazy" src="${esc(th)}" alt="">` : `<span>${iconRecette(r)}</span>`}<span class="ir-name">${esc(r.recette)}</span><span class="ir-meta">${esc(r.categorie || '')}</span></button>`; }).join('')
      : '<div class="count">Aucune recette trouvée.</div>';
  }
}
function pickBlockRecette(id) {
  blockRecetteId = blockRecetteId === id ? '' : id;
  const r = DATA.recettes.find((x) => x.id === blockRecetteId);
  if (r) {
    if (!$('blockNameInput').value.trim()) $('blockNameInput').value = r.recette;
    // #138 : conserver le HTML structuré (sections, gras, italique, souligné, couleurs).
    if (!$('blockPrepInput').value.trim()) $('blockPrepInput').value = sanitizeEtapesHtml(String(r.etapes || '')).slice(0, 10000);
    if (RECETTE_CATS.includes(r.categorie)) $('blockCatSelect').value = r.categorie;
    const imp = $('blockImportIngs'); if (imp) imp.checked = true;
  }
  renderBlockEditor_();
}

// Plan d'import d'ingrédients vers un bloc : quantités structurées (qteNombre/qteUnite)
// et ordre préservé depuis la recette catalogue (#138).
function computeImportPlanForBlock(recette, persons, existingItems) {
  const recPersons = personsOf(recette);
  const existingNames = new Set((existingItems || []).map((it) => findNorm(it.name)));
  const batchNames = new Set();
  const toAdd = [];
  let skippedDupes = 0, skippedZero = 0;
  ingsOf(recette.id).forEach((ing, idx) => {
    const rawQty = persons === recPersons ? ingQty(recette, ing) : (Number(ing.base) || 0) * persons;
    if (Math.round(rawQty * 1e6) <= 0) { skippedZero++; return; }
    const key = findNorm(ing.name);
    if (!key || existingNames.has(key) || batchNames.has(key)) { skippedDupes++; return; }
    batchNames.add(key);
    const unitRaw = String(ing.unit || '').trim().slice(0, 40);
    const qteNombre = Math.min(1000000, Math.round(rawQty * 100) / 100);
    toAdd.push({
      name: String(ing.name || '').trim().slice(0, 200),
      rayon: validRayon(ing.rayon),
      quantite: 1,
      qteNombre,
      qteUnite: unitRaw,
      commentaire: '',
      ordre: Math.min(100000, idx),
    });
  });
  return { toAdd, skippedDupes, skippedZero };
}

async function saveBlockEditor() {
  const e = curEvent(); if (!e) return;
  const editing = editingBlockId ? DATA.eventBlocks.find((x) => x.id === editingBlockId) : null;
  const jour = editing ? (editing.jour || '') : (isCatMeal() ? '' : curDay);
  const repas = editing ? editing.repas : curMeal;
  const recette = (userRole !== 'event_guest' && blockRecetteId) ? DATA.recettes.find((x) => x.id === blockRecetteId) : null;
  let titre = $('blockNameInput').value.trim().slice(0, 200);
  if (!titre && recette) titre = recette.recette;
  if (!titre) { msg('Titre du bloc manquant'); return; }
  const categorie = RECETTE_CATS.includes($('blockCatSelect').value) ? $('blockCatSelect').value : 'Plat';
  let preparation = $('blockPrepInput').value.slice(0, 10000);
  if (!preparation && recette) preparation = sanitizeEtapesHtml(String(recette.etapes || '')).slice(0, 10000);
  const doImport = !!(recette && $('blockImportIngs').checked);
  const blockId = editing ? editing.id : null;
  closeBlockEditor();
  try {
    if (userRole === 'event_guest') {
      if (editing) {
        await invitedGuestAction('PATCH', `/api/invited-events/${encodeURIComponent(e.id)}/blocks/${encodeURIComponent(editing.id)}`, {
          titre, categorie, personnes: blockPers, preparation,
        });
      } else {
        await invitedGuestAction('POST', `/api/invited-events/${encodeURIComponent(e.id)}/blocks`, {
          jour, repas, titre, categorie, personnes: blockPers, preparation,
        });
      }
      _evMealOpen[evMealKey_(jour, repas)] = true;
      msg('Bloc enregistré');
      return;
    }
    const batch = writeBatch(db);
    let targetId = blockId;
    if (editing) {
      batch.update(doc(db, 'eventRecipeBlocks', editing.id), {
        titre, categorie, recetteId: blockRecetteId || '', personnes: blockPers, preparation,
        updatedAt: serverTimestamp(),
      });
    } else {
      const ref = doc(collection(db, 'eventRecipeBlocks'));
      targetId = ref.id;
      const ordre = DATA.eventBlocks.filter((b) => b.eventId === e.id && b.repas === repas && (b.jour || '') === jour).length;
      batch.set(ref, {
        householdId: activeHouseholdId,
        eventId: e.id,
        jour,
        repas,
        titre,
        categorie,
        recetteId: blockRecetteId || '',
        personnes: blockPers,
        preparation,
        ordre,
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    let added = 0;
    if (doImport) {
      const existingItems = targetId ? curItems().filter((it) => it.blocId === targetId) : [];
      const plan = computeImportPlanForBlock(recette, blockPers, existingItems);
      plan.toAdd.forEach((item) => {
        batch.set(doc(collection(db, 'eventItems')), {
          householdId: activeHouseholdId,
          eventId: e.id,
          name: item.name,
          rayon: item.rayon,
          quantite: item.quantite,
          achete: false,
          ajoutePar: currentUserName,
          modifiePar: '',
          jour,
          repas,
          image: '',
          partie: '',
          commentaire: item.commentaire,
          qteNombre: item.qteNombre,
          qteUnite: item.qteUnite,
          blocId: targetId,
          ordre: item.ordre,
          createdByUid: currentUser.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        added++;
      });
    }
    await batch.commit();
    _evMealOpen[evMealKey_(jour, repas)] = true; // montrer le bloc créé/modifié
    msg(added ? `Bloc enregistré · ${added} ingrédient(s) importé(s)` : 'Bloc enregistré');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'eventRecipeBlocks');
    errorToast('Erreur lors de l’enregistrement du bloc.');
  }
}

// Conversion d'un pseudo-bloc (titre de repas) en vrai bloc recette
async function convertPartToBlock() {
  const e = curEvent(); if (!e || !editingPart) return;
  const part = editingPart, day = curDay, meal = curMeal;
  const t = mealPart(day, meal, part);
  const titre = ($('partNameInput').value.trim() || t.titre || '').slice(0, 200);
  const preparation = ($('partPrepInput').value || t.preparation || '').slice(0, 10000);
  closePart();
  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('POST', `/api/invited-events/${encodeURIComponent(e.id)}/blocks/convert-part`, {
        jour: day, repas: meal, partie: part, titre: titre || part, preparation, personnes: planPers_(),
      });
      msg('Converti en bloc recette');
      return;
    }
    const batch = writeBatch(db);
    const ref = doc(collection(db, 'eventRecipeBlocks'));
    const ordre = DATA.eventBlocks.filter((b) => b.eventId === e.id && b.repas === meal && (b.jour || '') === day).length;
    batch.set(ref, {
      householdId: activeHouseholdId,
      eventId: e.id,
      jour: day,
      repas: meal,
      titre: titre || part,
      categorie: part,
      recetteId: '',
      personnes: planPers_(),
      preparation,
      ordre,
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    if (t.id) batch.delete(doc(db, 'mealTitles', t.id));
    curItems()
      .filter((it) => it.jour === day && it.repas === meal && !it.blocId && (it.partie || 'Plat') === part)
      .forEach((it) => batch.update(doc(db, 'eventItems', it.id), { blocId: ref.id, partie: '', updatedAt: serverTimestamp() }));
    await batch.commit();
    msg('Converti en bloc recette');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'eventRecipeBlocks');
    errorToast('Erreur lors de la conversion en bloc.');
  }
}

// --- Déplacement d'un bloc (inter-repas / inter-jours) ---
let moveBlockKey = null;
let moveBlockDay;
function openBlockMove(key) {
  moveBlockKey = key;
  moveBlockDay = undefined;
  const b = resolveBlockKey_(key); if (!b) return;
  $('moveBlockTitle').textContent = `Déplacer « ${b.titre || b.categorie} » vers…`;
  renderBlockMove_();
  $('moveBlockOverlay').style.display = 'flex';
}
function pickBlockMoveDay(iso) {
  moveBlockDay = iso === null ? undefined : iso;
  renderBlockMove_();
}
function renderBlockMove_() {
  const b = resolveBlockKey_(moveBlockKey); if (!b) return;
  const list = $('moveBlockList'); if (!list) return;
  let html = '';
  if (moveBlockDay === undefined) {
    html += '<div class="rayonhead">Choisir un jour</div>';
    eventDays(curEvent()).forEach((iso) => {
      const actuel = iso === (b.jour || '');
      html += `<button type="button" class="plan-type-btn${actuel ? ' on' : ''}" onclick="pickBlockMoveDay('${jsStr(iso)}')">${fmtDay(iso).j} ${fmtDay(iso).s}${actuel ? ' (jour actuel)' : ''}</button>`;
    });
    const cats = EVENT_CATS.filter((c) => !MEAL_TYPES.includes(c));
    if (cats.length) {
      html += '<div class="rayonhead">Sans jour (catégories)</div>';
      cats.forEach((c) => {
        if (b.repas === c && !(b.jour || '')) return;
        html += `<button type="button" class="plan-type-btn" onclick="doBlockMove('','${jsStr(c)}')">${MEAL_ICONS[c] || '📦'} ${esc(c)}</button>`;
      });
    }
  } else {
    const iso = moveBlockDay;
    html += `<button type="button" class="plan-type-btn ghost" onclick="pickBlockMoveDay(null)">‹ Autre jour</button>`;
    html += `<div class="rayonhead">${fmtDay(iso).j} ${fmtDay(iso).s} — quel repas ?</div>`;
    MEAL_TYPES.forEach((m) => {
      const isOriginMeal = m === b.repas;
      const isCurrent = isOriginMeal && iso === (b.jour || '');
      html += `<button type="button" class="plan-type-btn${isOriginMeal && !isCurrent ? ' on' : ''}" ${isCurrent ? 'disabled' : ''} onclick="doBlockMove('${jsStr(iso)}','${jsStr(m)}')">${MEAL_ICONS[m] || ''} ${esc(m)}${isCurrent ? ' (actuel)' : (isOriginMeal ? ' (repas d’origine)' : '')}</button>`;
    });
  }
  list.innerHTML = html || '<div class="sub">Aucune autre destination.</div>';
}
function closeBlockMove() { $('moveBlockOverlay').style.display = 'none'; moveBlockKey = null; moveBlockDay = undefined; }
async function doBlockMove(destJour, destRepas) {
  const key = moveBlockKey;
  const b = resolveBlockKey_(key);
  closeBlockMove();
  const e = curEvent(); if (!e || !b) return;
  try {
    if (userRole === 'event_guest') {
      if (b.pseudo) {
        await invitedGuestAction('POST', `/api/invited-events/${encodeURIComponent(e.id)}/blocks/convert-part`, {
          jour: b.jour || '', repas: b.repas, partie: b.partie,
          destJour, destRepas,
          titre: b.titre || b.partie, preparation: b.preparation || '', personnes: planPers_(),
        });
      } else {
        await invitedGuestAction('PATCH', `/api/invited-events/${encodeURIComponent(e.id)}/blocks/${encodeURIComponent(b.id)}`, {
          jour: destJour, repas: destRepas,
        });
      }
      _evMealOpen[evMealKey_(destJour, destRepas)] = true;
      msg('Bloc déplacé');
      return;
    }
    const batch = writeBatch(db);
    const ordre = DATA.eventBlocks.filter((x) => x.eventId === e.id && x.repas === destRepas && (x.jour || '') === destJour).length;
    if (b.pseudo) {
      const ref = doc(collection(db, 'eventRecipeBlocks'));
      batch.set(ref, {
        householdId: activeHouseholdId,
        eventId: e.id,
        jour: destJour,
        repas: destRepas,
        titre: b.titre || b.partie,
        categorie: b.partie,
        recetteId: '',
        personnes: planPers_(),
        preparation: b.preparation || '',
        ordre,
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      if (b.titleId) batch.delete(doc(db, 'mealTitles', b.titleId));
      blockItems_(b, slotItemsOf_(b.jour || '', b.repas)).forEach((it) => {
        batch.update(doc(db, 'eventItems', it.id), { jour: destJour, repas: destRepas, blocId: ref.id, partie: '', updatedAt: serverTimestamp() });
      });
    } else {
      batch.update(doc(db, 'eventRecipeBlocks', b.id), { jour: destJour, repas: destRepas, ordre, updatedAt: serverTimestamp() });
      curItems().filter((it) => it.blocId === b.id).forEach((it) => {
        batch.update(doc(db, 'eventItems', it.id), { jour: destJour, repas: destRepas, updatedAt: serverTimestamp() });
      });
    }
    await batch.commit();
    _evMealOpen[evMealKey_(destJour, destRepas)] = true;
    msg('Bloc déplacé');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'eventRecipeBlocks');
    errorToast('Erreur lors du déplacement du bloc.');
  }
}

function askDeleteBlock(key) {
  const b = resolveBlockKey_(key); if (!b) return;
  const items = blockItems_(b, slotItemsOf_(b.jour || '', b.repas));
  confirmCallback = async () => {
    try {
      if (userRole === 'event_guest') {
        if (!b.pseudo) {
          await invitedGuestAction('DELETE', `/api/invited-events/${encodeURIComponent(b.eventId)}/blocks/${encodeURIComponent(b.id)}`);
        }
        if (blockFicheKey) closeBlockFiche();
        msg('Bloc supprimé');
        return;
      }
      const batch = writeBatch(db);
      if (b.pseudo) {
        if (b.titleId) batch.delete(doc(db, 'mealTitles', b.titleId));
      } else {
        batch.delete(doc(db, 'eventRecipeBlocks', b.id));
      }
      items.forEach((it) => batch.delete(doc(db, 'eventItems', it.id)));
      await batch.commit();
      if (blockFicheKey) closeBlockFiche();
      msg('Bloc supprimé');
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'eventRecipeBlocks');
      errorToast('Erreur lors de la suppression du bloc.');
    }
  };
  deleteTarget = null;
  $('confirmTitle').textContent = 'Supprimer ce bloc ?';
  $('confirmText').textContent = `Le bloc « ${b.titre || b.categorie} » et ses ${items.length} article(s) seront supprimés.`;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}
const MOVE_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13l-3.5-3.5"/><path d="M20 16H7l3.5 3.5"/></svg>';
function partCollapseKey(p) { return `${curEventId || ''}|${curDay || ''}|${curMeal || ''}|${p}`; }
function togglePartCollapse(p) {
  const k = partCollapseKey(p);
  _collapsedParts[k] = !_collapsedParts[k];
  renderEvents();
}
function setCurPart(p) { curPart = p; renderEvents(); }
function quickFocusPart(p) { openAddEventItem(p); }
function pickDay(iso) { evShowAllDays = false; evShowAllCats = false; evCatFilter = ''; curDay = iso; if (isCatMeal()) curMeal = 'Dîner'; render(); }
function pickMeal(m) { curMeal = m; render(); }

// Filtres d'affichage de la vue événement (3e série) : catégorie hors
// repas sélectionnée (chips sous les jours, comme avant) et mode « Tous »
// qui affiche tous les jours avec leurs repas, comme le calendrier.
// 4e série : la sélection d'un jour et celle d'une catégorie sont
// EXCLUSIVES — sélectionner l'un désélectionne l'autre (et le mode
// « Tous » désélectionne la catégorie).
// 6e série : la puce de tête de la rangée des catégories s'appelle « Tout »
// et devient un mode à part entière, EXCLUSIF des dates comme une
// catégorie : l'activer désélectionne toute date (vue des seules
// catégories, toutes affichées) ; sélectionner un jour, « Tous les
// jours » ou une catégorie précise en sort.
let evCatFilter = '';
let evShowAllDays = false;
let evShowAllCats = false;

function pickEvCat(cat) {
  evCatFilter = evCatFilter === cat ? '' : cat;
  if (evCatFilter) { evShowAllDays = false; evShowAllCats = false; }
  render();
}
// 5e série : puce « Toutes les catégories » en tête de ligne.
// 6e série : renommée « Tout » — mode « toutes les catégories » exclusif
// des dates (voir le commentaire d'état ci-dessus).
function pickEvCatAll() {
  evShowAllCats = true;
  evCatFilter = '';
  evShowAllDays = false;
  render();
}
function pickAllDays() {
  evCatFilter = '';
  evShowAllCats = false;
  evShowAllDays = true;
  render();
}

// Libellé de la quantité d'un article d'événement : la quantité
// structurée des courses (« 500 g », « 2 bouteilles »…) quand elle est
// renseignée ; à défaut, le compte hérité des imports (×N) en simple
// texte — le stepper +/− a été retiré (4e série), la quantité s'édite
// via les champs nombre/unité de la fiche article.
function eventItemQtyLabel_(it) {
  if (!it) return '';
  if (typeof it.qteNombre === 'number' || (it.qteUnite != null && it.qteUnite !== '')) {
    return composeQuantite(it.qteNombre, it.qteUnite || '');
  }
  if (Number(it.quantite) > 1) return `×${it.quantite}`;
  return '';
}

// 11e série : la puce sélectionnée doit être VISIBLE dans sa rangée
// défilante. À l'ouverture d'un événement, le jour courant est bien
// sélectionné (le contenu affiché est le sien) mais la rangée des jours
// restait défilée tout à gauche : la puce du jour, souvent tout à
// droite, était hors champ et il fallait la chercher à la main. Même
// traitement pour la rangée des événements et celle des catégories
// (« Tout » ou catégorie filtrée). Le défilement n'a lieu que lorsque
// la sélection change (clé mémorisée) ou sur demande explicite (entrée
// dans la vue, dépliage des filtres) : un instantané Firestore qui
// re-rend ne recentre pas la rangée sous le doigt de l'utilisateur.
// Rangée masquée (vue inactive, filtres repliés) : rien n'est fait et
// la clé n'est pas mémorisée — le prochain rendu visible s'en chargera.
let _evChipsKey = '';
function scrollEvChipsIntoView_(force) {
  const key = [curEventId || '', evShowAllDays ? 'tous' : '', evShowAllCats ? 'tout' : '', evCatFilter || '', curDay || ''].join('|');
  if (!force && key === _evChipsKey) return;
  const centerChip = (box, chip) => {
    if (!box || !chip || !box.clientWidth) return false;
    const br = box.getBoundingClientRect(), cr = chip.getBoundingClientRect();
    box.scrollLeft += (cr.left - br.left) - (box.clientWidth - chip.clientWidth) / 2;
    return true;
  };
  let done = false;
  const evBox = $('chipsEvents');
  if (evBox) done = centerChip(evBox, evBox.querySelector('.chip.on')) || done;
  const daysBox = $('chipsDays');
  if (daysBox) done = centerChip(daysBox, daysBox.querySelector('.daychip.on')) || done;
  const catsBox = $('chipsEvCats');
  if (catsBox) done = centerChip(catsBox, catsBox.querySelector('.chip.on')) || done;
  if (done) _evChipsKey = key;
}

function renderEvents() {
  // Geste de glisser d'un bloc en attente ou en cours : ne pas
  // reconstruire la liste sous le doigt ; le rendu est rattrapé à la fin
  // du geste (dragPointerUp_). Exception : le rendu contrôlé de
  // révélation des repas vides à l'activation du geste (5e série,
  // dragRevealEventMeals_), signalé par _dragForceRender.
  if (_drag && _drag.kind === 'block' && !_dragForceRender) { _eventsRenderDeferred = true; return; }
  if (!initialLoaded.events || !initialLoaded.eventItems) {
    $('listEventItems').innerHTML = skeletonHtml(4);
    if ($('printMealBtn')) $('printMealBtn').style.display = 'none';
    return;
  }
  const evs = DATA.events;
  if (!curEvent() && evs.length) curEventId = evs[0].id;
  $('chipsEvents').innerHTML = evs.map((e) => (
    `<button class="chip${e.id === curEventId ? ' on' : ''}" onclick="pickEvent('${jsStr(e.id)}')">${esc(e.name)}</button>`
  )).join('');
  const ev0 = curEvent();
  const evGuestCount = ev0 && Array.isArray(ev0.invitedEmails) ? ev0.invitedEmails.length : 0;
  if (userRole === 'event_guest') {
    $('evDropdown').innerHTML = `<div class="dh">${ev0 ? esc(ev0.name) : 'Aucun événement'}</div>` +
      (ev0
        ? `<button onclick="evMenuDo(openEventEdit)">✎&nbsp; Modifier l'événement</button><button onclick="evMenuDo(toggleSelectEvent)">☑&nbsp; Sélectionner des articles</button>`
        : '');
  } else {
    $('evDropdown').innerHTML = `<div class="dh">${ev0 ? esc(ev0.name) : 'Aucun événement'}</div>` +
      `<button onclick="evMenuDo(newEvent)">＋&nbsp; Nouvel événement</button>` +
      (ev0
        ? `<button onclick="evMenuDo(openEventEdit)">✎&nbsp; Modifier l'événement</button><button onclick="evMenuDo(dupEvent)">⧉&nbsp; Dupliquer</button><button onclick="evMenuDo(openEventAccess)">👥&nbsp; Personnes autorisées (${evGuestCount})</button><button onclick="evMenuDo(openShare)">🔗&nbsp; Lien de partage</button><button onclick="evMenuDo(toggleSelectEvent)">☑&nbsp; Sélectionner des articles</button><button class="danger" onclick="evMenuDo(askDeleteEvent)">🗑&nbsp; Supprimer l'événement</button>`
        : '');
  }
  if ($('eventAccessOverlay') && $('eventAccessOverlay').style.display === 'flex') {
    renderEventAccess();
  }
  const td = $('toEventDest');
  if (td) td.innerHTML = evs.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('');
  const cd = $('copyEventDest');
  if (cd) cd.innerHTML = evs.filter((e) => e.id !== curEventId).map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('');
  const n = Object.keys(eventSel).filter((k) => eventSel[k]).length;
  $('copyEventCount').textContent = `${n} article${n > 1 ? 's' : ''}`;

  const ev = curEvent(), days = eventDays(ev);
  if (days.length && !days.includes(curDay)) { curDay = defaultDay_(days); curMeal = defaultMeal_(); }
  if (!days.length && !isCatMeal() && !EVENT_CATS.includes(curMeal)) curMeal = 'À classer';
  $('chipsDays').innerHTML = days.length
    ? `<button class="daychip${evShowAllDays ? ' on' : ''}" onclick="pickAllDays()"><span class="daydate">Tous</span><small>les jours</small></button>` +
      days.map((iso) => {
        const cnt = curItems().filter((it) => it.jour === iso && !it.achete).length;
        return `<button class="daychip${!evShowAllDays && !evShowAllCats && !evCatFilter && curDay === iso ? ' on' : ''}" data-droptarget="evday" data-jour="${iso}" onclick="pickDay('${jsStr(iso)}')"><span class="daydate">${fmtDay(iso).j} ${fmtDay(iso).s}</span><small>${cnt} à prendre</small></button>`;
      }).join('')
    : '<div class="sub" style="padding:4px 2px">Sans dates : catégories seulement.</div>';
  // Catégories hors repas (3e série) : remises sous les jours, au niveau
  // du filtre — un toucher filtre la vue sur la catégorie, un second
  // toucher sur la même la réaffiche entièrement.
  const catsBox = $('chipsEvCats');
  if (catsBox) {
    // 5e série : puce de réinitialisation en début de ligne des
    // catégories. 6e série : renommée « Tout » et devenue un mode
    // exclusif des dates (toutes les catégories affichées, aucune date
    // sélectionnée) — la puce est allumée dans ce mode-là seulement.
    catsBox.innerHTML = ev
      ? `<button class="chip${evShowAllCats ? ' on' : ''}" onclick="pickEvCatAll()">Tout</button>` +
        EVENT_CATS.filter((c) => !MEAL_TYPES.includes(c)).map((c) => {
          const cnt = curItems().filter((it) => (it.jour || '') === '' && it.repas === c).length;
          return `<button class="chip${evCatFilter === c ? ' on' : ''}" onclick="pickEvCat('${jsStr(c)}')">${MEAL_ICONS[c] || '📦'} ${esc(c)}${cnt ? ` (${cnt})` : ''}</button>`;
        }).join('')
      : '';
  }
  // Retour de test : les repas ne sont plus un filtre — tous les repas du
  // jour sélectionné s'affichent en sections rétractables (voir plus bas).
  $('printMealBtn').style.display = (ev && days.length) ? '' : 'none';

  const q = findNorm(($('evSearch').value || '').trim());
  const items = q ? curItems().filter((it) => findNorm(it.name).includes(q)) : [];
  let html = '';
  if (!ev) html = '<div class="count">Aucun événement. Crée le premier avec le menu ☰.</div>';
  else if (q) html = `<div class="rayonhead">🔎 ${items.length} résultat(s) dans l'événement</div>`;
  else if (evCatFilter || evShowAllCats) {
    // 5e série : pas de titre de catégorie en plus de la section — la
    // capture de Ludovic montrait la catégorie imbriquée dans elle-même
    // (un titre, puis la carte de la même catégorie dedans). L'en-tête
    // de la section suffit. 6e série : idem en mode « Tout » (toutes les
    // catégories), qui n'a pas de ligne de date non plus.
    html = '';
  }
  else if (evShowAllDays && days.length) {
    html = ''; // mode « Tous » : chaque jour a sa propre ligne de date plus bas
  }
  else {
    // Ligne de la date : le ＋ ajoute une recette (choix du repas, créé au
    // besoin) — il remplace l'ancien bouton « Nouveau bloc recette ».
    html = `<div class="rayonhead slothead"><span>📅 ${days.length ? fmtDay(curDay).j + ' ' + fmtDay(curDay).s : 'Sans dates'}</span><div class="slothead-actions"><button type="button" class="slot-add-btn" title="Ajouter une recette" aria-label="Ajouter une recette" onclick="openEvAddRecette()">＋</button></div></div>`;
  }

  function eventItemRowHtml(it) {
    const left = selectingEvent
      ? `<span class="selcircle${eventSel[it.id] ? ' on' : ''}" onclick="toggleEventSel('${jsStr(it.id)}')">${eventSel[it.id] ? '✓' : ''}</span>`
      : `<input type="checkbox" ${it.achete ? 'checked' : ''} onchange="toggleEventItem('${jsStr(it.id)}',this.checked)">`;
    const thumb = it.image ? `<img class="thumb" loading="lazy" src="${esc(it.image)}" alt="">` : '';
    const qteLabel = eventItemQtyLabel_(it);
    // 11e série : plus de bouton crayon sur la ligne, et plus de
    // renommage au toucher du nom — le clic sur le texte de la ligne
    // (.grow) ouvre la fenêtre d'édition complète de l'article. La case
    // à cocher (ou le cercle en mode sélection) et la poubelle, hors
    // .grow, gardent leur geste propre. (5e série : un article coché
    // n'est PLUS barré — ces listes servent à faire les courses,
    // l'article pris doit rester lisible.)
    const nameHtml = `<div class="name">${esc(it.name)}</div>${qteLabel ? `<div class="sub">${esc(qteLabel)}</div>` : ''}${q ? `<div class="sub">${esc(slotLabel(it.jour, it.repas || 'À classer'))}</div>` : ''}${it.commentaire ? `<div class="cmt">${esc(it.commentaire)}</div>` : ''}`;
    return `<div class="item${_newKeys['e' + it.id] ? ' newitem' : ''}">${left}${thumb}<div class="grow" title="Modifier l'article" onclick="openEditItem('${jsStr(it.id)}')">${nameHtml}</div><button class="delbtn" data-del="e${esc(it.id)}" title="Supprimer" onclick="askDeleteEventItem('${jsStr(it.id)}')">🗑</button></div>`;
  }

  // Retour de test : tous les repas du jour sélectionné sont affichés en
  // sections rétractables — rétractées par défaut, avec les noms des
  // recettes visibles quand c'est fermé — puis les catégories sans jour.
  // Chaque section contient ses blocs recette (#122) puis ses articles
  // libres groupés par rayon.
  function evSlotSectionHtml(jour, repas, forceOpen) {
    const sItems = slotItemsOf_(jour, repas);
    const blocks = blocksForSlot(jour, repas);
    // 4e série (régression corrigée) : une section de CATÉGORIE (sans
    // jour) s'affiche même vide — sinon, une fois la catégorie vidée, il
    // n'existait plus aucun moyen d'y ajouter un article (la section
    // entière disparaissait, bouton « ＋ Article libre » compris). Les
    // repas d'un jour, eux, restent masqués quand ils sont vides —
    // SAUF pendant un glisser de bloc (5e série) : _dragRevealMeals les
    // rend, repliés, pour qu'ils servent de cibles de dépôt, comme les
    // repas du calendrier qui sont toujours rendus.
    if (!sItems.length && !blocks.length && jour && !_dragRevealMeals) return '';
    const key = evMealKey_(jour, repas);
    const open = forceOpen === true || _evMealOpen[key] === true;
    const cookableBlocks = blocks.filter((b) => !b.pseudo);
    const names = blocks.map((b) => b.titre || b.categorie).filter(Boolean);
    const summary = names.length ? names.join(' · ') : `${sItems.length} article(s)`;
    let out = `<div class="evmeal${open ? '' : ' closed'}" data-droptarget="evmeal" data-jour="${esc(jour)}" data-repas="${esc(repas)}">` +
      `<div class="evmeal-head">` +
        `<button type="button" class="evmeal-toggle" onclick="toggleEvMeal('${jsStr(key)}')" aria-expanded="${open}"><span class="evmeal-title">${MEAL_ICONS[repas] || '📦'} ${esc(repas)}</span>` +
        (open ? '' : `<span class="evmeal-names">${esc(summary)}</span>`) +
        `<span class="plan-day-chev">${open ? '▾' : '▸'}</span></button>` +
        (cookableBlocks.length ? `<button type="button" class="plan-cook-btn" title="Cuisiner tout le repas" aria-label="Cuisiner tout le repas" onclick="openCookEventMeal('${jsStr(jour)}','${jsStr(repas)}')">${CHEF_HAT_SVG_}<span>Cuisiner</span></button>` : '') +
        `<button type="button" class="findbtn" title="Déplacer des articles vers ce repas" aria-label="Déplacer des articles vers ce repas" onclick="openFindItemTo('${jsStr(jour)}','${jsStr(repas)}')">${MOVE_ICON_SVG}</button>` +
        // 5e série : pour une CATÉGORIE (sans jour), l'ajout d'article se
        // fait par un simple « ＋ » en bout de ligne d'en-tête — le gros
        // bouton « ＋ Article libre » en bas de section disparaît pour
        // les catégories (voir plus bas).
        (jour ? '' : `<button type="button" class="slot-add-btn" title="Ajouter un article" aria-label="Ajouter un article dans ${esc(repas)}" onclick="evAddFreeItem('${jsStr(jour)}','${jsStr(repas)}')">＋</button>`) +
      `</div>`;
    if (open) {
      const claimed = new Set();
      blocks.forEach((b) => {
        const bItems = blockItems_(b, sItems);
        bItems.forEach((it) => claimed.add(it.id));
        const bKey = blockKey_(b);
        // 4e série : la ligne du bloc ne porte aucun bouton d'ACTION
        // (ni ＋, ni ✎/⇄/🗑) — le toucher ouvre la fiche du bloc, où
        // vivent toutes les actions ; l'appui long saisit la ligne pour
        // la déplacer.
        // 5e série : les ingrédients reviennent SOUS la recette, en zone
        // rétractable — ils servent à faire les courses en cochant sur
        // place. Mécanisme retenu : une zone chevron dédiée en bout de
        // ligne (bouton, donc ignorée par la saisie glisser et par
        // l'ouverture de fiche via stopPropagation) déplie/replie la
        // liste ; le reste de la ligne ouvre la fiche. Déplié par
        // défaut, état mémorisé par bloc (_collapsedParts).
        const bCollapseKey = blockCollapseKey_(b);
        const bOpen = _collapsedParts[bCollapseKey] !== true;
        out += `<div class="blockcard"><div class="blockhead" data-dragkey="block:${esc(bKey)}" title="Ouvrir la fiche de la recette" onclick="openBlockFiche('${jsStr(bKey)}')" onpointerdown="dragPointerDown(event,'block','${jsStr(bKey)}')">` +
          `<span class="pc-drag-handle" aria-hidden="true" title="Glisser pour déplacer">⋮⋮</span>` +
          `<span class="pn">${iconRecette({ categorie: b.categorie })} ${esc(b.categorie)}</span>` +
          `<span class="pt${b.titre ? '' : ' empty'}">${b.titre ? esc(b.titre) : '— sans titre'}</span>` +
          (b.personnes ? `<span class="part-cnt">👥 ${b.personnes}</span>` : '') +
          (bItems.length ? `<span class="part-cnt">${bItems.length}</span>` : '') +
          (b.pseudo ? '<span class="part-cnt" title="Ancien titre de repas : la fiche permet de le convertir en bloc">titre</span>' : `<button type="button" class="pc-move-btn" title="Déplacer ce bloc" aria-label="Déplacer ce bloc" onclick="event.stopPropagation();openBlockMove('${jsStr(b.id)}')">⇄</button>`) +
          (bItems.length ? `<button type="button" class="blockchev" title="Ingrédients de la recette" aria-label="Afficher ou masquer les ingrédients" aria-expanded="${bOpen}" onclick="event.stopPropagation();toggleBlockCollapse('${jsStr(bCollapseKey)}')">${bOpen ? '▾' : '▸'}</button>` : '') +
          `</div>` +
          (bItems.length && bOpen ? `<div class="blockitems">${bItems.map(eventItemRowHtml).join('')}</div>` : '') +
          `</div>`;
      });
      const free = sItems.filter((it) => !claimed.has(it.id));
      DATA.themes.forEach((rayon) => {
        const sub = free.filter((it) => it.rayon === rayon);
        if (!sub.length) return;
        out += `<div class="rayonhead">${RAYON_ICONS[rayon] || ''} ${esc(rayon)}</div>` + sub.map(eventItemRowHtml).join('');
      });
      // 5e série : le bouton « ＋ Article libre » ne subsiste que pour
      // les repas d'un jour ; pour les catégories, le « ＋ » de l'en-tête
      // de section (ci-dessus) le remplace.
      if (jour) out += `<button type="button" class="evmeal-addfree" onclick="evAddFreeItem('${jsStr(jour)}','${jsStr(repas)}')">＋ Article libre</button>`;
    }
    return out + '</div>';
  }

  if (ev && !q) {
    let sectionsHtml = '';
    if (evCatFilter) {
      // Filtre catégorie : seule la catégorie choisie, dépliée d'office.
      sectionsHtml = evSlotSectionHtml('', evCatFilter, true)
        || `<div class="count">Rien dans « ${esc(evCatFilter)} » pour le moment.</div>`;
    } else if (evShowAllCats) {
      // Mode « Tout » (6e série) : toutes les catégories hors repas, sans
      // aucune date — même ensemble que la rangée des puces (les types de
      // repas Petit déjeuner/Goûter restent des repas, pas des catégories).
      EVENT_CATS.filter((c) => !MEAL_TYPES.includes(c)).forEach((c) => { sectionsHtml += evSlotSectionHtml('', c); });
    } else if (evShowAllDays && days.length) {
      // Mode « Tous » (3e série) : tous les jours s'enchaînent avec leurs
      // repas, comme dans la vue calendrier — mêmes sections rétractables,
      // ingrédients visibles en dépliant (c'est la vue pour faire les
      // courses). Les catégories sans jour ferment la marche, une fois.
      days.forEach((iso) => {
        sectionsHtml += `<div class="rayonhead slothead"><span>📅 ${fmtDay(iso).j} ${fmtDay(iso).s}</span><div class="slothead-actions"><button type="button" class="slot-add-btn" title="Ajouter une recette ce jour-là" aria-label="Ajouter une recette ce jour-là" onclick="openEvAddRecette('${jsStr(iso)}')">＋</button></div></div>`;
        let dayHtml = '';
        MEAL_TYPES.forEach((m) => { dayHtml += evSlotSectionHtml(iso, m); });
        sectionsHtml += dayHtml || '<div class="count">Rien ce jour-là.</div>';
      });
      EVENT_CATS.filter((c) => !MEAL_TYPES.includes(c)).forEach((c) => { sectionsHtml += evSlotSectionHtml('', c); });
    } else if (days.length) {
      // 11e série : une date précise est sélectionnée → SEULES les
      // sections de ce jour s'affichent. Les catégories sans jour ne
      // sont plus enchaînées à la suite (capture de Ludovic : toutes les
      // catégories sous les repas du jour sélectionné) ; elles restent
      // accessibles par leurs modes propres — « Tout » (toutes les
      // catégories), filtre catégorie (la catégorie choisie) et « Tous
      // les jours » (qui les enchaîne une fois à la fin) — ainsi que
      // pour un événement sans dates (branche else ci-dessous).
      MEAL_TYPES.forEach((m) => { sectionsHtml += evSlotSectionHtml(curDay, m); });
    } else {
      EVENT_CATS.forEach((c) => { sectionsHtml += evSlotSectionHtml('', c); });
    }
    html += sectionsHtml || `<div class="count">${days.length ? 'Rien ce jour-là : touche ＋ pour ajouter une recette.' : 'Rien ici pour le moment : touche ＋ pour ajouter une recette.'}</div>`;
  } else if (ev) {
    DATA.themes.forEach((rayon) => {
      const sub = items.filter((it) => it.rayon === rayon);
      if (!sub.length) return;
      html += `<div class="rayonhead">${RAYON_ICONS[rayon] || ''} ${esc(rayon)}</div>` + sub.map(eventItemRowHtml).join('');
    });
    if (!items.length) html += '<div class="count">Aucun article trouvé.</div>';
  }
  $('listEventItems').innerHTML = html;
  // 11e série : ramener la puce sélectionnée dans le champ si la
  // sélection a changé (ouverture, changement de jour/catégorie/mode).
  scrollEvChipsIntoView_(false);
  syncAllHScroll_();
  if ($('recapOverlay') && $('recapOverlay').style.display === 'flex') renderEventRecap();
  if (cookState && cookState.blocKey && !_cookStage) renderCook();
}

function pickEvent(id) { curEventId = id; eventSel = {}; curDay = ''; curMeal = 'À classer'; evCatFilter = ''; evShowAllDays = false; evShowAllCats = false; render(); }
function toggleEvMenu(ev) {
  if (ev) ev.stopPropagation();
  const dd = $('evDropdown');
  dd.style.display = dd.style.display === 'none' ? 'block' : 'none';
  if (!_evMenuDocBound) {
    _evMenuDocBound = true;
    document.addEventListener('click', (e) => {
      const d = $('evDropdown');
      if (d && d.style.display !== 'none' && !d.contains(e.target)) d.style.display = 'none';
    });
  }
}
function evMenuDo(fn) { $('evDropdown').style.display = 'none'; fn(); }

async function newEvent() {
  try {
    const ref = await addDoc(collection(db, 'events'), {
      householdId: activeHouseholdId,
      name: '✨ Nouvel événement',
      created: new Date().toISOString().slice(0, 16).replace('T', ' '),
      createdBy: currentUserName,
      partageActif: false,
      expiration: '',
      dateDebut: '',
      dateFin: '',
      invitedEmails: [],
      invitedNames: {},
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    curEventId = ref.id;
    setTimeout(openEventEdit, 250);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'events');
    errorToast('Impossible de créer l’événement.');
  }
}

function openEventEdit() {
  const e = curEvent(); if (!e) return;
  $('evEditName').value = e.name;
  $('evEditStart').value = e.dateDebut || '';
  $('evEditEnd').value = e.dateFin || '';
  $('eventEditOverlay').style.display = 'flex';
}
function closeEventEdit() { $('eventEditOverlay').style.display = 'none'; }
async function saveEventEdit() {
  const e = curEvent(); if (!e) return;
  const name = $('evEditName').value.trim() || e.name;
  let debut = $('evEditStart').value || '';
  let fin = $('evEditEnd').value || '';
  if (debut && !fin) fin = debut;
  if (!debut && fin) debut = fin;
  if (debut && fin < debut) { fin = debut; msg('Date de fin ajustée au ' + fin); }
  closeEventEdit();
  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('PATCH', `/api/invited-events/${encodeURIComponent(e.id)}`, {
        name: name.slice(0, 200),
        dateDebut: debut,
        dateFin: fin,
      });
      msg('Événement modifié');
      return;
    }
    const batch = writeBatch(db);
    batch.update(doc(db, 'events', e.id), { name: name.slice(0, 200), dateDebut: debut, dateFin: fin, updatedAt: serverTimestamp() });
    if (debut !== e.dateDebut || fin !== e.dateFin) {
      curItems().forEach((it) => {
        // Les articles « catégorie » historiques sans jour (ex. Petit
        // déjeuner rangé dans eventCats) ne sont pas reclassés.
        const legacyCat = !it.jour && EVENT_CATS.includes(it.repas);
        if (!legacyCat && !isCatMeal(it.repas) && (!debut || !it.jour || it.jour < debut || it.jour > fin)) {
          batch.update(doc(db, 'eventItems', it.id), { jour: '', repas: 'À classer', partie: '', blocId: '', updatedAt: serverTimestamp() });
        }
      });
      // Les blocs hors de la nouvelle plage suivent le même reclassement.
      DATA.eventBlocks.filter((b) => b.eventId === e.id && b.jour && (!debut || b.jour < debut || b.jour > fin)).forEach((b) => {
        batch.update(doc(db, 'eventRecipeBlocks', b.id), { jour: '', repas: 'À classer', updatedAt: serverTimestamp() });
      });
    }
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `events/${e.id}`);
    errorToast('Erreur lors de la modification de l’événement.');
  }
}

function dupEvent() {
  const e = curEvent(); if (!e) return;
  dupTargetId = e.id;
  $('dupText').textContent = `« ${e.name} » sera dupliqué avec ses articles, ses dates et ses titres de repas.`;
  $('dupOverlay').style.display = 'flex';
}
function closeDupEvent() { $('dupOverlay').style.display = 'none'; dupTargetId = null; }
async function confirmDupEvent() {
  const id = dupTargetId; closeDupEvent(); if (!id) return;
  const src = DATA.events.find((e) => e.id === id); if (!src) return;
  try {
    const newRef = doc(collection(db, 'events'));
    const batch = writeBatch(db);
    batch.set(newRef, {
      householdId: activeHouseholdId,
      name: `${src.name} (copie)`.slice(0, 200),
      created: new Date().toISOString().slice(0, 16).replace('T', ' '),
      createdBy: currentUserName,
      partageActif: false,
      expiration: '',
      dateDebut: src.dateDebut || '',
      dateFin: src.dateFin || '',
      invitedEmails: [],
      invitedNames: {},
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    // #122 : les blocs sont copiés avec de nouveaux identifiants, et les
    // articles copiés pointent vers les blocs de la copie.
    const blockIdMap = {};
    DATA.eventBlocks.filter((b) => b.eventId === src.id).forEach((b) => {
      const ref = doc(collection(db, 'eventRecipeBlocks'));
      blockIdMap[b.id] = ref.id;
      batch.set(ref, {
        householdId: activeHouseholdId,
        eventId: newRef.id,
        jour: b.jour || '',
        repas: b.repas,
        titre: b.titre,
        categorie: b.categorie,
        recetteId: b.recetteId || '',
        personnes: b.personnes,
        preparation: b.preparation || '',
        ordre: b.ordre || 0,
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
    DATA.eventItems.filter((it) => it.eventId === src.id).forEach((it) => {
      batch.set(doc(collection(db, 'eventItems')), {
        householdId: activeHouseholdId,
        eventId: newRef.id,
        name: it.name,
        rayon: validRayon(it.rayon),
        quantite: it.quantite,
        achete: false,
        ajoutePar: currentUserName,
        modifiePar: '',
        jour: it.jour || '',
        repas: validSlot(it.repas),
        image: it.image || '',
        partie: it.partie || '',
        commentaire: it.commentaire || '',
        ...(it.blocId && blockIdMap[it.blocId] ? { blocId: blockIdMap[it.blocId] } : {}),
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
    DATA.mealTitles.filter((t) => t.eventId === src.id).forEach((t) => {
      batch.set(doc(collection(db, 'mealTitles')), {
        householdId: activeHouseholdId,
        eventId: newRef.id,
        jour: t.jour,
        repas: unmapMealType(t.repas),
        titre: t.titre,
        partie: t.partie || 'Plat',
        preparation: t.preparation || '',
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
    await batch.commit();
    curEventId = newRef.id;
    msg('Événement dupliqué');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'events');
    errorToast('Erreur lors de la duplication.');
  }
}

function askDeleteEvent() {
  if (!deleteTapOk_()) return;
  const e = curEvent(); if (!e) return;
  confirmCallback = null;
  deleteTarget = { type: 'event', id: e.id };
  $('confirmTitle').textContent = 'Supprimer cet événement ?';
  $('confirmText').textContent = `« ${e.name} » et ses ${curItems().length} articles seront définitivement supprimés.`;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}

function toggleSelectEvent() {
  selectingEvent = !selectingEvent; eventSel = {};
  $('copyEventBar').style.display = selectingEvent ? 'flex' : 'none';
  render();
}
function toggleEventSel(id) { eventSel[id] = !eventSel[id]; render(); }
function allEventSel(v) { eventSel = {}; if (v) curItems().forEach((it) => { eventSel[it.id] = true; }); render(); }
async function copyEventSel() {
  const dest = $('copyEventDest').value;
  const ids = Object.keys(eventSel).filter((k) => eventSel[k]);
  if (!dest || !ids.length) { msg('Sélectionne des articles et un événement de destination'); return; }
  selectingEvent = false; eventSel = {};
  $('copyEventBar').style.display = 'none';
  try {
    const batch = writeBatch(db);
    let added = 0;
    const existing = DATA.eventItems.filter((it) => it.eventId === dest);
    ids.forEach((id) => {
      const it = DATA.eventItems.find((x) => x.id === id);
      if (!it || it.eventId === dest) return;
      if (existing.some((x) => norm(x.name) === norm(it.name) && x.rayon === it.rayon && x.repas === 'À classer')) return;
      batch.set(doc(collection(db, 'eventItems')), {
        householdId: activeHouseholdId,
        eventId: dest,
        name: it.name,
        rayon: validRayon(it.rayon),
        quantite: it.quantite,
        achete: false,
        ajoutePar: currentUserName,
        modifiePar: '',
        jour: '',
        repas: 'À classer',
        image: it.image || '',
        partie: '',
        commentaire: it.commentaire || '',
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      added++;
    });
    if (added) await batch.commit();
    msg('Articles copiés');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'eventItems');
    errorToast('Erreur lors de la copie.');
  }
}

// 6e série : la fiche d'AJOUT d'article est alignée sur la fiche de
// modification — mêmes champs (Nom, Quantité (nombre), Unité, Rayon,
// Partie du repas quand elle s'applique, Commentaire), sans Jour ni
// Repas/Catégorie puisqu'on sait déjà d'où l'on ajoute. La « Partie du
// repas » y a donc son propre sélecteur segmenté (état _addEventItemPart).
const ADD_PART_SEG_IDS = { 'Entrée': 'aeSgEntree', 'Plat': 'aeSgPlat', 'Dessert': 'aeSgDessert' };
function setAddItemPart(p) {
  _addEventItemPart = p;
  PARTS.forEach((x) => { const b = $(ADD_PART_SEG_IDS[x]); if (b) b.className = x === p ? 'on' : ''; });
}

function openAddEventItem(part) {
  if (!curEventId) return;
  const isMeal = !isCatMeal();
  _addEventItemPart = isMeal ? (validPart(part) || curPart || 'Plat') : '';
  if (isMeal) curPart = _addEventItemPart;
  // « Partie du repas » : uniquement pour un vrai repas et hors bloc
  // recette (les articles d'un bloc n'ont pas de partie). Le sélecteur
  // segmenté est synchronisé sur la partie du créneau d'origine.
  const partWrap = $('aePartWrap');
  if (partWrap) partWrap.style.display = (isMeal && !_addEventItemBlocId) ? '' : 'none';
  if (isMeal) setAddItemPart(_addEventItemPart);
  const sel = $('aeRayon');
  if (sel) {
    sel.innerHTML = DATA.themes.map((t) => `<option value="${esc(t)}">${RAYON_ICONS[t] || ''} ${esc(t)}</option>`).join('');
    const def = _lastEventRayon && DATA.themes.includes(_lastEventRayon)
      ? _lastEventRayon
      : (DATA.themes.includes('Autre') ? 'Autre' : (DATA.themes[0] || 'Autre'));
    sel.value = def;
  }
  const sub = $('addEventItemSub');
  if (sub) {
    sub.textContent = isMeal
      ? `${PART_ICONS[_addEventItemPart]} ${_addEventItemPart} · ${slotLabel(curDay, curMeal)}`
      : `${MEAL_ICONS[curMeal] || '📦'} ${slotLabel(curDay, curMeal)}`;
  }
  const nameInp = $('aeName'); if (nameInp) nameInp.value = '';
  const cmtInp = $('aeComment'); if (cmtInp) cmtInp.value = '';
  const aeQN = $('aeQteNombre'); if (aeQN) aeQN.value = '';
  const aeQU = $('aeQteUnite');
  if (aeQU) aeQU.innerHTML = COURSE_UNITS.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join('');
  $('addEventItemOverlay').style.display = 'flex';
  setTimeout(() => { if (nameInp) nameInp.focus(); }, 40);
}

function closeAddEventItem() {
  const ov = $('addEventItemOverlay');
  if (ov) ov.style.display = 'none';
  _addEventItemBlocId = '';
}

async function saveAddEventItem() {
  if (!curEventId) return;
  const nameInp = $('aeName');
  const v = nameInp ? nameInp.value.trim() : '';
  if (!v) {
    msg('Nom de l’article manquant');
    if (nameInp) nameInp.focus();
    return;
  }
  // 6e série : le champ « Quantité » (compte hérité) a disparu de la fiche
  // d'ajout, comme de la fiche de modification — un article créé vaut 1,
  // la quantité utile est la quantité structurée (nombre + unité).
  const quantite = 1;
  const qteNombre = parseQteInput_($('aeQteNombre') ? $('aeQteNombre').value : '');
  const qteUnite = $('aeQteUnite') ? $('aeQteUnite').value : '';
  const rayon = validRayon($('aeRayon') ? $('aeRayon').value : 'Autre');
  _lastEventRayon = rayon;
  const commentaire = ($('aeComment') ? $('aeComment').value : '').trim().slice(0, 1000);
  const isMeal = !isCatMeal();
  const blocId = _addEventItemBlocId || '';
  const bloc = blocId ? DATA.eventBlocks.find((x) => x.id === blocId) : null;
  const partie = bloc ? '' : (isMeal ? (validPart(_addEventItemPart) || curPart || 'Plat') : '');
  const jour = bloc ? (bloc.jour || '') : (isMeal ? curDay : '');
  const repas = bloc ? bloc.repas : curMeal;
  if (curItems().some((it) => norm(it.name) === norm(v) && it.rayon === rayon && it.repas === repas && (bloc ? it.blocId === blocId : (!isMeal || (it.jour === jour && (it.partie || 'Plat') === partie))))) {
    msg('Cet article est déjà dans ce créneau');
    return;
  }
  if (isMeal) {
    _collapsedParts[partCollapseKey(partie)] = false;
  }
  if (blocId) {
    _collapsedParts[blockCollapseKey_({ pseudo: false, id: blocId })] = false;
  }
  closeAddEventItem();
  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('POST', `/api/invited-events/${encodeURIComponent(curEventId)}/items`, {
        name: v.slice(0, 200), rayon, jour, repas, partie, quantite, commentaire, qteNombre, qteUnite,
        ...(blocId ? { blocId } : {}),
      });
      msg('Article ajouté');
      return;
    }
    await addDoc(collection(db, 'eventItems'), {
      householdId: activeHouseholdId,
      eventId: curEventId,
      name: v.slice(0, 200),
      rayon,
      quantite,
      achete: false,
      ajoutePar: currentUserName,
      modifiePar: '',
      jour,
      repas,
      image: '',
      partie,
      commentaire,
      qteNombre,
      qteUnite,
      ...(blocId ? { blocId } : {}),
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    msg('Article ajouté');
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'eventItems');
    errorToast(`Erreur : « ${v} » n’a pas pu être ajouté.`);
  }
}

async function toggleEventItem(id, v) {
  try {
    if (userRole === 'event_guest') {
      const it = DATA.eventItems.find((x) => x.id === id);
      const evId = it ? it.eventId : curEventId;
      await invitedGuestAction('PATCH', `/api/invited-events/${encodeURIComponent(evId)}/items/${encodeURIComponent(id)}`, { achete: v === true });
      return;
    }
    await updateDoc(doc(db, 'eventItems', id), { achete: v === true, modifiePar: currentUserName, updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `eventItems/${id}`);
    errorToast('Erreur de mise à jour.');
  }
}
async function setEventQty(id, v) {
  v = Math.max(1, Math.min(999, Math.round(Number(v) || 1)));
  try {
    if (userRole === 'event_guest') {
      const it = DATA.eventItems.find((x) => x.id === id);
      const evId = it ? it.eventId : curEventId;
      await invitedGuestAction('PATCH', `/api/invited-events/${encodeURIComponent(evId)}/items/${encodeURIComponent(id)}`, { quantite: v });
      return;
    }
    await updateDoc(doc(db, 'eventItems', id), { quantite: v, modifiePar: currentUserName, updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `eventItems/${id}`);
    errorToast('Erreur de mise à jour.');
  }
}
function setEditPart(p) {
  editItemPart = p;
  PARTS.forEach((x) => { const b = $(PART_SEG_IDS[x]); if (b) b.className = x === p ? 'on' : ''; });
}
// Destination de l'article en DEUX temps (5e série) : la liste plate
// « jour × repas » de l'ancien sélecteur unique était trop longue. On
// choisit d'abord le JOUR (ou « sans jour »), puis le repas parmi ceux
// de ce jour — les repas déjà utilisés ce jour-là sont marqués
// « existant », les autres « nouveau » — ou la catégorie si sans jour.
// Même patron que le déplacement de bloc en deux temps.
function editItemMealsForDay_(dayVal, curRepas) {
  if (!dayVal) {
    const cats = EVENT_CATS.filter((c) => !MEAL_TYPES.includes(c));
    // 6e série (bug, captures de Ludovic) : en repassant d'un jour à
    // « Sans jour », le repas précédemment choisi (un type de repas,
    // ex. « Dîner ») était RAJOUTÉ à la liste des catégories et restait
    // sélectionné. Le rajout ne vaut que pour une catégorie héritée
    // absente du référentiel — jamais pour un type de repas.
    if (curRepas && !cats.includes(curRepas) && !MEAL_TYPES.includes(curRepas)) cats.push(curRepas);
    return cats.map((c) => ({ v: c, l: `${MEAL_ICONS[c] || '📦'} ${c}` }));
  }
  return MEAL_TYPES.map((m) => {
    const exists = curItems().some((it) => it.jour === dayVal && it.repas === m) || blocksForSlot(dayVal, m).length > 0;
    return { v: m, l: `${MEAL_ICONS[m] || ''} ${m}${exists ? ' — existant' : ' — nouveau'}` };
  });
}
function fillEditItemMeals_(keepRepas) {
  const daySel = $('editItemDay'), mealSel = $('editItemMeal');
  if (!daySel || !mealSel) return;
  const opts = editItemMealsForDay_(daySel.value, keepRepas);
  const sel = opts.some((o) => o.v === keepRepas) ? keepRepas : (opts.length ? opts[0].v : '');
  mealSel.innerHTML = opts.map((o) => `<option value="${esc(o.v)}"${o.v === sel ? ' selected' : ''}>${esc(o.l)}</option>`).join('');
  onEditItemMealChange();
}
function onEditItemDayChange() {
  const mealSel = $('editItemMeal');
  fillEditItemMeals_(mealSel ? mealSel.value : '');
}
function onEditItemMealChange() {
  const repas = ($('editItemMeal') && $('editItemMeal').value) || '';
  const wrap = $('editItemPartWrap');
  // 6e série : « Partie du repas » ne s'affiche que pour un VRAI repas
  // (un jour + un type de repas) — jamais pour une catégorie. Le seul
  // test du repas ne suffit pas : « Goûter » et « Petit déjeuner » sont
  // à la fois des types de repas et des catégories (capture : Partie
  // affichée pour la catégorie Goûter, sans jour).
  const dayVal = ($('editItemDay') && $('editItemDay').value) || '';
  if (wrap) wrap.style.display = (dayVal && MEALS.includes(repas)) ? '' : 'none';
}
function openEditItem(id) {
  const it = curItems().find((x) => x.id === id); if (!it) return;
  editingItemId = id;
  $('editItemTitle').textContent = "Modifier l'article" + (it.ajoutePar ? ' - ajouté par ' + it.ajoutePar : '');
  $('editItemName').value = it.name;
  $('editItemComment').value = it.commentaire || '';
  // Quantité structurée, comme la fiche article des courses (3e série).
  const eiQN = $('editItemQteNombre');
  if (eiQN) eiQN.value = typeof it.qteNombre === 'number' ? fmtQty(it.qteNombre) : '';
  const eiQU = $('editItemQteUnite');
  if (eiQU) {
    const curU = it.qteUnite || '';
    const unitOptions = COURSE_UNITS.includes(curU) ? COURSE_UNITS : [curU, ...COURSE_UNITS];
    eiQU.innerHTML = unitOptions.map((u) => `<option value="${esc(u)}"${u === curU ? ' selected' : ''}>${esc(u)}</option>`).join('');
  }
  setEditPart(it.partie || 'Plat');
  const themes = DATA.themes.slice();
  if (it.rayon && !themes.includes(it.rayon)) themes.push(it.rayon);
  $('editItemRayon').innerHTML = themes.map((t) => `<option value="${esc(t)}"${t === it.rayon ? ' selected' : ''}>${RAYON_ICONS[t] || ''} ${esc(t)}</option>`).join('');
  // Destination en deux temps (5e série) : le sélecteur Jour est rempli
  // ici, le sélecteur Repas par fillEditItemMeals_ selon le jour choisi.
  const daySel = $('editItemDay');
  if (daySel) {
    const days = eventDays(curEvent());
    const curDayVal = it.jour || '';
    daySel.innerHTML = days.map((iso) => `<option value="${esc(iso)}"${iso === curDayVal ? ' selected' : ''}>${fmtDay(iso).j} ${fmtDay(iso).s}</option>`).join('') +
      `<option value=""${curDayVal ? '' : ' selected'}>Sans jour (catégories)</option>`;
    if (curDayVal && !days.includes(curDayVal)) {
      daySel.innerHTML += `<option value="${esc(curDayVal)}" selected>${esc(curDayVal)}</option>`;
    }
  }
  fillEditItemMeals_(it.repas || '');
  $('editItemOverlay').style.display = 'flex';
}
function closeEditItem() { $('editItemOverlay').style.display = 'none'; editingItemId = null; }
async function saveEditItem() {
  if (!editingItemId) return;
  const v = $('editItemName').value.trim();
  if (!v) { msg('Nom de l’article manquant'); return; }
  const dayVal = ($('editItemDay') && $('editItemDay').value) || '';
  const repas = validSlot(($('editItemMeal') && $('editItemMeal').value) || '');
  // 6e série : même règle que l'affichage — un repas n'existe que rattaché
  // à un jour ; une catégorie nommée comme un type de repas (« Goûter »)
  // ne doit pas hériter d'une « partie » à l'enregistrement.
  const isMeal = !!dayVal && MEALS.includes(repas);
  const id = editingItemId; closeEditItem();
  const fields = {
    name: v.slice(0, 200),
    rayon: validRayon($('editItemRayon').value),
    jour: isMeal ? dayVal : '',
    repas,
    partie: isMeal ? (validPart(editItemPart) || 'Plat') : '',
    commentaire: $('editItemComment').value.trim().slice(0, 1000),
    qteNombre: parseQteInput_($('editItemQteNombre') ? $('editItemQteNombre').value : ''),
    qteUnite: $('editItemQteUnite') ? $('editItemQteUnite').value : '',
  };
  try {
    if (userRole === 'event_guest') {
      const it = DATA.eventItems.find((x) => x.id === id);
      const evId = it ? it.eventId : curEventId;
      await invitedGuestAction('PATCH', `/api/invited-events/${encodeURIComponent(evId)}/items/${encodeURIComponent(id)}`, fields);
      return;
    }
    await updateDoc(doc(db, 'eventItems', id), {
      ...fields,
      modifiePar: currentUserName,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `eventItems/${id}`);
    errorToast('Erreur lors de la modification.');
  }
}
function askDeleteEventItem(id) {
  if (!delPressOk_('e' + id)) return;
  const it = curItems().find((x) => x.id === id); if (!it) return;
  confirmCallback = null;
  deleteTarget = { type: 'eventItem', id };
  $('confirmTitle').textContent = 'Supprimer cet article ?';
  $('confirmText').textContent = `« ${it.name} » sera retiré de l’événement.`;
  const btn = $('confirmActionBtn'); if (btn) { btn.textContent = 'Supprimer'; btn.className = 'danger'; }
  $('confirmOverlay').style.display = 'flex';
}

function openPart(part) {
  if (isCatMeal()) return;
  editingPart = part;
  const t = mealPart(curDay, curMeal, part);
  $('partTitle').textContent = `${PART_ICONS[part]} ${part}`;
  $('partSub').textContent = slotLabel(curDay, curMeal);
  $('partNameInput').value = t.titre;
  $('partPrepInput').value = t.preparation;
  const importBtn = $('partImportRecetteBtn');
  if (importBtn) {
    importBtn.style.display = (userRole !== 'event_guest' && !isCatMeal()) ? 'block' : 'none';
  }
  const convBtn = $('partConvertBtn');
  if (convBtn) {
    convBtn.style.display = !isCatMeal() ? 'block' : 'none';
  }
  $('partOverlay').style.display = 'flex';
}
function closePart() { $('partOverlay').style.display = 'none'; editingPart = null; }
async function savePart() {
  const e = curEvent(); if (!e || !editingPart) return;
  const part = editingPart, day = curDay, meal = unmapMealType(curMeal);
  const titre = $('partNameInput').value.trim().slice(0, 200);
  const preparation = $('partPrepInput').value.slice(0, 10000);
  // DATA.mealTitles est au vocabulaire interface (Dîner) ; le stockage et le
  // serveur invité restent en Midi/Soir (meal dé-mappé ci-dessus).
  const existing = DATA.mealTitles.find((x) => x.eventId === e.id && x.jour === day && x.repas === curMeal && (x.partie || 'Plat') === part);
  closePart();
  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('PUT', `/api/invited-events/${encodeURIComponent(e.id)}/meal-title`, {
        jour: day, repas: meal, titre, partie: part, preparation,
      });
      return;
    }
    if (!titre && !preparation) {
      if (existing) await deleteDoc(doc(db, 'mealTitles', existing.id));
    } else if (existing) {
      await updateDoc(doc(db, 'mealTitles', existing.id), { titre, partie: part, preparation, updatedAt: serverTimestamp() });
    } else {
      await addDoc(collection(db, 'mealTitles'), {
        householdId: activeHouseholdId,
        eventId: e.id,
        jour: day,
        repas: meal,
        titre,
        partie: part,
        preparation,
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'mealTitles');
    errorToast('Erreur lors de l’enregistrement du plat.');
  }
}

// ---------- Bridge Recettes -> Événements (famille / admin uniquement) ----------
let importRecetteId = null;
let importRecettePart = 'Plat';
let importRecettePartTouched = false;
let importRecettePersons = 4;
let importRecetteReplaceTitle = false;

function computeImportRecettePlan(recette, targetPart, persons) {
  const recPersons = personsOf(recette);
  const existingNames = new Set(
    curItems()
      .filter((it) => it.jour === curDay && it.repas === curMeal && (it.partie || 'Plat') === targetPart)
      .map((it) => findNorm(it.name))
  );
  const batchNames = new Set();
  const toAdd = [];
  let skippedDupes = 0;
  let skippedZero = 0;

  ingsOf(recette.id).forEach((ing) => {
    const rawQty = persons === recPersons
      ? ingQty(recette, ing)
      : (Number(ing.base) || 0) * persons;
    if (Math.round(rawQty * 1e6) <= 0) {
      skippedZero++;
      return;
    }
    const key = findNorm(ing.name);
    if (!key || existingNames.has(key) || batchNames.has(key)) {
      skippedDupes++;
      return;
    }
    batchNames.add(key);
    const unitRaw = String(ing.unit || '').trim();
    const unitLow = unitRaw.toLowerCase();
    const isCountUnit = !unitLow || unitLow === 'pièce' || unitLow === 'piece';
    const isWhole = Math.abs(rawQty - Math.round(rawQty)) < 1e-6 && rawQty >= 1;
    let quantite = 1;
    let commentaire = '';
    if (isCountUnit && isWhole) {
      quantite = Math.max(1, Math.min(999, Math.round(rawQty)));
    } else {
      quantite = 1;
      commentaire = (unitRaw ? `${fmtQty(rawQty)} ${unitRaw}` : fmtQty(rawQty)).slice(0, 1000);
    }
    toAdd.push({
      name: String(ing.name || '').trim().slice(0, 200),
      rayon: validRayon(ing.rayon),
      quantite,
      commentaire,
    });
  });

  return { toAdd, skippedDupes, skippedZero };
}

function openImportRecetteFromPart() {
  if (userRole === 'event_guest' || !curEvent() || isCatMeal()) return;
  const part = validPart(editingPart) || validPart(curPart) || 'Plat';
  closePart();
  importRecetteId = null;
  importRecettePart = part;
  importRecettePartTouched = false;
  importRecettePersons = 4;
  importRecetteReplaceTitle = false;
  const inp = $('importRecetteSearch');
  if (inp) inp.value = '';
  $('importRecetteSlotSub').textContent = `${slotLabel(curDay, curMeal)} · Choisis une recette à importer`;
  renderImportRecetteModal();
  $('importRecetteOverlay').style.display = 'flex';
  setTimeout(() => { if (inp) inp.focus(); }, 40);
}

function closeImportRecette() {
  $('importRecetteOverlay').style.display = 'none';
  importRecetteId = null;
}

function clearImportRecetteSearch() {
  const inp = $('importRecetteSearch');
  if (inp) {
    inp.value = '';
    inp.focus();
  }
  renderImportRecetteModal();
}

function selectImportRecette(id) {
  const r = DATA.recettes.find((x) => x.id === id);
  if (!r) return;
  importRecetteId = id;
  importRecettePersons = personsOf(r);
  importRecetteReplaceTitle = false;
  if (!importRecettePartTouched) {
    importRecettePart = r.categorie === 'Entrée' ? 'Entrée' : r.categorie === 'Dessert' ? 'Dessert' : 'Plat';
  }
  renderImportRecetteModal();
}

function setImportRecettePart(p) {
  if (!PARTS.includes(p)) return;
  importRecettePart = p;
  importRecettePartTouched = true;
  importRecetteReplaceTitle = false;
  renderImportRecetteModal();
}

function stepImportRecettePers(delta) {
  importRecettePersons = Math.max(1, Math.min(99, (Number(importRecettePersons) || 4) + delta));
  renderImportRecetteModal();
}

function setImportRecetteReplace(replace) {
  importRecetteReplaceTitle = replace === true;
  renderImportRecetteModal();
}

function renderImportRecetteModal() {
  const listEl = $('importRecetteList');
  const cfgEl = $('importRecetteConfig');
  const confirmBtn = $('importRecetteConfirmBtn');
  const clearBtn = $('importRecetteClear');
  if (!listEl || !cfgEl || !confirmBtn) return;

  const rawQ = ($('importRecetteSearch') ? $('importRecetteSearch').value : '').trim();
  if (clearBtn) clearBtn.style.display = rawQ ? 'flex' : 'none';
  const q = findNorm(rawQ);
  const filtered = DATA.recettes
    .filter((r) => !q || findNorm(r.recette).includes(q))
    .sort((a, b) => a.recette.localeCompare(b.recette, 'fr'));

  if (!filtered.length) {
    listEl.innerHTML = `<div class="import-recette-empty">${q ? 'Aucune recette trouvée.' : 'Aucune recette enregistrée.'}</div>`;
  } else {
    listEl.innerHTML = filtered.map((r) => {
      const nbIng = ingsOf(r.id).length;
      const th = recettePrimaryPhoto_(r, 'thumb');
      return `<button type="button" class="import-recette-row${r.id === importRecetteId ? ' on' : ''}" onclick="selectImportRecette('${jsStr(r.id)}')">${th ? `<img class="pick-thumb" loading="lazy" src="${esc(th)}" alt="">` : `<span>${iconRecette(r)}</span>`}<span class="ir-name">${esc(r.recette)}</span><span class="ir-meta">${esc(r.categorie || '')} · ${nbIng} ing.</span></button>`;
    }).join('');
  }

  const sel = importRecetteId ? DATA.recettes.find((x) => x.id === importRecetteId) : null;
  if (!sel) {
    cfgEl.style.display = 'none';
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Importer dans le repas';
    return;
  }

  cfgEl.style.display = 'block';
  $('importRecetteSelName').textContent = `${iconRecette(sel)} ${sel.recette}`;
  const partBtns = { 'Entrée': 'irPartEntree', 'Plat': 'irPartPlat', 'Dessert': 'irPartDessert' };
  PARTS.forEach((p) => {
    const b = $(partBtns[p]);
    if (b) b.className = p === importRecettePart ? 'on' : '';
  });
  $('importRecettePers').textContent = String(importRecettePersons);

  const plan = computeImportRecettePlan(sel, importRecettePart, importRecettePersons);
  const partsTxt = [`<b>${plan.toAdd.length}</b> ingrédient(s) à ajouter dans <b>${PART_ICONS[importRecettePart]} ${esc(importRecettePart)}</b> pour ${importRecettePersons} pers.`];
  if (plan.skippedDupes) partsTxt.push(`${plan.skippedDupes} doublon(s) ignoré(s).`);
  if (plan.skippedZero) partsTxt.push(`${plan.skippedZero} ingrédient(s) à 0 ignoré(s).`);
  $('importRecettePreview').innerHTML = partsTxt.join(' ');

  const existingTitle = mealPart(curDay, curMeal, importRecettePart);
  const hasConflict = Boolean(existingTitle.titre || existingTitle.preparation);
  const conflictEl = $('importRecetteConflict');
  if (hasConflict) {
    const labelExisting = existingTitle.titre ? `« ${existingTitle.titre} »` : 'une préparation';
    $('importRecetteConflictText').textContent = `⚠️ ${importRecettePart} contient déjà ${labelExisting}. Que veux-tu faire ?`;
    const keepBtn = $('irKeepTitleBtn');
    const repBtn = $('irReplaceTitleBtn');
    if (keepBtn) keepBtn.className = !importRecetteReplaceTitle ? 'on' : '';
    if (repBtn) repBtn.className = importRecetteReplaceTitle ? 'on' : '';
    conflictEl.style.display = 'block';
  } else {
    conflictEl.style.display = 'none';
  }

  confirmBtn.disabled = false;
  confirmBtn.textContent = plan.toAdd.length
    ? `Importer (${plan.toAdd.length} ingrédient${plan.toAdd.length > 1 ? 's' : ''})`
    : hasConflict && !importRecetteReplaceTitle
      ? 'Fermer (aucun ajout)'
      : 'Importer le titre / la prép.';
}

async function confirmImportRecette() {
  if (userRole === 'event_guest') return;
  const e = curEvent();
  const sel = importRecetteId ? DATA.recettes.find((x) => x.id === importRecetteId) : null;
  if (!e || !sel || isCatMeal()) return;

  const targetPart = validPart(importRecettePart) || 'Plat';
  const day = curDay;
  const meal = curMeal;
  const persons = Math.max(1, Math.min(99, Number(importRecettePersons) || personsOf(sel)));
  const plan = computeImportRecettePlan(sel, targetPart, persons);
  const existingDoc = DATA.mealTitles.find(
    (x) => x.eventId === e.id && x.jour === day && x.repas === meal && (x.partie || 'Plat') === targetPart
  );
  const hasExisting = Boolean(existingDoc && (existingDoc.titre || existingDoc.preparation));
  const shouldWriteTitle = !hasExisting || importRecetteReplaceTitle;

  if (!shouldWriteTitle && !plan.toAdd.length) {
    closeImportRecette();
    msg('Aucun élément ajouté (titre conservé, ingrédients déjà présents)');
    return;
  }

  closeImportRecette();
  try {
    const batch = writeBatch(db);
    if (shouldWriteTitle) {
      const titre = String(sel.recette || '').trim().slice(0, 200);
      const preparation = stripTags_(String(sel.etapes || '')).slice(0, 10000);
      if (existingDoc) {
        batch.update(doc(db, 'mealTitles', existingDoc.id), {
          titre,
          partie: targetPart,
          preparation,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(doc(collection(db, 'mealTitles')), {
          householdId: activeHouseholdId,
          eventId: e.id,
          jour: day,
          repas: unmapMealType(meal),
          titre,
          partie: targetPart,
          preparation,
          createdByUid: currentUser.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    plan.toAdd.forEach((item) => {
      batch.set(doc(collection(db, 'eventItems')), {
        householdId: activeHouseholdId,
        eventId: e.id,
        name: item.name,
        rayon: item.rayon,
        quantite: item.quantite,
        achete: false,
        ajoutePar: currentUserName,
        modifiePar: '',
        jour: day,
        repas: meal,
        image: '',
        partie: targetPart,
        commentaire: item.commentaire,
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
    await batch.commit();
    curPart = targetPart;
    renderEvents();
    const msgParts = [];
    if (shouldWriteTitle) msgParts.push(`« ${sel.recette} »`);
    if (plan.toAdd.length) msgParts.push(`${plan.toAdd.length} ingrédient(s)`);
    if (plan.skippedDupes) msgParts.push(`${plan.skippedDupes} doublon(s) ignoré(s)`);
    msg(`Importé dans ${targetPart} : ${msgParts.join(' · ')}`);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'import-recette');
    errorToast('Erreur lors de l’import de la recette.');
  }
}

// ---------- Event Recap, Swap, Move, Clear ----------
function recapSections() {
  const items = curItems(), days = eventDays(curEvent()), sections = [];
  days.forEach((iso) => {
    const meals = MEALS.map((m) => {
      const list = items.filter((it) => it.jour === iso && it.repas === m);
      const t = mealTitle(iso, m), te = mealPart(iso, m, 'Entrée').titre, td = mealPart(iso, m, 'Dessert').titre;
      return { key: `${iso}|${m}`, jour: iso, repas: m, isMeal: true, title: `${MEAL_ICONS[m]} ${m}${te ? ' · 🥗 ' + te : ''}${t ? ' — ' + t : ''}${td ? ' · 🍰 ' + td : ''}`, items: list };
      // 5e série : un repas sans aucun article à l'intérieur (ni article
      // libre, ni recette/bloc) n'apparaît plus dans le récap des repas ;
      // un jour dont tous les repas sont vides disparaît avec eux.
    }).filter((m) => m.items.length || blocksForSlot(m.jour, m.repas).length);
    if (meals.length) sections.push({ day: `${fmtDay(iso).j} ${fmtDay(iso).s}`, meals });
  });
  const cats = [];
  EVENT_CATS.forEach((c) => {
    const list = items.filter((it) => it.repas === c);
    if (list.length) cats.push({ key: `cat|${c}`, jour: '', repas: c, isMeal: false, title: `${MEAL_ICONS[c] || '📦'} ${c}`, items: list });
  });
  if (cats.length) sections.push({ day: 'Catégories', meals: cats, cats: true });
  return sections;
}
function recapItemLi(it) {
  return `<li>${esc(it.quantite)} × ${esc(it.name)}${it.commentaire ? ` <i>(${esc(it.commentaire)})</i>` : ''}${it.achete ? ' ✓' : ''}</li>`;
}
function recapMealBodyHtml(m) {
  // #122 : les blocs recette du créneau d'abord, puis les articles libres
  // groupés par partie (ancien format) pour le reste.
  const blocks = blocksForSlot(m.jour || '', m.repas);
  const claimed = new Set();
  let out = '';
  blocks.forEach((b) => {
    const bItems = blockItems_(b, m.items);
    bItems.forEach((it) => claimed.add(it.id));
    if (!bItems.length && !b.titre) return;
    out += `<div class="recapsub">🧱 ${esc(b.categorie)}${b.titre ? ' — ' + esc(b.titre) : ''}${b.personnes ? ' · 👥 ' + b.personnes : ''}</div>${bItems.length ? '<ul>' + bItems.map(recapItemLi).join('') + '</ul>' : ''}`;
  });
  const free = m.items.filter((it) => !claimed.has(it.id));
  const groups = PARTS.map((p) => ({
    p, titre: mealPart(m.jour, m.repas, p).titre,
    items: free.filter((it) => (it.partie || 'Plat') === p),
  })).filter((g) => g.items.length || g.titre);
  if (!groups.length && !out) return '<span class="sub">à prévoir</span>';
  return out + groups.map((g) => `<div class="recapsub">${PART_ICONS[g.p]} ${g.p}${g.titre ? ' — ' + esc(g.titre) : ''}</div>${g.items.length ? '<ul>' + g.items.map(recapItemLi).join('') + '</ul>' : ''}`).join('');
}
function renderEventRecap() {
  const sections = recapSections(); let html = '';
  if (sections.some((sec) => !sec.cats)) {
    html += '<div class="recaplegend">🧹 ou ↔️ balayage sur un repas : déplacer ses ingrédients vers un autre repas, ou les supprimer (avec confirmation).</div>';
  }
  sections.forEach((sec) => {
    html += `<div class="recapday">${esc(sec.day)}</div>`;
    sec.meals.forEach((m) => {
      const isOpen = !!_recapOpen[m.key];
      html += `<div class="recapmeal"${m.isMeal ? ` ontouchstart="recapTouchStart(event)" ontouchend="recapTouchEnd(event,'${jsStr(m.jour)}','${jsStr(m.repas)}')"` : ''}><div class="recaprow"><button class="recaphead" onclick="toggleRecap('${jsStr(m.key)}')"><b>${esc(m.title)}</b><span class="count">${m.items.length} article(s)</span><span class="chev">${isOpen ? '▴' : '▾'}</span></button>${m.isMeal ? `<button class="recapact danger" title="Déplacer ou supprimer les ingrédients" onclick="openMealActions('${jsStr(m.jour)}','${jsStr(m.repas)}')">🧹</button>` : ''}</div>${isOpen ? `<div class="recapbody">${(m.isMeal || blocksForSlot(m.jour || '', m.repas).length) ? recapMealBodyHtml(m) : (m.items.length ? '<ul>' + m.items.map(recapItemLi).join('') + '</ul>' : '<span class="sub">à prévoir</span>')}</div>` : ''}</div>`;
    });
  });
  $('recapBody').innerHTML = html || '<div class="sub">Événement vide.</div>';
}
function recapEvent() { if (!curEvent()) return; _recapOpen = {}; renderEventRecap(); $('recapOverlay').style.display = 'flex'; }
function closeRecap() { $('recapOverlay').style.display = 'none'; }
function toggleRecap(key) { _recapOpen[key] = !_recapOpen[key]; renderEventRecap(); }
function setRecapAll(v) { recapSections().forEach((sec) => sec.meals.forEach((m) => { _recapOpen[m.key] = v; })); renderEventRecap(); }
function mealSlotLabel(jour, repas) {
  const t = mealTitle(jour, repas);
  return `${fmtDay(jour).j} ${fmtDay(jour).s} ${MEAL_ICONS[repas]} ${repas}${t ? ' — ' + t : ''}`;
}
// L'échange de menus (swap) a été retiré du récap orga (retour de test) :
// il reste le déplacement (🧹 / balayage), pas d'échange avec un autre repas.
function recapTouchStart(e) { _recapTouchX = e.changedTouches ? e.changedTouches[0].clientX : null; }
function recapTouchEnd(e, jour, repas) {
  if (_recapTouchX === null || !e.changedTouches) return;
  const dx = e.changedTouches[0].clientX - _recapTouchX; _recapTouchX = null;
  if (Math.abs(dx) > 60) openMealActions(jour, repas);
}
function openMealActions(jour, repas) {
  _actionsSlot = { jour, repas };
  $('mealActionsTitle').textContent = mealSlotLabel(jour, repas);
  $('mealActionsOverlay').style.display = 'flex';
}
function closeMealActions() { $('mealActionsOverlay').style.display = 'none'; _actionsSlot = null; }
function mealActionsMove() { const s = _actionsSlot; closeMealActions(); if (s) openMoveMeal(s.jour, s.repas); }
function mealActionsClear() { const s = _actionsSlot; closeMealActions(); if (s) openClearMeal(s.jour, s.repas); }
function openMoveMeal(jour, repas) {
  _moveFrom = { jour, repas };
  $('moveTitle').textContent = `Déplacer les ingrédients de « ${mealSlotLabel(jour, repas)} » vers :`;
  let html = '';
  eventDays(curEvent()).forEach((iso) => MEALS.forEach((m) => {
    if (iso === jour && m === repas) return;
    html += `<button onclick="doMoveMeal('${jsStr(iso)}','${jsStr(m)}')">${esc(mealSlotLabel(iso, m))}</button>`;
  }));
  $('moveDests').innerHTML = html || '<div class="sub">Aucun autre repas.</div>';
  $('moveOverlay').style.display = 'flex';
}
function closeMoveMeal() { $('moveOverlay').style.display = 'none'; _moveFrom = null; }
async function doMoveMeal(jour, repas) {
  const a = _moveFrom, b = { jour, repas }; closeMoveMeal(); if (!a || !curEventId) return;
  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('POST', `/api/invited-events/${encodeURIComponent(curEventId)}/meals/move`, {
        aJour: a.jour, aRepas: a.repas, bJour: b.jour, bRepas: b.repas,
      });
      return;
    }
    const batch = writeBatch(db);
    DATA.eventItems.filter((it) => it.eventId === curEventId && it.jour === a.jour && it.repas === a.repas).forEach((it) => {
      batch.update(doc(db, 'eventItems', it.id), { jour: b.jour, repas: b.repas, modifiePar: currentUserName, updatedAt: serverTimestamp() });
    });
    // #122 : les blocs recette du créneau suivent leurs articles.
    DATA.eventBlocks.filter((bl) => bl.eventId === curEventId && bl.jour === a.jour && bl.repas === a.repas).forEach((bl) => {
      batch.update(doc(db, 'eventRecipeBlocks', bl.id), { jour: b.jour, repas: b.repas, updatedAt: serverTimestamp() });
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'eventItems');
    errorToast('Erreur lors du déplacement.');
  }
}
function openClearMeal(jour, repas) {
  _clearSlot = { jour, repas };
  const n = curItems().filter((it) => it.jour === jour && it.repas === repas).length;
  $('clearMealTitle').textContent = `Vider « ${mealSlotLabel(jour, repas)} » ?`;
  $('clearMealText').textContent = `${n} ingrédient(s) seront supprimés. Le titre du repas reste.`;
  $('clearMealOverlay').style.display = 'flex';
}
function closeClearMeal() { $('clearMealOverlay').style.display = 'none'; _clearSlot = null; }
async function confirmClearMeal() {
  const slot = _clearSlot; closeClearMeal(); if (!slot || !curEventId) return;
  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('POST', `/api/invited-events/${encodeURIComponent(curEventId)}/meals/clear`, {
        jour: slot.jour, repas: slot.repas,
      });
      return;
    }
    const batch = writeBatch(db);
    curItems().filter((it) => it.jour === slot.jour && it.repas === slot.repas).forEach((it) => {
      batch.delete(doc(db, 'eventItems', it.id));
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, 'eventItems');
    errorToast('Erreur lors du vidage du repas.');
  }
}

// ---------- Find Item Overlay ----------
function findNorm(s) { return String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/œ/g, 'oe').replace(/æ/g, 'ae'); }
function findSections() {
  const items = curItems(), secs = [];
  const ac = items.filter((it) => it.repas === 'À classer');
  if (curMeal !== 'À classer' && ac.length) secs.push({ key: 'aclasse', label: '📥 À classer', items: ac });
  eventDays(curEvent()).forEach((iso) => MEALS.forEach((m) => {
    if (iso === curDay && m === curMeal) return;
    const list = items.filter((it) => it.jour === iso && it.repas === m);
    if (list.length) secs.push({ key: `${iso}|${m}`, label: `${fmtDay(iso).j} ${fmtDay(iso).s} · ${MEAL_ICONS[m]} ${m}${mealTitle(iso, m) ? ' — ' + mealTitle(iso, m) : ''}`, items: list });
  }));
  EVENT_CATS.forEach((c) => {
    if (c === 'À classer' || c === curMeal) return;
    const list = items.filter((it) => it.repas === c);
    if (list.length) secs.push({ key: `cat|${c}`, label: `${MEAL_ICONS[c] || '📦'} ${c}`, items: list });
  });
  return secs;
}
function fitFindOverlay_() {
  const ov = $('findOverlay');
  if (!ov || ov.style.display !== 'flex') return;
  if (window.visualViewport) { ov.style.height = window.visualViewport.height + 'px'; ov.style.top = window.visualViewport.offsetTop + 'px'; }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitFindOverlay_);
  window.visualViewport.addEventListener('scroll', fitFindOverlay_);
}
function openFindItem() {
  if (!curEvent()) return;
  $('findTitle').textContent = 'Déplacer vers ' + slotLabel(curDay, curMeal);
  $('findQuery').value = '';
  $('findClear').style.display = 'none';
  _findOpen = { aclasse: true };
  _findPending = {};
  renderFindList();
  renderFindRecap();
  $('findOverlay').style.display = 'flex';
  fitFindOverlay_();
}
function closeFindItem() {
  const ov = $('findOverlay');
  ov.style.display = 'none';
  ov.style.height = '';
  ov.style.top = '';
  _findPending = {};
}
function onFindQuery() { const v = $('findQuery').value; $('findClear').style.display = v ? 'block' : 'none'; renderFindList(); }
function clearFindQuery() { const inp = $('findQuery'); inp.value = ''; $('findClear').style.display = 'none'; renderFindList(); inp.focus(); }
function toggleFindSec(key) { _findOpen[key] = !_findOpen[key]; renderFindList(); }
function toggleFindItem(id) {
  const it = curItems().find((x) => x.id === id);
  if (!it) return;
  const max = Math.max(1, Number(it.quantite) || 1);
  const cur = Number(_findPending[id]) || 0;
  if (max === 1) {
    if (cur > 0) delete _findPending[id];
    else _findPending[id] = 1;
  } else {
    if (cur < max) _findPending[id] = cur + 1;
    else delete _findPending[id];
  }
  renderFindList();
  renderFindRecap();
}
function stepFindItem(id, delta) {
  const it = curItems().find((x) => x.id === id);
  if (!it) return;
  const max = Math.max(1, Number(it.quantite) || 1);
  const next = Math.max(0, Math.min(max, (Number(_findPending[id]) || 0) + delta));
  if (next === 0) delete _findPending[id];
  else _findPending[id] = next;
  renderFindList();
  renderFindRecap();
}
function removeFindPending(id) {
  delete _findPending[id];
  renderFindList();
  renderFindRecap();
}
function renderFindRecap() {
  const recap = $('findRecap');
  const saveBtn = $('findSaveBtn');
  const entries = Object.keys(_findPending)
    .map((id) => ({ id, qty: Number(_findPending[id]) || 0, it: curItems().find((x) => x.id === id) }))
    .filter((e) => e.qty > 0 && e.it);
  if (recap) {
    if (!entries.length) {
      recap.innerHTML = '<span>Sélectionne les articles à déplacer.</span>';
    } else {
      recap.innerHTML = entries.map((e) => {
        const max = Math.max(1, Number(e.it.quantite) || 1);
        const qtyTag = max > 1 ? ` (${e.qty}/${max})` : '';
        return `<span class="find-recap-chip">${esc(e.it.name)}${qtyTag}<button type="button" aria-label="Retirer ${esc(e.it.name)}" onclick="removeFindPending('${jsStr(e.id)}')">✕</button></span>`;
      }).join('');
    }
  }
  if (saveBtn) {
    saveBtn.disabled = entries.length === 0;
    const totalItems = entries.reduce((sum, e) => sum + e.qty, 0);
    saveBtn.textContent = entries.length ? `Enregistrer (${totalItems})` : 'Enregistrer';
  }
}
function renderFindList() {
  const q = findNorm(($('findQuery').value || '').trim());
  let html = '', any = false;
  findSections().forEach((sec) => {
    const its = sec.items.filter((it) => !q || findNorm(it.name).includes(q));
    if (!its.length) return; any = true;
    const open = q ? true : !!_findOpen[sec.key];
    const rowsHtml = open ? its.map((it) => {
      const max = Math.max(1, Number(it.quantite) || 1);
      const sel = Math.min(max, Number(_findPending[it.id]) || 0);
      const ctrlHtml = max > 1
        ? `<div class="find-stepper${sel ? ' on' : ''}" onclick="event.stopPropagation()">` +
            `<button type="button" aria-label="Diminuer" ${sel <= 0 ? 'disabled' : ''} onclick="stepFindItem('${jsStr(it.id)}',-1)">−</button>` +
            `<span class="fs-qty">${sel}/${max}</span>` +
            `<button type="button" aria-label="Augmenter" ${sel >= max ? 'disabled' : ''} onclick="stepFindItem('${jsStr(it.id)}',1)">＋</button>` +
          `</div>`
        : `<button type="button" class="find-pill-btn${sel ? ' on' : ''}" aria-label="${sel ? 'Retirer' : 'Sélectionner'} ${esc(it.name)}" onclick="event.stopPropagation();toggleFindItem('${jsStr(it.id)}')">${sel ? '✓' : '＋'}</button>`;
      const subParts = [it.rayon, it.commentaire || ''].filter(Boolean).join(' · ');
      return `<div class="find-item-row${sel ? ' selected' : ''}" onclick="toggleFindItem('${jsStr(it.id)}')">` +
        `<div class="find-item-main"><div class="find-item-name">${esc(it.name)}</div>${subParts ? `<div class="find-item-sub">${esc(subParts)}</div>` : ''}</div>` +
        `<div class="find-item-ctrl">${ctrlHtml}</div>` +
      `</div>`;
    }).join('') : '';
    html += `<div class="findsec"><button type="button" class="recaphead" onclick="toggleFindSec('${jsStr(sec.key)}')"><b>${esc(sec.label)}</b><span class="count">${its.length} article(s)</span><span class="chev">${open ? '▴' : '▾'}</span></button>${rowsHtml}</div>`;
  });
  $('findList').innerHTML = any ? html : '<div class="sub" style="margin-top:10px">Aucun article trouvé.</div>';
}
async function saveFindMoves() {
  const e = curEvent();
  if (!e) return;
  const moves = Object.keys(_findPending)
    .map((id) => ({ id, qty: Number(_findPending[id]) || 0 }))
    .filter((m) => m.qty > 0);
  if (!moves.length) return;
  const isMeal = !isCatMeal();
  const destJour = isMeal ? curDay : '';
  const destRepas = curMeal;
  const destLabel = slotLabel(curDay, curMeal);
  closeFindItem();

  try {
    if (userRole === 'event_guest') {
      await invitedGuestAction('POST', `/api/invited-events/${encodeURIComponent(e.id)}/items/move-batch`, {
        moves,
        jour: destJour,
        repas: destRepas,
        partie: isMeal ? (curPart || 'Plat') : '',
      });
      msg(`${moves.length} article(s) déplacé(s) vers ${destLabel}`);
      return;
    }

    const batch = writeBatch(db);
    const localItems = curItems().map((x) => ({ ...x }));
    const itemById = new Map(localItems.map((x) => [x.id, x]));
    let movedCount = 0;

    moves.forEach((mv) => {
      const cur = itemById.get(mv.id);
      if (!cur) return;
      const curQty = Math.max(1, Math.min(999, Math.round(Number(cur.quantite) || 1)));
      const moveQty = Math.max(1, Math.min(curQty, Math.round(Number(mv.qty) || curQty)));
      const targetPartie = isMeal ? (validPart(cur.partie) || curPart || 'Plat') : '';
      if (cur.repas === destRepas && (isMeal ? cur.jour === destJour : true)) return;

      if (moveQty >= curQty) {
        cur.jour = destJour;
        cur.repas = destRepas;
        cur.partie = targetPartie;
        batch.update(doc(db, 'eventItems', mv.id), {
          jour: destJour,
          repas: destRepas,
          partie: targetPartie,
          modifiePar: currentUserName,
          updatedAt: serverTimestamp(),
        });
      } else {
        cur.quantite = curQty - moveQty;
        batch.update(doc(db, 'eventItems', mv.id), {
          quantite: cur.quantite,
          modifiePar: currentUserName,
          updatedAt: serverTimestamp(),
        });
        const dup = localItems.find((other) => (
          other.id !== mv.id &&
          other.repas === destRepas &&
          (isMeal ? (other.jour === destJour && (other.partie || 'Plat') === targetPartie) : true) &&
          other.rayon === cur.rayon &&
          norm(other.name) === norm(cur.name)
        ));
        if (dup) {
          dup.quantite = Math.min(999, Math.max(1, Math.round(Number(dup.quantite) || 1)) + moveQty);
          batch.update(doc(db, 'eventItems', dup.id), {
            quantite: dup.quantite,
            modifiePar: currentUserName,
            updatedAt: serverTimestamp(),
          });
        } else {
          const newRef = doc(collection(db, 'eventItems'));
          const newDoc = {
            householdId: activeHouseholdId,
            eventId: e.id,
            name: String(cur.name || '').trim().slice(0, 200) || 'Article',
            rayon: validRayon(cur.rayon),
            quantite: moveQty,
            achete: cur.achete === true,
            ajoutePar: currentUserName,
            modifiePar: '',
            jour: destJour,
            repas: destRepas,
            image: (typeof cur.image === 'string' && cur.image.length <= 2048 && /^https:\/\/[^/\s]+\S*$/.test(cur.image)) ? cur.image : '',
            partie: targetPartie,
            commentaire: String(cur.commentaire || '').slice(0, 1000),
            createdByUid: currentUser.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          localItems.push({ id: newRef.id, ...newDoc });
          batch.set(newRef, newDoc);
        }
      }
      movedCount++;
    });

    if (movedCount > 0) {
      await batch.commit();
      msg(`${movedCount} article(s) déplacé(s) vers ${destLabel}`);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'eventItems-move-batch');
    errorToast('Erreur lors du déplacement.');
  }
}

// ---------- Print & Extract ----------
function printRecap(full) {
  const e = curEvent(); if (!e) return;
  let html = `<h1>${esc(e.name)}</h1><div class="psub">Récap des repas${full ? ' avec ingrédients' : ' — titres seulement'}</div>`;
  recapSections().forEach((sec) => {
    if (sec.cats && !full) return;
    html += `<div class="pday">${esc(sec.day)}</div>`;
    sec.meals.forEach((m) => {
      html += `<div class="pmeal">${esc(m.title)}</div>`;
      if (full && m.items.length) {
        if (m.isMeal) {
          PARTS.forEach((p) => {
            const sub = m.items.filter((it) => (it.partie || 'Plat') === p);
            if (!sub.length) return;
            const t = mealPart(m.jour, m.repas, p);
            html += `<div class="pmeal" style="font-weight:600">${PART_ICONS[p]} ${p}${t.titre ? ' — ' + esc(t.titre) : ''}</div><ul>${sub.map(recapItemLi).join('')}</ul>`;
          });
        } else html += `<ul>${m.items.map(recapItemLi).join('')}</ul>`;
      }
    });
  });
  $('printArea').innerHTML = html;
  setTimeout(() => window.print(), 50);
}
let _extractSource = 'event';
function openExtractChoice(source) {
  _extractSource = source === 'recap' ? 'recap' : 'event';
  $('extractChoiceOverlay').style.display = 'flex';
}
function closeExtractChoice() { $('extractChoiceOverlay').style.display = 'none'; }
function extractChoiceText() {
  closeExtractChoice();
  if (_extractSource === 'recap') extractRecapText();
  else extractEvent();
}
function extractChoicePdf() {
  closeExtractChoice();
  if (_extractSource === 'recap') printRecapList();
  else printCourses();
}
function extractRecapText() {
  const { byRayon, rayonOrder } = buildRecapData();
  const scopeLabel = recapPanier === 'Tous' ? 'Tous les paniers' : recapPanierLabel(recapPanier);
  const lines = [`Lia fait tes repas — Récap (${scopeLabel})`, ''];
  let count = 0;
  rayonOrder.forEach((rayon) => {
    const sub = (byRayon[rayon] || []).filter((m) => recapMatchesPanier(m, recapPanier) && !recapTaken[m.key]);
    if (!sub.length) return;
    lines.push(`${RAYON_ICONS[rayon] ? RAYON_ICONS[rayon] + ' ' : ''}${rayon}`);
    sub.forEach((m) => {
      lines.push(`  • ${m.name} — ${recapLineQtyText(m)}`);
      count++;
    });
    lines.push('');
  });
  if (!count) {
    msg('Aucun article restant à exporter');
    return;
  }
  const titleEl = $('extractTitle');
  if (titleEl) titleEl.textContent = `Liste par rayon (${scopeLabel})`;
  $('extractText').value = lines.join('\n').trimEnd();
  $('extractOverlay').style.display = 'flex';
}
function printRecapList() {
  const { byRayon, rayonOrder } = buildRecapData();
  const scopeLabel = recapPanier === 'Tous' ? 'Tous les paniers' : recapPanierLabel(recapPanier);
  let html = `<h1>Lia fait tes repas — Récap</h1><div class="psub">${esc(scopeLabel)} — articles restant à prendre</div>`;
  let count = 0;
  rayonOrder.forEach((rayon) => {
    const sub = (byRayon[rayon] || []).filter((m) => recapMatchesPanier(m, recapPanier) && !recapTaken[m.key]);
    if (!sub.length) return;
    count += sub.length;
    html += `<div class="pday">${RAYON_ICONS[rayon] ? RAYON_ICONS[rayon] + ' ' : ''}${esc(rayon)}</div><ul>${sub.map((m) => `<li><b>${esc(m.name)}</b> — ${esc(recapLineQtyText(m))}</li>`).join('')}</ul>`;
  });
  if (!count) {
    msg('Aucun article restant à imprimer');
    return;
  }
  $('printArea').innerHTML = html;
  setTimeout(() => window.print(), 50);
}
function extractEvent() {
  const e = curEvent(); if (!e) return;
  const lines = [`${e.name} — liste par rayon`, ''];
  DATA.themes.forEach((rayon) => {
    const sub = curItems().filter((it) => it.rayon === rayon && !it.achete);
    if (!sub.length) return;
    lines.push(`${RAYON_ICONS[rayon] || ''} ${rayon}`);
    const agg = {}, order = [];
    sub.forEach((it) => { const k = it.name.toLowerCase(); if (!agg[k]) { agg[k] = { name: it.name, qty: 0 }; order.push(k); } agg[k].qty += it.quantite; });
    order.forEach((k) => lines.push(`  • ${agg[k].qty} × ${agg[k].name}`));
    lines.push('');
  });
  const titleEl = $('extractTitle');
  if (titleEl) titleEl.textContent = 'Liste par rayon';
  $('extractText').value = lines.join('\n');
  $('extractOverlay').style.display = 'flex';
}
function closeExtract() { $('extractOverlay').style.display = 'none'; }
function printCourses() {
  const e = curEvent(); if (!e) return;
  let html = `<h1>${esc(e.name)}</h1><div class="psub">Liste par rayon — articles restant à prendre</div>`;
  DATA.themes.forEach((rayon) => {
    const sub = curItems().filter((it) => it.rayon === rayon && !it.achete);
    if (!sub.length) return;
    const agg = {}, order = [];
    sub.forEach((it) => { const k = it.name.toLowerCase(); if (!agg[k]) { agg[k] = { name: it.name, qty: 0 }; order.push(k); } agg[k].qty += it.quantite; });
    html += `<div class="pday">${RAYON_ICONS[rayon] || ''} ${esc(rayon)}</div><ul>${order.map((k) => `<li>${agg[k].qty} × ${esc(agg[k].name)}</li>`).join('')}</ul>`;
  });
  $('printArea').innerHTML = html;
  setTimeout(() => window.print(), 50);
}
// Corps imprimé d'un repas du récap : blocs recette (titre, articles,
// préparation), puis articles libres groupés par partie avec titres et
// préparations des parties. Les parties couvertes par un pseudo-bloc
// (ancien titre de repas) sont imprimées par le bloc : pas de doublon
// de préparation dans la boucle des parties.
function printMealBodyHtml_(m) {
  let html = '';
  const blocks = blocksForSlot(m.jour || '', m.repas);
  const claimed = new Set();
  const pseudoParts = new Set();
  blocks.forEach((b) => {
    const bItems = blockItems_(b, m.items);
    bItems.forEach((it) => claimed.add(it.id));
    if (b.pseudo) pseudoParts.add(b.partie);
    if (!bItems.length && !b.titre && !b.preparation) return;
    html += `<div class="pmeal" style="font-weight:600">🧱 ${esc(b.categorie)}${b.titre ? ' — ' + esc(b.titre) : ''}${b.personnes ? ' · 👥 ' + b.personnes : ''}</div>`;
    if (bItems.length) html += `<ul>${bItems.map(recapItemLi).join('')}</ul>`;
    if (b.preparation) html += `<div class="pprep">${esc(b.preparation)}</div>`;
  });
  const free = m.items.filter((it) => !claimed.has(it.id));
  if (m.isMeal) {
    PARTS.forEach((p) => {
      const sub = free.filter((it) => (it.partie || 'Plat') === p);
      const t = pseudoParts.has(p) ? { titre: '', preparation: '' } : mealPart(m.jour, m.repas, p);
      if (!sub.length && !t.titre && !t.preparation) return;
      html += `<div class="pmeal" style="font-weight:600">${PART_ICONS[p]} ${p}${t.titre ? ' — ' + esc(t.titre) : ''}</div>`;
      if (sub.length) html += `<ul>${sub.map(recapItemLi).join('')}</ul>`;
      if (t.preparation) html += `<div class="pprep">${esc(t.preparation)}</div>`;
    });
  } else if (free.length) {
    html += `<ul>${free.map(recapItemLi).join('')}</ul>`;
  }
  return html;
}

function printMeal() {
  const e = curEvent(); if (!e) return;
  // 6e série (bug « le bouton imprimer les repas ne fait plus rien ») :
  // l'ancienne version imprimait le créneau courant (curDay/curMeal) et
  // SORTAIT EN SILENCE dès que curMeal valait une catégorie — état
  // courant dès qu'on a touché aux catégories, d'où un bouton mort.
  // La vue événement n'a plus de « repas courant » : le bouton imprime
  // les repas DE LA VUE ACTUELLE — la catégorie filtrée si un filtre
  // catégorie est actif, le jour affiché sinon, tout l'événement en
  // mode « Tous » — et ne se tait jamais (message si rien à imprimer).
  const sections = recapSections();
  let picked = sections;
  let subtitle = 'tous les repas';
  if (evCatFilter) {
    picked = sections
      .filter((sec) => sec.cats)
      .map((sec) => ({ ...sec, meals: sec.meals.filter((m) => m.repas === evCatFilter) }))
      .filter((sec) => sec.meals.length);
    subtitle = evCatFilter;
  } else if (evShowAllCats) {
    picked = sections.filter((sec) => sec.cats);
    subtitle = 'les catégories';
  } else if (!evShowAllDays && curDay) {
    const label = `${fmtDay(curDay).j} ${fmtDay(curDay).s}`;
    picked = sections.filter((sec) => !sec.cats && sec.day === label);
    subtitle = label;
  }
  let html = `<h1>${esc(e.name)}</h1><div class="psub">Repas — ${esc(subtitle)}</div>`;
  let count = 0;
  picked.forEach((sec) => {
    html += `<div class="pday">${esc(sec.day)}</div>`;
    sec.meals.forEach((m) => {
      count++;
      html += `<div class="pmeal">${esc(m.title)}</div>` + printMealBodyHtml_(m);
    });
  });
  if (!count) {
    msg('Aucun repas à imprimer dans la vue actuelle');
    return;
  }
  $('printArea').innerHTML = html;
  setTimeout(() => window.print(), 50);
}
function copyExtract() {
  const ta = $('extractText'); ta.select();
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(ta.value).then(() => msg('Liste copiée'), () => { document.execCommand('copy'); msg('Liste copiée'); });
  } else { document.execCommand('copy'); msg('Liste copiée'); }
}

// ---------- Share (Authenticated Server API) ----------
function openShare() {
  const e = curEvent(); if (!e) { msg('Crée d’abord un événement'); return; }
  $('shareInfo').innerHTML = e.partageActif
    ? `Partage actif jusqu’au ${esc(e.expiration)}. Régénérer crée un nouveau code et invalide l’ancien.`
    : 'Aucun partage actif. Génère un code valable 30 jours à donner à tes amis : ils ne verront que cet événement.';
  $('shareResult').innerHTML = '';
  $('revokeShareBtn').style.display = e.partageActif ? '' : 'none';
  $('shareOverlay').style.display = 'flex';
}
function closeShare() { $('shareOverlay').style.display = 'none'; }
async function doShare() {
  if (!curEventId || !currentUser) return;
  try {
    const token = await currentUser.getIdToken();
    const res = await fetch(`/api/events/${encodeURIComponent(curEventId)}/share`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur serveur');
    let html = `<p><strong>Code : ${esc(data.code)}</strong><br>Valable jusqu’au ${esc(data.expiration)}.</p>`;
    if (data.guestUrl) {
      html += `<p>Lien à envoyer :</p><input id="guestUrlInput" readonly value="${esc(data.guestUrl)}"><button onclick="copyGuestUrl()">Copier le lien</button>`;
    }
    $('shareResult').innerHTML = html;
    $('revokeShareBtn').style.display = '';
  } catch (err) {
    msg('Erreur : ' + (err && err.message ? err.message : String(err)));
  }
}
function copyGuestUrl() {
  const inp = $('guestUrlInput'); if (!inp) return; inp.select();
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(inp.value);
  else document.execCommand('copy');
  msg('Lien copié');
}
async function doRevokeShare() {
  if (!curEventId || !currentUser) return;
  const id = curEventId; closeShare();
  try {
    const token = await currentUser.getIdToken();
    const res = await fetch(`/api/events/${encodeURIComponent(id)}/share`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur serveur');
    msg('Partage révoqué');
  } catch (err) {
    errorToast('Erreur : ' + (err && err.message ? err.message : String(err)));
  }
}

// ---------- Multi-select courses -> event ----------
function toggleSelectCourses() {
  selectingCourses = !selectingCourses; courseSel = {};
  $('selCoursesBtn').className = selectingCourses ? 'on' : '';
  $('toEventBar').style.display = selectingCourses ? 'flex' : 'none';
  render();
}
function toggleCourseSel(id) { courseSel[id] = !courseSel[id]; render(); }
function allCoursesSel(v) { courseSel = {}; if (v) lastCourseIds.forEach((id) => { courseSel[id] = true; }); render(); }
async function putInEvent() {
  const dest = $('toEventDest').value;
  const ids = Object.keys(courseSel).filter((k) => courseSel[k]);
  if (!dest) { msg('Crée d’abord un événement dans l’onglet Événements'); return; }
  if (!ids.length) { msg('Sélectionne au moins un article'); return; }
  selectingCourses = false; courseSel = {};
  $('selCoursesBtn').className = '';
  $('toEventBar').style.display = 'none';
  try {
    const batch = writeBatch(db);
    const existing = DATA.eventItems.filter((it) => it.eventId === dest);
    let added = 0;
    ids.forEach((id) => {
      const c = DATA.courses.find((x) => x.id === id);
      if (!c) return;
      if (existing.some((x) => norm(x.name) === norm(c.article) && x.rayon === validRayon(c.theme) && x.repas === 'À classer')) return;
      batch.set(doc(collection(db, 'eventItems')), {
        householdId: activeHouseholdId,
        eventId: dest,
        name: c.article,
        rayon: validRayon(c.theme),
        quantite: 1,
        achete: false,
        ajoutePar: currentUserName,
        modifiePar: '',
        jour: '',
        repas: 'À classer',
        image: c.image || '',
        partie: '',
        commentaire: '',
        createdByUid: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      added++;
    });
    if (added) await batch.commit();
    curEventId = dest;
    msg('Articles mis dans l’événement');
    show('events');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'eventItems');
    errorToast('Erreur lors de l’ajout dans l’événement.');
  }
}

// ---------- Administration ----------
let adminDraft = null, adminConfirm = false;
function adminBase() {
  return {
    themes: DATA.themes.map((n) => ({ n, st: '' })),
    stores: DATA.stores.map((n) => ({ n, st: '' })),
    eventCats: EVENT_CATS.map((n) => ({ n, st: '' })),
  };
}
function openAdmin() {
  if (!canWrite_()) { errorToast('Mode lecteur : modification non autorisée.'); return; }
  adminDraft = adminBase(); adminConfirm = false;
  $('adminNewTheme').value = ''; $('adminNewStore').value = ''; $('adminNewEventCat').value = '';
  const memSec = $('adminMembersSection');
  const isMgr = canManageHousehold_();
  if (memSec) {
    memSec.style.display = isMgr ? 'block' : 'none';
    if (isMgr) {
      if ($('adminHouseholdName')) $('adminHouseholdName').value = DATA.householdName || '';
      $('adminNewMemberEmail').value = '';
      $('adminNewMemberName').value = '';
      if ($('adminNewMemberRole')) $('adminNewMemberRole').value = 'member';
      setMemberMsg('adminMembersMsg', '', false);
      setMemberMsg('adminInvitesMsg', '', false);
      lastCreatedInviteBundle = null;
      if ($('adminInviteReveal')) $('adminInviteReveal').style.display = 'none';
      if ($('adminInviteCodeValue')) $('adminInviteCodeValue').value = '';
      renderAdminMembers();
      loadHouseholdInvites_();
    }
  }
  renderAdmin(); $('adminOverlay').style.display = 'flex';
}
function setMemberMsg(id, text, isErr) {
  const el = $(id); if (!el) return;
  el.textContent = text || '';
  el.className = isErr ? 'member-msg err' : 'member-msg';
}
async function renameCurrentHousehold() {
  if (!canManageHousehold_() || !activeHouseholdId) return;
  const inp = $('adminHouseholdName');
  const name = inp ? inp.value.trim() : '';
  if (!name) { setMemberMsg('adminMembersMsg', 'Nom du foyer manquant.', true); if (inp) inp.focus(); return; }
  setMemberMsg('adminMembersMsg', 'Enregistrement…', false);
  try {
    await authFetch(`/api/households/${encodeURIComponent(activeHouseholdId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
    DATA.householdName = name;
    const curHh = userHouseholds.find((h) => h.id === activeHouseholdId);
    if (curHh) curHh.name = name;
    renderHouseholdSwitchers_();
    setMemberMsg('adminMembersMsg', 'Nom du foyer mis à jour.', false);
  } catch (err) {
    setMemberMsg('adminMembersMsg', err && err.message ? err.message : 'Erreur lors du renommage.', true);
  }
}
function renderAdminMembers() {
  const box = $('adminMembersList'); if (!box) return;
  const emails = Array.isArray(DATA.invitedEmails) ? DATA.invitedEmails : [];
  const names = DATA.memberNames || {};
  const roles = DATA.memberRoles || {};
  const ownerLow = String(DATA.ownerEmail || '').toLowerCase();
  if (!emails.length) {
    box.innerHTML = '<div class="sub">Aucune adresse enregistrée.</div>';
    return;
  }
  box.innerHTML = emails.map((em) => {
    const low = String(em).toLowerCase();
    const label = names[low] || '';
    const isOwner = ownerLow && low === ownerLow;
    const curRole = isOwner ? 'owner' : (['admin', 'member', 'reader'].includes(roles[low]) ? roles[low] : 'member');
    const controls = isOwner
      ? '<span class="member-badge">Propriétaire</span>'
      : `<select class="role-select" aria-label="Rôle de ${esc(low)}" onchange="updateFamilyMemberRole('${jsStr(low)}',this.value)"><option value="member"${curRole === 'member' ? ' selected' : ''}>Membre</option><option value="admin"${curRole === 'admin' ? ' selected' : ''}>Admin foyer</option><option value="reader"${curRole === 'reader' ? ' selected' : ''}>Lecteur</option></select><button type="button" class="member-del" title="Retirer l’accès" aria-label="Retirer ${esc(low)}" onclick="removeFamilyMember('${jsStr(low)}')">✕</button>`;
    return `<div class="member-row"><div class="member-info">${label ? `<div class="member-name">${esc(label)}</div>` : ''}<div class="member-email">${esc(low)}</div></div><div class="hh-row-actions">${controls}</div></div>`;
  }).join('');
}
async function updateFamilyMemberRole(email, role) {
  if (!activeHouseholdId || !canManageHousehold_()) return;
  setMemberMsg('adminMembersMsg', 'Mise à jour du rôle…', false);
  try {
    const res = await authFetch(`/api/households/${encodeURIComponent(activeHouseholdId)}/members/${encodeURIComponent(email)}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    });
    if (res.memberRoles) DATA.memberRoles = res.memberRoles;
    renderAdminMembers();
    setMemberMsg('adminMembersMsg', `Rôle mis à jour pour ${email}.`, false);
  } catch (err) {
    renderAdminMembers();
    setMemberMsg('adminMembersMsg', err && err.message ? err.message : 'Erreur lors de la mise à jour.', true);
  }
}
async function addFamilyMember() {
  if (!activeHouseholdId) return;
  const emailInp = $('adminNewMemberEmail');
  const nameInp = $('adminNewMemberName');
  const roleSel = $('adminNewMemberRole');
  const email = emailInp.value.trim().toLowerCase();
  const name = nameInp.value.trim();
  const role = roleSel ? roleSel.value : 'member';
  if (!email) { setMemberMsg('adminMembersMsg', 'Adresse e-mail manquante.', true); emailInp.focus(); return; }
  setMemberMsg('adminMembersMsg', 'Ajout en cours…', false);
  try {
    const res = await authFetch(`/api/households/${encodeURIComponent(activeHouseholdId)}/members`, {
      method: 'POST',
      body: JSON.stringify({ email, name, role }),
    });
    DATA.invitedEmails = Array.isArray(res.invitedEmails) ? res.invitedEmails : DATA.invitedEmails;
    DATA.memberNames = res.memberNames && typeof res.memberNames === 'object' ? res.memberNames : DATA.memberNames;
    DATA.memberRoles = res.memberRoles && typeof res.memberRoles === 'object' ? res.memberRoles : DATA.memberRoles;
    emailInp.value = ''; nameInp.value = '';
    renderAdminMembers();
    setMemberMsg('adminMembersMsg', `${email} ajouté (${roleDisplayLabel_(role)}).`, false);
  } catch (err) {
    setMemberMsg('adminMembersMsg', err && err.message ? err.message : 'Erreur lors de l’ajout.', true);
  }
}
function removeFamilyMember(email) {
  if (!activeHouseholdId) return;
  openConfirm({
    title: 'Retirer ce membre ?',
    text: `Retirer l’accès au foyer pour « ${email} » ?`,
    confirmLabel: 'Retirer',
    onConfirm: async () => {
      setMemberMsg('adminMembersMsg', 'Suppression en cours…', false);
      try {
        const res = await authFetch(`/api/households/${encodeURIComponent(activeHouseholdId)}/members/${encodeURIComponent(email)}`, { method: 'DELETE' });
        DATA.invitedEmails = Array.isArray(res.invitedEmails) ? res.invitedEmails : DATA.invitedEmails;
        DATA.memberNames = res.memberNames && typeof res.memberNames === 'object' ? res.memberNames : DATA.memberNames;
        DATA.memberRoles = res.memberRoles && typeof res.memberRoles === 'object' ? res.memberRoles : DATA.memberRoles;
        renderAdminMembers();
        setMemberMsg('adminMembersMsg', `${email} retiré.`, false);
      } catch (err) {
        setMemberMsg('adminMembersMsg', err && err.message ? err.message : 'Erreur lors de la suppression.', true);
      }
    },
  });
}

async function loadHouseholdInvites_() {
  const box = $('adminInvitesList');
  if (!box || !activeHouseholdId || !canManageHousehold_()) return;
  try {
    const res = await authFetch(`/api/households/${encodeURIComponent(activeHouseholdId)}/invites`);
    adminInvitesCache = Array.isArray(res.invites) ? res.invites : [];
    renderHouseholdInvites_();
  } catch (_) {
    adminInvitesCache = [];
    renderHouseholdInvites_();
  }
}
function renderHouseholdInvites_() {
  const box = $('adminInvitesList'); if (!box) return;
  if (!adminInvitesCache.length) {
    box.innerHTML = '<div class="sub">Aucun code d’invitation actif.</div>';
    return;
  }
  box.innerHTML = adminInvitesCache.map((inv) => {
    const exp = inv.expiresAtIso ? formatShortDate(inv.expiresAtIso) : '';
    return `<div class="member-row"><div class="member-info"><div class="member-name">${esc(inv.codePrefix || 'LIA-')}… <span class="member-badge">${esc(roleDisplayLabel_(inv.role))}</span></div><div class="member-email">${inv.usesCount || 0}/${inv.maxUses || 5} usage(s)${exp ? ` · exp. ${esc(exp)}` : ''}</div></div><button type="button" class="member-del" title="Révoquer ce code" aria-label="Révoquer" onclick="revokeHouseholdInvite('${jsStr(inv.id)}')">✕</button></div>`;
  }).join('');
}
async function createHouseholdInvite() {
  if (!activeHouseholdId || !canManageHousehold_()) return;
  const role = ($('adminInviteRole') && $('adminInviteRole').value) || 'member';
  setMemberMsg('adminInvitesMsg', 'Génération du code…', false);
  try {
    const res = await authFetch(`/api/households/${encodeURIComponent(activeHouseholdId)}/invites`, {
      method: 'POST',
      body: JSON.stringify({ role, maxUses: 5 }),
    });
    lastCreatedInviteBundle = res;
    if ($('adminInviteCodeValue')) $('adminInviteCodeValue').value = res.code || '';
    if ($('adminInviteReveal')) $('adminInviteReveal').style.display = 'block';
    setMemberMsg('adminInvitesMsg', 'Code généré ! Partage-le ou copie le lien d’invitation.', false);
    loadHouseholdInvites_();
  } catch (err) {
    setMemberMsg('adminInvitesMsg', err && err.message ? err.message : 'Erreur lors de la génération.', true);
  }
}
async function revokeHouseholdInvite(inviteId) {
  if (!activeHouseholdId || !canManageHousehold_()) return;
  setMemberMsg('adminInvitesMsg', 'Révocation…', false);
  try {
    await authFetch(`/api/households/${encodeURIComponent(activeHouseholdId)}/invites/${encodeURIComponent(inviteId)}`, { method: 'DELETE' });
    adminInvitesCache = adminInvitesCache.filter((i) => i.id !== inviteId);
    renderHouseholdInvites_();
    setMemberMsg('adminInvitesMsg', 'Code révoqué.', false);
  } catch (err) {
    setMemberMsg('adminInvitesMsg', err && err.message ? err.message : 'Erreur lors de la révocation.', true);
  }
}
function copyHouseholdInviteCode() {
  if (!lastCreatedInviteBundle || !lastCreatedInviteBundle.code) return;
  copyTextToClipboard(lastCreatedInviteBundle.code, 'adminInvitesMsg', 'Code copié !');
}
function copyHouseholdInviteLink() {
  if (!lastCreatedInviteBundle || !lastCreatedInviteBundle.joinUrl) return;
  copyTextToClipboard(lastCreatedInviteBundle.joinUrl, 'adminInvitesMsg', 'Lien d’invitation copié !');
}

// ---------- Per-Account AI Agent Tokens & Prompt (API REST & MCP) ----------
let accountTokensCache = [];
let lastCreatedAccountBundle = null;
let accountPromptTarget = 'muse';
let accountEndpoints = null;

function populateAccountScopeSelect() {
  const scopeSel = $('accountAgentScope');
  if (!scopeSel) return;
  const prev = scopeSel.value;
  const evOpts = (DATA.events || []).map((ev) => (
    `<option value="event:${esc(ev.id)}">Événement uniquement : ${esc(ev.name)}</option>`
  )).join('');
  if (userRole === 'event_guest') {
    scopeSel.innerHTML = evOpts || '<option value="">Aucun événement partagé</option>';
  } else {
    scopeSel.innerHTML = `<option value="full">Accès complet (courses, recettes, événements)</option>${evOpts}`;
  }
  if (prev && Array.from(scopeSel.options).some((o) => o.value === prev)) {
    scopeSel.value = prev;
  }
}

function resetAccountTokenReveal_() {
  lastCreatedAccountBundle = null;
  const rev = $('accountTokenReveal'); if (rev) rev.style.display = 'none';
  const val = $('accountTokenValue'); if (val) val.value = '';
}

function refreshAccountPage_() {
  if (!currentUser) return;
  const isReader = userRole === 'reader';
  const roleLabel = roleDisplayLabel_(userRole);
  const nameEl = $('accountUserName'); if (nameEl) nameEl.textContent = currentUserName || '';
  const emailEl = $('accountUserEmail'); if (emailEl) emailEl.textContent = currentUser.email || '';
  const roleEl = $('accountUserRole'); if (roleEl) roleEl.textContent = roleLabel;
  const backBtn = $('accountGuestBackBtn'); if (backBtn) backBtn.style.display = userRole === 'event_guest' ? '' : 'none';
  const labelInp = $('accountAgentLabel'); if (labelInp) labelInp.value = '';
  resetAccountTokenReveal_();
  setMemberMsg('accountTokensMsg', '', false);
  setMemberMsg('accountPromptMsg', '', false);
  renderHouseholdSwitchers_();
  const adminSec = $('accountAdminSection');
  if (adminSec) adminSec.style.display = (userRole !== 'event_guest' && !isReader) ? 'block' : 'none';
  const tokRo = $('accountTokensReadOnly');
  if (tokRo) tokRo.style.display = isReader ? 'block' : 'none';
  const tokForm = $('accountTokensForm');
  if (tokForm) tokForm.style.display = isReader ? 'none' : '';
  populateAccountScopeSelect();
  setAccountPromptTarget(accountPromptTarget);
  loadAccountTokens();
}

function openAccount() {
  if (!currentUser) return;
  show('account');
}

function openAdminFromAccount() {
  if (!canWrite_()) return;
  openAdmin();
}

function closeAccount() {
  resetAccountTokenReveal_();
  if (currentView === 'account') {
    show(userRole === 'event_guest' ? 'events' : 'courses');
  }
}

async function loadAccountTokens() {
  const box = $('accountTokensList');
  if (box) box.innerHTML = '<div class="sub">Chargement…</div>';
  try {
    const res = await authFetch('/api/account/agent-tokens');
    accountTokensCache = Array.isArray(res.tokens) ? res.tokens : [];
    accountEndpoints = {
      mcpUrl: res.mcpUrl || `${window.location.origin}/mcp`,
      restBaseUrl: res.restBaseUrl || `${window.location.origin}/api/agent`,
      openApiUrl: res.openApiUrl || `${window.location.origin}/api/agent/openapi.json`,
    };
    renderAccountTokens();
    updateAccountPrompt();
  } catch (err) {
    if (box) box.innerHTML = '';
    setMemberMsg('accountTokensMsg', err && err.message ? err.message : 'Erreur lors du chargement des jetons.', true);
  }
}

function formatShortDate(iso) {
  if (!iso) return 'jamais utilisé';
  try {
    return new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch (_) {
    return iso;
  }
}

function renderAccountTokens() {
  const box = $('accountTokensList'); if (!box) return;
  if (!accountTokensCache.length) {
    box.innerHTML = '<div class="sub">Aucun jeton actif pour ton compte. Génère-en un ci-dessous pour connecter ton IA.</div>';
    return;
  }
  box.innerHTML = accountTokensCache.map((t) => {
    const scopeLabel = t.scope === 'event'
      ? `Événement : ${((DATA.events || []).find((e) => e.id === t.eventId) || {}).name || t.eventId || ''}`
      : 'Accès complet';
    return `<div class="member-row"><div class="member-info"><div class="member-name">${esc(t.label)} <span class="member-badge">${esc(t.scope === 'event' ? 'événement' : 'complet')}</span></div><div class="member-email">${esc(t.tokenPrefix)}… · ${esc(formatShortDate(t.lastUsedAtIso))}</div>${t.scope === 'event' ? `<div class="member-email">${esc(scopeLabel)}</div>` : ''}</div><button type="button" class="member-del" title="Révoquer ce jeton" aria-label="Révoquer ${esc(t.label)}" onclick="revokeAccountToken('${jsStr(t.id)}','${jsStr(t.label)}')">✕</button></div>`;
  }).join('');
}

async function createAccountToken() {
  const labelInp = $('accountAgentLabel');
  const label = labelInp.value.trim();
  if (!label) { setMemberMsg('accountTokensMsg', 'Nom de l’agent manquant.', true); labelInp.focus(); return; }
  const rawScope = $('accountAgentScope').value || '';
  if (userRole === 'event_guest' && !rawScope.startsWith('event:')) {
    setMemberMsg('accountTokensMsg', 'Aucun événement accessible pour ce compte.', true);
    return;
  }
  const isEvent = rawScope.startsWith('event:');
  const body = {
    label,
    authorName: label,
    scope: isEvent ? 'event' : 'full',
    eventId: isEvent ? rawScope.slice(6) : undefined,
  };
  setMemberMsg('accountTokensMsg', 'Génération du jeton…', false);
  try {
    const res = await authFetch('/api/account/agent-tokens', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    lastCreatedAccountBundle = res;
    accountEndpoints = {
      mcpUrl: res.mcpUrl || `${window.location.origin}/mcp`,
      restBaseUrl: res.restBaseUrl || `${window.location.origin}/api/agent`,
      openApiUrl: res.openApiUrl || `${window.location.origin}/api/agent/openapi.json`,
    };
    $('accountTokenValue').value = res.token;
    $('accountTokenReveal').style.display = 'block';
    labelInp.value = '';
    accountTokensCache.push(res.meta);
    renderAccountTokens();
    updateAccountPrompt();
    setMemberMsg('accountTokensMsg', `Jeton créé pour « ${label} ». Il est déjà inséré dans le prompt ci-dessous.`, false);
  } catch (err) {
    setMemberMsg('accountTokensMsg', err && err.message ? err.message : 'Erreur lors de la création.', true);
  }
}

function revokeAccountToken(id, label) {
  openConfirm({
    title: 'Révoquer ce jeton ?',
    text: `Révoquer immédiatement le jeton de « ${label} » ?`,
    confirmLabel: 'Révoquer',
    onConfirm: async () => {
      setMemberMsg('accountTokensMsg', 'Révocation…', false);
      try {
        await authFetch(`/api/account/agent-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
        accountTokensCache = accountTokensCache.filter((t) => t.id !== id);
        if (lastCreatedAccountBundle && lastCreatedAccountBundle.meta && lastCreatedAccountBundle.meta.id === id) {
          lastCreatedAccountBundle = null;
          const rev = $('accountTokenReveal'); if (rev) rev.style.display = 'none';
          const val = $('accountTokenValue'); if (val) val.value = '';
        }
        renderAccountTokens();
        updateAccountPrompt();
        setMemberMsg('accountTokensMsg', `Jeton « ${label} » révoqué.`, false);
      } catch (err) {
        setMemberMsg('accountTokensMsg', err && err.message ? err.message : 'Erreur lors de la révocation.', true);
      }
    },
  });
}

function getAccountPromptContext() {
  const origin = window.location.origin;
  const mcpUrl = (accountEndpoints && accountEndpoints.mcpUrl) || `${origin}/mcp`;
  const restBase = (accountEndpoints && accountEndpoints.restBaseUrl) || `${origin}/api/agent`;
  const openApiUrl = (accountEndpoints && accountEndpoints.openApiUrl) || `${origin}/api/agent/openapi.json`;
  const tokenValue = (lastCreatedAccountBundle && lastCreatedAccountBundle.token) || '<TON_JETON_CB>';
  const typedLabel = ($('accountAgentLabel') && $('accountAgentLabel').value.trim()) || '';
  const agentName = (lastCreatedAccountBundle && lastCreatedAccountBundle.meta && lastCreatedAccountBundle.meta.label)
    || typedLabel
    || (accountTokensCache[0] && accountTokensCache[0].label)
    || '<NOM_AGENT>';
  const rawScope = ($('accountAgentScope') && $('accountAgentScope').value) || '';
  let scope = userRole === 'event_guest' ? 'event' : 'full';
  let eventId = '';
  if (lastCreatedAccountBundle && lastCreatedAccountBundle.meta) {
    scope = lastCreatedAccountBundle.meta.scope === 'event' ? 'event' : 'full';
    eventId = lastCreatedAccountBundle.meta.eventId || '';
  } else if (rawScope.startsWith('event:')) {
    scope = 'event';
    eventId = rawScope.slice(6);
  }
  const evObj = eventId ? (DATA.events || []).find((e) => e.id === eventId) : null;
  const eventName = evObj ? evObj.name : eventId;
  return { origin, mcpUrl, restBase, openApiUrl, tokenValue, agentName, scope, eventId, eventName };
}

function buildAccountAiPrompt(target) {
  const ctx = getAccountPromptContext();
  const who = currentUserName || 'l’utilisateur';

  if (ctx.scope === 'event') {
    const evLine = ctx.eventId ? `« ${ctx.eventName} » (eventId: ${ctx.eventId})` : 'l’événement partagé avec ce jeton';
    if (target === 'gemini') {
      return [
        `Tu es ${ctx.agentName}, l’assistant IA de ${who} pour gérer l’événement ${evLine} dans « Lia fait tes repas » (${ctx.origin}).`,
        ``,
        `=== ACCÈS TECHNIQUE ===`,
        `- Mode prioritaire (MCP distant) : ${ctx.mcpUrl}`,
        `- Mode alternatif (API REST JSON) : ${ctx.restBase} (OpenAPI 3.1 : ${ctx.openApiUrl})`,
        `- En-tête d’authentification obligatoire : Authorization: Bearer ${ctx.tokenValue}`,
        `- Portée de ce jeton : uniquement cet événement.`,
        ``,
        `=== OUTILS DISPONIBLES ===`,
        `- get_context (référentiels rayons, catégories, repas, parties)`,
        `- list_events, get_event (eventId: "${ctx.eventId || '<EVENT_ID>'}")`,
        `- add_event_item, update_event_item, delete_event_item, set_meal_title`,
        ``,
        `=== RÈGLES ===`,
        `1. Appelle get_context puis get_event pour connaître les articles existants et les dates valides.`,
        `2. Un article peut être lié à un repas ("Midi" / "Soir" + jour "YYYY-MM-DD" + partie "Entrée" | "Plat" | "Dessert") ou à une catégorie hors repas (ex. "Apéro", "Petit déjeuner", "Boissons", "À classer").`,
        `3. Demande confirmation avant toute suppression définitive (delete_event_item).`,
        `4. Ne répète et n’affiche JAMAIS le jeton cb_... dans tes réponses.`,
        `5. Réponds en français, de façon claire et concise.`,
      ].join('\n');
    }
    return [
      `Tu es ${ctx.agentName}, l’agent IA personnel de ${who} pour gérer l’événement ${evLine} dans « Lia fait tes repas » (${ctx.origin}).`,
      ``,
      `=== CONNEXION À L’API ===`,
      `- URL de base REST : ${ctx.restBase}`,
      `- Schéma OpenAPI 3.1 : ${ctx.openApiUrl}`,
      `- Endpoint MCP (optionnel) : POST ${ctx.mcpUrl}`,
      `- Authentification obligatoire :`,
      `  Authorization: Bearer ${ctx.tokenValue}`,
      `  Content-Type: application/json`,
      `- Portée : uniquement cet événement.`,
      ``,
      `=== ENDPOINTS ===`,
      `- GET /me → référentiels valides (themes, eventCats, meals, parts)`,
      `- GET /events → événements accessibles`,
      `- GET /events/${ctx.eventId || '{eventId}'} → articles et menus de l’événement`,
      `- POST /events/${ctx.eventId || '{eventId}'}/items → { "name": "...", "rayon": "...", "quantite": 1, "jour": "YYYY-MM-DD", "repas": "Midi|Soir|Apéro|À classer", "partie": "Entrée|Plat|Dessert", "commentaire": "" }`,
      `- PATCH /events/${ctx.eventId || '{eventId}'}/items/{itemId} → modifier quantité, achete, repas, commentaire`,
      `- DELETE /events/${ctx.eventId || '{eventId}'}/items/{itemId}`,
      `- PUT /events/${ctx.eventId || '{eventId}'}/meal-title → { "jour": "YYYY-MM-DD", "repas": "Midi|Soir", "partie": "Plat", "titre": "...", "preparation": "..." }`,
      ``,
      `=== RÈGLES ===`,
      `- Demande confirmation avant toute suppression (DELETE).`,
      `- Ne révèle, n’affiche et ne logue JAMAIS le jeton cb_... dans tes messages.`,
      `- Réponds en français, de façon brève et structurée.`,
    ].join('\n');
  }

  if (target === 'gemini') {
    const hhLabel = DATA.householdName || 'ton foyer';
    const paniersList = ['Vide', ...DATA.stores];
    return [
      `Tu es ${ctx.agentName}, l’assistant IA de ${who} pour gérer l’application de courses « Lia fait tes repas » pour ${hhLabel} (${ctx.origin}).`,
      `Toutes les données sont synchronisées en temps réel sur cette application.`,
      ``,
      `=== ACCÈS TECHNIQUE ===`,
      `- Mode prioritaire (MCP) : utilise les outils du serveur MCP \`lia-repas\` (${ctx.mcpUrl}).`,
      `- Mode alternatif (API REST JSON si MCP indisponible) :`,
      `  - Base URL : ${ctx.restBase}`,
      `  - Schéma OpenAPI 3.1 : ${ctx.openApiUrl}`,
      `  - En-tête obligatoire : Authorization: Bearer ${ctx.tokenValue}`,
      ``,
      `=== OUTILS DISPONIBLES ===`,
      `- Référentiels : get_context (ou GET /me) → rayons (themes), catégories (eventCats), paniers, fréquences et unités.`,
      `- Courses : list_courses, upsert_courses, update_course, delete_course, get_recap.`,
      `- Recettes : list_recettes, create_recette, update_recette.`,
      `- Semainier : get_planning, create_planning_meal, delete_planning_meal, add_placement, update_placement, move_placement, delete_placement, list_recette_placements.`,
      `- Événements : list_events, get_event, add_event_item, update_event_item, delete_event_item, set_meal_title.`,
      ``,
      `=== RÈGLES DE FONCTIONNEMENT ===`,
      `1. En début de session, appelle get_context pour connaître les valeurs valides (dont mealTypes et paniers configurés pour le foyer).`,
      `2. Pour ajouter des courses : cherche d’abord avec list_courses (q) pour réutiliser les fiches existantes, puis utilise upsert_courses avec mode: "add" (déduplication automatique sans accents).`,
      `   Valeurs valides : panier ∈ ${JSON.stringify(paniersList)} (cf. get_context → paniers), frequence ∈ ["Non définie", "Récurrent", "Rare"].`,
      `3. Pour rayer un article acheté : mets nb à 0 via update_course (remet panier à "Vide"). N’utilise PAS delete_course sauf demande explicite.`,
      `4. Pour la liste complète à acheter : appelle get_recap (articles nb > 0 + ingrédients des recettes cochées aAcheter: true + ingrédients des placements du semainier cochés, cumulés sans dédoublonnage). Un placement peut exclure certains ingrédients (ingredientsExclus : identifiants d'ingrédients de la recette) : seuls les ingrédients non exclus entrent dans le récap pour ce placement. Un placement peut aussi porter des quantités ajustées (ingredientsAjustes : carte identifiant d'ingrédient → quantité TOTALE à acheter pour ce placement, dans l'unité de l'ingrédient) : le récap utilise alors cette quantité telle quelle pour l'ingrédient concerné.`,
      `5. Pour les recettes : base = quantité par personne. Cocher aAcheter: true ajoute automatiquement les ingrédients au récap.`,
      `6. SEMAINIER : quand l’utilisateur parle des recettes de la semaine, des menus ou des repas à venir, PLACE les recettes dans le calendrier plutôt que de seulement cocher le catalogue : get_planning pour voir la semaine, create_planning_meal (date + type parmi mealTypes) si le repas n’existe pas, puis add_placement (repasId, recetteId, personnes, aAcheter). Chaque placement a son propre nombre de personnes et sa propre coche « à acheter », cumulée avec celle du catalogue dans le récap.`,
      `7. Pour les événements : appelle list_events puis get_event. Un article va soit sur un type de repas ("Petit déjeuner" | "Brunch" | "Midi" | "Goûter" | "Dîner" + jour "YYYY-MM-DD"), soit dans une catégorie hors repas (ex. "Apéro", "À classer"). L’ancien "Soir" se dit désormais "Dîner".`,
      `8. Quantités : n’utilise que les unités renvoyées par get_context. Si l’unité voulue n’existe pas (ex. « sachet »), ne force pas une unité approchante : mets le mot de l’unité dans le nom de l’article ou de l’ingrédient, sans unité (ex. article « Sachet de salade », ingrédient « Gousse d’ail »).`,
      `9. Sécurité : ne répète JAMAIS le jeton cb_... dans tes réponses et demande confirmation avant toute suppression définitive.`,
      `10. Réponds en français, de façon claire et concise.`,
    ].join('\n');
  }

  const hhLabel = DATA.householdName || 'ton foyer';
  const paniersList = ['Vide', ...DATA.stores];
  const exampleStore = DATA.stores[0] || 'Vide';
  return [
    `Tu es ${ctx.agentName}, l’agent IA personnel de ${who} pour ${hhLabel}.`,
    `Tu gères les courses, recettes et événements du foyer via « Lia fait tes repas » (${ctx.origin}).`,
    `Toutes les données sont synchronisées en temps réel sur cette application.`,
    ``,
    `=== CONNEXION À L’API ===`,
    `- URL de base REST : ${ctx.restBase}`,
    `- Schéma OpenAPI 3.1 : ${ctx.openApiUrl}`,
    `- Endpoint MCP (optionnel) : POST ${ctx.mcpUrl}`,
    `- Authentification obligatoire sur chaque requête :`,
    `  Authorization: Bearer ${ctx.tokenValue}`,
    `  Content-Type: application/json`,
    `  (Alternativement accepté : X-API-Key: ${ctx.tokenValue})`,
    ``,
    `=== ENDPOINTS PRINCIPAUX ===`,
    `1. Contexte & valeurs valides : GET /me`,
    `2. Courses :`,
    `   - GET /courses?q=lait&aAcheter=true&rayon=...&panier=...`,
    `   - POST /courses/bulk  { "items": [{ "article": "Lait demi-écrémé", "nb": 2, "mode": "add", "qteNombre": 1, "qteUnite": "l", "theme": "Produits laitiers", "panier": ${JSON.stringify(exampleStore)}, "frequence": "Récurrent" }] }`,
    `   - PATCH /courses/{id}  (mettre "nb": 0 pour rayer un article acheté)`,
    `   - DELETE /courses/{id} (uniquement sur demande explicite)`,
    `3. Récapitulatif par rayon : GET /recap`,
    `4. Recettes :`,
    `   - GET /recettes?q=...&categorie=...&aAcheter=true`,
    `   - POST /recettes  (base = quantité par personne)`,
    `   - PATCH /recettes/{id}  (ex. { "aAcheter": true })`,
    `   - POST/PATCH/DELETE /recettes/{id}/ingredients`,
    `5. Événements :`,
    `   - GET /events  |  GET /events/{eventId} (le détail inclut recipeBlocks, les blocs recette)`,
    `   - POST /events/{eventId}/items  { "name": "...", "rayon": "...", "quantite": 1, "jour": "YYYY-MM-DD", "repas": "Midi|Dîner|Apéro|À classer", "partie": "Entrée|Plat|Dessert", "blocId": "(optionnel)" }`,
    `   - PATCH /events/{eventId}/items/{itemId}  |  DELETE /events/{eventId}/items/{itemId}`,
    `   - PUT /events/{eventId}/meal-title`,
    `6. Semainier (calendrier des repas du foyer) :`,
    `   - GET /planning?from=YYYY-MM-DD&to=YYYY-MM-DD  (défaut : −7 j / +15 j)`,
    `   - POST /planning/meals  { "date": "YYYY-MM-DD", "type": "Midi" }  (type parmi mealTypes de GET /me)`,
    `   - DELETE /planning/meals/{mealId}  (refusé si le repas contient encore des recettes)`,
    `   - POST /planning/placements  { "repasId": "...", "recetteId": "...", "personnes": 4, "aAcheter": true }`,
    `   - PATCH /planning/placements/{id}  (personnes, aAcheter, ordre)`,
    `   - POST /planning/placements/{id}/move  { "repasId": "..." }  (déplacer vers un autre repas / un autre jour)`,
    `   - DELETE /planning/placements/{id}`,
    `   - GET /recettes/{id}/placements?futurs=true`,
    ``,
    `=== VALEURS ENUM STRICTES ===`,
    `- panier : ${paniersList.map((p) => JSON.stringify(p)).join(' | ')} (cf. GET /me → paniers)`,
    `- frequence : "Non définie" | "Récurrent" | "Rare"`,
    `- categorie (recettes) : "Apéro" | "Entrée" | "Plat" | "Dessert" | "Boisson"`,
    `- qteUnite (articles) : valeur de unitesArticles renvoyée par GET /me. La quantité d'un article se donne en nombre + unité ("qteNombre": 500, "qteUnite": "g") ; le libellé "quantite" est alors composé automatiquement.`,
    `- repas (événements) : "Petit déjeuner" | "Brunch" | "Midi" | "Goûter" | "Dîner" | catégorie de eventCats (l’ancien "Soir" se dit "Dîner")`,
    `- type (semainier) : valeur de mealTypes renvoyée par GET /me`,
    `- partie : "Entrée" | "Plat" | "Dessert"`,
    ``,
    `=== BONNES PRATIQUES ===`,
    `- SEMAINIER : quand l’utilisateur parle des recettes de la semaine, des menus ou des repas à venir, PLACE les recettes dans le calendrier (POST /planning/meals puis POST /planning/placements) plutôt que de seulement cocher le catalogue. Chaque placement a son propre nombre de personnes et sa propre coche "aAcheter", cumulée avec la coche du catalogue dans GET /recap (aucun dédoublonnage entre les deux). Un placement peut aussi porter "ingredientsExclus" (identifiants d'ingrédients de la recette à NE PAS acheter pour ce placement) : GET /recap ne retient alors que les autres ingrédients du placement. Il peut aussi porter "ingredientsAjustes" (carte identifiant d'ingrédient → quantité TOTALE à acheter pour ce placement, dans l'unité de l'ingrédient) : GET /recap utilise alors cette quantité telle quelle pour l'ingrédient concerné.`,
    `- Vérifie GET /courses?q=... avant d’ajouter pour éviter les doublons.`,
    `- Regroupe les ajouts dans un seul POST /courses/bulk avec "mode": "add".`,
    `- Pour une quantité, utilise uniquement les unités (unitesArticles / unitesIngredients) renvoyées par GET /me. Si l’unité voulue n’existe pas (ex. « sachet »), ne force pas une unité approchante : mets le mot de l’unité dans le nom de l’article ou de l’ingrédient, sans unité (ex. article « Sachet de salade », ingrédient « Gousse d’ail »).`,
    `- Pour rayer un article acheté, fais un PATCH avec "nb": 0 (pas de DELETE).`,
    `- Demande confirmation avant toute suppression définitive (DELETE).`,
    `- Ne révèle, n’affiche et ne logue JAMAIS le jeton cb_... dans tes messages.`,
    `- Réponds en français, de manière brève et structurée.`,
  ].join('\n');
}

function setAccountPromptTarget(target) {
  accountPromptTarget = target === 'gemini' ? 'gemini' : 'muse';
  const museBtn = $('promptTabMuse'); if (museBtn) museBtn.className = accountPromptTarget === 'muse' ? 'on' : '';
  const gemBtn = $('promptTabGemini'); if (gemBtn) gemBtn.className = accountPromptTarget === 'gemini' ? 'on' : '';
  const mcpBtn = $('copyMcpConfigBtn'); if (mcpBtn) mcpBtn.style.display = accountPromptTarget === 'gemini' ? '' : 'none';
  updateAccountPrompt();
}

function updateAccountPrompt() {
  const area = $('accountAiPrompt');
  if (area) area.value = buildAccountAiPrompt(accountPromptTarget);
  const hint = $('accountPromptHint');
  if (hint) {
    hint.textContent = lastCreatedAccountBundle && lastCreatedAccountBundle.token
      ? '✅ Ton nouveau jeton est déjà inséré dans le prompt ci-dessous — copie-le maintenant (il ne sera plus affiché après fermeture).'
      : 'Remplace <TON_JETON_CB> par ton jeton, ou génère un nouveau jeton ci-dessus pour le pré-remplir automatiquement.';
  }
}

function copyTextToClipboard(text, msgTargetId, okMsg) {
  const done = () => setMemberMsg(msgTargetId, okMsg, false);
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    done();
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, fallback);
  } else {
    fallback();
  }
}

function copyAccountToken() {
  if (!lastCreatedAccountBundle || !lastCreatedAccountBundle.token) return;
  copyTextToClipboard(lastCreatedAccountBundle.token, 'accountTokensMsg', 'Jeton copié !');
}

function copyAccountPrompt() {
  const text = buildAccountAiPrompt(accountPromptTarget);
  copyTextToClipboard(text, 'accountPromptMsg', 'Prompt copié !');
}

function copyAccountMcpConfig() {
  const ctx = getAccountPromptContext();
  const cfg = JSON.stringify({
    mcpServers: {
      'lia-repas': {
        url: ctx.mcpUrl,
        headers: { Authorization: `Bearer ${ctx.tokenValue}` },
      },
    },
  }, null, 2);
  copyTextToClipboard(cfg, 'accountPromptMsg', 'Config MCP JSON copiée !');
}

// ---------- Per-Event Access Modal (Family & Admin) ----------
function openEventAccess() {
  const e = curEvent(); if (!e) { msg('Crée d’abord un événement'); return; }
  $('eventAccessSub').textContent = `Personnes autorisées pour « ${e.name} » : elles peuvent se connecter avec Google pour voir et modifier uniquement cet événement.`;
  $('eventNewMemberEmail').value = '';
  $('eventNewMemberName').value = '';
  setMemberMsg('eventMembersMsg', '', false);
  renderEventAccess();
  $('eventAccessOverlay').style.display = 'flex';
}
function closeEventAccess() { $('eventAccessOverlay').style.display = 'none'; }
function renderEventAccess() {
  const box = $('eventMembersList'); if (!box) return;
  const e = curEvent();
  if (!e) { box.innerHTML = ''; return; }
  const emails = Array.isArray(e.invitedEmails) ? e.invitedEmails : [];
  const names = e.invitedNames || {};
  if (!emails.length) {
    box.innerHTML = '<div class="sub">Aucune personne invitée par compte Google sur cet événement.</div>';
    return;
  }
  box.innerHTML = emails.map((em) => {
    const low = String(em).toLowerCase();
    const label = names[low] || '';
    return `<div class="member-row"><div class="member-info">${label ? `<div class="member-name">${esc(label)}</div>` : ''}<div class="member-email">${esc(low)}</div></div><button type="button" class="member-del" title="Retirer de l’événement" aria-label="Retirer ${esc(low)}" onclick="removeEventMember('${jsStr(low)}')">✕</button></div>`;
  }).join('');
}
async function addEventMember() {
  const e = curEvent(); if (!e) return;
  const emailInp = $('eventNewMemberEmail');
  const nameInp = $('eventNewMemberName');
  const email = emailInp.value.trim().toLowerCase();
  const name = nameInp.value.trim();
  if (!email) { setMemberMsg('eventMembersMsg', 'Adresse e-mail manquante.', true); emailInp.focus(); return; }
  setMemberMsg('eventMembersMsg', 'Ajout en cours…', false);
  try {
    const res = await authFetch(`/api/events/${encodeURIComponent(e.id)}/members`, {
      method: 'POST',
      body: JSON.stringify({ email, name }),
    });
    e.invitedEmails = Array.isArray(res.invitedEmails) ? res.invitedEmails : e.invitedEmails;
    e.invitedNames = res.invitedNames && typeof res.invitedNames === 'object' ? res.invitedNames : e.invitedNames;
    emailInp.value = ''; nameInp.value = '';
    renderEventAccess();
    setMemberMsg('eventMembersMsg', `${email} ajouté à « ${e.name} ».`, false);
  } catch (err) {
    setMemberMsg('eventMembersMsg', err && err.message ? err.message : 'Erreur lors de l’ajout.', true);
  }
}
function removeEventMember(email) {
  const e = curEvent(); if (!e) return;
  openConfirm({
    title: 'Retirer de l’événement ?',
    text: `Retirer « ${email} » de l’événement « ${e.name} » ?`,
    confirmLabel: 'Retirer',
    onConfirm: async () => {
      setMemberMsg('eventMembersMsg', 'Suppression en cours…', false);
      try {
        const res = await authFetch(`/api/events/${encodeURIComponent(e.id)}/members/${encodeURIComponent(email)}`, { method: 'DELETE' });
        e.invitedEmails = Array.isArray(res.invitedEmails) ? res.invitedEmails : e.invitedEmails;
        e.invitedNames = res.invitedNames && typeof res.invitedNames === 'object' ? res.invitedNames : e.invitedNames;
        renderEventAccess();
        setMemberMsg('eventMembersMsg', `${email} retiré de cet événement.`, false);
      } catch (err) {
        setMemberMsg('eventMembersMsg', err && err.message ? err.message : 'Erreur lors de la suppression.', true);
      }
    },
  });
}
function closeAdmin() { $('adminOverlay').style.display = 'none'; }
function cancelAdmin() { adminDraft = adminBase(); adminConfirm = false; renderAdmin(); closeAdmin(); }
function adminUsage(kind, name) {
  const t = name.toLowerCase(); let n = 0;
  if (kind === 'theme') {
    DATA.courses.forEach((c) => { if (c.theme.trim().toLowerCase() === t) n++; });
    DATA.eventItems.forEach((it) => { if (it.rayon.trim().toLowerCase() === t) n++; });
    DATA.recetteIngs.forEach((i) => { if (i.rayon.trim().toLowerCase() === t) n++; });
  } else if (kind === 'store') {
    DATA.courses.forEach((c) => { if ((c.panier || '').trim().toLowerCase() === t) n++; });
  } else {
    DATA.eventItems.forEach((it) => { if (it.repas.trim().toLowerCase() === t) n++; });
  }
  return n;
}
function adminChips(kind, list, essential) {
  return list.map((c, i) => {
    const icon = kind === 'theme' ? (RAYON_ICONS[c.n] || '🛒') : kind === 'store' ? '🏪' : (MEAL_ICONS[c.n] || '📦');
    const action = (essential && c.n === essential)
      ? '<span class="essential">indispensable</span>'
      : `<button title="${c.st === 'del' ? 'Restaurer' : 'Supprimer'}" onclick="toggleAdminItem('${kind}',${i})">${c.st === 'del' ? '↩' : '✕'}</button>`;
    const badge = c.st === 'new' ? '<span class="newbadge">nouveau</span>' : '';
    return `<span class="adminchip ${c.st}"><span class="adminname">${esc(icon + ' ' + c.n)}</span>${badge}${action}</span>`;
  }).join('');
}
function adminMods() { return adminDraft ? adminDraft.themes.concat(adminDraft.stores, adminDraft.eventCats).filter((c) => c.st).length : 0; }
function renderAdmin() {
  if (!adminDraft) adminDraft = adminBase();
  $('adminThemes').innerHTML = adminChips('theme', adminDraft.themes, 'Autre');
  if ($('adminStores')) $('adminStores').innerHTML = adminChips('store', adminDraft.stores, '');
  $('adminEventCats').innerHTML = adminChips('eventCat', adminDraft.eventCats, 'À classer');
  const mods = adminMods();
  $('adminDirty').textContent = mods ? `${mods} modification(s) non enregistrée(s)` : '';
  $('adminSave').disabled = !mods;
  const warn = $('adminWarn');
  if (adminConfirm) {
    const lines = [];
    adminDraft.themes.filter((c) => c.st === 'del').forEach((c) => lines.push(`« ${esc(c.n)} » est utilisé par ${adminUsage('theme', c.n)} article(s) : ils passeront en « Autre ».`));
    adminDraft.stores.filter((c) => c.st === 'del').forEach((c) => lines.push(`« ${esc(c.n)} » est utilisé par ${adminUsage('store', c.n)} article(s) : leur panier passera à « Vide ».`));
    adminDraft.eventCats.filter((c) => c.st === 'del').forEach((c) => lines.push(`« ${esc(c.n)} » est utilisé par ${adminUsage('eventCat', c.n)} article(s) : ils passeront en « À classer ».`));
    warn.innerHTML = `<b>Confirmer les suppressions ?</b><br>${lines.join('<br>')}<br><button class="danger" onclick="confirmSaveAdmin()">Oui, enregistrer</button><button class="grey" onclick="cancelAdminConfirm()">Retour</button>`;
    warn.className = 'adminwarn open';
  } else { warn.className = 'adminwarn'; warn.innerHTML = ''; }
}
function cancelAdminConfirm() { adminConfirm = false; renderAdmin(); }
function toggleAdminItem(kind, i) {
  const key = kind === 'theme' ? 'themes' : kind === 'store' ? 'stores' : 'eventCats';
  const arr = adminDraft[key];
  const c = arr[i]; if (!c) return;
  if (c.st === 'new') arr.splice(i, 1);
  else c.st = c.st === 'del' ? '' : 'del';
  adminConfirm = false; renderAdmin();
}
function addAdminItem(kind) {
  const inputId = kind === 'theme' ? 'adminNewTheme' : kind === 'store' ? 'adminNewStore' : 'adminNewEventCat';
  const key = kind === 'theme' ? 'themes' : kind === 'store' ? 'stores' : 'eventCats';
  const input = $(inputId);
  const name = input.value.trim().replace(/\s+/g, ' ');
  if (!name) { errorToast('Nom manquant'); input.focus(); return; }
  if (name.length > 40) { errorToast('Nom trop long (40 caractères maximum)'); return; }
  if (/['"\\<>]/.test(name)) { errorToast('Nom invalide : éviter les guillemets et les chevrons'); return; }
  const list = adminDraft[key];
  if (list.some((c) => c.n.toLowerCase() === name.toLowerCase())) { errorToast(`« ${name} » existe déjà`); return; }
  if (kind === 'store') {
    if (list.filter((c) => c.st !== 'del').length >= 12) { errorToast('12 magasins maximum'); return; }
    if (['vide', 'tous', 'à répartir', 'a repartir'].includes(name.toLowerCase())) { errorToast('Nom réservé'); return; }
    list.push({ n: name, st: 'new' });
  } else {
    if (kind === 'eventCat' && MEALS.includes(name)) { errorToast(`« ${name} » est déjà un repas`); return; }
    if (kind === 'theme' && name.toLowerCase() === 'tous') { errorToast('« Tous » est réservé au filtre'); return; }
    list.splice(list.length - 1, 0, { n: name, st: 'new' });
  }
  input.value = ''; adminConfirm = false; renderAdmin(); input.focus();
}
function saveAdmin() {
  const dels = adminDraft.themes.concat(adminDraft.stores, adminDraft.eventCats).some((c) => c.st === 'del');
  if (dels && !adminConfirm) { adminConfirm = true; renderAdmin(); return; }
  confirmSaveAdmin();
}
async function confirmSaveAdmin() {
  const themes = adminDraft.themes.filter((c) => c.st !== 'del').map((c) => c.n);
  const stores = adminDraft.stores.filter((c) => c.st !== 'del').map((c) => c.n);
  const cats = adminDraft.eventCats.filter((c) => c.st !== 'del').map((c) => c.n);
  const removedThemes = new Set(adminDraft.themes.filter((c) => c.st === 'del').map((c) => c.n.toLowerCase()));
  const removedStores = new Set(adminDraft.stores.filter((c) => c.st === 'del').map((c) => c.n.toLowerCase()));
  const removedCats = new Set(adminDraft.eventCats.filter((c) => c.st === 'del').map((c) => c.n.toLowerCase()));
  closeAdmin();
  try {
    const batch = writeBatch(db);
    let reclassified = 0;
    DATA.courses.forEach((c) => {
      const upd = {};
      if (removedThemes.has(c.theme.trim().toLowerCase())) upd.theme = 'Autre';
      if (removedStores.has((c.panier || '').trim().toLowerCase())) upd.panier = 'Vide';
      if (Object.keys(upd).length) {
        upd.updatedAt = serverTimestamp();
        batch.update(doc(db, 'courses', c.id), upd);
        reclassified++;
      }
    });
    DATA.recetteIngs.forEach((ing) => {
      if (removedThemes.has(ing.rayon.trim().toLowerCase())) {
        batch.update(doc(db, 'recetteIngredients', ing.id), { rayon: 'Autre', updatedAt: serverTimestamp() });
        reclassified++;
      }
    });
    DATA.eventItems.forEach((it) => {
      const upd = {};
      if (removedThemes.has(it.rayon.trim().toLowerCase())) upd.rayon = 'Autre';
      if (removedCats.has(it.repas.trim().toLowerCase())) { upd.repas = 'À classer'; upd.jour = ''; upd.partie = ''; }
      if (Object.keys(upd).length) {
        upd.updatedAt = serverTimestamp();
        batch.update(doc(db, 'eventItems', it.id), upd);
        reclassified++;
      }
    });
    batch.update(doc(db, 'households', activeHouseholdId), { themes, stores, eventCats: cats, updatedAt: serverTimestamp() });
    await batch.commit();
    msg(`Administration enregistrée${reclassified ? ` (${reclassified} article(s) reclassé(s))` : ''}`);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'households');
    errorToast('Erreur d’enregistrement : ' + (err && err.message ? err.message : String(err)));
  }
}

function onVersionBannerTap() { window.location.reload(); }

// #112 : surveillance de version — la révision Cloud Run lue au chargement est
// relue périodiquement (et au retour au premier plan) ; si elle change, une
// nouvelle version a été déployée : on affiche la bannière pour proposer le
// rechargement, au lieu de laisser l'utilisateur sur une version périmée.
let appRevisionSeen_ = null;
async function checkAppRevision_(first) {
  try {
    const res = await fetch('/api/version', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const rev = data && data.revision;
    if (!rev || rev === 'dev') return;
    if (first || appRevisionSeen_ == null) { appRevisionSeen_ = rev; return; }
    if (rev !== appRevisionSeen_) {
      const b = $('versionBanner');
      if (b) b.style.display = 'block';
    }
  } catch (_) { /* hors-ligne : nouvel essai au prochain cycle */ }
}
checkAppRevision_(true);
setInterval(() => checkAppRevision_(false), 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkAppRevision_(false);
});

const OVERLAY_CLOSERS = {
  cookOverlay: closeCook,
  prepImportOverlay: closePrepImport,
  planAddOverlay: closePlanAdd,
  planIngsOverlay: closePlanIngs,
  confirmOverlay: closeConfirm,
  ingEditOverlay: closeIngEdit,
  recapPickOverlay: closeRecapPick,
  recapQtyOverlay: closeRecapQty,
  recapNbOverlay: closeRecapNb,
  partOverlay: closePart,
  importRecetteOverlay: closeImportRecette,
  eventEditOverlay: closeEventEdit,
  clearMealOverlay: closeClearMeal,
  mealActionsOverlay: closeMealActions,
  moveOverlay: closeMoveMeal,
  extractChoiceOverlay: closeExtractChoice,
  addEventItemOverlay: closeAddEventItem,
  findOverlay: closeFindItem,
  editOverlay: closeEdit,
  dupOverlay: closeDupEvent,
  editItemOverlay: closeEditItem,
  shareOverlay: closeShare,
  recapOverlay: closeRecap,
  adminOverlay: closeAdmin,
  householdActionOverlay: closeHouseholdAction,
  eventAccessOverlay: closeEventAccess,
  extractOverlay: closeExtract,
  addCourseOverlay: closeAddCourse,
  addRecetteOverlay: closeAddRecette,
};

let _pushedModalDepth = 0;
let _ignorePopstateCount = 0;

function getOpenOverlays() {
  const overlays = Array.from(document.querySelectorAll('.overlay')).filter((el) => el.style.display === 'flex');
  overlays.sort((a, b) => (parseInt(getComputedStyle(a).zIndex, 10) || 0) - (parseInt(getComputedStyle(b).zIndex, 10) || 0));
  return overlays;
}

function currentModalDepth() {
  return getOpenOverlays().length + ((openRecetteId || blockFicheKey) ? 1 : 0) + (recetteEditing ? 1 : 0);
}

function syncModalHistory() {
  if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return;
  const target = currentModalDepth();
  if (target > _pushedModalDepth) {
    while (_pushedModalDepth < target) {
      _pushedModalDepth++;
      try { window.history.pushState({ cbModalDepth: _pushedModalDepth }, ''); } catch (_) { break; }
    }
  } else if (target < _pushedModalDepth) {
    const delta = target - _pushedModalDepth;
    _pushedModalDepth = target;
    _ignorePopstateCount++;
    try { window.history.go(delta); } catch (_) { _ignorePopstateCount = Math.max(0, _ignorePopstateCount - 1); }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    if (_ignorePopstateCount > 0) {
      _ignorePopstateCount--;
      return;
    }
    _pushedModalDepth = Math.max(0, _pushedModalDepth - 1);
    const open = getOpenOverlays();
    if (open.length) {
      const topEl = open[open.length - 1];
      const closer = OVERLAY_CLOSERS[topEl.id];
      if (closer) closer();
      else topEl.style.display = 'none';
      return;
    }
    if (recetteEditing) {
      attemptCloseRecetteEdit();
      return;
    }
    if (openRecetteId !== null) {
      if (recetteReturnTo === 'recap') backToRecapFromPane();
      else closeRecette();
      return;
    }
    if (blockFicheKey) {
      closeBlockFiche();
      return;
    }
    const dd = $('evDropdown');
    if (dd && dd.style.display !== 'none') {
      dd.style.display = 'none';
    }
  });
}

if (typeof MutationObserver !== 'undefined') {
  // Empilement des popups (retour de test) : les popups partagent des
  // z-index fixes proches (60/62/65/70 posés dans le HTML), donc à
  // z-index égal c'est l'ordre du DOM qui tranchait — une popup ouverte
  // DEPUIS une autre (la création d'un repas depuis la fenêtre de
  // déplacement, par exemple) pouvait passer DERRIÈRE celle déjà
  // ouverte, son élément venant plus tôt dans la page. On tient donc
  // la pile des popups ouvertes dans leur ordre d'ouverture et on
  // réassigne les z-index en échelle (60, 61, 62…) : la plus
  // récemment ouverte est toujours devant, et sa fermeture rend la
  // main à la précédente, restée ouverte dessous dans son état.
  // getOpenOverlays() (bouton Retour, Échap) trie par z-index calculé :
  // il lit le même ordre. Les réassignations réveillent l'observateur,
  // mais sans changement de pile elles n'ont aucun effet (convergence).
  const _overlayStack = [];
  const restackOverlays_ = () => {
    _overlayStack.forEach((el, i) => {
      const z = String(60 + i);
      if (el.style.zIndex !== z) el.style.zIndex = z;
    });
  };
  const overlayObserver = new MutationObserver((records) => {
    let stackChanged = false;
    records.forEach((rec) => {
      const el = rec.target;
      if (!el.classList || !el.classList.contains('overlay')) return;
      const idx = _overlayStack.indexOf(el);
      if (el.style.display === 'flex' && idx < 0) { _overlayStack.push(el); stackChanged = true; }
      else if (el.style.display !== 'flex' && idx >= 0) { _overlayStack.splice(idx, 1); stackChanged = true; }
    });
    if (stackChanged) restackOverlays_();
    updateFabVisibility();
    syncModalHistory();
  });
  document.querySelectorAll('.overlay').forEach((el) => {
    overlayObserver.observe(el, { attributes: true, attributeFilter: ['style'] });
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const open = getOpenOverlays();
    if (open.length) {
      const topEl = open[open.length - 1];
      const closer = OVERLAY_CLOSERS[topEl.id];
      if (closer) {
        e.preventDefault();
        closer();
      }
      return;
    }
    if (recetteEditing) {
      e.preventDefault();
      attemptCloseRecetteEdit();
      return;
    }
    const dd = $('evDropdown');
    if (dd && dd.style.display !== 'none') {
      e.preventDefault();
      dd.style.display = 'none';
    }
    return;
  }

  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const activeEl = document.activeElement;
  const isTyping = activeEl && (
    activeEl.tagName === 'INPUT' ||
    activeEl.tagName === 'TEXTAREA' ||
    activeEl.tagName === 'SELECT' ||
    activeEl.isContentEditable
  );
  if (isTyping) return;

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const dir = e.key === 'ArrowLeft' ? -1 : 1;
    const lb = $('photoLightboxOverlay');
    if (lb && lb.style.display === 'flex') {
      e.preventDefault();
      stepPhotoLightbox(dir);
      return;
    }
    const cookOv = $('cookOverlay');
    if (cookOv && cookOv.style.display === 'flex' && cookSession) {
      e.preventDefault();
      if (dir < 0) cookSessionPrev(); else cookSessionNext();
      return;
    }
    const planIngsOv = $('planIngsOverlay');
    if (planIngsOv && planIngsOv.style.display === 'flex' && planIngsSession) {
      e.preventDefault();
      if (dir < 0) planIngsPrev(); else planIngsNext();
      return;
    }
    if (openRecetteId && ficheSession && !recetteEditing && getOpenOverlays().length === 0) {
      e.preventDefault();
      if (dir < 0) ficheSessionPrev(); else ficheSessionNext();
      return;
    }
    return;
  }

  if (getOpenOverlays().length > 0 || recetteEditing) return;

  if (e.key === '/') {
    let targetId = '';
    if (currentView === 'courses') targetId = 'fSearch';
    else if (currentView === 'recettes' && !openRecetteId && recettesMode === 'liste') targetId = 'rSearch';
    else if (currentView === 'events') targetId = 'evSearch';
    const input = targetId ? $(targetId) : null;
    if (input) {
      e.preventDefault();
      input.focus();
      input.select();
    }
    return;
  }

  if ((e.key === 'n' || e.key === 'N') && userRole !== 'event_guest') {
    if ((currentView === 'courses' && !selectingCourses) || (currentView === 'recettes' && !openRecetteId)) {
      e.preventDefault();
      onFabAdd();
    }
  }
});

// Expose handlers globally for inline onclick attributes
Object.assign(window, {
  handleGoogleSignIn, signOutFamily, show, foldFilters, resetFilters, pickChip, updateSearchClear, clearSearch, render,
  onFabAdd, openAddCourse, closeAddCourse, openAddCourseFromSearch,
  openAddRecette, closeAddRecette, openAddRecetteFromSearch,
  setNb, setPanier, addCourse, toggleRecette, addRecette,
  editCourse, editRecette, saveEdit, closeEdit, deleteCourseFromEdit,
  askDeleteCourse, askDeleteRecette, askDeleteIngredient, closeConfirm, doConfirmAlt, doDelete,
  openRecette, closeRecette, setPersons, stepIng, zeroIng, resyncIng, toggleWakeLock,
  openIngEdit, closeIngEdit, saveIngEdit, updateIngPerPersHint_,
  cookFromFiche, selectFichePlacement, toggleFichePreview, toggleFicheDateBuy,
  toggleFicheBuyIng, setAllFicheBuyIngs, stepFicheBuyIng, resyncFicheBuyIng,
  ficheSessionPrev, ficheSessionNext,
  openRecetteEdit, attemptCloseRecetteEdit, setRecetteEditTab, setEditRecalcMode,
  stepEditBasePersons, onEditRecetteMetaInput, deleteDraftIng, onEditFabClick,
  addDraftPrepStep, addDraftPrepSection, addDraftPrepStepInSection,
  deleteDraftPrepItem, toggleDraftPrepType, onPrepSecInput, onPrepStepInput,
  savePrepSelection_, prepFmtCmd, togglePrepColorMenu, applyPrepColor,
  openPrepImport, closePrepImport, doPrepImport, saveRecetteEdit, blurPrepEditor_,
  setRecapPanier, toggleRecapHideTaken, toggleRecapTaken, clearRecapTaken, confirmFinishRecap,
  recapIngClick, closeRecapPick, recapPickChoose,
  recapQtyStep, recapQtyResync, recapQtyOpenRecette, closeRecapQty,
  recapNbStep, closeRecapNb,
  pickEvent, toggleEvMenu, evMenuDo, newEvent, openEventEdit, closeEventEdit, saveEventEdit,
  dupEvent, closeDupEvent, confirmDupEvent, askDeleteEvent,
  toggleSelectEvent, toggleEventSel, allEventSel, copyEventSel,
  openAddEventItem, closeAddEventItem, saveAddEventItem, togglePartCollapse,
  toggleEventItem, setEventQty,
  setCurPart, quickFocusPart, setEditPart, setAddItemPart, onEditItemDayChange, onEditItemMealChange, openEditItem, closeEditItem, saveEditItem, askDeleteEventItem,
  pickDay, pickMeal, openPart, closePart, savePart,
  openImportRecetteFromPart, closeImportRecette, clearImportRecetteSearch, renderImportRecetteModal,
  selectImportRecette, setImportRecettePart, stepImportRecettePers, setImportRecetteReplace, confirmImportRecette,
  recapEvent, closeRecap, toggleRecap, setRecapAll,
  recapTouchStart, recapTouchEnd, openMealActions, closeMealActions, mealActionsMove, mealActionsClear,
  openMoveMeal, closeMoveMeal, doMoveMeal, openClearMeal, closeClearMeal, confirmClearMeal,
  openFindItem, closeFindItem, onFindQuery, clearFindQuery, toggleFindSec,
  toggleFindItem, stepFindItem, removeFindPending, saveFindMoves,
  printRecap, openExtractChoice, closeExtractChoice, extractChoiceText, extractChoicePdf,
  extractRecapText, printRecapList, extractEvent, closeExtract, printCourses, printMeal, copyExtract,
  openShare, closeShare, doShare, copyGuestUrl, doRevokeShare,
  toggleSelectCourses, toggleCourseSel, allCoursesSel, putInEvent,
  openAdmin, closeAdmin, cancelAdmin, cancelAdminConfirm, toggleAdminItem, addAdminItem, saveAdmin, confirmSaveAdmin,
  renameCurrentHousehold, updateFamilyMemberRole, addFamilyMember, removeFamilyMember,
  createHouseholdInvite, revokeHouseholdInvite, copyHouseholdInviteCode, copyHouseholdInviteLink,
  setOnboardingTab, createHouseholdFromOnboarding, joinHouseholdFromOnboarding,
  switchHousehold, openHouseholdAction, closeHouseholdAction, submitCreateHousehold, submitJoinHousehold, leaveHousehold,
  openAccount, closeAccount, openAdminFromAccount, createAccountToken, revokeAccountToken, copyAccountToken,
  setAccountPromptTarget, updateAccountPrompt, copyAccountPrompt, copyAccountMcpConfig,
  openEventAccess, closeEventAccess, addEventMember, removeEventMember,
  onVersionBannerTap,
  editStepNb,
  openCook, closeCook, toggleCookIng, toggleCookStep, resetCook, cookStepPersons,
  openCookMeal, cookSessionPrev, cookSessionNext, toggleCookMaximize,
  setRecettesMode, togglePlanDay, expandPlanDay_, togglePlanDayBuy, planToday,
  openPlanMealChooser, closePlanMealChooser, choosePlanMealType, askDeletePlanMeal,
  openPlanPick, closePlanPick, renderPlanPickList, pickPlanRecette,
  togglePlacementBuy, stepPlacementPers, movePlacementOrdre,
  setPlanBuyFilter, openPlanIngs, closePlanIngs, togglePlanIng, setAllPlanIngs, stepPlanIng, resyncPlanIng, stepPlanIngsPers, planIngsPrev, planIngsNext,
  openPlanMove, closePlanMove, doPlanMove, askDeletePlacement, openRecetteFromPlanning,
  dragPointerDown,
  toggleBlockCollapse, openBlockHead, openAddEventItemToBlock,
  openNewBlock, openBlockEditor, closeBlockEditor, blockStepPers, pickBlockRecette, renderBlockEditor_, saveBlockEditor,
  convertPartToBlock, openBlockMove, closeBlockMove, doBlockMove, askDeleteBlock,
  pickBlockMoveDay, toggleEvMeal, openEvAddRecette, closeEvAddRecette, chooseEvAddMeal,
  openFindItemTo, evAddFreeItem,
  toggleRecetteCatMenu, setRecetteCategorie, saveRecetteTitle,
  ficheEditField, saveRecetteOccasion,
  startFicheEtapesEdit, cancelFicheEtapes, saveFicheEtapes,
  openPlanAddFromFiche, closePlanAdd, choosePlanAddMeal,
  openBlockFiche, closeBlockFiche, blockFicheStepPers,
  openBlockEdit, toggleBlockPreview,
  openCookBlock, openCookEventMeal,
  triggerRecPhotoUpload, onRecPhotoFilesSelected, setRecPhotoPrimary, moveRecPhoto, askDeleteRecPhoto,
  selectFichePhoto, openPhotoLightbox, openRecetteLightbox, openBlockLightbox, stepPhotoLightbox, closePhotoLightbox, onPhotoLbBackdropClick,
  toggleCookPhoto, _cookPhotoUrls_,
  pickEvCat, pickEvCatAll, pickAllDays,
});

// Suivi du viewport visuel (clavier virtuel mobile) pour garder popups et barre
// de mise en forme toujours visibles au-dessus du clavier.
function syncVisualViewport_() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  const top = vv ? vv.offsetTop : 0;
  const kb = Math.max(0, window.innerHeight - h - top);
  document.documentElement.style.setProperty('--vv-h', Math.round(h) + 'px');
  document.documentElement.style.setProperty('--vv-top', Math.round(top) + 'px');
  document.documentElement.style.setProperty('--vv-kb', Math.round(kb) + 'px');
  if (document.body) document.body.classList.toggle('kb-open', kb > 100);
}
if (typeof window !== 'undefined') {
  syncVisualViewport_();
  window.addEventListener('resize', syncVisualViewport_);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncVisualViewport_);
    window.visualViewport.addEventListener('scroll', syncVisualViewport_);
  }
}
if (typeof document !== 'undefined') {
  document.addEventListener('selectionchange', () => {
    if (recetteEditing && recetteEditTab === 'prep') savePrepSelection_();
  });
}

// #147 (Lot 1 #106) : défilement horizontal PC (flèches ‹ › et molette verticale -> horizontale)
let _hScrollInitDone = false;
function syncAllHScroll_() {
  if (typeof document === 'undefined') return;
  const run = () => {
    document.querySelectorAll('.hscroll-wrap').forEach((wrap) => {
      const strip = wrap.querySelector('.chips');
      if (!strip) return;
      const maxScroll = strip.scrollWidth - strip.clientWidth;
      wrap.classList.toggle('can-left', maxScroll > 2 && strip.scrollLeft > 2);
      wrap.classList.toggle('can-right', maxScroll > 2 && strip.scrollLeft < maxScroll - 2);
    });
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else run();
}

function initHorizontalScrollStrips_() {
  if (_hScrollInitDone || typeof document === 'undefined') return;
  _hScrollInitDone = true;
  document.querySelectorAll('.hscroll-wrap').forEach((wrap) => {
    const strip = wrap.querySelector('.chips');
    const prev = wrap.querySelector('.hscroll-btn.prev');
    const next = wrap.querySelector('.hscroll-btn.next');
    if (!strip) return;
    const step = () => Math.max(180, Math.round(strip.clientWidth * 0.7));
    if (prev) prev.addEventListener('click', () => { strip.scrollBy({ left: -step(), behavior: 'smooth' }); });
    if (next) next.addEventListener('click', () => { strip.scrollBy({ left: step(), behavior: 'smooth' }); });
    strip.addEventListener('scroll', syncAllHScroll_, { passive: true });
    if (typeof MutationObserver === 'function') {
      new MutationObserver(syncAllHScroll_).observe(strip, { childList: true, subtree: false });
    }
  });
  document.addEventListener('wheel', (e) => {
    if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    const target = e.target && e.target.closest ? e.target.closest('.chips, .trio') : null;
    if (!target || target.scrollWidth <= target.clientWidth + 2) return;
    e.preventDefault();
    target.scrollLeft += e.deltaY;
  }, { passive: false });
  window.addEventListener('resize', syncAllHScroll_);
}

initHorizontalScrollStrips_();
applyFiltersUi();
updateFabVisibility();
initEtapesEditor('nrEtapes');

// Capture optional ?join=CODE before sign-in redirects/popups
captureJoinCodeFromUrl_();

// Bootstrap auth state listener
if (!normalizeLocalhostForAuth()) {
  setAuthUi('loading');
  onAuthStateChanged(auth, (user) => {
    if (user) {
      startFamilySession(user);
    } else {
      cleanupListeners();
      setAuthUi('signed-out');
    }
  });
}
