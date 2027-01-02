const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const sharp = require('sharp');
const Busboy = require('busboy');
const { getStorage } = require('firebase-admin/storage');
const { FieldValue } = require('firebase-admin/firestore');

const MAX_PHOTOS_PER_RECETTE = 5;
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_URL_FETCH_BYTES = 10 * 1024 * 1024;
const PHOTO_ID_RE = /^[a-zA-Z0-9_-]{8,40}$/;
const DOC_ID_RE = /^[^/\s.][^/\s]{0,127}$/;
const ALLOWED_INPUT_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'heif', 'tiff']);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function isValidPhotoId(id) {
  return typeof id === 'string' && PHOTO_ID_RE.test(id);
}

function isValidDocId(id) {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && id !== '.' && id !== '..' && !id.includes('/') && DOC_ID_RE.test(id);
}

function sanitizePhotoList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!isValidPhotoId(id) || seen.has(id)) continue;
    const w = Number.isInteger(item.w) && item.w >= 1 && item.w <= 4096 ? item.w : 1;
    const h = Number.isInteger(item.h) && item.h >= 1 && item.h <= 4096 ? item.h : 1;
    const size = Number.isInteger(item.size) && item.size >= 1 && item.size <= 5000000 ? item.size : 1;
    const createdAt = typeof item.createdAt === 'string' && item.createdAt.length >= 10 && item.createdAt.length <= 40
      ? item.createdAt
      : new Date().toISOString();
    seen.add(id);
    out.push({ id, w, h, size, createdAt });
    if (out.length >= MAX_PHOTOS_PER_RECETTE) break;
  }
  return out;
}

function decoratePhotos(recetteId, rawPhotos) {
  const list = sanitizePhotoList(rawPhotos);
  return list.map((p, idx) => ({
    ...p,
    url: `/api/media/recettes/${encodeURIComponent(recetteId)}/${encodeURIComponent(p.id)}/full`,
    thumbUrl: `/api/media/recettes/${encodeURIComponent(recetteId)}/${encodeURIComponent(p.id)}/thumb`,
    primary: idx === 0,
  }));
}

// ---------- SSRF Guard ----------
function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // unspecified, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPublicIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) return !isPrivateIpv4(ip);
  if (ver !== 6) return false;
  if (ip === '::' || ip === '::1') return false;
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Mapped) return !isPrivateIpv4(v4Mapped[1]);
  if (ip.startsWith('::ffff:')) {
    const hex = ip.slice(7).split(':');
    if (hex.length === 2) {
      const hi = parseInt(hex[0], 16);
      const lo = parseInt(hex[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const a = (hi >> 8) & 255;
        const b = hi & 255;
        const c = (lo >> 8) & 255;
        const d = lo & 255;
        return !isPrivateIpv4(`${a}.${b}.${c}.${d}`);
      }
    }
    return false;
  }
  // ULA fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8, doc 2001:db8::/32
  if (/^(fc|fd)/.test(ip)) return false;
  if (/^fe[89ab]/.test(ip)) return false;
  if (/^fe[cdef]/.test(ip)) return false;
  if (ip.startsWith('ff')) return false;
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return false;
  if (ip.startsWith('64:ff9b:')) return false; // NAT64
  return true;
}

function isDisallowedHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === 'metadata.google.internal' || h === 'metadata') return true;
  if (net.isIP(h) !== 0) return true; // refuse raw IP literals
  return false;
}

async function assertSafeHttpsUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch (_) {
    throw httpError(400, 'URL d’image invalide.');
  }
  if (u.protocol !== 'https:') throw httpError(400, 'Seules les URLs https:// sont acceptées.');
  if (u.username || u.password) throw httpError(400, 'Les identifiants dans l’URL sont interdits.');
  if (u.port && u.port !== '443') throw httpError(400, 'Seul le port HTTPS standard (443) est autorisé.');
  if (isDisallowedHostname(u.hostname)) throw httpError(400, 'Hôte d’image non autorisé.');
  let addrs;
  try {
    addrs = await dns.lookup(u.hostname, { all: true, verbatim: true });
  } catch (_) {
    throw httpError(400, 'Impossible de résoudre le nom de domaine de l’image.');
  }
  if (!Array.isArray(addrs) || !addrs.length) {
    throw httpError(400, 'Aucune adresse IP publique trouvée pour cet hôte.');
  }
  for (const a of addrs) {
    if (!isPublicIp(a.address)) {
      throw httpError(400, 'Adresse IP cible refusée (réseau privé ou réservé).');
    }
  }
  return u;
}

