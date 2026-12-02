/**
 * STUDIO CERITA — Narasi menjadi Animasi
 * Google Apps Script Web App
 *
 * Penyimpanan:
 *  - Spreadsheet (dibuat otomatis) : Users, Series, Episodes, Voices
 *  - Folder Google Drive (otomatis) : audio referensi suara & video hasil
 *
 * Opsional: set Script Property GEMINI_API_KEY agar narasi diolah dengan AI.
 * Tanpa kunci AI, aplikasi tetap bekerja dengan pengurai narasi bawaan.
 */

const APP_NAME = 'Studio Cerita';
const SESSION_SECONDS = 6 * 60 * 60;            // batas maksimum CacheService (6 jam)
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;       // 10 MB per file suara
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;        // 5 MB per foto (sudah diperkecil di browser)
const MAX_VIDEO_BYTES = 45 * 1024 * 1024;       // 45 MB per video yang disimpan ke Drive
const MAX_NARRATION = 20000;                     // karakter per episode
const CELL_LIMIT = 45000;                        // batas aman isi sel Spreadsheet

const SHEETS = {
  Users:    ['username', 'salt', 'hash', 'displayName', 'createdAt'],
  Series:   ['id', 'title', 'description', 'owner', 'createdAt', 'updatedAt'],
  Episodes: ['id', 'seriesId', 'number', 'title', 'narration', 'scenes', 'owner', 'createdAt', 'updatedAt'],
  Voices:   ['id', 'seriesId', 'owner', 'character', 'fileId', 'mimeType', 'fileName', 'createdAt', 'cloneId', 'consent'],
  Photos:   ['id', 'seriesId', 'owner', 'kind', 'name', 'fileId', 'mimeType', 'fileName', 'createdAt'],
  Views:    ['episodeId', 'username', 'firstAt']
};

/* ============================== WEB APP ============================== */

function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle(APP_NAME)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function include(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

/** Jalankan sekali dari editor untuk menyiapkan database & folder. */
function setup() {
  Object.keys(SHEETS).forEach(sheet_);
  folder_();
  Logger.log('Database: ' + db_().getUrl());
  Logger.log('Folder  : ' + folder_().getUrl());
}

/* ============================== DATABASE ============================== */

function db_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('DB_ID');
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (e) { /* dibuat ulang di bawah */ }
  }
  const ss = SpreadsheetApp.create(APP_NAME + ' — Database');
  props.setProperty('DB_ID', ss.getId());
  return ss;
}

function sheet_(name) {
  const ss = db_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, sh.getMaxRows(), SHEETS[name].length).setNumberFormat('@');
    sh.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
    const def = ss.getSheetByName('Sheet1') || ss.getSheetByName('Lembar1');
    if (def && ss.getSheets().length > 1) ss.deleteSheet(def);
  } else if (sh.getLastColumn() < SHEETS[name].length) {
    sh.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]).setFontWeight('bold');
  }
  return sh;
}

function rows_(name) {
  const values = sheet_(name).getDataRange().getValues();
  const head = values.shift() || [];
  return values.map(function (r, i) {
    const o = { _row: i + 2 };
    head.forEach(function (k, j) { o[k] = String(r[j] === null || r[j] === undefined ? '' : r[j]); });
    return o;
  });
}

function insert_(name, obj) {
  const sh = sheet_(name);
  const vals = SHEETS[name].map(function (k) { return obj[k] === undefined ? '' : String(obj[k]); });
  const row = sh.getLastRow() + 1;
  sh.getRange(row, 1, 1, vals.length).setNumberFormat('@').setValues([vals]);
}

function update_(name, row, obj) {
  const vals = SHEETS[name].map(function (k) { return obj[k] === undefined ? '' : String(obj[k]); });
  sheet_(name).getRange(row, 1, 1, vals.length).setNumberFormat('@').setValues([vals]);
}

function deleteRows_(name, predicate) {
  const sh = sheet_(name);
  rows_(name).filter(predicate).map(function (r) { return r._row; })
    .sort(function (a, b) { return b - a; })
    .forEach(function (row) { sh.deleteRow(row); });
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function folder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('FOLDER_ID');
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) { /* dibuat ulang */ }
  }
  const f = DriveApp.createFolder(APP_NAME + ' — Berkas');
  props.setProperty('FOLDER_ID', f.getId());
  return f;
}

function now_() { return new Date().toISOString(); }
function clean_(s, max) { return String(s === undefined || s === null ? '' : s).replace(/\u0000/g, '').trim().slice(0, max || 200); }

/* ============================== AKUN ============================== */

function hash_(password, salt) {
  let bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + password, Utilities.Charset.UTF_8);
  for (let i = 0; i < 300; i++) {
    bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes.concat(Utilities.newBlob(salt).getBytes()));
  }
  return Utilities.base64Encode(bytes);
}

function register(username, password, displayName) {
  username = clean_(username, 40).toLowerCase();
  password = String(password || '');
  displayName = clean_(displayName, 60) || username;
  if (!/^[a-z0-9_.]{3,20}$/.test(username)) throw new Error('Username 3–20 karakter: huruf kecil, angka, titik, atau garis bawah.');
  if (password.length < 6) throw new Error('Kata sandi minimal 6 karakter.');
  withLock_(function () {
    if (rows_('Users').some(function (u) { return u.username === username; })) throw new Error('Username sudah dipakai. Coba nama lain, ya.');
    const salt = Utilities.getUuid();
    insert_('Users', { username: username, salt: salt, hash: hash_(password, salt), displayName: displayName, createdAt: now_() });
  });
  return login(username, password);
}

function login(username, password) {
  username = clean_(username, 40).toLowerCase();
  const cache = CacheService.getScriptCache();
  const failKey = 'fail_' + username;
  const fails = Number(cache.get(failKey) || 0);
  if (fails >= 5) throw new Error('Terlalu banyak percobaan. Tarik napas sejenak, lalu coba lagi 5 menit lagi.');
  const user = rows_('Users').filter(function (u) { return u.username === username; })[0];
  if (!user || hash_(String(password || ''), user.salt) !== user.hash) {
    cache.put(failKey, String(fails + 1), 300);
    throw new Error('Username atau kata sandi belum cocok.');
  }
  cache.remove(failKey);
  const token = Utilities.getUuid() + Utilities.getUuid().replace(/-/g, '');
  cache.put('s_' + token, username, SESSION_SECONDS);
  return { token: token, user: { username: user.username, displayName: user.displayName } };
}

/** Penghitung pengunjung beranda. isNew=true menambah 1 (sekali per kunjungan/tab). */
function countVisit(isNew) {
  const props = PropertiesService.getScriptProperties();
  if (!isNew) return Number(props.getProperty('VISITS') || 0);
  return withLock_(function () {
    const n = Number(props.getProperty('VISITS') || 0) + 1;
    props.setProperty('VISITS', String(n));
    return n;
  });
}

function logout(token) {
  if (token) CacheService.getScriptCache().remove('s_' + token);
  return true;
}

function me(token) {
  const username = auth_(token);
  return { username: username, displayName: displayNames_()[username] || username };
}

function auth_(token) {
  const u = token ? CacheService.getScriptCache().get('s_' + token) : null;
  if (!u) throw new Error('SESSION_EXPIRED');
  return u;
}

function displayNames_() {
  const map = {};
  rows_('Users').forEach(function (u) { map[u.username] = u.displayName || u.username; });
  return map;
}

/* ============================== SERI & EPISODE ============================== */

/** Semua seri yang sudah punya episode — tampil di Galeri dengan nama animator. */
function listGallery(token) {
  auth_(token);
  return seriesWithEpisodes_(null).filter(function (s) { return s.episodes.length > 0; });
}

function listMySeries(token) {
  return seriesWithEpisodes_(auth_(token));
}

function seriesWithEpisodes_(owner) {
  const names = displayNames_();
  const episodes = rows_('Episodes');
  const views = viewCounts_();
  return rows_('Series')
    .filter(function (s) { return !owner || s.owner === owner; })
    .map(function (s) {
      const eps = episodes.filter(function (e) { return e.seriesId === s.id; })
        .sort(function (a, b) { return Number(a.number) - Number(b.number); })
        .map(function (e) { return { id: e.id, number: Number(e.number), title: e.title, updatedAt: e.updatedAt, views: views[e.id] || 0 }; });
      return {
        id: s.id, title: s.title, description: s.description,
        owner: s.owner, animator: names[s.owner] || s.owner,
        createdAt: s.createdAt, updatedAt: s.updatedAt, episodes: eps
      };
    })
    .sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
}

