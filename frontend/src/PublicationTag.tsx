import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowSquareOut, Info } from '@phosphor-icons/react';
import type { ProfilePublication } from '../../api/contracts';

export function PublicationTag({ publication }: { publication: ProfilePublication }) {
  const id = useId();
  const tag = useRef<HTMLSpanElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [position, setPosition] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number }>();
  const [imageFailed, setImageFailed] = useState(false);

  function cancelClose() { clearTimeout(timer.current); }
  function close() { cancelClose(); setPosition(undefined); }
  function show() {
    cancelClose();
    const bounds = tag.current?.getBoundingClientRect();
    if (!bounds) return;
    const left = Math.max(16, Math.min(bounds.left, window.innerWidth - 316));
    const above = bounds.top - 24;
    const below = window.innerHeight - bounds.bottom - 24;
    setPosition(below < 300 && above > below
      ? { left, bottom: Math.max(16, window.innerHeight - bounds.top + 8), maxHeight: Math.max(40, Math.min(300, above)) }
      : { left, top: Math.max(16, bounds.bottom + 8), maxHeight: Math.max(40, Math.min(300, below)) });
  }
  function scheduleClose() {
    cancelClose();
    timer.current = setTimeout(() => setPosition(undefined), 160);
  }

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!position) return;
    const dismiss = (event: KeyboardEvent) => { if (event.key === 'Escape') setPosition(undefined); };
    const outside = (event: PointerEvent) => {
      if (!tag.current?.contains(event.target as Node) && !preview.current?.contains(event.target as Node)) setPosition(undefined);
    };
    const resize = () => setPosition(undefined);
    const scroll = (event: Event) => {
      if (!preview.current?.contains(event.target as Node)) setPosition(undefined);
    };
    document.addEventListener('keydown', dismiss);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', resize);
    };
  }, [position]);

  return <>
    <span className="publication-tag" ref={tag} onPointerEnter={event => { if (event.pointerType === 'mouse') show(); }} onPointerLeave={event => { if (event.pointerType === 'mouse') scheduleClose(); }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
      <a href={publication.url} target="_blank" rel="noopener noreferrer" onFocus={show}
        aria-describedby={position ? id : undefined} aria-label={`${publication.name} (opens in a new tab)`}>
        <span>{publication.name}</span><ArrowSquareOut size={12} aria-hidden="true" />
      </a>
      <button type="button" aria-label={`Preview ${publication.name}`} aria-expanded={Boolean(position)}
        aria-controls={position ? id : undefined} onClick={() => position ? close() : show()}>
        <Info size={14} aria-hidden="true" />
      </button>
    </span>
    {position && createPortal(<div id={id} ref={preview} role="tooltip" className="publication-preview" style={position}
      onMouseEnter={cancelClose} onMouseLeave={scheduleClose}>
      <div className="publication-preview-heading">
        <div className="publication-logo" aria-hidden="true">
          {publication.imageUrl && !imageFailed
            ? <img src={publication.imageUrl} alt="" width={48} height={48} decoding="async" referrerPolicy="no-referrer" onError={() => setImageFailed(true)} />
            : <span>{publication.name.slice(0, 1).toUpperCase()}</span>}
        </div>
        <div><strong>{publication.name}</strong><span>{new URL(publication.url).hostname}</span></div>
      </div>
      <p>{publication.heroText ?? 'This publication has no description yet.'}</p>
    </div>, document.body)}
  </>;
}
