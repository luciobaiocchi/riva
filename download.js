import {Input, CustomSource, MP4, HLS_FORMATS, UrlSource, Output, Mp4OutputFormat, StreamTarget, Conversion} from './mediabunny.min.mjs';

const key = 'riva-download-v1';
const fileName = 'video.mp4';
const mb = bytes => (bytes / 1e6).toFixed(2).replace('.', ',') + ' MB';
function current() {
  const job = JSON.parse(localStorage.getItem(key) || 'null');
  return /^riva-[0-9a-f-]{36}$/.test(job?.id) ? job : null;
}
const persist = job => localStorage.setItem(key, JSON.stringify(job));

function eta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'stima in corso';
  if (seconds < 60) return Math.ceil(seconds) + ' s rimasti';
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return minutes + ' min rimasti';
  return Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min rimasti';
}

// Sample once per second. Network bytes arrive before segments are committed,
// while the MP4 timeline can advance from local files without any network.
function transferMeter() {
  const samples = [];
  let received = 0;
  let progressStart;
  return {
    add(bytes) {
      received += bytes;
    },
    sample(progress, estimating) {
      const now = performance.now() / 1000;
      const point = {time:now, received, progress};
      samples.push(point);
      while (samples[0].time < now - 60) samples.shift();
      const recent = samples.find(item => item.time >= now - 15);
      const rate = (received - recent.received) / Math.max(1, now - recent.time);

      if (!estimating) progressStart = undefined;
      else progressStart ??= point;
      let remaining = 0;
      if (progressStart) {
        const first = progressStart.time < samples[0].time ? samples[0] : progressStart;
        const elapsed = now - first.time;
        const advanced = progress - first.progress;
        if (elapsed >= 5 && advanced > 0) remaining = elapsed * (1 - progress) / advanced;
      }
      return {rate, remaining};
    }
  };
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      window.removeEventListener('online', finish);
      signal.removeEventListener('abort', finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
    window.addEventListener('online', finish);
    signal.addEventListener('abort', finish);
  });
}

// Commit each resource to OPFS before handing it to the muxer. An interrupted
// createWritable leaves an empty file, which is treated as a cache miss.
async function cacheFile(directory, request) {
  const identity = JSON.stringify([request.url, request.headers.get('Range')]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const name = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2,'0')).join('');
  return directory.getFileHandle(name, {create:true});
}

async function fromDisk(file) {
  const size = new DataView(await file.slice(0,4).arrayBuffer()).getUint32(0);
  const meta = JSON.parse(await file.slice(4,4+size).text());
  const response = new Response(file.slice(4+size), meta);
  Object.defineProperties(response, {
    url: {value:meta.url}, redirected: {value:meta.redirected}
  });
  return response;
}

