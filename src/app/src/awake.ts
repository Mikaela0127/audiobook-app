// Keeping the screen on while something runs. The platform's part is passed in (downloads.ts),
// so the rule can be tested without a phone.
export type Keeper = { on: () => Promise<void>; off: () => Promise<void> };

/**
 * Runs `task` with the screen kept on, and always lets go of it afterwards. A screen that
 * cannot be kept on does not stop the task. `null`: just the task.
 */
export async function whileAwake<T>(keeper: Keeper | null, task: () => Promise<T>): Promise<T> {
  if (!keeper) return task();
  const on = keeper.on().catch(() => {});
  try {
    return await task();
  } finally {
    // After `on`, however quick the task was: the other way round the screen would stay on.
    on.then(() => keeper.off()).catch(() => {});
  }
}
