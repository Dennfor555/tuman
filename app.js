'use strict';
/*
 * Туман — карта, которая открывается там, где ты побывал.
 *
 * Как устроено:
 *  - Мир разбит на клетки CELL×CELL метров (в проекции Меркатора). Открытая клетка = строка "x,y".
 *  - Прогресс (клетки, опыт, районы) хранится в IndexedDB на телефоне + резервная копия файлом.
 *  - У сохранения есть номер версии и миграции: при добавлении новых фишек старый прогресс
 *    переводится в новый формат, а перед миграцией делается копия старого сохранения.
 *  - Районы берутся из OpenStreetMap (Nominatim): граница района → % открытых клеток внутри.
 */

// ===================== Константы =====================
const SAVE_VERSION = 1;          // увеличивай при изменении формата сохранения + добавь миграцию ниже
const CELL = 40;                 // размер клетки в метрах Меркатора (≈ 23–40 м на земле)
const EARTH_R = 6378137;
const MAX_ACCURACY_M = 60;       // точки GPS хуже этой точности не открывают туман
const SIM = new URLSearchParams(location.search).has('sim'); // режим теста: тап по карте = "я здесь"

// ===================== Миграции сохранения =====================
// Пример на будущее:
//   1: (s) => { s.coins = 0; s.version = 2; return s; },
const MIGRATIONS = {};

function freshState() {
  return {
    version: SAVE_VERSION,
    createdAt: Date.now(),
    cells: [],                  // открытые клетки
    xp: 0,
    stats: { distanceM: 0 },
    districts: {},              // id -> { name, total, explored }
    settings: { wake: false },
    features: {},               // место для будущих фишек (каждая хранит своё состояние здесь)
  };
}

function migrate(s) {
  while ((s.version || 0) < SAVE_VERSION) {
    const v = s.version || 0;
    const m = MIGRATIONS[v];
    if (!m) throw new Error('Нет миграции с версии ' + v);
    s = m(s);
  }
  // мягко добавляем недостающие поля (на случай новых полей без смены версии)
  const base = freshState();
  for (const k of Object.keys(base)) if (s[k] === undefined) s[k] = base[k];
  return s;
}

// ===================== Хранилище (IndexedDB) =====================
let _db;
function idb() {
  if (_db) return Promise.resolve(_db);
  return new Promise((res, rej) => {
    const r = indexedDB.open('fogmap', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => { _db = r.result; res(_db); };
    r.onerror = () => rej(r.error);
  });
}
async function dbGet(k) {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction('kv').objectStore('kv').get(k);
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
  });
}
async function dbSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(v, k);
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  });
}

// ===================== Состояние =====================
let state = freshState();
let cellSet = new Set();
let saveTimer = null;

async function loadState() {
  let raw = await dbGet('save');
  if (!raw) {
    // запасной вариант — localStorage (если IndexedDB когда-то очистилась)
    try { raw = JSON.parse(localStorage.getItem('fogmap_backup') || 'null'); } catch (_) {}
  }
  if (raw) {
    if ((raw.version || 0) < SAVE_VERSION) await dbSet('save_backup_v' + (raw.version || 0), raw);
    state = migrate(raw);
  }
  cellSet = new Set(state.cells);
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 1500);
}
async function saveNow() {
  clearTimeout(saveTimer);
  state.cells = Array.from(cellSet);
  state.savedAt = Date.now();
  try {
    await dbSet('save', state);
    try { localStorage.setItem('fogmap_backup', JSON.stringify(state)); } catch (_) { /* может не влезть — не страшно */ }
  } catch (e) { console.error('save failed', e); }
}
document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
window.addEventListener('pagehide', saveNow);

// ===================== Прокачка =====================
const levelFromXp = (xp) => Math.floor(Math.sqrt(xp / 40)) + 1;
const xpForLevel = (lvl) => 40 * (lvl - 1) * (lvl - 1);

