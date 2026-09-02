import { useEffect, useId, useRef, useState } from 'react';
import { ArrowSquareOut, CaretDown, Check, Copy } from '@phosphor-icons/react';

function CopyLink({ url, label }: { url: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const fallback = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const operation = useRef(0);
  const helpId = useId();

  useEffect(() => () => {
    operation.current += 1;
    clearTimeout(timer.current);
  }, []);
  useEffect(() => {
    if (state === 'failed') {
      fallback.current?.focus();
      fallback.current?.select();
    }
  }, [state]);

  async function copy() {
    clearTimeout(timer.current);
    const current = ++operation.current;
    setState('copying');
    try {
      await navigator.clipboard.writeText(url);
      if (operation.current !== current) return;
      setState('copied');
      timer.current = setTimeout(() => setState('idle'), 2000);
    } catch {
      if (operation.current === current) setState('failed');
    }
  }

  return <span className="profile-copy-control">
    <button type="button" className="profile-icon-action" aria-label={`Copy ${label} link`}
      title={`Copy ${label} link`} disabled={state === 'copying'} onClick={copy}>
      {state === 'copied' ? <Check size={18} aria-hidden="true" /> : <Copy size={18} aria-hidden="true" />}
    </button>
    <span className="sr-only" role="status">{state === 'copied' ? `${label} link copied` : ''}</span>
    {state === 'failed' && <span className="copy-fallback">
      <span id={helpId}>Copy blocked. Select and copy this link:</span>
      <input ref={fallback} aria-label={`${label} link`} aria-describedby={helpId} value={url} readOnly />
    </span>}
  </span>;
}

export function ProfileLinkActions({ url, label }: { url: string; label: string }) {
  return <div className="profile-link-actions">
    <CopyLink key={url} url={url} label={label} />
    <a className="profile-icon-action" href={url} target="_blank" rel="noopener noreferrer"
      aria-label={`Open ${label} (opens in a new tab)`} title={`Open ${label}`}>
      <ArrowSquareOut size={19} aria-hidden="true" />
    </a>
  </div>;
}

export function ExpandableText({ text, label, missing = false }: { text: string; label: string; missing?: boolean }) {
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const id = useId();

  useEffect(() => {
    setExpanded(false);
    const element = paragraph.current;
    if (!element) return;
    let active = true;
    const measure = () => {
      if (!active) return;
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setOverflows(element.scrollHeight > lineHeight * 3 + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    document.fonts?.ready.then(measure);
    document.fonts?.addEventListener('loadingdone', measure);
    measure();
    return () => {
      active = false;
      observer.disconnect();
      document.fonts?.removeEventListener('loadingdone', measure);
    };
  }, [text]);

  return <div className={`expandable-text${missing ? ' missing' : ''}`}>
    <p id={id} ref={paragraph} className={expanded ? undefined : 'clamped-copy'}>{text}</p>
    {overflows && <button type="button" className="read-more" aria-expanded={expanded} aria-controls={id}
      aria-label={`${expanded ? 'Read less' : 'Read more'} about ${label}`} onClick={() => setExpanded(current => !current)}>
      {expanded ? 'Read less' : 'Read more'}<CaretDown size={12} aria-hidden="true" />
    </button>}
  </div>;
}
