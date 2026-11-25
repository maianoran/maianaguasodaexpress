'use strict';
class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'HttpsError';
    this.code = code;
    this.details = details;
  }
}
function onCall(handler) {
  handler.__kind = 'callable';
  return handler;
}
module.exports = { onCall, HttpsError };
