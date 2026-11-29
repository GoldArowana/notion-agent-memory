/** Leave a full interval between passes, including when synthesis takes longer than the interval. */
export function scheduleReflection(
  seconds: number,
  reflect: () => Promise<unknown>,
  onError: (error: Error) => void,
): () => Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let stopped = false;
  function schedule() {
    if (!seconds || stopped) return;
    timer = setTimeout(() => {
      active = Promise.resolve()
        .then(reflect)
        .then(
          () => {},
          () =>
            onError(
              new Error(
                'Scheduled memory consolidation failed. Inspect the original operation before retrying an uncertain write.',
              ),
            ),
        )
        .finally(schedule);
    }, seconds * 1000);
  }
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}
