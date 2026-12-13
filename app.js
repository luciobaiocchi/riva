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

get('#watch').onclick = async () => {
  const url = get('#url').value.trim();
  if (!url.startsWith('https://')) {
    message.textContent = 'Indirizzo HTTPS non valido.';
    return;
  }
  if (lastFile) {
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
    if (video.canPlayType('application/vnd.apple.mpegurl') || /\.mp4($|[?#])/i.test(url)) {
      video.src = url;
    } else {
      const Hls = window.Hls;
      player = new Hls();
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
  async function read(path) {
    const response = await fetch(root + path, {signal, credentials:'omit', redirect:'error'});
    if (!response.ok) throw Error();
    return response;
  }
  async function page(path) {
    const response = await read(path);
    const template = document.createElement('template');
    template.innerHTML = await response.text();
    const data = template.content.querySelector('[data-page]')?.dataset.page;
    return {props:data ? JSON.parse(data).props : {}, content:template.content};
  }
  async function search() {
    const term = encodeURIComponent(query);
    try {
      const response = await read('/api/v1/search/videos?count=18&search=' + term);
      const {data} = await response.json();
      if (!Array.isArray(data)) throw Error();
      return data;
    } catch (error) {
      if (signal.aborted) throw error;
      const {props} = await page('/it/search?q=' + term);
      return props.titles.slice(0, 18).map(title => {
        const poster = title.images?.find(image => image.type === 'poster');
        return {
          name:title.name,
          id:title.id,
          previewPath:poster && props.cdn_url + '/images/' + encodeURIComponent(poster.filename)
        };
      });
    }
  }
  async function mediaUrl(item) {
    if (item.uuid) {
      const response = await read('/api/v1/videos/' + encodeURIComponent(item.uuid));
      const details = await response.json();
      const playlist = details.streamingPlaylists?.find(track => track.type === 1);
      return playlist?.playlistUrl || details.files?.[0]?.fileUrl;
    }
    const {props, content} = await page('/it/watch/' + encodeURIComponent(item.id));
    const direct = content.querySelector('video[src],video source[src]')?.getAttribute('src');
    const path = direct || props.playlistUrl || props.videoUrl;
    return path && new URL(path, root).href;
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
      const path = item.previewPath || item.thumbnailPath;
      const image = path && new URL(path, root);
      cover.src = image?.protocol === 'https:' ? image.href : 'icon.png';
      if (item.id && !item.uuid) cover.className = 'poster';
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
