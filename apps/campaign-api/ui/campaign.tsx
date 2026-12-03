import { useRef, useState } from 'react';
import { ApiError, type CampaignDetail, type FailureReason, type HistoryItem, type Me, api } from './api';
import {
  type Attention,
  LANGUAGE_TEXT,
  SEGMENTS,
  attention,
  clock,
  handed,
  istDayOf,
  longDay,
  n,
  pct,
  reached,
  shortDay,
  splitName,
} from './format';
import { usePoll } from './hooks';
import { closeText, timing } from './list';
import { Band, CampaignName, CopyButton, Live, Section, StatusText } from './parts';

const DONE_TEXT = {
  stop: 'Stopped. Messages not sent yet wait until you resume. Messages already sent still get delivery reports.',
  resume: 'Resumed. Sending picks up where it stopped; no message is sent twice.',
  reject: 'Rejected. Messages not sent yet will never be sent.',
} as const;

export function CampaignPage({
  id,
  atClose,
  onSignedOut,
}: {
  id: number;
  atClose: Me['account']['at_close'];
  onSignedOut: () => void;
}) {
  const [c, setC] = useState<CampaignDetail | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [failures, setFailures] = useState<FailureReason[] | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  const { refresh, updatedAt, error } = usePoll(
    async () => {
      const [detail, h] = await Promise.all([api.campaign(id), api.history(id)]);
      setC(detail);
      setHistory(h.items);
    },
    [id],
    { onSignedOut },
  );

  // Failure reasons need a scan of the campaign's messages, so they refresh every 30 s,
  // and only once something has failed.
  const hasFailures = (c?.id === id && c.counts.failed > 0) || false;
  usePoll(
    async () => {
      if (hasFailures) setFailures((await api.failures(id)).items);
    },
    [id, hasFailures],
    { onSignedOut, everyMs: 30_000 },
  );

  const act = async (action: 'stop' | 'resume' | 'reject') => {
    setBusy(true);
    setNotice(null);
    try {
      await api[action](id);
      setNotice({ kind: 'ok', text: DONE_TEXT[action] });
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onSignedOut();
      else setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (!c || c.id !== id) {
    return (
      <>
        <a className="back" href="#/">
          All campaigns
        </a>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : (
          <p className="muted">Loading campaign</p>
        )}
      </>
    );
  }
  const k = c.counts;
  const flags = attention(c);
  const reportReady = !!c.report.written_at && !c.report.stale;
  // Shares of the listed reasons; the live failed count is approximate while sending.
  const listedFailures = (failures ?? []).reduce((sum, r) => sum + r.messages, 0);

  return (
    <article className="campaign">
      <div className="page-head">
        <a className="back" href={`#/d/${c.date}`}>
          All campaigns on {shortDay(c.date)}
        </a>
        <Live updatedAt={updatedAt} error={error} onRefresh={() => void refresh()} />
      </div>

      <header className="campaign-head">
        <div className="title-row">
          <CampaignName name={c.name} as="h1" />
          <CopyButton text={c.name} label="Copy campaign key" />
        </div>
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
          {reportReady && (
            <a className="button outline" href={api.reportUrl(c.id)} download>
              Download report
            </a>
          )}
        </div>
        {notice && (
          <p className={notice.kind === 'ok' ? 'notice' : 'error'} role="status">
            {notice.text}
          </p>
        )}
      </header>

      {flags.length > 0 && (
        <ul className="callouts">
          {flags.map((f) => (
            <li key={f.kind} className={`callout ${f.kind}`}>
              <strong>{f.text}.</strong> {explain(f, c, atClose)}
            </li>
          ))}
        </ul>
      )}

      <section className="progress">
        <Headline c={c} />
        <Band counts={k} channel={c.channel} size="large" />
        <dl className="legend">
          <div className="legend-total">
            <dt>Rows in your files</dt>
            <dd>{n(k.total)}</dd>
          </div>
          {SEGMENTS.filter((s) => !(s.whatsappOnly && c.channel !== 'WhatsApp')).map((s) => (
            <div key={s.key} className={k[s.key] ? `key ${s.key}` : `key ${s.key} zero`}>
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
        {c.report.stale && (
          <p className="muted">The report is being written again with the latest delivery reports.</p>
        )}
      </section>

      {k.failed > 0 && (
        <Section title="Why messages failed">
          {failures === null ? (
            <p className="muted">Loading reasons</p>
          ) : failures.length === 0 ? (
            <p className="muted">The carrier gave no reasons yet.</p>
          ) : (
            <table className="reasons">
              <thead>
                <tr>
                  <th scope="col">Code</th>
                  <th scope="col">Reason</th>
                  <th scope="col" className="num">
                    Messages
                  </th>
                  <th scope="col" className="share">
                    <span className="sr-only">Share of failed messages</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {failures.map((r) => (
                  <tr key={r.code}>
                    <th scope="row">{r.code}</th>
                    <td>{r.message}</td>
                    <td className="num">{n(r.messages)}</td>
                    <td className="share">
                      <span
                        className="meter"
                        aria-label={`${pct(r.messages, listedFailures)} of failed messages`}
                      >
                        <span style={{ width: pct(r.messages, listedFailures) }} />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted">The report lists every failed message with its code.</p>
        </Section>
      )}

      <Section title="Languages">
        <table className="languages">
          <thead>
            <tr>
              <th scope="col">Language</th>
              <th scope="col">State</th>
              <th scope="col" className="progress-col">
                Progress
              </th>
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
                <td className="progress-col">
                  <Band counts={l.counts} channel={c.channel} size="mini" />
                </td>
                <td className="num">{n(l.counts.total)}</td>
                <td className="num">
                  {n(reached(l.counts))}
                  {l.counts.accepted > 0 && (
                    <span className="muted"> {pct(reached(l.counts), l.counts.accepted)}</span>
                  )}
                </td>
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
                  {f.error ? (
                    <span className="file-rejected">
                      Rejected ({f.error.code}): {f.error.message}
                    </span>
                  ) : f.status === 'CLAIMED' ? (
                    'Checking'
                  ) : (
                    'Accepted'
                  )}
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
                {h.by} at {clock(h.at)} on {shortDay(istDayOf(h.at))}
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

/** One line on where the campaign stands, above the band. */
function Headline({ c }: { c: CampaignDetail }) {
  const k = c.counts;
  if (k.total === 0) {
    return <p className="headline">No rows yet. Sending starts when the MMSG and MDN files are both in.</p>;
  }
  const sent = handed(k);
  const rest = [
    sent > 0 && `${n(sent)} sent${c.status === 'RUNNING' || c.status === 'PAUSED' ? ' so far' : ''}`,
    k.failed > 0 && `${n(k.failed)} failed`,
    k.queued > 0 && `${n(k.queued)} not sent yet`,
    k.stopped > 0 && `${n(k.stopped)} stopped`,
  ].filter(Boolean);
  return (
    <p className="headline">
      <span className="big">{n(reached(k))}</span> of {n(k.accepted)} messages delivered
      <span className="big-pct">{pct(reached(k), k.accepted)}</span>
      {rest.length > 0 && <span className="sub">{rest.join(', ')}.</span>}
    </p>
  );
}

function explain(f: Attention, c: CampaignDetail, atClose: Me['account']['at_close']): string {
  switch (f.kind) {
    case 'late':
      return `Sending stops at 9 PM. ${closeText(atClose)} Messages go out at the speed your account allows.`;
    case 'paused':
      return 'Sending is paused for your account. Contact support to resume it.';
    case 'failing':
      return 'The reasons are listed under "Why messages failed".';
    case 'rejected':
      return `${n(c.counts.total - c.counts.accepted)} rows will not be sent. The reasons are listed under "Rows that failed checks".`;
  }
}
