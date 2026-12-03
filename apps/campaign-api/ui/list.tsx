import { useMemo, useState } from 'react';
import { type Campaign, type Me, api } from './api';
import {
  attention,
  clock,
  fromInput,
  handed,
  longDay,
  minutesIntoWindow,
  n,
  pct,
  reached,
  shiftDay,
  shortDay,
  splitName,
  toInput,
  todayIst,
} from './format';
import { usePoll, useNow } from './hooks';
import { Band, CampaignName, Flags, Live, StatusText } from './parts';

export const goToDay = (date: string) => {
  location.hash = `/d/${date}`;
};

type Filter = 'all' | 'attention' | 'sending' | 'waiting' | 'stopped' | 'done' | 'rejected';
const FILTERS: { id: Filter; label: string; test: (c: Campaign) => boolean }[] = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'attention', label: 'Needs a look', test: (c) => attention(c).length > 0 },
  { id: 'sending', label: 'Sending', test: (c) => c.status === 'RUNNING' },
  { id: 'waiting', label: 'Waiting for files', test: (c) => c.status === 'WAITING' },
  { id: 'stopped', label: 'Stopped or paused', test: (c) => c.status === 'STOPPED' || c.status === 'PAUSED' },
  { id: 'done', label: 'Finished', test: (c) => c.status === 'DONE' },
  { id: 'rejected', label: 'Rejected', test: (c) => c.status === 'REJECTED' },
];

export function CampaignList({
  date,
  atClose,
  onSignedOut,
}: {
  date: string;
  atClose: Me['account']['at_close'];
  onSignedOut: () => void;
}) {
  const [items, setItems] = useState<Campaign[] | null>(null);
  const [more, setMore] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const today = todayIst();

  const { refresh, updatedAt, error } = usePoll(
    async () => {
      const page = await api.campaigns(date);
      setItems(page.items);
      setMore(!!page.next_cursor);
    },
    [date],
    { onSignedOut },
  );

  const shown = useMemo(() => {
    const test = FILTERS.find((f) => f.id === filter)!.test;
    const q = query.trim().toLowerCase();
    return (items ?? []).filter((c) => test(c) && (!q || c.name.toLowerCase().includes(q)));
  }, [items, filter, query]);

  return (
    <>
      <div className="page-head">
        <nav className="days" aria-label="Day">
          <h1>{longDay(date)}</h1>
          <button type="button" className="quiet" onClick={() => goToDay(shiftDay(date, -1))}>
            Previous day
          </button>
          {date !== today && (
            <>
              <button type="button" className="quiet" onClick={() => goToDay(shiftDay(date, 1))}>
                Next day
              </button>
              <button type="button" className="quiet" onClick={() => goToDay(today)}>
                Today
              </button>
            </>
          )}
          <input
            type="date"
            aria-label="Pick a day"
            value={toInput(date)}
            max={toInput(today)}
            onChange={(e) => e.target.value && goToDay(fromInput(e.target.value))}
          />
        </nav>
        <Live updatedAt={updatedAt} error={error} onRefresh={() => void refresh()} />
      </div>

      {items && items.length > 0 && <DaySummary items={items} />}
      {date === today && items && <WindowRuler campaigns={items} atClose={atClose} />}

      {items === null ? (
        error ? null : (
          <Skeleton />
        )
      ) : items.length === 0 ? (
        <div className="empty">
          <p>No campaigns on {shortDay(date)}.</p>
          <p className="muted">
            Files you drop in your SFTP folder appear here about two minutes after they arrive. Pickup closes
            at 8:30 PM.
          </p>
        </div>
      ) : (
        <>
          <div className="toolbar">
            <div className="filters" role="group" aria-label="Show">
              {FILTERS.map((f) => {
                const count = items.filter(f.test).length;
                if (f.id !== 'all' && count === 0) return null;
                return (
                  <button
                    key={f.id}
                    type="button"
                    className={`chip${f.id === 'attention' ? ' warn' : ''}`}
                    aria-pressed={filter === f.id}
                    onClick={() => setFilter(f.id)}
                  >
                    {f.label} <span className="count">{count}</span>
                  </button>
                );
              })}
            </div>
            <input
              type="search"
              className="search"
              placeholder="Find a campaign"
              aria-label="Find a campaign by name"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {shown.length === 0 ? (
            <div className="empty">
              <p>No campaign matches.</p>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setFilter('all');
                  setQuery('');
                }}
              >
                Show all campaigns
              </button>
            </div>
          ) : (
            <ol className="campaigns">
              {shown.map((c) => (
                <li key={c.id}>
                  <CampaignRow c={c} />
                </li>
              ))}
            </ol>
          )}
        </>
      )}
      {more && <p className="muted">Showing the latest 200 campaigns of this day.</p>}
    </>
  );
}

function Skeleton() {
  return (
    <ol className="campaigns skeleton" aria-label="Loading campaigns">
      {[0, 1, 2].map((i) => (
        <li key={i}>
          <div className="row">
            <span className="name bone" />
            <span className="band bone" />
          </div>
        </li>
      ))}
    </ol>
  );
}

