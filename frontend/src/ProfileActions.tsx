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
  const message = messageUrl(profile.id, profile.name);
  const publication = profile.publications[0];
  return <div className="profile-actions">
    <a className="profile-action" href={message ?? profile.profileUrl} target="_blank" rel="noopener noreferrer"
      title={message ? 'Opens a Substack conversation; nothing is sent automatically' : 'Open this profile and choose Message on Substack'}
      aria-label={message ? `Message ${profile.name} on Substack (opens in a new tab)`
        : `Open ${profile.name}'s profile to message them on Substack (opens in a new tab)`}>
      <ChatCircle size={16} aria-hidden="true" />Message
    </a>
    {profile.publications.length === 1 && publication && <SubscribeLink publication={publication} />}
    {profile.publications.length > 1 && <details className="subscribe-chooser" onKeyDown={event => {
      if (event.key === 'Escape') {
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }
    }}>
      <summary className="profile-action subscribe-action" aria-label={`Choose a publication by ${profile.name} to subscribe to`}>
        <EnvelopeSimple size={16} aria-hidden="true" />Subscribe<CaretDown size={12} aria-hidden="true" />
      </summary>
      <ul className="subscription-options">
        {profile.publications.map(item => <li key={item.url}>
          <a href={new URL('/subscribe', item.url).href} target="_blank" rel="noopener noreferrer"
            aria-label={`Subscribe to ${item.name} on Substack (opens in a new tab)`}>{item.name}</a>
        </li>)}
      </ul>
    </details>}
  </div>;
}
