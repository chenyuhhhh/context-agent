/** A session must drain extractions before replacement. Consolidation belongs to the runtime. */
export function track<T>(work: Promise<T>, ...sets: Set<Promise<unknown>>[]): Promise<T> {
  for (const set of sets) set.add(work);
  const done = () => { for (const set of sets) set.delete(work); };
  void work.then(done, done);
  return work;
}

export async function waitWithin(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function drain(work: Set<Promise<unknown>>, timeoutMs: number): Promise<void> {
  if (work.size) await waitWithin(Promise.allSettled(work), timeoutMs);
}
