const http = require('http');
(async () => {
  const list = await new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9222/json/list', res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(JSON.parse(d))); }).on('error',reject);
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
  const r = await send('Runtime.evaluate', { expression: `document.body.innerText.slice(0,500)`, returnByValue: true });
  console.log('BODY:', r?.result?.value);
  const r2 = await send('Runtime.evaluate', { expression: `window.location.href`, returnByValue: true });
  console.log('URL:', r2?.result?.value);
  ws.close();
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
