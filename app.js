(() => {
'use strict';

/* ---------- helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const pad = n => String(n).padStart(2, '0');
const r1 = n => Math.round(n * 10) / 10;
const clone = o => JSON.parse(JSON.stringify(o));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function fileStamp(ms) { return stamp(ms).slice(0, 16).replace(' ', '_').replace(':', ''); }
function prettyDate(ms) {
  return new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 3500);
}
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type: type || 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/* ---------- zones & settings ---------- */
const ZN = ['Below Zone 1', 'Warm Up', 'Easy', 'Aerobic', 'Threshold', 'Maximum'];
const ZC = ['#64748b', '#94a3b8', '#3b82f6', '#22c55e', '#f59e0b', '#ef4444'];
const DEFAULTS = {
  zv: 2, // zone-set version: bump to replace zones saved by older versions
  zones: [114, 126, 137, 149, 160],
  autoConnect: true,
  alert: { on: true, lo: 2, hi: 2, delay: 10, repeat: 20, sound: true, vibrate: true },
  keepAwake: true,
  layout: { order: ['hr', 'graph', 'timers', 'stats', 'buttons', 'laps'], hidden: [] }
};
const BLOCKS = { hr: 'Heart rate', graph: 'Graph', timers: 'Timers', stats: 'Avg / Max / Min', buttons: 'Buttons', laps: 'Lap table' };
function normLayout(l) {
  const ids = Object.keys(BLOCKS);
  const order = Array.isArray(l && l.order) ? l.order.filter(i => ids.includes(i)) : [];
  ids.forEach(i => { if (!order.includes(i)) order.push(i); });
  const hidden = Array.isArray(l && l.hidden) ? l.hidden.filter(i => ids.includes(i) && i !== 'buttons') : [];
  return { order: Array.from(new Set(order)), hidden };
}

function loadSettings() {
  const s = clone(DEFAULTS);
  try {
    const j = JSON.parse(localStorage.getItem('hr.settings') || 'null');
    if (j) {
      if (j.zv === DEFAULTS.zv && Array.isArray(j.zones) && j.zones.length === 5 && j.zones.every(n => Number(n) > 0)) s.zones = j.zones.map(Number);
      if (typeof j.autoConnect === 'boolean') s.autoConnect = j.autoConnect;
      if (j.alert) Object.assign(s.alert, j.alert);
      if (typeof j.keepAwake === 'boolean') s.keepAwake = j.keepAwake;
      s.layout = normLayout(j.layout);
    }
  } catch (e) { /* ignore */ }
  return s;
}
let S = loadSettings();
const saveSettings = () => { try { localStorage.setItem('hr.settings', JSON.stringify(S)); } catch (e) { /* ignore */ } };

function zoneOf(b, zones) {
  zones = zones || S.zones;
  let z = 0;
  for (let i = 0; i < 5; i++) if (b >= zones[i]) z = i + 1;
  return z;
}
function zoneRangeText(i, zones) { // i = 1..5
  zones = zones || S.zones;
  return i === 5 ? `>${zones[4] - 1} bpm` : `${zones[i - 1]}–${zones[i] - 1} bpm`;
}
function targetRange() {
  const A = S.alert;
  const lo = S.zones[A.lo - 1];
  const hi = A.hi < 5 ? S.zones[A.hi] - 1 : Infinity;
  const label = A.lo === A.hi ? `Zone ${A.lo}` : `Zones ${A.lo}–${A.hi}`;
  const rng = hi === Infinity ? `${lo}+ bpm` : `${lo}–${hi} bpm`;
  return { lo, hi, label, rng };
}

/* ---------- storage (IndexedDB) ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('hrmonitor', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('workouts', { keyPath: 'id' });
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  _req(mode, fn) {
    return new Promise((res, rej) => {
      if (!this.db) return rej(new Error('Storage not available'));
      const t = this.db.transaction('workouts', mode);
      const rq = fn(t.objectStore('workouts'));
      t.oncomplete = () => res(rq && rq.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  },
  put(w) { return this._req('readwrite', s => s.put(w)); },
  all() { return this._req('readonly', s => s.getAll()); },
  get(id) { return this._req('readonly', s => s.get(id)); },
  del(id) { return this._req('readwrite', s => s.delete(id)); },
  clear() { return this._req('readwrite', s => s.clear()); }
};

/* ---------- state ---------- */
const st = {
  status: 'idle',      // idle | choosing | connecting | connected | reconnecting | demo
  device: null, char: null, devName: '', batt: null,
  manual: false, retrying: false,
  bpm: null, lastTs: 0,
  live: [],            // [timestampMs, bpm] roughly once per second
  w: null,             // active workout
  win: 300,            // live graph window (s), 0 = all
  draft: null,
  tickCount: 0
};
const isFresh = () => st.bpm != null && Date.now() - st.lastTs <= 6000;

function setBpm(b) {
  if (b > 0 && b < 250) { st.bpm = b; st.lastTs = Date.now(); renderLive(false); }
}

/* ---------- audio / vibration / wake lock ---------- */
let ac = null;
function unlockAudio() {
  try {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)();
    if (ac.state === 'suspended') ac.resume();
  } catch (e) { /* ignore */ }
}
document.addEventListener('click', unlockAudio);
function beep(freq, dur, when) {
  if (!ac) return;
  const o = ac.createOscillator(), g = ac.createGain();
  const t = ac.currentTime + (when || 0);
  o.type = 'sine'; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.5, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g); g.connect(ac.destination);
  o.start(t); o.stop(t + dur + 0.05);
}
function fireAlert(dir) { // 1 = too high, -1 = too low, 0 = signal lost
  const A = S.alert;
  if (A.sound) {
    if (dir > 0) { beep(988, .18, 0); beep(988, .18, .28); beep(988, .18, .56); }
    else if (dir < 0) { beep(330, .7, 0); }
    else { beep(600, .15, 0); beep(450, .15, .25); }
  }
  if (A.vibrate && navigator.vibrate) {
    navigator.vibrate(dir > 0 ? [250, 120, 250, 120, 250] : dir < 0 ? [700] : [200, 100, 200]);
  }
}

