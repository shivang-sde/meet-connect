const express = require('express');
const c = require('../controllers/connectHandoffController');

const router = express.Router();
router.post('/exchange-handoff', c.exchangeHandoff);
router.post('/exchange-crm-handoff', c.exchangeCrmHandoff);
module.exports = router;
