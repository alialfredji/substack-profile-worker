// Isolated review prototype. Not imported by the production frontend.
import React, { useEffect, useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { EnvelopeSimple } from '@phosphor-icons/react/dist/csr/EnvelopeSimple';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Sun } from '@phosphor-icons/react/dist/csr/Sun';
import { Moon } from '@phosphor-icons/react/dist/csr/Moon';
import { Desktop } from '@phosphor-icons/react/dist/csr/Desktop';
import { DeviceMobile } from '@phosphor-icons/react/dist/csr/DeviceMobile';
import { StackSimple } from '@phosphor-icons/react/dist/csr/StackSimple';
import '@fontsource-variable/geist';
import type { ProfileCard, ProfilePublication } from '../../../api/contracts';
import { messageUrl } from '../../../frontend/src/profile-actions';
import aliPhoto from './assets/ali.webp';
import modernBuilderLogo from './assets/modern-builder.webp';
import lettersLogo from './assets/letters.png';
import './preview.css';

type Direction = 'balanced' | 'compact' | 'publication';
type Example = 'stored' | 'multiple' | 'missing' | 'long' | 'hidden' | 'loading' | 'error' | 'empty';
const params = new URLSearchParams(location.search);
const directions: Record<Direction, { label: string; title: string; description: string; advantage: string; cost: string; dials: string }> = {
  balanced: { label: 'A. Balanced', title: 'A person first. A clear next step.', description: 'A stronger identity, readable bio, quiet audience numbers, and a dependable action row.', advantage: 'Best all-round choice for the existing two-column directory.', cost: 'Uses more vertical space than a scan-first row.', dials: '5 / 3 / 5' },
  compact: { label: 'B. Compact', title: 'More people in less space.', description: 'An aligned desktop row brings identity, audience, and actions into a single scanning rhythm.', advantage: 'Best for comparing many profiles and starting conversations.', cost: 'The full bio and publication descriptions need a deliberate expansion.', dials: '4 / 3 / 7' },
  publication: { label: 'C. Publication', title: 'The writer, the audience, the writing.', description: 'Audience up front. Full-width publication text. Read more when you need it, and copy either link without leaving.', advantage: 'The selected direction: enough context to choose a writer or publication without opening a new page.', cost: 'Three-line previews keep cards compact; longer descriptions require one click to expand.', dials: '6 / 3 / 4' },
};

// Public, stored snapshots read from the local API on 2026-08-31. Not live counts.
const ali: ProfileCard = {
  id: '86433889', username: 'alialfredji', name: 'Ali Alfredji',
  description: 'Software Engineer & Product Builder. 10+ years in tech. I share simple, practical field notes on how anyone can use AI, agents, and better workflows to turn ideas into products.',
  subscriberCount: '221', followerCount: '328', subscriberCountVisibility: 'unknown',
  avatarUrl: aliPhoto,
  profileUrl: 'https://substack.com/@alialfredji', updatedAt: '2026-08-30T21:22:07.577Z',
  publications: [{ name: 'Modern Builder', url: 'https://alialf.substack.com/', imageUrl: modernBuilderLogo, heroText: 'Practical field notes on building software, products, and workflows with AI. Future proof yourself to be relevant.' }],
};
const heather: ProfileCard = {
  id: '4875576', username: 'heathercoxrichardson', name: 'Heather Cox Richardson',
  description: "I'm a history professor interested in the contrast between image and reality in American politics. I believe in American democracy, despite its frequent failures.",
  subscriberCount: '2900000', followerCount: '3488345', subscriberCountVisibility: 'unknown',
  avatarUrl: null, // Stored photo URL returns HTTP 403; intentionally exercise initials fallback.
  profileUrl: 'https://substack.com/@heathercoxrichardson', updatedAt: '2026-08-31T13:59:13.454Z',
  publications: [{ name: 'Letters from an American', url: 'https://heathercoxrichardson.substack.com/', imageUrl: lettersLogo, heroText: "A newsletter about the history behind today's politics." }],
};
function examples(example: Example): ProfileCard[] {
  if (example === 'multiple') return [{ ...ali, publications: [...ali.publications, { name: 'Second publication (test fixture)', url: 'https://example.invalid/', imageUrl: null, heroText: 'A second publication used only to test the chooser. It does not belong to this author.' }] }, heather];
  if (example === 'missing') return [{ ...ali, avatarUrl: null, description: null, subscriberCount: null, followerCount: null, publications: [] }, heather];
  if (example === 'hidden') return [{ ...ali, subscriberCount: '0', subscriberCountVisibility: 'hidden' }, { ...heather, subscriberCount: '0', subscriberCountVisibility: 'public' }];
  if (example === 'long') return [{ ...ali, name: 'Alexandra Lindström-Christiansen (test fixture)', username: 'alexandra-lindstrom-christiansen-test', description: `${ali.description}\n\nThis extra paragraph is a layout test, not the author's biography. It checks that longer text stays readable without pushing the actions out of the card or hiding essential information.`, publications: [{ ...ali.publications[0]!, name: 'Modern Builder: software, products, and practical AI workflows (test fixture)', heroText: `${ali.publications[0]!.heroText}\n\nThis extra publication description is a layout test. It should use the full panel width, start with a three-line preview, and expand here without opening a dialog or visiting another page.` }] }, heather];
  return [ali, heather];
}