function saveSeries(token, data) {
  const owner = auth_(token);
  const title = clean_(data && data.title, 100);
  const description = clean_(data && data.description, 600);
  if (!title) throw new Error('Beri nama animasimu dulu, ya.');
  return withLock_(function () {
    if (data.id) {
      const s = ownedSeries_(data.id, owner);
      s.title = title; s.description = description; s.updatedAt = now_();
      update_('Series', s._row, s);
      return { id: s.id };
    }
    const id = Utilities.getUuid();
    insert_('Series', { id: id, title: title, description: description, owner: owner, createdAt: now_(), updatedAt: now_() });
    return { id: id };
  });
}

function deleteSeries(token, seriesId) {
  const owner = auth_(token);
  return withLock_(function () {
    ownedSeries_(seriesId, owner);
    rows_('Episodes').filter(function (e) { return e.seriesId === seriesId; }).forEach(function (e) { trashScenes_(e.scenes); });
    rows_('Voices').filter(function (v) { return v.seriesId === seriesId; }).forEach(function (v) { trashFile_(v.fileId); deleteClone_(v.cloneId); });
    rows_('Photos').filter(function (v) { return v.seriesId === seriesId; }).forEach(function (v) { trashFile_(v.fileId); });
    deleteRows_('Photos', function (v) { return v.seriesId === seriesId; });
    const epIds = rows_('Episodes').filter(function (e) { return e.seriesId === seriesId; }).map(function (e) { return e.id; });
    deleteRows_('Views', function (v) { return epIds.indexOf(v.episodeId) >= 0; });
    deleteRows_('Episodes', function (e) { return e.seriesId === seriesId; });
    deleteRows_('Voices', function (v) { return v.seriesId === seriesId; });
    deleteRows_('Series', function (s) { return s.id === seriesId; });
    return true;
  });
}

function ownedSeries_(seriesId, owner) {
  const s = rows_('Series').filter(function (x) { return x.id === seriesId; })[0];
  if (!s) throw new Error('Seri tidak ditemukan.');
  if (s.owner !== owner) throw new Error('Seri ini milik animator lain.');
  return s;
}

/** Ubah narasi menjadi adegan tanpa menyimpan (untuk pratinjau). */
function previewScenes(token, narration, useAI) {
  auth_(token);
  return buildStory_(clean_(narration, MAX_NARRATION), useAI);
}

function saveEpisode(token, data) {
  const owner = auth_(token);
  const title = clean_(data && data.title, 120);
  const narration = clean_(data && data.narration, MAX_NARRATION);
  if (!title) throw new Error('Episode ini butuh judul.');
  if (narration.length < 10) throw new Error('Tulis ceritanya sedikit lebih panjang, ya.');
  ownedSeries_(data.seriesId, owner);
  const story = data.story && data.story.scenes ? normalizeStory_(data.story) : buildStory_(narration, data.useAI);
  const json = JSON.stringify(story);

  return withLock_(function () {
    const series = ownedSeries_(data.seriesId, owner);
    let id = data.id;
    if (id) {
      const e = rows_('Episodes').filter(function (x) { return x.id === id && x.owner === owner; })[0];
      if (!e) throw new Error('Episode tidak ditemukan.');
      trashScenes_(e.scenes);
      e.title = title; e.narration = narration; e.scenes = packScenes_(json); e.updatedAt = now_();
      update_('Episodes', e._row, e);
    } else {
      id = Utilities.getUuid();
      const nums = rows_('Episodes').filter(function (e) { return e.seriesId === data.seriesId; }).map(function (e) { return Number(e.number) || 0; });
      const number = (nums.length ? Math.max.apply(null, nums) : 0) + 1;
      insert_('Episodes', { id: id, seriesId: data.seriesId, number: number, title: title, narration: narration,
        scenes: packScenes_(json), owner: owner, createdAt: now_(), updatedAt: now_() });
    }
    series.updatedAt = now_();
    update_('Series', series._row, series);
    return { id: id };
  });
}

function getEpisode(token, episodeId) {
  const viewer = auth_(token);
  const e = rows_('Episodes').filter(function (x) { return x.id === episodeId; })[0];
  if (!e) throw new Error('Episode tidak ditemukan.');
  const s = rows_('Series').filter(function (x) { return x.id === e.seriesId; })[0] || {};
  const names = displayNames_();
  const siblings = rows_('Episodes').filter(function (x) { return x.seriesId === e.seriesId; })
    .sort(function (a, b) { return Number(a.number) - Number(b.number); })
    .map(function (x) { return { id: x.id, number: Number(x.number), title: x.title }; });
  return {
    id: e.id, seriesId: e.seriesId, number: Number(e.number), title: e.title,
    narration: e.narration, story: JSON.parse(unpackScenes_(e.scenes) || '{"characters":[],"scenes":[]}'),
    seriesTitle: s.title || '', animator: names[e.owner] || e.owner, isOwner: e.owner === viewer,
    episodes: siblings, voices: voicesOf_(e.seriesId), photos: photosOf_(e.seriesId), views: viewCounts_()[e.id] || 0
  };
}

function deleteEpisode(token, episodeId) {
  const owner = auth_(token);
  return withLock_(function () {
    const e = rows_('Episodes').filter(function (x) { return x.id === episodeId && x.owner === owner; })[0];
    if (!e) throw new Error('Episode tidak ditemukan.');
    trashScenes_(e.scenes);
    deleteRows_('Episodes', function (x) { return x.id === episodeId; });
    deleteRows_('Views', function (v) { return v.episodeId === episodeId; });
    return true;
  });
}

/* ---------- jumlah penonton: tiap akun dihitung sekali per episode ---------- */

function viewCounts_() {
  const counts = {};
  rows_('Views').forEach(function (v) { counts[v.episodeId] = (counts[v.episodeId] || 0) + 1; });
  return counts;
}

/** Dipanggil saat episode mulai diputar. Mengembalikan jumlah penonton terbaru. */
function recordView(token, episodeId) {
  const username = auth_(token);
  episodeId = clean_(episodeId, 60);
  return withLock_(function () {
    const views = rows_('Views').filter(function (v) { return v.episodeId === episodeId; });
    if (!views.some(function (v) { return v.username === username; })) {
      if (!rows_('Episodes').some(function (e) { return e.id === episodeId; })) throw new Error('Episode tidak ditemukan.');
      insert_('Views', { episodeId: episodeId, username: username, firstAt: now_() });
      return views.length + 1;
    }
    return views.length;
  });
}

function packScenes_(json) {
  if (json.length <= CELL_LIMIT) return json;
  const f = folder_().createFile('adegan-' + Utilities.getUuid() + '.json', json, MimeType.PLAIN_TEXT);
  return 'drive:' + f.getId();
}
function unpackScenes_(v) {
  v = String(v || '');
  return v.indexOf('drive:') === 0 ? DriveApp.getFileById(v.slice(6)).getBlob().getDataAsString() : v;
}
function trashScenes_(v) {
  v = String(v || '');
  if (v.indexOf('drive:') === 0) trashFile_(v.slice(6));
}
function trashFile_(id) {
  try { DriveApp.getFileById(id).setTrashed(true); } catch (e) { /* sudah tidak ada */ }
}

/* ============================== SUARA (PENIRUAN SUARA) ==============================
 * Rekaman yang diunggah dipakai sebagai CONTOH suara. Layanan peniruan suara (ElevenLabs)
 * mempelajari gaya suaranya, lalu membacakan setiap baris narasi/dialog dengan suara itu.
 * Nama "Narator" = pembaca narasi. Nama tokoh = pembaca dialog tokoh itu.
 * Tokoh tanpa suara sendiri ikut dibacakan oleh suara Narator.
 * Script Properties: ELEVENLABS_API_KEY (wajib untuk fitur ini), ELEVENLABS_MODEL (opsional). */

const XI_BASE = 'https://api.elevenlabs.io/v1';

