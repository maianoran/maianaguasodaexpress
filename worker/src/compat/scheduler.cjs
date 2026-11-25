'use strict';
function onSchedule(options, handler) {
  handler.__kind = 'schedule';
  handler.__schedule = options;
  return handler;
}
module.exports = { onSchedule };