function Avatar({ url, name, square = false }: { url: string | null; name: string; square?: boolean }) {
  const [failed, setFailed] = useState(false);
  return <span className={`avatar ${square ? 'square' : ''}`} aria-hidden="true">
    <span>{name.split(/\s+/).slice(0, 2).map(s => s[0]).join('')}</span>
    {url && !failed && <img src={url} alt="" width="56" height="56" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />}
  </span>;
}

function External({ href, children, className = '', title }: { href: string; children: React.ReactNode; className?: string; title?: string }) {
  // The only synthetic destination is deliberately inert and labelled.
  return href.includes('example.invalid')
    ? <span className={className} title="Test fixture only; no external destination">{children}<span className="sr-only"> (test fixture, no destination)</span></span>
    : <a className={className} href={href} target="_blank" rel="noopener noreferrer" title={title}>{children}<span className="sr-only"> (opens in a new tab)</span></a>;
}

function Audience({ profile }: { profile: ProfileCard }) {
  const format = (value: string | null) => value === null ? 'Unavailable' : new Intl.NumberFormat('en-US').format(BigInt(value));
  return <dl className="audience">
    <div><dt>subscribers</dt><dd>{format(profile.subscriberCount)}</dd></div>
    <div><dt>followers</dt><dd>{format(profile.followerCount)}</dd></div>
  </dl>;
}

function CopyLink({ url, label }: { url: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const fallback = useRef<HTMLInputElement>(null);
  const helpId = useId();
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => { if (state === 'failed') { fallback.current?.focus(); fallback.current?.select(); } }, [state]);
  async function copy() {
    clearTimeout(timer.current);
    setState('copying');
    try {
      await navigator.clipboard.writeText(url);
      setState('copied');
      timer.current = setTimeout(() => setState('idle'), 2000);
    } catch { setState('failed'); }
  }
  return <span className="copy-control compact-copy">
    <button type="button" className="icon-button" aria-label={`Copy ${label} link`} title={`Copy ${label} link`} disabled={state === 'copying' || url.includes('example.invalid')} onClick={copy}>
      {state === 'copied' ? <Check size={18} /> : <Copy size={18} />}
    </button>
    <span className="sr-only" role="status">{state === 'copied' ? `${label} link copied` : ''}</span>
    {state === 'failed' && <span className="copy-fallback"><span id={helpId}>Copy blocked. Select and copy this link:</span><input ref={fallback} aria-label={`${label} link`} aria-describedby={helpId} value={url} readOnly /></span>}
  </span>;
}

function ExpandableText({ text, label }: { text: string; label: string }) {
  const id = useId();
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = paragraph.current;
    if (!element) return;
    const measure = () => setOverflows(element.scrollHeight > parseFloat(getComputedStyle(element).lineHeight) * 3 + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [text]);
  return <div className="expandable-text">
    <p id={id} ref={paragraph} className={expanded ? 'expanded-copy' : 'clamped-copy'}>{text}</p>
    {overflows && <div className="reading-actions">
      <button type="button" className="read-more" aria-expanded={expanded} aria-controls={id} aria-label={`${expanded ? 'Read less' : 'Read more'}: ${label}`} onClick={() => setExpanded(!expanded)}>{expanded ? 'Read less' : 'Read more'}<CaretDown size={12} /></button>
    </div>}
  </div>;
}

function Publication({ publication, featured = false }: { publication: ProfilePublication; featured?: boolean }) {
  return <section className={featured ? 'publication-feature' : 'publication-tag'} aria-label={publication.name}>
    <div className="publication-heading">
      {featured && <Avatar url={publication.imageUrl} name={publication.name} square />}
      <External href={publication.url} className="publication-name"><span className="truncate-name">{publication.name}</span></External>
      <div className="identity-actions publication-header-actions">
        <CopyLink url={publication.url} label={publication.name} />
        <External href={publication.url} className="icon-button" title={`Open ${publication.name}`}><ArrowSquareOut size={20} /><span className="sr-only">Open {publication.name}</span></External>
      </div>
    </div>
    <ExpandableText text={publication.heroText ?? 'No publication description available.'} label={`${publication.name} description`} />
  </section>;
}