function xiKey_() { return PropertiesService.getScriptProperties().getProperty('ELEVENLABS_API_KEY'); }
function xiModel_() { return PropertiesService.getScriptProperties().getProperty('ELEVENLABS_MODEL') || 'eleven_multilingual_v2'; }
function isCloneEnabled() { return !!xiKey_(); }

function xiError_(res) {
  let msg = res.getContentText().slice(0, 300);
  try { const j = JSON.parse(res.getContentText()); msg = (j.detail && (j.detail.message || j.detail.status || j.detail)) || msg; } catch (e) { }
  return new Error('Layanan peniruan suara menolak permintaan (' + res.getResponseCode() + '): ' + (typeof msg === 'string' ? msg : JSON.stringify(msg)));
}

/** Buat suara tiruan dari rekaman di Drive. Mengembalikan voice_id. */
function cloneFromFile_(fileId, label) {
  const key = xiKey_();
  if (!key) throw new Error('Peniruan suara belum aktif. Admin perlu mengisi ELEVENLABS_API_KEY di Properti skrip.');
  const res = UrlFetchApp.fetch(XI_BASE + '/voices/add', {
    method: 'post', muteHttpExceptions: true, headers: { 'xi-api-key': key },
    payload: { name: ('Studio Cerita - ' + label).slice(0, 90), description: 'Dibuat dari rekaman yang diunggah ke Studio Cerita.',
      remove_background_noise: 'true', files: DriveApp.getFileById(fileId).getBlob() }
  });
  if (res.getResponseCode() !== 200) throw xiError_(res);
  return JSON.parse(res.getContentText()).voice_id;
}

function deleteClone_(cloneId) {
  const key = xiKey_();
  if (!cloneId || !key) return;
  try { UrlFetchApp.fetch(XI_BASE + '/voices/' + encodeURIComponent(cloneId), { method: 'delete', muteHttpExceptions: true, headers: { 'xi-api-key': key } }); } catch (e) { }
}

function voicesOf_(seriesId) {
  return rows_('Voices').filter(function (v) { return v.seriesId === seriesId; })
    .map(function (v) { return { id: v.id, character: v.character, fileName: v.fileName, mimeType: v.mimeType, cloned: !!v.cloneId }; });
}

function listVoices(token, seriesId) {
  auth_(token);
  return voicesOf_(seriesId);
}

function uploadVoice(token, data) {
  const owner = auth_(token);
  ownedSeries_(data.seriesId, owner);
  const character = clean_(data.character, 60);
  const mimeType = clean_(data.mimeType, 80) || 'audio/mpeg';
  if (!character) throw new Error('Tulis nama pemilik suara: "Narator" atau nama tokoh.');
  if (mimeType.indexOf('audio/') !== 0) throw new Error('Mohon unggah file audio (mp3, wav, m4a, ogg).');
  if (data.clone && !data.consent) throw new Error('Centang persetujuan bahwa kamu pemilik suara ini atau sudah mendapat izinnya.');
  const bytes = Utilities.base64Decode(String(data.base64 || ''));
  if (!bytes.length) throw new Error('File audio kosong.');
  if (bytes.length > MAX_AUDIO_BYTES) throw new Error('Ukuran audio maksimal 10 MB.');
  const fileName = clean_(data.fileName, 120) || (character + '.mp3');
  const file = folder_().createFile(Utilities.newBlob(bytes, mimeType, fileName));

  let cloneId = '';
  if (data.clone) {
    try { cloneId = cloneFromFile_(file.getId(), character); }
    catch (e) { trashFile_(file.getId()); throw e; }
  }

  return withLock_(function () {
    // Satu suara per nama per seri: ganti yang lama.
    const same = function (v) { return v.seriesId === data.seriesId && v.character.toLowerCase() === character.toLowerCase(); };
    rows_('Voices').filter(same).forEach(function (v) { trashFile_(v.fileId); deleteClone_(v.cloneId); });
    deleteRows_('Voices', same);
    const id = Utilities.getUuid();
    insert_('Voices', { id: id, seriesId: data.seriesId, owner: owner, character: character, fileId: file.getId(),
      mimeType: mimeType, fileName: fileName, createdAt: now_(), cloneId: cloneId, consent: data.consent ? now_() : '' });
    return { id: id, character: character, fileName: fileName, mimeType: mimeType, cloned: !!cloneId };
  });
}

/** Tiru suara dari rekaman yang sudah diunggah sebelumnya. */
function cloneVoice(token, voiceId, consent) {
  const owner = auth_(token);
  if (!consent) throw new Error('Centang persetujuan bahwa kamu pemilik suara ini atau sudah mendapat izinnya.');
  const v = rows_('Voices').filter(function (x) { return x.id === voiceId && x.owner === owner; })[0];
  if (!v) throw new Error('Suara tidak ditemukan.');
  const cloneId = cloneFromFile_(v.fileId, v.character);
  return withLock_(function () {
    const row = rows_('Voices').filter(function (x) { return x.id === voiceId; })[0];
    deleteClone_(row.cloneId);
    row.cloneId = cloneId; row.consent = now_();
    update_('Voices', row._row, row);
    return true;
  });
}

function getVoiceData(token, voiceId) {
  auth_(token);
  const v = rows_('Voices').filter(function (x) { return x.id === voiceId; })[0];
  if (!v) throw new Error('Suara tidak ditemukan.');
  return { character: v.character, mimeType: v.mimeType, base64: Utilities.base64Encode(DriveApp.getFileById(v.fileId).getBlob().getBytes()) };
}

function deleteVoice(token, voiceId) {
  const owner = auth_(token);
  return withLock_(function () {
    const v = rows_('Voices').filter(function (x) { return x.id === voiceId && x.owner === owner; })[0];
    if (!v) throw new Error('Suara tidak ditemukan.');
    trashFile_(v.fileId); deleteClone_(v.cloneId);
    deleteRows_('Voices', function (x) { return x.id === voiceId; });
    return true;
  });
}

/* ---------- membacakan cerita dengan suara tiruan ---------- */

function md5_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

/** Hasil suara disimpan di Drive dan dipakai ulang bila teks & suara sama. */
function synthLine_(cloneId, text) {
  const model = xiModel_();
  const name = 'suara-' + md5_(cloneId + '|' + model + '|' + text) + '.mp3';
  const folder = folder_();
  const found = folder.getFilesByName(name);
  if (found.hasNext()) return found.next().getId();
  const res = UrlFetchApp.fetch(XI_BASE + '/text-to-speech/' + encodeURIComponent(cloneId) + '?output_format=mp3_44100_64', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'xi-api-key': xiKey_(), 'Accept': 'audio/mpeg' },
    payload: JSON.stringify({ text: text, model_id: model, voice_settings: { stability: 0.5, similarity_boost: 0.85, style: 0.2, use_speaker_boost: true } })
  });
  if (res.getResponseCode() !== 200) throw xiError_(res);
  return folder.createFile(res.getBlob().setName(name)).getId();
}

/**
 * Buat suara tiruan untuk semua baris episode. Dipanggil berulang dari browser sampai done=true
 * (tiap panggilan berhenti sebelum batas waktu Apps Script).
 */
/* ---------- suara AI Google (Gemini) — gratis dengan batas harian ----------
 * Dipakai bila GEMINI_API_KEY ada. Narator & tiap tokoh mendapat suara berbeda, nada mengikuti ekspresi.
 * Hasilnya file audio nyata, sehingga ikut terekam di video unduhan. */

