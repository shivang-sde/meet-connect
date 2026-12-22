// Minimal SMTP client with STARTTLS and AUTH LOGIN, used for direct
// meeting-email delivery when SMTP_* is configured in Connect's .env.
// Returns a promise that resolves on SMTP acceptance.

const net = require('net');
const tls = require('tls');

function readResponse(socket) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      // complete when a line like "250 ..." (code + space) appears
      if (/\r?\n\d{3} /.test('\n' + buf) || /^\d{3} /.test(buf)) {
        // ensure last complete line
        const lines = buf.split(/\r?\n/);
        const last = lines.filter(Boolean).pop() || '';
        if (/^\d{3} /.test(last)) {
          socket.removeListener('data', onData);
          socket.removeListener('error', onErr);
          resolve(buf);
        }
      }
    };
    const onErr = (e) => { socket.removeListener('data', onData); reject(e); };
    socket.on('data', onData);
    socket.on('error', onErr);
  });
}

async function sendCommand(socket, cmd) {
  socket.write(cmd + '\r\n');
  const res = await readResponse(socket);
  const code = parseInt(String(res).trim().slice(0, 3), 10);
  if (code >= 400) throw new Error(`SMTP ${code}: ${String(res).trim()}`);
  return res;
}

function upgradeTls(socket, host) {
  return new Promise((resolve, reject) => {
    const ts = tls.connect({ socket, servername: host }, () => resolve(ts));
    ts.on('error', reject);
  });
}

async function sendMail(opts) {
  const host = opts.host;
  const port = Number(opts.port || 587);
  const secure = !!opts.secure;
  const requireTLS = !!opts.requireTLS;
  const user = opts.user || '';
  const pass = opts.pass || '';
  const from = opts.from;
  const to = Array.isArray(opts.to) ? opts.to : [opts.to];
  const subject = opts.subject || '';
  const text = opts.text || '';
  const html = opts.html || '';
  const attachments = opts.attachments || [];

  let socket = await new Promise((resolve, reject) => {
    const s = secure ? tls.connect(port, host, { servername: host }, () => resolve(s)) : net.connect(port, host, () => resolve(s));
    s.on('error', reject);
  });
  await readResponse(socket); // greeting

  await sendCommand(socket, `EHLO localhost`);

  if (!secure && (requireTLS || port === 587)) {
    await sendCommand(socket, 'STARTTLS');
    socket = await upgradeTls(socket, host);
    await sendCommand(socket, 'EHLO localhost');
  }

  if (user) {
    await sendCommand(socket, 'AUTH LOGIN');
    await sendCommand(socket, Buffer.from(user).toString('base64'));
    await sendCommand(socket, Buffer.from(pass).toString('base64'));
  }

  const fromAddr = (String(from).match(/<([^>]+)>/) || [null, from])[1];
  await sendCommand(socket, `MAIL FROM:<${fromAddr}>`);
  for (const r of to) await sendCommand(socket, `RCPT TO:<${r}>`);
  await sendCommand(socket, 'DATA');

  // Build message
  const boundary = '----=_Part_' + Date.now() + '_' + Math.random().toString(36).slice(2);
  const hasHtml = !!html;
  const hasAttachments = attachments.length > 0;
  const headers = [];
  headers.push(`From: ${from}`);
  headers.push(`To: ${to.join(', ')}`);
  headers.push(`Subject: ${subject}`);
  headers.push(`Date: ${new Date().toUTCString()}`);
  headers.push(`Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${host}>`);
  headers.push('MIME-Version: 1.0');

  let body = '';
  if (hasAttachments || hasHtml) {
    const mixedBoundary = boundary;
    headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
    body += `\r\n--${mixedBoundary}\r\n`;
    if (hasHtml) {
      body += `Content-Type: multipart/alternative; boundary="${mixedBoundary}_alt"\r\n\r\n`;
      body += `--${mixedBoundary}_alt\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n${text || ''}\r\n`;
      body += `--${mixedBoundary}_alt\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n${html}\r\n`;
      body += `--${mixedBoundary}_alt--\r\n`;
    } else {
      body += `Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n${text || ''}\r\n`;
    }
    for (const a of attachments) {
      const content = a.contentBase64 ? Buffer.from(a.contentBase64, 'base64') : (a.content ? Buffer.from(String(a.content)) : Buffer.alloc(0));
      const name = a.filename || a.name || 'attachment';
      const ct = a.contentType || 'application/octet-stream';
      body += `--${mixedBoundary}\r\n`;
      body += `Content-Type: ${ct}; name="${name}"\r\n`;
      body += `Content-Disposition: attachment; filename="${name}"\r\n`;
      body += `Content-Transfer-Encoding: base64\r\n\r\n`;
      body += content.toString('base64').replace(/(.{76})/g, '$1\r\n') + '\r\n';
    }
    body += `--${mixedBoundary}--\r\n`;
  } else {
    headers.push('Content-Type: text/plain; charset=UTF-8');
    body = `\r\n${text || ''}\r\n`;
  }

  const message = headers.join('\r\n') + '\r\n\r\n' + body;
  // dot-stuffing
  const stuffed = message.replace(/\r\n\./g, '\r\n..');
  socket.write(stuffed + '\r\n.\r\n');
  const dataRes = await readResponse(socket);
  const dataCode = parseInt(String(dataRes).trim().slice(0, 3), 10);
  if (dataCode >= 400) throw new Error(`SMTP DATA ${dataCode}: ${String(dataRes).trim()}`);

  try { socket.write('QUIT\r\n'); } catch (e) {}
  try { socket.end(); } catch (e) {}
  return { accepted: true };
}

module.exports = { sendMail };
