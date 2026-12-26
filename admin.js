/* Site Manager for Wan's Web (admin.html).
 *
 * Login: the GitHub token is stored in data/admin-key.json, encrypted with the
 * owner's password (AES-256-GCM, key from PBKDF2-SHA256). The password never
 * leaves the browser and the decrypted token is kept in memory only.
 *
 * Every change is published as one commit through the GitHub API, and
 * GitHub Pages redeploys the site about a minute later.
 */
'use strict';

const CONFIG = {
  owner: 'sherkaicode',
  repo: 'sherkaicode.github.io',
  branch: 'master',
  keyPath: 'data/admin-key.json',
  kdfIterations: 600000,
  minPasswordLength: 12,
  syncWorkflow: 'instagram-sync.yml',
};

// The three lists the manager edits. `key` identifies an entry for edit/remove.
const COLLECTIONS = {
  movies: {
    file: 'data/movies.json', indent: 2, newline: false, addAt: 'end',
    imageKey: 'cover_url', imageDir: 'images/movies', image: { maxWidth: 700, quality: 0.88 },
    key: m => `${m.title}\n${m.cover_url}`,
  },
  anime: {
    file: 'data/anime.json', indent: 2, newline: false, addAt: 'end',
    imageKey: 'cover_url', imageDir: 'images/anime', image: { maxWidth: 700, quality: 0.88 },
    key: m => `${m.title}\n${m.cover_url}`,
  },
  chess: {
    file: 'data/chess.json', indent: 4, newline: true, addAt: 'start',
    imageKey: 'image_url', imageDir: 'images/chess', image: { maxSide: 1000, quality: 0.85 },
    key: p => `id:${p.id}`,
  },
};

// ------------------------------------------------------------------ helpers

const GENRE_NAMES = {
  'science fiction film': 'Sci-Fi',
  'science fiction': 'Sci-Fi',
  'hard science fiction': 'Sci-Fi',
  'animated film': 'Animation',
  'animated feature film': 'Animation',
  'anime film': 'Anime',
  'romance film': 'Romance',
  'romantic comedy': 'Romantic Comedy',
  'romantic comedy film': 'Romantic Comedy',
  'biographical film': 'Biography',
  'documentary film': 'Documentary',
  'superhero film': 'Superhero',
  'film noir': 'Noir',
  'animated': 'Animation',
};

// Wikidata genres end in "film", "television series" and the like: keep the genre itself.
const GENRE_SUFFIX = /\s+(?:film|television series|television program(?:me)?|tv series|web series|miniseries)$/;

function shortGenre(label) {
  const l = label.toLowerCase().trim();
  if (GENRE_NAMES[l]) return GENRE_NAMES[l];
  const core = l.replace(GENRE_SUFFIX, '');
  if (GENRE_NAMES[core]) return GENRE_NAMES[core];
  return core.replace(/(^|[\s-])\w/g, c => c.toUpperCase());
}

// "Dune (2021 film)" -> "Dune", "The Office (American TV series)" -> "The Office"
function cleanTitle(pageTitle) {
  return pageTitle.replace(/\s*\([^()]*\b(?:film|series|miniseries)\)$/i, '').trim();
}

function yearFrom(text) {
  const m = /\b(18[89]\d|19\d\d|20\d\d)\b/.exec(text || '');
  return m ? Number(m[1]) : null;
}

function slugify(s) {
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'item';
}

// base "images/movies/dune-2021" -> "images/movies/dune-2021.webp", or -2, -3 ... if taken
function uniquePath(base, ext, taken) {
  let path = `${base}.${ext}`;
  for (let n = 2; taken.has(path); n++) path = `${base}-${n}.${ext}`;
  return path;
}

// Only images this manager created are ever deleted.
function isManaged(coll, path) {
  return typeof path === 'string' && path.startsWith(coll.imageDir + '/');
}

function formatJson(list, coll) {
  return JSON.stringify(list, null, coll.indent) + (coll.newline ? '\n' : '');
}

function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function base64ToBytes(b64) {
  return Uint8Array.from(atob(b64.replace(/\s/g, '')), c => c.charCodeAt(0));
}

