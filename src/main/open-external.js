'use strict';

const fs = require('fs');
const { shell } = require('electron');

/**
 * Hand a link to the OS browser.
 *
 * Two things this owes the caller: it only launches web addresses, and it says
 * why when it cannot. `shell.openExternal` rejects on a scheme Windows has no
 * handler for, and a caller that drops the promise turns that into a button
 * that looks dead, so every caller checks `ok`.
 *
 * `DOOEXT_OPEN_LOG` is the test seam: when it names a file, the URL that would
 * have been launched is appended there instead of opening a browser, so the
 * whole click path can be exercised without a window appearing.
 */
async function openExternal(url) {
  const value = String(url == null ? '' : url).trim();
  if (!/^https?:\/\/\S+$/i.test(value)) {
    return { ok: false, error: `“${value || 'That link'}” is not an http address, so there is nothing to open.` };
  }

  const log = process.env.DOOEXT_OPEN_LOG;
  if (log) {
    try {
      fs.appendFileSync(log, `${value}\n`);
    } catch (error) {
      return { ok: false, error: `The test log could not be written: ${(error && error.message) || error}` };
    }
    return { ok: true, logged: true };
  }

  try {
    await shell.openExternal(value);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `Windows could not open ${value}: ${(error && error.message) || error}` };
  }
}

module.exports = { openExternal };
