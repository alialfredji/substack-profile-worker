import type { QueueHealthResponse } from '../../api/contracts';

// Kept outside React so timing, visibility, cancellation, and recovery can be tested.
export function pollQueueHealth(
  onSample: (sample: QueueHealthResponse) => void,
  onError: () => void,
  visibility: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> = document,
  request: typeof fetch = fetch,
) {
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  const visible = () => visibility.visibilityState !== 'hidden';

  async function load() {
    clearTimeout(timer);
    if (stopped || inFlight || !visible()) return;
    inFlight = true;
    controller = new AbortController();
    const timeout = setTimeout(() => controller?.abort(), 15_000);
    let delay = 5_000;
    try {
      const response = await request('/api/queue-health', { signal: controller.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Queue health unavailable');
      const sample: QueueHealthResponse = await response.json();
      if (!stopped) onSample(sample);
    } catch {
      delay = 30_000;
      if (!stopped) onError();
    } finally {
      clearTimeout(timeout);
      inFlight = false;
      if (!stopped && visible()) timer = setTimeout(load, delay);
    }
  }

  function changed() {
    clearTimeout(timer);
    if (visible()) void load();
  }
  visibility.addEventListener('visibilitychange', changed);
  void load();
  return () => {
    stopped = true;
    clearTimeout(timer);
    controller?.abort();
    visibility.removeEventListener('visibilitychange', changed);
  };
}
