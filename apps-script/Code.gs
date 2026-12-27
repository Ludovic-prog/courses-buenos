// IMPORTANT : incrémenter APP_VERSION à chaque déploiement. Les pages déjà ouvertes
// comparent cette valeur au retour au premier plan et se rechargent si elle a augmenté.
var APP_VERSION = 72;
var SPREADSHEET_ID = '1Gmq2ddui_F5o7zwIbrW2FoRI8p7ypDmB7sQumcl6jfk';
var ALLOWED = ['ludovicbueno@gmail.com', 'marjoriechapuy@gmail.com', 'bueno.milo@gmail.com', 'mathis.bueno@gmail.com'];
var DEFAULT_THEMES = ['Fruits et légumes','Viandes et poissons','Crèmerie et œufs','Boulangerie','Épicerie salée','Épicerie sucrée','Boissons','Surgelés','Apéro','Hygiène et maison','Autre'];
var DEFAULT_EVENT_CATS = ['Petit déjeuner', 'Goûter', 'Dessert', 'Apéro', 'Boissons', 'Condiments', 'Hygiène', 'Divers', 'À classer'];
var MEALS = ['Midi', 'Soir'];
var CONFIG_SHEET = 'Administration';
var _configCache = null;

function cleanConfigList_(values, fallback, lastValue) {
  var out = [], seen = {};
  (values || []).forEach(function(v) {
    v = String(v == null ? '' : v).trim();
    if (!v || seen[v.toLowerCase()]) return;
    seen[v.toLowerCase()] = true;
    out.push(v);
  });
  if (!out.length) out = fallback.slice();
  out = out.filter(function(v) { return v.toLowerCase() !== lastValue.toLowerCase(); });
  out.push(lastValue);
  return out;
}
function existingConfigValues_() {
  var ss = ss_(), themes = [], cats = [];
  var courses = ss.getSheetByName('Courses');
  if (courses && courses.getMaxRows() > 1) {
    courses.getRange(2, 5, courses.getMaxRows() - 1, 1).getValues().forEach(function(r) {
      if (r[0]) themes.push(r[0]);
    });
  }
  var items = ss.getSheetByName('Articles événements');
  if (items && items.getMaxRows() > 1) {
    items.getRange(2, 3, items.getMaxRows() - 1, 7).getValues().forEach(function(r) {
      if (r[0]) themes.push(r[0]);
      if (r[6] && MEALS.indexOf(String(r[6]).trim()) === -1) cats.push(r[6]);
    });
  }
  return {
    themes: cleanConfigList_(DEFAULT_THEMES.concat(themes), DEFAULT_THEMES, 'Autre'),
    eventCats: cleanConfigList_(DEFAULT_EVENT_CATS.concat(cats), DEFAULT_EVENT_CATS, 'À classer')
  };
}
function configSheet_(create) {
  var ss = ss_();
  var sh = ss.getSheetByName(CONFIG_SHEET);
  if (!sh && create) {
    sh = ss.insertSheet(CONFIG_SHEET);
    var cfg = existingConfigValues_();
    sh.getRange(1, 1, 1, 2).setValues([['Rayons', 'Catégories événements']]);
    writeConfigValues_(sh, cfg);
    sh.setFrozenRows(1);
    sh.hideSheet();
    _configCache = cfg;
    updateConfigValidations_(cfg);
  }
  return sh;
}
function writeConfigValues_(sh, cfg) {
  var rows = Math.max(cfg.themes.length, cfg.eventCats.length);
  var maxRows = sh.getMaxRows();
  if (maxRows > 1) sh.getRange(2, 1, maxRows - 1, 2).clearContent();
  var values = [];
  for (var i = 0; i < rows; i++) values.push([cfg.themes[i] || '', cfg.eventCats[i] || '']);
  if (values.length) sh.getRange(2, 1, values.length, 2).setValues(values);
}
function readConfig_(create) {
  if (_configCache) return _configCache;
  var sh = configSheet_(create);
  if (!sh) {
    _configCache = { themes: DEFAULT_THEMES.slice(), eventCats: DEFAULT_EVENT_CATS.slice() };
    return _configCache;
  }
  if (_configCache) return _configCache;
  var vals = sh.getMaxRows() > 1 ? sh.getRange(2, 1, sh.getMaxRows() - 1, 2).getValues() : [];
  _configCache = {
    themes: cleanConfigList_(vals.map(function(r) { return r[0]; }), DEFAULT_THEMES, 'Autre'),
    eventCats: cleanConfigList_(vals.map(function(r) { return r[1]; }), DEFAULT_EVENT_CATS, 'À classer')
  };
  return _configCache;
}
function themes_() { return readConfig_(false).themes; }
function eventCats_() { return readConfig_(false).eventCats; }
function updateConfigValidations_(cfg) {
  var ss = ss_();
  var courses = ss.getSheetByName('Courses');
  if (courses && courses.getMaxRows() > 1) {
    courses.getRange(2, 5, courses.getMaxRows() - 1, 1).setDataValidation(list_(cfg.themes));
  }
  var items = ss.getSheetByName('Articles événements');
  if (items && items.getMaxRows() > 1) {
    items.getRange(2, 3, items.getMaxRows() - 1, 1).setDataValidation(list_(cfg.themes));
    items.getRange(2, 9, items.getMaxRows() - 1, 1).setDataValidation(list_(MEALS.concat(cfg.eventCats)));
  }
}
function saveConfig_(cfg) {
  cfg = {
    themes: cleanConfigList_(cfg.themes, DEFAULT_THEMES, 'Autre'),
    eventCats: cleanConfigList_(cfg.eventCats, DEFAULT_EVENT_CATS, 'À classer')
  };
  var sh = configSheet_(true);
  writeConfigValues_(sh, cfg);
  _configCache = cfg;
  updateConfigValidations_(cfg);
  return cfg;
}
function configName_(name) {
  name = String(name || '').trim().replace(/\s+/g, ' ');
  if (!name) throw new Error('Nom manquant');
  if (name.length > 40) throw new Error('Nom trop long (40 caractères maximum)');
  if (/['"\\<>]/.test(name)) throw new Error('Nom invalide : éviter les guillemets et les chevrons');
  return name;
}
function configUsage_(kind, name) {
  var ss = ss_(), count = 0, target = name.toLowerCase();
  function countColumn(sheetName, col, skipMeals) {
    var sh = ss.getSheetByName(sheetName);
    if (!sh || sh.getMaxRows() < 2) return;
    sh.getRange(2, col, sh.getMaxRows() - 1, 1).getValues().forEach(function(r) {
      var v = String(r[0] || '').trim();
      if (skipMeals && MEALS.indexOf(v) > -1) return;
      if (v.toLowerCase() === target) count++;
    });
  }
  if (kind === 'theme') {
    countColumn('Courses', 5, false);
    countColumn('Articles événements', 3, false);
  } else {
    countColumn('Articles événements', 9, true);
  }
  return count;
}
function reclassifyColumn_(sheetName, col, removed, target, skipMeals) {
  if (!removed.length) return 0;
  var sh = ss_().getSheetByName(sheetName);
  if (!sh || sh.getMaxRows() < 2) return 0;
  var range = sh.getRange(2, col, sh.getMaxRows() - 1, 1);
  var vals = range.getValues(), changed = 0;
  var gone = {};
  removed.forEach(function(v) { gone[v.toLowerCase()] = true; });
  vals.forEach(function(r) {
    var v = String(r[0] || '').trim();
    if (skipMeals && MEALS.indexOf(v) > -1) return;
    if (gone[v.toLowerCase()]) { r[0] = target; changed++; }
  });
  if (changed) range.setValues(vals);
  return changed;
}
function saveAdminConfig(themes, eventCats) {
  checkUser_();
  function cleanList(values, essential, kind) {
    if (!Array.isArray(values)) throw new Error('Liste invalide');
    var out = [], seen = {};
    values.forEach(function(v) {
      v = configName_(v);
      if (seen[v.toLowerCase()]) throw new Error('« ' + v + ' » est en double');
      if (kind === 'eventCat' && MEALS.indexOf(v) > -1) throw new Error('« ' + v + ' » est déjà un repas');
      if (kind === 'theme' && v.toLowerCase() === 'tous') throw new Error('« Tous » est réservé au filtre');
      seen[v.toLowerCase()] = true;
      out.push(v);
    });
    out = out.filter(function(v) { return v.toLowerCase() !== essential.toLowerCase(); });
    out.push(essential);
    return out;
  }
  var next = {
    themes: cleanList(themes, 'Autre', 'theme'),
    eventCats: cleanList(eventCats, 'À classer', 'eventCat')
  };
  return withLock_(function() {
    var current = readConfig_(true);
    function removed(oldList, newList) {
      var keep = {};
      newList.forEach(function(v) { keep[v.toLowerCase()] = true; });
      return oldList.filter(function(v) { return !keep[v.toLowerCase()]; });
    }
    var removedThemes = removed(current.themes, next.themes);
    var removedCats = removed(current.eventCats, next.eventCats);
    var reclassified = 0;
    reclassified += reclassifyColumn_('Courses', 5, removedThemes, 'Autre', false);
    reclassified += reclassifyColumn_('Articles événements', 3, removedThemes, 'Autre', false);
    reclassified += reclassifyColumn_('Articles événements', 9, removedCats, 'À classer', true);
    var cfg = saveConfig_(next);
    cfg.removedThemes = removedThemes;
    cfg.removedEventCats = removedCats;
    cfg.reclassified = reclassified;
    return cfg;
  });
}

function checkUser_() {
  var email = Session.getActiveUser().getEmail();
  if (!email || ALLOWED.indexOf(email.toLowerCase()) === -1) {
    throw new Error('Accès réservé à la famille Bueno (' + email + ').');
  }
  return email;
}
function ss_() { return SpreadsheetApp.openById(SPREADSHEET_ID); }
function doGet(e) {
  var invite = e && e.parameter && e.parameter.mode === 'invite';
  var output;
  if (invite) {
    var template = HtmlService.createTemplateFromFile('Invite');
    template.initialCode = String((e.parameter && e.parameter.code) || '').replace(/[^A-Za-z0-9]/g, '');
    output = template.evaluate();
  } else {
    output = HtmlService.createHtmlOutputFromFile('Index');
  }
  return output
    .setTitle(invite ? 'Liste partagée — Courses Bueno' : 'Courses — Famille Bueno')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
function version_() { return DriveApp.getFileById(SPREADSHEET_ID).getLastUpdated().getTime(); }
function getVersion() { checkUser_(); return version_(); }
function guestVersion(code) { resolveGuestEvent_(code); return version_(); }
// Issue 47 : renvoie aussi l'adresse /exec du déploiement qui sert la demande
// (famille ou invité), pour que le client navigue vers une adresse fraîche au
// lieu de recharger l'adresse temporaire googleusercontent (page blanche).
function getAppVersion() { checkUser_(); return { version: APP_VERSION, url: ScriptApp.getService().getUrl() }; }
function guestAppVersion(code) { resolveGuestEvent_(code); return { version: APP_VERSION, url: ScriptApp.getService().getUrl() }; }
function getData() {
  var email = checkUser_();
  var ss = ss_();
  function rows(sheetName, nCols) {
    var sh = ss.getSheetByName(sheetName);
    var last = sh.getLastRow();
    if (last < 2) return [];
    var vals = sh.getRange(2, 1, last - 1, nCols).getValues();
    var out = [];
    for (var i = 0; i < vals.length; i++) {
      if (vals[i][1] === '' || vals[i][1] === null) continue;
      var r = { row: i + 2 };
      for (var c = 0; c < nCols; c++) {
        var v = vals[i][c];
        if (v instanceof Date) v = Utilities.formatDate(v, 'Europe/Paris', 'yyyy-MM-dd');
        r['c' + c] = v;
      }
      out.push(r);
    }
    return out;
  }
  var cfg = readConfig_(true);
  ingSheet_(true);
  migrateRecetteIngredients_();
  return { version: version_(), appVersion: APP_VERSION, user: who_(email), courses: rows('Courses', 10), recettes: rows('Recettes', 10), themes: cfg.themes, eventCats: cfg.eventCats,
    events: readEventsRaw_().map(publicEvent_), eventItems: readItemsRaw_(), mealTitles: readTitlesRaw_(), recetteIngs: readIngsRaw_() };
}
function setNb(row, nb) {
  checkUser_();
  nb = Math.max(0, Math.min(999, Math.round(Number(nb) || 0)));
  ss_().getSheetByName('Courses').getRange(row, 1).setValue(nb);
  return nb;
}
function setPanier(row, panier) {
  checkUser_();
  if (['Vide', 'Panier Auchan', 'Panier Leclerc'].indexOf(panier) === -1) throw new Error('Panier invalide');
  ss_().getSheetByName('Courses').getRange(row, 4).setValue(panier);
  return true;
}
function toggleRecette(row, value) {
  checkUser_();
  ss_().getSheetByName('Recettes').getRange(row, 1).setValue(value === true);
  return true;
}
function formatNewRow_(sh, row, nCols, validations) {
  if (row > 2) {
    sh.getRange(row - 1, 1, 1, nCols).copyTo(sh.getRange(row, 1, 1, nCols), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  }
  validations.forEach(function(v) { sh.getRange(row, v.col).setDataValidation(v.rule); });
}
function checkbox_() { return SpreadsheetApp.newDataValidation().requireCheckbox().build(); }
function list_(vals) { return SpreadsheetApp.newDataValidation().requireValueInList(vals, true).setAllowInvalid(false).build(); }
function addCourse(item) {
  var email = checkUser_();
  if (!item || !item.article) throw new Error('Nom de l’article manquant');
  var sh = ss_().getSheetByName('Courses');
  var row = sh.getLastRow() + 1;
  var who = item.ajoutePar || (email === 'marjoriechapuy@gmail.com' ? 'Marjorie' : email === 'bueno.milo@gmail.com' ? 'Milo' : email === 'mathis.bueno@gmail.com' ? 'Mathis' : 'Ludovic');
  // Colonne 7 (Recette liée) : ne plus l'écrire (refonte recettes, issue 43).
  sh.getRange(row, 1, 1, 6).setValues([[Math.max(0, Math.round(Number(item.nb) || 0)), item.article, item.quantite || '', item.panier || 'Vide',
    validRayon_(item.theme), item.frequence || 'Non définie']]);
  sh.getRange(row, 8, 1, 2).setValues([[item.notes || '', who]]);
  formatNewRow_(sh, row, 9, [
    { col: 4, rule: list_(['Vide', 'Panier Auchan', 'Panier Leclerc']) },
    { col: 5, rule: list_(themes_()) },
    { col: 6, rule: list_(['Non définie', 'Récurrent', 'Rare']) }
  ]);
  return row;
}
function addRecette(item) {
  var email = checkUser_();
  if (!item || !item.recette) throw new Error('Nom de la recette manquant');
  var sh = ss_().getSheetByName('Recettes');
  var row = sh.getLastRow() + 1;
  var who = email === 'marjoriechapuy@gmail.com' ? 'Marjorie' : email === 'bueno.milo@gmail.com' ? 'Milo' : email === 'mathis.bueno@gmail.com' ? 'Mathis' : 'Ludovic';
  sh.getRange(row, 1, 1, 10).setValues([[item.aAcheter === true, item.recette, item.categorie || 'Plat', 'Idée',
    item.jour || '', item.occasion || '', item.portions || '', item.ingredients || '', item.etapes || '', who]]);
  formatNewRow_(sh, row, 10, [
    { col: 1, rule: checkbox_() },
    { col: 3, rule: list_(['Apéro', 'Entrée', 'Plat', 'Dessert', 'Boisson']) },
    { col: 4, rule: list_(['Idée', 'Dans le panier']) }
  ]);
  sh.getRange(row, 8, 1, 2).setWrap(true).setVerticalAlignment('top');
  return row;
}
function updateCourse(row, item) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  if (!item || !item.article) throw new Error('Nom de l’article manquant');
  var sh = ss_().getSheetByName('Courses');
  var who = sh.getRange(row, 9).getValue();
  // Colonne 7 (Recette liée) : ne plus l'écrire (refonte recettes, issue 43).
  sh.getRange(row, 1, 1, 6).setValues([[Math.max(0, Math.round(Number(item.nb) || 0)), item.article, item.quantite || '', item.panier || 'Vide',
    validRayon_(item.theme), item.frequence || 'Non définie']]);
  sh.getRange(row, 8, 1, 2).setValues([[item.notes || '', who]]);
  formatNewRow_(sh, row, 9, [
    { col: 4, rule: list_(['Vide', 'Panier Auchan', 'Panier Leclerc']) },
    { col: 5, rule: list_(themes_()) },
    { col: 6, rule: list_(['Non définie', 'Récurrent', 'Rare']) }
  ]);
  return row;
}
function updateRecette(row, item) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  if (!item || !item.recette) throw new Error('Nom de la recette manquant');
  var sh = ss_().getSheetByName('Recettes');
  var who = sh.getRange(row, 10).getValue();
  sh.getRange(row, 1, 1, 10).setValues([[item.aAcheter === true, item.recette, item.categorie || 'Plat',
    item.statut || 'Idée', item.jour || '', item.occasion || '', item.portions || '',
    item.ingredients || '', item.etapes || '', who]]);
  formatNewRow_(sh, row, 10, [
    { col: 1, rule: checkbox_() },
    { col: 3, rule: list_(['Apéro', 'Entrée', 'Plat', 'Dessert', 'Boisson']) },
    { col: 4, rule: list_(['Idée', 'Dans le panier']) }
  ]);
  sh.getRange(row, 8, 1, 2).setWrap(true).setVerticalAlignment('top');
  return row;
}
function deleteCourse(row) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  ss_().getSheetByName('Courses').deleteRow(row);
  return row;
}
function deleteRecette(row) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  return withLock_(function() {
    var ish = ingSheet_(false);
    if (ish) {
      readIngsRaw_().filter(function(i) { return i.recetteRow === row; })
        .sort(function(a, b) { return b.row - a.row; })
        .forEach(function(i) { ish.deleteRow(i.row); });
    }
    ss_().getSheetByName('Recettes').deleteRow(row);
    return row;
  });
}
function setRecettePortions(row, n) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  n = Math.max(1, Math.min(99, Math.round(Number(n) || 1)));
  ss_().getSheetByName('Recettes').getRange(row, 7).setValue(n);
  return n;
}

