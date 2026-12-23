import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { goToSignIn } from '../api';
import { useAuth } from '../App';
import { InstallButton } from '../pwa';
import { Notice, Wordmark } from '../ui';

// Why Keycloak sent the customer back here (see /api/auth/callback on the server).
const ERRORS: Record<string, string> = {
  expired: 'That sign-in took too long or was opened in another window. Please sign in again.',
  denied: 'You were not signed in. Please try again.',
  'not-customer': 'This sign-in is for internet banking customers. Staff use the staff console.',
  unavailable: "Sign-in isn't available right now. Please try again in a few minutes."
};

export function LoginPage() {
  const { notice } = useAuth();
  const location = useLocation();
  const [params] = useSearchParams();
  const [leaving, setLeaving] = useState(false);
  const error = ERRORS[params.get('error') ?? ''];
  const from = (location.state as { from?: string } | null)?.from;
  const returnTo = from && !from.startsWith('/login') ? from : '/';

  return (
    <div className="login">
      <section className="login-art" aria-hidden="true">
        <div className="login-art-pattern" />
        <div className="login-art-copy">
          <p className="eyebrow">Internet banking</p>
          <p className="login-art-title">Your money, your market, on your time.</p>
          <ul>
            <li>Check balances and statements</li>
            <li>Send money to your accounts and saved beneficiaries</li>
            <li>Follow and repay your loans</li>
          </ul>
        </div>
      </section>
      <section className="login-panel">
        <div className="login-card">
          <Wordmark />
          <h1>Sign in</h1>
          <p className="muted">
            You'll enter your username, your password and a 6-digit code from the authenticator app on your phone.
          </p>
          {notice && <Notice tone="warning">{notice}</Notice>}
          {error && <Notice tone="error">{error}</Notice>}
          <button
            type="button"
            className="button button-block"
            disabled={leaving}
            onClick={() => {
              setLeaving(true);
              goToSignIn('signin', returnTo);
            }}
            autoFocus
          >
            {leaving ? 'Opening secure sign-in…' : 'Sign in securely'}
          </button>
          <InstallButton className="button button-quiet button-block" />
          <div className="login-steps">
            <h2>New here?</h2>
            <p>
              <Link to="/open-account">Open an account online</Link> with your BVN or NIN.
            </p>
            <h2>Signing in for the first time?</h2>
            <ol>
              <li>Install an authenticator app: Google Authenticator, Microsoft Authenticator or FreeOTP.</li>
              <li>Sign in with the username and password your branch gave you.</li>
              <li>Scan the QR code shown, then type the 6-digit code the app shows.</li>
            </ol>
          </div>
          <p className="login-help">
            Lost your phone, forgot your password or locked out? Visit your branch with a valid ID. Xmylo will never ask for your
            password, codes or PIN by phone, SMS or email.
          </p>
        </div>
      </section>
    </div>
  );
}
