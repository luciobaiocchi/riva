import {Input, MP4, HLS_FORMATS, UrlSource, Output, Mp4OutputFormat, StreamTarget, Conversion} from './mediabunny.min.mjs';

const get = selector => document.querySelector(selector);
let player;
let generation = 0;
const message = get('#message');
const save = get('#save');
const progress = get('progress');
const video = get('video');
const stop = get('#stop');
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
  if (lastFile) {
    await lastFile.directory.removeEntry(lastFile.name).catch(() => {});
    lastFile = undefined;
  }
}
get('#clear').onclick = async () => {
  await clearPreview();
  message.textContent = 'Anteprima rimossa';
};

async function convert(sample) {
  const url = get('#url').value.trim();
  if (!url.startsWith('https://')) {
    message.textContent = 'Inserisci un indirizzo HTTPS.';
    return;
  }
  setBusy(true);
  progress.hidden = stop.hidden = false;
  progress.value = 0;
  message.textContent = 'Lettura delle tracce…';
  let input, writer, conversion, directory, cancelled = false;
  const name = 'riva-' + crypto.randomUUID() + '.mp4';
  stop.onclick = () => {
    cancelled = true;
    conversion?.cancel().catch(() => {});
    input?.dispose();
  };
  try {
    await clearPreview();
    if (!window.FileSystemFileHandle?.prototype.createWritable) {
      message.textContent = 'Scrittura locale non disponibile. Aggiorna Safari o usa un browser più recente.';
      return;
    }
    directory = await navigator.storage.getDirectory();
    const handle = await directory.getFileHandle(name, {create:true});
    writer = await handle.createWritable();
    const target = new StreamTarget(new WritableStream({
      write: ({position,data}) => writer.write({type:'write',position,data})
    }), {chunked:true});
    input = new Input({formats:[...HLS_FORMATS, MP4], source:new UrlSource(url,{
      getRetryDelay: count => count < 2 ? 1 : null
    })});
    const output = new Output({format:new Mp4OutputFormat({fastStart:false}),target});
    if (cancelled) throw Error();
    conversion = await Conversion.init({input,output,tracks:'primary',
      trim:sample ? {end:12} : undefined});
    if (!conversion.isValid || conversion.discardedTracks.length) throw Error('Tracce incompatibili');
    conversion.onProgress = fraction => {
      progress.value = fraction;
      message.textContent = 'Creazione MP4 · ' + Math.floor(fraction*100) + '%';
    };
    await conversion.execute();
    await writer.close();
    writer = null;
    const file = await handle.getFile();
    save.href = video.src = URL.createObjectURL(file);
    lastFile = {directory, name};
    save.hidden = video.hidden = get('#clear').hidden = false;
    message.textContent = 'Pronto · ' + (file.size/1e6).toFixed(1) + ' MB';
  } catch (error) {
    console.warn(error.name);
    message.textContent = cancelled ? 'Annullato' : 'Conversione fallita. Controlla la playlist, lo spazio e il supporto di scrittura del browser.';
    await writer?.abort().catch(()=>{});
    await directory?.removeEntry(name).catch(()=>{});
  } finally {
    input?.dispose();
    progress.hidden = stop.hidden = true;
    setBusy(false);
  }
}
get('#sample').onclick = () => convert(true);
get('#full').onclick = () => convert(false);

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
  for (const control of document.querySelectorAll('nav button, #url, #paste, .actions button, #sample')) {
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

get('#watch').onclick = async () => {
  const url = get('#url').value.trim();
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
  async function page(path) {
    const url = new URL(path, root);
    if (url.protocol !== 'https:') throw Error();
    const response = await fetch(url, {signal, credentials:'omit', redirect:'error'});
    if (!response.ok) throw Error();

    const template = document.createElement('template');
    template.innerHTML = await response.text();
    const data = template.content.querySelector('[data-page]')?.dataset.page;
    return {props:data ? JSON.parse(data).props : {}, content:template.content};
  }
  async function search() {
    const {props} = await page('/it/search?q=' + encodeURIComponent(query));
    return props.titles.map(title => {
      const poster = title.images?.find(image => image.type === 'poster');
      return {
        name: title.name,
        id: title.id,
        previewPath: poster && props.cdn_url + '/images/' + encodeURIComponent(poster.filename)
      };
    });
  }
  async function mediaUrl(item) {
    let path = '/it/watch/' + encodeURIComponent(item.id);
    // Inspect inert markup only. Never mount an external frame or run its scripts.
    for (let depth = 0; depth < 3; depth++) {
      const current = new URL(path, root);
      const {props, content} = await page(current);
      const direct = content.querySelector('video[src],video source[src]')?.getAttribute('src');
      const media = direct || props.playlistUrl || props.videoUrl;
      if (media) return new URL(media, current).href;
      const embed = props.embedUrl || content.querySelector('iframe[src]')?.getAttribute('src');
      if (!embed) break;
      path = new URL(embed, current);
    }
    throw Error();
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
          const url = await mediaUrl(item);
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
    if (!signal.aborted) info.textContent = 'Sorgente irraggiungibile o incompatibile con la ricerca dal browser.';
  }
};