// ---------- Ingrédients structurés des recettes (issue 43) ----------
// Onglet « Ingrédients recettes » : une ligne par ingrédient, propre à sa recette.
// Colonnes : 1 Recette (ligne classeur), 2 Nom, 3 Quantité par personne, 4 Unité,
// 5 Rayon, 6 Mode (suivi/ajusté), 7 Quantité ajustée (totale, si ajusté).
var ING_SHEET = 'Ingrédients recettes';
var ING_UNITS = ['g','kg','cl','ml','l','pièce','gousse','lamelle','bouteille','bocal','botte','pincée','c.c.','c.s.','noisette','laitue','pain',''];
function ingSheet_(create) {
  var ss = ss_();
  var sh = ss.getSheetByName(ING_SHEET);
  if (!sh && create) {
    sh = ss.insertSheet(ING_SHEET);
    sh.getRange(1, 1, 1, 7).setValues([['Recette (ligne)', 'Nom', 'Quantité par personne', 'Unité', 'Rayon', 'Mode', 'Quantité ajustée']]);
    sh.setFrozenRows(1);
  }
  return sh;
}
function readIngsRaw_() {
  var sh = ingSheet_(false);
  if (!sh || sh.getMaxRows() < 2) return [];
  var vals = sh.getRange(2, 1, sh.getMaxRows() - 1, 7).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    if (!vals[i][0] || !vals[i][1]) continue;
    out.push({ row: i + 2, recetteRow: Number(vals[i][0]), name: String(vals[i][1]),
      base: Number(vals[i][2]) || 0, unit: String(vals[i][3] || ''), rayon: validRayon_(vals[i][4]),
      mode: vals[i][5] === 'ajusté' ? 'ajusté' : 'suivi', adj: Number(vals[i][6]) || 0 });
  }
  return out;
}
function formatIngRow_(sh, row) {
  sh.getRange(row, 5).setDataValidation(list_(themes_()));
  sh.getRange(row, 6).setDataValidation(list_(['suivi', 'ajusté']));
  sh.getRange(row, 4).setDataValidation(list_(ING_UNITS));
}
function appendIng_(recetteRow, name, base, unit, rayon) {
  var sh = ingSheet_(true);
  var row = nextRow_(sh);
  sh.getRange(row, 1, 1, 7).setValues([[recetteRow, name, base, unit, validRayon_(rayon), 'suivi', '']]);
  formatIngRow_(sh, row);
  return row;
}
function addRecetteIngredient(recetteRow, ing) {
  checkUser_();
  recetteRow = Number(recetteRow) || 0;
  if (!recetteRow || recetteRow < 2) throw new Error('Recette invalide');
  var rec = ss_().getSheetByName('Recettes').getRange(recetteRow, 2).getValue();
  if (!rec) throw new Error('Recette introuvable');
  ing = ing || {};
  var name = String(ing.name || '').trim();
  if (!name) throw new Error('Nom de l’ingrédient manquant');
  var base = Number(ing.base) || 0;
  if (!(base > 0)) throw new Error('Quantité par personne invalide');
  var unit = ING_UNITS.indexOf(String(ing.unit || '')) > -1 ? String(ing.unit || '') : '';
  return withLock_(function() {
    var row = appendIng_(recetteRow, name, base, unit, ing.rayon);
    return { row: row, recetteRow: recetteRow, name: name, base: base, unit: unit,
      rayon: validRayon_(ing.rayon), mode: 'suivi', adj: 0 };
  });
}
function updateRecetteIngredient(row, fields) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  fields = fields || {};
  return withLock_(function() {
    var sh = ingSheet_(true);
    var vals = sh.getRange(row, 1, 1, 7).getValues()[0];
    if (!vals[0] || !vals[1]) throw new Error('Ingrédient introuvable');
    if (fields.name !== undefined) { var nm = String(fields.name || '').trim(); if (!nm) throw new Error('Nom de l’ingrédient manquant'); vals[1] = nm; }
    if (fields.base !== undefined) { var b = Number(fields.base) || 0; if (!(b > 0)) throw new Error('Quantité par personne invalide'); vals[2] = b; }
    if (fields.unit !== undefined) vals[3] = ING_UNITS.indexOf(String(fields.unit || '')) > -1 ? String(fields.unit || '') : vals[3];
    if (fields.rayon !== undefined) vals[4] = validRayon_(fields.rayon);
    if (fields.mode !== undefined) vals[5] = fields.mode === 'ajusté' ? 'ajusté' : 'suivi';
    if (fields.adj !== undefined) vals[6] = Math.max(0, Number(fields.adj) || 0);
    if (vals[5] === 'suivi') vals[6] = '';
    sh.getRange(row, 1, 1, 7).setValues([vals]);
    formatIngRow_(sh, row);
    return { row: row, recetteRow: Number(vals[0]), name: String(vals[1]), base: Number(vals[2]) || 0,
      unit: String(vals[3] || ''), rayon: vals[4], mode: vals[5], adj: Number(vals[6]) || 0 };
  });
}
function deleteRecetteIngredient(row) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  return withLock_(function() { ingSheet_(true).deleteRow(row); return true; });
}
// Migration unique (idempotente) : convertit le texte libre des ingrédients
// (Recettes col. 8) en lignes structurées, recette par recette, seulement si la
// recette n'a encore aucun ingrédient structuré. Le texte d'origine n'est jamais
// touché ici : c'est la relecture qui décide de l'effacer ou non.
function parsePortions_(v) {
  var m = String(v == null ? '' : v).match(/\d+/);
  return m ? Math.max(1, parseInt(m[0], 10)) : 0;
}
function parseQtyToken_(txt) {
  // Renvoie {qty, unit, rest} ou null. Gère 1/2, 2,5, kg->g, l->cl.
  var m = String(txt || '').trim().match(/^(\d+)\s*\/\s*(\d+)|^(\d+(?:[.,]\d+)?)/);
  if (!m) return null;
  var qty = m[1] !== undefined ? (Number(m[1]) / Number(m[2])) : Number(String(m[3]).replace(',', '.'));
  var rest = String(txt).trim().slice(m[0].length).trim();
  var unit = '';
  var adjectives = ['grand', 'grande', 'gros', 'grosse', 'petit', 'petite'];
  var words = rest.split(/\s+/);
  var w0 = (words[0] || '').replace(/[,;]$/, '').toLowerCase();
  if (w0 === 'kg') { qty *= 1000; unit = 'g'; words.shift(); }
  else if (w0 === 'g' || w0 === 'mg') { unit = 'g'; if (w0 === 'mg') qty /= 1000; words.shift(); }
  else if (w0 === 'l') { qty *= 100; unit = 'cl'; words.shift(); }
  else if (w0 === 'cl' || w0 === 'ml') { unit = w0; words.shift(); }
  else if (w0) {
    var cand = w0.replace(/s$/, '');
    if (adjectives.indexOf(w0) > -1) {
      var w1 = (words[1] || '').replace(/[,;]$/, '').toLowerCase().replace(/s$/, '');
      unit = ['bocal', 'pain', 'botte', 'gousse'].indexOf(w1) > -1 ? w1 : 'pièce';
      words.splice(0, unit === 'pièce' ? 1 : 2);
    } else if (['bouteille', 'bocal', 'botte', 'gousse', 'lamelle', 'pincée', 'laitue', 'noisette', 'pièce'].indexOf(cand) > -1) {
      unit = cand; words.shift();
    } else if (w0 === 'cuillères' || w0 === 'cuillère') {
      words.shift();
      if ((words[0] || '') === 'à') words.shift();
      if ((words[0] || '') === 'café') { unit = 'c.c.'; words.shift(); }
      else { unit = 'c.s.'; if ((words[0] || '') === 'soupe') words.shift(); }
    } else unit = 'pièce';
  } else unit = 'pièce';
  return { qty: qty, unit: unit, rest: words.join(' ') };
}
function catalogueRayons_() {
  var sh = ss_().getSheetByName('Courses');
  var map = {};
  if (sh && sh.getMaxRows() > 1) {
    sh.getRange(2, 2, sh.getMaxRows() - 1, 4).getValues().forEach(function(r) {
      if (r[0]) map[norm_(r[0])] = validRayon_(r[3]);
    });
  }
  return map;
}
function guessRayon_(name, catalogue) {
  var n = norm_(name);
  if (catalogue[n]) return catalogue[n];
  var keys = Object.keys(catalogue);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] && (n.indexOf(keys[i]) > -1 || keys[i].indexOf(n) > -1)) return catalogue[keys[i]];
  }
  if (/pommes? de terre|champignon|salade|endive|betterave|citron|ciboulette|ail|échalote/.test(n)) return 'Fruits et légumes';
  if (/lait|crème|beurre|fromage|yaourt|œuf|oeuf/.test(n)) return 'Crèmerie et œufs';
  if (/vin/.test(n)) return 'Boissons';
  if (/pain|baguette/.test(n)) return 'Boulangerie';
  if (/poulet|jambon|viande|saucisson/.test(n)) return 'Viandes et poissons';
  if (/huile|bouillon|muscade|tagliatelle|pâtes/.test(n)) return 'Épicerie salée';
  return 'Autre';
}
function parseIngredientLine_(line, portions, catalogue) {
  var txt = String(line || '').replace(/^[-•]\s*/, '').trim();
  if (!txt) return null;
  var idx = txt.indexOf(' : ');
  if (idx < 0) idx = txt.indexOf(': ');
  if (idx < 0) return null;
  var name = txt.slice(0, idx).trim();
  var q = parseQtyToken_(txt.slice(idx + 2));
  if (!name || !q || !(q.qty > 0)) return null;
  return { name: name, base: Math.round(q.qty / portions * 1000) / 1000, unit: q.unit,
    rayon: guessRayon_(name, catalogue) };
}
function migrateRecetteIngredients_() {
  var sh = ingSheet_(true);
  var existing = {};
  readIngsRaw_().forEach(function(i) { existing[i.recetteRow] = true; });
  var rsh = ss_().getSheetByName('Recettes');
  var last = rsh.getLastRow();
  if (last < 2) return { migrated: 0 };
  var vals = rsh.getRange(2, 1, last - 1, 10).getValues();
  var catalogue = catalogueRayons_();
  var migrated = 0;
  for (var i = 0; i < vals.length; i++) {
    var row = i + 2;
    if (!vals[i][1] || existing[row]) continue;
    var portions = parsePortions_(vals[i][6]) || 4;
    var lines = String(vals[i][7] || '').split('\n');
    var parsed = [];
    var ok = true;
    lines.forEach(function(line) {
      if (!String(line).trim()) return;
      var p = parseIngredientLine_(line, portions, catalogue);
      if (p) parsed.push(p); else ok = false;
    });
    parsed.forEach(function(p) { appendIng_(row, p.name, p.base, p.unit, p.rayon); migrated++; });
    if (parsed.length) existing[row] = true;
  }
  return { migrated: migrated };
}