// Перки открываются по уровням. Новые фишки добавляются сюда — прогресс не затрагивается.
const PERKS = [
  { lvl: 1,  name: 'Радиус обзора 50 м' },
  { lvl: 3,  name: 'Радиус обзора 60 м' },
  { lvl: 5,  name: 'Радиус обзора 70 м' },
  { lvl: 8,  name: 'Радиус обзора 85 м' },
  { lvl: 12, name: 'Радиус обзора 100 м' },
  { lvl: 15, name: 'Скоро: туман на карте мира, сундуки, задания…' },
];
function revealRadius() {
  const l = levelFromXp(state.xp);
  if (l >= 12) return 100;
  if (l >= 8) return 85;
  if (l >= 5) return 70;
  if (l >= 3) return 60;
  return 50;
}

// ===================== Геометрия =====================
const toRad = (d) => d * Math.PI / 180;
function proj(lat, lng) {
  return [EARTH_R * toRad(lng), EARTH_R * Math.log(Math.tan(Math.PI / 4 + toRad(lat) / 2))];
}
function haversine(a, b) {
  const dLat = toRad(b[0] - a[0]), dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
const cellKey = (cx, cy) => cx + ',' + cy;

// ===================== Карта =====================
const map = L.map('map', {
  zoomControl: false,
  zoomAnimation: false,      // туман перерисовывается синхронно с картой
  attributionControl: true,
  worldCopyJump: true,
}).setView([55.751, 37.618], 15);

L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);

const fogPane = map.createPane('fog');
fogPane.style.zIndex = 450;
fogPane.style.pointerEvents = 'none';
map.createPane('outline').style.zIndex = 460;
map.createPane('me').style.zIndex = 650;

// ---------- Слой тумана ----------
const fogCanvas = L.DomUtil.create('canvas', '', map.getPane('fog'));
const fogCtx = fogCanvas.getContext('2d');
const lowCanvas = document.createElement('canvas'); // уменьшенная копия → мягкие края
const lowCtx = lowCanvas.getContext('2d');
const LOW = 5;
let fogQueued = false;

function queueFog() {
  if (fogQueued) return;
  fogQueued = true;
  requestAnimationFrame(() => { fogQueued = false; drawFog(); });
}

function drawFog() {
  const size = map.getSize();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (fogCanvas.width !== size.x * dpr || fogCanvas.height !== size.y * dpr) {
    fogCanvas.width = size.x * dpr; fogCanvas.height = size.y * dpr;
    fogCanvas.style.width = size.x + 'px'; fogCanvas.style.height = size.y + 'px';
  }
  L.DomUtil.setPosition(fogCanvas, map.containerPointToLayerPoint([0, 0]));

  const lw = Math.ceil(size.x / LOW), lh = Math.ceil(size.y / LOW);
  if (lowCanvas.width !== lw || lowCanvas.height !== lh) { lowCanvas.width = lw; lowCanvas.height = lh; }

  // туман
  lowCtx.globalCompositeOperation = 'source-over';
  lowCtx.clearRect(0, 0, lw, lh);
  lowCtx.fillStyle = 'rgba(14, 18, 26, 0.9)';
  lowCtx.fillRect(0, 0, lw, lh);

  // вырезаем открытые клетки
  lowCtx.globalCompositeOperation = 'destination-out';
  lowCtx.fillStyle = '#000';
  const scale = 256 * Math.pow(2, map.getZoom()) / (2 * Math.PI * EARTH_R) / LOW; // px на метр Меркатора
  const nw = map.containerPointToLatLng([0, 0]);
  const se = map.containerPointToLatLng([size.x, size.y]);
  const [x0, y0] = proj(nw.lat, nw.lng);
  const [x1, y1] = proj(se.lat, se.lng);
  const cx0 = Math.floor(x0 / CELL) - 1, cx1 = Math.floor(x1 / CELL) + 1;
  const cy0 = Math.floor(y1 / CELL) - 1, cy1 = Math.floor(y0 / CELL) + 1;
  const cpx = CELL * scale;
  const r = cpx * 0.75;

  const drawCell = (cx, cy) => {
    const sx = ((cx + 0.5) * CELL - x0) * scale;
    const sy = (y0 - (cy + 0.5) * CELL) * scale;
    if (r < 1.5) { lowCtx.fillRect(sx - cpx / 2, sy - cpx / 2, Math.max(cpx, 1), Math.max(cpx, 1)); }
    else { lowCtx.beginPath(); lowCtx.arc(sx, sy, r, 0, Math.PI * 2); lowCtx.fill(); }
  };

  const range = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
  if (range < cellSet.size) {
    for (let cx = cx0; cx <= cx1; cx++)
      for (let cy = cy0; cy <= cy1; cy++)
        if (cellSet.has(cellKey(cx, cy))) drawCell(cx, cy);
  } else {
    for (const k of cellSet) {
      const i = k.indexOf(',');
      const cx = +k.slice(0, i), cy = +k.slice(i + 1);
      if (cx >= cx0 && cx <= cx1 && cy >= cy0 && cy <= cy1) drawCell(cx, cy);
    }
  }

  fogCtx.setTransform(1, 0, 0, 1, 0, 0);
  fogCtx.clearRect(0, 0, fogCanvas.width, fogCanvas.height);
  fogCtx.imageSmoothingEnabled = true;
  fogCtx.imageSmoothingQuality = 'high';
  fogCtx.drawImage(lowCanvas, 0, 0, lw, lh, 0, 0, lw * LOW * dpr, lh * LOW * dpr);
}
map.on('move zoom resize viewreset', queueFog);

