import { createSubstackClient, SubstackHttpError } from '@alialf/substack-api';
import { Deferred } from './work.js';

export function retryAfterDate(value: string | null, now: number): Date | null {
  if (!value?.trim()) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds < 0) return null;
  const time = Number.isFinite(seconds) && seconds >= 0 ? now + seconds * 1000 : Date.parse(value);
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(Math.max(now, time)) : null;
}

// Hooks never pause other requests or query a shared cooldown. The job handler
// durably schedules only the request's owning job after a 429.
export function createTransportHooks() {
  return {
    async beforeRequest(signal?: AbortSignal | null) {
      signal?.throwIfAborted();
    },
    async afterResponse(response: Response) {
      if (response.status === 429) {
        const requested = retryAfterDate(response.headers.get('retry-after'), Date.now());
        const until = requested ?? new Date(Date.now() + 30_000 + Math.floor(Math.random() * 1000));
        throw new Deferred(until, 'RATE_LIMITED', requested ? 'retry-after' : 'fallback');
      }
      // Preserve HTTP status on redirect probes while allowing the SDK's
      // existing one-time refresh for an expired protected browser session.
      if (response.status >= 400 && response.headers.get('cf-mitigated') !== 'challenge') {
        throw new SubstackHttpError(response.status, response.statusText, response.url, '', false);
      }
    },
  };
}

export function createQueueClient(queue: 'profile' | 'discovery', env: NodeJS.ProcessEnv = process.env) {
  const concurrency = queue === 'profile' ? Number(env.PROFILE_QUEUE_LOCAL_CONCURRENCY ?? 1) : 1;
  const minDelayMs = Number(env.SUBSTACK_MIN_DELAY_MS ?? 0);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('PROFILE_QUEUE_LOCAL_CONCURRENCY must be a positive integer.');
  }
  if (!Number.isFinite(minDelayMs) || minDelayMs < 0 || minDelayMs > 10_000) {
    throw new Error('SUBSTACK_MIN_DELAY_MS must be between 0 and 10000.');
  }
  const client = createSubstackClient({
    retries: 0, timeoutMs: 15_000, concurrency,
    minDelayMs: queue === 'discovery' ? Math.max(1000, minDelayMs) : minDelayMs,
    validate: 'strict', debug: false, transportHooks: createTransportHooks(),
  });
  if (!client.http.config.transportHooks) {
    throw new Error('Substack transport patch is missing. Run npm run postinstall before starting the worker.');
  }
  return client;
}

// Separate queues do not share a request gate. Profile HTTP concurrency follows
// the configured number of profile consumers; each batch remains sequential.
export const substack = createQueueClient('profile');
export const discoverySubstack = createQueueClient('discovery');
