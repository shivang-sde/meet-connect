// ─────────────────────────────────────────────────────────────
// src/routes/chatRoutes.js  —  /api/chat  (Allatone Connect)
// ─────────────────────────────────────────────────────────────
// Everyone signed in (staff, clients, vendors); who can talk to whom is
// checked in the controller. Live updates: socket.io at /api/socket.
// ─────────────────────────────────────────────────────────────

const { Router } = require('express');
const multer = require('multer');
const { authenticate } = require('../middleware/auth');
const { requireWorkspace } = require('../middleware/workspace');
const c = require('../controllers/chatController');
const lock = require('../controllers/chatLockController');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: c.MAX_FILE, files: 10, fieldSize: 64 * 1024 } });
const files = (req, res, next) => upload.array('files', 10)(req, res, (err) => (err
  ? res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'Files can be up to 25 MB each — share a Files link for bigger ones' : err.code === 'LIMIT_FILE_COUNT' ? 'Up to 10 files a message' : err.message })
  : next()));

const router = Router();
router.use(authenticate);
router.use(requireWorkspace);   // every chat lives inside one workspace

router.get('/conversations', c.conversations);
// my chat folders (private): name + colour, chats grouped inside
const folders = require('../controllers/chatFolderController');
router.get('/folders', folders.getFolders);
router.post('/folders', folders.createFolder);
router.delete('/folders/chats/:conversationId', folders.takeOut);
router.patch('/folders/:id', folders.updateFolder);
router.delete('/folders/:id', folders.deleteFolder);
router.put('/folders/:id/chats', folders.setChats);
router.get('/lock', lock.status);                       // locked chats: my chat PIN
router.put('/lock/pin', lock.setPin);
router.post('/lock/unlock', lock.unlock);
router.post('/lock/reset', lock.reset);
router.get('/unread', c.unread);
router.get('/people', c.people);
router.get('/search', c.search);
router.get('/files', c.myFiles);                     // every file in my chats (?q=&type=&mine=1)
router.get('/calls', c.calls);                       // my call history
router.post('/calls/seen', c.callsSeen);                // missed calls seen (tab badge drops)
router.get('/calls/:id', c.callDetail);                 // who was in a call, and when
router.get('/activity', c.activity);                 // ring-ins, join requests, missed calls
router.post('/activity/read', c.activityRead);
router.get('/storage', c.storage);                   // my files' space vs the quota
router.post('/direct', c.startDirect);
router.post('/groups', c.createGroup);
router.get('/channels', c.browseChannels);
router.post('/channels', c.createChannel);
router.post('/channels/:id/join', c.joinChannel);

router.get('/conversations/:id', c.one);
router.patch('/conversations/:id', c.rename);
router.patch('/conversations/:id/me', c.myPrefs);
router.post('/conversations/:id/members', c.addPeople);
router.delete('/conversations/:id/members/:userId', c.removePerson);
router.patch('/conversations/:id/members/:userId/role', c.setRole);
router.get('/conversations/:id/messages', c.messages);
router.post('/conversations/:id/messages', files, c.send);
router.post('/conversations/:id/read', c.markRead);
router.get('/conversations/:id/files', c.chatFiles);
router.get('/conversations/:id/links', c.chatLinks);

router.get('/messages/:id/seen', c.seenBy);   // who in the group has seen it
router.patch('/messages/:id', c.edit);
router.delete('/messages/:id', c.remove);
router.post('/messages/:id/reactions', c.react);
router.post('/messages/:id/forward', c.forward);
router.post('/messages/:id/star', c.starMessage);   // ⭐ a message for me
router.get('/starred', c.starredList);              // my starred messages
router.post('/share-text', c.shareText);                  // a message into chats / to people (To-dos → Send in chat)
// (Drive files: HRMS sends them in — POST /api/integration/share-file)           // a Drive file → into chats / to people       // copy into other chats / to people
router.get('/files/:id', c.file);

module.exports = router;