let wl = null;
async function wakeOn() {
  if (!S.keepAwake || !('wakeLock' in navigator)) return;
  try {
    if (wl && !wl.released) return;
    wl = await navigator.wakeLock.request('screen');
  } catch (e) { /* ignore */ }
}
function wakeOff() { if (wl) { wl.release().catch(() => {}); wl = null; } }
function updateWake() {
  if ((st.status === 'connected' || st.status === 'demo' || st.status === 'reconnecting' || st.w) && S.keepAwake) wakeOn();
  else wakeOff();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') updateWake();
  else saveDraft();
});

/* ---------- Bluetooth ---------- */
function onHr(e) {
  const v = e.target.value;
  const flags = v.getUint8(0);
  const bpm = (flags & 1) ? v.getUint16(1, true) : v.getUint8(1);
  setBpm(bpm);
}

function withTimeout(p, ms, step) {
  let t;
  const to = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`Timed out while ${step}`)), ms); });
  return Promise.race([p, to]).finally(() => clearTimeout(t));
}
function setStep(txt) { st.step = txt; renderConn(); }

async function attach() {
  st.status = st.status === 'reconnecting' ? 'reconnecting' : 'connecting';
  setStep('opening connection');
  try {
    const server = await withTimeout(st.device.gatt.connect(), 25000, 'opening the connection');
    setStep('finding heart rate service');
    const svc = await withTimeout(server.getPrimaryService('heart_rate'), 15000, 'finding the heart rate service');
    setStep('getting heart rate data');
    const ch = await withTimeout(svc.getCharacteristic('heart_rate_measurement'), 15000, 'getting heart rate data');
    if (st.char) st.char.removeEventListener('characteristicvaluechanged', onHr);
    ch.addEventListener('characteristicvaluechanged', onHr);
    setStep('starting notifications');
    await withTimeout(ch.startNotifications(), 15000, 'starting heart rate updates');
    st.char = ch;
  } catch (e) {
    try { st.device.gatt.disconnect(); } catch (x) { /* ignore */ }
    st.step = '';
    throw e;
  }
  st.step = '';
  st.status = 'connected';
  st.devName = st.device.name || 'Heart rate sensor';
  updateWake();
  renderConn();
  try { // battery is optional
    const bs = await server.getPrimaryService('battery_service');
    const bc = await bs.getCharacteristic('battery_level');
    st.batt = (await bc.readValue()).getUint8(0);
  } catch (e) { st.batt = null; }
  renderConn();
}

/* ---------- remembered sensor ---------- */
function getSaved() {
  try { const j = JSON.parse(localStorage.getItem('hr.sensor') || 'null'); return j && (j.id || j.name) ? j : null; } catch (e) { return null; }
}
function setSaved(d) {
  try { localStorage.setItem('hr.sensor', JSON.stringify({ id: d.id, name: d.name || '' })); } catch (e) { /* ignore */ }
  st.saved = getSaved();
}
async function forgetSaved() {
  const s = getSaved();
  try { localStorage.removeItem('hr.sensor'); } catch (e) { /* ignore */ }
  st.saved = null;
  try { // also revoke Chrome's stored permission when supported
    if (navigator.bluetooth && navigator.bluetooth.getDevices) {
      for (const d of await navigator.bluetooth.getDevices()) if (!s || d.id === s.id || d.name === s.name) { if (d.forget) await d.forget(); }
    }
  } catch (e) { /* ignore */ }
  renderConn(); renderSettings();
}
async function findRemembered() {
  const s = getSaved();
  if (!s || !navigator.bluetooth || !navigator.bluetooth.getDevices) return null;
  try {
    const list = await navigator.bluetooth.getDevices();
    return list.find(d => s.id && d.id === s.id) || list.find(d => s.name && d.name === s.name) || null;
  } catch (e) { return null; }
}
async function useDevice(dev) {
  st.manual = false;
  if (st.device && st.device !== dev) st.device.removeEventListener('gattserverdisconnected', onDisc);
  st.device = dev;
  dev.removeEventListener('gattserverdisconnected', onDisc);
  dev.addEventListener('gattserverdisconnected', onDisc);
  await attach();
  setSaved(dev);
}
function failCleanup() {
  st.manual = true; // do not auto-retry a failed first connection
  try { if (st.device && st.device.gatt && st.device.gatt.connected) st.device.gatt.disconnect(); } catch (x) { /* ignore */ }
  st.status = 'idle'; st.step = ''; renderConn();
}
function connectError(e) {
  const msg = (e && e.message) || String(e);
  toast(/timed out/i.test(msg) ? `${msg}. Make sure the sensor is on and in range (for the watch: Broadcast Heart Rate screen), then try again.`
    : /service/i.test(msg) ? "That device doesn't offer heart rate. On the watch, turn on Broadcast Heart Rate."
    : `Couldn't connect: ${msg}`);
}

// Connect straight to the remembered sensor (no picker). Returns 'ok', 'fail' or 'none' (nothing remembered / not supported).
async function connectSaved(silent) {
  const dev = await findRemembered();
  if (!dev) return 'none';
  try {
    st.status = 'connecting'; renderConn();
    await useDevice(dev);
    return 'ok';
  } catch (e) {
    failCleanup();
    if (!silent) connectError(e);
    return 'fail';
  }
}