// ---------- Маркер "я" ----------
const meMarker = L.marker([0, 0], {
  pane: 'me', interactive: false,
  icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }),
});
const accCircle = L.circle([0, 0], { pane: 'me', radius: 10, color: '#2f81f7', weight: 1, fillOpacity: 0.12, interactive: false });
let districtOutline = null;

// ===================== Открытие тумана =====================
function revealAt(lat, lng) {
  const [mx, my] = proj(lat, lng);
  const rM = revealRadius() / Math.cos(toRad(lat)); // метры на земле → метры Меркатора
  const cr = Math.ceil(rM / CELL);
  const ccx = Math.floor(mx / CELL), ccy = Math.floor(my / CELL);
  const added = [];
  for (let dx = -cr; dx <= cr; dx++) {
    for (let dy = -cr; dy <= cr; dy++) {
      const cx = ccx + dx, cy = ccy + dy;
      const ex = (cx + 0.5) * CELL - mx, ey = (cy + 0.5) * CELL - my;
      if (ex * ex + ey * ey > rM * rM) continue;
      const k = cellKey(cx, cy);
      if (!cellSet.has(k)) { cellSet.add(k); added.push([cx, cy]); }
    }
  }
  if (!added.length) return;

  const lvlBefore = levelFromXp(state.xp);
  state.xp += added.length;
  const lvlAfter = levelFromXp(state.xp);
  if (lvlAfter > lvlBefore) toast('Уровень ' + lvlAfter + '!' + perkText(lvlAfter));

  // учёт в районах
  for (const id in polys) {
    const p = polys[id];
    let n = 0;
    for (const [cx, cy] of added) if (cellInPoly(cx, cy, p)) n++;
    if (n && state.districts[id]) state.districts[id].explored += n;
  }

  queueFog();
  updateHud();
  scheduleSave();
}
function perkText(lvl) {
  const p = PERKS.find((x) => x.lvl === lvl);
  return p ? '\n' + p.name : '';
}

// ===================== Районы (OpenStreetMap / Nominatim) =====================
const polys = {};          // id -> { rings: [[[x,y]...]...] (Меркатор), bbox }
let currentDistrict = null;
let lastGeocode = 0, geocodeBusy = false;
const noSmaller = new Set(); // места, где район мельче уже искали