const GEMINI_NARRATOR_VOICE = 'Charon';
const GEMINI_CHAR_VOICES = ['Puck', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Zephyr', 'Umbriel'];
const STYLE_BY_EMOTION = {
  happy: 'cheerfully', sad: 'sadly, softly', angry: 'angrily', scared: 'fearfully, trembling', surprised: 'in a surprised voice',
  smug: 'smugly, with a mocking tone', love: 'tenderly', neutral: 'naturally, expressively'
};

function geminiKey_() { return PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY'); }
function ttsModel_() { return PropertiesService.getScriptProperties().getProperty('GEMINI_TTS_MODEL') || 'gemini-2.5-flash-preview-tts'; }

/** Fitur suara yang aktif: peniruan suara (ElevenLabs) dan/atau suara AI Google (Gemini). */
function voiceFeatures() { return { clone: !!xiKey_(), gemini: !!geminiKey_() }; }

function pcmToWav_(pcm, rate) {
  const len = pcm.length, h = [];
  const str = function (t) { for (let i = 0; i < t.length; i++) h.push(t.charCodeAt(i)); };
  const u32 = function (n) { h.push(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255); };
  const u16 = function (n) { h.push(n & 255, (n >> 8) & 255); };
  str('RIFF'); u32(36 + len); str('WAVE'); str('fmt '); u32(16); u16(1); u16(1); u32(rate); u32(rate * 2); u16(2); u16(16); str('data'); u32(len);
  return h.map(function (x) { return x > 127 ? x - 256 : x; }).concat(pcm);
}

function RateLimit_(msg) { this.message = msg; this.rateLimited = true; }

function synthGemini_(voice, style, text) {
  const model = ttsModel_();
  const name = 'suara-g-' + md5_(voice + '|' + model + '|' + style + '|' + text) + '.wav';
  const folder = folder_();
  const found = folder.getFilesByName(name);
  if (found.hasNext()) return found.next().getId();
  const prompt = 'Read the following Indonesian line aloud ' + style + ', as in a children\'s animated story. Speak only the line:\n' + text;
  const res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: { 'x-goog-api-key': geminiKey_() },
    payload: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } }
    })
  });
  const code = res.getResponseCode();
  if (code === 429) throw new RateLimit_('Batas gratis suara AI tercapai.');
  if (code !== 200) throw new Error('Suara AI Google menolak permintaan (' + code + '): ' + res.getContentText().slice(0, 200));
  const part = (((JSON.parse(res.getContentText()).candidates || [])[0] || {}).content || { parts: [] }).parts
    .filter(function (x) { return x.inlineData && x.inlineData.data; })[0];
  if (!part) throw new Error('Suara AI Google tidak mengembalikan audio untuk: "' + text.slice(0, 40) + '…"');
  const rate = Number((String(part.inlineData.mimeType).match(/rate=(\d+)/) || [])[1] || 24000);
  const wav = pcmToWav_(Utilities.base64Decode(part.inlineData.data), rate);
  return folder.createFile(Utilities.newBlob(wav, 'audio/wav', name)).getId();
}

/**
 * Buat suara untuk semua baris episode. Dipanggil berulang dari browser sampai done=true
 * (tiap panggilan berhenti sebelum batas waktu Apps Script, atau saat batas gratis per menit tercapai).
 * Urutan pilihan suara per baris: suara tiruan milik tokoh itu → suara AI Google → suara tiruan Narator.
 */
function generateEpisodeAudio(token, episodeId) {
  const owner = auth_(token);
  const xi = !!xiKey_(), gem = !!geminiKey_();
  if (!xi && !gem) throw new Error('Belum ada layanan suara. Isi GEMINI_API_KEY (gratis) atau ELEVENLABS_API_KEY di Properti skrip.');
  const started = Date.now();
  const e = rows_('Episodes').filter(function (x) { return x.id === episodeId && x.owner === owner; })[0];
  if (!e) throw new Error('Episode tidak ditemukan.');
  const story = JSON.parse(unpackScenes_(e.scenes));
  const clones = {};
  if (xi) rows_('Voices').filter(function (v) { return v.seriesId === e.seriesId && v.cloneId; })
    .forEach(function (v) { clones[v.character.toLowerCase()] = v.cloneId; });
  const narratorClone = clones['narator'] || clones['narrator'] || '';
  const charIndex = {};
  (story.characters || []).forEach(function (c, i) { charIndex[c.name] = i; });

  /** → { key, make() } atau null bila tak ada layanan untuk baris ini */
  const planFor = function (text, speaker, emotion) {
    const n = String(speaker || '').toLowerCase();
    const own = speaker ? (clones[n] || clones[n.split(' ').pop()]) : narratorClone;
    if (own) return { key: md5_('x|' + own + '|' + xiModel_() + '|' + text), make: function () { return synthLine_(own, text); } };
    if (gem) {
      const voice = speaker ? GEMINI_CHAR_VOICES[(charIndex[speaker] || 0) % GEMINI_CHAR_VOICES.length] : GEMINI_NARRATOR_VOICE;
      const style = speaker ? (STYLE_BY_EMOTION[emotion] || STYLE_BY_EMOTION.neutral) : 'in a warm, calm storyteller voice';
      return { key: md5_('g|' + voice + '|' + ttsModel_() + '|' + style + '|' + text), make: function () { return synthGemini_(voice, style, text); } };
    }
    if (narratorClone) return { key: md5_('x|' + narratorClone + '|' + xiModel_() + '|' + text), make: function () { return synthLine_(narratorClone, text); } };
    return null;
  };

  // Kumpulkan baris: [objek, field audio, field kunci, rencana]
  const lines = [];
  story.scenes.forEach(function (sc) {
    if (sc.narration) lines.push([sc, 'narrationAudio', 'narrationKey', planFor(sc.narration, null, null)]);
    sc.dialogues.forEach(function (d) {
      const own = (sc.characters || []).filter(function (c) { return c.name === d.speaker; })[0];
      lines.push([d, 'audio', 'audioKey', planFor(d.text, d.speaker, d.emotion || (own && own.emotion))]);
    });
  });

  let done = 0, made = 0, timedOut = false, rateLimited = false, changed = false;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i], obj = L[0], plan = L[3];
    if (!plan) { if (obj[L[1]]) changed = true; delete obj[L[1]]; delete obj[L[2]]; done++; continue; }
    if (obj[L[2]] === plan.key && obj[L[1]]) { done++; continue; }
    if (Date.now() - started > 240000) { timedOut = true; break; }
    try { obj[L[1]] = plan.make(); }
    catch (err) { if (err && err.rateLimited) { rateLimited = true; timedOut = true; break; } throw err; }
    obj[L[2]] = plan.key; done++; made++;
  }

  if (made || changed) {
    withLock_(function () {
      const row = rows_('Episodes').filter(function (x) { return x.id === episodeId; })[0];
      if (!row) return;
      trashScenes_(row.scenes);
      row.scenes = packScenes_(JSON.stringify(story)); row.updatedAt = now_();
      update_('Episodes', row._row, row);
    });
  }
  return { done: !timedOut, rateLimited: rateLimited, finished: done, total: lines.length };
}

/** Ambil audio baris (mp3) untuk diputar & direkam. Hanya file milik aplikasi ini. */
function getAudioBatch(token, ids) {
  auth_(token);
  const folderId = folder_().getId(), out = {};
  (ids || []).slice(0, 12).forEach(function (id) {
    id = String(id || '');
    if (!/^[\w-]{10,100}$/.test(id)) return;
    try {
      const f = DriveApp.getFileById(id), parents = f.getParents();
      let ok = false;
      while (parents.hasNext()) if (parents.next().getId() === folderId) ok = true;
      if (ok && /^suara-/.test(f.getName())) out[id] = Utilities.base64Encode(f.getBlob().getBytes());
    } catch (e) { /* lewati */ }
  });
  return out;
}

/* ============================== FOTO REFERENSI ============================== */
/* kind 'background' : latar adegan. name = kata tempat (mis. "hutan") atau kosong = semua adegan.
 * kind 'character'  : wajah tokoh. name = nama tokoh di cerita. */

function photosOf_(seriesId) {
  return rows_('Photos').filter(function (p) { return p.seriesId === seriesId; })
    .map(function (p) { return { id: p.id, kind: p.kind, name: p.name, fileName: p.fileName, mimeType: p.mimeType }; });
}

function listPhotos(token, seriesId) {
  auth_(token);
  return photosOf_(seriesId);
}