/* ---------- auto-connect when the remembered sensor appears ---------- */
st.watching = false; st.userOff = false; st.autoWait = 0;
function autoWanted() { // is auto-connect allowed right now?
  return !!(S.autoConnect && st.saved && st.status === 'idle' && !st.userOff && document.visibilityState === 'visible' &&
    navigator.bluetooth && navigator.bluetooth.getDevices);
}
function stopWatch() {
  st.watching = false;
  if (st.watchAc) { try { st.watchAc.abort(); } catch (e) { /* ignore */ } st.watchAc = null; }
  if (st.watchOff) { st.watchOff(); st.watchOff = null; }
  clearTimeout(st.pollTimer); st.pollTimer = null;
}
async function tryAuto() {
  if (!autoWanted()) return;
  const r = await connectSaved(true);
  if (r !== 'ok') st.autoWait = Date.now() + 15000; // back off after a failed attempt
}
async function startWatch() {
  st.watching = true;
  try {
    const dev = await findRemembered();
    if (!dev || !autoWanted()) { stopWatch(); st.autoWait = Date.now() + 10000; return; }
    if (dev.watchAdvertisements) { // connect the moment the sensor is heard
      const ac = new AbortController(); st.watchAc = ac;
      const onAd = () => { stopWatch(); tryAuto(); };
      dev.addEventListener('advertisementreceived', onAd);
      st.watchOff = () => dev.removeEventListener('advertisementreceived', onAd);
      await dev.watchAdvertisements({ signal: ac.signal });
    } else { // this Chrome cannot listen for the sensor, so try again every 20 s
      st.pollTimer = setTimeout(() => { stopWatch(); tryAuto(); }, 20000);
    }
  } catch (e) { stopWatch(); st.autoWait = Date.now() + 20000; }
}
function autoCheck() { // called once a second
  if (st.watching) { if (!autoWanted()) stopWatch(); return; }
  if (autoWanted() && Date.now() >= st.autoWait) startWatch();
}

// mode: undefined = remembered sensor if possible, else picker; 'pick' = always show the picker; 'all' = picker with every Bluetooth device
async function connect(mode) {
  if (!navigator.bluetooth) { toast('Bluetooth is not available in this browser'); return; }
  unlockAudio();
  st.userOff = false; stopWatch();
  if (!mode) {
    const r = await connectSaved(false);
    if (r !== 'none') return;
  }
  const saved = getSaved();
  let opts;
  if (mode === 'all') opts = { acceptAllDevices: true, optionalServices: ['heart_rate', 'battery_service'] };
  else if (!mode && saved && saved.name) // browsers without remembered devices: picker lists only your sensor
    opts = { filters: [{ name: saved.name }], optionalServices: ['heart_rate', 'battery_service'] };
  else opts = { filters: [{ services: ['heart_rate'] }], optionalServices: ['battery_service'] };
  let picked = false;
  try {
    st.status = 'choosing'; renderConn();
    const dev = await navigator.bluetooth.requestDevice(opts);
    picked = true;
    await useDevice(dev);
  } catch (e) {
    failCleanup();
    if (!picked && e && e.name === 'NotFoundError') {
      if (!mode && saved) toast(`Couldn't find ${saved.name || 'your saved sensor'}. Turn it on, or tap “Choose another sensor”.`);
      return; // picker closed or nothing found
    }
    connectError(e);
  }
}

function onDisc() {
  if (st.manual) return;
  st.bpm = isFresh() ? st.bpm : null;
  st.status = 'reconnecting';
  renderConn();
  reconnectLoop();
}
async function reconnectLoop() {
  if (st.retrying) return;
  st.retrying = true;
  let n = 0;
  while (!st.manual && st.status !== 'connected') {
    try { await attach(); break; }
    catch (e) { n++; st.status = 'reconnecting'; renderConn(); await sleep(Math.min(2000 + n * 1000, 8000)); }
  }
  st.retrying = false;
}
function disconnect() {
  st.manual = true; st.userOff = true; st.step = ''; stopWatch();
  if (st.status === 'demo') stopDemo();
  else if (st.device && st.device.gatt) { try { st.device.gatt.disconnect(); } catch (e) { /* ignore */ } }
  st.status = 'idle'; st.bpm = null; st.batt = null;
  updateWake(); renderAll();
}

/* ---------- demo mode ---------- */
let demoTimer = null;
function startDemo() {
  unlockAudio();
  st.manual = false; st.status = 'demo'; st.devName = 'Demo';
  let cur = 95, tgt = 118, left = 0;
  setBpm(cur);
  demoTimer = setInterval(() => {
    if (--left <= 0) { tgt = [100, 118, 132, 150, 165, 112][Math.floor(Math.random() * 6)]; left = 15 + Math.random() * 25; }
    cur += (tgt - cur) * 0.08 + (Math.random() - 0.5) * 2;
    setBpm(Math.round(cur));
  }, 1000);
  updateWake(); renderAll();
}
function stopDemo() { clearInterval(demoTimer); demoTimer = null; }

/* ---------- workout ---------- */
function lastBoundary(w) { return w.laps.length ? w.laps[w.laps.length - 1] : 0; }
// active workout time in seconds (time spent stopped is not counted)
function elapsed(w, now) { return ((w.pausedAt || now || Date.now()) - w.start - (w.pausedMs || 0)) / 1000; }

function saveDraft() {
  if (!st.w) return;
  try { localStorage.setItem('hr.draft', JSON.stringify(st.w)); } catch (e) { /* ignore */ }
}
const clearDraft = () => { try { localStorage.removeItem('hr.draft'); } catch (e) { /* ignore */ } };

async function startWorkout() {
  unlockAudio();
  if (st.draft) await recoverDraft(true);
  const now = Date.now();
  st.w = { id: now, start: now, samples: [], laps: [], lapWall: [], pausedMs: 0, pausedAt: null, zones: S.zones.slice() };
  resetAlerts();
  saveDraft(); updateWake(); renderAll();
}

function doLap() {
  const w = st.w; if (!w || w.pausedAt) return;
  const sec = elapsed(w);
  if (sec - lastBoundary(w) < 1) return;
  w.laps.push(r1(sec));
  (w.lapWall = w.lapWall || []).push(Date.now());
  if (navigator.vibrate) navigator.vibrate(60);
  saveDraft(); renderLive(true);
}

// Stop = pause the workout (can be resumed). Save = finish and store it.
function pauseWorkout() {
  const w = st.w; if (!w || w.pausedAt) return;
  w.pausedAt = Date.now();
  resetAlerts(); setBanner(null);
  saveDraft(); renderLive(true);
}
function resumeWorkout() {
  const w = st.w; if (!w || !w.pausedAt) return;
  w.pausedMs = (w.pausedMs || 0) + (Date.now() - w.pausedAt);
  w.pausedAt = null;
  resetAlerts();
  saveDraft(); renderLive(true);
}
async function discardWorkout() {
  if (!st.w) return;
  if (!confirm('Discard this workout without saving?')) return;
  st.w = null; clearDraft(); resetAlerts(); setBanner(null);
  updateWake(); renderAll();
}

