function errorMessage(error) {
  return error instanceof Error ? error.message : String(error ?? 'Unknown batch error');
}

export async function runDurableBatch(items, worker, {
  onSuccess,
  onFailure,
  onProgress,
  signal,
  retainResults = true,
  continueOnError = true
} = {}) {
  if (!Array.isArray(items)) throw new TypeError('Batch items must be an array.');
  if (typeof worker !== 'function') throw new TypeError('A batch worker function is required.');

  const summary = {
    total: items.length,
    completed: [],
    failed: [],
    remaining: items.length,
    canceled: false
  };

  for (let index = 0; index < items.length; index += 1) {
    if (signal?.aborted) {
      summary.canceled = true;
      break;
    }

    const item = items[index];
    let shouldStop = false;
    try {
      const result = await worker(item, index, items.length, signal);
      await onSuccess?.(result, item, index, summary);
      summary.completed.push(retainResults ? { index, item, result } : { index });
    } catch (error) {
      const failure = { index, item, error, message: errorMessage(error) };
      summary.failed.push(failure);
      await onFailure?.(failure, summary);
      shouldStop = !continueOnError || Boolean(error?.batchFatal);
    }

    summary.remaining = items.length - index - 1;
    await onProgress?.({
      index,
      processed: summary.completed.length + summary.failed.length,
      completed: summary.completed.length,
      failed: summary.failed.length,
      remaining: items.length - index - 1,
      total: items.length,
      canceled: summary.canceled
    }, summary);

    if (shouldStop) {
      const error = summary.failed.at(-1)?.error || new Error('The durable batch stopped.');
      error.batchSummary = summary;
      throw error;
    }
  }

  if (signal?.aborted) {
    summary.canceled = true;
    summary.remaining = items.length - summary.completed.length - summary.failed.length;
  }
  return summary;
}
