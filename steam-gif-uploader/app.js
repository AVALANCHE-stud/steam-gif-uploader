'use strict';
// Окно загрузчика. Файл читается и отправляется в облако Steam отсюда, со страницы
// расширения; во вкладку чата Steam уходят только размер, SHA-1, имя файла и название.

const MAX_BYTES = 5 * 1024 * 1024;
const CHAT_URL = 'https://steamcommunity.com/chat/';
const STORAGE_HOSTS = [/\.blob\.core\.windows\.net$/, /\.amazonaws\.com$/, /\.storage\.googleapis\.com$/, /\.aliyuncs\.com$/];

// Витрины. Все идут одним путём (облако Steam + EMsg 7311), отличаются только параметрами.
// cloud — приложение, в облако которого кладётся файл; consumer — где появится элемент;
// fileType — тип элемента (0 мастерская, 3 иллюстрация, 4 видео, 5 скриншот);
// resize — после публикации выставить размер 1000x1, иначе витрина покажет миниатюру.
const TARGETS = {
  workshop:   { cloud: 767, consumer: 480, fileType: 0, workshop: true,  tab: 'myworkshopfiles' },
  screenshot: { cloud: 767, consumer: 480, fileType: 5, workshop: false, tab: 'screenshots', resize: true },
  artwork:    { cloud: 767, consumer: 767, fileType: 3, workshop: false, tab: 'images', resize: true },
  video:      { cloud: 730, consumer: 730, fileType: 4, workshop: false, tab: 'videos', previewOnly: true },
};

const $ = (id) => document.getElementById(id);
let items = [];
let busy = false;

// ---------- язык ----------
// chrome.i18n не умеет менять язык на лету, поэтому выбранный вручную язык читается
// из того же _locales/<язык>/messages.json. Выбор хранится в localStorage окна.
const LANGS = { ru: 'Русский', uk: 'Українська', en: 'English', de: 'Deutsch', es: 'Español', fr: 'Français',
  pl: 'Polski', pt_BR: 'Português (BR)', tr: 'Türkçe', zh_CN: '简体中文' };
let dict = null;

function t(key, ...subs) {
  const m = dict && dict[key];
  if (!m) return chrome.i18n.getMessage(key, subs.map(String)) || key;
  return m.message
    .replace(/\$(\w+)\$/g, (_, name) => (m.placeholders && m.placeholders[name.toLowerCase()] || {}).content || '')
    .replace(/\$(\d)/g, (_, n) => (subs[n - 1] !== undefined ? String(subs[n - 1]) : ''));
}

function applyLang() {
  for (const item of items) labelItem(item);
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
  document.documentElement.lang = ($('lang').value || 'ru').replace('_', '-');
  refresh();
}

async function setLang(code) {
  try {
    const r = await fetch(chrome.runtime.getURL('_locales/' + code + '/messages.json'));
    dict = await r.json();
  } catch (e) { dict = null; }
  try { localStorage.setItem('lang', code); } catch (e) {}
  $('lang').value = code;
  applyLang();
}

$('lang').append(...Object.entries(LANGS).map(([code, name]) => new Option(name, code)));
$('lang').addEventListener('change', () => setLang($('lang').value));
{
  let saved = null;
  try { saved = localStorage.getItem('lang'); } catch (e) {}
  const ui = chrome.i18n.getUILanguage().replace('-', '_');
  const code = LANGS[saved] ? saved : LANGS[ui] ? ui : LANGS[ui.split('_')[0]] ? ui.split('_')[0] : 'ru';
  $('lang').value = code;
  setLang(code);
}

// ---------- выбор файлов ----------
const mb = (n) => (n / 1048576).toFixed(2) + ' ' + t('mb');

function addFiles(fileList) {
  if (busy) return;
  items = [...fileList].map((file) => {
    const li = document.createElement('li');
    li.innerHTML = '<div class="row"><span class="name"></span><span class="state"></span></div><progress max="5" value="0"></progress>';
    const item = { file, li, name: li.querySelector('.name'), state: li.querySelector('.state'), bar: li.querySelector('progress'), error: '' };
    if (file.size > MAX_BYTES) item.errorKey = 'errTooBig';
    else if (!/\.gif$/i.test(file.name) && file.type !== 'image/gif') item.errorKey = 'errNotGif';
    item.error = item.errorKey ? 'x' : '';
    labelItem(item);
    return item;
  });
  $('list').replaceChildren(...items.map((i) => i.li));
  $('status').textContent = '';
  refresh();
}

// Подписи файла, которые зависят только от языка: имя с размером и статус до загрузки.
function labelItem(item) {
  item.name.textContent = item.file.name + ' · ' + mb(item.file.size);
  if (item.errorKey) setState(item, t(item.errorKey, mb(item.file.size)), 0, 'bad');
  else if (!item.id && !item.started) setState(item, t('stReady'), 0);
}

function setState(item, text, step, cls = '') {
  item.state.textContent = text;
  if (step !== undefined) item.bar.value = step;
  item.li.className = cls;
}

function refresh() {
  $('mode').disabled = busy;
  $('modeHint').textContent = t('hint_' + $('mode').value);
  $('upload').disabled = busy || !items.some((i) => !i.error && !i.id);
  $('upload').textContent = busy ? t('uploading') : t('upload');
}

$('mode').addEventListener('change', refresh);
$('files').addEventListener('change', (e) => addFiles(e.target.files));
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); });

// ---------- связь с вкладкой чата Steam ----------
async function inChat(tabId, op, arg) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: steamTask, args: [op, arg || {}] });
  if (!res) throw new Error('NO_RESULT');
  if (res.error) throw new Error(res.error.message || String(res.error));
  return res.result;
}

