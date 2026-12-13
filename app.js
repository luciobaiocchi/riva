import {downloads} from './download.js';
const get = selector => document.querySelector(selector);
let player;
let generation = 0;
const message = get('#message');
const save = get('#save');
const video = get('video');
let lastFile;
async function clearPreview() {
  generation++;
  get('#buffer').hidden = true;
  player?.destroy();
  player = undefined;
  video.onerror = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
  URL.revokeObjectURL(save.href);
  save.removeAttribute('href');
  save.hidden = video.hidden = get('#clear').hidden = true;
  lastFile = false;
}
function preview(file) {
  save.href = video.src = URL.createObjectURL(file);
  lastFile = true;
  save.hidden = video.hidden = get('#clear').hidden = false;
}
get('#clear').onclick = async () => {
  await clearPreview();
  await manager.clear();
};

async function page(url, signal) {
  if (url.protocol !== 'https:') throw Error();
  const response = await fetch(url, {signal, credentials:'omit', redirect:'error'});
  if (!response.ok) throw Error();

  const template = document.createElement('template');
  template.innerHTML = await response.text();
  const data = template.content.querySelector('[data-page]')?.dataset.page;
  return {props:data ? JSON.parse(data).props : {}, content:template.content};
}
async function mediaUrl(path, signal) {
  // Inspect inert markup only. Never mount an external frame or run its scripts.
  for (let depth = 0; depth < 3; depth++) {
    const current = new URL(path);
    const {props, content} = await page(current, signal);
    const direct = content.querySelector('video[src],video source[src]')?.getAttribute('src');
    const media = direct || props.playlistUrl || props.videoUrl;
    if (media) return new URL(media, current).href;
    const embed = props.embedUrl || content.querySelector('iframe[src]')?.getAttribute('src');
    if (!embed) break;
    path = new URL(embed, current);
  }
  throw Error();
}

async function withVideo(action) {
  const link = get('#url').value.trim();
  let url;
  try {
    url = new URL(link);
    if (url.protocol !== 'https:' || url.username || url.password) throw Error();
  } catch {
    message.textContent = 'Indirizzo HTTPS non valido.';
    return;
  }
  if (!/^\/(?:[a-z]{2}\/)?watch\/\d+\/?$/i.test(url.pathname)) {
    return action(link);
  }
  message.textContent = 'Ricerca del flusso video…';
  setBusy(true);
  let stream;
  try {
    stream = await mediaUrl(url, AbortSignal.timeout(12000));
    if (!stream.startsWith('https://')) throw Error();
  } catch {
    message.textContent = 'Questo link apre una pagina. Riva non riesce a leggerne il video. Serve un link HLS o MP4 accessibile.';
    return;
  } finally {
    setBusy(false);
  }
  return action(stream);
}

const manager = downloads({get, showSearch, setBusy, clearPreview, preview});
get('#sample').onclick = () => withVideo(url => manager.start(true, url));
get('#full').onclick = () => withVideo(url => manager.start(false, url));

function showSearch(searching) {
  get('#catalog').hidden = !searching;
  get('#import').hidden = searching;
  get('#search').setAttribute('aria-pressed', String(searching));
  get('#link').setAttribute('aria-pressed', String(!searching));
}
get('#search').onclick = () => {
  video.pause();
  showSearch(true);
};
get('#link').onclick = () => {
  if (get('#direct').hidden) {
    clearPreview();
    get('#title').textContent = message.textContent = get('#url').value = '';
    get('#direct').hidden = false;
  }
  showSearch(false);
};
function setBusy(busy) {
  for (const control of document.querySelectorAll('nav button, #url, #paste, #watch, #full, #sample')) {
    control.disabled = busy;
  }
}

get('#url').oninput = () => {
  clearPreview();
  message.textContent = '';
};
get('#paste').onclick = async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (get('#paste').disabled) return;
    get('#url').value = text;
    get('#url').oninput();
  } catch {
    get('#url').focus();
  }
};

const bufferSeconds = 90;
function showBuffer() {
  const meter = get('#buffer');
  meter.hidden = !player || video.hidden;
  if (meter.hidden) return;
  const ranges = video.buffered;
  let ahead = 0;
  for (let index = 0; index < ranges.length; index++) {
    if (ranges.start(index) <= video.currentTime && ranges.end(index) >= video.currentTime) {
      ahead = ranges.end(index) - video.currentTime;
      break;
    }
  }
  meter.textContent = Math.floor(ahead) + ' s precaricati';
}
for (const event of ['timeupdate', 'progress', 'seeking']) {
  video.addEventListener(event, showBuffer);
}

