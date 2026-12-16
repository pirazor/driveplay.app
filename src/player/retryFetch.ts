/**
 * `fetch` that rides out answers that are usually a passing state: 403 / 429
 * / 5xx and dropped connections. The demuxer treats any non-2xx answer as
 * fatal and the media proxy sits behind an egress proxy that flaps now and
 * then, so without this one bad second ends playback.
 *
 * Aborts are passed through untouched (seeks, zapping, teardown).
 */
const DELAYS_MS = [400, 1000, 2000];

const passing = (status: number) => status === 403 || status === 429 || status === 408 || status >= 500;

export const retryFetch: typeof fetch = async (input, init) => {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= DELAYS_MS.length;
    let res: Response;
    try {
      res = await fetch(input, init);
    } catch (err) {
      if (last || signal?.aborted || (err as Error)?.name === 'AbortError') throw err;
      await wait(DELAYS_MS[attempt], signal);
      continue;
    }
    if (!passing(res.status) || last || signal?.aborted) return res;
    void res.body?.cancel().catch(() => {});
    await wait(DELAYS_MS[attempt], signal);
  }
};

function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
