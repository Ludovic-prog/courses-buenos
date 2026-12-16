var SPREADSHEET_ID = '1Gmq2ddui_F5o7zwIbrW2FoRI8p7ypDmB7sQumcl6jfk';
var ALLOWED = ['ludovicbueno@gmail.com', 'marjoriechapuy@gmail.com', 'bueno.milo@gmail.com', 'mathis.bueno@gmail.com'];
var THEMES = ['Fruits et légumes','Viandes et poissons','Crèmerie et œufs','Boulangerie','Épicerie salée','Épicerie sucrée','Boissons','Surgelés','Apéro','Hygiène et maison','Autre'];

function checkUser_() {
  var email = Session.getActiveUser().getEmail();
  if (!email || ALLOWED.indexOf(email.toLowerCase()) === -1) {
    throw new Error('Accès réservé à la famille Bueno (' + email + ').');
  }
  return email;
}
function ss_() { return SpreadsheetApp.openById(SPREADSHEET_ID); }
function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Courses — Famille Bueno')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
function getData() {
  checkUser_();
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
  return { courses: rows('Courses', 9), recettes: rows('Recettes', 10), themes: THEMES };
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
  sh.getRange(row, 1, 1, 9).setValues([[Math.max(0, Math.round(Number(item.nb) || 0)), item.article, item.quantite || '', item.panier || 'Vide',
    item.theme || 'Autre', item.frequence || 'Non définie', item.recette || '', item.notes || '', who]]);
  formatNewRow_(sh, row, 9, [
    { col: 4, rule: list_(['Vide', 'Panier Auchan', 'Panier Leclerc']) },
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
    { col: 3, rule: list_(['Entrée', 'Plat', 'Dessert', 'Boisson']) },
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
  sh.getRange(row, 1, 1, 9).setValues([[Math.max(0, Math.round(Number(item.nb) || 0)), item.article, item.quantite || '', item.panier || 'Vide',
    item.theme || 'Autre', item.frequence || 'Non définie', item.recette || '', item.notes || '', who]]);
  formatNewRow_(sh, row, 9, [
    { col: 4, rule: list_(['Vide', 'Panier Auchan', 'Panier Leclerc']) },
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
    { col: 3, rule: list_(['Entrée', 'Plat', 'Dessert', 'Boisson']) },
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
  ss_().getSheetByName('Recettes').deleteRow(row);
  return row;
}
