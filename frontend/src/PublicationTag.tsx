import { useState } from 'react';
import type { ProfilePublication } from '../../api/contracts';
import { ExpandableText, ProfileLinkActions } from './ProfileCardContent';

export function PublicationTag({ publication }: { publication: ProfilePublication }) {
  const [failedImageUrl, setFailedImageUrl] = useState<string>();
  const hasImage = Boolean(publication.imageUrl) && failedImageUrl !== publication.imageUrl;
  return <section className="publication-tag" aria-label={publication.name}>
    <header className="publication-heading">
      <div className="publication-logo" aria-hidden="true">
        {hasImage ? <img src={publication.imageUrl!} alt="" width={34} height={34} loading="lazy" decoding="async"
          referrerPolicy="no-referrer" onError={() => setFailedImageUrl(publication.imageUrl ?? undefined)} />
          : <span>{publication.name.slice(0, 1).toUpperCase()}</span>}
      </div>
      <a className="publication-name" href={publication.url} target="_blank" rel="noopener noreferrer"
        aria-label={`${publication.name} (opens in a new tab)`}>{publication.name}</a>
      <ProfileLinkActions url={publication.url} label={`${publication.name} publication`} />
    </header>
    <ExpandableText text={publication.heroText ?? 'No publication description available.'}
      label={`${publication.name} publication`} missing={!publication.heroText} />
  </section>;
}
