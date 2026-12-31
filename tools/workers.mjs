const occupyingStatuses = new Set(['assigned', 'sent', 'running', 'blocked']);

export function indexWorkers(tasks) {
  const workers = new Map();
  const heldReviews = [];

  for (const task of tasks) {
    const { id, worker, status } = task;
    if (!workers.has(worker)) workers.set(worker, null);
    if (!occupyingStatuses.has(status)) continue;
    if (status === 'blocked' && task.blockedFrom === 'review') {
      heldReviews.push(task);
      continue;
    }

    const current = workers.get(worker);
    if (current !== null) {
      throw new Error(`Worker ${worker} assigned twice: ${current.id}, ${id}`);
    }
    workers.set(worker, task);
  }

  // Show concurrent work assigned during review. Block further assignments until unblocked.
  for (const task of heldReviews) {
    if (!workers.get(task.worker)) workers.set(task.worker, task);
  }
  return workers;
}
