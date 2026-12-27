/** In-process queue: a synchronous SQLite wait must never block the holder's promise continuation. */
const coordinationQueues = new Map<string, Promise<void>>();

export async function withLocalQueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = coordinationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  coordinationQueues.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (coordinationQueues.get(key) === tail) coordinationQueues.delete(key);
  }
}