get('#watch').onclick = () => withVideo(play);
async function play(url) {
  if (!url.startsWith('https://')) {
    message.textContent = 'Indirizzo HTTPS non valido.';
    return;
  }
  if (lastFile || !video.hidden && !video.error && !message.textContent) {
    video.play().catch(() => message.textContent = 'Riproduzione non disponibile.');
    return;
  }
  clearPreview();
  const current = generation;
  const failed = () => {
    if (generation === current) message.textContent = 'Riproduzione non disponibile per questo video.';
  };
  message.textContent = '';
  video.hidden = false;
  video.onerror = failed;
  try {
    if (!window.Hls?.isSupported() || /\.mp4($|[?#])/i.test(url)) {
      video.src = url;
    } else {
      const Hls = window.Hls;
      player = new Hls({
        maxBufferLength: bufferSeconds,
        maxMaxBufferLength: bufferSeconds,
        backBufferLength: 20,
        preferManagedMediaSource: true
      });
      player.on(Hls.Events.BUFFER_APPENDED, showBuffer);
      player.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) failed();
      });
      player.loadSource(url);
      player.attachMedia(video);
    }
    await video.play();
  } catch (error) {
    if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') failed();
  }
};

const source = get('#source');
const info = get('#info');
const results = get('#results');
let request;

try {
  source.value = localStorage.getItem('catalog') || source.value;
} catch {}
get('#edit').onclick = () => {
  source.focus();
  source.select();
};
function resetResults() {
  request?.abort();
  results.replaceChildren();
  results.inert = false;
  info.textContent = '';
}
source.oninput = get('#query').oninput = resetResults;

function rootUrl() {
  const value = source.value.trim();
  if (!value) throw Error();
  const url = new URL(value.includes('://') ? value : 'https://' + value);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error();
  return url.origin;
}
source.onchange = () => {
  try {
    source.value = rootUrl();
    localStorage.setItem('catalog', source.value);
  } catch {}
};

get('form').onsubmit = async event => {
  event.preventDefault();
  resetResults();
  const query = get('#query').value.trim();
  if (!query) return;
  let root;
  try {
    root = rootUrl();
  } catch {
    info.textContent = 'Indirizzo della sorgente non valido.';
    return;
  }
  source.onchange();
  request = new AbortController();
  const {signal} = request;
  async function search() {
    const {props} = await page(new URL('/it/search?q=' + encodeURIComponent(query), root), signal);
    return props.titles.map(title => {
      const poster = title.images?.find(image => image.type === 'poster');
      return {
        name: title.name,
        id: title.id,
        previewPath: poster && props.cdn_url + '/images/' + encodeURIComponent(poster.filename)
      };
    });
  }
  info.textContent = 'Ricerca…';
  try {
    const data = await search();
    if (signal.aborted) return;
    info.textContent = data.length ? '' : 'Nessun risultato.';
    for (const item of data) {
      const button = document.createElement('button');
      const cover = document.createElement('img');
      cover.alt = '';
      cover.loading = 'lazy';
      cover.onerror = () => {
        cover.onerror = null;
        cover.src = 'icon.png';
      };
      const path = item.previewPath;
      const image = path && new URL(path, root);
      cover.src = image?.protocol === 'https:' ? image.href : 'icon.png';
      cover.className = 'poster';
      const title = document.createElement('span');
      title.textContent = item.name;
      button.append(cover, title);
      button.onclick = async () => {
        results.inert = true;
        info.textContent = 'Apertura…';
        try {
          const url = await mediaUrl(root + '/it/watch/' + encodeURIComponent(item.id), signal);
          if (signal.aborted) return;
          if (!url?.startsWith('https://')) throw Error();
          clearPreview();
          get('#url').value = url;
          get('#title').textContent = item.name;
          get('#direct').hidden = true;
          message.textContent = info.textContent = '';
          showSearch(false);
          get('#watch').focus();
        } catch {
          if (!signal.aborted) info.textContent = 'Video non disponibile.';
        } finally {
          if (!signal.aborted) results.inert = false;
        }
      };
      results.append(button);
    }
  } catch {
    if (!signal.aborted) info.textContent = 'Riva non può leggere il catalogo. La sorgente potrebbe bloccare le richieste da questo sito.';
  }
};

manager.restore();
