// The screen picker: tabs (screens / windows), previews, Share / Cancel.
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light';
(async () => {
  const list = document.getElementById('list');
  const share = document.getElementById('share');
  const audio = document.getElementById('audio');
  const audioRow = document.getElementById('audio-row');
  let all = [];
  let tab = 'screen';
  let chosen = null;

  function draw() {
    const items = all.filter((s) => (tab === 'screen' ? s.screen : !s.screen));
    list.textContent = '';
    if (!items.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = tab === 'screen' ? 'No screen found.' : 'No open windows.'; list.append(p); }
    for (const s of items) {
      const b = document.createElement('button');
      b.className = 'src'; b.type = 'button'; b.setAttribute('aria-pressed', String(chosen === s.id)); b.title = s.name;
      const img = document.createElement('img'); img.className = 't'; img.src = s.thumb; img.alt = '';
      const label = document.createElement('span');
      if (s.icon) { const ic = document.createElement('img'); ic.src = s.icon; ic.alt = ''; label.append(ic); }
      label.append(document.createTextNode(s.name || (s.screen ? 'Screen' : 'Window')));
      b.append(img, label);
      b.addEventListener('click', () => { chosen = s.id; share.disabled = false; draw(); });
      b.addEventListener('dblclick', () => { chosen = s.id; go(); });
      list.append(b);
    }
    audioRow.style.visibility = tab === 'screen' ? 'visible' : 'hidden';
  }
  function setTab(t) {
    tab = t; chosen = null; share.disabled = true;
    document.getElementById('t-screen').setAttribute('aria-selected', String(t === 'screen'));
    document.getElementById('t-window').setAttribute('aria-selected', String(t === 'window'));
    draw();
  }
  function go() { if (chosen) window.picker.done({ id: chosen, audio: audio.checked && tab === 'screen' }); }

  document.getElementById('t-screen').addEventListener('click', () => setTab('screen'));
  document.getElementById('t-window').addEventListener('click', () => setTab('window'));
  document.getElementById('cancel').addEventListener('click', () => window.picker.done(null));
  share.addEventListener('click', go);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.picker.done(null); if (e.key === 'Enter') go(); });

  all = await window.picker.sources();
  // one screen → chosen already
  const screens = all.filter((s) => s.screen);
  if (screens.length === 1) { chosen = screens[0].id; share.disabled = false; }
  draw();
})();