/** The whole day in one sentence: how many messages, and where they are. */
function DaySummary({ items }: { items: Campaign[] }) {
  const t = items.reduce(
    (acc, c) => {
      const k = c.counts;
      acc.accepted += k.accepted;
      acc.delivered += reached(k);
      acc.failed += k.failed;
      acc.onTheWay += k.submitted + k.sent;
      acc.queued += k.queued;
      acc.stopped += k.stopped;
      acc.handed += handed(k);
      return acc;
    },
    { accepted: 0, delivered: 0, failed: 0, onTheWay: 0, queued: 0, stopped: 0, handed: 0 },
  );
  const parts = [
    <>
      <strong>{n(t.delivered)}</strong> delivered ({pct(t.delivered, t.handed)} of those sent)
    </>,
    t.onTheWay > 0 && (
      <>
        <strong>{n(t.onTheWay)}</strong> on their way
      </>
    ),
    t.queued > 0 && (
      <>
        <strong>{n(t.queued)}</strong> not sent yet
      </>
    ),
    t.failed > 0 && (
      <>
        <strong className="summary-failed">{n(t.failed)}</strong> failed
      </>
    ),
    t.stopped > 0 && (
      <>
        <strong>{n(t.stopped)}</strong> stopped
      </>
    ),
  ].filter(Boolean);
  return (
    <p className="summary">
      {items.length === 1 ? 'One campaign' : `${items.length} campaigns`}, {n(t.accepted)} messages:{' '}
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && (i === parts.length - 1 ? ' and ' : ', ')}
          {p}
        </span>
      ))}
      .
    </p>
  );
}

const HOUR_LABELS: Record<number, string> = { 0: '9 AM', 3: '12 PM', 6: '3 PM', 9: '6 PM', 12: '9 PM' };

/** 9 AM to 9 PM: where the day is, and when each sending campaign should finish. */
function WindowRuler({ campaigns, atClose }: { campaigns: Campaign[]; atClose: Me['account']['at_close'] }) {
  const now = useNow(30_000);
  const SPAN = 12 * 60;
  const x = (m: number) => `${(Math.min(Math.max(m, 0), SPAN) / SPAN) * 100}%`;
  const nowM = minutesIntoWindow(new Date(now));
  const ends = campaigns
    .filter((c) => (c.status === 'RUNNING' || c.status === 'PAUSED') && c.projected_finish_at)
    .map((c) => ({ c, m: minutesIntoWindow(c.projected_finish_at!) }))
    .map(({ c, m }) => ({ c, m, late: m > SPAN || m < 0 }));
  const late = ends.filter((e) => e.late);

  return (
    <section className="ruler" aria-label="Send window, 9 AM to 9 PM">
      <div className="track">
        <div className="passed" style={{ width: x(nowM) }} />
        {Array.from({ length: 13 }, (_, h) => (
          <span key={h} className={h % 3 === 0 ? 'tick major' : 'tick'} style={{ left: x(h * 60) }}>
            {HOUR_LABELS[h] && <span className="hour">{HOUR_LABELS[h]}</span>}
          </span>
        ))}
        <span className="cutoff" style={{ left: x(11.5 * 60) }} title="Pickup closes at 8:30 PM" />
        {nowM >= 0 && nowM <= SPAN && (
          <span className="now" style={{ left: x(nowM) }}>
            <span className="now-label">{clock(new Date(now).toISOString())}</span>
          </span>
        )}
        {ends.map(({ c, m, late: isLate }) => (
          <a
            key={c.id}
            href={`#/c/${c.id}`}
            className={isLate ? 'finish late' : 'finish'}
            style={{ left: x(isLate ? SPAN : m) }}
            title={`${splitName(c.name).short}: finishes about ${clock(c.projected_finish_at!)}`}
            aria-label={`${splitName(c.name).short} finishes about ${clock(c.projected_finish_at!)}`}
          />
        ))}
      </div>
      <p className="ruler-note">
        {nowM < 0
          ? 'Sending starts at 9 AM.'
          : nowM >= SPAN
            ? 'Sending has stopped for today. It starts again at 9 AM.'
            : late.length
              ? `${late.length === 1 ? 'One campaign' : `${late.length} campaigns`} won't finish by 9 PM at the current rate. ${closeText(atClose)}`
              : ends.length
                ? 'Every sending campaign should finish before 9 PM. The marks show when.'
                : 'Nothing is sending right now.'}
      </p>
    </section>
  );
}

export function timing(c: Campaign): string {
  if (c.status === 'RUNNING' && c.projected_finish_at)
    return `Finishes about ${clock(c.projected_finish_at)}`;
  if (c.status === 'WAITING') return 'Starts when both files are in';
  if (c.report.written_at && !c.report.stale) return `Report written ${clock(c.report.written_at)}`;
  if (c.status === 'DONE' || c.status === 'STOPPED' || c.status === 'REJECTED') {
    return `Report at ${clock(c.report.due_at)}`;
  }
  return '';
}

function CampaignRow({ c }: { c: Campaign }) {
  const k = c.counts;
  const sent = handed(k);
  return (
    <a className="row" href={`#/c/${c.id}`}>
      <CampaignName name={c.name} />
      <StatusText status={c.status} />
      <span className="langs">
        {c.channel}, {c.languages.map((l) => l.language).join(', ') || 'no language yet'}
      </span>
      <Band counts={k} channel={c.channel} />
      <span className="figures">
        {k.total === 0 ? (
          'No rows yet'
        ) : (
          <>
            <strong>{n(reached(k))}</strong> of {n(k.accepted)} delivered
            {sent > 0 && <span className="rate">{pct(reached(k), sent)} of those sent</span>}
          </>
        )}
      </span>
      <span className="timing">{timing(c)}</span>
      <span className="attn">
        <Flags items={attention(c)} />
      </span>
    </a>
  );
}

/** What happens at 9 PM to messages not sent yet, for this account. */
export const closeText = (atClose: Me['account']['at_close']) =>
  atClose === 'FAIL'
    ? 'Messages not sent by 9 PM are marked failed.'
    : 'Messages not sent by 9 PM are stopped, and you can resume them the next day.';
