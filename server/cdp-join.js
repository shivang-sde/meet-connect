const http = require('http');
(async () => {
  const list = await new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9223/json/list', res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(JSON.parse(d))); }).on('error',reject);
  });
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  function send(method, params={}) {
    return new Promise((resolve) => {
      const msgId = ++id;
      const handler = (ev) => { const m = JSON.parse(ev.data); if (m.id === msgId) { ws.removeEventListener('message', handler); resolve(m.result); } };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  }
  await send('Runtime.enable');
  // fill username input
  await send('Runtime.evaluate', { expression: `
    const inp = document.querySelector('input');
    if (inp) { inp.value = 'Guest Auto'; inp.dispatchEvent(new Event('input',{bubbles:true})); inp.dispatchEvent(new Event('change',{bubbles:true})); }
    // click mic/camera selects? leave defaults
  `});
  await new Promise(r=>setTimeout(r,2000));
  // enable button by removing disabled? just click
  await send('Runtime.evaluate', { expression: `
    const b = Array.from(document.querySelectorAll('button')).find(x => /Join now/i.test(x.textContent||''));
    if (b) { b.disabled=false; b.click(); return 'clicked'; }
    return 'no button';
  `});
  for (let i=0;i<20;i++) {
    await new Promise(r=>setTimeout(r,2000));
    const r = await send('Runtime.evaluate', { expression: `document.body.innerText.slice(0,300)`, returnByValue: true });
    console.log(i, (r?.result?.value||'').replace(/\n/g,' | ').slice(0,200));
  }
  ws.close();
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
