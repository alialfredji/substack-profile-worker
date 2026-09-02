import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowDown, ArrowUp, ArrowLeft, ArrowRight, Database, MagnifyingGlass, SlidersHorizontal, StackSimple, Users, X } from '@phosphor-icons/react';
import type { ProfileQuery, ProfilesResponse } from '../../api/contracts';
import { PAGE_SIZES } from '../../api/contracts';
import { QueueHealth } from './QueueHealth';
import { ProfileCardSkeleton, ProfileCardView } from './ProfileCard';

const number = new Intl.NumberFormat('en-US');

function Pagination({ label, page, data, loading, onChange }: {
  label: string; page: number; data?: ProfilesResponse; loading: boolean; onChange: (page: number) => void;
}) {
  return <nav className="pagination" aria-label={label}>
    <div className="page-controls"><button className="button icon-button" aria-label="Previous page" disabled={loading || !data || page <= 1} onClick={() => onChange(page - 1)}><ArrowLeft size={16} /></button>
      <span className="page-number">Page <strong>{page}</strong> of {data ? Math.max(1, data.totalPages) : '…'}</span>
      <button className="button icon-button" aria-label="Next page" disabled={loading || !data || page >= data.totalPages} onClick={() => onChange(page + 1)}><ArrowRight size={16} /></button></div>
  </nav>;
}