async function fetchImageFromHttpsUrl(rawUrl, maxBytes = MAX_URL_FETCH_BYTES) {
  let currentUrl = String(rawUrl || '').trim();
  const maxRedirects = 3;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafeHttpsUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let res;
    try {
      res = await fetch(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'Accept': 'image/*,*/*;q=0.5',
          'User-Agent': 'LiaCoursesImageFetcher/1.0',
        },
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw httpError(504, 'Délai dépassé lors du téléchargement de l’image.');
      throw httpError(502, 'Impossible de télécharger l’image depuis cette URL.');
    }

    if (res.status >= 300 && res.status < 400) {
      clearTimeout(timer);
      const loc = res.headers.get('location');
      if (!loc || hop === maxRedirects) throw httpError(400, 'Trop de redirections pour cette URL.');
      currentUrl = new URL(loc, safeUrl).toString();
      continue;
    }

    if (!res.ok) {
      clearTimeout(timer);
      throw httpError(400, `Téléchargement de l’image refusé (HTTP ${res.status}).`);
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.startsWith('image/') && !contentType.startsWith('application/octet-stream')) {
      clearTimeout(timer);
      throw httpError(400, 'L’URL ne pointe pas vers une image valide.');
    }
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      clearTimeout(timer);
      throw httpError(413, 'Image distante trop volumineuse (max 10 Mo).');
    }

    const chunks = [];
    let total = 0;
    try {
      if (!res.body) throw httpError(400, 'Réponse image vide.');
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw httpError(413, 'Image distante trop volumineuse (max 10 Mo).');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      clearTimeout(timer);
    }
    return Buffer.concat(chunks, total);
  }
  throw httpError(400, 'URL d’image invalide.');
}

// ---------- Image Processing (WebP + 240px thumb + EXIF/GPS strip) ----------
async function processRecipePhotoBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw httpError(400, 'Fichier image vide ou manquant.');
  }
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw httpError(413, 'Image trop volumineuse (max 12 Mo).');
  }
  let meta;
  try {
    meta = await sharp(buf, { limitInputPixels: 40_000_000, failOn: 'error' }).metadata();
  } catch (_) {
    throw httpError(400, 'Fichier image illisible ou corrompu.');
  }
  if (!meta || !meta.format || !ALLOWED_INPUT_FORMATS.has(meta.format)) {
    throw httpError(400, 'Format d’image non supporté (JPEG, PNG, WebP, GIF, AVIF ou HEIF attendus).');
  }
  let mainResult;
  let thumbBuffer;
  try {
    // .rotate() applique l’orientation EXIF puis sharp supprime toutes les métadonnées EXIF/GPS par défaut
    mainResult = await sharp(buf, { limitInputPixels: 40_000_000, failOn: 'error' })
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer({ resolveWithObject: true });

    thumbBuffer = await sharp(mainResult.data)
      .resize({ width: 240, height: 240, fit: 'cover', position: 'attention' })
      .webp({ quality: 75 })
      .toBuffer();
  } catch (_) {
    throw httpError(400, 'Impossible de convertir l’image en WebP.');
  }
  return {
    mainBuffer: mainResult.data,
    thumbBuffer,
    w: Math.max(1, Math.min(4096, Math.round(mainResult.info.width || 1))),
    h: Math.max(1, Math.min(4096, Math.round(mainResult.info.height || 1))),
    size: Math.max(1, Math.min(5000000, mainResult.data.length)),
  };
}