function finalize(w, durSec) {
  if (w.laps.length && durSec - lastBoundary(w) >= 1) w.laps.push(r1(durSec));
  if (w.laps.length && durSec - lastBoundary(w) < 1 && w.laps[w.laps.length - 1] !== r1(durSec)) w.laps[w.laps.length - 1] = r1(durSec);
  w.duration = r1(durSec);
  w.end = w.start + Math.round(durSec * 1000);
  return w;
}

async function persist(w) {
  if (w.samples.length < 2) { toast('Workout too short, not saved'); return null; }
  try {
    await DB.put(w);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    return w.id;
  } catch (e) {
    toast('Could not save workout: ' + (e.message || e));
    return null;
  }
}

async function saveWorkout() {
  const w = st.w; if (!w) return;
  const dur = elapsed(w);
  st.w = null;
  delete w.pausedAt; delete w.pausedMs; delete w.lapWall;
  finalize(w, dur);
  clearDraft(); resetAlerts(); setBanner(null);
  const id = await persist(w);
  updateWake(); renderAll();
  if (id) { toast('Workout saved'); showTab('history'); openDetail(id); }
}

async function recoverDraft(save) {
  const d = st.draft; st.draft = null;
  $('#draftBox').hidden = true;
  clearDraft();
  if (save && d && d.samples.length >= 2) {
    const dur = d.samples[d.samples.length - 1][0];
    delete d.pausedAt; delete d.pausedMs; delete d.lapWall;
    finalize(d, dur);
    if (await persist(d)) toast('Recovered workout saved');
  }
}

/* ---------- alerts ---------- */
const al = { dir: 0, since: 0, last: 0, lostLast: 0 };
function resetAlerts() { al.dir = 0; al.since = 0; al.last = 0; al.lostLast = 0; }
function setBanner(text, kind) {
  const b = $('#alertBanner');
  if (!text) { b.hidden = true; return; }
  b.hidden = false; b.className = 'alert ' + kind; b.textContent = text;
}
function checkAlerts(now, fresh) {
  const A = S.alert;
  if (!st.w || st.w.pausedAt) { setBanner(null); resetAlerts(); return; }
  if (!fresh) {
    al.dir = 0; al.since = 0; al.last = 0;
    if (now - Math.max(st.lastTs, st.w.start) > 15000) {
      setBanner('Lost heart rate signal', 'warn');
      if (A.on && now - al.lostLast >= A.repeat * 1000) { al.lostLast = now; fireAlert(0); }
    } else setBanner(null);
    return;
  }
  al.lostLast = 0;
  if (!A.on) { setBanner(null); return; }
  const T = targetRange();
  const b = st.bpm;
  const dir = b < T.lo ? -1 : b > T.hi ? 1 : 0;
  if (dir === 0) { resetAlerts(); setBanner(null); return; }
  if (dir !== al.dir) { al.dir = dir; al.since = now; al.last = 0; }
  if (now - al.since >= A.delay * 1000) {
    setBanner(dir > 0 ? `Too high · ease off (${T.label}: ${T.rng})` : `Too low · pick it up (${T.label}: ${T.rng})`, dir > 0 ? 'hi' : 'lo');
    if (now - al.last >= A.repeat * 1000) { al.last = now; fireAlert(dir); }
  } else setBanner(null);
}

/* ---------- stats ---------- */
function calc(w, from, to) {
  from = from || 0; to = to == null ? Infinity : to;
  const zs = [0, 0, 0, 0, 0, 0];
  let sum = 0, n = 0, max = 0, min = 999;
  const P = w.samples;
  for (let i = 0; i < P.length; i++) {
    const t = P[i][0], b = P[i][1];
    if (t < from || t >= to) continue;
    const nt = i + 1 < P.length ? P[i + 1][0] : t + 1;
    const dt = Math.min(Math.max(nt - t, 0), 5);
    zs[zoneOf(b, w.zones)] += dt;
    sum += b; n++;
    if (b > max) max = b;
    if (b < min) min = b;
  }
  return { avg: n ? Math.round(sum / n) : null, max: n ? max : null, min: n ? min : null, zs, total: zs.reduce((a, b) => a + b, 0), n };
}
function lapRanges(w, endSec) {
  const b = [0].concat(w.laps), out = [];
  for (let i = 0; i < b.length; i++) {
    const from = b[i], to = i + 1 < b.length ? b[i + 1] : endSec;
    out.push({ n: i + 1, from, to });
  }
  return out;
}

