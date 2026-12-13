import {Input, MP4, HLS_FORMATS, UrlSource, Output, Mp4OutputFormat, StreamTarget, Conversion} from './mediabunny.min.mjs';

async function bookmark() {
  try {
    if (location.hostname === 'streamingcommunityz.place') {
      const match = location.pathname.match(/^\/it\/(?:titles|watch)\/(\d+)/);
      if (!match) return alert('Apri prima la scheda del film.');
      const response = await fetch('/it/iframe/' + match[1]);
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      const player = new URL(page.querySelector('iframe').src);
      if (player.origin !== 'https://vixcloud.cc') throw Error();
      location.assign(player.href);
    } else if (location.hostname === 'vixcloud.cc') {
      const playlist = performance.getEntriesByType('resource')
        .map(entry => new URL(entry.name))
        .find(url => url.origin === location.origin && url.pathname.startsWith('/playlist/'));
      if (!playlist) return alert('Avvia la riproduzione e riprova.');
      prompt('Copia la playlist per Riva', playlist.href);
    } else alert('Apri la scheda del film su StreamingCommunity.');
  } catch {
    alert('Player non disponibile.');
  }
}
const get = selector => document.querySelector(selector);
get('#copy').onclick = async () => {
  const code = 'javascript:void(' + bookmark.toString().replace(/\s+/g,' ') + ')()';
  try {
    await navigator.clipboard.writeText(code);
    get('#copy').textContent = 'Codice copiato';
  } catch {
    prompt('Copia il codice', code);
  }
};

const message = get('#message');
const save = get('#save');
const progress = get('progress');
const video = get('video');
const stop = get('#stop');
let lastFile;
async function clearPreview() {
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
  get('#search').disabled = get('#url').disabled = get('#paste').disabled = get('#full').disabled = get('#sample').disabled = true;
  await clearPreview();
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
    get('#search').disabled = get('#url').disabled = get('#paste').disabled = get('#full').disabled = get('#sample').disabled = false;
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
get('#search').onclick = () => showSearch(true);
get('#link').onclick = () => showSearch(false);
get('#help').onclick = () => {
  get('#guide').open = true;
  get('#guide').scrollIntoView({behavior:'smooth'});
};
get('#paste').onclick = async () => {
  try {
    get('#url').value = await navigator.clipboard.readText();
  } catch {
    get('#url').focus();
    message.textContent = 'Tieni premuto nel campo per incollare il link.';
  }
};

const info = get('#info');
const results = get('#results');
let request;
get('#source').onchange = () => {
  request?.abort();
  results.replaceChildren();
  info.textContent = '';
};
get('form').onsubmit = async event => {
  event.preventDefault();
  const host = get('#source').value;
  const query = get('#query').value.trim();
  if (!query) return;
  get('#source').onchange();
  if (host === 'sc') {
    window.open('https://streamingcommunityz.place/it/search?q=' + encodeURIComponent(query), '_blank', 'noopener,noreferrer');
    info.textContent = 'Apri il film e usa il preferito Riva. Trovi le istruzioni nella guida.';
    return;
  }
  request = new AbortController();
  const {signal} = request;
  const api = 'https://' + host + '/api/v1/';
  async function read(path) {
    const response = await fetch(api + path, {signal});
    if (!response.ok) throw Error();
    return response.json();
  }
  info.textContent = 'Ricerca…';
  try {
    const {data} = await read('search/videos?count=10&search=' + encodeURIComponent(query));
    info.textContent = data.length ? 'Seleziona un video da importare.' : 'Nessun risultato.';
    for (const item of data) {
      const button = document.createElement('button');
      button.textContent = item.name;
      button.onclick = async () => {
        results.inert = true;
        try {
          const details = await read('videos/' + encodeURIComponent(item.uuid));
          const playlist = details.streamingPlaylists?.find(track => track.type === 1);
          const url = playlist?.playlistUrl || details.files?.[0]?.fileUrl;
          if (!url) throw Error();
          get('#url').value = url;
          message.textContent = item.name;
          showSearch(false);
        } catch {
          if (!signal.aborted) info.textContent = 'Video non disponibile.';
        } finally {
          results.inert = false;
        }
      };
      results.append(button);
    }
  } catch {
    if (!signal.aborted) info.textContent = 'Catalogo non raggiungibile. Riprova.';
  }
};
