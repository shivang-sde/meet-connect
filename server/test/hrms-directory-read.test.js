const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

process.env.HRMS_API_URL = process.env.HRMS_API_URL || 'http://127.0.0.1:18997';
process.env.HRMS_DIRECTORY_KEY = process.env.HRMS_DIRECTORY_KEY || 'test-hrms-dir-key';

let fakeHrms;
let fakePort = 18997;
let receivedHeaders = null;
let receivedUrl = null;
let authFailure = false;

test.before(async () => {
  await new Promise((resolve) => {
    fakeHrms = http.createServer((req, res) => {
      receivedHeaders = { ...req.headers };
      receivedUrl = req.url;
      res.setHeader('Content-Type', 'application/json');
      if (authFailure) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'invalid_service_authentication', message: 'Invalid or revoked directory-read credential.' }));
        return;
      }
      res.end(JSON.stringify({ sourceSystem: 'HRMS', cursor: null, hasMore: false, records: [] }));
    });
    fakeHrms.listen(fakePort, '127.0.0.1', resolve);
  });
});

test.afterEach(() => { authFailure = false; });

test.after(async () => {
  if (fakeHrms) fakeHrms.close();
});

test('sends the dedicated HRMS directory key header', async () => {
  const hrms = require('../src/services/hrms');
  const body = await hrms.directorySnapshot({ cursor: 'abc', batchSize: 5 });
  assert.equal(body.sourceSystem, 'HRMS');
  assert.equal(receivedHeaders['x-hrms-directory-key'], 'test-hrms-dir-key');
  assert.match(receivedUrl, /cursor=abc/);
  assert.match(receivedUrl, /batchSize=5/);
});

test('authentication failures are surfaced safely without the credential', async () => {
  authFailure = true;
  const hrms = require('../src/services/hrms');
  await assert.rejects(
    () => hrms.directorySnapshot({}),
    (err) => {
      assert.equal(err.status, 401);
      assert.doesNotMatch(String(err.message), /test-hrms-dir-key/);
      return true;
    }
  );
});

test('fails closed when the credential is missing', async () => {
  const previous = process.env.HRMS_DIRECTORY_KEY;
  delete process.env.HRMS_DIRECTORY_KEY;
  delete process.env.HRMS_DIRECTORY_SERVICE_KEY;
  delete process.env.HRMS_DIRECTORY_READ_KEY;
  try {
    const hrms = require('../src/services/hrms');
    await assert.rejects(() => hrms.directorySnapshot({}), /HRMS_DIRECTORY_KEY is not set/);
  } finally {
    process.env.HRMS_DIRECTORY_KEY = previous;
  }
});