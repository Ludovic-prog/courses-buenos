(function () {
  var DATA = null;
  var CODE = '';
  var PRENOM = '';
  var editingId = null;
  var editingNameId = null;
  var deleteId = null;
  var _lastRenderAt = 0;
  var _delPress = null;
  var MEALS = ['Midi', 'Soir'];
  var EVENT_CATS = ['Petit déjeuner', 'Goûter', 'Dessert', 'Apéro', 'Boissons', 'Condiments', 'Hygiène', 'Divers', 'À classer'];
  var RAYON_ICONS = {
    'Fruits et légumes': '🥦', 'Viandes et poissons': '🍖', 'Crèmerie et œufs': '🧀',
    'Boulangerie': '🥖', 'Épicerie salée': '🥫', 'Épicerie sucrée': '🍪',
    'Boissons': '🥤', 'Surgelés': '🧊', 'Apéro': '🥨', 'Hygiène et maison': '🧴', 'Autre': '🛒'
  };
  var MEAL_ICONS = {
    'Midi': '☀️', 'Soir': '🌙', 'Petit déjeuner': '🥐', 'Goûter': '🍪', 'Dessert': '🍰',
    'Apéro': '🥨', 'Boissons': '🥤', 'Condiments': '🧂', 'Hygiène': '🧴', 'Divers': '📦', 'À classer': '📥'
  };
  var PARTS = ['Entrée', 'Plat', 'Dessert'];
  var PART_ICONS = { 'Entrée': '🥗', 'Plat': '🍽️', 'Dessert': '🍰' };
  var PART_SEG_IDS = { 'Entrée': 'sgEntree', 'Plat': 'sgPlat', 'Dessert': 'sgDessert' };
  var FILTERS_STORAGE_KEY = 'courses-buenos-invite-filters-open';
  function loadFiltersOpen() {
    try {
      var saved = localStorage.getItem(FILTERS_STORAGE_KEY);
      if (saved === '1') return true;
      if (saved === '0') return false;
    } catch (_) {}
    return typeof window !== 'undefined' && window.innerWidth >= 640;
  }
  var curDay = '', curMeal = 'À classer', filtersOpen = loadFiltersOpen(), curPart = 'Plat', editingPart = null, editItemPart = 'Plat';
  var _recapOpen = {}, _swapFrom = null, _clearSlot = null, _recapTouchX = null, _actionsSlot = null, _moveFrom = null, _findOpen = {};
  var _syncTimer = null, _syncBusy = false, _seenIds = null, _newKeys = {}, _msgTimer = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function jsStr(s) { return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }
  function hideMsg() {
    if (_msgTimer) { clearTimeout(_msgTimer); _msgTimer = null; }
    var el = $('msg');
    if (el) el.classList.remove('show');
  }
  function msg(t, opts) {
    var el = $('msg');
    if (!el) return;
    if (_msgTimer) { clearTimeout(_msgTimer); _msgTimer = null; }
    if (!t) {
      el.classList.remove('show');
      el.innerHTML = '';
      return;
    }
    var hasUndo = opts && typeof opts.onUndo === 'function';
    el.innerHTML = '<span class="msg-text">' + esc(t) + '</span>' + (hasUndo ? '<button type="button" class="msg-undo">' + esc(opts.undoLabel || 'Annuler') + '</button>' : '');
    if (hasUndo) {
      var btn = el.querySelector('.msg-undo');
      if (btn) {
        btn.addEventListener('click', function () {
          hideMsg();
          opts.onUndo();
        });
      }
    }
    el.classList.add('show');
    var duration = Number(opts && opts.duration) || (hasUndo ? 5000 : 3000);
    _msgTimer = setTimeout(hideMsg, duration);
  }
  function errorToast(t) { $('toastText').textContent = t; $('toast').style.display = 'block'; }
  function syncToast(t) {
    var el = $('syncToast'); el.textContent = t; el.style.display = 'block';
    setTimeout(function () { el.style.display = 'none'; }, 5000);
  }

  document.addEventListener('pointerdown', function (e) {
    var el = e.target;
    while (el && !(el.getAttribute && el.getAttribute('data-del'))) el = el.parentElement;
    _delPress = el ? { k: el.getAttribute('data-del'), t: Date.now() } : null;
  }, true);
  function deleteTapOk_() { return Date.now() - _lastRenderAt > 400; }
  function delPressOk_(k) { return deleteTapOk_() && !!_delPress && _delPress.k === String(k) && (Date.now() - _delPress.t) < 800; }

  async function api(method, url, body) {
    var res = await fetch(url, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.error || ('Erreur serveur (' + res.status + ')'));
    return data;
  }

  function urlCode() {
    try { return new URLSearchParams(window.location.search).get('code') || ''; } catch (e) { return ''; }
  }

  function updateOfflineBanner(isOffline) {
    var el = $('offlineBanner');
    if (el) el.style.display = isOffline ? 'block' : 'none';
  }

  function init() {
    var tb = $('toggleFilters');
    if (tb) tb.style.display = 'none';
    updateOfflineBanner(typeof navigator !== 'undefined' && navigator.onLine === false);
    window.addEventListener('offline', function () {
      updateOfflineBanner(true);
    });
    window.addEventListener('online', function () {
      updateOfflineBanner(false);
      var toastEl = $('toast');
      if (toastEl) toastEl.style.display = 'none';
      msg('Connexion rétablie — synchronisation en cours');
      if (CODE) checkSync();
    });
    $('prenom').value = localStorage.getItem('courses-buenos-prenom') || '';
    $('code').value = urlCode() || localStorage.getItem('courses-buenos-code') || '';
    if ($('prenom').value && $('code').value) enter();
  }

  async function enter() {
    PRENOM = $('prenom').value.trim();
    CODE = $('code').value.trim().toUpperCase();
    if (!PRENOM) { msg('Prénom obligatoire'); return; }
    if (!CODE) { msg('Code manquant'); return; }
    localStorage.setItem('courses-buenos-prenom', PRENOM);
    localStorage.setItem('courses-buenos-code', CODE);
    msg('');
    try {
      var d = await api('POST', '/api/guest/event', { code: CODE });
      onData(d, false);
    } catch (e) {
      msg('Erreur : ' + e.message);
    }
  }

  function applyConfig(d) {
    if (d && d.eventCats && d.eventCats.length) EVENT_CATS = d.eventCats.slice();
    if (EVENT_CATS.indexOf(curMeal) === -1 && MEALS.indexOf(curMeal) === -1) curMeal = 'À classer';
  }

  function onData(d, isSync) {
    if (isSync && _seenIds) {
      var news = (d.items || []).filter(function (it) { return !_seenIds[it.id] && it.ajoutePar !== PRENOM; });
      if (news.length) {
        _newKeys = {};
        news.forEach(function (it) { _newKeys[it.id] = true; });
        var n = news[0];
        syncToast(news.length === 1 ? ((n.ajoutePar ? n.ajoutePar + ' a' : 'Quelqu’un a') + ' ajouté « ' + n.name + ' »') : news.length + ' nouveaux articles ajoutés');
        setTimeout(function () { _newKeys = {}; render(); }, 6000);
      }
    }
    _seenIds = {};
    (d.items || []).forEach(function (it) { _seenIds[it.id] = true; });
    applyConfig(d);
    DATA = d;
    $('gate').style.display = 'none';
    $('main').style.display = '';
    var tb = $('toggleFilters');
    if (tb) tb.style.display = '';
    $('title').textContent = d.event.name;
    $('hello').textContent = 'Bonjour ' + PRENOM + ' ! Tu peux ajouter, cocher, ajuster et supprimer les articles de cette liste.';
    var qr = $('qRayon'), qrv = qr.value;
    qr.innerHTML = d.themes.map(function (t) {
      return '<option value="' + esc(t) + '">' + (RAYON_ICONS[t] || '') + ' ' + esc(t) + '</option>';
    }).join('');
    if (qrv && d.themes.indexOf(qrv) > -1) qr.value = qrv;
    render();
    startSync();
  }

  function startSync() {
    if (_syncTimer) return;
    _syncTimer = setInterval(checkSync, 10000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') checkSync();
    });
    window.addEventListener('focus', checkSync);
  }

  async function checkSync() {
    if (_syncBusy || !CODE || document.visibilityState !== 'visible') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      updateOfflineBanner(true);
      return;
    }
    var ovs = document.querySelectorAll('.overlay');
    for (var i = 0; i < ovs.length; i++) if (ovs[i].style.display === 'flex') return;
    _syncBusy = true;
    try {
      var d = await api('POST', '/api/guest/event', { code: CODE });
      updateOfflineBanner(false);
      var y = window.scrollY;
      onData(d, true);
      window.scrollTo(0, y);
    } catch (_) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        updateOfflineBanner(true);
      }
    } finally {
      _syncBusy = false;
    }
  }

  function foldFilters() {
    filtersOpen = !filtersOpen;
    try { localStorage.setItem(FILTERS_STORAGE_KEY, filtersOpen ? '1' : '0'); } catch (_) {}
    render();
  }
  function isCatMeal(m) { return EVENT_CATS.indexOf(m || curMeal) > -1; }
  function eventDays() {
    var e = DATA && DATA.event, out = [];
    if (!e || !e.dateDebut || !e.dateFin) return out;
    var d = new Date(e.dateDebut + 'T12:00:00'), end = new Date(e.dateFin + 'T12:00:00');
    while (d <= end && out.length < 62) { out.push(d.toISOString().slice(0, 10)); d.setDate(d.getDate() + 1); }
    return out;
  }
  function fmtDay(iso) {
    var d = new Date(iso + 'T12:00:00');
    return { j: ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'][d.getDay()], s: d.getDate() + ' ' + ['janv', 'févr', 'mars', 'avr', 'mai', 'juin', 'juil', 'août', 'sept', 'oct', 'nov', 'déc'][d.getMonth()] };
  }
  function slotLabel(day, meal) { return EVENT_CATS.indexOf(meal) > -1 ? meal : (fmtDay(day).j + ' ' + fmtDay(day).s + ' ' + meal.toLowerCase()); }
  function todayIso_() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function defaultDay_(days) {
    var t = todayIso_();
    if (days.indexOf(t) > -1) return t;
    for (var i = 0; i < days.length; i++) if (days[i] > t) return days[i];
    return days[days.length - 1];
  }
  function defaultMeal_() { return new Date().getHours() < 14 ? 'Midi' : 'Soir'; }
  function mealPart(day, meal, part) {
    var t = (DATA.mealTitles || []).filter(function (x) { return x.jour === day && x.repas === meal && (x.partie || 'Plat') === part; })[0];
    return t ? { titre: t.titre || '', preparation: t.preparation || '' } : { titre: '', preparation: '' };
  }
  function mealTitle(day, meal) { return mealPart(day, meal, 'Plat').titre; }
  function setCurPart(p) { curPart = p; render(); }
  function quickFocusPart(p) {
    curPart = p;
    render();
    var inp = $('qName');
    if (inp) {
      if (typeof inp.scrollIntoView === 'function') inp.scrollIntoView({ block: 'center', behavior: 'smooth' });
      inp.focus();
    }
  }
  function pickDay(iso) { curDay = iso; if (isCatMeal()) curMeal = 'Soir'; render(); }
  function pickMeal(m) { curMeal = m; render(); }
  function updateSearchClear(input) { var b = input.parentNode.querySelector('.searchclear'); if (b) b.style.display = input.value ? 'flex' : 'none'; }
  function clearSearch(id) { var inp = $(id); inp.value = ''; updateSearchClear(inp); render(); inp.focus(); }

  function render() {
    if (!DATA) return;
    _lastRenderAt = Date.now();
    var days = eventDays();
    if (days.length && days.indexOf(curDay) < 0) { curDay = defaultDay_(days); curMeal = defaultMeal_(); }
    if (!days.length && !isCatMeal()) curMeal = 'À classer';
    $('chipsDays').innerHTML = days.length ? days.map(function (iso) {
      var cnt = DATA.items.filter(function (it) { return it.jour === iso && !it.achete; }).length;
      return '<button class="daychip' + (curDay === iso && !isCatMeal() ? ' on' : '') + '" onclick="pickDay(\'' + jsStr(iso) + '\')"><span class="daydate">' + fmtDay(iso).j + ' ' + fmtDay(iso).s + '</span><small>' + cnt + ' à prendre</small></button>';
    }).join('') : '<div class="sub" style="padding:4px 2px">Sans dates : catégories seulement.</div>';
    $('chipsMeals').innerHTML = (days.length ? MEALS : []).concat(EVENT_CATS).map(function (m) {
      var cnt = m === 'À classer' ? DATA.items.filter(function (it) { return it.repas === m; }).length : 0;
      return '<button class="chip' + (curMeal === m ? ' on' : '') + (m === 'À classer' ? ' inbox' : '') + '" onclick="pickMeal(\'' + jsStr(m) + '\')">' + (MEAL_ICONS[m] || '📦') + ' ' + esc(m) + (cnt ? ' (' + cnt + ')' : '') + '</button>';
    }).join('');
    $('eventTop').style.display = filtersOpen ? '' : 'none';
    $('toggleFilters').textContent = filtersOpen ? 'Filtres ▴' : 'Filtres ▾';
    var summary = $('eventSummary');
    summary.style.display = filtersOpen ? 'none' : '';
    summary.textContent = DATA.event.name + ' · ' + slotLabel(curDay, curMeal);
    $('printMealBtn').style.display = isCatMeal() ? 'none' : '';
    var qp = $('qPart');
    if (qp) {
      qp.style.display = isCatMeal() ? 'none' : '';
      qp.value = curPart;
    }
    $('qName').placeholder = isCatMeal()
      ? 'Ajouter dans ' + slotLabel(curDay, curMeal) + '…'
      : 'Ajouter dans ' + curPart + ' (' + slotLabel(curDay, curMeal) + ')…';

    var q = findNorm($('evSearch').value);
    var visible = q ? DATA.items.filter(function (it) { return findNorm(it.name).indexOf(q) > -1; })
      : DATA.items.filter(function (it) { return it.repas === curMeal && (isCatMeal() || it.jour === curDay); });
    var html = q ? '<div class="rayonhead">🔎 ' + visible.length + ' résultat(s) dans l\'événement</div>'
      : '<div class="rayonhead slothead"><span>' + (MEAL_ICONS[curMeal] || '📦') + ' ' + esc(slotLabel(curDay, curMeal)) + '</span>' +
        '<button class="findbtn" title="Importer un article d\'un autre repas ou d\'une autre catégorie" aria-label="Importer un article d\'un autre repas ou d\'une autre catégorie" onclick="openFindItem()">📥</button></div>';

    function itemRowHtml(it) {
      var nameHtml = editingNameId === it.id
        ? '<input class="nameInput" id="nameInput" value="' + esc(it.name) + '" onblur="saveName(\'' + jsStr(it.id) + '\')" onkeydown="if(event.key===\'Enter\')this.blur();if(event.key===\'Escape\'){cancelName()}">'
        : '<div class="name" title="Toucher pour renommer" style="' + (it.achete ? 'text-decoration:line-through;color:#8a9a8a' : '') + '" onclick="editName(\'' + jsStr(it.id) + '\')">' + esc(it.name) + '</div>' +
          (q ? '<div class="sub">' + esc(slotLabel(it.jour, it.repas || 'À classer')) + '</div>' : '') +
          (it.commentaire ? '<div class="cmt">' + esc(it.commentaire) + '</div>' : '');
      return '<div class="item' + (_newKeys[it.id] ? ' newitem' : '') + '"><input type="checkbox" ' + (it.achete ? 'checked' : '') + ' onchange="toggleItem(\'' + jsStr(it.id) + '\',this.checked)">' +
        (it.image ? '<img class="thumb" loading="lazy" src="' + esc(it.image) + '" alt="">' : '') +
        '<div class="grow">' + nameHtml + '</div>' +
        '<span class="hstep"><button aria-label="Diminuer" onclick="setQty(\'' + jsStr(it.id) + '\',' + (it.quantite - 1) + ')">−</button><span class="n">' + it.quantite + '</span><button aria-label="Augmenter" onclick="setQty(\'' + jsStr(it.id) + '\',' + (it.quantite + 1) + ')">+</button></span>' +
        '<button class="editbtn" title="Modifier" onclick="openEdit(\'' + jsStr(it.id) + '\')">✎</button>' +
        '<button class="delbtn" data-del="g' + esc(it.id) + '" title="Supprimer" onclick="askDelete(\'' + jsStr(it.id) + '\')">🗑</button></div>';
    }

    if (!q && !isCatMeal()) {
      PARTS.forEach(function (p) {
        var t = mealPart(curDay, curMeal, p);
        var sub = visible.filter(function (it) { return (it.partie || 'Plat') === p; })
          .sort(function (a, b) { return String(a.rayon).localeCompare(b.rayon) || String(a.name).localeCompare(b.name); });
        html += '<div class="parthead' + (curPart === p ? ' active-part' : '') + '" onclick="openPart(\'' + p + '\')"><span class="pn">' + PART_ICONS[p] + ' ' + p + '</span><span class="pt' + (t.titre ? '' : ' empty') + '">' + (t.titre ? esc(t.titre) : '— toucher pour nommer') + '</span><span class="pe">✎</span><button type="button" class="part-add-btn" title="Ajouter dans ' + p + '" aria-label="Ajouter dans ' + p + '" onclick="event.stopPropagation();quickFocusPart(\'' + p + '\')">＋</button></div>' + sub.map(itemRowHtml).join('');
      });
    } else {
      DATA.themes.forEach(function (rayon) {
        var sub = visible.filter(function (it) { return it.rayon === rayon; });
        if (!sub.length) return;
        html += '<div class="rayonhead">' + (RAYON_ICONS[rayon] || '') + ' ' + esc(rayon) + '</div>' + sub.map(itemRowHtml).join('');
      });
    }
    $('list').innerHTML = html + (visible.length ? '' : '<div class="count">Rien ici : ajoute un article ci-dessus.</div>');
    if (editingNameId !== null) { var inp = $('nameInput'); if (inp) { inp.focus(); inp.select(); } }
    if ($('recapOverlay').style.display === 'flex') renderRecap();
  }

  async function quickAdd() {
    var inp = $('qName'), v = inp.value.trim(); if (!v) return;
    var rayon = $('qRayon').value;
    inp.value = ''; inp.focus();
    var partie = isCatMeal() ? '' : curPart;
    var jour = isCatMeal() ? '' : curDay;
    try {
      var d = await api('POST', '/api/guest/items', { code: CODE, prenom: PRENOM, name: v, rayon: rayon, jour: jour, repas: curMeal, partie: partie });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }
  async function toggleItem(id, v) {
    try {
      var d = await api('PATCH', '/api/guest/items/' + encodeURIComponent(id), { code: CODE, prenom: PRENOM, fields: { achete: v } });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }
  async function setQty(id, v) {
    v = Math.max(1, v);
    try {
      var d = await api('PATCH', '/api/guest/items/' + encodeURIComponent(id), { code: CODE, prenom: PRENOM, fields: { quantite: v } });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }
  function editName(id) { editingNameId = id; render(); }
  function cancelName() { editingNameId = null; render(); }
  async function saveName(id) {
    var inp = $('nameInput'), v = inp ? inp.value.trim() : ''; editingNameId = null;
    var it = DATA.items.filter(function (x) { return x.id === id; })[0];
    if (v && it && v !== it.name) {
      try {
        var d = await api('PATCH', '/api/guest/items/' + encodeURIComponent(id), { code: CODE, prenom: PRENOM, fields: { name: v } });
        onData(d, false);
      } catch (e) { errorToast(e.message); }
    } else render();
  }
  function setEditPart(p) {
    editItemPart = p;
    PARTS.forEach(function (x) { var b = $(PART_SEG_IDS[x]); if (b) b.className = x === p ? 'on' : ''; });
  }
  function onEditSlotChange() {
    var slot = ($('editSlot') && $('editSlot').value || '').split('|');
    var repas = slot[1] || '';
    var wrap = $('editPartWrap');
    if (wrap) wrap.style.display = MEALS.indexOf(repas) > -1 ? '' : 'none';
  }
  function openEdit(id) {
    var it = DATA.items.filter(function (x) { return x.id === id; })[0]; if (!it) return;
    editingId = id;
    $('editTitle').textContent = "Modifier l'article" + (it.ajoutePar ? ' - ajouté par ' + it.ajoutePar : '');
    $('editName').value = it.name;
    $('editComment').value = it.commentaire || '';
    setEditPart(it.partie || 'Plat');
    var themes = DATA.themes.slice();
    if (it.rayon && themes.indexOf(it.rayon) === -1) themes.push(it.rayon);
    $('editRayon').innerHTML = themes.map(function (t) { return '<option value="' + esc(t) + '"' + (t === it.rayon ? ' selected' : '') + '>' + (RAYON_ICONS[t] || '') + ' ' + esc(t) + '</option>'; }).join('');
    var opts = [];
    eventDays().forEach(function (iso) { MEALS.forEach(function (m) { opts.push({ v: iso + '|' + m, l: fmtDay(iso).j + ' ' + fmtDay(iso).s + ' · ' + (MEAL_ICONS[m] || '') + ' ' + m }); }); });
    EVENT_CATS.forEach(function (c) { opts.push({ v: '|' + c, l: (MEAL_ICONS[c] || '') + ' ' + c }); });
    var cur = (it.jour || '') + '|' + (it.repas || '');
    if (!opts.some(function (o) { return o.v === cur; })) opts.push({ v: cur, l: (it.repas || 'Sans catégorie') + (it.jour ? ' · ' + it.jour : '') });
    $('editSlot').innerHTML = opts.map(function (o) { return '<option value="' + esc(o.v) + '"' + (o.v === cur ? ' selected' : '') + '>' + esc(o.l) + '</option>'; }).join('');
    onEditSlotChange();
    $('editOverlay').style.display = 'flex';
  }
  function closeEdit() { $('editOverlay').style.display = 'none'; editingId = null; }
  async function saveEdit() {
    var v = $('editName').value.trim(); if (!v) { msg('Nom de l’article manquant'); return; }
    var slot = ($('editSlot').value || '').split('|');
    var repas = slot[1] || '';
    var isMeal = MEALS.indexOf(repas) > -1;
    var id = editingId; closeEdit();
    try {
      var d = await api('PATCH', '/api/guest/items/' + encodeURIComponent(id), {
        code: CODE, prenom: PRENOM,
        fields: { name: v, rayon: $('editRayon').value, jour: isMeal ? (slot[0] || '') : '', repas: repas, partie: isMeal ? editItemPart : '', commentaire: $('editComment').value }
      });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }
  function askDelete(id) {
    if (!delPressOk_('g' + id)) return;
    var it = DATA.items.filter(function (x) { return x.id === id; })[0]; if (!it) return;
    deleteId = id;
    $('confirmText').textContent = '« ' + it.name + ' » sera retiré de la liste.';
    $('confirmOverlay').style.display = 'flex';
  }
  function closeConfirm() { $('confirmOverlay').style.display = 'none'; deleteId = null; }
  async function doDelete() {
    if (!deleteId) return;
    var id = deleteId; closeConfirm();
    try {
      var d = await api('DELETE', '/api/guest/items/' + encodeURIComponent(id), { code: CODE, prenom: PRENOM });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }

  function openPart(part) {
    if (isCatMeal()) return;
    editingPart = part; var t = mealPart(curDay, curMeal, part);
    $('partTitle').textContent = PART_ICONS[part] + ' ' + part;
    $('partSub').textContent = slotLabel(curDay, curMeal);
    $('partNameInput').value = t.titre;
    $('partPrepInput').value = t.preparation;
    $('partOverlay').style.display = 'flex';
  }
  function closePart() { $('partOverlay').style.display = 'none'; editingPart = null; }
  async function savePart() {
    if (!editingPart) return;
    var part = editingPart, day = curDay, meal = curMeal;
    var titre = $('partNameInput').value.trim(), prep = $('partPrepInput').value;
    closePart();
    try {
      var d = await api('PUT', '/api/guest/meal-title', { code: CODE, prenom: PRENOM, jour: day, repas: meal, titre: titre, partie: part, preparation: prep });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }

  function recapSections() {
    var items = DATA.items, days = eventDays(), sections = [];
    days.forEach(function (iso) {
      var meals = MEALS.map(function (m) {
        var list = items.filter(function (it) { return it.jour === iso && it.repas === m; });
        var t = mealTitle(iso, m), te = mealPart(iso, m, 'Entrée').titre, td = mealPart(iso, m, 'Dessert').titre;
        return { key: iso + '|' + m, jour: iso, repas: m, isMeal: true, title: MEAL_ICONS[m] + ' ' + m + (te ? ' · 🥗 ' + te : '') + (t ? ' — ' + t : '') + (td ? ' · 🍰 ' + td : ''), items: list };
      });
      sections.push({ day: fmtDay(iso).j + ' ' + fmtDay(iso).s, meals: meals });
    });
    var cats = [];
    EVENT_CATS.forEach(function (c) {
      var list = items.filter(function (it) { return it.repas === c; });
      if (list.length) cats.push({ key: 'cat|' + c, title: (MEAL_ICONS[c] || '📦') + ' ' + c, items: list });
    });
    if (cats.length) sections.push({ day: 'Catégories', meals: cats, cats: true });
    return sections;
  }
  function recapItemLi(it) { return '<li>' + esc(it.quantite) + ' × ' + esc(it.name) + (it.commentaire ? ' <i>(' + esc(it.commentaire) + ')</i>' : '') + (it.achete ? ' ✓' : '') + '</li>'; }
  function recapMealBodyHtml(m) {
    var groups = PARTS.map(function (p) {
      return { p: p, titre: mealPart(m.jour, m.repas, p).titre, items: m.items.filter(function (it) { return (it.partie || 'Plat') === p; }) };
    }).filter(function (g) { return g.items.length || g.titre; });
    if (!groups.length) return '<span class="sub">à prévoir</span>';
    return groups.map(function (g) { return '<div class="recapsub">' + PART_ICONS[g.p] + ' ' + g.p + (g.titre ? ' — ' + esc(g.titre) : '') + '</div>' + (g.items.length ? '<ul>' + g.items.map(recapItemLi).join('') + '</ul>' : ''); }).join('');
  }
  function renderRecap() {
    var sections = recapSections(), html = '';
    if (sections.some(function (sec) { return !sec.cats; })) html += '<div class="recaplegend">⇄ échange le menu complet, titre et ingrédients, avec un autre repas.<br>🧹 ou ↔️ balayage sur un repas : déplacer ses ingrédients vers un autre repas, ou les supprimer (avec confirmation).</div>';
    sections.forEach(function (sec) {
      html += '<div class="recapday">' + esc(sec.day) + '</div>';
      sec.meals.forEach(function (m) {
        var isOpen = !!_recapOpen[m.key];
        html += '<div class="recapmeal"' + (m.isMeal ? ' ontouchstart="recapTouchStart(event)" ontouchend="recapTouchEnd(event,\'' + jsStr(m.jour) + '\',\'' + jsStr(m.repas) + '\')"' : '') + '><div class="recaprow"><button class="recaphead" onclick="toggleRecap(\'' + jsStr(m.key) + '\')"><b>' + esc(m.title) + '</b><span class="count">' + m.items.length + ' article(s)</span><span class="chev">' + (isOpen ? '▴' : '▾') + '</span></button>' +
          (m.isMeal ? '<button class="recapact" title="Échanger ce menu" onclick="openSwapMeal(\'' + jsStr(m.jour) + '\',\'' + jsStr(m.repas) + '\')">⇄</button><button class="recapact danger" title="Déplacer ou supprimer les ingrédients" onclick="openMealActions(\'' + jsStr(m.jour) + '\',\'' + jsStr(m.repas) + '\')">🧹</button>' : '') + '</div>' +
          (isOpen ? '<div class="recapbody">' + (m.isMeal ? recapMealBodyHtml(m) : (m.items.length ? '<ul>' + m.items.map(recapItemLi).join('') + '</ul>' : '<span class="sub">à prévoir</span>')) + '</div>' : '') + '</div>';
      });
    });
    $('recapBody').innerHTML = html || '<div class="sub">Liste vide.</div>';
  }
  function recap() { _recapOpen = {}; renderRecap(); $('recapOverlay').style.display = 'flex'; }
  function closeRecap() { $('recapOverlay').style.display = 'none'; }
  function toggleRecap(key) { _recapOpen[key] = !_recapOpen[key]; renderRecap(); }
  function setRecapAll(v) { recapSections().forEach(function (sec) { sec.meals.forEach(function (m) { _recapOpen[m.key] = v; }); }); renderRecap(); }
  function mealSlotLabel(jour, repas) { var t = mealTitle(jour, repas); return fmtDay(jour).j + ' ' + fmtDay(jour).s + ' ' + MEAL_ICONS[repas] + ' ' + repas + (t ? ' — ' + t : ''); }
  function openSwapMeal(jour, repas) {
    _swapFrom = { jour: jour, repas: repas };
    $('swapTitle').textContent = 'Échanger « ' + mealSlotLabel(jour, repas) + ' »';
    var html = '';
    eventDays().forEach(function (iso) { MEALS.forEach(function (m) { if (iso === jour && m === repas) return; html += '<button onclick="doSwapMeal(\'' + jsStr(iso) + '\',\'' + jsStr(m) + '\')">' + esc(mealSlotLabel(iso, m)) + '</button>'; }); });
    $('swapDests').innerHTML = html || '<div class="sub">Aucun autre repas.</div>';
    $('swapOverlay').style.display = 'flex';
  }
  function closeSwapMeal() { $('swapOverlay').style.display = 'none'; _swapFrom = null; }
  async function doSwapMeal(jour, repas) {
    var a = _swapFrom; closeSwapMeal(); if (!a) return;
    try {
      var d = await api('POST', '/api/guest/meals/swap', { code: CODE, prenom: PRENOM, aJour: a.jour, aRepas: a.repas, bJour: jour, bRepas: repas });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }
  function recapTouchStart(e) { _recapTouchX = e.changedTouches ? e.changedTouches[0].clientX : null; }
  function recapTouchEnd(e, jour, repas) {
    if (_recapTouchX === null || !e.changedTouches) return;
    var dx = e.changedTouches[0].clientX - _recapTouchX; _recapTouchX = null;
    if (Math.abs(dx) > 60) openMealActions(jour, repas);
  }
  function openMealActions(jour, repas) { _actionsSlot = { jour: jour, repas: repas }; $('mealActionsTitle').textContent = mealSlotLabel(jour, repas); $('mealActionsOverlay').style.display = 'flex'; }
  function closeMealActions() { $('mealActionsOverlay').style.display = 'none'; _actionsSlot = null; }
  function mealActionsMove() { var s = _actionsSlot; closeMealActions(); if (s) openMoveMeal(s.jour, s.repas); }
  function mealActionsClear() { var s = _actionsSlot; closeMealActions(); if (s) openClearMeal(s.jour, s.repas); }
  function openMoveMeal(jour, repas) {
    _moveFrom = { jour: jour, repas: repas };
    $('moveTitle').textContent = 'Déplacer les ingrédients de « ' + mealSlotLabel(jour, repas) + ' » vers :';
    var html = '';
    eventDays().forEach(function (iso) { MEALS.forEach(function (m) { if (iso === jour && m === repas) return; html += '<button onclick="doMoveMeal(\'' + jsStr(iso) + '\',\'' + jsStr(m) + '\')">' + esc(mealSlotLabel(iso, m)) + '</button>'; }); });
    $('moveDests').innerHTML = html || '<div class="sub">Aucun autre repas.</div>';
    $('moveOverlay').style.display = 'flex';
  }
  function closeMoveMeal() { $('moveOverlay').style.display = 'none'; _moveFrom = null; }
  async function doMoveMeal(jour, repas) {
    var a = _moveFrom; closeMoveMeal(); if (!a) return;
    try {
      var d = await api('POST', '/api/guest/meals/move', { code: CODE, prenom: PRENOM, aJour: a.jour, aRepas: a.repas, bJour: jour, bRepas: repas });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }
  function openClearMeal(jour, repas) {
    _clearSlot = { jour: jour, repas: repas };
    var n = DATA.items.filter(function (it) { return it.jour === jour && it.repas === repas; }).length;
    $('clearMealTitle').textContent = 'Vider « ' + mealSlotLabel(jour, repas) + ' » ?';
    $('clearMealText').textContent = n + ' ingrédient(s) seront supprimés. Le titre du repas reste.';
    $('clearMealOverlay').style.display = 'flex';
  }
  function closeClearMeal() { $('clearMealOverlay').style.display = 'none'; _clearSlot = null; }
  async function confirmClearMeal() {
    var slot = _clearSlot; closeClearMeal(); if (!slot) return;
    try {
      var d = await api('POST', '/api/guest/meals/clear', { code: CODE, prenom: PRENOM, jour: slot.jour, repas: slot.repas });
      onData(d, false);
    } catch (e) { errorToast(e.message); }
  }

  function findNorm(s) { return String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/œ/g, 'oe').replace(/æ/g, 'ae'); }
  function findSections() {
    var items = DATA.items, secs = [];
    var ac = items.filter(function (it) { return it.repas === 'À classer'; });
    if (curMeal !== 'À classer' && ac.length) secs.push({ key: 'aclasse', label: '📥 À classer', items: ac });
    eventDays().forEach(function (iso) {
      MEALS.forEach(function (m) {
        if (iso === curDay && m === curMeal) return;
        var list = items.filter(function (it) { return it.jour === iso && it.repas === m; });
        if (list.length) secs.push({ key: iso + '|' + m, label: fmtDay(iso).j + ' ' + fmtDay(iso).s + ' · ' + MEAL_ICONS[m] + ' ' + m + (mealTitle(iso, m) ? ' — ' + mealTitle(iso, m) : ''), items: list });
      });
    });
    EVENT_CATS.forEach(function (c) {
      if (c === 'À classer' || c === curMeal) return;
      var list = items.filter(function (it) { return it.repas === c; });
      if (list.length) secs.push({ key: 'cat|' + c, label: (MEAL_ICONS[c] || '📦') + ' ' + c, items: list });
    });
    return secs;
  }
  function fitFindOverlay_() {
    var ov = $('findOverlay');
    if (!ov || ov.style.display !== 'flex') return;
    if (window.visualViewport) { ov.style.height = window.visualViewport.height + 'px'; ov.style.top = window.visualViewport.offsetTop + 'px'; }
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitFindOverlay_);
    window.visualViewport.addEventListener('scroll', fitFindOverlay_);
  }
  function openFindItem() {
    if (!DATA || !DATA.event) return;
    $('findTitle').textContent = 'Ajouter à : ' + slotLabel(curDay, curMeal);
    $('findStatus').textContent = ''; $('findQuery').value = ''; $('findClear').style.display = 'none';
    _findOpen = { aclasse: true }; renderFindList(); $('findOverlay').style.display = 'flex'; fitFindOverlay_();
  }
  function closeFindItem() { var ov = $('findOverlay'); ov.style.display = 'none'; ov.style.height = ''; ov.style.top = ''; }
  function onFindQuery() { $('findClear').style.display = $('findQuery').value ? 'block' : 'none'; renderFindList(); }
  function clearFindQuery() { var inp = $('findQuery'); inp.value = ''; $('findClear').style.display = 'none'; renderFindList(); inp.focus(); }
  function toggleFindSec(key) { _findOpen[key] = !_findOpen[key]; renderFindList(); }
  function renderFindList() {
    var q = findNorm(($('findQuery').value || '').trim()), html = '', any = false;
    findSections().forEach(function (sec) {
      var its = sec.items.filter(function (it) { return !q || findNorm(it.name).indexOf(q) > -1; });
      if (!its.length) return; any = true;
      var open = q ? true : !!_findOpen[sec.key];
      html += '<div class="findsec"><button class="recaphead" onclick="toggleFindSec(\'' + jsStr(sec.key) + '\')"><b>' + esc(sec.label) + '</b><span class="count">' + its.length + ' article(s)</span><span class="chev">' + (open ? '▴' : '▾') + '</span></button>' +
        (open ? its.map(function (it) { return '<button class="finditem" onclick="moveFoundItem(\'' + jsStr(it.id) + '\')"><span>' + esc(it.name) + '</span><span><span class="q">× ' + it.quantite + '</span> <span class="plus">＋</span></span></button>'; }).join('') : '') + '</div>';
    });
    $('findList').innerHTML = any ? html : '<div class="sub" style="margin-top:10px">Aucun article trouvé.</div>';
  }
  async function moveFoundItem(id) {
    var it = DATA.items.filter(function (x) { return x.id === id; })[0]; if (!it) return;
    try {
      var d = await api('PATCH', '/api/guest/items/' + encodeURIComponent(id), {
        code: CODE, prenom: PRENOM,
        fields: { jour: isCatMeal() ? '' : curDay, repas: curMeal, partie: isCatMeal() ? '' : (it.partie || curPart || 'Plat') }
      });
      $('findStatus').textContent = '✓ ' + it.name + ' déplacé dans ' + slotLabel(curDay, curMeal);
      onData(d, false);
      renderFindList();
    } catch (e) { errorToast(e.message); }
  }

  function printRecap(full) {
    var e = DATA.event; if (!e) return;
    var html = '<h1>' + esc(e.name) + '</h1><div class="psub">Récap des repas' + (full ? ' avec ingrédients' : ' — titres seulement') + '</div>';
    recapSections().forEach(function (sec) {
      if (sec.cats && !full) return;
      html += '<div class="pday">' + esc(sec.day) + '</div>';
      sec.meals.forEach(function (m) {
        html += '<div class="pmeal">' + esc(m.title) + '</div>';
        if (full && m.items.length) {
          if (m.isMeal) {
            PARTS.forEach(function (p) {
              var sub = m.items.filter(function (it) { return (it.partie || 'Plat') === p; });
              if (!sub.length) return;
              var t = mealPart(m.jour, m.repas, p);
              html += '<div class="pmeal" style="font-weight:600">' + PART_ICONS[p] + ' ' + p + (t.titre ? ' — ' + esc(t.titre) : '') + '</div><ul>' + sub.map(recapItemLi).join('') + '</ul>';
            });
          } else html += '<ul>' + m.items.map(recapItemLi).join('') + '</ul>';
        }
      });
    });
    $('printArea').innerHTML = html;
    setTimeout(function () { window.print(); }, 50);
  }
  function openExtractChoice() { $('extractChoiceOverlay').style.display = 'flex'; }
  function closeExtractChoice() { $('extractChoiceOverlay').style.display = 'none'; }
  function extractChoiceText() { closeExtractChoice(); extract(); }
  function extractChoicePdf() { closeExtractChoice(); printCourses(); }
  function extract() {
    if (!DATA) return;
    var lines = [DATA.event.name + ' — liste par rayon', ''];
    DATA.themes.forEach(function (rayon) {
      var sub = DATA.items.filter(function (it) { return it.rayon === rayon && !it.achete; });
      if (!sub.length) return;
      lines.push((RAYON_ICONS[rayon] || '') + ' ' + rayon);
      var agg = {}, order = [];
      sub.forEach(function (it) { var k = it.name.toLowerCase(); if (!agg[k]) { agg[k] = { name: it.name, qty: 0 }; order.push(k); } agg[k].qty += it.quantite; });
      order.forEach(function (k) { lines.push('  • ' + agg[k].qty + ' × ' + agg[k].name); });
      lines.push('');
    });
    $('extractText').value = lines.join('\n');
    $('extractOverlay').style.display = 'flex';
  }
  function closeExtract() { $('extractOverlay').style.display = 'none'; }
  function printCourses() {
    var e = DATA.event; if (!e) return;
    var html = '<h1>' + esc(e.name) + '</h1><div class="psub">Liste par rayon — articles restant à prendre</div>';
    DATA.themes.forEach(function (rayon) {
      var sub = DATA.items.filter(function (it) { return it.rayon === rayon && !it.achete; });
      if (!sub.length) return;
      var agg = {}, order = [];
      sub.forEach(function (it) { var k = it.name.toLowerCase(); if (!agg[k]) { agg[k] = { name: it.name, qty: 0 }; order.push(k); } agg[k].qty += it.quantite; });
      html += '<div class="pday">' + (RAYON_ICONS[rayon] || '') + ' ' + esc(rayon) + '</div><ul>' + order.map(function (k) { return '<li>' + agg[k].qty + ' × ' + esc(agg[k].name) + '</li>'; }).join('') + '</ul>';
    });
    $('printArea').innerHTML = html;
    setTimeout(function () { window.print(); }, 50);
  }
  function printMeal() {
    var e = DATA.event; if (!e || isCatMeal()) return;
    var items = DATA.items.filter(function (it) { return it.jour === curDay && it.repas === curMeal; });
    var html = '<h1>' + esc(e.name) + '</h1><div class="psub">' + esc(slotLabel(curDay, curMeal)) + ' — menu et recettes</div>';
    PARTS.forEach(function (p) {
      var t = mealPart(curDay, curMeal, p);
      var sub = items.filter(function (it) { return (it.partie || 'Plat') === p; });
      if (!t.titre && !sub.length && !t.preparation) return;
      html += '<div class="pday">' + PART_ICONS[p] + ' ' + p + (t.titre ? ' — ' + esc(t.titre) : '') + '</div>';
      if (sub.length) html += '<ul>' + sub.map(recapItemLi).join('') + '</ul>';
      if (t.preparation) html += '<div class="pprep">' + esc(t.preparation) + '</div>';
    });
    $('printArea').innerHTML = html;
    setTimeout(function () { window.print(); }, 50);
  }
  function copyExtract() {
    var ta = $('extractText'); ta.select();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(ta.value).then(function () { msg('Liste copiée'); }, function () { document.execCommand('copy'); msg('Liste copiée'); });
    } else { document.execCommand('copy'); msg('Liste copiée'); }
  }
  function onVersionBannerTap() { window.location.reload(); }

  var OVERLAY_CLOSERS = {
    confirmOverlay: closeConfirm,
    partOverlay: closePart,
    swapOverlay: closeSwapMeal,
    clearMealOverlay: closeClearMeal,
    mealActionsOverlay: closeMealActions,
    moveOverlay: closeMoveMeal,
    extractChoiceOverlay: closeExtractChoice,
    findOverlay: closeFindItem,
    editOverlay: closeEdit,
    recapOverlay: closeRecap,
    extractOverlay: closeExtract,
  };

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var overlays = Array.prototype.slice.call(document.querySelectorAll('.overlay')).filter(function (el) { return el.style.display === 'flex'; });
    if (!overlays.length) return;
    var topEl = overlays[0];
    var topZ = parseInt(getComputedStyle(topEl).zIndex, 10) || 0;
    for (var i = 1; i < overlays.length; i++) {
      var z = parseInt(getComputedStyle(overlays[i]).zIndex, 10) || 0;
      if (z >= topZ) { topZ = z; topEl = overlays[i]; }
    }
    var closer = OVERLAY_CLOSERS[topEl.id];
    if (closer) {
      e.preventDefault();
      closer();
    }
  });

  Object.assign(window, {
    enter: enter, foldFilters: foldFilters, pickDay: pickDay, pickMeal: pickMeal, setCurPart: setCurPart, quickFocusPart: quickFocusPart,
    updateSearchClear: updateSearchClear, clearSearch: clearSearch, render: render,
    quickAdd: quickAdd, toggleItem: toggleItem, setQty: setQty,
    editName: editName, cancelName: cancelName, saveName: saveName,
    setEditPart: setEditPart, onEditSlotChange: onEditSlotChange, openEdit: openEdit, closeEdit: closeEdit, saveEdit: saveEdit,
    askDelete: askDelete, closeConfirm: closeConfirm, doDelete: doDelete,
    openPart: openPart, closePart: closePart, savePart: savePart,
    recap: recap, closeRecap: closeRecap, toggleRecap: toggleRecap, setRecapAll: setRecapAll,
    openSwapMeal: openSwapMeal, closeSwapMeal: closeSwapMeal, doSwapMeal: doSwapMeal,
    recapTouchStart: recapTouchStart, recapTouchEnd: recapTouchEnd,
    openMealActions: openMealActions, closeMealActions: closeMealActions, mealActionsMove: mealActionsMove, mealActionsClear: mealActionsClear,
    openMoveMeal: openMoveMeal, closeMoveMeal: closeMoveMeal, doMoveMeal: doMoveMeal,
    openClearMeal: openClearMeal, closeClearMeal: closeClearMeal, confirmClearMeal: confirmClearMeal,
    openFindItem: openFindItem, closeFindItem: closeFindItem, onFindQuery: onFindQuery, clearFindQuery: clearFindQuery,
    toggleFindSec: toggleFindSec, moveFoundItem: moveFoundItem, fitFindOverlay_: fitFindOverlay_,
    printRecap: printRecap, openExtractChoice: openExtractChoice, closeExtractChoice: closeExtractChoice,
    extractChoiceText: extractChoiceText, extractChoicePdf: extractChoicePdf, extract: extract, closeExtract: closeExtract,
    printCourses: printCourses, printMeal: printMeal, copyExtract: copyExtract, onVersionBannerTap: onVersionBannerTap,
  });

  init();
})();
