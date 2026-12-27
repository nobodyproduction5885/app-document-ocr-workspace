// Only bounded, application-owned diagnostics are rendered or exported.
export function saveFailureMessage(error) {
  return error?.name === 'QuotaExceededError'
    ? 'Local storage is full. Export a copy, free space, then retry save.'
    : 'Local storage could not save this project. Retry save or export a copy.';
}

export function pendingDurabilityError(error, token, item) {
  const failure = new Error(saveFailureMessage(error));
  failure.batchFatal = true;
  failure.pendingDurability = { token, item, count: 1 };
  return failure;
}

export function settleBatchDurability(summary, isDurable) {
  if (!summary) return false;
  let changed = false;
  summary.pending = (summary.pending || []).filter((entry) => {
    if (!isDurable(entry.token)) return true;
    summary.completed += entry.count;
    changed = true;
    return false;
  });
  return changed;
}

export function batchSummaryText(summary) {
  const pending = (summary.pending || []).reduce((count, item) => count + item.count, 0);
  return `${summary.operation}: ${summary.completed} ${summary.completedLabel}${summary.completed === 1 ? '' : 's'} saved.`
    + (pending ? ` ${pending} pending durability; retry save to finish.` : '')
    + (summary.failed.length ? ` ${summary.failed.length} failed.` : '')
    + (summary.remaining ? ` ${summary.remaining} remaining${summary.canceled ? ' after cancellation' : ''}.` : '');
}
