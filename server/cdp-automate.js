const http = require('http');
(async () => {
  const list = await new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9222/json/list', res => {
      let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(JSON.parse(d)));
    }).on('error',reject);
  });
  console.log('targets', list.map(t=>t.type+':'+t.title));
  const page = list.find(t => t.type === 'page');
  if (!page) { console.log('no page'); process.exit(1); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  function send(method, params={}) {
    return new Promise((resolve) => {
      const msgId = ++id;
      const handler = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id === msgId) { ws.removeEventListener('message', handler); resolve(m.result); }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  }
  await send('Page.enable');
  await send('Runtime.enable');
  // wait and poll for join button
  for (let i=0;i<30;i++) {
    await new Promise(r=>setTimeout(r,2000));
    const r = await send('Runtime.evaluate', { expression: `(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const b = btns.find(x => /Join now|Join meeting|Join/i.test(x.textContent||''));
      if (b) { b.click(); return 'clicked: ' + (b.textContent||'').trim(); }
      return 'no button; buttons=' + btns.map(x=>(x.textContent||'').trim()).slice(0,8).join('|');
    })()`, returnByValue: true });
    console.log(i, r?.result?.value);
    if (r?.result?.value?.startsWith('clicked')) break;
  }
  // keep connection open for a while
  await new Promise(r=>setTimeout(r,20000));
  ws.close();
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