function Actions({ profile, direction }: { profile: ProfileCard; direction: Direction }) {
  const message = messageUrl(profile.id, profile.name);
  const chooser = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => { if (chooser.current && !chooser.current.contains(event.target as Node)) chooser.current.open = false; };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, []);
  const subscribe = (publication: ProfilePublication) => <External href={new URL('/subscribe', publication.url).href} className={`button ${direction === 'compact' ? '' : 'primary'}`}><EnvelopeSimple size={17} />Subscribe</External>;
  return <div className="actions">
    <External href={message ?? profile.profileUrl} className={`button ${direction === 'compact' || profile.publications.length === 0 ? 'primary' : ''}`} title={message ? 'Opens a Substack conversation. Nothing is sent automatically.' : 'Open the profile to message this person on Substack.'}><ChatCircle size={18} />Message</External>
    {profile.publications.length === 1 && subscribe(profile.publications[0]!)}
    {profile.publications.length > 1 && <details className="chooser" ref={chooser} onKeyDown={event => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); } }}>
      <summary className={`button ${direction === 'compact' ? '' : 'primary'}`}><EnvelopeSimple size={17} />Subscribe<CaretDown size={14} /></summary>
      <div className="choices"><span className="choice-label">Choose a publication</span>{profile.publications.map(publication => <External key={publication.url} href={new URL('/subscribe', publication.url).href} className="choice"><span className="truncate-name">{publication.name}</span><ArrowSquareOut size={16} /></External>)}</div>
    </details>}
  </div>;
}

function Profile({ profile, direction }: { profile: ProfileCard; direction: Direction }) {
  const bio = profile.description ?? 'This profile has no bio yet.';
  return <article className={`profile ${direction}`}>
    <header className="identity">
      <Avatar url={profile.avatarUrl} name={profile.name} />
      <div className="identity-text"><h2><External href={profile.profileUrl} className="profile-name">{profile.name}</External></h2><span>@{profile.username}</span></div>
      <div className="identity-actions"><CopyLink url={profile.profileUrl} label={`${profile.name}'s profile`} /><External href={profile.profileUrl} className="icon-button open-profile" title={`Open ${profile.name}'s profile`}><ArrowSquareOut size={20} /><span className="sr-only">View profile for {profile.name}</span></External></div>
    </header>
    {direction === 'publication' && <Audience profile={profile} />}
    <div className="bio"><ExpandableText text={bio} label={`${profile.name}'s bio`} /></div>
    <div className="publications" aria-label="Publications">
      {profile.publications.map(publication => <Publication key={publication.url} publication={publication} featured={direction === 'publication'} />)}
      {direction === 'publication' && profile.publications.length === 0 && <p className="no-publication">No authored publication is stored for this profile.</p>}
    </div>
    {direction !== 'publication' && <Audience profile={profile} />}
    <Actions profile={profile} direction={direction} />
  </article>;
}

function Cards({ direction, example, mobile = false }: { direction: Direction; example: Example; mobile?: boolean }) {
  const [retry, setRetry] = useState(false);
  useEffect(() => setRetry(false), [example]);
  const selected = retry ? 'stored' : example;
  if (selected === 'empty' || selected === 'error') return <div className="result-state" role={selected === 'error' ? 'alert' : 'status'}>
    <StackSimple size={30} /><h2>{selected === 'error' ? 'Profiles could not load' : 'No profiles match'}</h2>
    <p>{selected === 'error' ? 'Your filters are kept. Try loading the profiles again.' : 'Try a broader search or remove the subscriber limits.'}</p>
    <button className="button primary" onClick={() => setRetry(true)}>{selected === 'error' ? 'Try again' : 'Clear filters'}</button>
    <small>Preview: this restores the stored examples.</small>
  </div>;
  if (selected === 'loading') return <div className={`card-grid ${direction}`} role="status" aria-label="Loading profiles">{Array.from({ length: mobile ? 1 : 2 }, (_, i) => <div key={i} className={`skeleton ${direction}`}><div className="skeleton-head"><div /><span /></div><p /><p /><div className="skeleton-actions"><span /><span /></div></div>)}</div>;
  return <div className={`card-grid ${direction}`}>{examples(selected).slice(0, mobile ? 1 : 2).map(profile => <Profile key={`${profile.id}-${selected}`} profile={profile} direction={direction} />)}</div>;
}