function prepPoly(geojson) {
  const polygons = geojson.type === 'Polygon' ? [geojson.coordinates] : geojson.coordinates;
  const out = { polygons: [], bbox: [Infinity, Infinity, -Infinity, -Infinity], area: 0 };
  for (const poly of polygons) {
    const rings = poly.map((ring) => ring.map(([lng, lat]) => proj(lat, lng)));
    rings.forEach((ring, i) => {
      let a = 0;
      for (let j = 0, k = ring.length - 1; j < ring.length; k = j++) {
        a += (ring[k][0] * ring[j][1] - ring[j][0] * ring[k][1]);
        const [x, y] = ring[j];
        if (x < out.bbox[0]) out.bbox[0] = x; if (y < out.bbox[1]) out.bbox[1] = y;
        if (x > out.bbox[2]) out.bbox[2] = x; if (y > out.bbox[3]) out.bbox[3] = y;
      }
      out.area += (i === 0 ? 1 : -1) * Math.abs(a / 2);
    });
    out.polygons.push(rings);
  }
  return out;
}
function ringContains(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function pointInPoly(p, x, y) {
  const b = p.bbox;
  if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return false;
  for (const rings of p.polygons) {
    if (!ringContains(rings[0], x, y)) continue;
    let hole = false;
    for (let i = 1; i < rings.length; i++) if (ringContains(rings[i], x, y)) { hole = true; break; }
    if (!hole) return true;
  }
  return false;
}
const cellInPoly = (cx, cy, p) => pointInPoly(p, (cx + 0.5) * CELL, (cy + 0.5) * CELL);

function countExplored(p) {
  let n = 0;
  for (const k of cellSet) {
    const i = k.indexOf(',');
    if (cellInPoly(+k.slice(0, i), +k.slice(i + 1), p)) n++;
  }
  return n;
}

async function loadPolys() {
  for (const id of Object.keys(state.districts)) {
    const g = await dbGet('poly:' + id);
    if (g) polys[id] = prepPoly(g);
  }
}

async function updateDistrict(lat, lng) {
  const [x, y] = proj(lat, lng);
  // уже знаем район, в котором стоим? берём самый маленький из подходящих
  let best = null;
  for (const id in polys) {
    if (pointInPoly(polys[id], x, y) && (!best || polys[id].area < polys[best].area)) best = id;
  }
  if (best) setCurrentDistrict(best);
  // если нашли только большой город — пробуем найти район поменьше (но не чаще раза на ~1 км)
  const spot = Math.round(lat * 100) + ':' + Math.round(lng * 100);
  if (best && (polys[best].area < 60e6 || noSmaller.has(spot))) return;
  if (geocodeBusy || Date.now() - lastGeocode < 20000) return; // бережём бесплатный сервис
  noSmaller.add(spot);
  geocodeBusy = true; lastGeocode = Date.now();
  const NOM = 'https://nominatim.openstreetmap.org';
  const pause = () => new Promise((res) => setTimeout(res, 1100)); // правило Nominatim: не чаще 1 запроса/сек
  const isArea = (g) => g && (g.type === 'Polygon' || g.type === 'MultiPolygon');
  try {
    // 1) адрес точки → названия районов от мелкого к крупному
    const a = await fetch(`${NOM}/reverse?format=jsonv2&accept-language=ru&zoom=18&lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}`).then((r) => r.json());
    const ad = a.address || {};
    const city = ad.city || ad.town || ad.village || '';
    const names = [ad.suburb, ad.city_district, ad.borough, ad.village, ad.town, ad.city].filter(Boolean);
    const tried = new Set();
    // 2) ищем границу по названию и берём ту, что содержит нашу точку
    for (const nm of names) {
      if (tried.has(nm) || tried.size >= 3) continue;
      tried.add(nm);
      await pause();
      const q = nm === city ? nm + (ad.state ? ', ' + ad.state : '') : nm + (city ? ', ' + city : '');
      const res = await fetch(`${NOM}/search?format=jsonv2&polygon_geojson=1&polygon_threshold=0.0001&accept-language=ru&limit=5&q=${encodeURIComponent(q)}`).then((r) => r.json());
      for (const j of res) {
        if (!isArea(j.geojson)) continue;
        const p = prepPoly(j.geojson);
        if (!pointInPoly(p, x, y)) continue;
        const id = (j.osm_type || 'x') + j.osm_id;
        polys[id] = p;
        await dbSet('poly:' + id, j.geojson);
        state.districts[id] = {
          name: j.name || nm,
          total: Math.max(1, Math.round(p.area / (CELL * CELL))),
          explored: countExplored(p),
          firstVisit: Date.now(),
        };
        scheduleSave();
        setCurrentDistrict(id);
        return;
      }
    }
    if (!currentDistrict) document.getElementById('districtName').textContent = 'Район не определён';
  } catch (e) {
    console.warn('geocode failed', e);
    if (!currentDistrict) document.getElementById('districtName').textContent = 'Нет сети для определения района';
  } finally { geocodeBusy = false; }
}

async function setCurrentDistrict(id) {
  if (currentDistrict === id) return;
  currentDistrict = id;
  if (districtOutline) districtOutline.remove();
  const g = await dbGet('poly:' + id);
  if (g && currentDistrict === id) {
    districtOutline = L.geoJSON(g, {
      pane: 'outline', interactive: false,
      style: { color: '#f0b429', weight: 2, opacity: 0.8, fill: false, dashArray: '6 6' },
    }).addTo(map);
  }
  updateHud();
}

// ===================== Интерфейс =====================
const $ = (id) => document.getElementById(id);
const pct = (d) => Math.min(100, (d.explored / d.total) * 100);
const fmtPct = (v) => (v < 10 ? v.toFixed(2) : v.toFixed(1)) + '%';

function updateHud() {
  const d = currentDistrict && state.districts[currentDistrict];
  if (d) {
    $('districtName').textContent = d.name;
    $('districtPct').textContent = fmtPct(pct(d));
    $('districtBar').style.width = pct(d) + '%';
  }
  if (!$('panel').classList.contains('hidden')) renderPanel();
}

function renderPanel() {
  const lvl = levelFromXp(state.xp);
  const a = xpForLevel(lvl), b = xpForLevel(lvl + 1);
  $('lvl').textContent = lvl;
  $('xpText').textContent = `${state.xp - a} / ${b - a} XP`;
  $('xpBar').style.width = ((state.xp - a) / (b - a) * 100) + '%';
  $('stCells').textContent = cellSet.size.toLocaleString('ru');
  // площадь клетки на земле зависит от широты — берём по последней позиции
  const k = Math.cos(toRad(lastPos ? lastPos[0] : 55));
  $('stArea').textContent = (cellSet.size * CELL * CELL * k * k / 1e6).toFixed(2);
  $('stDist').textContent = (state.stats.distanceM / 1000).toFixed(1);
  $('stRadius').textContent = revealRadius();

  $('perks').innerHTML = PERKS.map((p) =>
    `<div class="perk ${lvl >= p.lvl ? '' : 'locked'}"><span>${p.name}</span><span>${lvl >= p.lvl ? '✓' : 'ур. ' + p.lvl}</span></div>`
  ).join('');

  const ds = Object.entries(state.districts).sort((x, y) => pct(y[1]) - pct(x[1]));
  $('districtList').innerHTML = ds.length ? ds.map(([id, d]) =>
    `<div class="dist-item"><div class="row"><span>${escapeHtml(d.name)}${id === currentDistrict ? ' 📍' : ''}</span><b>${fmtPct(pct(d))}</b></div><div class="bar"><div style="width:${pct(d)}%"></div></div></div>`
  ).join('') : 'Пока нет';

  $('saveInfo').textContent = state.savedAt ? 'Последнее сохранение: ' + new Date(state.savedAt).toLocaleString('ru') : '';
  $('optWake').checked = !!state.settings.wake;
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.innerText = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

$('btnMenu').onclick = () => { renderPanel(); $('panel').classList.remove('hidden'); };
$('btnClose').onclick = () => $('panel').classList.add('hidden');

let follow = true;
$('btnFollow').onclick = () => {
  follow = true;
  $('btnFollow').classList.add('active');
  if (lastPos) map.setView(lastPos, Math.max(map.getZoom(), 16));
};
map.on('dragstart', () => { follow = false; $('btnFollow').classList.remove('active'); });

// ---------- Резервная копия ----------
$('btnExport').onclick = async () => {
  await saveNow();
  const polyData = {};
  for (const id of Object.keys(state.districts)) polyData[id] = await dbGet('poly:' + id);
  const blob = new Blob([JSON.stringify({ app: 'fogmap', save: state, polys: polyData })], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'tuman-progress-' + new Date().toISOString().slice(0, 10) + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
$('btnImport').onclick = () => $('fileImport').click();
$('fileImport').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'fogmap') throw new Error('Это не файл прогресса');
    const inc = migrate(data.save);
    // объединяем, а не заменяем — так прогресс не теряется
    for (const c of inc.cells) cellSet.add(c);
    state.xp = Math.max(state.xp, inc.xp, cellSet.size);
    state.stats.distanceM = Math.max(state.stats.distanceM, inc.stats.distanceM || 0);
    for (const [id, g] of Object.entries(data.polys || {})) {
      if (!g) continue;
      await dbSet('poly:' + id, g);
      polys[id] = prepPoly(g);
      state.districts[id] = { ...(inc.districts[id] || {}), ...(state.districts[id] || {}) };
    }
    for (const id in state.districts) if (polys[id]) state.districts[id].explored = countExplored(polys[id]);
    await saveNow();
    queueFog(); updateHud(); renderPanel();
    toast('Прогресс загружен ✓');
  } catch (err) {
    toast('Ошибка: ' + err.message);
  }
  e.target.value = '';
};

// ---------- Не гасить экран ----------
let wakeLock = null;
async function applyWake() {
  try {
    if (state.settings.wake && 'wakeLock' in navigator && !document.hidden) {
      if (!wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    } else if (wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (_) {}
}
$('optWake').onchange = (e) => { state.settings.wake = e.target.checked; scheduleSave(); applyWake(); };
document.addEventListener('visibilitychange', applyWake);

// ===================== GPS =====================
let lastPos = null, lastGoodPos = null, firstFix = true;

function onPosition(lat, lng, acc) {
  lastPos = [lat, lng];
  meMarker.setLatLng(lastPos).addTo(map);
  accCircle.setLatLng(lastPos).setRadius(acc).addTo(map);
  $('coordsText').textContent = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  $('accText').textContent = `точность ±${Math.round(acc)} м`;

  if (firstFix) { map.setView(lastPos, 17); firstFix = false; }
  else if (follow) map.panTo(lastPos, { animate: true });

  if (acc > MAX_ACCURACY_M) { $('accText').textContent += ' — слабый сигнал, туман не открывается'; return; }

  if (lastGoodPos) {
    const d = haversine(lastGoodPos, lastPos);
    if (d > 5 && d < 500) state.stats.distanceM += d;
  }
  lastGoodPos = lastPos;
  revealAt(lat, lng);
  updateDistrict(lat, lng);
}

function startGps() {
  if (SIM) {
    $('coordsText').textContent = 'Режим теста: нажми на карту';
    map.on('click', (e) => onPosition(e.latlng.lat, e.latlng.lng, 8));
    return;
  }
  if (!('geolocation' in navigator)) { $('coordsText').textContent = 'GPS недоступен'; return; }
  navigator.geolocation.watchPosition(
    (p) => onPosition(p.coords.latitude, p.coords.longitude, p.coords.accuracy),
    (err) => {
      $('coordsText').textContent = err.code === 1 ? 'Разреши доступ к геолокации' : 'Ищу GPS…';
      $('accText').textContent = err.code === 1 ? 'Настройки → Конфиденциальность → Геолокация' : '';
    },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }
  );
}

// ===================== Старт =====================
(async function init() {
  try { await loadState(); } catch (e) { console.error(e); toast('Не удалось прочитать сохранение'); }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); // просим браузер не удалять данные
  await loadPolys();
  queueFog();
  applyWake();
  startGps();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
