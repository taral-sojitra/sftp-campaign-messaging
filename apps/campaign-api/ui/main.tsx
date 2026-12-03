import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/archivo/wdth.css';
import './app.css';
import { type Me, api } from './api';
import { CampaignPage } from './campaign';
import { todayIst } from './format';
import { usePoll } from './hooks';
import { CampaignList } from './list';

type Route = { view: 'list'; date: string } | { view: 'campaign'; id: number };

function parseRoute(): Route {
  const hash = location.hash.replace(/^#/, '');
  const c = /^\/c\/(\d+)$/.exec(hash);
  if (c) return { view: 'campaign', id: Number(c[1]) };
  const d = /^\/d\/(\d{2}-\d{2}-\d{4})$/.exec(hash);
  return { view: 'list', date: d ? d[1]! : todayIst() };
}

function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [route, setRoute] = useState<Route>(parseRoute);

  useEffect(() => {
    const on = () => {
      setRoute(parseRoute());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  useEffect(() => {
    api.me().then(setMe, () => setMe(null));
  }, []);

  const signedOut = useCallback(() => setMe(null), []);
  if (me === undefined) return null;
  if (me === null) return <Login onSignedIn={setMe} />;
  return <SignedIn me={me} setMe={setMe} route={route} onSignedOut={signedOut} />;
}

function SignedIn({
  me,
  setMe,
  route,
  onSignedOut,
}: {
  me: Me;
  setMe: (me: Me | null) => void;
  route: Route;
  onSignedOut: () => void;
}) {
  // The account can be paused or unpaused while the page is open; check every 30 s.
  usePoll(async () => setMe(await api.me()), [], { onSignedOut, everyMs: 30_000 });
  const a = me.account;

  return (
    <>
      <header className="bar">
        <a className="product" href="#/">
          Campaign console
        </a>
        <span className="who">
          <span className="who-name">{a.name}</span>
          <span className="who-channel">{a.channel}</span>
        </span>
        <span className="who-email">{a.email}</span>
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
      {a.paused && (
        <p className="banner" role="alert">
          Sending is paused for this account ({a.paused}). Campaigns wait where they are. Contact support to
          resume it.
        </p>
      )}
      <main>
        {route.view === 'list' ? (
          <CampaignList date={route.date} atClose={a.at_close} onSignedOut={onSignedOut} />
        ) : (
          <CampaignPage id={route.id} atClose={a.at_close} onSignedOut={onSignedOut} />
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

createRoot(document.getElementById('root')!).render(<App />);
