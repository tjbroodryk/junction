/** `handle` over `items`, at most `limit` at once. One that fails goes to `failed` and stops nothing else. */
export async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  handle: (item: T) => Promise<unknown>,
  failed: (error: unknown) => void,
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await handle(item).catch(failed);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}
