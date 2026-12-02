import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/archivo/wdth.css';
import './app.css';
import {
  ApiError,
  type Campaign,
  type CampaignDetail,
  type Counts,
  type HistoryItem,
  type Me,
  api,
} from './api';
import {
  LANGUAGE_TEXT,
  SEGMENTS,
  STATUS_TEXT,
  clock,
  fromInput,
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

const POLL_MS = 5000;

type Route = { view: 'list'; date: string } | { view: 'campaign'; id: number };

function parseRoute(): Route {
  const hash = location.hash.replace(/^#/, '');
  const c = /^\/c\/(\d+)$/.exec(hash);
  if (c) return { view: 'campaign', id: Number(c[1]) };
  const d = /^\/d\/(\d{2}-\d{2}-\d{4})$/.exec(hash);
  return { view: 'list', date: d ? d[1]! : todayIst() };
}
const go = (r: Route) => {
  location.hash = r.view === 'campaign' ? `/c/${r.id}` : `/d/${r.date}`;
};

/** Runs fn now and every 5 s while the tab is visible; returns a manual refresh. */
function usePoll(fn: () => Promise<void>, deps: unknown[]) {
  const saved = useRef(fn);
  saved.current = fn;
  useEffect(() => {
    let alive = true;
    const run = () => alive && document.visibilityState === 'visible' && void saved.current();
    void saved.current();
    const t = setInterval(run, POLL_MS);
    document.addEventListener('visibilitychange', run);
    return () => {
      alive = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', run);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return useCallback(() => saved.current(), []);
}

function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [route, setRoute] = useState<Route>(parseRoute);

  useEffect(() => {
    const on = () => setRoute(parseRoute());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  useEffect(() => {
    api.me().then(setMe, () => setMe(null));
  }, []);

  const signedOut = useCallback(() => setMe(null), []);
  if (me === undefined) return null;
  if (me === null) return <Login onSignedIn={setMe} />;

  return (
    <>
      <header className="bar">
        <a className="product" href="#/">
          Campaign console
        </a>
        <span className="who">
          {me.account.name}, {me.account.channel}
        </span>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            void api.logout().finally(() => setMe(null));
          }}
        >
          Sign out
        </button>
      </header>
      {me.account.paused && (
        <p className="banner" role="alert">
          Sending is paused for this account ({me.account.paused}). Contact support to resume it.
        </p>
      )}
      <main>
        {route.view === 'list' ? (
          <CampaignList date={route.date} onSignedOut={signedOut} />
        ) : (
          <CampaignPage id={route.id} onSignedOut={signedOut} />
        )}
      </main>
    </>
  );
}

function Login({ onSignedIn }: { onSignedIn: (me: Me) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSignedIn(await api.login(email, password));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login">
      <h1>Campaign console</h1>
      <p className="lede">
        See how your SMS and WhatsApp campaigns are sending, and stop them when you need to.
      </p>
      <form onSubmit={submit}>
        <label>
          Email
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Signing in' : 'Sign in'}
        </button>
        <p className="hint">Use the email and password you use for the portal.</p>
      </form>
    </main>
  );
}

function useAuthed(onSignedOut: () => void) {
  return useCallback(
    (err: unknown, set: (m: string) => void) => {
      if (err instanceof ApiError && err.status === 401) onSignedOut();
      else set((err as Error).message);
    },
    [onSignedOut],
  );
}

function CampaignList({ date, onSignedOut }: { date: string; onSignedOut: () => void }) {
  const [items, setItems] = useState<Campaign[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const fail = useAuthed(onSignedOut);
  const today = todayIst();

  useEffect(() => setItems(null), [date]);
  usePoll(async () => {
    try {
      const page = await api.campaigns(date);
      setItems(page.items);
      setMore(!!page.next_cursor);
      setError('');
    } catch (err) {
      fail(err, setError);
    }
  }, [date]);

  return (
    <>
      <nav className="days" aria-label="Day">
        <h1>{longDay(date)}</h1>
        <button
          type="button"
          className="quiet"
          onClick={() => go({ view: 'list', date: shiftDay(date, -1) })}
        >
          Previous day
        </button>
        <input
          type="date"
          aria-label="Pick a day"
          value={toInput(date)}
          max={toInput(today)}
          onChange={(e) => e.target.value && go({ view: 'list', date: fromInput(e.target.value) })}
        />
        {date !== today && (
          <>
            <button
              type="button"
              className="quiet"
              onClick={() => go({ view: 'list', date: shiftDay(date, 1) })}
            >
              Next day
            </button>
            <button type="button" className="quiet" onClick={() => go({ view: 'list', date: today })}>
              Today
            </button>
          </>
        )}
      </nav>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {date === today && items && <WindowRuler campaigns={items} />}
      {items === null ? (
        <p className="muted">Loading campaigns</p>
      ) : items.length === 0 ? (
        <div className="empty">
          <p>No campaigns on {shortDay(date)}.</p>
          <p className="muted">
            Files you drop in your SFTP folder show up here a few minutes after pickup. Pickup closes at 8:30
            PM.
          </p>
        </div>
      ) : (
        <ol className="campaigns">
          {items.map((c) => (
            <li key={c.id}>
              <CampaignRow c={c} />
            </li>
          ))}
        </ol>
      )}
      {more && <p className="muted">Showing the latest 200 campaigns of this day.</p>}
    </>
  );
}

const HOUR_LABELS: Record<number, string> = { 0: '9 AM', 3: '12 PM', 6: '3 PM', 9: '6 PM', 12: '9 PM' };

/** 9 AM to 9 PM: where the day is, and when each sending campaign should finish. */
function WindowRuler({ campaigns }: { campaigns: Campaign[] }) {
  const SPAN = 12 * 60;
  const x = (m: number) => `${(Math.min(Math.max(m, 0), SPAN) / SPAN) * 100}%`;
  const nowM = minutesIntoWindow(new Date());
  const ends = campaigns
    .filter((c) => (c.status === 'RUNNING' || c.status === 'PAUSED') && c.projected_finish_at)
    .map((c) => ({ c, m: minutesIntoWindow(c.projected_finish_at!) }));
  const late = ends.filter((e) => e.m > SPAN);
  const hours = Array.from({ length: 13 }, (_, i) => i);

  return (
    <section className="ruler" aria-label="Send window, 9 AM to 9 PM">
      <div className="track">
        <div className="passed" style={{ width: x(nowM) }} />
        {hours.map((h) => (
          <span key={h} className={h % 3 === 0 ? 'tick major' : 'tick'} style={{ left: x(h * 60) }}>
            {HOUR_LABELS[h] && <span className="hour">{HOUR_LABELS[h]}</span>}
          </span>
        ))}
        <span className="cutoff" style={{ left: x(11.5 * 60) }} title="Pickup closes at 8:30 PM" />
        {nowM >= 0 && nowM <= SPAN && (
          <span className="now" style={{ left: x(nowM) }}>
            <span className="now-label">{clock(new Date().toISOString())}</span>
          </span>
        )}
        {ends.map(({ c, m }) => (
          <a
            key={c.id}
            href={`#/c/${c.id}`}
            className={m > SPAN ? 'finish late' : 'finish'}
            style={{ left: x(m) }}
            title={`${c.name}: finishes about ${clock(c.projected_finish_at!)}`}
            aria-label={`${c.name} finishes about ${clock(c.projected_finish_at!)}`}
          />
        ))}
      </div>
      <p className="ruler-note">
        {nowM < 0
          ? 'Sending starts at 9 AM.'
          : nowM >= SPAN
            ? 'Sending has stopped for today. It starts again at 9 AM.'
            : late.length
              ? `${late.length === 1 ? 'One campaign' : `${late.length} campaigns`} won't finish by 9 PM at the current rate. What's left at 9 PM is stopped and can be resumed tomorrow.`
              : ends.length
                ? 'Every sending campaign should finish before 9 PM.'
                : 'Nothing is sending right now.'}
      </p>
    </section>
  );
}

function Band({ counts, channel, large }: { counts: Counts; channel: Campaign['channel']; large?: boolean }) {
  const whole = SEGMENTS.reduce((s, seg) => s + counts[seg.key], 0);
  const label = SEGMENTS.filter((s) => counts[s.key])
    .map((s) => `${s.label} ${n(counts[s.key])}`)
    .join(', ');
  return (
    <div className={large ? 'band large' : 'band'} role="img" aria-label={label || 'No messages yet'}>
      {whole > 0 &&
        SEGMENTS.filter((s) => !(s.whatsappOnly && channel !== 'WhatsApp')).map(
          (s) =>
            counts[s.key] > 0 && (
              <span key={s.key} className={`seg ${s.key}`} style={{ flexGrow: counts[s.key] }} />
            ),
        )}
    </div>
  );
}

function CampaignName({ name, as: Tag = 'span' }: { name: string; as?: 'span' | 'h1' }) {
  const { short, rest } = splitName(name);
  return (
    <Tag className="name">
      {short}
      {rest && <span className="key-rest">{rest}</span>}
    </Tag>
  );
}

function StatusText({ status }: { status: Campaign['status'] }) {
  return <span className={`status ${status.toLowerCase()}`}>{STATUS_TEXT[status]}</span>;
}

function timing(c: Campaign): string {
  if (c.status === 'RUNNING' && c.projected_finish_at)
    return `Finishes about ${clock(c.projected_finish_at)}`;
  if (c.status === 'WAITING') return 'Starts when both files are in';
  if (c.report.written_at && !c.report.stale) return `Report sent ${clock(c.report.written_at)}`;
  if (c.status === 'DONE' || c.status === 'STOPPED' || c.status === 'REJECTED')
    return `Report at ${clock(c.report.due_at)}`;
  return '';
}

function CampaignRow({ c }: { c: Campaign }) {
  const k = c.counts;
  return (
    <a className="row" href={`#/c/${c.id}`}>
      <CampaignName name={c.name} />
      <StatusText status={c.status} />
      <span className="langs">{c.languages.map((l) => l.language).join(', ') || 'No language yet'}</span>
      <Band counts={k} channel={c.channel} />
      <span className="figures">
        {k.total === 0 ? (
          'No rows yet'
        ) : (
          <>
            <strong>{n(reached(k))}</strong> delivered of {n(k.accepted)}
          </>
        )}
        {k.failed > 0 && <span className="failed-figure">{n(k.failed)} failed</span>}
      </span>
      <span className="timing">{timing(c)}</span>
    </a>
  );
}

function CampaignPage({ id, onSignedOut }: { id: number; onSignedOut: () => void }) {
  const [c, setC] = useState<CampaignDetail | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const fail = useAuthed(onSignedOut);

  const refresh = usePoll(async () => {
    try {
      const [detail, h] = await Promise.all([api.campaign(id), api.history(id)]);
      setC(detail);
      setHistory(h.items);
      setError('');
    } catch (err) {
      fail(err, setError);
    }
  }, [id]);

  const act = async (action: 'stop' | 'resume' | 'reject') => {
    setBusy(true);
    setNotice(null);
    try {
      await api[action](id);
      setNotice({
        kind: 'ok',
        text: {
          stop: 'Stopped. Messages not sent yet wait until you resume. Messages already sent still get delivery reports.',
          resume: 'Resumed. Sending picks up where it stopped; no message is sent twice.',
          reject: 'Rejected. Messages not sent yet will never be sent.',
        }[action],
      });
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onSignedOut();
      else setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (error && !c) {
    return (
      <>
        <a className="back" href="#/">
          All campaigns
        </a>
        <p className="error" role="alert">
          {error}
        </p>
      </>
    );
  }
  if (!c) return <p className="muted">Loading campaign</p>;
  const k = c.counts;

  return (
    <article className="campaign">
      <a className="back" href={`#/d/${c.date}`}>
        All campaigns on {shortDay(c.date)}
      </a>
      <header className="campaign-head">
        <CampaignName name={c.name} as="h1" />
        <p className="facts">
          <StatusText status={c.status} /> <span>{c.channel}</span> <span>{longDay(c.date)}</span>
          {timing(c) && <span>{timing(c)}</span>}
        </p>
        <div className="actions">
          {c.actions.stop && (
            <button type="button" className="stop" disabled={busy} onClick={() => void act('stop')}>
              Stop sending
            </button>
          )}
          {c.actions.resume && (
            <button type="button" className="primary" disabled={busy} onClick={() => void act('resume')}>
              Resume sending
            </button>
          )}
          {c.actions.reject && (
            <button
              type="button"
              className="reject"
              disabled={busy}
              onClick={() => dialog.current?.showModal()}
            >
              Reject campaign
            </button>
          )}
        </div>
        {notice && (
          <p className={notice.kind === 'ok' ? 'notice' : 'error'} role="status">
            {notice.text}
          </p>
        )}
      </header>

      <section>
        <Band counts={k} channel={c.channel} large />
        <dl className="legend">
          <div className="legend-total">
            <dt>Rows in your files</dt>
            <dd>{n(k.total)}</dd>
          </div>
          {SEGMENTS.filter((s) => !(s.whatsappOnly && c.channel !== 'WhatsApp')).map((s) => (
            <div key={s.key} className={`key ${s.key}`}>
              <dt>{s.label}</dt>
              <dd>
                {n(k[s.key])} <span className="muted">{pct(k[s.key], k.total)}</span>
              </dd>
            </div>
          ))}
        </dl>
        {c.status === 'RUNNING' && (
          <p className="muted">Numbers update every few seconds. The report has the exact final counts.</p>
        )}
      </section>

      <Section title="Languages">
        <table>
          <thead>
            <tr>
              <th scope="col">Language</th>
              <th scope="col">State</th>
              <th scope="col" className="num">
                Rows
              </th>
              <th scope="col" className="num">
                Delivered
              </th>
              <th scope="col" className="num">
                Failed
              </th>
              <th scope="col" className="num">
                Rejected
              </th>
              <th scope="col">Template</th>
            </tr>
          </thead>
          <tbody>
            {c.languages.map((l) => (
              <tr key={l.id}>
                <th scope="row">{l.language}</th>
                <td>{LANGUAGE_TEXT[l.status]}</td>
                <td className="num">{n(l.counts.total)}</td>
                <td className="num">{n(reached(l.counts))}</td>
                <td className="num">{n(l.counts.failed)}</td>
                <td className="num">{n(l.counts.rejected)}</td>
                <td className="template">
                  {c.channel === 'SMS' ? (
                    <>
                      {l.header && <span className="muted">{l.header} </span>}
                      {l.template}
                    </>
                  ) : (
                    <>
                      {l.template}
                      {l.lang_code && <span className="muted"> {l.lang_code}</span>}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      {c.rejections.length > 0 && (
        <Section title="Rows that failed checks">
          <p className="muted">These rows were not sent. Each is listed in the report with its code.</p>
          <table>
            <thead>
              <tr>
                <th scope="col">Code</th>
                <th scope="col">Reason</th>
                <th scope="col" className="num">
                  Rows
                </th>
              </tr>
            </thead>
            <tbody>
              {c.rejections.map((r) => (
                <tr key={r.code}>
                  <th scope="row">{r.code}</th>
                  <td>{r.message}</td>
                  <td className="num">{n(r.rows)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      <Section title="Files">
        <table>
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">Picked up</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {c.files.map((f) => (
              <tr key={`${f.name}-${f.picked_at}`}>
                <th scope="row" className="file">
                  {f.name}
                </th>
                <td>{clock(f.picked_at)}</td>
                <td>
                  {f.error
                    ? `Rejected (${f.error.code}): ${f.error.message}`
                    : f.status === 'CLAIMED'
                      ? 'Checking'
                      : 'Accepted'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="Changes">
        {history.length === 0 ? (
          <p className="muted">Nobody has stopped, resumed or rejected this campaign.</p>
        ) : (
          <ol className="history">
            {history.map((h, i) => (
              <li key={i}>
                <strong>{{ STOP: 'Stopped', RESUME: 'Resumed', REJECT: 'Rejected' }[h.action]}</strong> by{' '}
                {h.by} at {clock(h.at)} on {shortDay(isoToDay(h.at))}
              </li>
            ))}
          </ol>
        )}
      </Section>

      <dialog ref={dialog} className="confirm" aria-labelledby="reject-title">
        <h2 id="reject-title">Reject {splitName(c.name).short}?</h2>
        <p>
          Messages not sent yet will never be sent, and you can't resume the campaign. Messages already sent
          still get delivery reports.
        </p>
        <div className="actions">
          <button type="button" className="quiet" onClick={() => dialog.current?.close()}>
            Keep campaign
          </button>
          <button
            type="button"
            className="reject"
            onClick={() => {
              dialog.current?.close();
              void act('reject');
            }}
          >
            Reject campaign
          </button>
        </div>
      </dialog>
    </article>
  );
}

function isoToDay(iso: string): string {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
    .formatToParts(new Date(iso))
    .reduce<Record<string, string>>((acc, x) => ({ ...acc, [x.type]: x.value }), {});
  return `${p.day}-${p.month}-${p.year}`;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
