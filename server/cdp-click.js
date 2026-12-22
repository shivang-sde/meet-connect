const http = require('http');
(async () => {
  const list = await new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9222/json/list', res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(JSON.parse(d))); }).on('error',reject);
  });
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const consoleMsgs = [];
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.consoleAPICalled') {
      consoleMsgs.push((m.params.args||[]).map(a=>a.value||a.description).join(' '));
    }
  });
  function send(method, params={}) {
    return new Promise((resolve) => {
      const msgId = ++id;
      const handler = (ev) => { const m = JSON.parse(ev.data); if (m.id === msgId) { ws.removeEventListener('message', handler); resolve(m.result); } };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  }
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Runtime.evaluate', { expression: `
    const b = Array.from(document.querySelectorAll('button')).find(x => /Join now/i.test(x.textContent||''));
    if (b) { console.log('clicking join'); b.click(); }
    else console.log('no join button');
  `});
  for (let i=0;i<15;i++) {
    await new Promise(r=>setTimeout(r,1000));
    const r = await send('Runtime.evaluate', { expression: `document.body.innerText.slice(0,400)`, returnByValue: true });
    console.log('--- body ---');
    console.log(r?.result?.value);
    if (consoleMsgs.length) { console.log('console:', consoleMsgs.splice(0).join(' | ')); }
  }
  ws.close();
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