async function storeResponse(handle, response, signal, meter) {
  const meta = new TextEncoder().encode(JSON.stringify({
    status:response.status, headers:[...response.headers],
    url:response.url, redirected:response.redirected
  }));
  const prefix = new DataView(new ArrayBuffer(4));
  prefix.setUint32(0, meta.length);
  const stream = await handle.createWritable();
  try {
    await stream.write(prefix);
    await stream.write(meta);
    const idle = new AbortController();
    let timer;
    function resetDeadline() {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new DOMException('Timeout', 'TimeoutError')), 90000);
    }
    // Avoid a separate filesystem write for every small network packet.
    const batchSize = 256 * 1024;
    let batch = new Uint8Array(batchSize);
    let used = 0;
    const monitor = new TransformStream({
      start: resetDeadline,
      transform(chunk, output) {
        resetDeadline();
        meter.add(chunk.byteLength);
        if (used && used + chunk.byteLength > batchSize) {
          output.enqueue(batch.subarray(0, used));
          batch = new Uint8Array(batchSize);
          used = 0;
        }
        if (chunk.byteLength >= batchSize) {
          output.enqueue(chunk);
        } else {
          batch.set(chunk, used);
          used += chunk.byteLength;
        }
      },
      flush(output) {
        if (used) output.enqueue(batch.subarray(0, used));
      }
    });
    try {
      await response.body.pipeThrough(monitor).pipeTo(stream, {
        signal: AbortSignal.any([signal, idle.signal])
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
  return (await handle.getFile()).size - 4 - meta.length;
}

// Index only finite playlists made of independent files. The muxer selects
// the tracks and the order, including after a restart or a seek.
async function indexPlaylist(response, url, segments) {
  const type = response.headers.get('Content-Type') || '';
  if (!/mpegurl/i.test(type) && !/\.m3u8?(?:[?#]|$)/i.test(url)) return;
  const text = await response.clone().text();
  if (!text.includes('#EXT-X-ENDLIST') || /#EXT-X-(BYTERANGE|GAP|PART:)/.test(text)) return;
  const files = text.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => new URL(line, response.url || url).href);
  if (new Set(files).size !== files.length) return;
  const track = { files, last: -1, scheduled: -1 };
  files.forEach((file, index) => segments.set(file, {track,index}));
}

function cachedFetch(directory, controller, report, sample, pending, meter) {
  const segments = new Map();
  const lookahead = 6;
  const maxPending = 12;
  let retryAfter = 0;
  let prefetchAfter = 0;

  async function load(request, speculative) {
    const handle = await cacheFile(directory, request);
    const cached = await handle.getFile();
    if (cached.size) return cached;
    const signal = request.signal;
    let attempts = 0;
    while (true) {
      signal.throwIfAborted();
      if (retryAfter > Date.now()) await delay(retryAfter - Date.now(), signal);
      signal.throwIfAborted();
      try {
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), 90000);
        const response = await fetch(request, {signal:AbortSignal.any([signal, timeout.signal])})
          .finally(() => clearTimeout(timer));
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status === 429 || response.status === 503) {
            const header = response.headers.get('Retry-After');
            const until = Number(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
            retryAfter = Math.max(retryAfter, until || Date.now() + 5000);
          }
          if (speculative) throw new Error('Prefetch failed');
          if (response.status < 500 && ![408,429].includes(response.status)) {
            controller.abort('HTTP ' + response.status);
            throw signal.reason;
          }
          throw new TypeError('Temporarily unavailable');
        }
        const bytes = await storeResponse(handle, response, signal, meter);
        report(bytes);
        return handle.getFile();
      } catch (error) {
        if (speculative) throw error;
        signal.throwIfAborted();
        if (!['TypeError','TimeoutError','NetworkError','AbortError'].includes(error.name)) {
          controller.abort(error.name);
          throw error;
        }
        const seconds = Math.min(2 ** attempts++, 30);
        report(0, 'Rete interrotta · nuovo tentativo tra ' + seconds + ' s');
        await delay(seconds * 1000, signal);
      }
    }
  }

  function getFile(request, speculative = false) {
    const id = JSON.stringify([request.url, request.headers.get('Range')]);
    if (!pending.has(id)) {
      const file = load(request, speculative).catch(error => {
        if (!speculative) throw error;
        // A failed prediction must not cancel the job. Retry on demand.
        prefetchAfter = Date.now() + 10000;
        return null;
      }).finally(() => pending.delete(id));
      pending.set(id, file);
    }
    return pending.get(id);
  }

  function schedule(request, {track,index}) {
    const sequential = index === track.last + 1 && index > 0;
    track.last = index;
    if (!sequential || request.headers.get('Range') !== 'bytes=0-') return;
    const end = Math.min(index + lookahead, track.files.length - 1);
    for (let next = Math.max(index, track.scheduled) + 1; next <= end; next++) {
      if (pending.size >= maxPending) break;
      const url = track.files[next];
      if (!url.startsWith('https://')) break;
      getFile(new Request(url, {headers:{Range:'bytes=0-'}, signal:controller.signal}), true);
      track.scheduled = next;
    }
  }

  return async (url, init) => {
    const signal = AbortSignal.any([controller.signal, init.signal]);
    const request = new Request(url, {...init, signal});
    const segment = segments.get(request.url);
    const file = getFile(request);
    if (segment && Date.now() >= prefetchAfter) schedule(request, segment);
    const saved = await file;
    signal.throwIfAborted();
    const response = await fromDisk(saved || await getFile(request));
    if (!sample && !segment) await indexPlaylist(response, request.url, segments);
    return response;
  };
}

// For standalone MP4s, keep aligned blocks so seeking to the metadata at
// the end of the file never invalidates the bytes already on disk.
async function inputSource(url, fetchFn, controller) {
  const options = {
    fetchFn,
    getRetryDelay:() => null,
    handleUnhandledError:() => controller.abort('media')
  };
  if (!/\.mp4($|[?#])/i.test(url)) return new UrlSource(url, options);

  const blockSize = 1024 * 1024;
  const block = start => fetchFn(url, {
    signal: controller.signal,
    headers: {Range:'bytes=' + start + '-' + (start + blockSize - 1)}
  });
  const first = await block(0);
  const size = Number(first.headers.get('Content-Range')?.split('/')[1]);
  if (first.status === 200) {
    // The server ignored Range. Use its already cached full response.
    const file = await first.blob();
    return new CustomSource({
      getSize: () => file.size,
      read: (start,end) => file.slice(start,end).stream(),
      prefetchProfile:'fileSystem'
    });
  }
  if (!Number.isSafeInteger(size) || size <= 0) return new UrlSource(url, options);
  const validator = first.headers.get('ETag') || first.headers.get('Last-Modified');
  return new CustomSource({
    getSize: () => size,
    prefetchProfile:'network',
    handleUnhandledError:options.handleUnhandledError,
    read(start,end) {
      let offset = start;
      return new ReadableStream({
        async pull(stream) {
          const base = Math.floor(offset / blockSize) * blockSize;
          const response = await block(base);
          const range = response.headers.get('Content-Range');
          const tag = response.headers.get('ETag') || response.headers.get('Last-Modified');
          const limit = Math.min(size, base + blockSize);
          if (range !== 'bytes ' + base + '-' + (limit - 1) + '/' + size || validator !== tag) {
            throw Error('File modificato');
          }
          const data = new Uint8Array(await response.arrayBuffer());
          if (data.length !== limit - base) throw Error('Blocco incompleto');
          stream.enqueue(data.subarray(offset - base, end - base));
          offset = Math.min(limit,end);
          if (offset >= end) stream.close();
        }
      });
    }
  });
}

async function assemble(job, directory, controller, report, meter) {
  const parts = await directory.getDirectoryHandle('parts', {create:true});
  const handle = await directory.getFileHandle(fileName, {create:true});
  const writer = await handle.createWritable();
  const {signal} = controller;
  const pending = new Map();
  let input;
  let conversion;
  const cancel = () => {
    conversion?.cancel().catch(() => {});
    input?.dispose();
  };
  signal.addEventListener('abort', cancel);
  try {
    signal.throwIfAborted();
    const source = await inputSource(job.url, cachedFetch(parts, controller, report, job.sample, pending, meter), controller);
    signal.throwIfAborted();
    input = new Input({formats:[...HLS_FORMATS, MP4], source});
    const target = new StreamTarget(new WritableStream({
      write: ({position,data}) => writer.write({type:'write',position,data})
    }), {chunked:true});
    const output = new Output({format:new Mp4OutputFormat({fastStart:false}),target});
    conversion = await Conversion.init({input,output,tracks:'primary',trim:job.sample ? {end:12} : undefined});
    if (!conversion.isValid || conversion.discardedTracks.length) throw Error();
    signal.throwIfAborted();
    conversion.onProgress = fraction => report(0, '', fraction);
    await conversion.execute();
    signal.throwIfAborted();
    await writer.close();
    return handle.getFile();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    input?.dispose();
    // Drain in-flight writes before releasing the job lock or deleting parts.
    if (pending.size) {
      controller.abort();
      await Promise.allSettled(pending.values());
    }
  }
}

export function downloads({get, showSearch, setBusy, clearPreview, preview}) {
  const message = get('#message');
  const progress = get('progress');
  const pause = get('#pause');
  const stop = get('#stop');
  const stats = get('#stats');
  let active;
  let wake;

  async function keepAwake() {
    if (!active || wake || document.hidden || !navigator.wakeLock) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!active || document.hidden || wake) return lock.release();
      wake = lock;
      lock.onrelease = () => { if (wake === lock) wake = null; };
    } catch {}
  }
  document.addEventListener('visibilitychange', keepAwake);

  function display(job, status, {rate, remaining} = {}) {
    progress.value = job.progress;
    message.textContent = status + ' · ' + (job.progress * 100).toFixed(2).replace('.', ',') + '%';
    stats.textContent = active
      ? mb(job.bytes) + ' · ' + eta(remaining) + '\n' + mb(rate) + '/s · ultimi 15 s'
      : mb(job.bytes);
    progress.hidden = stats.hidden = pause.hidden = stop.hidden = false;
    pause.textContent = active ? 'Pausa' : 'Riprendi';
    pause.disabled = stop.disabled = false;
    setBusy(true);
  }

  async function remove(job) {
    const directory = await navigator.storage.getDirectory();
    await directory.removeEntry(job.id, {recursive:true}).catch(error => {
      if (error.name !== 'NotFoundError') throw error;
    });
    localStorage.removeItem(key);
    progress.hidden = stats.hidden = pause.hidden = stop.hidden = true;
    setBusy(false);
    message.textContent = 'Download eliminato';
  }

  async function run(job, directory) {
    const controller = new AbortController();
    active = controller;
    keepAwake();
    const meter = transferMeter();
    let cached = job.progress > 0;
    let waiting = '';
    let lastSaved = performance.now();
    function refresh() {
      if (controller.signal.aborted || active !== controller || job.state !== 'running') return;
      let status = job.progress > 0 ? 'Creazione MP4' : 'Lettura delle tracce';
      if (cached) status = 'Recupero segmenti';
      if (waiting) status = waiting;
      display(job, status, meter.sample(job.progress, !cached && !waiting));
    }
    function report(bytes, status, fraction) {
      if (controller.signal.aborted || active !== controller) return;
      if (status) waiting = status;
      if (bytes) {
        job.bytes += bytes;
        waiting = '';
      }
      if (fraction > job.progress) {
        job.progress = Math.min(0.9999, fraction);
        cached = false;
      }
      if (bytes || performance.now() - lastSaved >= 1000) {
        lastSaved = performance.now();
        progress.value = job.progress;
        persist(job);
      }
    }
    const timer = setInterval(refresh, 1000);
    try {
      job.state = 'running';
      persist(job);
      refresh();
      const file = await assemble(job, directory, controller, report, meter);
      pause.disabled = stop.disabled = true;
      job.state = 'ready';
      persist(job);
      await directory.removeEntry('parts',{recursive:true}).catch(() => {});
      preview(file);
      progress.hidden = stats.hidden = pause.hidden = stop.hidden = true;
      setBusy(false);
      message.textContent = 'Pronto · ' + mb(file.size);
    } catch (error) {
      const reason = controller.signal.reason || error.name;
      controller.abort();
      active = null;
      if (reason === 'cancel') return remove(job);
      job.state = 'paused';
      persist(job);
      let status = 'Conversione interrotta. Segmenti conservati';
      if (reason === 'pause') status = 'In pausa';
      if (reason === 'QuotaExceededError') status = 'Spazio esaurito. Libera spazio e riprendi';
      if (String(reason).startsWith('HTTP')) status = 'Video non disponibile (' + reason + ')';
      display(job, status);
    } finally {
      clearInterval(timer);
      active = null;
      wake?.release().catch(() => {});
      wake = null;
    }
  }

  async function exclusive(action) {
    try {
      await navigator.locks.request(key, {ifAvailable:true}, async lock => {
        if (!lock) {
          message.textContent = 'Download aperto in un’altra scheda.';
          return;
        }
        await action(current());
      });
    } catch {
      message.textContent = 'Archivio locale non disponibile. Controlla lo spazio e le autorizzazioni.';
      active = null;
      setBusy(false);
    }
  }

  async function open(job, resume) {
    showSearch(false);
    get('#url').value = job.url;
    get('#title').textContent = job.title;
    get('#direct').hidden = Boolean(job.title);
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(job.id, {create:true});
    if (job.state === 'ready') {
      const handle = await directory.getFileHandle(fileName).catch(() => null);
      if (!handle) {
        await remove(job);
        message.textContent = 'File locale non più disponibile.';
        return;
      }
      const file = await handle.getFile();
      await directory.removeEntry('parts', {recursive:true}).catch(() => {});
      preview(file);
      message.textContent = 'Pronto · ' + mb(file.size);
    } else if (resume || job.state === 'running') {
      await run(job, directory);
    } else {
      display(job, 'In pausa');
    }
  }

  pause.onclick = () => {
    if (!active) return exclusive(job => job && open(job, true));
    pause.disabled = stop.disabled = true;
    active.abort('pause');
  };
  stop.onclick = () => {
    if (!confirm('Eliminare il download e i segmenti salvati?')) return;
    if (active) {
      pause.disabled = stop.disabled = true;
      active.abort('cancel');
    } else {
      exclusive(job => job && remove(job));
    }
  };

  return {
    restore: () => exclusive(job => job && open(job, false)),
    clear: () => exclusive(job => job?.state === 'ready' && remove(job)),
    async start(sample, url) {
      if (!window.FileSystemFileHandle?.prototype.createWritable) {
        message.textContent = 'Scrittura locale non disponibile in questo browser.';
        return;
      }
      setBusy(true);
      try {
        await exclusive(async job => {
          if (job && job.state !== 'ready') return open(job,false);
          if (job && !confirm('Sostituire la copia temporanea del video precedente?')) return;
          navigator.storage.persist?.().catch(() => {});
          await clearPreview();
          if (job) await remove(job);
          setBusy(true);
          await open({
            id:'riva-' + crypto.randomUUID(), url, sample,
            title:get('#title').textContent, progress:0, bytes:0
          },true);
        });
      } finally {
        if (pause.hidden) setBusy(false);
      }
    }
  };
}
