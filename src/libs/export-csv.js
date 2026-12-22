import { getLogs } from '../services/logs';

// The slowest 100,000-row requests get close to the API's 180 seconds timeout
const BATCH_SIZE = 20000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY = 2000;

// Most rows Excel and LibreOffice can show in one sheet, header included
const MAX_SPREADSHEET_ROWS = 1048576;

function isRetryable(error) {
  const status = error && error.status;

  return !status || status === 429 || status >= 500;
}

function getBatch(query, attempt = 1) {
  return getLogs(query).catch((error) => {
    if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) {
      return Promise.reject(error);
    }

    return new Promise(resolve => setTimeout(resolve, RETRY_DELAY * attempt))
      .then(() => getBatch(query, attempt + 1));
  });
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
    return getBatch(Object.assign({}, query, {
      format: 'csv',
      limit: BATCH_SIZE,
      offset: 0,
      cursor
    })).then((batch) => {
      if (!batch || typeof batch.csv !== 'string') {
        return Promise.reject('Unexpected response while exporting logs');
      }

      if (batch.csv) {
        parts.push(new Blob([parts.length ? '\n' : '', batch.csv]));
      }

      count += batch.count;
      onProgress(count);

      return batch.nextCursor && next(batch.nextCursor);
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