function App() {
  const [direction, setDirection] = useState<Direction>((params.get('direction') as Direction) in directions ? params.get('direction') as Direction : 'publication');
  const [example, setExample] = useState<Example>('stored');
  const [dark, setDark] = useState(matchMedia('(prefers-color-scheme: dark)').matches);
  const standalone = params.has('standalone');
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; }, [dark]);
  const current = directions[direction];
  const changeDirection = (next: Direction) => { setDirection(next); const url = new URL(location.href); url.searchParams.set('direction', next); history.replaceState(null, '', url); };
  return <>
    <header className="review-header"><span className="brand"><StackSimple weight="fill" size={24} />Directory <span>/</span> Design review</span><button className="button theme-toggle" onClick={() => setDark(!dark)} aria-label={`Switch to ${dark ? 'light' : 'dark'} mode`}>{dark ? <Sun size={18} /> : <Moon size={18} />}<span>{dark ? 'Light' : 'Dark'} mode</span></button></header>
    <main>
      <div className="intro"><h1>Profile cards, refined.</h1><p>Publication-led browsing, with the details one click away.</p></div>
      <nav className="direction-tabs" aria-label="Design options">{(Object.keys(directions) as Direction[]).map(key => <button key={key} aria-pressed={direction === key} onClick={() => changeDirection(key)}>{directions[key].label}{key === 'publication' && <span className="recommended">Selected direction</span>}</button>)}</nav>
      <section className="direction-heading"><h2>{current.title}</h2><p>{current.description}</p></section>
      <div className="review-controls"><label htmlFor="example">Show example</label><select id="example" value={example} onChange={event => setExample(event.target.value as Example)}>
        <option value="stored">Stored profiles</option><option value="multiple">Multiple publications (test)</option><option value="missing">Missing data (test)</option><option value="long">Long content (test)</option><option value="hidden">Zero / hidden counts (test)</option><option value="loading">Loading</option><option value="error">Load error</option><option value="empty">No results</option>
      </select><span>{example === 'stored' ? 'Stored snapshots, not live counts.' : 'Synthetic state for layout review.'}</span><a href={`?direction=${direction}&standalone=1`} target="_blank" rel="noopener noreferrer" className="responsive-link">Open responsive view<ArrowSquareOut size={15} /></a></div>
      {standalone ? <div className="standalone-cards"><Cards direction={direction} example={example} /></div> : <div className="comparison">
        <section className="desktop-preview"><h3><Desktop size={18} />Desktop<span>{direction === 'compact' ? 'Full-width rows' : 'Two-column results'}</span></h3><div className="preview-surface"><Cards direction={direction} example={example} /></div></section>
        <section className="mobile-preview"><h3><DeviceMobile size={18} />Mobile<span>360px card viewport</span></h3><div className="mobile-surface"><div className="mobile-chrome">Profiles<span>1 of 2</span></div><Cards direction={direction} example={example} mobile /></div></section>
      </div>}
      <section className="decision-notes"><div><h3>Choose this for</h3><p>{current.advantage}</p></div><div><h3>The tradeoff</h3><p>{current.cost}</p></div><div><h3>On mobile</h3><p>{direction === 'compact' ? 'The row stacks into one card. Text expands inline and link actions stay independent.' : direction === 'publication' ? 'Counts stay below the identity. Publication text uses the full width, with copy/open icons in its header.' : 'One column, three-line previews, and independent link actions. No hover required.'}</p></div></section>
      <section className="action-guide"><h2>Every action, accounted for.</h2><p>Try copying a link, expanding long text, and choosing a publication. External links open Substack; no message or subscription is completed here.</p><div className="action-table"><table><thead><tr><th scope="col">Action</th><th scope="col">Where it lives</th><th scope="col">What happens</th></tr></thead><tbody>
        <tr><th scope="row">View profile</th><td>Name or top-right arrow</td><td>Opens the person's profile in a new tab. The rest of the card is selectable text.</td></tr>
        <tr><th scope="row">Message</th><td>{direction === 'compact' ? 'Primary desktop action; bottom row on mobile' : 'Bottom action row'}</td><td>Opens the current message URL, or falls back to the profile if the recipient link cannot be formed.</td></tr>
        <tr><th scope="row">Subscribe</th><td>{direction === 'compact' ? 'Secondary action beside Message' : 'Primary action in the bottom row'}</td><td>One publication: opens signup. Several: opens a named chooser. None: hidden.</td></tr>
        <tr><th scope="row">Copy profile link</th><td>Copy icon beside the profile arrow</td><td>Copies the profile URL and confirms success. If clipboard access is blocked, an inline field lets you copy it manually.</td></tr>
        <tr><th scope="row">Open publication</th><td>Publication title or top-right arrow</td><td>Opens that publication, separately from the profile.</td></tr>
        <tr><th scope="row">Copy publication link</th><td>Copy icon beside the publication arrow</td><td>Copies this publication's URL, not the profile or signup link.</td></tr>
        <tr><th scope="row">Read more / less</th><td>Below a bio or publication description</td><td>Three lines by default. Only overflowing text gets an expansion control. Full text opens inline; no info buttons or popups.</td></tr>
      </tbody></table></div></section>
      <footer className="review-footer"><span>Review prototype. Production frontend unchanged.</span><span>Geist + native CSS + Phosphor. Dials: {current.dials}.</span></footer>
    </main>
  </>;
}
createRoot(document.getElementById('root')!).render(<App />);