/* ---------- graph ---------- */
function drawGraph(cv, pts, o) {
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
  if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
  const c = cv.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, W, H);

  const zones = o.zones || S.zones;
  if (pts.length > 1500) { const k = Math.ceil(pts.length / 1500); pts = pts.filter((_, i) => i % k === 0); }
  let mn = Infinity, mx = -Infinity;
  for (const p of pts) { if (p[1] < mn) mn = p[1]; if (p[1] > mx) mx = p[1]; }
  let lo = zones[0] - 8, hi = zones[4] + 16;
  if (isFinite(mn)) { lo = Math.min(lo, mn - 5); hi = Math.max(hi, mx + 8); }
  lo = Math.floor(lo / 10) * 10; hi = Math.ceil(hi / 10) * 10;

  const L = 34, R = 6, T = 6, B = 18, pw = W - L - R, ph = H - T - B;
  const X = x => L + (x - o.x0) / (o.x1 - o.x0 || 1) * pw;
  const Y = y => T + (1 - (y - lo) / (hi - lo)) * ph;

  // zone bands
  for (let z = 0; z <= 5; z++) {
    const a = z === 0 ? lo : zones[z - 1];
    const b = z === 5 ? hi : zones[z];
    if (a >= hi || b <= lo) continue;
    const yTop = Y(Math.min(b, hi)), yBot = Y(Math.max(a, lo));
    c.fillStyle = ZC[z] + '2b';
    c.fillRect(L, yTop, pw, yBot - yTop);
  }
  // y labels
  c.font = '10px system-ui, sans-serif'; c.textAlign = 'right'; c.textBaseline = 'middle';
  c.fillStyle = '#8b97a6'; c.strokeStyle = '#243040'; c.lineWidth = 1;
  for (let i = 0; i < 5; i++) {
    const v = zones[i];
    if (v <= lo || v >= hi) continue;
    c.beginPath(); c.moveTo(L, Y(v)); c.lineTo(L + pw, Y(v)); c.stroke();
    c.fillText(String(v), L - 4, Y(v));
  }
  // lap markers
  if (o.marks) {
    c.save(); c.setLineDash([4, 4]); c.strokeStyle = '#e8edf3aa';
    for (const m of o.marks) {
      if (m <= o.x0 || m >= o.x1) continue;
      c.beginPath(); c.moveTo(X(m), T); c.lineTo(X(m), T + ph); c.stroke();
    }
    c.restore();
  }
  // line
  if (pts.length < 1) {
    c.fillStyle = '#8b97a6'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.font = '14px system-ui, sans-serif';
    c.fillText('Waiting for data…', L + pw / 2, T + ph / 2);
  } else {
    const gap = o.gap || 8;
    c.lineWidth = 2.5; c.lineCap = 'round'; c.lineJoin = 'round';
    for (let i = 1; i < pts.length; i++) {
      if (pts[i][0] - pts[i - 1][0] > gap) continue;
      c.strokeStyle = ZC[zoneOf(pts[i][1], zones)];
      c.beginPath(); c.moveTo(X(pts[i - 1][0]), Y(pts[i - 1][1])); c.lineTo(X(pts[i][0]), Y(pts[i][1])); c.stroke();
    }
    const lp = pts[pts.length - 1];
    c.fillStyle = ZC[zoneOf(lp[1], zones)];
    c.beginPath(); c.arc(X(lp[0]), Y(lp[1]), 3.5, 0, 7); c.fill();
  }
  // x labels
  c.fillStyle = '#8b97a6'; c.textBaseline = 'alphabetic'; c.font = '11px system-ui, sans-serif';
  c.textAlign = 'left'; c.fillText(o.xl0 || '', L, H - 4);
  c.textAlign = 'right'; c.fillText(o.xl1 || '', L + pw, H - 4);
}

function drawLive() {
  const now = Date.now();
  let x0;
  if (st.win > 0) x0 = -st.win;
  else {
    const startTs = st.w ? st.w.start : (st.live.length ? st.live[0][0] : now - 60000);
    x0 = -Math.max(60, (now - startTs) / 1000);
  }
  const pts = [];
  for (let i = st.live.length - 1; i >= 0; i--) {
    const x = (st.live[i][0] - now) / 1000;
    if (x < x0) break;
    pts.push([x, st.live[i][1]]);
  }
  pts.reverse();
  const marks = st.w && st.w.lapWall ? st.w.lapWall.map(t => (t - now) / 1000) : [];
  drawGraph($('#liveGraph'), pts, { x0, x1: 0, marks, xl0: '-' + fmt(-x0), xl1: 'now' });
}

/* ---------- rendering ---------- */
function renderConn() {
  const s = st.status, fresh = isFresh();
  $('#dot').className = 'dot ' + ((s === 'connected' || s === 'demo') ? (fresh ? 'ok' : 'warn') : (s === 'idle' ? 'off' : 'warn'));
  $('#connText').textContent = {
    idle: st.saved ? (st.watching ? `Waiting for ${st.saved.name || 'sensor'}…` : `Not connected · saved: ${st.saved.name || 'sensor'}`) : 'Not connected', choosing: 'Choose a device…', connecting: 'Connecting…' + (st.step ? ' ' + st.step : ''),
    reconnecting: 'Reconnecting…' + (st.step ? ' ' + st.step : ''), connected: st.devName || 'Connected', demo: 'Demo mode'
  }[s];
  $('#batt').textContent = (st.batt != null && s === 'connected') ? ` · battery ${st.batt}%` : '';
  const btn = $('#btnConnect');
  btn.textContent = s === 'idle' ? 'Connect' : s === 'choosing' ? 'Choosing…' : 'Disconnect';
  btn.disabled = s === 'choosing';
  $('#btnDemo').hidden = s !== 'idle';
  $('#btnAllDev').hidden = s !== 'idle';
  $('#btnPick').hidden = !(s === 'idle' && st.saved);
}

function renderLive(withGraph) {
  const now = Date.now(), fresh = isFresh();
  const z = fresh ? zoneOf(st.bpm) : null;
  $('#bpm').textContent = fresh ? st.bpm : '--';
  const card = $('#hrCard');
  card.style.setProperty('--zc', z == null ? '#64748b' : ZC[z]);
  let label;
  if (z == null) label = (st.status === 'connected' || st.status === 'demo') ? 'Waiting for heart rate…' : 'Connect a sensor to begin';
  else if (z === 0) label = `Below Zone 1 (<${S.zones[0]} bpm)`;
  else label = `Zone ${z} · ${ZN[z]} · ${zoneRangeText(z)}`;
  $('#zoneLabel').textContent = label;
  $$('#zoneBar i').forEach((el, i) => {
    el.style.background = ZC[i + 1];
    el.style.color = ZC[i + 1];
    el.classList.toggle('on', z === i + 1);
  });
  const tl = $('#targetLine');
  if (S.alert.on) { const T = targetRange(); tl.hidden = false; tl.textContent = `Alert target: ${T.label} (${T.rng})`; }
  else tl.hidden = true;

  const w = st.w;
  const paused = !!(w && w.pausedAt);
  $('#btnStart').hidden = !!w;
  $('#btnLap').hidden = !w || paused;
  $('#btnStop').hidden = !w || paused;
  $('#btnResume').hidden = !paused;
  $('#btnSave').hidden = !paused;
  $('#btnDiscard').hidden = !paused;
  $('#wLbl').textContent = paused ? 'Workout · stopped' : 'Workout';
  if (w) {
    const sec = elapsed(w, now);
    $('#wTime').textContent = fmt(sec);
    $('#lTime').textContent = fmt(sec - lastBoundary(w));
    $('#lapNo').textContent = '#' + (w.laps.length + 1);
    const c = calc(w);
    $('#sAvg').textContent = c.avg ?? '--';
    $('#sMax').textContent = c.max ?? '--';
    $('#sMin').textContent = c.min ?? '--';
    renderLaps(w, sec);
  } else {
    $('#wTime').textContent = '0:00'; $('#lTime').textContent = '0:00'; $('#lapNo').textContent = '';
    $('#sAvg').textContent = $('#sMax').textContent = $('#sMin').textContent = '--';
    $('#lapCard').hidden = true;
  }
  if (withGraph) drawLive();
}

