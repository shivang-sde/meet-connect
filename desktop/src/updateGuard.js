// An update must never install/restart while a call or meeting is active.
function isMeetingActive(calls, meetOpen) {
  return !!((calls && calls.inSession) || (typeof meetOpen === 'function' && meetOpen()));
}

module.exports = { isMeetingActive };
