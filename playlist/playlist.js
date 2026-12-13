const address = document.querySelector('#address');
const statusText = document.querySelector('#status');
const openPlayer = document.querySelector('#open');
const feedback = document.querySelector('#feedback');
const setup = document.querySelector('#setup');
const code = document.querySelector('#code');

const resolve = document.querySelector('#resolve');
const result = document.querySelector('#result');
let request;

function update() {
  request?.abort();
  resolve.disabled = false;
  openPlayer.hidden = result.hidden = true;
  openPlayer.removeAttribute('href');
  result.onclick = null;
  statusText.textContent = '';
}

function playerUrl(value, section) {
  const url = new URL(value);
  if (url.origin !== 'https://vixcloud.cc' || url.username || url.password ||
      !url.pathname.startsWith('/' + section + '/')) throw Error();
  return url;
}

function offerCopy(url, label) {
  result.textContent = label;
  result.hidden = false;
  result.onclick = async () => {
    try {
      await navigator.clipboard.writeText(url.href);
      result.textContent = 'Copiato';
    } catch {
      prompt(label, url.href);
    }
  };
}

async function documentAt(url, signal) {
  const response = await fetch(url, {
    credentials:'omit',
    redirect:'error',
    signal:AbortSignal.any([signal, AbortSignal.timeout(8000)])
  });
  if (!response.ok) throw Error();
  const inert = document.createElement('template');
  inert.innerHTML = await response.text();
  return inert.content;
}

resolve.onclick = async () => {
  update();
  let player;
  let frame;
  try {
    const url = new URL(address.value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) throw Error();
    const movie = url.pathname.match(/^\/it\/(?:watch|iframe)\/(\d+)\/?$/);
    if (movie) {
      frame = new URL('/it/iframe/' + movie[1], url.origin);
    } else if (url.pathname.startsWith('/playlist/')) {
      offerCopy(playerUrl(url, 'playlist'), 'Copia link del video');
      statusText.textContent = 'Link pronto per Riva.';
      return;
    } else {
      player = playerUrl(url, 'embed');
    }
  } catch {
    statusText.textContent = 'Serve un link HTTPS alla pagina del film o del player.';
    return;
  }

  request = new AbortController();
  const {signal} = request;
  resolve.disabled = true;
  statusText.textContent = 'Verifica del player…';
  try {
    if (frame) {
      const page = await documentAt(frame, signal);
      const src = page.querySelector('iframe[src]')?.getAttribute('src');
      player = playerUrl(new URL(src, frame), 'embed');
    }
    const embed = await documentAt(player, signal);
    const src = embed.querySelector('video[src], video source[src]')?.getAttribute('src');
    const playlist = playerUrl(new URL(src, player), 'playlist');
    if (signal.aborted) return;
    offerCopy(playlist, 'Copia link del video');
    statusText.textContent = 'Link pronto per Riva.';
  } catch {
    if (signal.aborted) return;
    if (player) offerCopy(player, 'Copia link del player');
    openPlayer.href = (player || frame).href;
    openPlayer.hidden = false;
    setup.open = true;
    statusText.textContent = player
      ? 'Apri il player e seleziona il preferito Riva Link per copiare il link del video.'
      : 'Il sito impedisce la lettura automatica. Apri il player e usa il preferito Riva Link due volte. La prima apre il video, la seconda ne copia il link.';
  } finally {
    if (!signal.aborted) resolve.disabled = false;
  }
};

address.addEventListener('input', update);
address.addEventListener('keydown', event => {
  if (event.key === 'Enter') resolve.click();
});
document.querySelector('#paste').onclick = async () => {
  try {
    address.value = await navigator.clipboard.readText();
    update();
  } catch {
    address.focus();
    address.select();
    statusText.textContent = 'Tieni premuto nel campo e scegli Incolla.';
  }
};

// Keep the bookmark available as plain text. It only runs when selected in the player's tab.
const copy = document.querySelector('#copy');
async function loadBookmark() {
  copy.disabled = true;
  try {
    const response = await fetch('preferito.txt', {signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw Error();
    const source = (await response.text()).trim().replace(/\s+/g,' ');
    if (!source.startsWith('javascript:void(async function rivaLink()')) throw Error();
    code.value = source;
  } catch {
    feedback.textContent = 'Codice non disponibile. Ricarica la pagina per riprovare.';
    return;
  }
  copy.disabled = false;
}

copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(code.value);
    feedback.textContent = 'Codice copiato. Ora modifica il preferito e incollalo al posto dell’indirizzo.';
  } catch {
    code.hidden = false;
    code.select();
    feedback.textContent = 'Copia il codice selezionato.';
  }
};
loadBookmark();
