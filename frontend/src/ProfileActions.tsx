import { useEffect, useRef, useState } from 'react';
import { CaretDown, ChatCircle, EnvelopeSimple } from '@phosphor-icons/react';
import type { ProfileCard, ProfilePublication } from '../../api/contracts';
import { messageUrl } from './profile-actions';

function SubscribeLink({ publication }: { publication: ProfilePublication }) {
  return <a className="profile-action subscribe-action" href={new URL('/subscribe', publication.url).href}
    target="_blank" rel="noopener noreferrer"
    aria-label={`Subscribe to ${publication.name} on Substack (opens in a new tab)`}>
    <EnvelopeSimple size={16} aria-hidden="true" />Subscribe
  </a>;
}

export function ProfileActions({ profile }: { profile: ProfileCard }) {
  const chooser = useRef<HTMLDetailsElement>(null);
  const [placement, setPlacement] = useState({ top: 'auto', bottom: 'calc(100% + 8px)', maxHeight: 300 });
  useEffect(() => {
    if (profile.publications.length < 2) return;
    const dismiss = (event: PointerEvent) => {
      if (chooser.current && !chooser.current.contains(event.target as Node)) chooser.current.open = false;
    };
    const dismissLayout = (event: Event) => {
      if (event.type === 'scroll' && chooser.current?.querySelector('.subscription-options')?.contains(event.target as Node)) return;
      if (chooser.current) chooser.current.open = false;
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('scroll', dismissLayout, true);
    window.addEventListener('resize', dismissLayout);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('scroll', dismissLayout, true);
      window.removeEventListener('resize', dismissLayout);
    };
  }, [profile.publications.length]);
  const message = messageUrl(profile.id, profile.name);
  const publication = profile.publications[0];
  return <div className="profile-actions">
    <a className={`profile-action${profile.publications.length === 0 ? ' primary-action' : ''}`} href={message ?? profile.profileUrl} target="_blank" rel="noopener noreferrer"
      title={message ? 'Opens a Substack conversation; nothing is sent automatically' : 'Open this profile and choose Message on Substack'}
      aria-label={message ? `Message ${profile.name} on Substack (opens in a new tab)`
        : `Open ${profile.name}'s profile to message them on Substack (opens in a new tab)`}>
      <ChatCircle size={16} aria-hidden="true" />Message
    </a>
    {profile.publications.length === 1 && publication && <SubscribeLink publication={publication} />}
    {profile.publications.length > 1 && <details className="subscribe-chooser" ref={chooser} onToggle={event => {
      if (!event.currentTarget.open) return;
      const bounds = event.currentTarget.querySelector('summary')!.getBoundingClientRect();
      const above = Math.max(0, bounds.top - 16);
      const below = Math.max(0, window.innerHeight - bounds.bottom - 16);
      const openAbove = above >= Math.min(300, below);
      setPlacement({
        top: openAbove ? 'auto' : 'calc(100% + 8px)',
        bottom: openAbove ? 'calc(100% + 8px)' : 'auto',
        maxHeight: Math.min(300, openAbove ? above : below),
      });
    }} onKeyDown={event => {
      if (event.key === 'Escape') {
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }
    }}>
      <summary className="profile-action subscribe-action" aria-label={`Choose a publication by ${profile.name} to subscribe to`}>
        <EnvelopeSimple size={16} aria-hidden="true" />Subscribe<CaretDown size={12} aria-hidden="true" />
      </summary>
      <div className="subscription-options" style={placement}><span className="subscription-label">Choose a publication</span><ul>
        {profile.publications.map(item => <li key={item.url}>
          <a href={new URL('/subscribe', item.url).href} target="_blank" rel="noopener noreferrer"
            aria-label={`Subscribe to ${item.name} on Substack (opens in a new tab)`}
            onClick={() => { if (chooser.current) chooser.current.open = false; }}><span>{item.name}</span></a>
        </li>)}
      </ul></div>
    </details>}
  </div>;
}
