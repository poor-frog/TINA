"use client";
import { useEffect, useRef, useState } from 'react';
import { useOpenEntity } from '../ui-kit/docLinks';

interface Source {
  id: string; kind: 'transcript' | 'document' | 'calculation' | 'meeting_state'; quote: string; segment_id?: string; speaker_name?: string;
  start_ms?: number; path?: string; paragraph?: number;
  meeting_id?: number; meeting_title?: string; meeting_start_time?: string;
}
const clock = (ms?: number) => ms == null ? '' : ms > 1e12 ? new Date(ms).toLocaleTimeString('en-GB')
  : `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

/** Quotes are fetched again while open; saved reply text is never used as source evidence. */
export function VoiceReplySources({ base, requestId }: { base: string; requestId: string }) {
  const [sources, setSources] = useState<Source[]>([]);
  const [status, setStatus] = useState('Verifying sources…');
  const openDoc = useOpenEntity();
  const revealed = useRef(false);
  useEffect(() => {
    if (revealed.current || !sources.length) return;
    const id = window.location.hash.slice(1);
    if (id.startsWith(`voice-source-${requestId}-`)) {
      document.getElementById(id)?.scrollIntoView({ block: 'center' });
      revealed.current = true;
    }
  }, [sources, requestId]);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(`${base}/sources/${encodeURIComponent(requestId)}`, {
          cache: 'no-store', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(7000)]),
        });
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (abort.signal.aborted) return;
        setSources(result.sources);
        setStatus(result.unavailable ? `${result.unavailable} ${result.unavailable === 1 ? 'source has' : 'sources have'} changed, been deleted, or are no longer shared.`
          : result.sources.length ? '' : 'No cited sources were saved for this reply.');
      } catch { if (!abort.signal.aborted) { setSources([]); setStatus('Could not verify sources. Retrying…'); } }
      finally { if (!abort.signal.aborted) timer = setTimeout(refresh, 5000); }
    }
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [base, requestId]);
  function reveal(segment: string) {
    const node = Array.from(document.querySelectorAll<HTMLElement>('[data-transcript-segments]'))
      .find(el => el.getClientRects().length && (JSON.parse(el.dataset.transcriptSegments || '[]') as string[]).includes(segment));
    if (node) { node.scrollIntoView({ block: 'center', behavior: 'smooth' }); node.focus({ preventScroll: true }); }
    else setStatus('The original transcript line may not be loaded yet; you can review the excerpt below.');
  }
  return <div aria-label="Reply sources" style={{ display: 'grid', gap: 8, marginTop: 10, fontSize: 12 }}>
    {status && <p role="status" style={{ margin: 0, color: 'var(--t3)' }}>{status}</p>}
    {sources.map((source,index) => <div key={source.id} id={`voice-source-${requestId}-${source.id}`}
      style={{ borderLeft: '2px solid var(--accent)', padding: '4px 10px', minWidth: 0, overflowWrap: 'anywhere' }}>
      <div style={{color:'var(--t3)'}}>Source {index+1}</div>
      <div style={{ color: 'var(--t2)' }}>{source.kind === 'calculation' ? 'Verified calculation'
        : source.kind === 'meeting_state' ? (source.speaker_name ? `Live meeting state (${source.speaker_name}${source.start_ms != null ? `, ${clock(source.start_ms)}` : ''})` : 'Live meeting state')
        : source.kind === 'transcript'
        ? `${source.speaker_name || 'Speaker'} (${clock(source.start_ms)})`
        : `${source.path}, paragraph ${(source.paragraph ?? 0) + 1}`}</div>
      {source.meeting_id&&<div style={{color:'var(--t3)'}}>{source.meeting_title||`Meeting ${source.meeting_id}`}{source.meeting_start_time?`, ${source.meeting_start_time}`:''}</div>}
      <blockquote style={{ margin: '5px 0', whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{source.quote}</blockquote>
      {source.kind==='transcript'&&source.meeting_id&&String(source.meeting_id)!==/\/meetings\/(\d+)\//.exec(base)?.[1]
        ? <a href={`/meetings/${source.meeting_id}`} style={{color:'var(--accent)'}}>Open source meeting ↗</a>
        : (source.kind === 'document' || (source.kind === 'transcript' || source.kind === 'meeting_state') && source.segment_id) && <button type="button" onClick={() => source.kind === 'document' ? openDoc({ path: source.path! }) : reveal(source.segment_id!)}
        style={{ border: 0, padding: '3px 0', background: 'transparent', color: 'var(--accent)', cursor: 'pointer', font: 'inherit' }}>
        {source.kind === 'document' ? 'Open source document ↗' : 'View in transcript ↑'}
      </button>}
    </div>)}
  </div>;
}
