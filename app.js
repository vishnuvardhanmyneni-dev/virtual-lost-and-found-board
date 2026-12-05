(function () {
  'use strict';

  // ---------- config ----------
  var DEFAULT_TOPIC = 'nypo-lostfound-community-2026';
  var NTFY_BASE = 'https://ntfy.sh/';
  var POLL_MS = 5000;
  var MAX_ITEMS = 500;
  var MAX_MSGS_PER_ITEM = 100;
  var TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

  // Photos: compressed to JPEG, then sent as small chunks because ntfy messages are limited to 4096 bytes.
  var PHOTO_WIDTHS = [360, 300, 240, 180, 140]; // max width in px, tried in order
  var PHOTO_QUALITIES = [0.55, 0.45, 0.35];     // JPEG quality, tried in order
  var PHOTO_MAX_HEIGHT = 480;                   // keeps tall photos small
  var MAX_PHOTO = 21000;   // size cap: max length of the data URL string (characters), 7 chunks
  var CHUNK_SIZE = 3000;   // characters per sync message
  var MAX_CHUNKS = 7;
  var MAX_SOURCE_BYTES = 20 * 1024 * 1024;
  var PHOTO_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+\/]+={0,2}$/;
  var CHUNK_RE = /^[A-Za-z0-9+\/=:;,]+$/;

  // Per-room data. Keys are namespaced by topic (the default topic keeps the original key names).
  var KEY_ITEMS = 'vlfb.items.v1';
  var KEY_MSGS = 'vlfb.messages.v1';
  var KEY_STATUS = 'vlfb.status.v1';   // { itemId: { status, ts } }
  var KEY_TYPES = 'vlfb.types.v1';     // { itemId: { type: 'found', ts } } lost items someone has found
  var KEY_OUTBOX = 'vlfb.outbox.v1';   // events not yet delivered to ntfy
  var KEY_CUTOFF = 'vlfb.cutoff.v1';   // local reset: ignore synced events older than this
  var KEY_DELETED = 'vlfb.deleted.v1'; // ids cleared from the archive on this device
  var KEY_MIGRATED = 'vlfb.migrated.v2';
  // Global settings (plain strings, not namespaced).
  var KEY_TOPIC = 'vlfb.topic.v1';
  var KEY_THEME = 'vlfb.theme.v1';

  var CATEGORIES = [
    { id: 'water bottles', label: 'Water bottles', icon: '🍶' },
    { id: 'id cards', label: 'ID cards', icon: '🪪' },
    { id: 'calculators', label: 'Calculators', icon: '🧮' },
    { id: 'keys', label: 'Keys', icon: '🔑' },
    { id: 'books', label: 'Books', icon: '📚' },
    { id: 'bags', label: 'Bags', icon: '🎒' },
    { id: 'electronics', label: 'Electronics', icon: '🎧' },
    { id: 'other', label: 'Other', icon: '📦' }
  ];

  function daysAgo(n) {
    var d = new Date();
    d.setDate(d.getDate() - n);
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
  }

  var SAMPLES_MAIN = [
    ['lost', 'Blue steel water bottle', 'water bottles', 'Playground', 1, 'After PE class', 'Dark blue with a dented bottom and a football sticker.'],
    ['found', 'Student ID card (Class 8)', 'id cards', 'School canteen', 1, 'Lunch break', 'Card with blue lanyard. Photo of a boy with glasses.'],
    ['lost', 'Casio scientific calculator', 'calculators', 'Room 204', 2, 'Maths period', 'Black fx-991, initials "R.K." scratched on the back.'],
    ['found', 'Set of 3 keys on a red ring', 'keys', 'Colony park bench', 0, 'Morning walk', 'Two small silver keys and one brass key, with a cricket bat keychain.'],
    ['lost', 'Science textbook, Grade 9', 'books', 'School library', 3, 'Afternoon', 'Blue cover, name written inside the first page.'],
    ['found', 'Green backpack', 'bags', 'Colony clubhouse', 2, 'Evening', 'Contains a pencil box and a notebook. No name tag.']
  ];

  var SAMPLES_MORE = [
    ['lost', 'Pink insulated bottle', 'water bottles', 'Bus stop near Gate 2', 1, '7:45 AM', 'Pink with a unicorn sticker on the lid.'],
    ['found', 'Staff ID card', 'id cards', 'Front office', 2, 'Morning', 'Green card holder. Handed in at the office.'],
    ['found', 'Graphing calculator', 'calculators', 'Exam hall', 3, 'After exam', 'Grey, slightly cracked corner.'],
    ['lost', 'Bike lock key', 'keys', 'Colony cycle stand', 1, 'Evening', 'Small key with a yellow rubber cap.'],
    ['found', 'Novel: The Hobbit', 'books', 'Bench near Block B', 4, 'Afternoon', 'Paperback with a bookmark at page 112.'],
    ['lost', 'Black drawstring PE bag', 'bags', 'Sports ground', 2, 'After practice', 'Contains white sports shoes size 6.'],
    ['lost', 'White wireless earbuds', 'electronics', 'School bus 5', 1, 'Afternoon', 'White charging case with a blue sticker.'],
    ['found', 'Umbrella', 'other', 'Colony gate', 0, 'Morning', 'Large black umbrella with a wooden handle.']
  ];

  // Sample ids are the same in every browser, so returned-status events line up.
  // Samples are local only and are never published.
  function makeSamples(rows, prefix) {
    return rows.map(function (r, i) {
      return {
        id: prefix + '-' + i,
        type: r[0], name: r[1], category: r[2], location: r[3],
        date: daysAgo(r[4]), time: r[5], description: r[6],
        createdAt: Date.now() - (i + 1) * 1000
      };
    });
  }

  // ---------- storage ----------
  function gget(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function gset(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* ignore */ } }

  var topic = (function () {
    var t = gget(KEY_TOPIC);
    return t && TOPIC_RE.test(t) ? t : DEFAULT_TOPIC;
  })();

  function roomKey(base) { return topic === DEFAULT_TOPIC ? base : base + '@' + topic; }
  function load(base, fallback) {
    try {
      var raw = localStorage.getItem(roomKey(base));
      if (raw === null) return fallback;
      var v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) { return fallback; }
  }
  function save(base, val) {
    try { localStorage.setItem(roomKey(base), JSON.stringify(val)); }
    catch (e) { toast('Could not save. Browser storage may be full or blocked.'); }
  }
  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

  var items, messages, statusMap, typeMap, outbox, cutoff, deleted;
  function loadRoom() {
    items = load(KEY_ITEMS, null);
    if (!Array.isArray(items)) {
      items = makeSamples(SAMPLES_MAIN, 's');
      save(KEY_ITEMS, items);
    }
    messages = load(KEY_MSGS, {});
    if (!isObj(messages)) messages = {};
    statusMap = load(KEY_STATUS, {});
    if (!isObj(statusMap)) statusMap = {};
    typeMap = load(KEY_TYPES, {});
    if (!isObj(typeMap)) typeMap = {};
    outbox = load(KEY_OUTBOX, []);
    if (!Array.isArray(outbox)) outbox = [];
    cutoff = Number(load(KEY_CUTOFF, 0)) || 0;
    deleted = load(KEY_DELETED, {});
    if (!isObj(deleted)) deleted = {};
  }

  var state = { type: 'all', category: 'all', query: '', archive: false, contactId: null };

  // ---------- helpers ----------
  function $(id) { return document.getElementById(id); }
  function catInfo(id) {
    for (var i = 0; i < CATEGORIES.length; i++) if (CATEGORIES[i].id === id) return CATEGORIES[i];
    return CATEGORIES[CATEGORIES.length - 1];
  }
  function validCategory(id) {
    return CATEGORIES.some(function (c) { return c.id === id; });
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function fmtDate(s) {
    var p = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    if (!p) return s || '';
    var d = new Date(+p[1], +p[2] - 1, +p[3]);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }
  var toastTimer;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 2600);
  }
  function newId(prefix) {
    return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  // Detects emails and phone-like numbers (7+ digits, ignoring separators).
  function hasContactInfo(text) {
    if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) return true;
    return (text.match(/[\d][\d\s().\-+]{5,}\d/g) || []).some(function (m) {
      return m.replace(/\D/g, '').length >= 7;
    });
  }
  function statusOf(it) {
    var s = statusMap[it.id];
    return s && s.status === 'returned' ? 'returned' : 'active';
  }
  function returnedAt(it) {
    var s = statusMap[it.id];
    return s ? s.ts : 0;
  }

  // ---------- theme ----------
  function applyTheme(t) {
    if (t === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  }
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  // ---------- sync (ntfy) ----------
  // Every change is an event posted to the shared topic. Every browser reads the
  // topic and merges events by id, so merging is idempotent and order-safe.
  function topicUrl() { return NTFY_BASE + topic; }
  function pollUrl() { return topicUrl() + '/json?poll=1&since=all'; }

  var lastSync = 0;
  var gen = 0; // bumped when the topic changes so in-flight requests for the old room are ignored
  function setSync(s) {
    var n = $('syncStatus');
    if (!n) return;
    n.className = 'sync ' + s;
    var waiting = outbox.length ? ' (' + outbox.length + ' waiting to send)' : '';
    if (s === 'ok') n.textContent = '● Live in "' + topic + '". Synced ' + new Date(lastSync).toLocaleTimeString() + waiting;
    else if (s === 'offline') n.textContent = '● Offline. Changes are saved here and will sync when reconnected' + waiting + '.';
    else n.textContent = '● Connecting to "' + topic + '"…';
  }

  function str(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
  var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  // Returns a clean item or null. Everything arriving from the topic is untrusted.
  function cleanItem(raw) {
    if (!isObj(raw)) return null;
    var it = {
      id: str(raw.id, 64),
      type: raw.type === 'found' ? 'found' : (raw.type === 'lost' ? 'lost' : ''),
      name: str(raw.name, 60),
      category: str(raw.category, 30),
      location: str(raw.location, 80),
      date: str(raw.date, 10),
      time: str(raw.time, 40),
      description: str(raw.description, 240),
      createdAt: num(raw.createdAt)
    };
    if (!ID_RE.test(it.id) || !it.type || !it.name || !it.location) return null;
    if (!validCategory(it.category) || !DATE_RE.test(it.date) || !it.createdAt) return null;
    if (hasContactInfo([it.name, it.location, it.time, it.description].join(' | '))) return null;
    return it;
  }

  // Applies one event. Returns true if local data changed.
  function applyEvent(ev) {
    if (!isObj(ev)) return false;
    if (ev.t === 'item') {
      var it = cleanItem(ev.item);
      if (!it || it.createdAt < cutoff || deleted[it.id]) return false;
      for (var i = 0; i < items.length; i++) if (items[i].id === it.id) return false;
      if (items.length >= MAX_ITEMS) return false;
      items.push(it);
      return true;
    }
    if (ev.t === 'status') {
      var id = str(ev.id, 64), ts = num(ev.ts);
      if (!ID_RE.test(id) || !ts || ts < cutoff || deleted[id]) return false;
      if (ev.status !== 'returned' && ev.status !== 'active') return false;
      var cur = statusMap[id];
      if (cur && cur.ts >= ts) return false;
      statusMap[id] = { status: ev.status, ts: ts };
      return true;
    }
    if (ev.t === 'type') {
      // Only lost -> found is allowed. The later timestamp wins.
      var tId = str(ev.id, 64), tTs = num(ev.ts);
      if (!ID_RE.test(tId) || !tTs || tTs < cutoff || deleted[tId] || ev.type !== 'found') return false;
      var tCur = typeMap[tId];
      if (tCur && tCur.ts >= tTs) return false;
      typeMap[tId] = { type: 'found', ts: tTs };
      return true;
    }
    if (ev.t === 'photo') {
      // Chunks are only buffered here. attachPhotos() joins complete sets onto their item.
      var pItem = str(ev.itemId, 64), pid = str(ev.pid, 64);
      var pn = num(ev.n), pi = num(ev.i), pd = typeof ev.d === 'string' ? ev.d : '';
      if (!ID_RE.test(pItem) || !ID_RE.test(pid)) return false;
      if (pn < 1 || pn > MAX_CHUNKS || Math.floor(pn) !== pn) return false;
      if (pi < 0 || pi >= pn || Math.floor(pi) !== pi) return false;
      if (!pd || pd.length > CHUNK_SIZE || !CHUNK_RE.test(pd)) return false;
      if (!photoParts[pItem] && Object.keys(photoParts).length >= MAX_ITEMS) return false;
      var sets = photoParts[pItem] || (photoParts[pItem] = {});
      var set = sets[pid] || (sets[pid] = { n: pn, parts: {} });
      if (set.n === pn) set.parts[pi] = pd;
      return false;
    }
    if (ev.t === 'msg') {
      var itemId = str(ev.itemId, 64), mid = str(ev.mid, 64);
      var message = str(ev.message, 400), pickup = str(ev.pickup, 120), at = num(ev.at);
      if (!ID_RE.test(itemId) || !ID_RE.test(mid) || !message || !at || at < cutoff || deleted[itemId]) return false;
      if (hasContactInfo(message + ' ' + pickup)) return false;
      var list = messages[itemId] || (messages[itemId] = []);
      if (list.length >= MAX_MSGS_PER_ITEM) return false;
      for (var j = 0; j < list.length; j++) if (list[j].mid === mid) return false;
      list.push({ mid: mid, message: message, pickup: pickup, at: at });
      list.sort(function (a, b) { return a.at - b.at; });
      return true;
    }
    return false;
  }

  var photoParts = {}; // itemId -> photoId -> { n, parts: { index: chunk } }, memory only

  // Joins complete chunk sets onto items that have no photo yet. Returns true if any item changed.
  function attachPhotos() {
    var changed = false;
    items.forEach(function (it) {
      if (it.photo || deleted[it.id]) return;
      var sets = photoParts[it.id];
      if (!sets) return;
      Object.keys(sets).some(function (pid) {
        var s = sets[pid];
        if (Object.keys(s.parts).length !== s.n) return false;
        var out = '';
        for (var i = 0; i < s.n; i++) out += s.parts[i];
        if (out.length > MAX_PHOTO || !PHOTO_RE.test(out)) return false;
        it.photo = out;
        changed = true;
        return true;
      });
    });
    return changed;
  }

  // Applies synced lost -> found flips to items. Returns true if any item changed.
  function applyTypeOverrides() {
    var changed = false;
    items.forEach(function (it) {
      if (it.type === 'lost' && typeMap[it.id] && !deleted[it.id]) { it.type = 'found'; changed = true; }
    });
    return changed;
  }

  function saveAll() {
    save(KEY_TYPES, typeMap);
    save(KEY_ITEMS, items);
    save(KEY_MSGS, messages);
    save(KEY_STATUS, statusMap);
    save(KEY_DELETED, deleted);
  }

  function publish(ev) {
    outbox.push(ev);
    save(KEY_OUTBOX, outbox);
    flushOutbox();
  }

  // Publishes the item without its photo, then the photo as ordered chunks.
  function publishItem(item) {
    var plain = {};
    Object.keys(item).forEach(function (k) { if (k !== 'photo') plain[k] = item[k]; });
    publish({ t: 'item', item: plain });
    if (!item.photo) return;
    var n = Math.ceil(item.photo.length / CHUNK_SIZE), pid = newId('p');
    for (var i = 0; i < n; i++) {
      publish({ t: 'photo', itemId: item.id, pid: pid, i: i, n: n, d: item.photo.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) });
    }
  }

  var flushing = false;
  function flushOutbox() {
    if (flushing || !outbox.length) return Promise.resolve();
    var g = gen, box = outbox, url = topicUrl();
    flushing = true;
    function next() {
      if (g !== gen) return Promise.resolve();
      if (!box.length) { flushing = false; return Promise.resolve(); }
      return fetch(url, { method: 'POST', body: JSON.stringify(box[0]) })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          if (g !== gen) return;
          box.shift();
          save(KEY_OUTBOX, box);
          return next();
        });
    }
    return next().catch(function () { if (g === gen) flushing = false; });
  }

  var polling = false;
  function poll() {
    if (polling) return Promise.resolve();
    polling = true;
    var g = gen;
    return fetch(pollUrl(), { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (text) {
        if (g !== gen) throw new Error('stale');
        var changed = false;
        text.split('\n').forEach(function (line) {
          line = line.trim();
          if (!line) return;
          var msg;
          try { msg = JSON.parse(line); } catch (e) { return; }
          if (!isObj(msg) || msg.event !== 'message' || typeof msg.message !== 'string') return;
          var ev;
          try { ev = JSON.parse(msg.message); } catch (e) { return; }
          if (applyEvent(ev)) changed = true;
        });
        if (attachPhotos()) changed = true;
        if (applyTypeOverrides()) changed = true;
        lastSync = Date.now();
        if (changed) {
          saveAll();
          render();
          if (!$('contactModal').hidden) renderThread();
        }
        return flushOutbox();
      })
      .then(function () { if (g === gen) setSync(outbox.length ? 'offline' : 'ok'); })
      .catch(function () { if (g === gen) setSync('offline'); })
      .then(function () { if (g === gen) polling = false; });
  }

  // One-time upgrade: publish posts and messages made before sync existed.
  function migrate() {
    if (load(KEY_MIGRATED, false)) return;
    items.forEach(function (it) {
      if (it.status === 'returned') {
        statusMap[it.id] = { status: 'returned', ts: it.returnedAt || Date.now() };
        publish({ t: 'status', id: it.id, status: 'returned', ts: statusMap[it.id].ts });
      }
      delete it.status; delete it.returnedAt;
      if (/^u-/.test(it.id) && ID_RE.test(it.id)) publishItem(it);
    });
    Object.keys(messages).forEach(function (itemId) {
      (messages[itemId] || []).forEach(function (m, i) {
        if (!m.mid) m.mid = 'old-' + (m.at || 0).toString(36) + '-' + i;
        if (ID_RE.test(itemId)) publish({ t: 'msg', itemId: itemId, mid: m.mid, message: m.message, pickup: m.pickup || '', at: m.at });
      });
    });
    saveAll();
    save(KEY_MIGRATED, true);
  }

  // ---------- rendering ----------
  function fillCategories() {
    var f = $('filterCategory');
    f.appendChild(new Option('All categories', 'all'));
    var form = $('formCategory');
    CATEGORIES.forEach(function (c) {
      f.appendChild(new Option(c.icon + ' ' + c.label, c.id));
      form.appendChild(new Option(c.icon + ' ' + c.label, c.id));
    });
  }

  function matches(it) {
    if (state.type !== 'all' && it.type !== state.type) return false;
    if (state.category !== 'all' && it.category !== state.category) return false;
    if (state.query) {
      var hay = (it.name + ' ' + it.location + ' ' + it.description + ' ' + it.category).toLowerCase();
      if (hay.indexOf(state.query) === -1) return false;
    }
    return true;
  }

  function render() {
    var active = items.filter(function (i) { return statusOf(i) === 'active'; });
    var returned = items.filter(function (i) { return statusOf(i) === 'returned'; });
    $('statActive').textContent = active.length;
    $('statLost').textContent = active.filter(function (i) { return i.type === 'lost'; }).length;
    $('statFound').textContent = active.filter(function (i) { return i.type === 'found'; }).length;
    $('statReturned').textContent = returned.length;

    var pool = state.archive ? returned : active;
    var shown = pool.filter(matches).sort(function (a, b) {
      return state.archive ? returnedAt(b) - returnedAt(a) : b.createdAt - a.createdAt;
    });

    $('listTitle').textContent = state.archive
      ? 'Returned archive (' + shown.length + ')'
      : 'Active listings (' + shown.length + ')';

    var list = $('list');
    list.textContent = '';
    var pools = {
      lost: active.filter(function (i) { return i.type === 'lost'; }),
      found: active.filter(function (i) { return i.type === 'found'; })
    };
    shown.forEach(function (it) {
      var m = state.archive ? [] : findMatches(it, pools[it.type === 'lost' ? 'found' : 'lost']);
      list.appendChild(card(it, m));
    });
    var empty = $('empty');
    empty.hidden = shown.length > 0;
    empty.textContent = state.archive
      ? 'Nothing in the returned archive yet. Use "Mark as returned" on an active listing.'
      : 'No items match. Try another filter or post a new item.';
  }

  // Photo area on a card. Shows a neutral placeholder when there is no (valid) photo.
  function media(it, c) {
    var box = el('div', 'media');
    function empty() {
      box.textContent = '';
      box.classList.add('empty');
      box.appendChild(el('span', 'media-icon', c.icon));
      box.appendChild(el('span', null, 'No photo'));
    }
    if (typeof it.photo === 'string' && it.photo.length <= MAX_PHOTO && PHOTO_RE.test(it.photo)) {
      var img = document.createElement('img');
      img.alt = 'Photo of ' + it.name;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', empty);
      img.src = it.photo;
      box.appendChild(img);
    } else {
      empty();
    }
    return box;
  }

  function card(it, matches) {
    var c = catInfo(it.category);
    var isRet = statusOf(it) === 'returned';
    var a = el('article', 'card ' + it.type + (isRet ? ' returned' : ''));
    a.dataset.id = it.id;
    a.appendChild(media(it, c));

    var head = el('div', 'card-head');
    head.appendChild(el('span', 'emoji', c.icon));
    var t = el('div');
    t.appendChild(el('h3', null, it.name));
    t.appendChild(el('div', 'cat', c.label));
    head.appendChild(t);
    var badges = el('div', 'badges');
    badges.appendChild(el('span', 'badge ' + it.type, it.type));
    if (isRet) badges.appendChild(el('span', 'badge returned', 'Returned'));
    head.appendChild(badges);
    a.appendChild(head);

    a.appendChild(el('p', 'meta', '📍 ' + it.location));
    a.appendChild(el('p', 'meta', '🗓 ' + fmtDate(it.date) + (it.time ? ' · ' + it.time : '')));
    if (it.description) a.appendChild(el('p', 'desc', it.description));
    if (isRet && returnedAt(it)) {
      a.appendChild(el('p', 'meta', '✅ Returned on ' + new Date(returnedAt(it)).toLocaleDateString()));
    }

    if (!isRet && matches && matches.length) {
      var ml = el('button', 'match-link');
      ml.type = 'button';
      var n = matches.length;
      ml.setAttribute('aria-label', n + ' possible ' + (n === 1 ? 'match' : 'matches') + '. Top: ' + matches[0].item.name);
      ml.appendChild(el('span', 'ml-count', '💡 ' + n + ' possible ' + (n === 1 ? 'match' : 'matches')));
      ml.appendChild(el('span', 'ml-top', matches[0].item.name));
      ml.addEventListener('click', function () { openMatches(it.id); });
      a.appendChild(ml);
    }

    var acts = el('div', 'card-actions');
    if (!isRet) {
      var mine = el('button', 'btn primary small', it.type === 'found' ? 'This is mine' : 'I found this');
      mine.type = 'button';
      mine.addEventListener('click', function () { openContact(it.id); });
      var done = el('button', 'btn ghost small', 'Mark as returned');
      done.type = 'button';
      done.addEventListener('click', function () { setStatus(it.id, 'returned'); });
      acts.appendChild(mine);
      acts.appendChild(done);
    } else {
      var back = el('button', 'btn ghost small', 'Move back to board');
      back.type = 'button';
      back.addEventListener('click', function () { setStatus(it.id, 'active'); });
      acts.appendChild(back);
    }
    a.appendChild(acts);
    return a;
  }

  // ---------- possible matches ----------
  // Suggests active listings of the opposite type using only public fields.
  // Score: same category 40, shared keywords up to 40, shared place words up to 24, close dates up to 15.
  var STOP = {};
  ('a an and the of in on at to for with from near by is it its my this that was were are be been or as but not no ' +
   'our your his her their there here lost found item items one two set has have had inside contains contain ' +
   'contained name written mark marks some very new old small big large left right piece').split(' ')
    .forEach(function (w) { STOP[w] = true; });
  var LOC_STOP = { block: true, room: true, area: true, side: true, school: true, colony: true };
  var MATCH_MIN = 55, MATCH_STRONG = 80, MATCH_MAX = 3;
  var tokCache = {};

  function toSet(text, isLoc) {
    var out = {};
    String(text || '').toLowerCase().split(/[^a-z0-9]+/).forEach(function (w) {
      if (w.length < 3 || STOP[w] || (isLoc && LOC_STOP[w])) return;
      if (w.length > 3 && /s$/.test(w) && !/ss$/.test(w)) w = w.slice(0, -1);
      out[w] = true;
    });
    return out;
  }
  function dayNum(s) {
    var p = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return p ? Date.UTC(+p[1], +p[2] - 1, +p[3]) / 86400000 : NaN;
  }
  function tokensFor(it) {
    var sig = it.name + '|' + it.description + '|' + it.location + '|' + it.date;
    var c = tokCache[it.id];
    if (c && c.sig === sig) return c;
    c = { sig: sig, name: toSet(it.name), desc: toSet(it.description), loc: toSet(it.location, true), day: dayNum(it.date) };
    c.all = {};
    Object.keys(c.name).concat(Object.keys(c.desc)).forEach(function (t) { c.all[t] = true; });
    tokCache[it.id] = c;
    return c;
  }

  function scoreMatch(a, b) {
    var ta = tokensFor(a), tb = tokensFor(b);
    var sameCat = a.category === b.category;
    var total = sameCat ? 40 : 0;

    var kw = 0, words = [];
    Object.keys(ta.all).forEach(function (t) {
      if (!tb.all[t]) return;
      var bothNames = ta.name[t] && tb.name[t];
      kw += bothNames ? 12 : 5;
      if (bothNames) words.unshift(t); else words.push(t);
    });
    kw = Math.min(kw, 40);

    var locPts = 0, places = [];
    Object.keys(ta.loc).forEach(function (t) {
      if (tb.loc[t]) { locPts += 12; places.push(t); }
    });
    locPts = Math.min(locPts, 24);

    var datePts = 0, diff = Math.abs(ta.day - tb.day);
    if (isFinite(diff)) datePts = diff <= 1 ? 15 : diff <= 3 ? 10 : diff <= 7 ? 5 : 0;

    total += kw + locPts + datePts;
    if (total < MATCH_MIN || !(sameCat || kw >= 17)) return null;

    var reasons = [];
    if (sameCat) reasons.push('Same category');
    if (words.length) reasons.push('Shared: ' + words.slice(0, 3).join(', '));
    if (places.length) reasons.push('Place: ' + places.slice(0, 2).join(', '));
    if (datePts) reasons.push(diff === 0 ? 'Same day' : diff === 1 ? '1 day apart' : Math.round(diff) + ' days apart');
    return { item: b, score: total, reasons: reasons };
  }

  function findMatches(it, pool) {
    var out = [];
    pool.forEach(function (b) {
      if (b.id === it.id || b.type === it.type || statusOf(b) !== 'active') return;
      var m = scoreMatch(it, b);
      if (m) out.push(m);
    });
    out.sort(function (x, y) { return y.score - x.score || y.item.createdAt - x.item.createdAt; });
    return out.slice(0, MATCH_MAX);
  }

  function openMatches(id) {
    var it = find(id);
    if (!it) return;
    var opposite = it.type === 'lost' ? 'found' : 'lost';
    var pool = items.filter(function (i) { return i.type === opposite && statusOf(i) === 'active'; });
    var matches = findMatches(it, pool);
    $('matchesFor').textContent = (it.type === 'lost' ? 'Lost: ' : 'Found: ') + it.name;
    var ul = $('matchesList');
    ul.textContent = '';
    matches.forEach(function (m) { ul.appendChild(matchCard(m)); });
    $('matchesEmpty').hidden = matches.length > 0;
    openModal($('matchesModal'), true);
  }

  function matchCard(m) {
    var b = m.item, c = catInfo(b.category);
    var li = el('li', 'match-card ' + b.type);

    var head = el('div', 'match-head');
    if (typeof b.photo === 'string' && b.photo.length <= MAX_PHOTO && PHOTO_RE.test(b.photo)) {
      var img = document.createElement('img');
      img.className = 'match-thumb';
      img.alt = '';
      img.src = b.photo;
      head.appendChild(img);
    } else {
      head.appendChild(el('span', 'match-thumb icon', c.icon));
    }
    var t = el('div', 'match-title');
    t.appendChild(el('strong', null, b.name));
    t.appendChild(el('span', 'meta', '📍 ' + b.location + ' · ' + fmtDate(b.date)));
    head.appendChild(t);
    head.appendChild(el('span', 'badge ' + b.type, b.type));
    li.appendChild(head);

    var strong = m.score >= MATCH_STRONG;
    var tags = el('div', 'reasons');
    tags.appendChild(el('span', 'strength ' + (strong ? 'strong' : 'good'), strong ? 'Strong match' : 'Good match'));
    m.reasons.forEach(function (r) { tags.appendChild(el('span', 'reason', r)); });
    li.appendChild(tags);

    var acts = el('div', 'card-actions');
    var view = el('button', 'btn ghost small', 'View listing');
    view.type = 'button';
    view.addEventListener('click', function () { closeModal($('matchesModal')); jumpTo(b.id); });
    var contact = el('button', 'btn primary small', b.type === 'found' ? 'This is mine' : 'I found this');
    contact.type = 'button';
    contact.addEventListener('click', function () { closeModal($('matchesModal')); openContact(b.id); });
    acts.appendChild(view);
    acts.appendChild(contact);
    li.appendChild(acts);
    return li;
  }

  // Clears filters so the listing is visible, then scrolls to it and highlights it.
  function jumpTo(id) {
    state.type = 'all'; state.category = 'all'; state.query = ''; state.archive = false;
    $('filterCategory').value = 'all';
    $('search').value = '';
    $('toggleArchive').checked = false;
    syncChips();
    render();
    var node = null;
    Array.prototype.forEach.call($('list').children, function (c) { if (c.dataset.id === id) node = c; });
    if (!node) return;
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.classList.add('flash');
    setTimeout(function () { node.classList.remove('flash'); }, 2200);
  }

  // ---------- actions ----------
  function find(id) {
    for (var i = 0; i < items.length; i++) if (items[i].id === id) return items[i];
    return null;
  }
  function setStatus(id, status) {
    if (!find(id)) return;
    var ts = Math.max(Date.now(), ((statusMap[id] || {}).ts || 0) + 1);
    statusMap[id] = { status: status, ts: ts };
    save(KEY_STATUS, statusMap);
    publish({ t: 'status', id: id, status: status, ts: ts });
    render();
    toast(status === 'returned' ? 'Moved to the returned archive for everyone.' : 'Back on the active board.');
  }

  // ---------- modals ----------
  var lastFocus = null;
  function openModal(m, noFocus) {
    lastFocus = document.activeElement;
    m.hidden = false;
    document.body.style.overflow = 'hidden';
    if (noFocus) return;
    var first = m.querySelector('input:not([type=radio]), select, textarea');
    if (first) setTimeout(function () { first.focus(); }, 30);
  }
  function closeModal(m) {
    m.hidden = true;
    document.body.style.overflow = '';
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function openPost() {
    var f = $('postForm');
    f.reset();
    f.date.value = daysAgo(0);
    f.date.max = daysAgo(0);
    $('postError').hidden = true;
    clearPhoto();
    openModal($('postModal'));
  }

  function submitPost(e) {
    e.preventDefault();
    var f = e.target;
    var err = $('postError');
    var data = {
      type: f.type.value,
      name: f.name.value.trim(),
      category: f.category.value,
      location: f.location.value.trim(),
      date: f.date.value,
      time: f.time.value.trim(),
      description: f.description.value.trim()
    };
    var problem = '';
    if (!data.name) problem = 'Please enter the item name.';
    else if (!data.location) problem = 'Please enter where it was lost or found.';
    else if (!data.date) problem = 'Please choose a date.';
    else if (photoBusy) problem = 'Your photo is still being prepared. Try again in a moment.';
    else if (hasContactInfo([data.name, data.location, data.time, data.description].join(' | '))) {
      problem = 'Please remove phone numbers or email addresses. Use the "This is mine" button for contact.';
    }
    if (problem) { err.textContent = problem; err.hidden = false; return; }
    err.hidden = true;

    var item = {
      id: newId('u'),
      type: data.type, name: data.name, category: data.category, location: data.location,
      date: data.date, time: data.time, description: data.description,
      createdAt: Date.now()
    };
    if (pendingPhoto) item.photo = pendingPhoto;
    items.unshift(item);
    save(KEY_ITEMS, items);
    publishItem(item);
    clearPhoto();
    closeModal($('postModal'));
    state.archive = false;
    $('toggleArchive').checked = false;
    render();
    toast('Posted to the shared board.');
  }

  // Flips an active lost item to found and publishes the change. Found items are never changed.
  function flipToFound(id) {
    var it = find(id);
    if (!it || it.type !== 'lost' || statusOf(it) !== 'active') return false;
    var ts = Math.max(Date.now(), ((typeMap[id] || {}).ts || 0) + 1, (it.createdAt || 0) + 1);
    typeMap[id] = { type: 'found', ts: ts };
    it.type = 'found';
    save(KEY_TYPES, typeMap);
    save(KEY_ITEMS, items);
    publish({ t: 'type', id: id, type: 'found', ts: ts });
    return true;
  }

  function openContact(id) {
    var it = find(id);
    if (!it) return;
    state.contactId = id;
    $('contactItem').textContent = (it.type === 'found' ? 'Found: ' : 'Lost: ') + it.name;
    var isFound = it.type === 'found';
    $('contactTitle').textContent = isFound ? 'This is mine' : 'I found this';
    $('contactForm').message.placeholder = isFound
      ? 'Describe something only the owner would know (a sticker, scratch, contents).'
      : "Share where and when you found it, or ask a quick question to confirm it's theirs.";
    $('contactForm').reset();
    $('contactError').hidden = true;
    $('contactOk').hidden = true;
    renderThread();
    openModal($('contactModal'));
  }

  function renderThread() {
    var list = messages[state.contactId] || [];
    var ul = $('threadList');
    ul.textContent = '';
    list.forEach(function (m) {
      var li = el('li');
      li.appendChild(el('small', null, new Date(m.at).toLocaleString()));
      li.appendChild(el('div', null, m.message));
      if (m.pickup) li.appendChild(el('div', null, 'Pickup note: ' + m.pickup));
      ul.appendChild(li);
    });
    $('thread').hidden = list.length === 0;
  }

  function submitContact(e) {
    e.preventDefault();
    var f = e.target;
    var err = $('contactError');
    var ok = $('contactOk');
    var message = f.message.value.trim();
    var pickup = f.pickup.value.trim();
    ok.hidden = true;
    if (!message) { err.textContent = 'Please write a message.'; err.hidden = false; return; }
    if (hasContactInfo(message + ' ' + pickup)) {
      err.textContent = 'Please remove phone numbers or email addresses to stay safe.';
      err.hidden = false; return;
    }
    err.hidden = true;
    var id = state.contactId;
    var m = { mid: newId('m'), message: message, pickup: pickup, at: Date.now() };
    if (!messages[id]) messages[id] = [];
    messages[id].push(m);
    save(KEY_MSGS, messages);
    publish({ t: 'msg', itemId: id, mid: m.mid, message: m.message, pickup: m.pickup, at: m.at });
    f.reset();
    renderThread();
    // Someone replying "I found this" on a lost item turns it into a found item for everyone.
    var flipped = flipToFound(id);
    if (flipped) {
      $('contactItem').textContent = 'Found: ' + find(id).name;
      render();
    }
    ok.textContent = flipped
      ? 'Message sent. This item is now marked as Found.'
      : 'Message sent to the poster through the board.';
    ok.hidden = false;
  }

  // ---------- photo upload ----------
  var pendingPhoto = '';
  var photoBusy = false;
  var photoToken = 0;

  function photoError(msg) {
    var p = $('photoError');
    p.textContent = msg || '';
    p.hidden = !msg;
  }
  function clearPhoto() {
    photoToken++;
    pendingPhoto = '';
    photoBusy = false;
    $('photoInput').value = '';
    $('photoPreview').hidden = true;
    $('photoThumb').removeAttribute('src');
    $('photoBtn').textContent = '📷 Add photo';
    photoError('');
  }

  // Scales the image down and re-encodes as JPEG until it fits MAX_PHOTO characters.
  function compressImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) { reject(new Error('Could not read that image.')); return; }
        var canvas = document.createElement('canvas');
        var ctx = canvas.getContext('2d');
        var sizes = PHOTO_WIDTHS, quals = PHOTO_QUALITIES;
        for (var s = 0; s < sizes.length; s++) {
          var scale = Math.min(1, sizes[s] / w, PHOTO_MAX_HEIGHT / h);
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          for (var q = 0; q < quals.length; q++) {
            var out = canvas.toDataURL('image/jpeg', quals[q]);
            if (out.length <= MAX_PHOTO && PHOTO_RE.test(out)) { resolve(out); return; }
          }
        }
        reject(new Error('That photo is too detailed to shrink. Try a simpler one.'));
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('Could not read that image. Try a JPEG or PNG.'));
      };
      img.src = url;
    });
  }

  function onPhotoChosen(e) {
    var file = e.target.files && e.target.files[0];
    var token = ++photoToken;
    pendingPhoto = '';
    $('photoPreview').hidden = true;
    photoError('');
    if (!file) { photoBusy = false; return; }
    if (!/^image\//.test(file.type)) { photoBusy = false; photoError('Please choose an image file.'); e.target.value = ''; return; }
    if (file.size > MAX_SOURCE_BYTES) { photoBusy = false; photoError('That image is too large. Choose one under 20 MB.'); e.target.value = ''; return; }
    photoBusy = true;
    $('photoBtn').textContent = 'Preparing photo…';
    compressImage(file).then(function (dataUrl) {
      if (token !== photoToken) return;
      pendingPhoto = dataUrl;
      photoBusy = false;
      $('photoThumb').src = dataUrl;
      $('photoPreview').hidden = false;
      $('photoBtn').textContent = '📷 Change photo';
    }).catch(function (err) {
      if (token !== photoToken) return;
      photoBusy = false;
      $('photoInput').value = '';
      $('photoBtn').textContent = '📷 Add photo';
      photoError(err && err.message ? err.message : 'Could not use that photo.');
    });
  }

  // ---------- settings ----------
  function openSettings() {
    var theme = currentTheme();
    document.querySelectorAll('input[name="theme"]').forEach(function (r) { r.checked = r.value === theme; });
    $('topicInput').value = topic;
    $('topicError').hidden = true;
    openModal($('settingsModal'), true);
  }

  function addSamples() {
    var have = {};
    items.forEach(function (i) { have[i.id] = true; });
    var fresh = makeSamples(SAMPLES_MORE, 'm').filter(function (s) { return !have[s.id] && !deleted[s.id]; });
    if (!fresh.length) { toast('All extra samples are already on the board.'); return; }
    items = items.concat(fresh);
    save(KEY_ITEMS, items);
    render();
    toast('Added ' + fresh.length + ' sample items on this device.');
  }

  // Deletes only returned items (and their messages) on this device. Active listings are untouched.
  function clearReturned() {
    var gone = items.filter(function (i) { return statusOf(i) === 'returned'; });
    if (!gone.length) { toast('The returned archive is already empty.'); return; }
    if (!window.confirm('Permanently delete ' + gone.length + ' returned item' + (gone.length === 1 ? '' : 's') +
      ' and their messages from this device? Active Lost and Found listings are not affected. This cannot be undone.')) return;
    gone.forEach(function (i) {
      deleted[i.id] = true;
      delete messages[i.id];
      delete statusMap[i.id];
      delete typeMap[i.id];
    });
    items = items.filter(function (i) { return !deleted[i.id]; });
    saveAll();
    render();
    toast('Cleared ' + gone.length + ' returned item' + (gone.length === 1 ? '' : 's') + '.');
  }

  // Reset affects this browser only. It never deletes anything for other users.
  function resetBoard() {
    if (!window.confirm('Reset this device to the original sample items? Posts and messages already shared will be hidden here. Other users are not affected.')) return;
    cutoff = Date.now();
    save(KEY_CUTOFF, cutoff);
    items = makeSamples(SAMPLES_MAIN, 's');
    messages = {};
    statusMap = {};
    typeMap = {};
    deleted = {};
    outbox = [];
    saveAll();
    save(KEY_OUTBOX, outbox);
    state.type = 'all'; state.category = 'all'; state.query = ''; state.archive = false;
    $('filterCategory').value = 'all';
    $('search').value = '';
    $('toggleArchive').checked = false;
    syncChips();
    render();
    toast('Board reset on this device.');
  }

  function switchTopic(next) {
    gen++;                // ignore any in-flight requests for the old room
    polling = false;
    flushing = false;
    topic = next;
    gset(KEY_TOPIC, topic);
    loadRoom();
    photoParts = {};
    tokCache = {};
    state.contactId = null;
    state.type = 'all'; state.category = 'all'; state.query = ''; state.archive = false;
    $('filterCategory').value = 'all';
    $('search').value = '';
    $('toggleArchive').checked = false;
    syncChips();
    migrate();
    render();
    setSync('connecting');
    poll();
  }

  function submitTopic(e) {
    e.preventDefault();
    var err = $('topicError');
    var next = $('topicInput').value.trim();
    if (!TOPIC_RE.test(next)) {
      err.textContent = 'Use 1 to 64 letters, numbers, hyphens or underscores. No spaces.';
      err.hidden = false;
      return;
    }
    err.hidden = true;
    if (next === topic) { toast('You are already on this topic.'); return; }
    switchTopic(next);
    closeModal($('settingsModal'));
    toast('Switched to "' + next + '".');
  }

  function syncChips() {
    document.querySelectorAll('.chip').forEach(function (c) {
      c.classList.toggle('active', c.dataset.type === state.type);
      c.setAttribute('aria-pressed', c.dataset.type === state.type ? 'true' : 'false');
    });
  }

  // ---------- wiring ----------
  loadRoom();
  fillCategories();
  syncChips();

  document.querySelectorAll('.chip').forEach(function (c) {
    c.addEventListener('click', function () {
      state.type = c.dataset.type;
      syncChips();
      render();
    });
  });
  $('filterCategory').addEventListener('change', function (e) { state.category = e.target.value; render(); });
  $('search').addEventListener('input', function (e) { state.query = e.target.value.trim().toLowerCase(); render(); });
  $('toggleArchive').addEventListener('change', function (e) { state.archive = e.target.checked; render(); });
  $('openPost').addEventListener('click', openPost);
  $('openSettings').addEventListener('click', openSettings);
  $('postForm').addEventListener('submit', submitPost);
  $('photoInput').addEventListener('change', onPhotoChosen);
  $('photoRemove').addEventListener('click', clearPhoto);
  $('contactForm').addEventListener('submit', submitContact);
  $('topicForm').addEventListener('submit', submitTopic);
  $('topicDefault').addEventListener('click', function () { $('topicInput').value = DEFAULT_TOPIC; });
  $('addSamples').addEventListener('click', addSamples);
  $('clearReturned').addEventListener('click', clearReturned);
  $('resetBoard').addEventListener('click', resetBoard);
  document.querySelectorAll('input[name="theme"]').forEach(function (r) {
    r.addEventListener('change', function () {
      if (!r.checked) return;
      applyTheme(r.value);
      gset(KEY_THEME, r.value);
    });
  });

  var MODALS = [$('postModal'), $('contactModal'), $('settingsModal'), $('matchesModal')];
  MODALS.forEach(function (m) {
    m.addEventListener('click', function (e) {
      if (e.target === m || e.target.hasAttribute('data-close')) closeModal(m);
    });
  });
  $('contactModal').classList.add('drawer-wrap');
  $('matchesModal').classList.add('drawer-wrap');
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    MODALS.forEach(function (m) { if (!m.hidden) closeModal(m); });
  });

  migrate();
  render();
  setSync('connecting');
  poll();
  setInterval(function () { if (!document.hidden) poll(); }, POLL_MS);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });
  window.addEventListener('online', poll);
})();
