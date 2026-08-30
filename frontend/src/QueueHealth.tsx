import { useEffect, useState } from 'react';
import { ArrowClockwise, Clock, Database } from '@phosphor-icons/react';
import type { QueueHealth as Queue, QueueHealthResponse, QueueStatus } from '../../api/contracts';
import { pollQueueHealth } from './queue-health-polling';
import './queue-health.css';

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const statusLabels: Record<QueueStatus, string> = {
  unavailable: 'Unavailable', stale: 'Stale sample', paused: 'Discovery paused', idle: 'Idle',
  scheduled: 'Waiting for scheduled work', processing: 'Processing', 'progress-observed': 'Progress observed', waiting: 'Waiting for a worker', 'possibly-stalled': 'Possibly stalled',
};

function age(timestamp: string | null, now: number) {
  if (!timestamp) return 'Not yet recorded';
  const seconds = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function timestamp(value: string) { return new Date(value).toLocaleString(); }

function History({ queue, now }: { queue: Queue; now: number }) {
  const history = queue.history;
  if (history.length < 2) return <p className="qh-muted">{history.length ? 'Collecting a second sample…' : 'No recent history. Start a worker with queue-stat collection enabled.'}</p>;
  const start = Date.parse(history[0]!.capturedAt);
  const end = Date.parse(history.at(-1)!.capturedAt);
  const peak = Math.max(...history.map(point => point.ready));
  const max = Math.max(1, peak);
  // Split around collection gaps instead of drawing invented continuity through downtime.
  const segments: string[][] = [[]];
  history.forEach((point, i) => {
    if (i && Date.parse(point.capturedAt) - Date.parse(history[i - 1]!.capturedAt) > 30_000) segments.push([]);
    segments.at(-1)!.push(`${8 + (Date.parse(point.capturedAt) - start) / Math.max(1, end - start) * 484},${82 - point.ready / max * 70}`);
  });
  return <>
    <svg className="qh-chart" viewBox="0 0 500 96" role="img" aria-label={`${queue.name} ready jobs: ${history[0]!.ready} to ${history.at(-1)!.ready}, peak ${peak}. Last sample ${timestamp(history.at(-1)!.capturedAt)}.`}>
      <line x1="8" y1="82" x2="492" y2="82" className="qh-baseline" />
      {segments.map((points, i) => <polyline key={i} points={points.join(' ')} fill="none" stroke="currentColor" strokeWidth="2" />)}
    </svg>
    <div className="qh-chart-labels"><span>Ready jobs · peak {number.format(peak)}</span><span>Last point {age(history.at(-1)!.capturedAt, now)}</span></div>
  </>;
}

export function QueueHealthContent({ data, error, now }: { data?: QueueHealthResponse; error: boolean; now: number }) {
  const dataOld = data && now - Date.parse(data.observedAt) > data.staleAfterSeconds * 1000;
  const unavailable = error || Boolean(dataOld);
  return <main className="qh-main" id="queue-health-content" tabIndex={-1}>
    <section className="page-heading qh-heading" aria-labelledby="queue-health-title">
      <div><h1 id="queue-health-title">Queue health<span className="title-dot">.</span></h1>
        <p>Watch the work. See what is waiting, and what is getting saved.</p></div>
      <div className="qh-refresh"><ArrowClockwise size={14} aria-hidden="true" /><span>{error ? 'Retrying every 30s' : 'Refreshes every 5s'}<small>{data ? `Read ${age(data.observedAt, now)}` : 'Connecting…'}</small></span></div>
    </section>

    {unavailable && <div className="qh-notice qh-warning" role="alert"><strong>{data ? 'Data is stale' : 'Queue health unavailable'}</strong><span>{data ? 'Showing the last successful read. These values do not confirm current worker activity.' : 'Check PostgreSQL, read permissions, and pg-boss schema version 38. The page retries automatically.'}</span></div>}
    {!data ? !error && <div className="empty-state" role="status"><Database size={28} /><h2>Reading queue health</h2><p>Connecting to the read-only API…</p></div> : <>
      <section className="qh-metrics" aria-label="Crawl progress">
        <div><span>New profiles · last 5 min</span><strong>{number.format(data.progress.newProfiles)}</strong><small>{number.format(data.progress.perMinute)} / min average</small></div>
        <div><span>Last successful save</span><strong className="qh-time" title={data.progress.lastSavedAt ? timestamp(data.progress.lastSavedAt) : undefined}>{age(data.progress.lastSavedAt, now)}</strong><small>Includes updates to existing profiles</small></div>
        <div><span>Profiles stored</span><strong>{number.format(data.progress.totalProfiles)}</strong><small>Counted {age(data.slowObservedAt, now)}</small></div>
      </section>

      {data.discoveryPaused && <div className="qh-notice"><Clock size={18} aria-hidden="true" /><span><strong>Discovery is paused.</strong> Profile work and in-flight requests may continue.</span></div>}

      <section className="qh-panel" aria-labelledby="queues-title">
        <div className="qh-section-heading"><h2 id="queues-title">Queues</h2><span>Shared database counts · not HTTP concurrency</span></div>
        <div className="qh-table-scroll"><table className="qh-table"><thead><tr><th>Queue / sample age</th><th>Status</th><th>Ready</th><th>Deferred</th><th>Active</th><th>Failed retained</th></tr></thead>
          <tbody>{data.queues.map(queue => {
            const stale = unavailable || !queue.capturedAt || now - Date.parse(queue.capturedAt) > data.staleAfterSeconds * 1000;
            const status = queue.counts ? stale ? 'stale' : queue.status : 'unavailable';
            return <tr key={queue.name}><th scope="row"><span className="qh-queue-name">{queue.name}</span><small title={queue.capturedAt ? timestamp(queue.capturedAt) : undefined}>{queue.capturedAt ? `Sample ${age(queue.capturedAt, now)}` : 'No collection timestamp'}</small></th>
              <td><span className={`qh-status qh-status-${status}`}>{statusLabels[status]}</span></td>
              {(['ready', 'deferred', 'active', 'failed'] as const).map(key => <td className="qh-count" key={key}>{queue.counts && queue.capturedAt ? number.format(queue.counts[key]) : '—'}</td>)}
            </tr>;
          })}</tbody></table></div>
        <p className="qh-help">Ready jobs can run now. Deferred jobs wait for a scheduled start or retry. Counts are collected separately from page refreshes; samples over {data.staleAfterSeconds}s old are marked stale.</p>
      </section>

      <section className="qh-details" aria-label="Queue activity and history">{data.queues.map(queue => !queue.counts
        ? <article className="qh-panel" key={queue.name}><div className="qh-section-heading"><h2 className="qh-queue-name">{queue.name}</h2></div><p className="qh-muted">Queue unavailable. No queue row was found.</p></article>
        : <article className="qh-panel" key={queue.name}>
        <div className="qh-section-heading"><h2 className="qh-queue-name">{queue.name}</h2><span>Recent ready backlog</span></div>
        <History queue={queue} now={now} />
        <dl className="qh-facts"><div><dt>Waiting on rate limits</dt><dd>{number.format(queue.rateLimited)} jobs</dd></div>
          <div><dt>Next rate-limit retry</dt><dd>{queue.nextRetryAt ? <time dateTime={queue.nextRetryAt}>{Date.parse(queue.nextRetryAt) > now ? timestamp(queue.nextRetryAt) : 'Due · awaiting next read'}</time> : 'None scheduled'}</dd></div>
          <div><dt>Oldest active start</dt><dd title={queue.oldestActiveAt ? timestamp(queue.oldestActiveAt) : undefined}>{queue.oldestActiveAt ? age(queue.oldestActiveAt, now) : 'No active jobs'}</dd></div>
          <div><dt>Last {queue.name === 'profile' ? 'profile save' : 'durable completion'}</dt><dd>{age(queue.lastCompletedAt, now)}</dd></div></dl>
        {queue.overdueActive > 0 && <p className="qh-warning-text">Investigate {number.format(queue.overdueActive)} job(s) past their expiration plus 30s. Active does not always mean an HTTP request is running.</p>}
        {queue.status === 'possibly-stalled' && !unavailable && queue.capturedAt && now - Date.parse(queue.capturedAt) <= data.staleAfterSeconds * 1000 && <p className="qh-warning-text">Runnable backlog was observed without active work or recent completions for two minutes. A stopped or blocked worker is possible; this is not a process heartbeat.</p>}
        <p className="qh-help">Rate limits delay individual jobs. Other work continues. History refreshed {age(data.slowObservedAt, now)}.</p>
      </article>)}</section>

      <section className="qh-panel" aria-labelledby="failures-title"><div className="qh-section-heading"><h2 id="failures-title">Latest durable failures</h2><span>Up to 10 · retained until replay</span></div>
        {data.failures.length ? <div className="qh-table-scroll"><table className="qh-table"><thead><tr><th>Queue / job</th><th>Error code</th><th>Stage</th><th>Attempts</th><th>Recorded</th></tr></thead>
          <tbody>{data.failures.map(failure => <tr key={failure.jobId}><th scope="row"><span className="qh-queue-name">{failure.queue}</span><small className="qh-job-id" title={failure.jobId}>{failure.jobId}</small></th><td><code>{failure.code}</code></td><td>{failure.stage}</td><td>{failure.attempts}</td><td title={timestamp(failure.failedAt)}>{age(failure.failedAt, now)}</td></tr>)}</tbody></table></div>
          : <p className="qh-muted">No durable failures recorded.</p>}
        <p className="qh-help">Old failures are inspection history, not a current error rate. Queue completions can include deferrals; profiles saved are the progress signal. Replay stays in the Discovery CLI.</p>
      </section>
    </>}
  </main>;
}

export function QueueHealth() {
  const [data, setData] = useState<QueueHealthResponse>();
  const [error, setError] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => pollQueueHealth(sample => { setData(sample); setError(false); setNow(Date.now()); }, () => setError(true)), []);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 1000);
    return () => clearInterval(timer);
  }, []);
  return <QueueHealthContent data={data} error={error} now={now} />;
}