// ---------- Multipart Upload Parser ----------
function parseMultipartPhoto(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = Busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: maxBytes, fields: 5 },
      });
    } catch (_) {
      return reject(httpError(400, 'Requête multipart invalide.'));
    }
    let settled = false;
    let fileFound = false;
    let tooLarge = false;
    const chunks = [];
    let total = 0;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    bb.on('file', (fieldName, stream) => {
      if (fileFound || (fieldName !== 'file' && fieldName !== 'photo' && chunks.length > 0)) {
        stream.resume();
        return;
      }
      fileFound = true;
      stream.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          tooLarge = true;
          stream.resume();
          return;
        }
        chunks.push(chunk);
      });
      stream.on('limit', () => {
        tooLarge = true;
      });
      stream.on('error', () => fail(httpError(400, 'Erreur lors de la lecture du fichier envoyé.')));
    });

    bb.on('error', () => fail(httpError(400, 'Erreur de lecture du formulaire multipart.')));
    bb.on('finish', () => {
      if (settled) return;
      if (tooLarge) return fail(httpError(413, 'Image trop volumineuse (max 12 Mo).'));
      if (!fileFound || total === 0) return fail(httpError(400, 'Aucun fichier image reçu (champ attendu : file ou photo).'));
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    req.pipe(bb);
  });
}

function decodeBase64Image(raw) {
  let str = String(raw || '').trim();
  if (!str) throw httpError(400, 'Donnée base64 manquante.');
  const m = str.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,([\s\S]+)$/);
  if (m) str = m[1];
  str = str.replace(/\s+/g, '');
  if (str.length > Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 64) {
    throw httpError(413, 'Image base64 trop volumineuse (max 12 Mo).');
  }
  const buf = Buffer.from(str, 'base64');
  if (!buf.length) throw httpError(400, 'Donnée base64 invalide.');
  return buf;
}

// ---------- GCS Storage Adapter (ready to swap for R2 later) ----------
function createGcsAdapter({ adminApp, bucketName }) {
  const bucket = getStorage(adminApp).bucket(bucketName);
  return {
    name: 'gcs',
    bucketName,
    async putObject(key, buffer, contentType) {
      await bucket.file(key).save(buffer, {
        resumable: false,
        contentType: contentType || 'image/webp',
        metadata: {
          cacheControl: 'private, max-age=31536000, immutable',
        },
      });
    },
    createReadStream(key) {
      return bucket.file(key).createReadStream();
    },
    async exists(key) {
      const [exists] = await bucket.file(key).exists();
      return exists;
    },
    async deleteObject(key) {
      await bucket.file(key).delete({ ignoreNotFound: true }).catch(() => {});
    },
  };
}