// ---------- Événements (issues 6 et 7) ----------
var GUEST_URL = 'https://script.google.com/macros/s/AKfycbzMrAToI7BeU6Pw9vemOXsn3UtJYa8Fcg8dsNpVhd2YGAI8HFgO_xcVufSaUA_ZAz9i/exec'; // Déploiement invité dédié du même projet (issue 44) : créé pendant que le manifeste déclarait USER_DEPLOYING / ANYONE_ANONYMOUS, il garde cette configuration propre (exécution propriétaire, accès anonyme, seul le code d'événement fait foi).
function who_(email) {
  return email === 'marjoriechapuy@gmail.com' ? 'Marjorie' : email === 'bueno.milo@gmail.com' ? 'Milo' :
    email === 'mathis.bueno@gmail.com' ? 'Mathis' : 'Ludovic';
}
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function eventsSheet_() { return ss_().getSheetByName('Événements'); }
function itemsSheet_() { return ss_().getSheetByName('Articles événements'); }
function titlesSheet_() { return ss_().getSheetByName('Titres repas'); }
function validSlot_(slot) { return MEALS.concat(eventCats_()).indexOf(slot) > -1 ? slot : 'À classer'; }
var PARTS = ['Entrée', 'Plat', 'Dessert'];
function validPart_(p) { return PARTS.indexOf(p) > -1 ? p : ''; }
function validDay_(day) { return /^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? String(day) : ''; }
function fmtDay_(v) { return v instanceof Date ? Utilities.formatDate(v, 'Europe/Paris', 'yyyy-MM-dd') : validDay_(v); }
function norm_(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function validRayon_(r) { return themes_().indexOf(r) > -1 ? r : 'Autre'; }
function fmtDate_(v) {
  return v instanceof Date ? Utilities.formatDate(v, 'Europe/Paris', 'yyyy-MM-dd HH:mm') : (v || '');
}
// Les validations case à cocher remplissent les lignes vides en FALSE :
// on cherche la dernière ligne réelle en lisant les colonnes d'identification.
function nextRow_(sh) {
  var max = sh.getMaxRows();
  var vals = sh.getRange(1, 1, max, 2).getValues();
  var last = 1;
  for (var i = 1; i < vals.length; i++) {
    if (vals[i][0] !== '' && vals[i][0] !== null) last = i + 1;
  }
  return last + 1;
}
function readEventsRaw_() {
  var sh = eventsSheet_();
  var vals = sh.getRange(2, 1, sh.getMaxRows() - 1, 9).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    if (!vals[i][0]) continue;
    out.push({ row: i + 2, id: String(vals[i][0]), name: vals[i][1], created: vals[i][2],
      createdBy: vals[i][3], codeHash: vals[i][4] || '', expiration: vals[i][5],
      partageActif: vals[i][6] === true, dateDebut: fmtDay_(vals[i][7]), dateFin: fmtDay_(vals[i][8]) });
  }
  return out;
}
function publicEvent_(e) {
  // Ne jamais exposer le code haché.
  return { row: e.row, id: e.id, name: e.name, created: fmtDate_(e.created),
    createdBy: e.createdBy, partageActif: e.partageActif, expiration: fmtDate_(e.expiration),
    dateDebut: e.dateDebut || '', dateFin: e.dateFin || '' };
}
function readItemsRaw_() {
  var sh = itemsSheet_();
  var vals = sh.getRange(2, 1, sh.getMaxRows() - 1, 12).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    if (!vals[i][0] || !vals[i][1]) continue;
    out.push({ row: i + 2, eventId: String(vals[i][0]), name: vals[i][1], rayon: vals[i][2],
      quantite: Number(vals[i][3]) || 1, achete: vals[i][4] === true,
      ajoutePar: vals[i][5], modifiePar: vals[i][6], jour: fmtDay_(vals[i][7]),
      repas: validSlot_(vals[i][8]), image: vals[i][9] || '',
      partie: validPart_(vals[i][10]), commentaire: vals[i][11] || '' });
  }
  return out;
}
function readTitlesRaw_() {
  var sh = titlesSheet_();
  if (!sh) return [];
  var vals = sh.getRange(2, 1, sh.getMaxRows() - 1, 6).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    if (!vals[i][0] || (!vals[i][3] && !vals[i][5])) continue;
    out.push({ row: i + 2, eventId: String(vals[i][0]), jour: fmtDay_(vals[i][1]),
      repas: vals[i][2], titre: vals[i][3] || '', partie: validPart_(vals[i][4]) || 'Plat',
      preparation: vals[i][5] || '' });
  }
  return out;
}
function formatEventRow_(sh, row) {
  sh.getRange(row, 7).setDataValidation(checkbox_());
  sh.getRange(row, 3).setNumberFormat('dd/mm/yyyy hh:mm');
  sh.getRange(row, 6).setNumberFormat('dd/mm/yyyy hh:mm');
  sh.getRange(row, 8, 1, 2).setDataValidation(null).setNumberFormat('dd/mm/yyyy');
}
function formatItemRow_(sh, row) {
  sh.getRange(row, 3).setDataValidation(list_(themes_()));
  sh.getRange(row, 5).setDataValidation(checkbox_());
  sh.getRange(row, 9).setDataValidation(list_(MEALS.concat(eventCats_())));
  sh.getRange(row, 8).setDataValidation(null).setNumberFormat('dd/mm/yyyy');
  sh.getRange(row, 10).setDataValidation(null);
}
function findEvent_(id) {
  var evs = readEventsRaw_();
  for (var i = 0; i < evs.length; i++) if (evs[i].id === String(id)) return evs[i];
  throw new Error('Événement introuvable');
}
function appendItem_(eventId, name, rayon, quantite, achete, ajoutePar, modifiePar, jour, repas, image, partie, commentaire) {
  var sh = itemsSheet_();
  if (sh.getRange(1, 11).getValue() === '') sh.getRange(1, 11, 1, 2).setValues([['Partie', 'Commentaire']]);
  var row = nextRow_(sh);
  repas = validSlot_(repas);
  sh.getRange(row, 1, 1, 12).setValues([[eventId, name, validRayon_(rayon),
    Math.max(1, Math.round(Number(quantite) || 1)), achete === true, ajoutePar || '', modifiePar || '',
    MEALS.indexOf(repas) > -1 ? validDay_(jour) : '', repas, image || '',
    MEALS.indexOf(repas) > -1 ? (validPart_(partie) || 'Plat') : '', String(commentaire || '')]]);
  formatItemRow_(sh, row);
  return row;
}
function itemExists_(items, eventId, name, rayon, jour, repas, partie) {
  for (var i = 0; i < items.length; i++) {
    if (items[i].eventId === String(eventId) && norm_(items[i].name) === norm_(name) &&
        items[i].rayon === validRayon_(rayon) &&
        (repas === undefined || (items[i].repas === validSlot_(repas) &&
          (items[i].jour || '') === (MEALS.indexOf(validSlot_(repas)) > -1 ? validDay_(jour) : '') &&
          (partie === undefined || MEALS.indexOf(validSlot_(repas)) < 0 ||
            (items[i].partie || 'Plat') === (validPart_(partie) || 'Plat'))))) return true;
  }
  return false;
}
function createEvent(name) {
  var email = checkUser_();
  name = String(name || '').trim();
  if (!name) throw new Error('Nom de l’événement manquant');
  return withLock_(function() {
    var sh = eventsSheet_();
    var row = nextRow_(sh);
    var id = Utilities.getUuid();
    sh.getRange(row, 1, 1, 9).setValues([[id, name, new Date(), who_(email), '', '', false, '', '']]);
    formatEventRow_(sh, row);
    return publicEvent_(findEvent_(id));
  });
}
function renameEvent(id, name) {
  checkUser_();
  name = String(name || '').trim();
  if (!name) throw new Error('Nom de l’événement manquant');
  return withLock_(function() {
    var e = findEvent_(id);
    eventsSheet_().getRange(e.row, 2).setValue(name);
    return true;
  });
}
function duplicateEvent(id) {
  var email = checkUser_();
  return withLock_(function() {
    var src = findEvent_(id);
    var sh = eventsSheet_();
    var row = nextRow_(sh);
    var newId = Utilities.getUuid();
    sh.getRange(row, 1, 1, 9).setValues([[newId, src.name + ' (copie)', new Date(), who_(email), '', '', false, src.dateDebut || '', src.dateFin || '']]);
    formatEventRow_(sh, row);
    var items = readItemsRaw_();
    items.forEach(function(it) {
      if (it.eventId === src.id) {
        appendItem_(newId, it.name, it.rayon, it.quantite, false, who_(email), '', it.jour, it.repas, it.image, it.partie, it.commentaire);
      }
    });
    readTitlesRaw_().forEach(function(t) {
      if (t.eventId !== src.id) return;
      var tsh = titlesSheet_(); var trow = nextRow_(tsh);
      tsh.getRange(trow, 1, 1, 6).setValues([[newId, t.jour, t.repas, t.titre, t.partie, t.preparation]]);
    });
    return publicEvent_(findEvent_(newId));
  });
}
function setEventDates(id, debut, fin) {
  checkUser_();
  debut = validDay_(debut); fin = validDay_(fin);
  if ((debut && !fin) || (!debut && fin)) throw new Error('Dates début et fin à renseigner ensemble');
  if (debut && fin < debut) throw new Error('Date de fin avant la date de début');
  return withLock_(function() {
    var e = findEvent_(id);
    eventsSheet_().getRange(e.row, 8, 1, 2).setValues([[debut, fin]]);
    formatEventRow_(eventsSheet_(), e.row);
    var ish = itemsSheet_();
    readItemsRaw_().forEach(function(it) {
      if (it.eventId !== e.id || MEALS.indexOf(it.repas) < 0) return;
      if (!debut || !it.jour || it.jour < debut || it.jour > fin) {
        ish.getRange(it.row, 8, 1, 2).setValues([['', 'À classer']]);
        formatItemRow_(ish, it.row);
      }
    });
    return publicEvent_(findEvent_(id));
  });
}
function setMealTitle_(e, jour, repas, titre, partie, preparation) {
  jour = validDay_(jour); titre = String(titre || '').trim();
  partie = validPart_(partie) || 'Plat'; preparation = String(preparation || '');
  if (!jour || MEALS.indexOf(repas) < 0) throw new Error('Jour ou repas invalide');
  if (!e.dateDebut || jour < e.dateDebut || jour > e.dateFin) throw new Error('Repas hors des dates de l’événement');
  return withLock_(function() {
    var tsh = titlesSheet_();
    if (tsh.getRange(1, 5).getValue() === '') tsh.getRange(1, 5, 1, 2).setValues([['Partie', 'Préparation']]);
    var found = readTitlesRaw_().filter(function(t) {
      return t.eventId === e.id && t.jour === jour && t.repas === repas && t.partie === partie; })[0];
    if (!titre && !preparation) { if (found) tsh.deleteRow(found.row); return true; }
    if (found) tsh.getRange(found.row, 4, 1, 3).setValues([[titre, partie, preparation]]);
    else {
      var row = nextRow_(tsh);
      tsh.getRange(row, 1, 1, 6).setValues([[e.id, jour, repas, titre, partie, preparation]]);
      tsh.getRange(row, 3).setDataValidation(list_(MEALS));
      tsh.getRange(row, 2).setNumberFormat('dd/mm/yyyy');
    }
    return true;
  });
}
function setMealTitle(eventId, jour, repas, titre, partie, preparation) {
  checkUser_();
  return setMealTitle_(findEvent_(eventId), jour, repas, titre, partie, preparation);
}
function validMealSlot_(e, jour, repas) {
  jour = validDay_(jour);
  if (!jour || MEALS.indexOf(repas) < 0) throw new Error('Jour ou repas invalide');
  if (!e.dateDebut || jour < e.dateDebut || jour > e.dateFin) throw new Error('Repas hors des dates de l’événement');
  return { jour: jour, repas: repas };
}
function swapMeals_(e, aJour, aRepas, bJour, bRepas, auteur) {
  var a = validMealSlot_(e, aJour, aRepas), b = validMealSlot_(e, bJour, bRepas);
  if (a.jour === b.jour && a.repas === b.repas) throw new Error('Choisis un autre repas');
  var ish = itemsSheet_();
  readItemsRaw_().forEach(function(it) {
    if (it.eventId !== e.id) return;
    var dest = null;
    if (it.jour === a.jour && it.repas === a.repas) dest = b;
    else if (it.jour === b.jour && it.repas === b.repas) dest = a;
    if (!dest) return;
    ish.getRange(it.row, 8, 1, 2).setValues([[dest.jour, dest.repas]]);
    ish.getRange(it.row, 7).setValue(auteur);
    formatItemRow_(ish, it.row);
  });
  var titles = readTitlesRaw_().filter(function(t) { return t.eventId === e.id; });
  var tsh = titlesSheet_();
  titles.forEach(function(t) {
    if (t.jour === a.jour && t.repas === a.repas) tsh.getRange(t.row, 2, 1, 2).setValues([[b.jour, b.repas]]);
    else if (t.jour === b.jour && t.repas === b.repas) tsh.getRange(t.row, 2, 1, 2).setValues([[a.jour, a.repas]]);
  });
  return true;
}
function clearMeal_(e, jour, repas) {
  var slot = validMealSlot_(e, jour, repas);
  var rows = readItemsRaw_().filter(function(it) {
    return it.eventId === e.id && it.jour === slot.jour && it.repas === slot.repas;
  }).sort(function(x, y) { return y.row - x.row; });
  var ish = itemsSheet_();
  rows.forEach(function(it) { ish.deleteRow(it.row); });
  return { deleted: rows.length };
}
function swapMeals(eventId, aJour, aRepas, bJour, bRepas) {
  var email = checkUser_();
  return withLock_(function() {
    return swapMeals_(findEvent_(eventId), aJour, aRepas, bJour, bRepas, who_(email));
  });
}
function clearMeal(eventId, jour, repas) {
  checkUser_();
  return withLock_(function() { return clearMeal_(findEvent_(eventId), jour, repas); });
}
function moveMealItems_(e, aJour, aRepas, bJour, bRepas, auteur) {
  var a = validMealSlot_(e, aJour, aRepas), b = validMealSlot_(e, bJour, bRepas);
  if (a.jour === b.jour && a.repas === b.repas) throw new Error('Choisis un autre repas');
  var ish = itemsSheet_(), n = 0;
  readItemsRaw_().forEach(function(it) {
    if (it.eventId !== e.id) return;
    if (it.jour !== a.jour || it.repas !== a.repas) return;
    ish.getRange(it.row, 8, 1, 2).setValues([[b.jour, b.repas]]);
    ish.getRange(it.row, 7).setValue(auteur);
    formatItemRow_(ish, it.row);
    n++;
  });
  return { moved: n };
}
function moveMealItems(eventId, aJour, aRepas, bJour, bRepas) {
  var email = checkUser_();
  return withLock_(function() {
    return moveMealItems_(findEvent_(eventId), aJour, aRepas, bJour, bRepas, who_(email));
  });
}
function deleteEvent(id) {
  checkUser_();
  return withLock_(function() {
    var e = findEvent_(id);
    var items = readItemsRaw_().filter(function(it) { return it.eventId === e.id; })
      .sort(function(a, b) { return b.row - a.row; });
    var ish = itemsSheet_();
    items.forEach(function(it) { ish.deleteRow(it.row); });
    readTitlesRaw_().filter(function(t) { return t.eventId === e.id; })
      .sort(function(a, b) { return b.row - a.row; })
      .forEach(function(t) { titlesSheet_().deleteRow(t.row); });
    eventsSheet_().deleteRow(e.row);
    return true;
  });
}
function addEventItem(eventId, name, rayon, jour, repas, partie) {
  var email = checkUser_();
  name = String(name || '').trim();
  if (!name) throw new Error('Nom de l’article manquant');
  return withLock_(function() {
    var e = findEvent_(eventId);
    if (itemExists_(readItemsRaw_(), e.id, name, rayon, jour, repas, partie)) return { added: false };
    var row = appendItem_(e.id, name, rayon, 1, false, who_(email), '', jour, repas, '', partie, '');
    return { added: true, row: row };
  });
}
function updateEventItemFields_(row, fields, auteur) {
  if (!row || row < 2) throw new Error('Ligne invalide');
  var sh = itemsSheet_();
  var vals = sh.getRange(row, 1, 1, 12).getValues()[0];
  if (!vals[0] || !vals[1]) throw new Error('Article introuvable');
  if (fields.name !== undefined) {
    var n = String(fields.name || '').trim();
    if (!n) throw new Error('Nom de l’article manquant');
    vals[1] = n;
  }
  if (fields.rayon !== undefined) vals[2] = validRayon_(fields.rayon);
  if (fields.quantite !== undefined) vals[3] = Math.max(1, Math.round(Number(fields.quantite) || 1));
  if (fields.achete !== undefined) vals[4] = fields.achete === true;
  if (fields.repas !== undefined) vals[8] = validSlot_(fields.repas);
  if (fields.jour !== undefined) vals[7] = validDay_(fields.jour);
  if (MEALS.indexOf(vals[8]) < 0) vals[7] = '';
  if (fields.image !== undefined) vals[9] = fields.image || '';
  if (fields.partie !== undefined) vals[10] = MEALS.indexOf(vals[8]) > -1 ? (validPart_(fields.partie) || 'Plat') : '';
  if (fields.commentaire !== undefined) vals[11] = String(fields.commentaire || '');
  vals[6] = auteur;
  sh.getRange(row, 1, 1, 12).setValues([vals]);
  formatItemRow_(sh, row);
  return { row: row, eventId: String(vals[0]) };
}
function updateEventItem(row, fields) {
  var email = checkUser_();
  return withLock_(function() { return updateEventItemFields_(row, fields || {}, who_(email)); });
}
function deleteEventItem(row) {
  checkUser_();
  if (!row || row < 2) throw new Error('Ligne invalide');
  return withLock_(function() { itemsSheet_().deleteRow(row); return true; });
}
function copyCoursesToEvent(courseRows, eventId) {
  var email = checkUser_();
  return withLock_(function() {
    var e = findEvent_(eventId);
    var sh = ss_().getSheetByName('Courses');
    var items = readItemsRaw_();
    var added = 0;
    (courseRows || []).forEach(function(r) {
      if (!r || r < 2) return;
      var vals = sh.getRange(r, 1, 1, 10).getValues()[0];
      var name = String(vals[1] || '').trim();
      if (!name) return;
      var rayon = validRayon_(vals[4]);
      if (itemExists_(items, e.id, name, rayon, '', 'À classer')) return;
      appendItem_(e.id, name, rayon, 1, false, who_(email), '', '', 'À classer', vals[9] || '');
      items.push({ eventId: e.id, name: name, rayon: rayon, jour: '', repas: 'À classer' });
      added++;
    });
    return { added: added, eventId: e.id };
  });
}
function copyEventItems(itemRows, destEventId) {
  var email = checkUser_();
  return withLock_(function() {
    var dest = findEvent_(destEventId);
    var items = readItemsRaw_();
    var byRow = {};
    items.forEach(function(it) { byRow[it.row] = it; });
    var added = 0;
    (itemRows || []).forEach(function(r) {
      var it = byRow[r];
      if (!it || it.eventId === dest.id) return;
      if (itemExists_(items, dest.id, it.name, it.rayon, '', 'À classer')) return;
      appendItem_(dest.id, it.name, it.rayon, it.quantite, false, who_(email), '', '', 'À classer', it.image);
      items.push({ eventId: dest.id, name: it.name, rayon: it.rayon, jour: '', repas: 'À classer' });
      added++;
    });
    return { added: added, eventId: dest.id };
  });
}
function hashCode_(code, eventId) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    String(eventId) + ':' + String(code).trim().toUpperCase(), Utilities.Charset.UTF_8);
  return bytes.map(function(b) {
    var v = (b + 256) % 256;
    return (v < 16 ? '0' : '') + v.toString(16);
  }).join('');
}
function shareEvent(eventId) {
  checkUser_();
  return withLock_(function() {
    var e = findEvent_(eventId);
    var alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans I, L, O, 0, 1
    var seed = Utilities.getUuid().replace(/-/g, '');
    var code = '';
    for (var i = 0; i < 10; i++) {
      code += alphabet.charAt(parseInt(seed.substr(i * 3, 3), 16) % alphabet.length);
    }
    var expiration = new Date(Date.now() + 30 * 24 * 3600 * 1000);
    var sh = eventsSheet_();
    sh.getRange(e.row, 5).setValue(hashCode_(code, e.id));
    sh.getRange(e.row, 6).setValue(expiration);
    sh.getRange(e.row, 7).setValue(true);
    formatEventRow_(sh, e.row);
    return { code: code, expiration: fmtDate_(expiration),
      guestUrl: GUEST_URL ? GUEST_URL + '?mode=invite&code=' + code : '' };
  });
}
function revokeShare(eventId) {
  checkUser_();
  return withLock_(function() {
    var e = findEvent_(eventId);
    var sh = eventsSheet_();
    sh.getRange(e.row, 5).setValue('');
    sh.getRange(e.row, 6).setValue('');
    sh.getRange(e.row, 7).setValue(false);
    return true;
  });
}
// ---------- Invités (issue 7) : aucun checkUser_, code seul ----------
function guestFailKey_(code) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    'guest:' + String(code).trim().toUpperCase(), Utilities.Charset.UTF_8);
  return 'guestfail_' + bytes.map(function(b) {
    var v = (b + 256) % 256;
    return (v < 16 ? '0' : '') + v.toString(16);
  }).join('');
}
function resolveGuestEvent_(code) {
  code = String(code || '').trim().toUpperCase();
  if (!code) throw new Error('Code manquant');
  var props = PropertiesService.getScriptProperties();
  var key = guestFailKey_(code);
  var state = null;
  try { state = JSON.parse(props.getProperty(key) || 'null'); } catch (err) { state = null; }
  if (state && state.until && state.until > Date.now()) {
    throw new Error('Trop de tentatives, réessaie dans quelques minutes');
  }
  var evs = readEventsRaw_();
  for (var i = 0; i < evs.length; i++) {
    var e = evs[i];
    if (!e.partageActif || !e.codeHash) continue;
    if (e.expiration instanceof Date && e.expiration.getTime() < Date.now()) continue;
    if (hashCode_(code, e.id) === e.codeHash) {
      props.deleteProperty(key);
      return e;
    }
  }
  var n = (state && state.n ? state.n : 0) + 1;
  props.setProperty(key, JSON.stringify({ n: n, until: n >= 10 ? Date.now() + 10 * 60 * 1000 : 0 }));
  throw new Error('Code invalide ou expiré');
}
function requirePrenom_(prenom) {
  prenom = String(prenom || '').trim();
  if (!prenom) throw new Error('Prénom obligatoire');
  return prenom;
}
function guestData_(e) {
  return { version: version_(), appVersion: APP_VERSION, event: { id: e.id, name: e.name, expiration: fmtDate_(e.expiration),
      dateDebut: e.dateDebut || '', dateFin: e.dateFin || '' },
    items: readItemsRaw_().filter(function(it) { return it.eventId === e.id; }),
    mealTitles: readTitlesRaw_().filter(function(t) { return t.eventId === e.id; }),
    themes: themes_(), eventCats: eventCats_() };
}
function guestGet(code) {
  return guestData_(resolveGuestEvent_(code));
}
function guestAdd(code, prenom, name, rayon, jour, repas, partie) {
  prenom = requirePrenom_(prenom);
  name = String(name || '').trim();
  if (!name) throw new Error('Nom de l’article manquant');
  return withLock_(function() {
    var e = resolveGuestEvent_(code);
    repas = validSlot_(repas);
    if (MEALS.indexOf(repas) > -1 &&
        (!e.dateDebut || !validDay_(jour) || jour < e.dateDebut || jour > e.dateFin)) repas = 'À classer';
    if (!itemExists_(readItemsRaw_(), e.id, name, rayon, jour, repas, partie)) {
      appendItem_(e.id, name, rayon, 1, false, prenom, '', jour, repas, '', partie, '');
    }
    return guestData_(e);
  });
}
function guestItemRow_(e, row) {
  var items = readItemsRaw_();
  for (var i = 0; i < items.length; i++) {
    if (items[i].row === row && items[i].eventId === e.id) return items[i];
  }
  throw new Error('Article introuvable dans cet événement');
}
function guestUpdate(code, prenom, row, fields) {
  prenom = requirePrenom_(prenom);
  return withLock_(function() {
    var e = resolveGuestEvent_(code);
    guestItemRow_(e, row);
    updateEventItemFields_(row, fields || {}, prenom);
    return guestData_(e);
  });
}
function guestDelete(code, prenom, row) {
  requirePrenom_(prenom);
  return withLock_(function() {
    var e = resolveGuestEvent_(code);
    guestItemRow_(e, row);
    itemsSheet_().deleteRow(row);
    return guestData_(e);
  });
}