function renderLaps(w, sec) {
  const rows = lapRanges(w, sec).reverse();
  if (rows.length < 2) { $('#lapCard').hidden = true; return; }
  $('#lapCard').hidden = false;
  let h = '<tr><th>Lap</th><th>Time</th><th>Avg</th><th>Max</th></tr>';
  rows.forEach((r, i) => {
    const c = calc(w, r.from, r.to);
    h += `<tr class="${i === 0 ? 'cur' : ''}"><td>${r.n}</td><td>${fmt(r.to - r.from)}</td><td>${c.avg ?? '--'}</td><td>${c.max ?? '--'}</td></tr>`;
  });
  $('#lapTable').innerHTML = h;
}

function renderAll() { renderConn(); renderLive(true); }

function tick() {
  const now = Date.now();
  const fresh = isFresh();
  if (fresh) {
    st.live.push([now, st.bpm]);
    if (st.live.length > 10800) st.live.splice(0, st.live.length - 10800);
    if (st.w && !st.w.pausedAt) st.w.samples.push([r1(elapsed(st.w, now)), st.bpm]);
  }
  checkAlerts(now, fresh);
  autoCheck();
  if (st.w && ++st.tickCount % 10 === 0) saveDraft();
  renderConn();
  renderLive(true);
}

/* ---------- history ---------- */
function zoneMiniBar(zs, total) {
  if (!total) return '';
  return '<div class="zmini">' + zs.map((s, z) => s ? `<i style="width:${s / total * 100}%;background:${ZC[z]}"></i>` : '').join('') + '</div>';
}

async function renderHistory() {
  let list = [];
  try { list = await DB.all(); } catch (e) { toast('Could not read history'); }
  list.sort((a, b) => b.start - a.start);
  $('#histEmpty').hidden = list.length > 0;
  $('#histList').innerHTML = list.map(w => {
    const c = calc(w);
    const laps = w.laps.length > 1 ? ` · ${w.laps.length} laps` : '';
    return `<button class="hcard" data-id="${w.id}">
      <div class="hrow"><b>${prettyDate(w.start)}</b><b>${fmt(w.duration || 0)}</b></div>
      <div class="hrow muted"><span>Avg ${c.avg ?? '--'} · Max ${c.max ?? '--'} bpm${laps}</span></div>
      ${zoneMiniBar(c.zs, c.total)}
    </button>`;
  }).join('');
  $$('.hcard').forEach(b => b.onclick = () => openDetail(Number(b.dataset.id)));
}

let detail = null;
async function openDetail(id) {
  let w;
  try { w = await DB.get(id); } catch (e) { w = null; }
  if (!w) { toast('Workout not found'); return; }
  detail = w;
  const c = calc(w);
  const dur = w.duration || 0;
  let h = `<button class="link" id="dBack">← All workouts</button>
    <h2>${prettyDate(w.start)}</h2>
    <div class="card"><div class="statgrid">
      <div><div class="lbl">Time</div><div class="med">${fmt(dur)}</div></div>
      <div><div class="lbl">Avg</div><div class="med">${c.avg ?? '--'}</div></div>
      <div><div class="lbl">Max</div><div class="med">${c.max ?? '--'}</div></div>
      <div><div class="lbl">Min</div><div class="med">${c.min ?? '--'}</div></div>
    </div></div>
    <div class="card"><canvas id="detGraph"></canvas></div>
    <div class="card"><h3>Time in zone</h3><table class="tbl zt">`;
  for (let z = 5; z >= 0; z--) {
    if (z === 0 && !c.zs[0]) continue;
    const pct = c.total ? c.zs[z] / c.total * 100 : 0;
    const rng = z === 0 ? `<${w.zones[0]} bpm` : zoneRangeText(z, w.zones);
    h += `<tr><td><span style="color:${ZC[z]}">●</span> ${z === 0 ? 'Below' : 'Zone ' + z}<div class="muted small">${rng}</div></td>
      <td style="width:35%"><div class="zbar"><i style="width:${pct}%;background:${ZC[z]}"></i></div></td>
      <td style="text-align:right">${fmt(c.zs[z])}<div class="muted small">${Math.round(pct)}%</div></td></tr>`;
  }
  h += '</table></div>';
  if (w.laps.length > 1) {
    h += '<div class="card"><h3>Laps</h3><table class="tbl"><tr><th>Lap</th><th>Time</th><th>Avg</th><th>Max</th></tr>';
    for (const r of lapRanges(w, dur)) {
      if (r.to - r.from < 0.5) continue;
      const lc = calc(w, r.from, r.to);
      h += `<tr><td>${r.n}</td><td>${fmt(r.to - r.from)}</td><td>${lc.avg ?? '--'}</td><td>${lc.max ?? '--'}</td></tr>`;
    }
    h += '</table></div>';
  }
  h += `<div class="row"><button class="btn" id="dCsv">Export CSV</button><button class="btn danger" id="dDel">Delete</button></div>`;
  $('#histDetail').innerHTML = h;
  $('#histMain').hidden = true; $('#histDetail').hidden = false;
  $('#dBack').onclick = closeDetail;
  $('#dCsv').onclick = () => download(`hr-workout-${fileStamp(w.start)}.csv`, toCsv([w]), 'text/csv');
  $('#dDel').onclick = async () => {
    if (!confirm('Delete this workout permanently?')) return;
    await DB.del(w.id); closeDetail(); toast('Deleted');
  };
  window.scrollTo(0, 0);
  drawDetail();
}
function drawDetail() {
  if (!detail || $('#histDetail').hidden) return;
  const w = detail, dur = w.duration || 0;
  drawGraph($('#detGraph'), w.samples, {
    x0: 0, x1: dur || 1, zones: w.zones, marks: w.laps.filter(l => l < dur - 0.5),
    xl0: '0:00', xl1: fmt(dur), gap: 10
  });
}
function closeDetail() {
  detail = null;
  $('#histDetail').hidden = true; $('#histMain').hidden = false;
  renderHistory();
}

