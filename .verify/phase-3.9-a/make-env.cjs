const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const envPath = path.join(__dirname, '..', '..', 'server', '.env');
fs.mkdirSync(path.join(__dirname, 'logs'), { recursive: true });
fs.mkdirSync(path.join(__dirname, 'screens'), { recursive: true });
if (fs.existsSync(envPath)) { console.log('ENV_EXISTS'); process.exit(0); }
const hex = () => crypto.randomBytes(48).toString('hex');
const lines = [
  'NODE_ENV=development',
  'PORT=3200',
  'TZ=Asia/Kolkata',
  'DB_HOST=127.0.0.1',
  'DB_PORT=3308',
  'DB_USER=root',
  'DB_PASSWORD=root',
  'DB_NAME=allatone_connect_verify',
  'JWT_ACCESS_SECRET=' + hex(),
  'JWT_REFRESH_SECRET=' + hex(),
  'JWT_ACCESS_EXPIRES_IN=3d',
  'JWT_REFRESH_EXPIRES_IN=30d',
  'HRMS_API_URL=http://localhost:8090',
  'CONNECT_SHARED_SECRET=' + hex(),
  'CLIENT_URL=http://localhost:5190',
  'FRONTEND_URL=http://localhost:5190',
  'CONNECT_PUBLIC_URL=http://localhost:5190',
  'EXTRA_ORIGINS=http://localhost:8090,http://localhost:3000',
  'ATTACHMENTS_STORAGE=fs',
  'HRMS_HANDOFF_KID=dev-local',
  'HRMS_HANDOFF_PUBLIC_KEY_PATH=C:/Users/Admin/shivang/Sellspark-connect/dev-keys/hrms_handoff_public.pem',
  'CRM_HANDOFF_KID=dev-local',
  'CRM_HANDOFF_PUBLIC_KEY_PATH=C:/Users/Admin/shivang/Sellspark-connect/dev-keys/crm_handoff_public.pem',
  '',
];
fs.writeFileSync(envPath, lines.join('\n'));
console.log('ENV_CREATED keys=' + lines.filter(Boolean).map((l) => l.split('=')[0]).join(','));