function uploadPhoto(token, data) {
  const owner = auth_(token);
  ownedSeries_(data.seriesId, owner);
  const kind = data.kind === 'character' ? 'character' : 'background';
  const name = clean_(data.name, 60);
  const mimeType = clean_(data.mimeType, 80) || 'image/jpeg';
  if (kind === 'character' && !name) throw new Error('Tulis nama tokoh untuk foto ini.');
  if (mimeType.indexOf('image/') !== 0) throw new Error('Mohon unggah file gambar (jpg, png, webp).');
  const bytes = Utilities.base64Decode(String(data.base64 || ''));
  if (!bytes.length) throw new Error('Foto kosong.');
  if (bytes.length > MAX_PHOTO_BYTES) throw new Error('Ukuran foto maksimal 5 MB.');
  const fileName = clean_(data.fileName, 120) || 'foto.jpg';
  const file = folder_().createFile(Utilities.newBlob(bytes, mimeType, fileName));
  const same = function (p) { return p.seriesId === data.seriesId && p.kind === kind && p.name.toLowerCase() === name.toLowerCase(); };

  return withLock_(function () {
    rows_('Photos').filter(same).forEach(function (p) { trashFile_(p.fileId); });
    deleteRows_('Photos', same);
    const id = Utilities.getUuid();
    insert_('Photos', { id: id, seriesId: data.seriesId, owner: owner, kind: kind, name: name, fileId: file.getId(),
      mimeType: mimeType, fileName: fileName, createdAt: now_() });
    return { id: id, kind: kind, name: name, fileName: fileName, mimeType: mimeType };
  });
}

function getPhotoData(token, photoId) {
  auth_(token);
  const p = rows_('Photos').filter(function (x) { return x.id === photoId; })[0];
  if (!p) throw new Error('Foto tidak ditemukan.');
  return { kind: p.kind, name: p.name, mimeType: p.mimeType, base64: Utilities.base64Encode(DriveApp.getFileById(p.fileId).getBlob().getBytes()) };
}

function deletePhoto(token, photoId) {
  const owner = auth_(token);
  return withLock_(function () {
    const p = rows_('Photos').filter(function (x) { return x.id === photoId && x.owner === owner; })[0];
    if (!p) throw new Error('Foto tidak ditemukan.');
    trashFile_(p.fileId);
    deleteRows_('Photos', function (x) { return x.id === photoId; });
    return true;
  });
}

/* ============================== VIDEO KE DRIVE ============================== */

/** Cadangan unduhan: simpan video hasil rekaman ke Drive dan kembalikan tautan unduh. */
function saveVideo(token, data) {
  auth_(token);
  const bytes = Utilities.base64Decode(String(data.base64 || ''));
  if (!bytes.length) throw new Error('Video kosong.');
  if (bytes.length > MAX_VIDEO_BYTES) throw new Error('Video terlalu besar untuk disimpan ke Drive (maks 45 MB).');
  const name = clean_(data.fileName, 150) || 'animasi.webm';
  const file = folder_().createFile(Utilities.newBlob(bytes, clean_(data.mimeType, 60) || 'video/webm', name));
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { /* kebijakan domain */ }
  return { url: 'https://drive.google.com/uc?export=download&id=' + file.getId(), viewUrl: file.getUrl() };
}

/* ============================== NARASI → ADEGAN ============================== */

/**
 * Kata kunci: kata Indonesia boleh berimbuhan (ber-lari, me-lompat), tetapi kata Inggris harus
 * kata utuh, supaya "ran" tidak cocok di dalam "orang", "sat" di "satu", "sing" di "singa", dst.
 */
function kw_(id, en, flags) {
  return new RegExp('(?:' + id + ')' + (en ? '|\\b(?:' + en + ')(?:s|es|ed|ing)?\\b' : ''), flags || 'i');
}
const SETTINGS_KW = [
  ['forest',   kw_('hutan|rimba|pepohonan|pohon-pohon', 'forest|woods', 'gi')],
  ['beach',    kw_('pantai|laut|samudra|ombak|pesisir|pulau', 'beach|sea|ocean|island', 'gi')],
  ['mountain', kw_('gunung|bukit|pegunungan|puncak', 'mountain|hill', 'gi')],
  ['city',     kw_('\\bkota(?:nya)?\\b|perkotaan|jalan raya|gedung|toko(?!h)|pasar', 'city|town|street|shop', 'gi')],
  ['school',   kw_('sekolah|\\bkelas|guru|murid', 'school|classroom|teacher', 'gi')],
  ['village',  kw_('\\bdesa\\b|pedesaan|kampung|sawah|ladang|kandang|(?:depan|luar|halaman|pekarangan|teras) rumah|di teras', 'village|farm|front yard|outside the house', 'gi')],
  ['room',     kw_('rumah|kamar|dapur|ruang|kasur', 'home|house|room|kitchen|bed', 'gi')],
  ['park',     kw_('taman|kebun|bunga', 'park|garden|flower', 'gi')],
  ['space',    kw_('angkasa|planet|roket|bulan purnama|galaksi', 'space|rocket|galaxy', 'gi')]
];
const TIME_KW = [
  ['night',   kw_('malam|gelap gulita', 'night|midnight')],
  ['dusk',    kw_('\\bsore|senja|petang|matahari terbenam', 'sunset|evening')],
  ['morning', kw_('\\bpagi|subuh|fajar|matahari terbit', 'morning|dawn|sunrise')],
  ['day',     kw_('\\bsiang|tengah hari', 'noon|afternoon')]
];
const WEATHER_KW = [['rain', kw_('hujan|gerimis|badai', 'rain|storm')], ['snow', kw_('salju', 'snow')]];
const EMOTION_KW = [
  ['love',      kw_('sayang|cinta|memeluk|berpelukan|rindu', 'love|hug')],
  ['smug',      kw_('menyindir|sindir|angkuh|sombong|mengejek|\\bejek|sinis|licik|meremehkan|songong|congkak', 'smug|mock|sneer')],
  ['happy',     kw_('senang|gembira|bahagia|tertawa|tersenyum|ceria|riang|syukur', 'happy|happily|laugh|smile|joy|glad')],
  ['sad',       kw_('sedih|menangis|kecewa|murung|pilu|terisak', 'sad|sadly|cry|cries|cried|tears|upset')],
  ['angry',     kw_('marah|kesal|geram|murka|jengkel', 'angry|angrily|mad|furious')],
  ['scared',    kw_('takut|gemetar|cemas|khawatir|ngeri', 'scared|afraid|fear|worried')],
  ['surprised', kw_('terkejut|kaget|heran|takjub|terpana|tercengang', 'surprised|shocked|amazed')]
];
const ACTION_KW = [
  ['idle',  kw_('diam di tempat|diam saja|berdiri diam|berdiri saja|(?:^|[^\\w])diam(?:[^\\w]|$)|mematung', 'stand still|stays still')],
  ['flex',  kw_('binaragawan|pamer otot|memamerkan otot|mengangkat (?:kedua )?(?:tangan|lengan)|angkat (?:kedua )?tangan', 'flex|flexing|muscle')],
  ['hips',  kw_('kacak pinggang|tangan di pinggang|tangan\\s+(?:\\w+\\s+){0,2}di pinggang', 'hands on hips')],
  ['sleep', kw_('tidur|terlelap|mengantuk', 'sleep|nap|asleep')],
  ['dance', kw_('menari|berdansa|joget|bernyanyi', 'dance|sing')],
  ['jump',  kw_('melompat|\\blompat|meloncat', 'jump|hop')],
  ['run',   kw_('berlari|\\blari|pelari|mengejar|kabur', 'run|ran|chase')],
  ['wave',  kw_('melambai|menyapa|memanggil', 'wave|greet|call')],
  ['sit',   kw_('(?<!pen)duduk|bersandar', 'sit|sat')],
  ['walk',  kw_('berjalan|melangkah|pergi|datang|pulang|menuju', 'walk|went|go|came')]
];
const SPEECH_VERBS = 'kata|ujar|ucap|seru|teriak|bisik|tanya|jawab|sahut|balas|pinta|gumam|said|asked|shouted|replied|whispered|cried';
const SPEECH_VERBS_BEFORE = 'berkata|bertanya|menjawab|berteriak|berbisik|berseru|menyahut|membalas|bilang|bergumam|said|asked|shouted|replied|whispered';
const STOPWORDS = ('Scene Babak Gambar Gambarnya Teks Latar Narasi Kamera Wajah Mulut Suara Musik Aku Saya Kamu Engkau Dia Ia Mereka Kami Kita Anda Saat Ketika Lalu Kemudian Setelah Sebelum Sesudah Di Ke Dari Pada Dan Tetapi Tapi ' +
  'Namun Akhirnya Suatu Hari Pagi Siang Sore Malam Esok Besok Kemarin Ini Itu Sang Si Para Semua Tiba Tiba-tiba Ya Tidak Bukan Oh Wah Hai Halo Ayo Mari ' +
  'Apa Siapa Mengapa Kenapa Bagaimana Dimana Kapan Jangan Terima Kasih Selamat Tamat Bab Episode Adegan Dengan Untuk Karena Sejak Hingga Sampai Juga ' +
  'Maka Jadi Jika Kalau Bila Agar Supaya Sambil Sementara Lalu Pun Tak Sudah Belum Masih Sangat Sekali Hore Aduh Astaga Tuhan Allah Yesus Amin ' +
  'The A An He She They It We I You Then When After Before One Day Once Upon All Suddenly Yes No Oh Hello Hi And But So My Your His Her Their Our ' +
  'Senin Selasa Rabu Kamis Jumat Sabtu Minggu Januari Februari Maret April Mei Juni Juli Agustus September Oktober November Desember Indonesia Jakarta').split(/\s+/);
