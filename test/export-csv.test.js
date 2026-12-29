const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const babel = require('@babel/core');

const SOURCE = path.join(__dirname, '../src/libs/export-csv.js');

/**
 * Load the export helper with the API replaced by a list of responses
 * @param {Array} responses - What each request returns, in order
 * @returns {Object} The helper's exports, and the cursors it requested
 */
function load(responses) {
  const { code } = babel.transformSync(fs.readFileSync(SOURCE, 'utf8'), {
    babelrc: false,
    configFile: false,
    presets: [[require.resolve('@babel/preset-env'), { modules: 'commonjs', targets: { node: 'current' } }]]
  });
  const cursors = [];
  const sandbox = {
    exports: {},
    Blob,
    require: () => ({
      getLogs(query) {
        cursors.push(query.cursor);

        return Promise.resolve(responses[cursors.length - 1]);
      }
    }),
    // Waits between batches are skipped
    setTimeout: callback => callback()
  };

  vm.runInNewContext(code, sandbox);

  return { exportCSV: sandbox.exports.exportCSV, cursors };
}

function run(responses) {
  const { exportCSV, cursors } = load(responses);

  return exportCSV({}, () => {}).then(
    result => ({ result, cursors }),
    error => ({ error, cursors })
  );
}

test('joins every batch until the API sends a null cursor', async() => {
  const { result, cursors } = await run([
    { csv: 'h\n1', count: 1, nextCursor: 'a' },
    { csv: '2', count: 1, nextCursor: 'b' },
    { csv: '', count: 0, nextCursor: null }
  ]);

  assert.deepStrictEqual(cursors, ['start', 'a', 'b']);
  assert.strictEqual(result.count, 2);
  assert.strictEqual(await result.data.text(), 'h\n1\n2');
});

test('fails when the first batch has no cursor', async() => {
  const { result, error } = await run([{ csv: 'h\n1', count: 1 }]);

  assert.strictEqual(result, undefined);
  assert.match(error, /cursor/);
});

test('fails when a later batch has no cursor, instead of returning a partial file', async() => {
  const { result, error, cursors } = await run([
    { csv: 'h\n1', count: 1, nextCursor: 'a' },
    { csv: '2', count: 1 }
  ]);

  assert.strictEqual(result, undefined);
  assert.match(error, /cursor/);
  assert.deepStrictEqual(cursors, ['start', 'a']);
});

test('fails when the cursor is not a string or does not move on', async() => {
  for (const nextCursor of ['', 0, false, {}, 'a']) {
    const { result, error, cursors } = await run([
      { csv: 'h\n1', count: 1, nextCursor: 'a' },
      { csv: '2', count: 1, nextCursor }
    ]);

    assert.strictEqual(result, undefined, `cursor ${JSON.stringify(nextCursor)}`);
    assert.match(error, /cursor/);
    assert.strictEqual(cursors.length, 2);
  }
});

test('fails when the number of rows is not a whole number from zero up', async() => {
  for (const count of [undefined, null, '1', -1, 1.5, NaN]) {
    const { result, error } = await run([{ csv: 'h\n1', count, nextCursor: null }]);

    assert.strictEqual(result, undefined, `count ${count}`);
    assert.match(error, /rows/);
  }
});

test('fails when the response is not a batch', async() => {
  for (const response of [undefined, 'h\n1', { count: 1, nextCursor: null }]) {
    const { result, error } = await run([response]);

    assert.strictEqual(result, undefined);
    assert.match(error, /response/);
  }
});
