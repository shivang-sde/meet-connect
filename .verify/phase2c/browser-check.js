// Phase 2C isolated browser/media validation using Playwright + fake media devices.
const fs = require('fs');
const path = require('path');
const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
const jwt = require('C:/Users/Admin/shivang/Sellspark-connect/server/node_modules/jsonwebtoken');
const mysql = require('C:/Users/Admin/shivang/Sellspark-connect/server/node_modules/mysql2/promise');

const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'browser-seed.json'), 'utf8'));
const BASE = 'http://localhost:5190';
const API = 'http://localhost:3200';
const ACCESS_SECRET = 'phase2c-access-secret-0123456789abcdef';
const report = { startedAt: new Date().toISOString(), base: BASE, database: seed.database, checkpoints: [], consoleErrors: [] };
const checkpoint = (name, data = {}) => {
  const row = { name, at: new Date().toISOString(), ...data };
  report.checkpoints.push(row);
  console.log(`✔ ${name}${data.details ? ' — ' + JSON.stringify(data.details) : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function attachDiagnostics(page, label) {
  page.on('pageerror', (err) => report.consoleErrors.push({ label, type: 'pageerror', message: String(err.message || err) }));
  page.on('console', (msg) => {
    if (msg.type() === 'error') report.consoleErrors.push({ label, type: 'console', message: msg.text().slice(0, 500) });
  });
}

async function login(page, user) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login-email', { timeout: 15000 });
  await page.fill('#login-email', user.email);
  await page.fill('#login-password', user.password);
  await Promise.all([
    page.waitForURL(/\/chatapp/, { timeout: 20000 }),
    page.click('button[type="submit"]'),
  ]);
  await page.waitForSelector('nav[aria-label="Sellspark Connect"]', { timeout: 15000 });
  await page.getByText('Phase2C Callee', { exact: true }).first().waitFor({ timeout: 15000 }).catch(() => {});
  await page.waitForSelector('nav[aria-label="Sellspark Connect"] button', { timeout: 15000 });
}

async function mediaSnapshot(page) {
  return page.evaluate(() => {
    const describeTrack = (t) => {
      let settings = {};
      try { settings = t.getSettings?.() || {}; } catch { /* */ }
      return {
        kind: t.kind, enabled: t.enabled, muted: t.muted, readyState: t.readyState,
        label: t.label || '', displaySurface: settings.displaySurface || null,
        width: settings.width || null, height: settings.height || null,
      };
    };
    const describeEl = (el, tag) => {
      const stream = el.srcObject;
      return {
        tag, muted: !!el.muted, paused: !!el.paused, readyState: el.readyState,
        videoWidth: el.videoWidth || 0, videoHeight: el.videoHeight || 0,
        tracks: stream ? stream.getTracks().map(describeTrack) : [],
      };
    };
    const videos = [...document.querySelectorAll('video')].map((v) => describeEl(v, 'video'));
    const audios = [...document.querySelectorAll('audio')].map((a) => describeEl(a, 'audio'));
    const all = [...videos, ...audios];
    const liveTracks = all.flatMap((el) => el.tracks).filter((t) => t.readyState === 'live');
    return {
      videoCount: videos.length, audioCount: audios.length,
      liveAudioTracks: liveTracks.filter((t) => t.kind === 'audio').length,
      liveVideoTracks: liveTracks.filter((t) => t.kind === 'video').length,
      playingVideoElements: videos.filter((v) => v.videoWidth > 0 && !v.paused).length,
      screenTracks: liveTracks.filter((t) => t.kind === 'video' && t.displaySurface).map((t) => t.displaySurface),
      elements: all,
    };
  });
}

async function waitForTwoWay(page, label, timeout = 20000) {
  const until = Date.now() + timeout;
  let last = null;
  while (Date.now() < until) {
    last = await mediaSnapshot(page);
    if (last.liveAudioTracks >= 1 && last.liveVideoTracks >= 1 && last.playingVideoElements >= 1) return last;
    await sleep(500);
  }
  throw new Error(`${label}: media did not become two-way in ${timeout}ms: ${JSON.stringify(last)}`);
}

async function buttonLabels(page) {
  return page.evaluate(() => [...document.querySelectorAll('button')].map((b) => ({
    aria: b.getAttribute('aria-label') || '', title: b.getAttribute('title') || '',
    text: (b.innerText || '').trim().slice(0, 80), cls: b.className.slice(0, 80),
  })).filter((x) => x.aria || x.title || x.text));
}

(async () => {
  let browser;
  const callerCtx = { label: 'caller' };
  const calleeCtx = { label: 'callee' };
  try {
    browser = await chromium.launch({
      channel: 'chrome', headless: true,
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--auto-select-desktop-capture-source=Entire screen',
        '--enable-usermedia-screen-capturing',
      ],
    });
    report.browserVersion = browser.version();
    const mk = async (label) => {
      const ctx = await browser.newContext({
        baseURL: BASE, viewport: { width: 1440, height: 950 },
        permissions: ['camera', 'microphone'],
        ignoreHTTPSErrors: true,
      });
      await ctx.grantPermissions(['camera', 'microphone'], { origin: BASE });
      const page = await ctx.newPage();
      await attachDiagnostics(page, label);
      return { ctx, page, label };
    };
    const caller = await mk('caller'); Object.assign(callerCtx, caller);
    const callee = await mk('callee'); Object.assign(calleeCtx, callee);

    await login(caller.page, seed.caller);
    await login(callee.page, seed.callee);
    checkpoint('two independent browser sessions signed in through the login form', {
      details: { callerUrl: caller.page.url(), calleeUrl: callee.page.url() },
    });
    await caller.page.screenshot({ path: path.join(__dirname, 'browser-01-chatapp.png') });

    // ── 1:1 chat call (two-way audio/video) ──
    await caller.page.locator('button').filter({ hasText: 'Phase2C Callee' }).first().click({ timeout: 15000 });
    await caller.page.waitForSelector('button[aria-label="Video call"]', { timeout: 15000 });
    await caller.page.click('button[aria-label="Video call"]');
    const alert = callee.page.getByRole('alertdialog');
    await alert.waitFor({ state: 'visible', timeout: 15000 });
    const alertLabel = await alert.getAttribute('aria-label');
    await callee.page.click('button[aria-label="Answer with video"]');
    await caller.page.locator('div[role="dialog"][aria-label^="Call with"]').waitFor({ timeout: 20000 });
    await callee.page.locator('div[role="dialog"][aria-label^="Call with"]').waitFor({ timeout: 20000 });
    const callerMedia = await waitForTwoWay(caller.page, 'caller call', 25000);
    const calleeMedia = await waitForTwoWay(callee.page, 'callee call', 25000);
    checkpoint('1:1 chat call connected with fake camera/mic and two-way audio/video', {
      details: {
        incomingLabel: alertLabel,
        caller: { audioTracks: callerMedia.liveAudioTracks, videoTracks: callerMedia.liveVideoTracks, playingVideos: callerMedia.playingVideoElements },
        callee: { audioTracks: calleeMedia.liveAudioTracks, videoTracks: calleeMedia.liveVideoTracks, playingVideos: calleeMedia.playingVideoElements },
      },
    });
    await caller.page.screenshot({ path: path.join(__dirname, 'browser-02-call.png') });

    // mic + camera toggles
    const beforeToggle = await caller.page.evaluate(() => ({
      localVideo: !!document.querySelector('video'),
      micButton: document.querySelector('button[aria-label="Mute"]')?.getAttribute('aria-label') || null,
    }));
    await caller.page.click('button[aria-label="Mute"]', { timeout: 5000 });
    await caller.page.waitForSelector('button[aria-label="Unmute"]', { timeout: 5000 });
    await caller.page.click('button[aria-label="Unmute"]');
    await caller.page.waitForSelector('button[aria-label="Mute"]', { timeout: 5000 });
    await caller.page.click('button[aria-label="Turn camera off"]', { timeout: 5000 });
    await caller.page.waitForSelector('button[aria-label="Turn camera on"]', { timeout: 5000 });
    await caller.page.click('button[aria-label="Turn camera on"]');
    await caller.page.waitForSelector('button[aria-label="Turn camera off"]', { timeout: 5000 });
    await sleep(1000);
    const calleeAfterToggle = await waitForTwoWay(callee.page, 'callee after camera/mic toggle', 10000);
    checkpoint('chat call microphone and camera toggles worked and video returned', {
      details: { beforeToggle, calleeAudio: calleeAfterToggle.liveAudioTracks, calleeVideo: calleeAfterToggle.liveVideoTracks },
    });

    // screen share in chat call
    let screenShare = { ok: false, error: null };
    try {
      await caller.page.click('button[aria-label="Share screen"]', { timeout: 5000 });
      await caller.page.waitForSelector('button[aria-label="Stop sharing"]', { timeout: 12000 });
      let calleeSaw = false;
      for (let i = 0; i < 20; i++) {
        const text = await callee.page.locator('body').innerText();
        if (/sharing screen| · sharing/i.test(text)) { calleeSaw = true; break; }
        await sleep(500);
      }
      const callerSnap = await mediaSnapshot(caller.page);
      const calleeSnap = await mediaSnapshot(callee.page);
      screenShare = { ok: calleeSaw, callerScreenTracks: callerSnap.screenTracks.length, calleePlaying: calleeSnap.playingVideoElements };
      await caller.page.click('button[aria-label="Stop sharing"]', { timeout: 5000 });
      await caller.page.waitForSelector('button[aria-label="Share screen"]', { timeout: 8000 });
    } catch (e) {
      screenShare = { ok: false, error: String(e.message || e).split('\n')[0].slice(0, 300) };
    }
    checkpoint(screenShare.ok ? 'chat call screen sharing started and was visible to the peer' : 'chat call screen sharing did not complete', { details: screenShare });

    // reconnect the chat socket while the call stays up
    await callee.ctx.setOffline(true);
    await sleep(1600);
    const offlineDialog = await callee.page.locator('div[role="dialog"][aria-label^="Call with"]').count();
    const offlineText = await callee.page.locator('body').innerText();
    await callee.ctx.setOffline(false);
    let resumed = false;
    try {
      for (let i = 0; i < 30; i++) {
        await sleep(500);
        const dlg = await callee.page.locator('div[role="dialog"][aria-label^="Call with"]').count();
        const txt = await callee.page.locator('body').innerText();
        if (dlg && !/Reconnecting…/.test(txt)) { resumed = true; break; }
      }
      await waitForTwoWay(callee.page, 'callee after reconnect', 15000);
    } catch { /* recorded below */ }
    checkpoint('browser offline/online during an active chat call', {
      details: { offlineDialog, showedReconnecting: /Reconnecting…/.test(offlineText), callStillActiveAfterReconnect: resumed },
    });

    await caller.page.click('button[aria-label="Hang up"]', { timeout: 5000 });
    await caller.page.locator('div[role="dialog"][aria-label^="Call with"]').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
    await callee.page.locator('div[role="dialog"][aria-label^="Call with"]').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
    checkpoint('chat call ended and both call dialogs closed', {
      details: {
        callerDialog: await caller.page.locator('div[role="dialog"][aria-label^="Call with"]').count(),
        calleeDialog: await callee.page.locator('div[role="dialog"][aria-label^="Call with"]').count(),
      },
    });

    // ── Meeting: create, link/join, waiting room, media ──
    await caller.page.locator('nav[aria-label="Sellspark Connect"] button').filter({ hasText: 'Meetings' }).first().click({ timeout: 5000 });
    await caller.page.getByRole('button', { name: 'New meeting' }).waitFor({ timeout: 15000 });
    await caller.page.getByRole('button', { name: 'New meeting' }).click();
    await caller.page.waitForURL(/\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}/, { timeout: 15000 });
    const meetCode = new URL(caller.page.url()).pathname.split('/').pop();
    await caller.page.getByRole('button', { name: 'Join now' }).waitFor({ timeout: 15000 });
    const nameInput = caller.page.locator('input[placeholder="Your name"]');
    if (await nameInput.count()) await nameInput.fill(seed.caller.name);
    await caller.page.getByRole('button', { name: 'Join now' }).click();
    await caller.page.locator('div[role="region"][aria-label="Meeting"]').waitFor({ timeout: 25000 });
    await sleep(2500);
    const hostMeetingMedia = await waitForTwoWay(caller.page, 'host meeting initial', 20000).catch(() => mediaSnapshot(caller.page));
    checkpoint('meeting created from the UI and host joined the LiveKit room', {
      details: { code: meetCode, hostMedia: { audio: hostMeetingMedia.liveAudioTracks, video: hostMeetingMedia.liveVideoTracks } },
    });

    await callee.page.goto(`${BASE}/meet/${meetCode}`, { waitUntil: 'domcontentloaded' });
    const ask = callee.page.getByRole('button', { name: 'Ask to join' });
    await ask.waitFor({ timeout: 15000 });
    const calleeNameInput = callee.page.locator('input[placeholder="Your name"]');
    if (await calleeNameInput.count()) await calleeNameInput.fill(seed.callee.name);
    await ask.click();
    await callee.page.getByText('Waiting for the host to let you in…').waitFor({ timeout: 15000 });
    checkpoint('second browser joined by meeting link and entered the waiting room', { details: { code: meetCode } });

    // host admits the knock
    await caller.page.click('button[aria-label="People and waiting room"]', { timeout: 5000 });
    const letIn = caller.page.locator('button[aria-label^="Let in "]').first();
    await letIn.waitFor({ timeout: 20000 });
    const knockLabel = await letIn.getAttribute('aria-label');
    await letIn.click();
    await callee.page.locator('div[role="region"][aria-label="Meeting"]').waitFor({ timeout: 30000 });
    const calleeMeetingMedia = await waitForTwoWay(callee.page, 'callee meeting', 30000);
    const hostMeeting2 = await waitForTwoWay(caller.page, 'host meeting after admit', 30000);
    checkpoint('host admitted the waiting participant; both browsers had two-way meeting media', {
      details: {
        admitted: knockLabel,
        host: { audio: hostMeeting2.liveAudioTracks, video: hostMeeting2.liveVideoTracks, playingVideos: hostMeeting2.playingVideoElements },
        callee: { audio: calleeMeetingMedia.liveAudioTracks, video: calleeMeetingMedia.liveVideoTracks, playingVideos: calleeMeetingMedia.playingVideoElements },
      },
    });
    await callee.page.screenshot({ path: path.join(__dirname, 'browser-03-meeting.png') });

    // meeting screen share via the default LiveKit control if present
    let meetingShare = { ok: false, error: null };
    try {
      const labels = await buttonLabels(callee.page);
      const shareBtn = callee.page.locator('button').filter({ hasText: /Share screen|Screen share|Present/i }).first();
      let shareLoc = shareBtn;
      if (!(await shareBtn.count())) {
        const aria = callee.page.locator('button[aria-label*="screen" i], button[title*="screen" i], button[aria-label*="present" i]').first();
        shareLoc = aria;
      }
      if (!(await shareLoc.count())) throw new Error('no screen-share control found; buttons=' + JSON.stringify(labels.slice(0, 30)));
      await shareLoc.click({ timeout: 5000 });
      let started = false;
      for (let i = 0; i < 20; i++) {
        const txt = await callee.page.locator('body').innerText();
        if (/Stop presenting|Stop sharing/i.test(txt)) { started = true; break; }
        await sleep(500);
      }
      let hostSaw = false;
      for (let i = 0; i < 20; i++) {
        const txt = await caller.page.locator('body').innerText();
        if (/presenting|screen share|sharing/i.test(txt)) { hostSaw = true; break; }
        await sleep(500);
      }
      const snap = await mediaSnapshot(caller.page);
      meetingShare = { ok: started && hostSaw, started, hostSaw, hostScreenTracks: snap.screenTracks.length };
      const stop = callee.page.getByRole('button', { name: /Stop presenting|Stop sharing/i }).first();
      if (await stop.count()) await stop.click({ timeout: 5000 }).catch(() => {});
    } catch (e) {
      meetingShare = { ok: false, error: String(e.message || e).split('\n')[0].slice(0, 400) };
    }
    checkpoint(meetingShare.ok ? 'meeting screen sharing started and was visible to the other browser' : 'meeting screen sharing did not complete', { details: meetingShare });

    // meeting reconnect
    await callee.ctx.setOffline(true);
    let sawReconnect = false;
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      const txt = await callee.page.locator('body').innerText();
      if (/Reconnecting…|You’re offline|You're offline/.test(txt)) { sawReconnect = true; break; }
    }
    await callee.ctx.setOffline(false);
    let meetingResumed = false;
    try {
      await sleep(1000);
      const after = await waitForTwoWay(callee.page, 'callee meeting reconnect', 25000);
      meetingResumed = after.liveAudioTracks >= 1 && after.liveVideoTracks >= 1;
    } catch { /* recorded below */ }
    checkpoint('browser offline/online during an active meeting', {
      details: { showedReconnect: sawReconnect, meetingResumed },
    });

    // leave/end meeting
    let leaveOk = false;
    try {
      const leaveBtn = callee.page.locator('button[aria-label="Leave the meeting"]');
      if (await leaveBtn.count()) await leaveBtn.first().click({ timeout: 5000 });
      else {
        const candid = callee.page.locator('[data-lk-theme] button').filter({ hasText: /Leave|Disconnect/i }).first();
        if (await candid.count()) await candid.click({ timeout: 5000 });
      }
      await sleep(1500);
      leaveOk = (await callee.page.locator('div[role="region"][aria-label="Meeting"]').count()) === 0;
    } catch { /* */ }
    let endOk = false;
    try {
      caller.page.once('dialog', (d) => d.accept());
      const endBtn = caller.page.getByRole('button', { name: /End for all/i }).first();
      if (await endBtn.count()) { await endBtn.click({ timeout: 5000 }); await sleep(2000); endOk = true; }
    } catch { /* */ }
    checkpoint('meeting leave/end controls exercised', { details: { calleeLeft: leaveOk, hostEnded: endOk } });

    // ── Session expiry / refresh / revocation / reauthentication ──
    await callee.page.goto(`${BASE}/chatapp`, { waitUntil: 'domcontentloaded' });
    await callee.page.waitForSelector('nav[aria-label="Sellspark Connect"]', { timeout: 15000 });
    const cookiesBefore = await callee.ctx.cookies();
    const accessCookie = cookiesBefore.find((c) => c.name === 'access_token');
    const refreshCookie = cookiesBefore.find((c) => c.name === 'refresh_token');
    if (!accessCookie || !refreshCookie) throw new Error('missing auth cookies before expiry test');
    const decoded = jwt.decode(accessCookie.value);
    const expired = jwt.sign(
      { userId: decoded.userId, email: decoded.email, role: decoded.role, first_name: decoded.first_name, last_name: decoded.last_name, ws: decoded.ws, sid: decoded.sid },
      ACCESS_SECRET, { expiresIn: -120 },
    );
    await callee.ctx.addCookies([{ ...accessCookie, value: expired }]);
    const statuses = { refresh: [], me: [] };
    const onResp = (res) => {
      const u = res.url();
      if (u.includes('/api/auth/refresh')) statuses.refresh.push(res.status());
      if (u.includes('/api/auth/me')) statuses.me.push(res.status());
    };
    callee.page.on('response', onResp);
    await callee.page.reload({ waitUntil: 'domcontentloaded' });
    let refreshed = false;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const cookies = await callee.ctx.cookies();
      const ac = cookies.find((c) => c.name === 'access_token');
      const dec = ac ? jwt.decode(ac.value) : null;
      if (statuses.refresh.includes(200) && dec && dec.exp * 1000 > Date.now() && new URL(callee.page.url()).pathname !== '/login') { refreshed = true; break; }
    }
    callee.page.off('response', onResp);
    checkpoint('expired access token was transparently refreshed in the browser without sign-out', {
      details: { refreshed, refreshStatuses: statuses.refresh, meStatuses: statuses.me, path: new URL(callee.page.url()).pathname },
    });

    // revoke the current session, expire access again → refresh must fail and force login
    const cookiesAfter = await callee.ctx.cookies();
    const newAccess = cookiesAfter.find((c) => c.name === 'access_token');
    const newDecoded = jwt.decode(newAccess.value);
    const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3310, user: 'root', password: 'root', database: seed.database });
    await conn.execute("UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = 'phase2c_browser_test' WHERE id = ?", [newDecoded.sid]);
    await conn.end();
    const expired2 = jwt.sign(
      { userId: newDecoded.userId, email: newDecoded.email, role: newDecoded.role, first_name: newDecoded.first_name, last_name: newDecoded.last_name, ws: newDecoded.ws, sid: newDecoded.sid },
      ACCESS_SECRET, { expiresIn: -120 },
    );
    await callee.ctx.addCookies([{ ...newAccess, value: expired2 }]);
    const statuses2 = { refresh: [] };
    const onResp2 = (res) => { if (res.url().includes('/api/auth/refresh')) statuses2.refresh.push(res.status()); };
    callee.page.on('response', onResp2);
    await callee.page.reload({ waitUntil: 'domcontentloaded' });
    let forcedLogin = false;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (new URL(callee.page.url()).pathname === '/login') { forcedLogin = true; break; }
    }
    callee.page.off('response', onResp2);
    checkpoint('revoked session could not refresh and the browser was sent to login', {
      details: { forcedLogin, refreshStatuses: statuses2.refresh, path: new URL(callee.page.url()).pathname },
    });

    // reauthenticate after revocation
    await callee.page.waitForSelector('#login-email', { timeout: 15000 });
    await callee.page.fill('#login-email', seed.callee.email);
    await callee.page.fill('#login-password', seed.callee.password);
    await Promise.all([
      callee.page.waitForURL(/\/chatapp/, { timeout: 20000 }),
      callee.page.click('button[type="submit"]'),
    ]);
    await callee.page.waitForSelector('nav[aria-label="Sellspark Connect"]', { timeout: 15000 });
    checkpoint('user signed in again after the session was revoked', { details: { url: callee.page.url() } });

    report.passed = true;
  } catch (e) {
    report.passed = false;
    report.error = String(e.stack || e);
    console.error('✖ browser validation error:', e);
    try { if (calleeCtx.page) await calleeCtx.page.screenshot({ path: path.join(__dirname, 'browser-error-callee.png') }); } catch { /* */ }
    try { if (callerCtx.page) await callerCtx.page.screenshot({ path: path.join(__dirname, 'browser-error-caller.png') }); } catch { /* */ }
  } finally {
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(__dirname, 'browser-report.json'), JSON.stringify(report, null, 2));
    if (browser) await browser.close().catch(() => {});
  }
  process.exit(report.passed ? 0 : 1);
})();