function base64ToText(b64) {
  return new TextDecoder().decode(base64ToBytes(b64));
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const pad2 = n => String(n).padStart(2, '0');

// "2026-08-07" <-> "August 07, 2026" (the format manage_chess.py writes)
function formatChessDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${pad2(d)}, ${y}`;
}

function parseChessDate(text) {
  const m = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(text || '');
  const month = m ? MONTHS.indexOf(m[1]) : -1;
  return month < 0 ? null : `${m[3]}-${pad2(month + 1)}-${pad2(Number(m[2]))}`;
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

const DIARY_FIELDS = [['location', 'Location'], ['weather', 'Weather'], ['mood', 'Mood']];

// Diary fields -> the text shown on the Chess tab.
function composeDiary(diary) {
  const lines = DIARY_FIELDS.filter(([k]) => diary[k]).map(([k, label]) => `${label}: ${diary[k]}`);
  if (diary.log) lines.push(`Log: ${diary.log}`);
  return lines.join('\n');
}

// --------------------------------------------------------------- login crypto

async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function sealSecrets(secrets, password, iterations = CONFIG.kdfIterations) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, iterations);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(secrets))));
  return {
    version: 1,
    about: "Site Manager login. The GitHub token, encrypted with the owner's password (AES-256-GCM, PBKDF2-SHA256).",
    kdf: 'PBKDF2-SHA256',
    iterations,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ciphertext),
  };
}

async function openSecrets(box, password) {
  if (!box || box.version !== 1 || box.kdf !== 'PBKDF2-SHA256') throw new Error('The login file has an unknown format.');
  const key = await deriveKey(password, base64ToBytes(box.salt), box.iterations);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(box.iv) }, key, base64ToBytes(box.ciphertext));
  } catch (_) {
    const e = new Error('Wrong password.');
    e.wrongPassword = true;
    throw e;
  }
  return JSON.parse(new TextDecoder().decode(plain));
}

// ----------------------------------------------------------------- GitHub

async function gh(token, path, options = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    method: options.method || 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    cache: 'no-store',
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message; } catch (_) { /* no body */ }
    const err = new Error(`GitHub ${res.status}: ${detail || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

const repoPath = p => `/repos/${CONFIG.owner}/${CONFIG.repo}${p}`;

// File text at a commit or branch, or null if it doesn't exist.
async function readText(token, path, ref) {
  try {
    const f = await gh(token, repoPath(`/contents/${path}?ref=${encodeURIComponent(ref)}`));
    return base64ToText(f.content);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

/* One commit on top of the branch head.
 * prepare(read) -> { files: [{path, text} | {path, bytes}], remove: [path], ...extra }
 * read(path) returns the file's text in the parent commit. prepare re-runs if the
 * branch moved while saving, so it always works on the latest files. */
async function commitChanges(token, message, prepare) {
  for (let attempt = 1; ; attempt++) {
    const ref = await gh(token, repoPath(`/git/ref/heads/${CONFIG.branch}`));
    const parentSha = ref.object.sha;
    const parent = await gh(token, repoPath(`/git/commits/${parentSha}`));
    const plan = await prepare(path => readText(token, path, parentSha));

    const tree = [];
    for (const f of plan.files) {
      if (f.bytes) {
        const blob = await gh(token, repoPath('/git/blobs'), {
          method: 'POST', body: { content: bytesToBase64(f.bytes), encoding: 'base64' },
        });
        tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
      } else {
        tree.push({ path: f.path, mode: '100644', type: 'blob', content: f.text });
      }
    }
    for (const p of plan.remove || []) tree.push({ path: p, mode: '100644', type: 'blob', sha: null });

    const newTree = await gh(token, repoPath('/git/trees'), { method: 'POST', body: { base_tree: parent.tree.sha, tree } });
    const commit = await gh(token, repoPath('/git/commits'), {
      method: 'POST', body: { message, tree: newTree.sha, parents: [parentSha] },
    });
    try {
      await gh(token, repoPath(`/git/refs/heads/${CONFIG.branch}`), { method: 'PATCH', body: { sha: commit.sha, force: false } });
      return { ...plan, commit };
    } catch (e) {
      if (e.status === 422 && attempt < 3) continue; // branch moved meanwhile: redo on the new head
      throw e;
    }
  }
}

// change(currentList) -> { list, add: [{path, bytes}], remove: [path] }
async function commitCollection(token, coll, message, change) {
  return commitChanges(token, message, async read => {
    const text = await read(coll.file);
    const { list, add = [], remove = [] } = change(text ? JSON.parse(text) : []);
    return { list, files: [...add, { path: coll.file, text: formatJson(list, coll) }], remove };
  });
}

// Add a new entry, or replace the one being edited.
function upsert(coll, current, draft, entry) {
  if (draft.mode === 'add') {
    return coll.addAt === 'start' ? [entry, ...current] : [...current, entry];
  }
  const i = current.findIndex(x => coll.key(x) === coll.key(draft.original));
  if (i < 0) throw new Error('This entry was changed or removed on GitHub. Reload the page and try again.');
  const list = current.slice();
  list[i] = entry;
  return list;
}

// Managed images that nothing in the list uses any more.
function staleImages(coll, list, oldPaths) {
  return [...new Set(oldPaths)].filter(p => isManaged(coll, p) && !list.some(x => x[coll.imageKey] === p));
}

function explain(e) {
  const status = e && e.status;
  if (status === 401) return 'GitHub rejected the token. It may have expired or been revoked.';
  if (status === 404) return `The token can't see ${CONFIG.owner}/${CONFIG.repo}. When creating it, choose "Only select repositories" and pick that repository.`;
  if (status === 403) return 'The token is missing a permission. It needs "Contents: Read and write" (and "Actions: Read and write" for Sync now).';
  return (e && e.message) || String(e);
}

// ------------------------------------------------------------ search sources

// How to find each kind on Wikipedia, and how to tell its pages apart from the rest.
const SCREEN_KINDS = {
  Movie: {
    search: 'film',
    match: p => /\bfilm\b/i.test(p.description || '') || /film\)$/i.test(p.title),
  },
  Series: {
    search: 'TV series',
    match: p => {
      const desc = p.description || '';
      // Leave out pages about one season, and lists.
      if (/\bseason \d+$/i.test(p.title) || /^list of\b/i.test(p.title) || /^season\b/i.test(desc)) return false;
      return /\b(?:television|TV|web) (?:series|show|program|programme)\b|\bminiseries\b|\bsitcom\b|\bsoap opera\b/i.test(desc)
        || /\b(?:series|miniseries)\)$/i.test(p.title);
    },
  },
};

async function searchFilms(query, kind = 'Movie') {
  const how = SCREEN_KINDS[kind] || SCREEN_KINDS.Movie;
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', origin: '*',
    generator: 'search', gsrsearch: `${query} ${how.search}`, gsrlimit: '12',
    prop: 'pageimages|description|pageprops', piprop: 'thumbnail|original',
    pithumbsize: '400', pilicense: 'any', ppprop: 'wikibase_item',
  });
  const res = await fetch(`https://en.wikipedia.org/w/api.php?${params}`);
  if (!res.ok) throw new Error(`Wikipedia returned ${res.status}`);
  const data = await res.json();
  const pages = (data.query && data.query.pages || []).sort((a, b) => a.index - b.index);
  const matches = pages.filter(how.match);
  // An SVG (often a series logo) can't be converted here; Wikipedia's PNG thumbnail of it can.
  const usable = img => img && !/\.svg(?:\?|$)/i.test(img.source) ? img.source : null;
  // Pages without a picture stay: the poster can come from a file instead.
  return (matches.length ? matches : pages).map(p => ({
    title: cleanTitle(p.title),
    meta: p.description || '',
    year: yearFrom(p.title) || yearFrom(p.description),
    qid: p.pageprops && p.pageprops.wikibase_item,
    thumb: p.thumbnail ? p.thumbnail.source : p.original ? p.original.source : null,
    poster: usable(p.original) || usable(p.thumbnail),
    kind,
  }));
}

