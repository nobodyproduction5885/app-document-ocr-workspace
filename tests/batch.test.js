import test from 'node:test';
import assert from 'node:assert/strict';

import { runDurableBatch } from '../web/core/batch.js';

test('durable batch persists successful items before a later item fails', async () => {
  const events = [];
  const summary = await runDurableBatch(['first', 'second', 'third'], async (item) => {
    events.push(`work:${item}`);
    if (item === 'second') throw new Error('fixture error');
    return item.toUpperCase();
  }, {
    onSuccess: async (result, item) => { events.push(`persist:${item}:${result}`); },
    onFailure: async (failure) => { events.push(`failure:${failure.item}:${failure.message}`); }
  });

  assert.deepEqual(events, [
    'work:first',
    'persist:first:FIRST',
    'work:second',
    'failure:second:fixture error',
    'work:third',
    'persist:third:THIRD'
  ]);
  assert.deepEqual(summary.completed.map((entry) => entry.item), ['first', 'third']);
  assert.deepEqual(summary.failed.map((entry) => entry.item), ['second']);
  assert.equal(summary.canceled, false);
});

test('a persistence callback error is recorded and later work continues', async () => {
  const summary = await runDurableBatch([1, 2], async (item) => item * 10, {
    onSuccess: async (_result, item) => {
      if (item === 1) throw new Error('persistence error');
    }
  });
  assert.deepEqual(summary.completed.map((entry) => entry.item), [2]);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].message, 'persistence error');
});

test('durable batch honors cancellation after completed work', async () => {
  const controller = new AbortController();
  const summary = await runDurableBatch(['one', 'two', 'three'], async (item) => item, {
    signal: controller.signal,
    onSuccess: async (_result, item) => {
      if (item === 'one') controller.abort();
    }
  });
  assert.deepEqual(summary.completed.map((entry) => entry.item), ['one']);
  assert.equal(summary.canceled, true);
  assert.equal(summary.failed.length, 0);
});

test('a durability failure stops the batch before another item can begin', async () => {
  const attempted = [];
  await assert.rejects(
    runDurableBatch(['first', 'second'], async (item) => {
      attempted.push(item);
      return item;
    }, {
      onSuccess: async () => {
        const error = new Error('durable save failed');
        error.batchFatal = true;
        throw error;
      }
    }),
    (error) => {
      assert.equal(error.batchSummary.completed.length, 0);
      assert.equal(error.batchSummary.failed.length, 1);
      assert.equal(error.batchSummary.remaining, 1);
      return true;
    }
  );
  assert.deepEqual(attempted, ['first']);
});