async function openChat() {
  const found = await chrome.tabs.query({ url: CHAT_URL + '*' });
  if (found.length) return { id: found[0].id, own: false };
  const tab = await chrome.tabs.create({ url: CHAT_URL, active: false });
  return { id: tab.id, own: true };
}

async function waitLogin(tabId) {
  const until = Date.now() + 45000;
  while (Date.now() < until) {
    try {
      const s = await inChat(tabId, 'status');
      if (s && s.ok) return s;
    } catch (e) { /* вкладка ещё грузится */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(t('errLogin'));
}

// ---------- подготовка GIF ----------
function checkGif(bytes) {
  const sig = String.fromCharCode(...bytes.subarray(0, 6));
  if (sig !== 'GIF87a' && sig !== 'GIF89a') throw new Error(t('errNotGif'));
  if (bytes.length > MAX_BYTES) throw new Error(t('errTooBig', mb(bytes.length)));
  // Последний байт GIF — терминатор 0x3B. Если он на месте, Steam пережимает картинку
  // в статичное превью. Замена на 0x21 браузеры игнорируют (анимация остаётся целой),
  // а Steam отдаёт исходный файл.
  const out = bytes.slice();
  if (out[out.length - 1] === 0x3b) out[out.length - 1] = 0x21;
  return out;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

function storageUrl(slot) {
  const host = String(slot.host || '').toLowerCase();
  if (!slot.https || !host.startsWith('steamcloud') || !STORAGE_HOSTS.some((re) => re.test(host)) ||
      !/^[a-z0-9.-]+$/.test(host) || !String(slot.path).startsWith('/') || String(slot.path).startsWith('//'))
    throw new Error(t('errStorage', host || '?'));
  return 'https://' + host + slot.path;
}

// ---------- загрузка одного файла ----------
async function uploadOne(tabId, steamid, item, title, target) {
  item.started = true;
  setState(item, t('stCheck'), 0);
  const bytes = checkGif(new Uint8Array(await item.file.arrayBuffer()));
  const sha = hex(await crypto.subtle.digest('SHA-1', bytes));
  const filename = 'gif_' + hex(crypto.getRandomValues(new Uint8Array(8))) + '.gif';
  const base = { steamid, sha, filename, target };

  setState(item, t('stSlot'), 1);
  const slot = await inChat(tabId, 'begin', { ...base, size: bytes.length });
  if (slot.eresult !== 1) throw new Error(t('errSteam', 'BeginHTTPUpload', slot.eresult));

  setState(item, t('stSend'), 2);
  try {
    const url = storageUrl(slot);
    const headers = new Headers();
    for (const [k, v] of slot.headers) if (!/^(host|content-length)$/i.test(k)) headers.set(k, v);
    const r = await fetch(url, { method: 'PUT', headers, body: bytes, credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(180000) });
    if (!r.ok) throw new Error(t('errPut', r.status));
  } catch (e) {
    try { await inChat(tabId, 'commit', { ...base, ok: false }); } catch (_) {}
    throw e;
  }

  setState(item, t('stCommit'), 3);
  const commit = await inChat(tabId, 'commit', { ...base, ok: true });
  if (commit.eresult !== 1 || !commit.committed) throw new Error(t('errSteam', 'CommitHTTPUpload', commit.eresult));

  setState(item, t('stPublish'), 4);
  const pub = await inChat(tabId, 'publish', { ...base, title });
  if (pub.eresult !== 1 || !/^\d{5,20}$/.test(pub.id)) throw new Error(t('errSteam', 'Publish', pub.eresult));

  item.id = pub.id;
  if (target.resize) {
    // Не критично: элемент уже опубликован, без этого он просто будет мельче в витрине.
    try { await inChat(tabId, 'resize', { ...base, id: pub.id }); } catch (_) {}
  }
  const a = document.createElement('a');
  a.href = 'https://steamcommunity.com/sharedfiles/filedetails/?id=' + pub.id;
  a.target = '_blank'; a.rel = 'noopener';
  a.textContent = t('done') + ' · ' + pub.id;
  setState(item, '', 5, 'ok');
  item.state.replaceChildren(a);
}

// Пустое название → невидимый символ U+3164, чтобы под картинкой в витрине не было подписи.
// Остальные файлы нумеруются, чтобы их можно было различить при выборе в витрине.
function titleFor(n) {
  const base = $('title').value.trim();
  if (n === 1) return base || 'ㅤ';
  return base ? base + ' ' + n : String(n);
}

$('upload').addEventListener('click', async () => {
  const todo = items.filter((i) => !i.error && !i.id);
  if (busy || !todo.length) return;
  const mode = $('mode').value, target = TARGETS[mode];
  busy = true; refresh();
  $('status').className = 'muted';
  $('status').textContent = t('connecting');
  let chat;
  try {
    chat = await openChat();
    const me = await waitLogin(chat.id);
    $('account').removeAttribute('data-i18n');
    $('account').textContent = t('accReady', me.name || me.steamid);
    $('showcases').href = 'https://steamcommunity.com/profiles/' + me.steamid + '/edit/showcases';
    $('mine').href = 'https://steamcommunity.com/profiles/' + me.steamid + '/' + target.tab + '/';
    $('status').textContent = '';
    let n = 0;
    for (const item of todo) {
      n++;
      try { await uploadOne(chat.id, me.steamid, item, titleFor(n), target); }
      catch (e) { item.error = e.message; setState(item, e.message, undefined, 'bad'); }
    }
    const ok = items.filter((i) => i.id).length;
    $('status').textContent = ok ? t('allDone', ok) : '';
  } catch (e) {
    $('status').className = 'bad';
    $('status').textContent = e.message;
  } finally {
    if (chat && chat.own) chrome.tabs.remove(chat.id).catch(() => {});
    busy = false; refresh();
  }
});