// Genres (P136) and first year from Wikidata: release date (P577), or start date (P580) for series.
async function filmDetails(qid, kind = 'Movie') {
  if (!qid) return { genres: [], year: null };
  const api = 'https://www.wikidata.org/w/api.php';
  const getJson = async url => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Wikidata returned ${r.status}`);
    return r.json();
  };
  const claims = async prop => {
    const j = await getJson(`${api}?action=wbgetclaims&entity=${qid}&property=${prop}&format=json&origin=*`);
    return (j.claims && j.claims[prop]) || [];
  };
  const [genreClaims, releaseClaims, startClaims] = await Promise.all(
    [claims('P136'), claims('P577'), kind === 'Series' ? claims('P580') : []]);
  const dateClaims = [...releaseClaims, ...startClaims];
  const ids = genreClaims.map(c => c.mainsnak.datavalue && c.mainsnak.datavalue.value.id).filter(Boolean).slice(0, 20);
  let labels = [];
  if (ids.length) {
    const ents = (await getJson(`${api}?action=wbgetentities&ids=${ids.join('|')}&props=labels&languages=en&format=json&origin=*`)).entities || {};
    labels = ids.map(id => ents[id] && ents[id].labels.en && ents[id].labels.en.value).filter(Boolean);
  }
  const years = dateClaims
    .map(c => c.mainsnak.datavalue && c.mainsnak.datavalue.value.time && parseInt(c.mainsnak.datavalue.value.time.slice(1, 5), 10))
    .filter(Boolean);
  return { genres: [...new Set(labels.map(shortGenre))], year: years.length ? Math.min(...years) : null };
}

const ANILIST_QUERY = `query ($search: String, $type: MediaType) {
  Page(perPage: 12) {
    media(search: $search, type: $type, sort: SEARCH_MATCH, isAdult: false) {
      title { romaji english } format startDate { year } coverImage { extraLarge large }
    }
  }
}`;

const FORMAT_NAMES = {
  TV: 'TV series', TV_SHORT: 'TV short', MOVIE: 'Movie', SPECIAL: 'Special', OVA: 'OVA', ONA: 'ONA',
  MUSIC: 'Music video', MANGA: 'Manga', NOVEL: 'Light novel', ONE_SHOT: 'One-shot',
};

// kind: 'Anime' | 'Manga'
async function searchAniList(query, kind) {
  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: ANILIST_QUERY, variables: { search: query, type: kind.toUpperCase() } }),
  });
  if (res.status === 429) throw new Error('AniList is busy. Wait a minute and try again.');
  if (!res.ok) throw new Error(`AniList returned ${res.status}`);
  const page = ((await res.json()).data || {}).Page;
  return ((page && page.media) || [])
    .filter(m => m.coverImage && (m.coverImage.extraLarge || m.coverImage.large))
    .map(m => {
      const year = m.startDate && m.startDate.year;
      const alt = m.title.english && m.title.romaji && m.title.romaji !== m.title.english ? m.title.romaji : '';
      return {
        title: m.title.english || m.title.romaji,
        meta: [FORMAT_NAMES[m.format] || m.format, year, alt].filter(Boolean).join(' · '),
        year: year || null,
        kind,
        thumb: m.coverImage.large || m.coverImage.extraLarge,
        poster: m.coverImage.extraLarge || m.coverImage.large,
      };
    });
}

// ----------------------------------------------------------------- images

// Resize and re-encode, which drops EXIF/GPS. src: a URL or a File/Blob.
async function prepareImage(src, { maxWidth, maxSide, quality }) {
  let blob = src;
  if (typeof src === 'string') {
    const r = await fetch(src, { mode: 'cors' });
    if (!r.ok) throw new Error(`Could not download the image (${r.status}).`);
    blob = await r.blob();
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch (_) {
    throw new Error("That image can't be read here. Try a JPG, PNG or WebP file.");
  }
  let scale = 1;
  if (maxWidth) scale = Math.min(scale, maxWidth / bitmap.width);
  if (maxSide) scale = Math.min(scale, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
  const encode = (type, q) => new Promise(resolve => canvas.toBlob(resolve, type, q));
  let out = await encode('image/webp', quality);
  let ext = 'webp';
  if (!out || out.type !== 'image/webp') { // Safari can't encode WebP
    out = await encode('image/jpeg', 0.9);
    ext = 'jpg';
  }
  return { bytes: new Uint8Array(await out.arrayBuffer()), ext, type: out.type };
}

// --------------------------------------------------------------------- UI

function initUI() {
  // Refuse to run inside another site's frame, where clicks and typing could be hijacked.
  if (window.top !== window.self) {
    document.body.textContent = 'Open this page directly.';
    return;
  }
  const $ = id => document.getElementById(id);
  const session = { token: '', keyBox: null, keyExists: false };
  const lists = { movies: null, anime: null, chess: null };
  const justUploaded = {}; // image path -> local preview until GitHub Pages has the file
  let draft = null;
  let rating = 0;
  let busy = false;

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  function say(id, text, kind = '') {
    const m = $(id);
    const base = m.dataset.base || (m.dataset.base = m.classList.contains('hint') ? 'hint' : 'msg');
    m.textContent = text;
    m.className = `${base} ${kind}`.trim();
  }

  function setBusy(on) {
    busy = on;
    document.querySelectorAll('main button').forEach(b => {
      if (!b.classList.contains('tab')) b.disabled = on;
    });
  }

  const imageSrc = path => justUploaded[path] || path;
  const stars = n => '★'.repeat(n) + '☆'.repeat(5 - n);
  const entryLabel = (name, item) => name === 'movies' ? (item && item.type === 'Series' ? 'series' : 'movie')
    : ({ anime: 'anime/manga', chess: 'chess diary entry' })[name];

  function notify(text, commit) {
    const box = $('status');
    box.replaceChildren(
      el('span', { text: `${text} The site updates in about a minute. ` }),
      el('a', { href: 'hobbies.html', target: '_blank', rel: 'noopener', text: 'Open Hobbies' }),
      commit ? el('span', { text: ' · ' }) : null,
      commit ? el('a', { href: commit.html_url, target: '_blank', rel: 'noopener', text: 'View commit' }) : null,
    );
    box.hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ================================================================ login
  function show(view) {
    for (const v of ['view-loading', 'view-login', 'view-setup', 'view-app']) $(v).hidden = v !== view;
  }

  async function fetchKeyBox() {
    const res = await fetch(CONFIG.keyPath, { cache: 'no-store' });
    if (res.ok) return res.json();
    if (res.status !== 404) throw new Error(`Could not load the login file (${res.status}).`);
    // Just set up? GitHub Pages may not have the file yet, so ask GitHub directly.
    const api = await fetch(`https://api.github.com${repoPath(`/contents/${CONFIG.keyPath}?ref=${CONFIG.branch}`)}`,
      { headers: { Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
    return api.ok ? api.json() : null;
  }

  async function start() {
    show('view-loading');
    try {
      session.keyBox = await fetchKeyBox();
    } catch (e) {
      say('loading-msg', `${e.message} Reload to try again.`, 'error');
      return;
    }
    session.keyExists = !!session.keyBox;
    if (!session.keyBox) return openSetup('first');
    show('view-login');
    $('login-password').focus();
  }

  $('login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const pw = $('login-password').value;
    if (!pw || busy) return;
    setBusy(true);
    say('login-msg', 'Unlocking…');
    try {
      const secrets = await openSecrets(session.keyBox, pw);
      $('login-password').value = '';
      say('login-msg', '');
      await enterApp(secrets.githubToken);
    } catch (err) {
      if (err.status === 401) openSetup('expired');
      else {
        say('login-msg', err.wrongPassword ? 'Wrong password.' : explain(err), 'error');
        $('login-password').select();
      }
    } finally {
      setBusy(false);
    }
  });

  $('forgot').addEventListener('click', () => openSetup('reset'));
  $('setup-back').addEventListener('click', () => { show('view-login'); say('login-msg', ''); });

  function openSetup(reason) {
    const text = {
      first: ['Set up the Site Manager', 'Connect a GitHub token once and choose a password. After that you only need the password.'],
      expired: ['Your GitHub token stopped working', 'It has expired or was revoked. Create a new token and choose a password (it can be the same one).'],
      reset: ['Reset your login', 'Paste a GitHub token and choose a new password. This replaces the old login.'],
    }[reason];
    $('setup-heading').textContent = text[0];
    $('setup-intro').textContent = text[1];
    $('setup-back').hidden = !session.keyBox;
    say('setup-msg', '');
    show('view-setup');
  }

  function checkNewPassword(p1, p2) {
    if (p1.length < CONFIG.minPasswordLength) return `Use at least ${CONFIG.minPasswordLength} characters. A few random words work well.`;
    if (p1 !== p2) return "The two passwords don't match.";
    return '';
  }

  async function saveLogin(token, password) {
    const box = await sealSecrets({ githubToken: token }, password);
    const result = await commitChanges(token, session.keyExists ? 'Update Site Manager login' : 'Set up Site Manager login',
      async () => ({ files: [{ path: CONFIG.keyPath, text: JSON.stringify(box, null, 2) + '\n' }] }));
    session.keyBox = box;
    session.keyExists = true;
    return result.commit;
  }

  $('setup-form').addEventListener('submit', async e => {
    e.preventDefault();
    if (busy) return;
    const token = $('setup-token').value.trim();
    const p1 = $('setup-pass').value;
    const problem = !token ? 'Paste your GitHub token.' : checkNewPassword(p1, $('setup-pass2').value);
    if (problem) return say('setup-msg', problem, 'error');
    setBusy(true);
    try {
      say('setup-msg', 'Checking the token…');
      await gh(token, '/user');
      await gh(token, repoPath(''));
      say('setup-msg', 'Encrypting and saving…');
      const commit = await saveLogin(token, p1);
      $('setup-form').reset();
      say('setup-msg', '');
      await enterApp(token);
      notify('Login saved. Next time, just type your password.', commit);
    } catch (err) {
      say('setup-msg', explain(err), 'error');
    } finally {
      setBusy(false);
    }
  });

  async function enterApp(token) {
    const user = await gh(token, '/user');
    session.token = token;
    $('gh-login').textContent = user.login;
    show('view-app');
    switchTab('movies');
  }

  $('logout').addEventListener('click', () => {
    session.token = '';
    location.reload();
  });

  // ================================================================= tabs
  function switchTab(name) {
    document.querySelectorAll('.tab').forEach(t => {
      const on = t.dataset.tab === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== name; });
    $('status').hidden = true;
    closeEditors();
    if (COLLECTIONS[name] && !lists[name]) loadList(name);
    if (name === 'photos') loadPhotoStatus();
  }
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  // ================================================================ lists
  async function loadList(name) {
    say(`list-msg-${name}`, 'Loading…');
    try {
      const text = await readText(session.token, COLLECTIONS[name].file, CONFIG.branch);
      lists[name] = text ? JSON.parse(text) : [];
      say(`list-msg-${name}`, lists[name].length ? '' : 'Nothing here yet.');
    } catch (e) {
      lists[name] = null;
      say(`list-msg-${name}`, `Could not load the list: ${explain(e)}`, 'error');
    }
    renderList(name);
  }

  function renderList(name) {
    const coll = COLLECTIONS[name];
    $(`list-${name}`).replaceChildren(...(lists[name] || []).map(item => {
      const src = item[coll.imageKey];
      const img = src ? el('img', { src: imageSrc(src), alt: '', loading: 'lazy' }) : el('span', { class: 'no-img' });
      if (src) img.addEventListener('error', () => img.classList.add('missing'));
      const meta = name === 'movies' ? `${item.type === 'Series' ? 'Series · ' : ''}${item.genre} · ${stars(item.rating)}`
        : name === 'anime' ? `${item.type} · ${stars(item.rating)}`
        : item.date;
      return el('div', { class: `list-item${name === 'chess' ? ' wide' : ''}` },
        img,
        el('div', { class: 'list-info' }, el('strong', { text: item.title }), el('span', { class: 'list-meta', text: meta })),
        el('div', { class: 'list-actions' },
          el('button', { class: 'link-btn', type: 'button', onclick: () => startEdit(name, item), text: 'Edit' }),
          el('button', { class: 'link-btn danger', type: 'button', onclick: () => removeEntry(name, item), text: 'Remove' }),
        ));
    }));
  }

  async function removeEntry(name, item) {
    if (busy || !confirm(`Remove “${item.title}”?`)) return;
    const coll = COLLECTIONS[name];
    setBusy(true);
    say(`list-msg-${name}`, 'Removing…');
    try {
      const result = await commitCollection(session.token, coll, `Remove ${entryLabel(name, item)}: ${item.title}`, current => {
        const list = current.filter(x => coll.key(x) !== coll.key(item));
        if (list.length === current.length) throw new Error('That entry is no longer on GitHub. Reload the page.');
        return { list, remove: staleImages(coll, list, [item[coll.imageKey]]) };
      });
      lists[name] = result.list;
      closeEditors();
      renderList(name);
      say(`list-msg-${name}`, '');
      notify(`Removed “${item.title}”.`, result.commit);
    } catch (err) {
      say(`list-msg-${name}`, explain(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  function startEdit(name, item) {
    if (name === 'chess') openChessEditor(item);
    else openMediaEditor(name, { mode: 'edit', original: item });
  }

  // =============================================================== search
  async function runSearch(name, query, search) {
    if (!query) return;
    $(`results-${name}`).replaceChildren();
    say(`search-msg-${name}`, 'Searching…');
    try {
      const results = await search();
      if (!results.length) return say(`search-msg-${name}`, 'Nothing found. Try the full title.', 'error');
      say(`search-msg-${name}`, 'Pick the right one:');
      $(`results-${name}`).replaceChildren(...results.map(r => el('button', {
        class: 'result', type: 'button', onclick: () => openMediaEditor(name, { mode: 'add', result: r }),
      },
        r.thumb ? el('img', { src: r.thumb, alt: '', loading: 'lazy' }) : el('span', { class: 'no-poster', text: 'No picture' }),
        el('strong', { text: r.title }),
        el('span', { class: 'result-meta', text: r.meta || (r.year ? String(r.year) : '') }),
      )));
    } catch (err) {
      say(`search-msg-${name}`, `Search failed: ${err.message}`, 'error');
    }
  }

  $('search-form-movies').addEventListener('submit', e => {
    e.preventDefault();
    const q = $('q-movies').value.trim();
    runSearch('movies', q, () => searchFilms(q, $('kind-movies').value));
  });

  $('search-form-anime').addEventListener('submit', e => {
    e.preventDefault();
    const q = $('q-anime').value.trim();
    runSearch('anime', q, () => searchAniList(q, $('kind-anime').value));
  });

  // ========================================================= media editor
  function closeEditors() {
    draft = null;
    $('media-editor').hidden = true;
    $('chess-editor').hidden = true;
  }

  function openEditorIn(name, editorId) {
    const editor = $(editorId);
    $(`slot-${name}`).append(editor);
    editor.hidden = false;
    editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function setRating(n) {
    rating = n;
    document.querySelectorAll('#me-stars button').forEach((b, i) => {
      b.classList.toggle('on', i < n);
      b.setAttribute('aria-pressed', String(i < n));
    });
  }
  document.querySelectorAll('#me-stars button').forEach((b, i) => b.addEventListener('click', () => setRating(i + 1)));

  function openMediaEditor(name, { mode, result, original }) {
    closeEditors();
    const isMovie = name === 'movies';
    const d = {
      coll: name, mode, original: original || null, posterFile: null,
      posterUrl: result ? result.poster : null, year: result ? result.year : null,
    };
    draft = d;
    $('me-heading').textContent = mode === 'add'
      ? `Add “${result.title}”${result.year ? ` (${result.year})` : ''}`
      : `Edit “${original.title}”`;
    $('me-title').value = mode === 'add' ? result.title : original.title;
    $('me-genre-row').hidden = !isMovie;
    // Older movie entries have no type: they are movies.
    const types = isMovie ? ['Movie', 'Series'] : ['Anime', 'Manga'];
    const type = (mode === 'add' ? result.kind : original.type) || types[0];
    if (!types.includes(type)) types.push(type);
    $('me-type').replaceChildren(...types.map(t => el('option', { value: t, text: t })));
    $('me-type').value = type;
    $('me-genre').value = isMovie && original ? original.genre : '';
    $('me-desc').value = original ? original.description : '';
    const poster = mode === 'add' ? result.poster : imageSrc(original.cover_url);
    $('me-poster').hidden = !poster;
    $('me-poster').src = poster || '';
    $('me-file').value = '';
    $('me-genre-chips').replaceChildren();
    setRating(original ? original.rating : 0);
    say('me-msg', '');
    say('me-poster-hint', mode === 'edit' ? 'Keeping the current image. Choose a file to replace it.'
      : !poster ? 'Wikipedia has no picture for this one. Choose a poster file.'
      : result.kind === 'Series' ? 'Picture from Wikipedia, often a logo or title card for series. Choose your own poster file for a better look.'
      : isMovie ? 'Poster from Wikipedia, which only keeps small posters. Use your own file for a sharper one.'
        : 'Cover from AniList.');
    openEditorIn(name, 'media-editor');

    if (isMovie && mode === 'add') {
      $('me-genre-chips').append(el('span', { class: 'hint', text: 'Looking up genres…' }));
      filmDetails(result.qid, result.kind).then(det => {
        if (draft !== d) return;
        if (!d.year && det.year) d.year = det.year;
        showGenres(det.genres);
      }).catch(() => { if (draft === d) showGenres([]); });
    }
  }

  function showGenres(genres) {
    $('me-genre-chips').replaceChildren(...genres.slice(0, 8).map(g => el('button', {
      class: 'chip', type: 'button', text: g, onclick: () => { $('me-genre').value = g; },
    })));
    if (!genres.length) $('me-genre-chips').append(el('span', { class: 'hint', text: 'No genres found. Type one above.' }));
    else if (!$('me-genre').value) $('me-genre').value = genres[0];
  }

  $('me-file').addEventListener('change', () => {
    const f = $('me-file').files[0];
    if (!f || !draft) return;
    draft.posterFile = f;
    $('me-poster').src = URL.createObjectURL(f);
    $('me-poster').hidden = false;
    say('me-poster-hint', `Using your file: ${f.name}`);
  });

  $('me-cancel').addEventListener('click', closeEditors);

  $('media-form').addEventListener('submit', async e => {
    e.preventDefault();
    const d = draft;
    if (!d || busy) return;
    const coll = COLLECTIONS[d.coll];
    const isMovie = d.coll === 'movies';
    const title = $('me-title').value.trim();
    const genre = $('me-genre').value.trim();
    const type = $('me-type').value;
    const description = $('me-desc').value.trim();
    if (!title) return say('me-msg', 'Add a title.', 'error');
    if (isMovie && !genre) return say('me-msg', 'Add a genre.', 'error');
    if (!(rating >= 1 && rating <= 5)) return say('me-msg', 'Pick a star rating.', 'error');
    if (!description) return say('me-msg', 'Write a short description.', 'error');
    if (d.mode === 'add' && !d.posterFile && !d.posterUrl) return say('me-msg', 'Choose a poster file.', 'error');
    if (d.mode === 'add' && (lists[d.coll] || []).some(m => m.title.toLowerCase() === title.toLowerCase())
        && !confirm(`“${title}” is already on the list. Add it again?`)) return;

    setBusy(true);
    try {
      let image = null;
      if (d.posterFile || d.mode === 'add') {
        say('me-msg', 'Preparing the image…');
        image = await prepareImage(d.posterFile || d.posterUrl, coll.image);
      }
      say('me-msg', 'Publishing…');
      let newPath = null;
      const verb = d.mode === 'add' ? 'Add' : 'Update';
      const result = await commitCollection(session.token, coll,
        `${verb} ${entryLabel(d.coll, { type })}: ${title}${d.mode === 'add' && d.year ? ` (${d.year})` : ''}`, current => {
          let path = d.original ? d.original.cover_url : null;
          const add = [];
          if (image) {
            const base = `${coll.imageDir}/${slugify(title)}${d.year ? '-' + d.year : ''}`;
            path = uniquePath(base, image.ext, new Set(current.map(x => x.cover_url)));
            add.push({ path, bytes: image.bytes });
            newPath = path;
          }
          const entry = isMovie
            ? { title, type, genre, rating, cover_url: path, description }
            : { title, type, rating, cover_url: path, description };
          const list = upsert(coll, current, d, entry);
          const remove = image && d.original ? staleImages(coll, list, [d.original.cover_url]) : [];
          return { list, add, remove };
        });
      if (newPath) justUploaded[newPath] = URL.createObjectURL(new Blob([image.bytes], { type: image.type }));
      lists[d.coll] = result.list;
      renderList(d.coll);
      closeEditors();
      $(`results-${d.coll}`).replaceChildren();
      say(`search-msg-${d.coll}`, '');
      notify(`${d.mode === 'add' ? 'Added' : 'Updated'} “${title}”.`, result.commit);
    } catch (err) {
      say('me-msg', explain(err), 'error');
    } finally {
      setBusy(false);
    }
  });

  // ========================================================= chess diary
  $('chess-new').addEventListener('click', () => openChessEditor(null));

  function openChessEditor(original) {
    closeEditors();
    const raw = !!original && !original.diary; // older posts: edit the text as one block
    draft = { coll: 'chess', mode: original ? 'edit' : 'add', original, photoFile: null, raw };
    $('ce-heading').textContent = original ? `Edit “${original.title}”` : 'New diary entry';
    $('ce-title').value = original ? original.title : '';
    $('ce-date').value = (original && parseChessDate(original.date)) || todayISO();
    const diary = (original && original.diary) || {};
    for (const [k] of DIARY_FIELDS) $(`ce-${k}`).value = diary[k] || '';
    $('ce-log').value = diary.log || '';
    $('ce-content').value = raw ? original.content : '';
    $('ce-diary-fields').hidden = raw;
    $('ce-raw-fields').hidden = !raw;
    $('ce-file').value = '';
    const img = original && original.image_url;
    $('ce-photo').src = img ? imageSrc(img) : '';
    $('ce-photo').hidden = !img;
    say('ce-photo-hint', img ? 'Choose a file to replace the photo.' : 'A screenshot of the position, or any photo.');
    say('ce-msg', '');
    openEditorIn('chess', 'chess-editor');
    $('ce-title').focus();
  }

  $('ce-file').addEventListener('change', () => {
    const f = $('ce-file').files[0];
    if (!f || !draft) return;
    draft.photoFile = f;
    $('ce-photo').src = URL.createObjectURL(f);
    $('ce-photo').hidden = false;
    say('ce-photo-hint', `Using your file: ${f.name}`);
  });

  $('ce-cancel').addEventListener('click', closeEditors);

  $('chess-form').addEventListener('submit', async e => {
    e.preventDefault();
    const d = draft;
    if (!d || busy) return;
    const coll = COLLECTIONS.chess;
    const title = $('ce-title').value.trim();
    const iso = $('ce-date').value;
    if (!title) return say('ce-msg', 'Add a title.', 'error');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return say('ce-msg', 'Pick a date.', 'error');
    const diary = {};
    for (const [k] of DIARY_FIELDS) {
      const v = $(`ce-${k}`).value.trim();
      if (v) diary[k] = v;
    }
    const log = $('ce-log').value.trim();
    if (log) diary.log = log;
    if (!d.raw && !log) return say('ce-msg', 'Write something in the log.', 'error');
    const content = d.raw ? $('ce-content').value.trim() : composeDiary(diary);

    setBusy(true);
    try {
      let image = null;
      if (d.photoFile) {
        say('ce-msg', 'Preparing the photo…');
        image = await prepareImage(d.photoFile, coll.image);
      }
      say('ce-msg', 'Publishing…');
      let newPath = null;
      const result = await commitCollection(session.token, coll,
        `${d.mode === 'add' ? 'Add' : 'Update'} chess diary entry: ${title}`, current => {
          let path = d.original ? d.original.image_url : '';
          const add = [];
          if (image) {
            path = uniquePath(`${coll.imageDir}/${iso}-${slugify(title)}`, image.ext, new Set(current.map(x => x.image_url)));
            add.push({ path, bytes: image.bytes });
            newPath = path;
          }
          const id = d.mode === 'add'
            ? Math.max(0, ...current.map(p => Number(p.id) || 0)) + 1
            : d.original.id;
          const entry = { id, title, date: formatChessDate(iso), content, image_url: path || '' };
          if (!d.raw) entry.diary = diary;
          const list = upsert(coll, current, d, entry);
          const remove = image && d.original ? staleImages(coll, list, [d.original.image_url]) : [];
          return { list, add, remove };
        });
      if (newPath) justUploaded[newPath] = URL.createObjectURL(new Blob([image.bytes], { type: image.type }));
      lists.chess = result.list;
      renderList('chess');
      closeEditors();
      notify(`${d.mode === 'add' ? 'Added' : 'Updated'} “${title}”.`, result.commit);
    } catch (err) {
      say('ce-msg', explain(err), 'error');
    } finally {
      setBusy(false);
    }
  });

  // ========================================================= photography
  async function loadPhotoStatus() {
    say('photos-msg', 'Checking…');
    $('photos-run').replaceChildren();
    try {
      const text = await readText(session.token, 'data/photography.json', CONFIG.branch);
      const photos = text ? JSON.parse(text) : [];
      const fromIg = photos.filter(p => p.instagram_url).length;
      say('photos-msg', fromIg
        ? `${fromIg} photos on the site come from Instagram.`
        : 'Not synced yet. The site still shows the old photos.');
    } catch (e) {
      say('photos-msg', `Could not read the photos: ${explain(e)}`, 'error');
    }
    try {
      const runs = await gh(session.token, repoPath(`/actions/workflows/${CONFIG.syncWorkflow}/runs?per_page=1`));
      const run = runs.workflow_runs && runs.workflow_runs[0];
      if (run) {
        const outcome = run.status !== 'completed' ? 'running now'
          : run.conclusion === 'success' ? 'succeeded' : `failed (${run.conclusion})`;
        $('photos-run').append(
          el('span', { text: `Last sync ${new Date(run.created_at).toLocaleString()}: ${outcome}. ` }),
          el('a', { href: run.html_url, target: '_blank', rel: 'noopener', text: 'Details' }));
      } else {
        $('photos-run').append(el('span', { text: 'The sync has not run yet.' }));
      }
    } catch (e) {
      $('photos-run').append(el('span', {
        text: e.status === 403 ? 'Give the token "Actions: Read and write" to see sync runs here.' : 'No sync runs found yet.',
      }));
    }
  }

  $('sync-now').addEventListener('click', async () => {
    if (busy) return;
    setBusy(true);
    try {
      await gh(session.token, repoPath(`/actions/workflows/${CONFIG.syncWorkflow}/dispatches`),
        { method: 'POST', body: { ref: CONFIG.branch } });
      say('photos-msg', 'Sync started. New photos appear on the site in a few minutes.');
      setTimeout(loadPhotoStatus, 4000);
    } catch (err) {
      say('photos-msg', err.status === 403
        ? 'The token needs "Actions: Read and write" to start a sync. You can also run it from the Actions tab on GitHub.'
        : explain(err), 'error');
    } finally {
      setBusy(false);
    }
  });

  // ============================================================ settings
  $('settings-form').addEventListener('submit', async e => {
    e.preventDefault();
    if (busy) return;
    const newToken = $('set-token').value.trim();
    const p1 = $('set-pass').value;
    const problem = checkNewPassword(p1, $('set-pass2').value);
    if (problem) return say('settings-msg', problem, 'error');
    setBusy(true);
    try {
      const token = newToken || session.token;
      if (newToken) {
        say('settings-msg', 'Checking the new token…');
        await gh(newToken, '/user');
        await gh(newToken, repoPath(''));
      }
      say('settings-msg', 'Encrypting and saving…');
      const commit = await saveLogin(token, p1);
      session.token = token;
      $('settings-form').reset();
      say('settings-msg', 'Saved. Use the new password next time.');
      notify('Login updated.', commit);
    } catch (err) {
      say('settings-msg', explain(err), 'error');
    } finally {
      setBusy(false);
    }
  });

  start();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CONFIG, COLLECTIONS, shortGenre, cleanTitle, yearFrom, slugify, uniquePath, isManaged, formatJson,
    bytesToBase64, base64ToBytes, base64ToText, formatChessDate, parseChessDate, composeDiary,
    sealSecrets, openSecrets, commitChanges, commitCollection, upsert, staleImages,
    searchFilms, filmDetails, searchAniList, explain,
  };
} else if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', initUI);
}
