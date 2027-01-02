(function () {
  var DATA = null;
  var CODE = '';
  var PRENOM = '';
  var editingId = null;
  var editingNameId = null;
  var deleteId = null;
  var _lastRenderAt = 0;
  var _delPress = null;
  var MEALS = ['Petit déjeuner', 'Brunch', 'Midi', 'Goûter', 'Dîner'];
  var EVENT_CATS = ['Petit déjeuner', 'Goûter', 'Dessert', 'Apéro', 'Boissons', 'Condiments', 'Hygiène', 'Divers', 'À classer'];
  var RAYON_ICONS = {
    'Fruits et légumes': '🥦', 'Viandes et poissons': '🍖', 'Crèmerie et œufs': '🧀',
    'Boulangerie': '🥖', 'Épicerie salée': '🥫', 'Épicerie sucrée': '🍪',
    'Boissons': '🥤', 'Surgelés': '🧊', 'Apéro': '🥨', 'Hygiène et maison': '🧴', 'Autre': '🛒'
  };
  var MEAL_ICONS = {
    'Petit déjeuner': '🥐', 'Brunch': '🥞', 'Midi': '☀️', 'Goûter': '🍪', 'Dîner': '🌙', 'Soir': '🌙',
    'Dessert': '🍰', 'Apéro': '🥨', 'Boissons': '🥤', 'Condiments': '🧂', 'Hygiène': '🧴', 'Divers': '📦', 'À classer': '📥'
  };
  var CAT_ICONS = { 'Apéro': '🥨', 'Entrée': '🥗', 'Plat': '🍽️', 'Dessert': '🍰', 'Boisson': '🥤' };
  function mapMeal_(m) { return String(m || '').trim() === 'Soir' ? 'Dîner' : String(m || '').trim(); }
  function stripHtml_(s) {
    return String(s == null ? '' : s)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h3|h4)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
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
  var _recapOpen = {}, _swapFrom = null, _clearSlot = null, _recapTouchX = null, _actionsSlot = null, _moveFrom = null;
  var _findOpen = {}, _findPending = {}, _collapsedParts = {}, _addEventItemPart = '', _lastRayon = '';
  var _pushedModalDepth = 0, _ignorePopstateCount = 0;
  var _syncTimer = null, _syncBusy = false, _seenIds = null, _newKeys = {}, _msgTimer = null;
  var MOVE_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13l-3.5-3.5"/><path d="M20 16H7l3.5 3.5"/></svg>';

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
    initInviteHScroll_();
    if ($('prenom').value && $('code').value) enter();
  }

  function syncInviteHScroll_() {
    document.querySelectorAll('.hscroll-wrap').forEach(function (wrap) {
      var strip = wrap.querySelector('.chipsrow');
      if (!strip) return;
      var maxScroll = strip.scrollWidth - strip.clientWidth;
      wrap.classList.toggle('can-left', maxScroll > 2 && strip.scrollLeft > 2);
      wrap.classList.toggle('can-right', maxScroll > 2 && strip.scrollLeft < maxScroll - 2);
    });
  }

  function initInviteHScroll_() {
    document.querySelectorAll('.hscroll-wrap').forEach(function (wrap) {
      var strip = wrap.querySelector('.chipsrow');
      var prev = wrap.querySelector('.hscroll-btn.prev');
      var next = wrap.querySelector('.hscroll-btn.next');
      if (!strip) return;
      var step = function () { return Math.max(180, Math.round(strip.clientWidth * 0.7)); };
      if (prev) prev.addEventListener('click', function () { strip.scrollBy({ left: -step(), behavior: 'smooth' }); });
      if (next) next.addEventListener('click', function () { strip.scrollBy({ left: step(), behavior: 'smooth' }); });
      strip.addEventListener('scroll', syncInviteHScroll_, { passive: true });
      strip.addEventListener('wheel', function (e) {
        if (e.ctrlKey || strip.scrollWidth <= strip.clientWidth + 2) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          strip.scrollLeft += e.deltaY;
        }
      }, { passive: false });
    });
    window.addEventListener('resize', syncInviteHScroll_);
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
    if (d && Array.isArray(d.items)) d.items.forEach(function (it) { it.repas = mapMeal_(it.repas); });
    if (d && Array.isArray(d.mealTitles)) d.mealTitles.forEach(function (t) { t.repas = mapMeal_(t.repas); });
    if (d && Array.isArray(d.eventBlocks)) d.eventBlocks.forEach(function (b) { b.repas = mapMeal_(b.repas); });
    DATA = d;
    $('gate').style.display = 'none';
    $('main').style.display = '';
    var tb = $('toggleFilters');
    if (tb) tb.style.display = '';
    $('title').textContent = d.event.name;
    $('hello').textContent = 'Bonjour ' + PRENOM + ' ! Tu peux ajouter, cocher, ajuster et supprimer les articles de cette liste.';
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
  function defaultMeal_() { return new Date().getHours() < 14 ? 'Midi' : 'Dîner'; }
  function mealPart(day, meal, part) {
    var t = (DATA.mealTitles || []).filter(function (x) { return x.jour === day && x.repas === meal && (x.partie || 'Plat') === part; })[0];
    return t ? { titre: t.titre || '', preparation: t.preparation || '' } : { titre: '', preparation: '' };
  }
  function mealTitle(day, meal) { return mealPart(day, meal, 'Plat').titre; }
  function partCollapseKey(p) { return (curDay || '') + '|' + (curMeal || '') + '|' + p; }
  function togglePartCollapse(p) {
    var k = partCollapseKey(p);
    _collapsedParts[k] = !_collapsedParts[k];
    render();
  }
  function setCurPart(p) { curPart = p; render(); }
  function quickFocusPart(p) { openAddEventItem(p); }
  function pickDay(iso) { curDay = iso; if (isCatMeal()) curMeal = 'Dîner'; render(); }
  function pickMeal(m) { curMeal = m; render(); }
  function updateSearchClear(input) { var b = input.parentNode.querySelector('.searchclear'); if (b) b.style.display = input.value ? 'flex' : 'none'; }
  function clearSearch(id) { var inp = $(id); inp.value = ''; updateSearchClear(inp); render(); inp.focus(); }

  function sortItemsByOrdre_(list) {
    return list.slice().sort(function (a, b) {
      var ao = typeof a.ordre === 'number' && isFinite(a.ordre) ? a.ordre : 1e9;
      var bo = typeof b.ordre === 'number' && isFinite(b.ordre) ? b.ordre : 1e9;
      if (ao !== bo) return ao - bo;
      return String(a.rayon || '').localeCompare(String(b.rayon || '')) || String(a.name || '').localeCompare(String(b.name || ''));
    });
  }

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

    var q = findNorm($('evSearch').value);
    var visible = q ? DATA.items.filter(function (it) { return findNorm(it.name).indexOf(q) > -1; })
      : DATA.items.filter(function (it) { return it.repas === curMeal && (isCatMeal() || it.jour === curDay); });
    var catAddBtn = isCatMeal()
      ? '<button type="button" class="slot-add-btn" title="Ajouter un article dans ' + esc(curMeal) + '" aria-label="Ajouter un article dans ' + esc(curMeal) + '" onclick="openAddEventItem(\'\')">＋</button>'
      : '';
    var html = q ? '<div class="rayonhead">🔎 ' + visible.length + ' résultat(s) dans l\'événement</div>'
      : '<div class="rayonhead slothead"><span>' + (MEAL_ICONS[curMeal] || '📦') + ' ' + esc(slotLabel(curDay, curMeal)) + '</span>' +
        '<div class="slothead-actions"><button type="button" class="findbtn" title="Déplacer des articles vers ce créneau" aria-label="Déplacer des articles vers ce créneau" onclick="openFindItem()">' + MOVE_ICON_SVG + '</button>' + catAddBtn + '</div></div>';

    function itemRowHtml(it) {
      var nameHtml = editingNameId === it.id
        ? '<input class="nameInput" id="nameInput" value="' + esc(it.name) + '" onblur="saveName(\'' + jsStr(it.id) + '\')" onkeydown="if(event.key===\'Enter\')this.blur();if(event.key===\'Escape\'){cancelName()}">'
        : '<div class="name" title="Toucher pour renommer" onclick="editName(\'' + jsStr(it.id) + '\')">' + esc(it.name) + '</div>' +
          (q ? '<div class="sub">' + esc(slotLabel(it.jour, it.repas || 'À classer')) + '</div>' : '') +
          (it.commentaire ? '<div class="cmt">' + esc(it.commentaire) + '</div>' : '');
      return '<div class="item' + (_newKeys[it.id] ? ' newitem' : '') + '"><input type="checkbox" ' + (it.achete ? 'checked' : '') + ' onchange="toggleItem(\'' + jsStr(it.id) + '\',this.checked)">' +
        (it.image ? '<img class="thumb" loading="lazy" src="' + esc(it.image) + '" alt="">' : '') +
        '<div class="grow">' + nameHtml + '</div>' +
        '<span class="hstep"><button aria-label="Diminuer" onclick="setQty(\'' + jsStr(it.id) + '\',' + (it.quantite - 1) + ')">−</button><span class="n">' + it.quantite + '</span><button aria-label="Augmenter" onclick="setQty(\'' + jsStr(it.id) + '\',' + (it.quantite + 1) + ')">+</button></span>' +
        '<button class="editbtn" title="Modifier" onclick="openEdit(\'' + jsStr(it.id) + '\')">✎</button>' +
        '<button class="delbtn" data-del="g' + esc(it.id) + '" title="Supprimer" onclick="askDelete(\'' + jsStr(it.id) + '\')">🗑</button></div>';
    }

    var blockCount = 0;
    if (!q && !isCatMeal()) {
      var blocks = (DATA.eventBlocks || []).filter(function (b) { return b.jour === curDay && b.repas === curMeal; })
        .slice().sort(function (a, b) {
          var ao = typeof a.ordre === 'number' && isFinite(a.ordre) ? a.ordre : 1e9;
          var bo = typeof b.ordre === 'number' && isFinite(b.ordre) ? b.ordre : 1e9;
          return ao - bo || String(a.titre || '').localeCompare(String(b.titre || ''));
        });
      blockCount = blocks.length;
      var claimed = {};
      blocks.forEach(function (b) {
        var bItems = sortItemsByOrdre_(visible.filter(function (it) { return it.blocId === b.id; }));
        bItems.forEach(function (it) { claimed[it.id] = true; });
        var prepTxt = stripHtml_(b.preparation || '');
        var meta = (b.personnes ? b.personnes + ' pers.' : '') + (bItems.length ? (b.personnes ? ' · ' : '') + bItems.length + ' ing.' : '');
        var bArg = 'blk|' + b.id;
        var bCollapsed = !!_collapsedParts[partCollapseKey(bArg)];
        html += '<div class="evblock">' +
          '<div class="parthead evblock-head" onclick="togglePartCollapse(\'' + jsStr(bArg) + '\')">' +
          '<button type="button" class="part-toggle-btn" title="' + (bCollapsed ? 'Déplier' : 'Replier') + '" aria-expanded="' + (!bCollapsed) + '">' + (bCollapsed ? '▸' : '▾') + '</button>' +
          '<span class="pn">' + (CAT_ICONS[b.categorie] || '🍳') + ' ' + esc(b.titre || 'Recette') + '</span>' +
          (meta ? '<span class="part-cnt">' + esc(meta) + '</span>' : '') +
          '</div>' +
          (bCollapsed ? '' : (bItems.map(itemRowHtml).join('') + (prepTxt ? '<div class="evblock-prep">' + esc(prepTxt) + '</div>' : '')));
        html += '</div>';
      });
      var freeVisible = visible.filter(function (it) { return !claimed[it.id]; });
      PARTS.forEach(function (p) {
        var t = mealPart(curDay, curMeal, p);
        var sub = sortItemsByOrdre_(freeVisible.filter(function (it) { return (it.partie || 'Plat') === p; }));
        if (blocks.length && !sub.length && !t.titre && !t.preparation) return;
        var collapsed = !!_collapsedParts[partCollapseKey(p)];
        html += '<div class="parthead" onclick="openPart(\'' + p + '\')">' +
          '<button type="button" class="part-toggle-btn" title="' + (collapsed ? 'Déplier' : 'Replier') + '" aria-label="' + (collapsed ? 'Déplier' : 'Replier') + ' ' + p + '" aria-expanded="' + (!collapsed) + '" onclick="event.stopPropagation();togglePartCollapse(\'' + p + '\')">' + (collapsed ? '▸' : '▾') + '</button>' +
          '<span class="pn">' + PART_ICONS[p] + ' ' + p + '</span>' +
          '<span class="pt' + (t.titre ? '' : ' empty') + '">' + (t.titre ? esc(t.titre) : '— toucher pour nommer') + '</span>' +
          (sub.length ? '<span class="part-cnt">' + sub.length + '</span>' : '') +
          '<span class="pe">✎</span>' +
          '<button type="button" class="part-add-btn" title="Ajouter dans ' + p + '" aria-label="Ajouter dans ' + p + '" onclick="event.stopPropagation();openAddEventItem(\'' + p + '\')">＋</button>' +
          '</div>' + (collapsed ? '' : sub.map(itemRowHtml).join(''));
      });
    } else {
      DATA.themes.forEach(function (rayon) {
        var sub = visible.filter(function (it) { return it.rayon === rayon; });
        if (!sub.length) return;
        html += '<div class="rayonhead">' + (RAYON_ICONS[rayon] || '') + ' ' + esc(rayon) + '</div>' + sub.map(itemRowHtml).join('');
      });
    }
    $('list').innerHTML = html + ((visible.length || blockCount) ? '' : '<div class="count">Rien ici : touche ＋ pour ajouter un article ou ⇄ pour déplacer.</div>');
    if (editingNameId !== null) { var inp = $('nameInput'); if (inp) { inp.focus(); inp.select(); } }
    if ($('recapOverlay').style.display === 'flex') renderRecap();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncInviteHScroll_);
    else syncInviteHScroll_();
  }

  function openAddEventItem(part) {
    if (!DATA || !DATA.event) return;
    var isMeal = !isCatMeal();
    _addEventItemPart = isMeal ? (PARTS.indexOf(part) > -1 ? part : (curPart || 'Plat')) : '';
    if (isMeal) curPart = _addEventItemPart;
    var sel = $('aeRayon');
    if (sel) {
      sel.innerHTML = DATA.themes.map(function (t) {
        return '<option value="' + esc(t) + '">' + (RAYON_ICONS[t] || '') + ' ' + esc(t) + '</option>';
      }).join('');
      var def = _lastRayon && DATA.themes.indexOf(_lastRayon) > -1
        ? _lastRayon
        : (DATA.themes.indexOf('Autre') > -1 ? 'Autre' : (DATA.themes[0] || 'Autre'));
      sel.value = def;
    }
    var sub = $('addEventItemSub');
    if (sub) {
      sub.textContent = isMeal
        ? (PART_ICONS[_addEventItemPart] + ' ' + _addEventItemPart + ' · ' + slotLabel(curDay, curMeal))
        : ((MEAL_ICONS[curMeal] || '📦') + ' ' + slotLabel(curDay, curMeal));
    }
    var nameInp = $('aeName'); if (nameInp) nameInp.value = '';
    var qtyInp = $('aeQty'); if (qtyInp) qtyInp.value = '1';
    var cmtInp = $('aeComment'); if (cmtInp) cmtInp.value = '';
    $('addEventItemOverlay').style.display = 'flex';
    setTimeout(function () { if (nameInp) nameInp.focus(); }, 40);
  }
  function closeAddEventItem() {
    var ov = $('addEventItemOverlay');
    if (ov) ov.style.display = 'none';
  }
  async function saveAddEventItem() {
    if (!DATA || !DATA.event) return;
    var nameInp = $('aeName');
    var v = nameInp ? nameInp.value.trim() : '';
    if (!v) {
      msg('Nom de l’article manquant');
      if (nameInp) nameInp.focus();
      return;
    }
    var qtyInp = $('aeQty');
    var quantite = Math.max(1, Math.min(999, Math.round(Number(qtyInp ? qtyInp.value : 1) || 1)));
    var rayon = $('aeRayon') ? $('aeRayon').value : 'Autre';
    _lastRayon = rayon;
    var commentaire = ($('aeComment') ? $('aeComment').value : '').trim().slice(0, 1000);
    var isMeal = !isCatMeal();
    var partie = isMeal ? (_addEventItemPart || curPart || 'Plat') : '';
    var jour = isMeal ? curDay : '';
    if (isMeal) _collapsedParts[partCollapseKey(partie)] = false;
    closeAddEventItem();
    try {
      var d = await api('POST', '/api/guest/items', {
        code: CODE, prenom: PRENOM, name: v, rayon: rayon, jour: jour, repas: curMeal, partie: partie, quantite: quantite, commentaire: commentaire
      });
      onData(d, false);
      msg('Article ajouté');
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
    $('findTitle').textContent = 'Déplacer vers ' + slotLabel(curDay, curMeal);
    $('findQuery').value = ''; $('findClear').style.display = 'none';
    _findOpen = { aclasse: true }; _findPending = {};
    renderFindList(); renderFindRecap();
    $('findOverlay').style.display = 'flex'; fitFindOverlay_();
  }
  function closeFindItem() {
    var ov = $('findOverlay');
    ov.style.display = 'none'; ov.style.height = ''; ov.style.top = '';
    _findPending = {};
  }
  function onFindQuery() { $('findClear').style.display = $('findQuery').value ? 'block' : 'none'; renderFindList(); }
  function clearFindQuery() { var inp = $('findQuery'); inp.value = ''; $('findClear').style.display = 'none'; renderFindList(); inp.focus(); }
  function toggleFindSec(key) { _findOpen[key] = !_findOpen[key]; renderFindList(); }
  function toggleFindItem(id) {
    var it = DATA.items.filter(function (x) { return x.id === id; })[0]; if (!it) return;
    var max = Math.max(1, Number(it.quantite) || 1);
    var cur = Number(_findPending[id]) || 0;
    if (max === 1) {
      if (cur > 0) delete _findPending[id];
      else _findPending[id] = 1;
    } else {
      if (cur < max) _findPending[id] = cur + 1;
      else delete _findPending[id];
    }
    renderFindList(); renderFindRecap();
  }
  function stepFindItem(id, delta) {
    var it = DATA.items.filter(function (x) { return x.id === id; })[0]; if (!it) return;
    var max = Math.max(1, Number(it.quantite) || 1);
    var next = Math.max(0, Math.min(max, (Number(_findPending[id]) || 0) + delta));
    if (next === 0) delete _findPending[id];
    else _findPending[id] = next;
    renderFindList(); renderFindRecap();
  }
  function removeFindPending(id) {
    delete _findPending[id];
    renderFindList(); renderFindRecap();
  }
  function renderFindRecap() {
    var recap = $('findRecap'), saveBtn = $('findSaveBtn');
    var entries = Object.keys(_findPending).map(function (id) {
      return { id: id, qty: Number(_findPending[id]) || 0, it: DATA.items.filter(function (x) { return x.id === id; })[0] };
    }).filter(function (e) { return e.qty > 0 && e.it; });
    if (recap) {
      if (!entries.length) recap.innerHTML = '<span>Sélectionne les articles à déplacer.</span>';
      else recap.innerHTML = entries.map(function (e) {
        var max = Math.max(1, Number(e.it.quantite) || 1);
        var qtyTag = max > 1 ? (' (' + e.qty + '/' + max + ')') : '';
        return '<span class="find-recap-chip">' + esc(e.it.name) + qtyTag + '<button type="button" aria-label="Retirer ' + esc(e.it.name) + '" onclick="removeFindPending(\'' + jsStr(e.id) + '\')">✕</button></span>';
      }).join('');
    }
    if (saveBtn) {
      saveBtn.disabled = entries.length === 0;
      var total = entries.reduce(function (s, e) { return s + e.qty; }, 0);
      saveBtn.textContent = entries.length ? ('Enregistrer (' + total + ')') : 'Enregistrer';
    }
  }
  function renderFindList() {
    var q = findNorm(($('findQuery').value || '').trim()), html = '', any = false;
    findSections().forEach(function (sec) {
      var its = sec.items.filter(function (it) { return !q || findNorm(it.name).indexOf(q) > -1; });
      if (!its.length) return; any = true;
      var open = q ? true : !!_findOpen[sec.key];
      var rowsHtml = open ? its.map(function (it) {
        var max = Math.max(1, Number(it.quantite) || 1);
        var sel = Math.min(max, Number(_findPending[it.id]) || 0);
        var ctrlHtml = max > 1
          ? '<div class="find-stepper' + (sel ? ' on' : '') + '" onclick="event.stopPropagation()">' +
              '<button type="button" aria-label="Diminuer"' + (sel <= 0 ? ' disabled' : '') + ' onclick="stepFindItem(\'' + jsStr(it.id) + '\',-1)">−</button>' +
              '<span class="fs-qty">' + sel + '/' + max + '</span>' +
              '<button type="button" aria-label="Augmenter"' + (sel >= max ? ' disabled' : '') + ' onclick="stepFindItem(\'' + jsStr(it.id) + '\',1)">＋</button>' +
            '</div>'
          : '<button type="button" class="find-pill-btn' + (sel ? ' on' : '') + '" onclick="event.stopPropagation();toggleFindItem(\'' + jsStr(it.id) + '\')">' + (sel ? '✓' : '＋') + '</button>';
        var subParts = [it.rayon, it.commentaire || ''].filter(Boolean).join(' · ');
        return '<div class="find-item-row' + (sel ? ' selected' : '') + '" onclick="toggleFindItem(\'' + jsStr(it.id) + '\')">' +
          '<div class="find-item-main"><div class="find-item-name">' + esc(it.name) + '</div>' + (subParts ? '<div class="find-item-sub">' + esc(subParts) + '</div>' : '') + '</div>' +
          '<div class="find-item-ctrl">' + ctrlHtml + '</div></div>';
      }).join('') : '';
      html += '<div class="findsec"><button type="button" class="recaphead" onclick="toggleFindSec(\'' + jsStr(sec.key) + '\')"><b>' + esc(sec.label) + '</b><span class="count">' + its.length + ' article(s)</span><span class="chev">' + (open ? '▴' : '▾') + '</span></button>' + rowsHtml + '</div>';
    });
    $('findList').innerHTML = any ? html : '<div class="sub" style="margin-top:10px">Aucun article trouvé.</div>';
  }
  async function saveFindMoves() {
    var moves = Object.keys(_findPending).map(function (id) {
      return { id: id, qty: Number(_findPending[id]) || 0 };
    }).filter(function (m) { return m.qty > 0; });
    if (!moves.length) return;
    var destLabel = slotLabel(curDay, curMeal);
    var isMeal = !isCatMeal();
    closeFindItem();
    try {
      var d = await api('POST', '/api/guest/items/move-batch', {
        code: CODE, prenom: PRENOM,
        moves: moves,
        jour: isMeal ? curDay : '',
        repas: curMeal,
        partie: isMeal ? (curPart || 'Plat') : ''
      });
      onData(d, false);
      msg(moves.length + ' article(s) déplacé(s) vers ' + destLabel);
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

  // #112 : même surveillance de version que l'application principale — la
  // révision Cloud Run lue au chargement est relue périodiquement ; si elle
  // change, la bannière de mise à jour s'affiche.
  var inviteRevisionSeen_ = null;
  function checkInviteRevision_(first) {
    if (!window.fetch) return;
    fetch('/api/version', { cache: 'no-store' }).then(function (res) {
      if (!res.ok) return null;
      return res.json();
    }).then(function (data) {
      var rev = data && data.revision;
      if (!rev || rev === 'dev') return;
      if (first || inviteRevisionSeen_ == null) { inviteRevisionSeen_ = rev; return; }
      if (rev !== inviteRevisionSeen_) {
        var b = $('versionBanner');
        if (b) b.style.display = 'block';
      }
    }).catch(function () { /* hors-ligne : nouvel essai au prochain cycle */ });
  }
  checkInviteRevision_(true);
  setInterval(function () { checkInviteRevision_(false); }, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') checkInviteRevision_(false);
  });

  var OVERLAY_CLOSERS = {
    confirmOverlay: closeConfirm,
    partOverlay: closePart,
    swapOverlay: closeSwapMeal,
    clearMealOverlay: closeClearMeal,
    mealActionsOverlay: closeMealActions,
    moveOverlay: closeMoveMeal,
    extractChoiceOverlay: closeExtractChoice,
    addEventItemOverlay: closeAddEventItem,
    findOverlay: closeFindItem,
    editOverlay: closeEdit,
    recapOverlay: closeRecap,
    extractOverlay: closeExtract,
  };

  function getOpenOverlays() {
    var list = Array.prototype.slice.call(document.querySelectorAll('.overlay')).filter(function (el) { return el.style.display === 'flex'; });
    list.sort(function (a, b) {
      return (parseInt(getComputedStyle(a).zIndex, 10) || 0) - (parseInt(getComputedStyle(b).zIndex, 10) || 0);
    });
    return list;
  }

  function syncModalHistory() {
    if (!window.history || typeof window.history.pushState !== 'function') return;
    var target = getOpenOverlays().length;
    if (target > _pushedModalDepth) {
      while (_pushedModalDepth < target) {
        _pushedModalDepth++;
        try { window.history.pushState({ cbInviteModalDepth: _pushedModalDepth }, ''); } catch (_) { break; }
      }
    } else if (target < _pushedModalDepth) {
      var delta = target - _pushedModalDepth;
      _pushedModalDepth = target;
      _ignorePopstateCount++;
      try { window.history.go(delta); } catch (_) { _ignorePopstateCount = Math.max(0, _ignorePopstateCount - 1); }
    }
  }

  window.addEventListener('popstate', function () {
    if (_ignorePopstateCount > 0) { _ignorePopstateCount--; return; }
    _pushedModalDepth = Math.max(0, _pushedModalDepth - 1);
    var open = getOpenOverlays();
    if (open.length) {
      var topEl = open[open.length - 1];
      var closer = OVERLAY_CLOSERS[topEl.id];
      if (closer) closer();
      else topEl.style.display = 'none';
    }
  });

  if (typeof MutationObserver !== 'undefined') {
    var overlayObs = new MutationObserver(function () { syncModalHistory(); });
    document.querySelectorAll('.overlay').forEach(function (el) {
      overlayObs.observe(el, { attributes: true, attributeFilter: ['style'] });
    });
  }

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var open = getOpenOverlays();
    if (!open.length) return;
    var topEl = open[open.length - 1];
    var closer = OVERLAY_CLOSERS[topEl.id];
    if (closer) {
      e.preventDefault();
      closer();
    }
  });

  Object.assign(window, {
    enter: enter, foldFilters: foldFilters, pickDay: pickDay, pickMeal: pickMeal, setCurPart: setCurPart, quickFocusPart: quickFocusPart, togglePartCollapse: togglePartCollapse,
    updateSearchClear: updateSearchClear, clearSearch: clearSearch, render: render,
    openAddEventItem: openAddEventItem, closeAddEventItem: closeAddEventItem, saveAddEventItem: saveAddEventItem,
    toggleItem: toggleItem, setQty: setQty,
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
    toggleFindSec: toggleFindSec, toggleFindItem: toggleFindItem, stepFindItem: stepFindItem, removeFindPending: removeFindPending, saveFindMoves: saveFindMoves, fitFindOverlay_: fitFindOverlay_,
    printRecap: printRecap, openExtractChoice: openExtractChoice, closeExtractChoice: closeExtractChoice,
    extractChoiceText: extractChoiceText, extractChoicePdf: extractChoicePdf, extract: extract, closeExtract: closeExtract,
    printCourses: printCourses, printMeal: printMeal, copyExtract: copyExtract, onVersionBannerTap: onVersionBannerTap,
  });

  init();
})();