/* ---------- export / import ---------- */
function toCsv(ws) {
  const rows = ['workout_start,elapsed_s,clock_time,bpm,zone,lap'];
  for (const w of ws) {
    const ws0 = stamp(w.start);
    let li = 0;
    for (const p of w.samples) {
      while (li < w.laps.length && p[0] >= w.laps[li]) li++;
      rows.push([ws0, p[0], stamp(w.start + p[0] * 1000), p[1], zoneOf(p[1], w.zones), li + 1].join(','));
    }
  }
  return rows.join('\n');
}

async function exportAll() {
  const list = (await DB.all()).sort((a, b) => a.start - b.start);
  if (!list.length) { toast('Nothing to export yet'); return; }
  download(`hr-all-workouts-${fileStamp(Date.now())}.csv`, toCsv(list), 'text/csv');
}
async function backup() {
  const list = await DB.all();
  if (!list.length) { toast('Nothing to back up yet'); return; }
  download(`hr-backup-${fileStamp(Date.now())}.json`, JSON.stringify({ app: 'hr-monitor', version: 1, workouts: list }), 'application/json');
}
async function restore(file) {
  try {
    const j = JSON.parse(await file.text());
    const ws = (j.workouts || []).filter(w => w && w.id && Array.isArray(w.samples) && Array.isArray(w.laps) && Array.isArray(w.zones));
    for (const w of ws) await DB.put(w);
    toast(`Restored ${ws.length} workout${ws.length === 1 ? '' : 's'}`);
    renderHistory();
  } catch (e) { toast('That file could not be read'); }
}

/* ---------- settings UI ---------- */
async function renderDiag() {
  const el = $('#diag'); if (!el) return;
  const bt = navigator.bluetooth;
  const gd = !!(bt && bt.getDevices);
  const wa = typeof BluetoothDevice !== 'undefined' && !!BluetoothDevice.prototype.watchAdvertisements;
  const L = [];
  L.push(`Bluetooth in this browser: ${bt ? 'yes' : 'NO'}`);
  L.push(`Remembered devices (getDevices): ${gd ? 'supported' : 'NOT supported'}`);
  L.push(`Listening for the sensor (watchAdvertisements): ${wa ? 'supported' : 'not supported, so it retries every 20 s'}`);
  if (gd && st.saved) {
    const d = await findRemembered();
    L.push(`Saved sensor in Chrome's permission list: ${d ? 'yes' : 'NO (tap "Choose another sensor" and pick it again)'}`);
  }
  L.push(`Auto-connect right now: ${st.watching ? 'waiting for the sensor' : autoWanted() ? 'about to start' : !S.autoConnect ? 'off in settings' : !st.saved ? 'no saved sensor' : st.userOff ? 'paused because you tapped Disconnect' : st.status !== 'idle' ? 'not needed (' + st.status + ')' : !gd ? 'unavailable (no remembered-device support)' : 'idle'}`);
  el.textContent = L.join('\n');
  const help = $('#diagHelp');
  if (help) help.hidden = gd;
}

function renderSettings() {
  renderDiag();
  for (let i = 1; i <= 5; i++) {
    $('#zin' + i).value = S.zones[i - 1];
    $('#zr' + i).textContent = zoneRangeText(i);
  }
  const A = S.alert;
  $('#aOn').checked = A.on; $('#aLo').value = A.lo; $('#aHi').value = A.hi;
  $('#aDelay').value = A.delay; $('#aRepeat').value = A.repeat;
  $('#aSound').checked = A.sound; $('#aVib').checked = A.vibrate;
  $('#keepAwake').checked = S.keepAwake;
  $('#autoConn').checked = S.autoConnect;
  $('#savedInfo').textContent = st.saved ? `Remembered sensor: ${st.saved.name || 'unnamed sensor'}` : 'No sensor remembered yet. It is saved after your first successful connection.';
  $('#btnForget').disabled = !st.saved;
  DB.all().then(l => { $('#storeInfo').textContent = `${l.length} workout${l.length === 1 ? '' : 's'} saved on this phone. Use Backup in History to keep a copy.`; }).catch(() => {});
}

function bindSettings() {
  for (let i = 1; i <= 5; i++) {
    $('#zin' + i).addEventListener('change', () => {
      const v = [1, 2, 3, 4, 5].map(k => parseInt($('#zin' + k).value, 10));
      if (v.some(n => !(n >= 30 && n <= 250)) || v.some((n, k) => k && n <= v[k - 1])) {
        toast('Zone limits must increase from zone 1 to zone 5'); renderSettings(); return;
      }
      S.zones = v; saveSettings(); renderSettings(); renderLive(true);
    });
  }
  $('#zReset').onclick = () => { S.zones = DEFAULTS.zones.slice(); saveSettings(); renderSettings(); renderLive(true); };
  const num = (el, min, max, def) => { const n = parseInt(el.value, 10); return n >= min && n <= max ? n : def; };
  const apply = () => {
    const A = S.alert;
    A.on = $('#aOn').checked;
    A.lo = Number($('#aLo').value); A.hi = Number($('#aHi').value);
    if (A.lo > A.hi) { A.hi = A.lo; }
    A.delay = num($('#aDelay'), 0, 120, A.delay);
    A.repeat = num($('#aRepeat'), 5, 300, A.repeat);
    A.sound = $('#aSound').checked; A.vibrate = $('#aVib').checked;
    S.keepAwake = $('#keepAwake').checked;
    saveSettings(); renderSettings(); updateWake(); renderLive(true);
  };
  ['aOn', 'aLo', 'aHi', 'aDelay', 'aRepeat', 'aSound', 'aVib', 'keepAwake'].forEach(id => $('#' + id).addEventListener('change', apply));
  $('#aTest').onclick = () => { unlockAudio(); fireAlert(1); setTimeout(() => fireAlert(-1), 1500); };
  $('#btnWipe').onclick = async () => {
    if (!confirm('Delete ALL saved workouts from this phone? This cannot be undone.')) return;
    await DB.clear(); toast('All workouts deleted'); renderSettings();
  };
}