export function App() {
  const [health, setHealth] = useState(() => ['#queue-health', '#queue-health-content'].includes(window.location.hash));
  useEffect(() => {
    const navigate = () => setHealth(['#queue-health', '#queue-health-content'].includes(window.location.hash));
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  useEffect(() => { document.title = `${health ? 'Queue health' : 'Profiles'} / Substack Directory`; }, [health]);
  return <>
    <a className="skip-link" href={health ? '#queue-health-content' : '#profiles'}>Skip to {health ? 'queue health' : 'profiles'}</a>
    <header className="site-header"><div className="header-inner">
      <div className="brand"><StackSimple size={25} weight="fill" aria-hidden="true" /><span>Directory</span><span className="slash">/</span><span className="brand-context">Substack</span></div>
      <nav className="app-nav" aria-label="Main navigation"><a href="#profiles" aria-current={!health ? 'page' : undefined}>Profiles</a><a href="#queue-health" aria-current={health ? 'page' : undefined}>Queue health</a></nav>
    </div></header>
    {health ? <QueueHealth /> : <Profiles />}
  </>;
}

function Profiles() {
  const resultsRef = useRef<HTMLElement>(null);
  const [query, setQuery] = useState<ProfileQuery>({ page: 1, pageSize: 10, order: 'desc' });
  const [minimum, setMinimum] = useState('');
  const [maximum, setMaximum] = useState('');
  const [search, setSearch] = useState('');
  const [validation, setValidation] = useState('');
  const [result, setResult] = useState<{ query: ProfileQuery; data?: ProfilesResponse; error?: string }>();
  const [retry, setRetry] = useState(0);
  const loading = result?.query !== query;
  const data = result?.data;
  const error = !loading ? result?.error : undefined;
  const filtered = Boolean(query.q) || query.minSubscribers !== undefined || query.maxSubscribers !== undefined;

  useEffect(() => {
    const timeout = setTimeout(() => {
      const q = search.trim();
      setQuery(current => (current.q ?? '') === q ? current : {
        ...current, q: q || undefined, page: 1,
        order: q && !current.q ? 'relevance' : !q && current.order === 'relevance' ? 'desc' : current.order,
      });
    }, 250);
    return () => clearTimeout(timeout);
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ page: String(query.page), pageSize: String(query.pageSize), order: query.order });
    if (query.minSubscribers !== undefined) params.set('minSubscribers', String(query.minSubscribers));
    if (query.maxSubscribers !== undefined) params.set('maxSubscribers', String(query.maxSubscribers));
    if (query.q) params.set('q', query.q);
    async function load() {
      try {
        const response = await fetch(`/api/profiles?${params}`, { signal: controller.signal });
        if (!response.ok) throw new Error('Request failed');
        const next: ProfilesResponse = await response.json();
        if (controller.signal.aborted) return;
        if (next.totalPages > 0 && query.page > next.totalPages) {
          setQuery(current => ({ ...current, page: next.totalPages }));
        } else {
          setResult({ query, data: next });
        }
      } catch {
        if (!controller.signal.aborted) setResult({ query, error: 'We couldn’t load the profiles. Check that the API and PostgreSQL are running, then try again.' });
      }
    }
    void load();
    return () => controller.abort();
  }, [query, retry]);

  function applyRange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const min = minimum === '' ? undefined : Number(minimum);
    const max = maximum === '' ? undefined : Number(maximum);
    if ([min, max].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) {
      setValidation('Enter nonnegative whole subscriber counts.');
      return;
    }
    if (min !== undefined && max !== undefined && min > max) {
      setValidation('Minimum subscribers must not exceed maximum subscribers.');
      return;
    }
    setValidation('');
    setQuery({ ...query, page: 1, minSubscribers: min, maxSubscribers: max });
  }

  function clearRange() {
    setMinimum(''); setMaximum(''); setValidation(''); setSearch('');
    setQuery({ page: 1, pageSize: query.pageSize, order: query.order === 'relevance' ? 'desc' : query.order });
  }

  function changePage(page: number) {
    setQuery({ ...query, page });
    resultsRef.current?.focus({ preventScroll: true });
    resultsRef.current?.scrollIntoView({ block: 'start' });
  }

  const first = data && data.total > 0 ? (data.page - 1) * data.pageSize + 1 : 0;
  const last = data ? first + data.profiles.length - 1 : 0;

  return (
    <>
      <main>
        <section className="page-heading" aria-labelledby="page-title">
          <div><h1 id="page-title">Profiles<span className="title-dot">.</span></h1>
            <p>Good writing starts with interesting people.<br className="mobile-break" /> Explore your Substack collection.</p>
          </div>
        </section>

        <section className="filter-panel" aria-label="Profile filters">
          <div className="search-control">
            <div className="search-input-wrap"><MagnifyingGlass size={18} aria-hidden="true" />
              <input id="profile-search" type="search" placeholder="Name, @username, bio, or publication" maxLength={200}
                value={search} onChange={event => setSearch(event.target.value)} aria-label="Search profiles" autoComplete="off" />
              {search && <button type="button" aria-label="Clear search" onClick={() => setSearch('')}><X size={16} aria-hidden="true" /></button>}
            </div>
          </div>
          <div className="filter-heading"><SlidersHorizontal size={17} aria-hidden="true" /><h2>Subscriber range</h2></div>
          <form onSubmit={applyRange} className="filters">
            <div className="range-fields">
              <label>Minimum<input type="number" min="0" max={Number.MAX_SAFE_INTEGER} step="1" inputMode="numeric" placeholder="0" value={minimum} onChange={event => { setMinimum(event.target.value); setValidation(''); }} aria-describedby={validation ? 'range-error' : undefined} aria-invalid={Boolean(validation)} /></label>
              <span className="range-to">to</span>
              <label>Maximum<input type="number" min="0" max={Number.MAX_SAFE_INTEGER} step="1" inputMode="numeric" placeholder="No limit" value={maximum} onChange={event => { setMaximum(event.target.value); setValidation(''); }} aria-describedby={validation ? 'range-error' : undefined} aria-invalid={Boolean(validation)} /></label>
              <button type="submit" className="button primary">Apply filters</button>
            </div>
            <div className="sort-control"><label htmlFor="sort">{query.q ? 'Order results' : 'Order by subscribers'}</label><div className="select-wrap">
              {query.order === 'relevance' ? <MagnifyingGlass size={16} aria-hidden="true" /> : query.order === 'desc' ? <ArrowDown size={16} aria-hidden="true" /> : <ArrowUp size={16} aria-hidden="true" />}
              <select id="sort" value={query.order} onChange={event => setQuery({ ...query, page: 1, order: event.target.value as ProfileQuery['order'] })}>
                {query.q && <option value="relevance">Best match</option>}
                <option value="desc">Highest subscribers</option><option value="asc">Lowest subscribers</option>
              </select>
            </div></div>
          </form>
          {validation && <p id="range-error" className="validation" role="alert">{validation}</p>}
        </section>

        <section ref={resultsRef} id="profiles" className="results" aria-label="Profiles" aria-busy={loading} tabIndex={-1}>
          <div className="results-toolbar">
            <div className="results-info">
              <span className="showing">{loading ? query.q ? 'Searching profiles…' : 'Loading collection…' : data ? data.total > 0 ? <>Showing <strong>{first} to {last}</strong> of {number.format(data.total)}{query.q ? data.total === 1 ? ' match' : ' matches' : ''}</> : 'No profiles to show' : 'Collection unavailable'}</span>
              {filtered && <button className="clear-button" onClick={clearRange}><X size={13} aria-hidden="true" /> Clear filters</button>}
            </div>
            <div className="results-actions">
              <select className="page-size" aria-label="Profiles per page" value={query.pageSize} onChange={event => setQuery({ ...query, page: 1, pageSize: Number(event.target.value) })}>
                {PAGE_SIZES.map(size => <option key={size} value={size}>{size} per page</option>)}
              </select>
              <Pagination label="Profile pagination top" page={query.page} data={data} loading={loading} onChange={changePage} />
            </div>
          </div>
          <p className="sr-only" role="status">{loading ? 'Loading profiles' : error ? 'Could not load profiles' : `${data?.total ?? 0} profiles. Page ${query.page}.`}</p>

          {loading && !data ? <div className="profile-grid" aria-hidden="true">{Array.from({ length: query.pageSize ?? 10 }, (_, i) => <ProfileCardSkeleton key={i} />)}</div>
            : error ? <div className="empty-state" role="alert"><Database size={28} /><h2>Connection interrupted</h2><p>{error}</p><button className="button primary" onClick={() => { setResult(undefined); setRetry(current => current + 1); }}>Try again</button></div>
            : data?.profiles.length ? <div className={`profile-grid${loading ? ' refreshing' : ''}`}>{data.profiles.map(profile => <ProfileCardView key={`${profile.id}:${profile.avatarUrl}`} profile={profile} />)}</div>
            : <div className="empty-state"><Users size={30} /><h2>{filtered ? 'No matching profiles' : 'Your collection starts here'}</h2><p>{filtered ? 'Try fewer keywords or a wider subscriber range.' : 'Run the profile worker to collect your first Substack profiles.'}</p>{filtered && <button className="button" onClick={clearRange}>Clear filters</button>}</div>}

          <Pagination label="Profile pagination bottom" page={query.page} data={data} loading={loading} onChange={changePage} />
        </section>
      </main>
    </>
  );
}