function guestSwapMeals(code, prenom, aJour, aRepas, bJour, bRepas) {
  prenom = requirePrenom_(prenom);
  return withLock_(function() {
    var e = resolveGuestEvent_(code);
    swapMeals_(e, aJour, aRepas, bJour, bRepas, prenom);
    return guestData_(e);
  });
}
function guestClearMeal(code, prenom, jour, repas) {
  requirePrenom_(prenom);
  return withLock_(function() {
    var e = resolveGuestEvent_(code);
    clearMeal_(e, jour, repas);
    return guestData_(e);
  });
}
function guestMoveMealItems(code, prenom, aJour, aRepas, bJour, bRepas) {
  prenom = requirePrenom_(prenom);
  return withLock_(function() {
    var e = resolveGuestEvent_(code);
    moveMealItems_(e, aJour, aRepas, bJour, bRepas, prenom);
    return guestData_(e);
  });
}

var IMAGES_FOLDER_ID = '1NrPlHRFtLiUD-14blcuWW_t1ywpI5Q1G';
function importImagesZip() {
  var folder = DriveApp.getFolderById(IMAGES_FOLDER_ID);
  var zip = DriveApp.getFileById('1_Dd-FZ-Uw1NL10RfVhoETlmvbo1xmgUE');
  var blobs = Utilities.unzip(zip.getBlob());
  var existing = {};
  var it = folder.getFiles();
  while (it.hasNext()) { var f = it.next(); existing[f.getName()] = f.getId(); }
  var out = {};
  blobs.forEach(function(b) {
    var name = b.getName();
    if (existing[name]) { out[name] = existing[name]; return; }
    out[name] = folder.createFile(b).getId();
  });
  return out;
}

function guestSetMealTitle(code, prenom, jour, repas, titre, partie, preparation) {
  requirePrenom_(prenom);
  var e = resolveGuestEvent_(code);
  setMealTitle_(e, jour, repas, titre, partie, preparation);
  return guestData_(e);
}
