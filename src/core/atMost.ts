/**
 * Starts `work`, and resolves once it has settled, however it did, or after `ms` if that is
 * sooner. Never rejects, even where `work` throws or returns no promise.
 */
export async function atMost(work: () => unknown, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  const settled = (async () => {
    await work();
  })().catch(() => {});
  await Promise.race([settled, limit]);
  clearTimeout(timer);
}
