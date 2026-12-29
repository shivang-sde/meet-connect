// ─────────────────────────────────────────────────────────────
// Allatone Connect — API server
// ─────────────────────────────────────────────────────────────
// Chat, calls, meetings (LiveKit), recordings, alert calls and presence, on its own
// database (allatone_connect). People, sign-in, the bell, phone pushes, emails and
// day logs come from / go to Allatone HRMS (services/hrms.js, services/directory.js).
//   /api/auth         sign-in (checked by HRMS), Connect's own session
//   /api/chat         chats, messages, files, calls (socket.io at /api/socket)
//   /api/meet         meetings, recordings, guests
//   /api/presence     Available / Busy / In a call / On leave …
//   /api/alert-calls  alerts that ring like a call
//   /api/people       photos (from HRMS)
//   /api/integration  what HRMS asks Connect to do (shared secret) — routes/integrationRoutes.js
//   /api/service      trusted HRMS / CRM backend (its own scoped credential) — routes/serviceRoutes.js
// ─────────────────────────────────────────────────────────────

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const { testConnection } = require('./config/db');
const { errorHandler } = require('./middleware/errorHandler');

const app = express();
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));
app.use(helmet());

// the Connect website is served from the same address as the API (host nginx);
// other origins only when listed (CLIENT_URL, EXTRA_ORIGINS=a,b)
const allowed = [process.env.CLIENT_URL, ...String(process.env.EXTRA_ORIGINS || '').split(',')].map((s) => String(s || '').trim().replace(/\/$/, '')).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => (!origin || allowed.includes(origin) ? cb(null, true) : cb(new Error('Not allowed by CORS'))),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['Content-Disposition'],
}));

const json100 = express.json({ limit: '100kb', strict: false });
app.use((req, res, next) => json100(req, res, (e) => { if (!e && (req.body === null || typeof req.body !== 'object')) req.body = {}; next(e); }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
if (process.env.NODE_ENV === 'development') app.use(morgan('dev'));

app.get('/api/health', (req, res) => res.json({ success: true, message: 'Allatone Connect API is running', timestamp: new Date().toISOString() }));
app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/workspaces', require('./routes/workspaceRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use('/api/people', require('./routes/peopleRoutes'));
app.use('/api/presence', require('./routes/presenceRoutes'));
app.use('/api/chat', require('./routes/chatRoutes'));
app.use('/api/meet', require('./routes/meetRoutes'));
app.use('/api/alert-calls', require('./routes/alertCallRoutes'));
app.use('/api/reminders', require('./routes/reminderRoutes'));    // reminders live in HRMS (passed on)
app.use('/api/connect', require('./routes/connectRoutes'));
app.use('/api/connect/desktop', require('./routes/desktopAuthRoutes'));
app.use('/api/integration', require('./routes/integrationRoutes'));
app.use('/api/service', require('./routes/serviceRoutes'));
app.use('/api/remote', require('./routes/remoteRoutes'));    // Remote Desk native consent/input checks (Phase 5.6)

const path = require('path');
const fs = require('fs');
const INSTALLER_NAME = 'Sellpark-Connect-Setup.exe';
const installerPath = () => process.env.CONNECT_INSTALLER_PATH || path.resolve(__dirname, '..', '..', 'desktop', 'dist', INSTALLER_NAME);
function serveInstaller(req, res) {
  const name = path.basename(req.params.file || INSTALLER_NAME);
  if (name !== INSTALLER_NAME) return res.status(404).json({ success: false, message: 'Installer not found' });
  const file = installerPath();
  if (!fs.existsSync(file)) return res.status(404).json({ success: false, message: 'Installer not found' });
  res.type('application/x-msdownload');
  res.set('Content-Disposition', `attachment; filename="${INSTALLER_NAME}"`);
  res.sendFile(file);
}
app.get('/downloads/:file', serveInstaller);
app.get('/api/downloads/:file', serveInstaller);

app.use('*', (req, res) => res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` }));
app.use(errorHandler);

const PORT = process.env.PORT || 3200;

async function startServer() {
  for (const k of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'CONNECT_SHARED_SECRET']) {
    if (!process.env[k]) { console.error(`❌  ${k} is not set — see .env.example`); process.exit(1); }
  }
  await testConnection();
  const server = app.listen(PORT, () => {
    require('./services/chatRealtime').init(server);
    require('./services/directory').initDirectory();               // people copy from HRMS (every 2 min)
    try { require('./services/hrmsDirectorySync').initHrmsDirectorySync(); } catch (e) { console.warn('hrms directory sync init:', e.message); }
    try { require('./services/crmDirectoryExport').initCrmExportJob(); } catch (e) { console.warn('crm export init:', e.message); }
    const cleanup = () => require('./services/hrmsDirectoryReconcile').cleanupExpiredReplayRecords().catch(() => {});
    cleanup();
    setInterval(cleanup, 60 * 60 * 1000).unref?.();
    if (process.env.JOBS !== 'off') {
      require('./controllers/meetController').initMeetingJobs();   // meeting reminders (every minute)
      require('./services/alertCalls').initAlertCalls();          // ring again / ring the owner / end
    }
    // Start durable email delivery worker
    try {
      const emailDelivery = require('./services/emailDelivery');
      const { sendQueuedEmail } = require('./services/emailDeliveryProcessor');
      emailDelivery.runWorker(async (record, payload) => {
        await sendQueuedEmail(record, payload);
      }, 5000);
    } catch (e) { console.warn('email delivery worker init:', e.message); }
    // Start recording retention / deletion worker
    try { require('./services/meetingRecordings').initRetentionWorker(30000); } catch (e) { console.warn('recording retention worker init:', e.message); }
    try { const dir = require('./services/livekit').recordingsDir(); const fs = require('fs'); fs.mkdirSync(dir, { recursive: true }); fs.chmodSync(dir, 0o777); }
    catch (e) { console.warn('recordings folder:', e.message); }
    console.log(`Allatone Connect API on :${PORT}`);
  });
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

if (require.main === module) startServer();
module.exports = app;