const NAME_RX = "(?:(?:Pak|Bu|Bapak|Ibu|Kak|Kakak|Adik|Dik|Om|Tante|Kakek|Nenek|Paman|Bibi|Raja|Ratu|Putri|Pangeran|Mr|Mrs|Ms|Dr)\\.?\\s+)?[A-Z][a-z][\\w'-]*";

function buildStory_(narration, useAI) {
  if (useAI) {
    const ai = aiStory_(narration);
    if (ai) return ai;
  }
  return normalizeStory_(parseNarration_(narration));
}

function parseNarration_(text) {
  text = String(text || '').replace(/[“”„«»]/g, '"').replace(/[‘’]/g, "'").replace(/\r/g, '');
  const characters = detectCharacters_(text);
  // Kenali dulu semua pembicara di naskah "(Nama, arahan): ..." agar tokoh sudah tampil sejak adegan pertama.
  (text.match(/^[ \t]*\(([^)\n]{1,240})\)[ \t]*:/gm) || []).forEach(function (l) {
    const sp = splitSpeaker_(l.replace(/^[ \t]*\(|\)[ \t]*:$/g, ''));
    if (sp && STOPWORDS.indexOf(sp.name.split(' ')[0]) < 0 && !matchCharacter_(sp.name, characters) && characters.length < 8) characters.push(sp.name);
  });
  const chunks = chunkText_(text);
  let prev = { setting: 'meadow', time: 'day', chars: [] };
  let lastSpeaker = null;

  const scenes = chunks.map(function (chunk) {
    const dialogues = [];
    let body = chunk;

    // Arahan adegan, mis. "(Teks percakapan berupa balon teks di atas kepala)"
    const bubbles = /bal[oó]n\s*(teks|kata|percakapan|dialog)?|speech bubble|teks percakapan|teks dialog/i.test(chunk);
    const addLine = function (name, dir, line) {
      const who = matchCharacter_(name, characters) || name.trim();
      if (STOPWORDS.indexOf(who.split(' ')[0]) >= 0) return false;
      if (characters.indexOf(who) < 0 && characters.length < 8) characters.push(who);
      // arahan juga boleh di awal kalimat: "Kelinci: (angkuh) Eh ada si lamban."
      line = String(line).replace(/^\s*\(([^)]*)\)\s*/, function (_, d) { dir += ' ' + d; return ''; });
      const d = { speaker: who, text: line.replace(/^"|"$/g, '').trim() };
      const emo = firstMatch_(EMOTION_KW, dir), act = firstMatch_(ACTION_KW, dir);
      if (emo) d.emotion = emo;
      if (act) d.action = act;
      if (d.text) dialogues.push(d);
      return true;
    };
    // Format naskah dengan arahan: "(Kura-kura, wajah gembira): Halo" atau "Kura-kura (sedih): Halo"
    body = body.replace(/^[ \t]*\(([^)\n]{1,240})\)[ \t]*:[ \t]*(.+)$/gm, function (all, inside, line) {
      const sp = splitSpeaker_(inside);
      return sp && addLine(sp.name, sp.dir, line) ? '' : all;
    });
    body = body.replace(new RegExp('^[ \\t]*(' + NAME_RX + '(?:\\s[A-Z][\\w\'-]*)?)[ \\t]*\\(([^)\\n]{1,240})\\)[ \\t]*:[ \\t]*(.+)$', 'gm'), function (all, name, dir, line) {
      return addLine(name, dir, line) ? '' : all;
    });
    // Format naskah: "Nama: kalimat"
    body = body.replace(new RegExp('^\\s*(' + NAME_RX + '(?:\\s[A-Z][\\w\'-]*)?)\\s*:\\s*(.+)$', 'gm'), function (all, name, line) {
      return addLine(name, '', line) ? '' : all;
    });

    // Kutipan: "..." kata Budi / Budi berkata, "..."
    const quoteRx = /"([^"]{1,400})"/g;
    let m;
    const sceneChars = charactersIn_(chunk, characters);
    while ((m = quoteRx.exec(chunk)) !== null) {
      const after = chunk.slice(m.index + m[0].length, m.index + m[0].length + 70);
      const before = chunk.slice(Math.max(0, m.index - 90), m.index);
      let speaker = null;
      const a = after.match(new RegExp('^\\s*[,.!?]?\\s*(?:' + SPEECH_VERBS + ')(?:nya)?\\s+(?:si\\s+|sang\\s+)?(' + NAME_RX + ')'));
      const b = before.match(new RegExp('(' + NAME_RX + ')\\s+(?:pun\\s+|lalu\\s+|segera\\s+)?(?:' + SPEECH_VERBS_BEFORE + ')[^".!?]*$'));
      if (a) speaker = matchCharacter_(a[1], characters) || a[1];
      else if (b) speaker = matchCharacter_(b[1], characters) || b[1];
      else if (sceneChars.length >= 2 && lastSpeaker) speaker = sceneChars.filter(function (c) { return c !== lastSpeaker; })[0];
      else speaker = sceneChars[0] || lastSpeaker || 'Narator';
      if (speaker !== 'Narator' && characters.indexOf(speaker) < 0 && characters.length < 8) characters.push(speaker);
      lastSpeaker = speaker;
      dialogues.push({ speaker: speaker, text: m[1].trim() });
    }

    // Narasi = kalimat-kalimat yang tidak berisi dialog.
    let narr = body.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/"[^"]*"/g, '\u00a7').replace(/\s+/g, ' ')
      .split(/(?<=[.!?\u00a7])\s+(?=[A-Z\u00a7])/)
      .filter(function (sen) { return sen.indexOf('\u00a7') < 0; })
      .join(' ').replace(/^[\s,.;:]+/, '').trim();
    if (narr.replace(/[^\w]/g, '').length < 3) narr = '';

    const setting = topMatch_(SETTINGS_KW, chunk) || prev.setting;
    const time = firstMatch_(TIME_KW, chunk) || prev.time;
    const weather = firstMatch_(WEATHER_KW, chunk) || 'clear';
    const mood = firstMatch_(EMOTION_KW, chunk) || 'calm';

    let present = sceneChars.slice();
    dialogues.forEach(function (d) {
      if (d.speaker !== 'Narator' && present.indexOf(d.speaker) < 0) present.push(d.speaker);
    });
    if (!present.length) present = prev.chars.slice();
    present = present.slice(0, 4);

    const sentences = chunk.match(/[^.!?\n]+[.!?]*"?/g) || [chunk];
    const chars = present.map(function (name) {
      const about = sentences.filter(function (s) { return s.indexOf(name) >= 0; }).join(' ') || chunk;
      return { name: name, emotion: firstMatch_(EMOTION_KW, about) || (mood === 'calm' ? 'neutral' : mood), action: firstMatch_(ACTION_KW, about) || 'idle' };
    });

    prev = { setting: setting, time: time, chars: present };
    // ekspresi awal tokoh mengikuti arahan pertamanya di adegan ini
    chars.forEach(function (c) {
      // Tokoh yang punya kalimat sendiri di adegan ini: ekspresi & gerak HANYA dari arahannya sendiri,
      // bukan dari suasana adegan atau arahan tokoh lain.
      const own = dialogues.filter(function (d) { return d.speaker === c.name; });
      if (own.length) {
        const e = own.filter(function (d) { return d.emotion; })[0], a = own.filter(function (d) { return d.action; })[0];
        c.emotion = e ? e.emotion : 'neutral';
        c.action = a ? a.action : 'idle';
      }
    });
    return { source: chunk, bubbles: bubbles, narration: narr, setting: setting, time: time, weather: weather, mood: mood, characters: chars, dialogues: dialogues };
  });

  // Pastikan pembicara yang muncul juga terdaftar sebagai karakter.
  scenes.forEach(function (s) { s.dialogues.forEach(function (d) {
    if (d.speaker !== 'Narator' && characters.indexOf(d.speaker) < 0) characters.push(d.speaker);
  }); });
  return { characters: characters.map(function (n) { return { name: n }; }), scenes: scenes };
}

