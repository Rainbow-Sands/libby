// A query to a database that hangs fails only after 30 seconds (limitQueries),
// and work may take several, which is too long for some who wait. Rejects after `ms`, with a code that
// isDatabaseUnreachable knows; the work itself goes on, its result ignored.
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${what} took longer than ${ms}ms`);
      reject(Object.assign(error, { code: "ETIMEDOUT" }));
    }, ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
