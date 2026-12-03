import { type ReactNode, useState } from 'react';
import type { Campaign, Counts } from './api';
import { type Attention, SEGMENTS, STATUS_TEXT, ago, n, splitName } from './format';
import { useNow } from './hooks';

/** Every message of a campaign or language, in one bar: read → delivered → … → rejected. */
export function Band({
  counts,
  channel,
  size = 'row',
}: {
  counts: Counts;
  channel: Campaign['channel'];
  size?: 'row' | 'large' | 'mini';
}) {
  const shown = SEGMENTS.filter((s) => !(s.whatsappOnly && channel !== 'WhatsApp'));
  const whole = shown.reduce((sum, seg) => sum + counts[seg.key], 0);
  const label = shown
    .filter((s) => counts[s.key])
    .map((s) => `${s.label} ${n(counts[s.key])}`)
    .join(', ');
  return (
    <div
      className={size === 'row' ? 'band' : `band ${size}`}
      role="img"
      aria-label={label || 'No messages yet'}
    >
      {whole > 0 &&
        shown.map(
          (s) =>
            counts[s.key] > 0 && (
              <span key={s.key} className={`seg ${s.key}`} style={{ flexGrow: counts[s.key] }} />
            ),
        )}
    </div>
  );
}

export function CampaignName({ name, as: Tag = 'span' }: { name: string; as?: 'span' | 'h1' }) {
  const { short, rest } = splitName(name);
  return (
    <Tag className="name">
      {short}
      {rest && <span className="key-rest">{rest}</span>}
    </Tag>
  );
}

export function StatusText({ status }: { status: Campaign['status'] }) {
  return <span className={`status ${status.toLowerCase()}`}>{STATUS_TEXT[status]}</span>;
}

export function Flags({ items }: { items: Attention[] }) {
  if (!items.length) return null;
  return (
    <ul className="flags">
      {items.map((a) => (
        <li key={a.kind} className={`flag ${a.kind}`}>
          {a.text}
        </li>
      ))}
    </ul>
  );
}

/** How fresh the numbers are, with a manual refresh. */
export function Live({
  updatedAt,
  error,
  onRefresh,
}: {
  updatedAt: number | null;
  error: string;
  onRefresh: () => void;
}) {
  const now = useNow();
  return (
    <div className={error ? 'live failing' : 'live'} role="status" aria-live="polite">
      <span className="live-dot" aria-hidden="true" />
      <span>
        {error ? `${error} Retrying every 5 s.` : updatedAt ? `Updated ${ago(now - updatedAt)}` : 'Loading'}
      </span>
      <button type="button" className="quiet" onClick={onRefresh}>
        Refresh
      </button>
    </div>
  );
}

/** Copies text to the clipboard and says so for 2 seconds. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="quiet copy"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 2000);
        });
      }}
    >
      {done ? 'Copied' : label}
    </button>
  );
}

export function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="section-head">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}
