// ─────────────────────────────────────────────────────────────
// src/routes/meetRoutes.js  —  /api/meet  (Allatone Connect meetings, LiveKit)
// ─────────────────────────────────────────────────────────────
// The join page works signed in or not (outside guests use their link),
// so a few routes read the login if there is one; everything else needs
// a sign-in. LiveKit's webhook is checked by its own signature.
// ─────────────────────────────────────────────────────────────

const express = require('express');
const { authenticate, optionalUser } = require('../middleware/auth');
const { requireWorkspace } = require('../middleware/workspace');
const c = require('../controllers/meetController');

// Signed in? → req.user (principal + verified workspace), otherwise a guest.
// A signed-in person's meeting lookups are scoped to their workspace; a guest's
// link is the credential (unchanged guest flow).
const maybeUser = optionalUser;

const router = express.Router();

router.post('/webhook', express.text({ type: '*/*', limit: '1mb' }), c.webhook);

// public (join page)
router.get('/rsvp/:token', c.rsvpInfo);       // the invitation email's Accept / Maybe / Decline
router.post('/rsvp/:token', c.rsvpSet);
router.get('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})', maybeUser, c.info);
router.post('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/join', maybeUser, c.join);
router.post('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/knock', c.knock);
router.get('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/knock/:id', c.knockStatus);
router.post('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/guest', c.guestStart);          // name + email (invited → code by email)
router.post('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/guest/verify', c.guestVerify);

// the meeting's saved chat — guests in the room too (meeting pass in x-meet-token)
const multer = require('multer');
const chatUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: c.MEET_FILE_MAX, files: 1, fieldSize: 64 * 1024 } });
const oneFile = (req, res, next) => chatUpload.single('file')(req, res, (err) => (err ? res.status(400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'Files up to 25 MB' : err.message }) : next()));
router.get('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/chat', maybeUser, c.chatList);
router.post('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/chat', maybeUser, oneFile, c.chatSend);
router.get('/:code([a-z]{3}-[a-z]{4}-[a-z]{3})/chat/:id(\\d+)/file', maybeUser, c.chatFile);

// signed in
router.use(authenticate);
router.use(requireWorkspace);
router.get('/', c.list);
router.get('/config', c.config);
router.get('/settings', c.getSettings);               // Settings → Meetings (reminders)
router.put('/settings', c.saveSettings);
router.get('/groups', c.groups);                     // projects / chats to invite from
router.get('/groups/:kind/:id', c.groupPeople);
router.get('/for', c.forItem);                       // ?projectId= | ?ticketId=
router.get('/calendar', c.calendar);                 // ?from=&to=
router.post('/', c.create);
router.post('/now', c.meetNow);
router.post('/:code/respond', c.respond);
router.get('/:code/details', c.details);
router.patch('/:code', c.update);
router.delete('/:code', c.cancel);
router.get('/:code/knocks', c.knocks);
router.post('/:code/knocks/:id', c.decide);
router.post('/:code/mute', c.muteSomeone);
router.post('/:code/lower-hand', c.lowerHand);
router.post('/:code/cohost', c.cohost);              // host: make / unmake a co-host
router.get('/:code/cohosts', c.cohosts);
router.post('/:code/invite-email', c.inviteEmail);   // invite someone by email mid-meeting
router.post('/:code/guest-link', c.guestLink);       // host: no-waiting guest link
router.put('/:code/agenda', c.saveAgenda);           // the meeting's agenda checklist
router.post('/:code/pull', c.pull);                  // ring colleagues into the meeting
router.post('/:code/ring-answer', c.ringAnswer);
router.post('/:code/remove', c.removeSomeone);
router.post('/:code/end', c.endMeeting);
router.post('/:code/record', c.startRecording);
router.post('/:code/record/stop', c.stopRecording);
router.get('/:code/recordings', c.listRecordings);
router.get('/recordings', c.listAllRecordings);
router.get('/:code/notes', c.getNotes);              // shared notes (staff in the meeting)
router.put('/:code/notes', c.saveNotes);
router.get('/recordings/:id/file', c.recordingFile);
router.delete('/recordings/:id', c.deleteRecording);

module.exports = router;