/** "(Kura-kura, wajah gembira, mulut bergerak)" → { name: 'Kura-kura', dir: 'wajah gembira, mulut bergerak' } */
function splitSpeaker_(inside) {
  const s = String(inside).trim();
  const cap = s.charAt(0).toUpperCase() + s.slice(1);
  const m = cap.match(new RegExp('^(' + NAME_RX + ')'));
  if (!m) return null;
  return { name: m[1].trim(), dir: cap.slice(m[1].length).replace(/^[\s,;:-]+/, '') };
}

function chunkText_(text) {
  // 1) Baris "(Scene 3 ...)" / "Adegan 3" / "Babak 3" selalu memulai adegan baru, walau tanpa baris kosong.
  const marked = String(text).replace(/\n(?=[ \t]*[(\[]?[ \t]*(?:scene|adegan|babak)\b)/gi, '\n\n');
  const paragraphs = marked.split(/\n\s*\n/).map(function (p) { return p.trim(); }).filter(String);
  const chunks = [];
  paragraphs.forEach(function (p) {
    // 2) Paragraf naskah (ada arahan dalam kurung atau "Nama: ...") tidak pernah dipotong:
    //    satu paragraf = satu adegan, berapa pun panjangnya.
    const isScript = /^[ \t]*\(/m.test(p) || new RegExp('^[ \\t]*' + NAME_RX + '[^\\n:]{0,40}:', 'm').test(p);
    if (p.length <= 380 || isScript) { chunks.push(p); return; }
    // 3) Paragraf cerita yang panjang dipotong per kalimat, tetapi tidak pernah di dalam ( ) atau " ".
    const sentences = splitSentences_(p);
    let cur = '';
    sentences.forEach(function (sen) {
      const st = sen.trim();
      const attach = /^[a-z,]/.test(st) || new RegExp('^(' + SPEECH_VERBS + ')\\b').test(st);
      if (cur && !attach && (cur + ' ' + st).length > 320) { chunks.push(cur.trim()); cur = st; }
      else cur += (cur ? ' ' : '') + st;
    });
    if (cur.trim()) chunks.push(cur.trim());
  });
  return chunks.slice(0, 60);
}

/** Pecah kalimat di . ! ? — kecuali di dalam tanda kurung atau tanda kutip. */
function splitSentences_(p) {
  const out = [];
  let cur = '', depth = 0, quote = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p.charAt(i);
    cur += ch;
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    else if (ch === '"') quote = !quote;
    else if (/[.!?]/.test(ch) && !depth && !quote && /\s/.test(p.charAt(i + 1) || ' ')) { out.push(cur); cur = ''; }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function detectCharacters_(text) {
  const counts = {}, strong = {};
  const rx = new RegExp(NAME_RX, 'g');
  let m;
  while ((m = rx.exec(text)) !== null) {
    const name = m[0].replace(/\s+/g, ' ');
    const first = name.split(' ')[0];
    if (STOPWORDS.indexOf(first) >= 0 && name.indexOf(' ') < 0) continue;
    const before = text.slice(0, m.index).replace(/\s+$/, '');
    const sentenceStart = !before || /[.!?"\n:(\[]$/.test(before);
    counts[name] = (counts[name] || 0) + 1;
    if (!sentenceStart) strong[name] = (strong[name] || 0) + 1;
  }
  const speakerRx = new RegExp('(?:(?:' + SPEECH_VERBS + ')(?:nya)?\\s+(?:si\\s+|sang\\s+)?(' + NAME_RX + '))|(?:^\\s*(' + NAME_RX + ')\\s*:)|(?:(' + NAME_RX + ')\\s+(?:pun\\s+|lalu\\s+)?(?:' + SPEECH_VERBS_BEFORE + '))', 'gm');
  while ((m = speakerRx.exec(text)) !== null) {
    const n = (m[1] || m[2] || m[3]).replace(/\s+/g, ' ');
    if (STOPWORDS.indexOf(n) >= 0) continue;
    strong[n] = (strong[n] || 0) + 3; counts[n] = (counts[n] || 0) + 1;
  }
  let names = Object.keys(counts).filter(function (n) { return strong[n] && (counts[n] >= 2 || strong[n] >= 3); });
  // "Pak Budi" dan "Budi" dianggap satu tokoh.
  names = names.filter(function (n) { return !names.some(function (o) { return o !== n && o.split(' ').pop() === n && o.indexOf(' ') > 0; }); });
  return names.sort(function (a, b) { return counts[b] - counts[a]; }).slice(0, 6);
}

function matchCharacter_(name, characters) {
  name = String(name || '').trim();
  for (let i = 0; i < characters.length; i++) {
    const c = characters[i];
    if (c === name || c.split(' ').pop() === name || name.split(' ').pop() === c) return c;
  }
  return null;
}

function charactersIn_(text, characters) {
  return characters.filter(function (c) {
    return new RegExp('(^|[^\\w])' + c.split(' ').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^\\w]|$)','i').test(text);
  });
}

/** Buang frasa yang dinegasikan ("tidak berlari-lari", "jangan sedih") agar tidak dianggap perintah. */
function stripNegation_(text) {
  return String(text || '').replace(/(^|[^\w])(tidak|tak|jangan|tanpa|bukan|belum|berhenti|not|no|without|don't|never)\s+(lagi\s+|perlu\s+|usah\s+|sedang\s+|mau\s+)?[\w-]+/gi, '$1');
}

function firstMatch_(list, text) {
  text = stripNegation_(text);
  for (let i = 0; i < list.length; i++) { list[i][1].lastIndex = 0; if (list[i][1].test(text)) return list[i][0]; }
  return null;
}

function topMatch_(list, text) {
  let best = null, bestN = 0;
  list.forEach(function (it) { const n = (text.match(it[1]) || []).length; if (n > bestN) { best = it[0]; bestN = n; } });
  return best;
}

/** Rapikan & validasi struktur cerita (dari pengurai bawaan maupun AI). */
function normalizeStory_(story) {
  const SET = ['meadow', 'forest', 'beach', 'mountain', 'city', 'school', 'village', 'room', 'park', 'space'];
  const TIME = ['day', 'morning', 'dusk', 'night'];
  const WEATHER = ['clear', 'rain', 'snow'];
  const EMO = ['neutral', 'happy', 'sad', 'angry', 'scared', 'surprised', 'love', 'smug'];
  const ACT = ['idle', 'walk', 'run', 'jump', 'dance', 'wave', 'sleep', 'sit', 'hips', 'flex'];
  const MOOD = ['calm', 'happy', 'sad', 'angry', 'scared', 'surprised', 'love', 'smug'];
  const COLORS = ['#FF8A65', '#4FC3F7', '#AED581', '#BA68C8', '#FFD54F', '#F06292'];
  const pick = function (v, list, def) { v = String(v || '').toLowerCase(); return list.indexOf(v) >= 0 ? v : def; };

  const chars = [];
  (story.characters || []).slice(0, 8).forEach(function (c) {
    const name = clean_(c && (c.name || c), 40);
    if (name && name !== 'Narator' && !chars.some(function (x) { return x.name === name; })) chars.push({ name: name });
  });
  const scenes = (story.scenes || []).slice(0, 60).map(function (s) {
    const sc = {
      source: clean_(s.source || [s.narration].concat((s.dialogues || []).map(function (d) { return d.text; })).join(' '), 1500),
      bubbles: !!s.bubbles,
      narration: clean_(s.narration, 800),
      narrationAudio: /^[\w-]{10,100}$/.test(s.narrationAudio || '') ? s.narrationAudio : undefined,
      narrationKey: s.narrationKey ? clean_(s.narrationKey, 40) : undefined,
      setting: pick(s.setting, SET, 'meadow'), time: pick(s.time, TIME, 'day'),
      weather: pick(s.weather, WEATHER, 'clear'), mood: pick(s.mood, MOOD, 'calm'),
      characters: (s.characters || []).slice(0, 4).map(function (c) {
        return { name: clean_(c.name, 40), emotion: pick(c.emotion, EMO, 'neutral'), action: pick(c.action, ACT, 'idle') };
      }).filter(function (c) { return c.name; }),
      dialogues: (s.dialogues || []).slice(0, 40).map(function (d) {
        const o = { speaker: clean_(d.speaker, 40) || 'Narator', text: clean_(d.text, 400) };
        if (EMO.indexOf(d.emotion) >= 0) o.emotion = d.emotion;
        if (ACT.indexOf(d.action) >= 0) o.action = d.action;
        if (/^[\w-]{10,100}$/.test(d.audio || '')) { o.audio = d.audio; o.audioKey = clean_(d.audioKey, 40); }
        return o;
      }).filter(function (d) { return d.text; })
    };
    sc.characters.concat(sc.dialogues.map(function (d) { return { name: d.speaker }; })).forEach(function (c) {
      if (c.name !== 'Narator' && !chars.some(function (x) { return x.name === c.name; })) chars.push({ name: c.name });
    });
    return sc;
  }).filter(function (s) { return s.narration || s.dialogues.length; });

  const allText = scenes.map(function (s) { return s.source; }).join('\n');
  const animalsOnly = wantsAnimals_(allText);
  const given = {};
  (story.characters || []).forEach(function (c) { if (c && c.name && c.kind) given[String(c.name)] = String(c.kind).toLowerCase(); });
  chars.forEach(function (c, i) {
    c.kind = SPECIES_ALL.indexOf(given[c.name]) >= 0 ? given[c.name] : (speciesFor_(c.name, allText) || (animalsOnly ? 'animal' : 'human'));
    c.color = COLORS[i % COLORS.length];
    c.pitch = [1.0, 1.35, 0.75, 1.2, 0.9, 1.5][i % 6];
    c.skin = i % 5;
  });
  return { version: 1, characters: chars, scenes: scenes };
}


/* ---------- jenis tokoh: manusia atau hewan ---------- */
const SPECIES_KW = [
  ['turtle', 'kura-kura|kura kura|kurakura|penyu|turtle|tortoise'], ['rabbit', 'kelinci|terwelu|rabbit|bunny|hare'],
  ['mousedeer', 'kancil'], ['deer', 'rusa|kijang|deer'], ['cat', 'kucing|cat|kitten'], ['dog', 'anjing|guguk|dog|puppy'],
  ['bird', 'burung hantu|burung|ayam|bebek|itik|elang|merpati|angsa|bird|chicken|duck|eagle|owl'],
  ['lion', 'singa|lion'], ['tiger', 'harimau|macan|tiger'], ['elephant', 'gajah|elephant'], ['monkey', 'monyet|kera|lutung|monkey'],
  ['panda', 'panda'], ['bear', 'beruang|bear'], ['mouse', 'tikus|mouse|rat'], ['fox', 'rubah|serigala|fox|wolf'],
  ['frog', 'katak|kodok|frog|toad'], ['cow', 'sapi|kerbau|cow'], ['goat', 'kambing|domba|goat|sheep']
];
const SPECIES_ALL = SPECIES_KW.map(function (k) { return k[0]; }).concat(['animal', 'human']);

function speciesWord_(text) {
  for (let i = 0; i < SPECIES_KW.length; i++) {
    if (new RegExp('(^|[^a-z])(' + SPECIES_KW[i][1] + ')([^a-z]|$)', 'i').test(text)) return SPECIES_KW[i][0];
  }
  return null;
}

/** Tentukan jenis tokoh dari namanya atau dari kalimat seperti "seekor kucing bernama Mimi". */
function speciesFor_(name, text) {
  const byName = speciesWord_(name);
  if (byName) return byName;
  const n = name.split(' ').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const words = SPECIES_KW.map(function (k) { return k[1]; }).join('|');
  const pats = [
    '(?:' + words + ')\\s+(?:kecil\\s+|besar\\s+|muda\\s+|tua\\s+)?(?:yang\\s+)?(?:bernama|namanya)\\s+(?:si\\s+|sang\\s+)?' + n + '\\b',
    '\\b' + n + '\\s*,?\\s+(?:adalah\\s+|ialah\\s+|merupakan\\s+)?(?:seekor|sang|si)\\s+(?:' + words + ')',
    '\\b' + n + '\\s+(?:adalah|ialah|merupakan)\\s+(?:' + words + ')',
    '\\b' + n + '\\s*\\(\\s*(?:' + words + ')'
  ];
  for (let i = 0; i < pats.length; i++) {
    const m = String(text).match(new RegExp(pats[i], 'i'));
    if (m) return speciesWord_(m[0].replace(new RegExp('\\b' + n + '\\b', 'i'), ''));
  }
  return null;
}

/** "(jangan gambar manusia)", "semua tokohnya hewan", dll. */
function wantsAnimals_(text) {
  return /(jangan|bukan|tanpa|tidak)\s+(di)?(gambar(kan)?\s+)?(sebagai\s+)?manusia|semua(nya)?\s+(tokoh(nya)?\s+)?(adalah\s+)?(hewan|binatang)|tokoh(nya)?\s+(adalah\s+)?(hewan|binatang)|fabel|no humans|all animals/i.test(text);
}

/* ============================== AI (OPSIONAL) ============================== */

function aiStory_(narration) {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('GEMINI_API_KEY');
  if (!key) return null;
  const model = props.getProperty('GEMINI_MODEL') || 'gemini-2.5-flash';
  const prompt = [
    'Ubah narasi berikut menjadi naskah animasi anak yang hangat. Balas HANYA JSON valid dengan bentuk:',
    '{"characters":[{"name":"...","kind":"human|rabbit|turtle|cat|dog|bird|lion|tiger|elephant|monkey|bear|panda|mouse|fox|deer|mousedeer|frog|cow|goat|animal"}],"scenes":[{"narration":"kalimat narator singkat","setting":"meadow|forest|beach|mountain|city|school|village|room|park|space",',
    '"time":"day|morning|dusk|night","weather":"clear|rain|snow","mood":"calm|happy|sad|angry|scared|surprised|love",',
    '"characters":[{"name":"...","emotion":"neutral|happy|sad|angry|scared|surprised|love","action":"idle|walk|run|jump|dance|wave|sleep|sit"}],',
    '"bubbles":false,"dialogues":[{"speaker":"nama karakter","text":"...","emotion":"(opsional, sama seperti di atas + smug)","action":"(opsional, sama seperti di atas + hips)"}]}]}',
    'Arahan dalam kurung seperti "(Kelinci, wajah angkuh, tangan di pinggang): ..." adalah pembicara + ekspresi + gerak; teksnya saja yang menjadi dialog. Jika arahan meminta balon teks/teks percakapan, isi "bubbles": true.',
    'Isi "kind" sesuai jenis tokoh (hewan atau manusia); teks dalam kurung adalah petunjuk gambar, jangan dibacakan.',
    'Aturan: maksimal 4 karakter per adegan, 3-20 adegan, gunakan bahasa yang sama dengan narasi, jangan menambah isi yang tidak ada di cerita.',
    'NARASI:', narration
  ].join('\n');
  try {
    const res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } })
    });
    if (res.getResponseCode() !== 200) { console.warn('AI ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300)); return null; }
    const body = JSON.parse(res.getContentText());
    const txt = body.candidates[0].content.parts.map(function (p) { return p.text || ''; }).join('');
    const story = normalizeStory_(JSON.parse(txt.replace(/^```(?:json)?|```$/g, '').trim()));
    return story.scenes.length ? story : null;
  } catch (e) {
    console.warn('AI gagal, memakai pengurai bawaan: ' + e);
    return null;
  }
}

function isAIEnabled() {
  return !!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
}

/* ============================== UJI CEPAT ============================== */

function testParser() {
  const s = buildStory_('Di sebuah hutan yang rimbun, Kancil berjalan dengan riang.\n\n"Halo, Kura-kura!" seru Kancil sambil melambai.\n' +
    'Kura-kura tersenyum. "Mau lomba lari?" tanyanya.\n\nMalam itu hujan turun. Kancil ketakutan dan berlari pulang.', false);
  Logger.log(JSON.stringify(s, null, 2));
}
