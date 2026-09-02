import { useState } from 'react';
import type { ProfileCard } from '../../api/contracts';
import { PublicationTag } from './PublicationTag';
import { ProfileActions } from './ProfileActions';
import { ExpandableText, ProfileLinkActions } from './ProfileCardContent';

const number = new Intl.NumberFormat('en-US');

function count(value: string | null) {
  return value === null ? 'Unavailable' : number.format(BigInt(value));
}

export function ProfileCardSkeleton() {
  return <div className="skeleton-card">
    <div className="skeleton-head"><div className="skeleton-avatar" /><div className="skeleton-name" /></div>
    <div className="skeleton-audience"><span /><span /></div>
    <div className="skeleton-line" /><div className="skeleton-line" /><div className="skeleton-line short" />
    <div className="skeleton-publication">
      <div className="skeleton-head"><div className="skeleton-avatar" /><div className="skeleton-name" /></div>
      <div className="skeleton-line" /><div className="skeleton-line short" />
    </div>
    <div className="skeleton-actions"><div className="skeleton-foot" /><div className="skeleton-foot" /></div>
  </div>;
}

export function ProfileCardView({ profile }: { profile: ProfileCard }) {
  const [image, setImage] = useState<{ url: string | null; state: 'loading' | 'loaded' | 'failed' }>({ url: profile.avatarUrl, state: 'loading' });
  const imageState = image.url === profile.avatarUrl ? image.state : 'loading';
  const hasImage = Boolean(profile.avatarUrl) && imageState !== 'failed';
  const initials = profile.name.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  const bio = profile.description ?? 'This profile has no bio yet.';

  return <article className="profile-card">
    <header className="card-top">
      <div className={`avatar${hasImage && imageState === 'loading' ? ' avatar-loading' : ''}`} aria-hidden="true">
        {(!hasImage || imageState !== 'loaded') && <span>{initials}</span>}
        {hasImage && <img src={profile.avatarUrl!} alt="" loading="lazy" decoding="async" width={50} height={50}
          className={imageState === 'loaded' ? 'loaded' : ''} referrerPolicy="no-referrer"
          onLoad={() => setImage({ url: profile.avatarUrl, state: 'loaded' })}
          onError={() => setImage({ url: profile.avatarUrl, state: 'failed' })} />}
      </div>
      <div className="identity">
        <h2><a className="profile-name" href={profile.profileUrl} target="_blank" rel="noopener noreferrer"
          aria-label={`${profile.name} (opens in a new tab)`}>{profile.name}</a></h2>
        <span>@{profile.username}</span>
      </div>
      <ProfileLinkActions url={profile.profileUrl} label={`${profile.name} profile`} />
    </header>
    <dl className="audience-counts">
      <div><dt>subscribers</dt><dd>{count(profile.subscriberCount)}</dd></div>
      <div><dt>followers</dt><dd>{count(profile.followerCount)}</dd></div>
    </dl>
    <div className="bio"><ExpandableText text={bio} label={`${profile.name}'s bio`} missing={!profile.description} /></div>
    {profile.publications.length > 0 ? <div className="publication-tags" aria-label="Publications">
      {profile.publications.map(publication => <PublicationTag key={publication.url} publication={publication} />)}
    </div> : <p className="no-publication">No authored publication is stored for this profile.</p>}
    <ProfileActions profile={profile} />
  </article>;
}
