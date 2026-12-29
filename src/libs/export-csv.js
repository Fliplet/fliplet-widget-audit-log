import { getLogs } from '../services/logs';

// The slowest 100,000-row requests get close to the API's 180 seconds timeout
const BATCH_SIZE = 20000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY = 2000;

// The API allows about 60 organization requests a minute per user, shared with the
// table and other Studio screens, so leave some of them unused
const MIN_BATCH_INTERVAL = 1500;

// The limit clears within a minute. The device's clock can be wrong, hence the bounds.
const MAX_LIMIT_WAITS = 15;
const MIN_LIMIT_WAIT = 5000;
const MAX_LIMIT_WAIT = 60000;

// Most rows Excel and LibreOffice can show in one sheet, header included
const MAX_SPREADSHEET_ROWS = 1048576;

function wait(delay) {
  return new Promise(resolve => setTimeout(resolve, delay));
}

function isRetryable(error) {
  const status = error && error.status;

  return !status || status >= 500;
}

function getLimitWait(error) {
  const nextDate = Fliplet.Utils.get(error, 'responseJSON.nextValidRequestDate');
  const delay = nextDate ? new Date(nextDate).getTime() - Date.now() : 0;

  return Math.min(Math.max(delay || 0, MIN_LIMIT_WAIT), MAX_LIMIT_WAIT);
}

/**
 * Run a request again when it fails for a reason that can pass
 * @param {Function} request - Makes the request, and returns its promise
 * @param {Number} [attempt] - Attempts made, this one included
 * @param {Number} [limitWaits] - Times the API has asked to slow down
 * @returns {Promise} Response of the first request that worked
 */
export function withRetries(request, attempt = 1, limitWaits = 0) {
  return request().catch((error) => {
    // Being asked to slow down is not a failed attempt
    if (error && error.status === 429 && limitWaits < MAX_LIMIT_WAITS) {
      return wait(getLimitWait(error)).then(() => withRetries(request, attempt, limitWaits + 1));
    }

    if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) {
      return Promise.reject(error);
    }

    return wait(RETRY_DELAY * attempt).then(() => withRetries(request, attempt + 1, limitWaits));
  });
}

/**
 * Check a batch before any of it goes into the file
 * @param {Object} batch - Response of the API
 * @param {String} cursor - Cursor the batch was requested with
 * @returns {String|undefined} What is wrong with the batch, if anything
 */
function getBatchError(batch, cursor) {
  if (!batch || typeof batch.csv !== 'string') {
    return 'Unexpected response while exporting logs';
  }

  if (!Number.isInteger(batch.count) || batch.count < 0) {
    return 'Unexpected number of rows while exporting logs';
  }

  // The API sends null after the last batch. Anything else that cannot continue
  // the export would end it early, or repeat the same batch forever.
  if (batch.nextCursor !== null
    && (typeof batch.nextCursor !== 'string' || !batch.nextCursor || batch.nextCursor === cursor)) {
    return 'Unexpected cursor while exporting logs';
  }
}

/**
 * Get every log that matches a query as one CSV file
 * @param {Object} query - Query for JS API, sorted by date
 * @param {Function} onProgress - Called with the number of rows received so far
 * @returns {Promise<Object>} CSV file as a Blob, and its number of rows
 */
export function exportCSV(query, onProgress) {
  // One Blob per batch lets the browser move the data out of memory
  const parts = [];
  let count = 0;

  const next = (cursor) => {
    const startedAt = Date.now();

    return withRetries(() => getLogs(Object.assign({}, query, {
      format: 'csv',
      limit: BATCH_SIZE,
      offset: 0,
      cursor
    }))).then((batch) => {
      const error = getBatchError(batch, cursor);

      if (error) {
        return Promise.reject(error);
      }

      if (batch.csv) {
        parts.push(new Blob([parts.length ? '\n' : '', batch.csv]));
      }

      count += batch.count;
      onProgress(count);

      if (batch.nextCursor === null) {
        return;
      }

      return wait(Math.max(startedAt + MIN_BATCH_INTERVAL - Date.now(), 0))
        .then(() => next(batch.nextCursor));
    });
  };

  return next('start').then(() => ({
    data: new Blob(parts, { type: 'text/csv' }),
    count
  }));
}

export function isTooLargeForSpreadsheets(count) {
  return count + 1 > MAX_SPREADSHEET_ROWS;
}