function createMediaService({ adminApp, db, bucketName, dbId, adapter }) {
  const storage = adapter || createGcsAdapter({ adminApp, bucketName });
  const dbPrefix = String(dbId || '').replace(/^\/+|\/+$/g, '');

  function assertHouseholdId(rawHouseholdId) {
    const hid = String(rawHouseholdId || '').trim();
    if (!isValidDocId(hid)) throw httpError(400, 'Identifiant de foyer invalide.');
    return hid;
  }

  function objectKey(householdId, recetteId, photoId, variant) {
    const hid = assertHouseholdId(householdId);
    const v = variant === 'thumb' ? 'thumb' : 'main';
    return `${dbPrefix}/${hid}/recettes/${recetteId}/${photoId}_${v}.webp`;
  }

  async function resolveInputBuffer(input) {
    if (!input || typeof input !== 'object') throw httpError(400, 'Source d’image manquante.');
    if (Buffer.isBuffer(input.buffer)) return input.buffer;
    if (typeof input.base64 === 'string' && input.base64.trim()) return decodeBase64Image(input.base64);
    if (typeof input.url === 'string' && input.url.trim()) return fetchImageFromHttpsUrl(input.url);
    throw httpError(400, 'Fournissez un fichier (multipart), une image base64 ou une URL https://.');
  }

  async function addRecettePhoto(rawHouseholdId, rawRecetteId, input) {
    const householdId = assertHouseholdId(rawHouseholdId);
    const recetteId = String(rawRecetteId || '').trim();
    if (!isValidDocId(recetteId)) throw httpError(400, 'Identifiant de recette invalide.');
    const ref = db.collection('recettes').doc(recetteId);
    const snap = await ref.get();
    if (!snap.exists || (snap.data() || {}).householdId !== householdId) {
      throw httpError(404, 'Recette introuvable.');
    }
    const existing = sanitizePhotoList((snap.data() || {}).photos);
    if (existing.length >= MAX_PHOTOS_PER_RECETTE) {
      throw httpError(400, `Maximum ${MAX_PHOTOS_PER_RECETTE} photos par recette atteint.`);
    }

    const rawBuf = await resolveInputBuffer(input);
    const processed = await processRecipePhotoBuffer(rawBuf);
    const photoId = 'p_' + crypto.randomBytes(9).toString('hex');
    const mainKey = objectKey(householdId, recetteId, photoId, 'main');
    const thumbKey = objectKey(householdId, recetteId, photoId, 'thumb');

    await Promise.all([
      storage.putObject(mainKey, processed.mainBuffer, 'image/webp'),
      storage.putObject(thumbKey, processed.thumbBuffer, 'image/webp'),
    ]);

    const meta = {
      id: photoId,
      w: processed.w,
      h: processed.h,
      size: processed.size,
      createdAt: new Date().toISOString(),
    };

    let nextPhotos;
    try {
      nextPhotos = await db.runTransaction(async (tx) => {
        const curSnap = await tx.get(ref);
        if (!curSnap.exists || (curSnap.data() || {}).householdId !== householdId) {
          throw httpError(404, 'Recette introuvable.');
        }
        const cur = sanitizePhotoList((curSnap.data() || {}).photos);
        if (cur.length >= MAX_PHOTOS_PER_RECETTE) {
          throw httpError(400, `Maximum ${MAX_PHOTOS_PER_RECETTE} photos par recette atteint.`);
        }
        const updated = [...cur, meta];
        tx.update(ref, {
          photos: updated,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return updated;
      });
    } catch (err) {
      // Prévention des fichiers orphelins en cas d’échec Firestore
      await Promise.all([
        storage.deleteObject(mainKey),
        storage.deleteObject(thumbKey),
      ]);
      throw err;
    }

    const decorated = decoratePhotos(recetteId, nextPhotos);
    const photo = decorated.find((p) => p.id === photoId) || decorated[decorated.length - 1];
    return { photo, photos: decorated };
  }

  async function reorderRecettePhotos(rawHouseholdId, rawRecetteId, payload) {
    const householdId = assertHouseholdId(rawHouseholdId);
    const recetteId = String(rawRecetteId || '').trim();
    if (!isValidDocId(recetteId)) throw httpError(400, 'Identifiant de recette invalide.');
    const body = payload && typeof payload === 'object' ? payload : {};
    const ref = db.collection('recettes').doc(recetteId);

    const nextPhotos = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || (snap.data() || {}).householdId !== householdId) {
        throw httpError(404, 'Recette introuvable.');
      }
      const cur = sanitizePhotoList((snap.data() || {}).photos);
      if (!cur.length) return [];

      let reordered;
      if (typeof body.primaryId === 'string' && body.primaryId.trim()) {
        const pid = body.primaryId.trim();
        const target = cur.find((p) => p.id === pid);
        if (!target) throw httpError(404, 'Photo introuvable dans cette recette.');
        reordered = [target, ...cur.filter((p) => p.id !== pid)];
      } else if (Array.isArray(body.order)) {
        const ids = body.order.map((x) => String(x || '').trim());
        if (ids.length !== cur.length || new Set(ids).size !== cur.length) {
          throw httpError(400, 'La liste order doit contenir exactement tous les identifiants actuels.');
        }
        const byId = new Map(cur.map((p) => [p.id, p]));
        reordered = ids.map((id) => {
          const item = byId.get(id);
          if (!item) throw httpError(400, `Identifiant de photo inconnu : ${id}`);
          return item;
        });
      } else {
        throw httpError(400, 'Fournissez primaryId ou order.');
      }

      tx.update(ref, {
        photos: reordered,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return reordered;
    });

    return { photos: decoratePhotos(recetteId, nextPhotos) };
  }

  async function deleteRecettePhoto(rawHouseholdId, rawRecetteId, rawPhotoId) {
    const householdId = assertHouseholdId(rawHouseholdId);
    const recetteId = String(rawRecetteId || '').trim();
    const photoId = String(rawPhotoId || '').trim();
    if (!isValidDocId(recetteId) || !isValidPhotoId(photoId)) {
      throw httpError(400, 'Identifiant de recette ou de photo invalide.');
    }
    const ref = db.collection('recettes').doc(recetteId);

    const nextPhotos = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || (snap.data() || {}).householdId !== householdId) {
        throw httpError(404, 'Recette introuvable.');
      }
      const cur = sanitizePhotoList((snap.data() || {}).photos);
      if (!cur.some((p) => p.id === photoId)) {
        throw httpError(404, 'Photo introuvable.');
      }
      const updated = cur.filter((p) => p.id !== photoId);
      tx.update(ref, {
        photos: updated,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return updated;
    });

    await Promise.all([
      storage.deleteObject(objectKey(householdId, recetteId, photoId, 'main')),
      storage.deleteObject(objectKey(householdId, recetteId, photoId, 'thumb')),
    ]);

    return { deleted: true, photos: decoratePhotos(recetteId, nextPhotos) };
  }

  async function deleteAllRecettePhotos(rawHouseholdId, rawRecetteId, knownPhotos) {
    const householdId = assertHouseholdId(rawHouseholdId);
    const recetteId = String(rawRecetteId || '').trim();
    if (!isValidDocId(recetteId)) throw httpError(400, 'Identifiant de recette invalide.');
    let photos = Array.isArray(knownPhotos) ? sanitizePhotoList(knownPhotos) : null;
    const ref = db.collection('recettes').doc(recetteId);
    let docExists = false;
    try {
      const snap = await ref.get();
      if (snap.exists && (snap.data() || {}).householdId === householdId) {
        docExists = true;
        if (photos === null) photos = sanitizePhotoList((snap.data() || {}).photos);
      } else if (photos === null) {
        photos = [];
      }
    } catch (_) {
      if (photos === null) photos = [];
    }

    if (photos.length) {
      await Promise.all(photos.flatMap((p) => [
        storage.deleteObject(objectKey(householdId, recetteId, p.id, 'main')),
        storage.deleteObject(objectKey(householdId, recetteId, p.id, 'thumb')),
      ]));
    }
    if (docExists && photos.length) {
      await ref.update({
        photos: [],
        updatedAt: FieldValue.serverTimestamp(),
      }).catch(() => {});
    }
    return { deletedCount: photos.length };
  }

  async function getRecipePhotoStream(rawHouseholdId, rawRecetteId, rawPhotoId, variant) {
    const householdId = assertHouseholdId(rawHouseholdId);
    const recetteId = String(rawRecetteId || '').trim();
    const photoId = String(rawPhotoId || '').trim();
    const normVariant = variant === 'thumb' ? 'thumb' : (variant === 'full' ? 'main' : null);
    if (!isValidDocId(recetteId) || !isValidPhotoId(photoId) || !normVariant) {
      throw httpError(400, 'Paramètres média invalides.');
    }
    const key = objectKey(householdId, recetteId, photoId, normVariant);
    const exists = await storage.exists(key);
    if (!exists) throw httpError(404, 'Photo introuvable.');
    return storage.createReadStream(key);
  }

  return {
    storage,
    objectKey,
    addRecettePhoto,
    reorderRecettePhotos,
    deleteRecettePhoto,
    deleteAllRecettePhotos,
    getRecipePhotoStream,
    decoratePhotos,
  };
}

module.exports = {
  MAX_PHOTOS_PER_RECETTE,
  MAX_UPLOAD_BYTES,
  PHOTO_ID_RE,
  isValidPhotoId,
  sanitizePhotoList,
  decoratePhotos,
  isPublicIp,
  isDisallowedHostname,
  assertSafeHttpsUrl,
  fetchImageFromHttpsUrl,
  processRecipePhotoBuffer,
  parseMultipartPhoto,
  decodeBase64Image,
  createMediaService,
};