let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#btnInstall').hidden = false; });
window.addEventListener('appinstalled', () => { $('#btnInstall').hidden = true; });

/* ---------- arrange layout ---------- */
let arranging = false;
function moveBlock(id, d) {
  const o = S.layout.order, i = o.indexOf(id), j = i + d;
  if (i < 0 || j < 0 || j >= o.length) return;
  [o[i], o[j]] = [o[j], o[i]];
  saveSettings(); applyLayout();
}
function toggleBlock(id) {
  const h = S.layout.hidden, i = h.indexOf(id);
  if (i >= 0) h.splice(i, 1); else h.push(id);
  saveSettings(); applyLayout();
}
function applyLayout() {
  const box = $('#blocks'); if (!box) return;
  const L = S.layout;
  L.order.forEach(id => { const el = $(`.blk[data-block="${id}"]`); if (el) box.appendChild(el); });
  $$('.arrbar').forEach(x => x.remove());
  L.order.forEach((id, i) => {
    const el = $(`.blk[data-block="${id}"]`); if (!el) return;
    const hid = L.hidden.includes(id);
    el.hidden = hid && !arranging;
    el.classList.toggle('dim', hid && arranging);
    if (!arranging) return;
    const bar = document.createElement('div'); bar.className = 'arrbar';
    const name = document.createElement('b'); name.textContent = BLOCKS[id]; bar.appendChild(name);
    const g = document.createElement('div'); g.className = 'row';
    const mk = (txt, fn, dis) => { const b = document.createElement('button'); b.className = 'btn sm'; b.textContent = txt; b.disabled = !!dis; b.onclick = fn; g.appendChild(b); };
    mk('↑', () => moveBlock(id, -1), i === 0);
    mk('↓', () => moveBlock(id, 1), i === L.order.length - 1);
    if (id !== 'buttons') mk(hid ? 'Show' : 'Hide', () => toggleBlock(id));
    bar.appendChild(g);
    el.insertBefore(bar, el.firstChild);
  });
  $('#btnArrange').textContent = arranging ? 'Done' : 'Arrange layout';
  $('#btnLayoutReset').hidden = !arranging;
  drawLive();
}

/* ---------- tabs ---------- */
function showTab(name) {
  $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + name));
  $$('#nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
  if (name === 'history') { if (detail) drawDetail(); else renderHistory(); }
  if (name === 'settings') renderSettings();
  if (name === 'workout') renderLive(true);
  window.scrollTo(0, 0);
}

/* ---------- init ---------- */
async function init() {
  try { await DB.open(); } catch (e) { toast('Storage unavailable: workouts cannot be saved'); }

  $('#btnConnect').onclick = () => (st.status === 'idle' ? connect() : disconnect());
  $('#btnDemo').onclick = startDemo;
  $('#btnAllDev').onclick = () => connect('all');
  $('#btnPick').onclick = () => connect('pick');
  $('#btnForget').onclick = async () => { await forgetSaved(); toast('Saved sensor forgotten'); };
  $('#autoConn').onchange = () => { S.autoConnect = $('#autoConn').checked; saveSettings(); };
  $('#btnArrange').onclick = () => { arranging = !arranging; applyLayout(); };
  $('#btnLayoutReset').onclick = () => { S.layout = clone(DEFAULTS.layout); saveSettings(); applyLayout(); };
  $('#btnStart').onclick = startWorkout;
  $('#btnLap').onclick = doLap;
  $('#btnStop').onclick = pauseWorkout;
  $('#btnResume').onclick = resumeWorkout;
  $('#btnSave').onclick = saveWorkout;
  $('#btnDiscard').onclick = discardWorkout;
  $('#btnExportAll').onclick = exportAll;
  $('#btnBackup').onclick = backup;
  $('#fileRestore').onchange = e => { if (e.target.files[0]) restore(e.target.files[0]); e.target.value = ''; };
  $('#btnInstall').onclick = async () => { if (installEvt) { installEvt.prompt(); installEvt = null; $('#btnInstall').hidden = true; } };
  $$('#nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
  $$('#winSeg button').forEach(b => b.onclick = () => {
    st.win = Number(b.dataset.w);
    $$('#winSeg button').forEach(x => x.classList.toggle('on', x === b));
    drawLive();
  });
  $('#draftSave').onclick = () => recoverDraft(true);
  $('#draftDiscard').onclick = () => recoverDraft(false);
  bindSettings();

  $('#supportMsg').hidden = !!navigator.bluetooth;

  // unfinished workout from a previous session (e.g. the browser closed the page)
  try {
    const d = JSON.parse(localStorage.getItem('hr.draft') || 'null');
    if (d && Array.isArray(d.samples) && d.samples.length >= 2) {
      st.draft = d;
      const dur = d.samples[d.samples.length - 1][0];
      $('#draftText').textContent = `Unfinished workout from ${prettyDate(d.start)} (${fmt(dur)}). Save it to your history?`;
      $('#draftBox').hidden = false;
    } else clearDraft();
  } catch (e) { clearDraft(); }

  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

  applyLayout();
  st.saved = getSaved();
  renderConn();
  if (st.saved && S.autoConnect && navigator.bluetooth && navigator.bluetooth.getDevices) connectSaved(true).then(r => { if (r !== 'ok') st.autoWait = Date.now() + 3000; });
  window.addEventListener('resize', () => { drawLive(); drawDetail(); });
  window.addEventListener('pagehide', saveDraft);
  setInterval(tick, 1000);
  renderAll();
}
init();
})();
