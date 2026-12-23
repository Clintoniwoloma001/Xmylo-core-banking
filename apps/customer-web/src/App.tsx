import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, setSignedOutHandler, type ReadySession } from './api';
import { Dialog, Loading, Wordmark } from './ui';
import { LoginPage } from './pages/Login';
import { OverviewPage } from './pages/Overview';
import { SavingsPage } from './pages/Savings';
import { LoanPage } from './pages/Loan';
import { TransferPage } from './pages/Transfer';
import { BeneficiariesPage } from './pages/Beneficiaries';
import { LoansPage } from './pages/Loans';
import { ApplyLoanPage } from './pages/ApplyLoan';
import { ProfilePage } from './pages/Profile';
import { OpenAccountPage } from './pages/OpenAccount';
import { KycPage } from './pages/Kyc';
import { BillsPage } from './pages/Bills';
import { ManagedPage } from './pages/Managed';
import { InstallButton } from './pwa';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: true,
      retry: (count, error) => !(error instanceof ApiError && error.status > 0 && error.status < 500) && count < 2
    }
  }
});

type Auth = {
  /** Set once signed in through Keycloak (password and authenticator code). */
  session: ReadySession | null;
  signOut: (reason?: string) => Promise<void>;
  refresh: () => Promise<void>;
  notice: string | null;
};

const AuthContext = createContext<Auth | null>(null);
export function useAuth(): Auth {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error('useAuth outside AuthProvider');
  return auth;
}

function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<ReadySession | null | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);
  const client = useQueryClient();

  const clear = useCallback(
    (reason?: string) => {
      setSession(null);
      setNotice(reason ?? null);
      client.clear();
    },
    [client]
  );

  useEffect(() => {
    setSignedOutHandler((reason) => clear(reason));
    api.session().then(setSession, () => setSession(null));
  }, [clear]);

  const auth: Auth = {
    session: session ?? null,
    notice,
    async signOut(reason) {
      await api.signOut().catch(() => {});
      clear(reason);
    },
    async refresh() {
      setSession(await api.session());
    }
  };

  if (session === undefined) {
    return (
      <div className="splash">
        <Loading label="Opening Xmylo" />
      </div>
    );
  }
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>;
}

const IDLE_WARNING_MS = 9 * 60_000;
const COUNTDOWN_S = 60;

/** Warns before the server's ten-minute idle limit and signs out if nobody answers. */
function IdleGuard() {
  const { signOut, refresh } = useAuth();
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const lastActive = useRef(Date.now());

  useEffect(() => {
    const mark = () => {
      if (secondsLeft === null) lastActive.current = Date.now();
    };
    const events = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    events.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    const timer = setInterval(() => {
      const idle = Date.now() - lastActive.current;
      if (secondsLeft === null && idle >= IDLE_WARNING_MS) setSecondsLeft(COUNTDOWN_S);
    }, 5000);
    return () => {
      events.forEach((e) => window.removeEventListener(e, mark));
      clearInterval(timer);
    };
  }, [secondsLeft]);

  useEffect(() => {
    if (secondsLeft === null) return;
    if (secondsLeft <= 0) {
      signOut('You were signed out because you were away for a while.');
      return;
    }
    const t = setTimeout(() => setSecondsLeft((s) => (s === null ? null : s - 1)), 1000);
    return () => clearTimeout(t);
  }, [secondsLeft, signOut]);

  return (
    <Dialog open={secondsLeft !== null} onClose={() => setSecondsLeft(null)} title="Are you still there?">
      <p>
        For your security we'll sign you out in <strong className="tnum">{secondsLeft}</strong> seconds.
      </p>
      <div className="button-row">
        <button type="button" className="button button-quiet" onClick={() => signOut()}>
          Sign out
        </button>
        <button
          type="button"
          className="button"
          autoFocus
          onClick={() => {
            lastActive.current = Date.now();
            setSecondsLeft(null);
            refresh().catch(() => {});
          }}
        >
          Stay signed in
        </button>
      </div>
    </Dialog>
  );
}

const NAV = [
  { to: '/', label: 'Home', icon: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z', end: true },
  { to: '/transfer', label: 'Transfer', icon: 'M4 8h13l-3.5-3.5M20 16H7l3.5 3.5' },
  { to: '/bills', label: 'Bills', icon: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6' },
  { to: '/beneficiaries', label: 'Beneficiaries', topOnly: true, icon: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 10a7 7 0 0 1 14 0M17 11a3 3 0 1 0 0-6M22 21a6 6 0 0 0-4-5.6' },
  { to: '/loans', label: 'Loans', icon: 'M3 7h18v12H3zM3 11h18M7 15h4' },
  { to: '/profile', label: 'Profile', icon: 'M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zm-8 9a8 8 0 0 1 16 0' }
];

function NavIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { session, signOut } = useAuth();
  const location = useLocation();
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [location.pathname]);
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <NavLink to="/" className="topbar-brand" aria-label="Xmylo home">
            <Wordmark inverse />
          </NavLink>
          <nav className="topnav" aria-label="Main">
            {NAV.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end}>
                {item.label}
              </NavLink>
            ))}
          </nav>
          <div className="topbar-user">
            <span className="topbar-name">{session?.customer.name}</span>
            <button type="button" className="button button-on-dark" onClick={() => signOut()}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main id="main" ref={main} tabIndex={-1} className="main">
        {children}
      </main>
      <nav className="tabbar" aria-label="Main">
        {NAV.filter((item) => !item.topOnly).map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end}>
            <NavIcon d={item.icon} />
            <span>{item.label}</span>
          </NavLink>
        ))}
      </nav>
      <footer className="footer">
        <p>Xmylo Internet Banking. Never share your password, authenticator codes or transfer PIN with anyone, including bank staff.</p>
        <InstallButton className="link-button" />
      </footer>
      <IdleGuard />
    </div>
  );
}

function Protected({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const location = useLocation();
  if (!session) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return <Shell>{children}</Shell>;
}

function NotFound() {
  const navigate = useNavigate();
  return (
    <section className="empty">
      <h1>We can't find that page</h1>
      <button type="button" className="button" onClick={() => navigate('/')}>
        Go to your accounts
      </button>
    </section>
  );
}

function AppRoutes() {
  const { session } = useAuth();
  const p = (element: ReactNode) => <Protected>{element}</Protected>;
  return (
    <Routes>
      <Route path="/login" element={session ? <Navigate to="/" replace /> : <LoginPage />} />
      <Route path="/open-account" element={session ? <Navigate to="/" replace /> : <OpenAccountPage />} />
      <Route path="/kyc" element={p(<KycPage />)} />
      <Route path="/bills" element={p(<BillsPage />)} />
      <Route path="/managed" element={p(<ManagedPage />)} />
      <Route path="/" element={p(<OverviewPage />)} />
      <Route path="/accounts/:id" element={p(<SavingsPage />)} />
      <Route path="/loans" element={p(<LoansPage />)} />
      <Route path="/loans/apply" element={p(<ApplyLoanPage />)} />
      <Route path="/loans/:id" element={p(<LoanPage />)} />
      <Route path="/transfer" element={p(<TransferPage />)} />
      <Route path="/beneficiaries" element={p(<BeneficiariesPage />)} />
      <Route path="/profile" element={p(<ProfilePage />)} />
      <Route path="*" element={p(<NotFound />)} />
    </Routes>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
