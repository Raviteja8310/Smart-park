import { useEffect, useRef, useState } from 'react';

const GSI_SRC = 'https://accounts.google.com/gsi/client';
let gsiPromise = null;

// Loads Google Identity Services once per page.
function loadGoogleIdentity() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!gsiPromise) {
    gsiPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = GSI_SRC;
      script.async = true;
      script.defer = true;
      script.onload = () => (window.google?.accounts?.id ? resolve() : reject(new Error('Google sign-in did not load.')));
      script.onerror = () => { gsiPromise = null; reject(new Error('Google sign-in could not load. Check your internet connection.')); };
      document.head.appendChild(script);
    });
  }
  return gsiPromise;
}

/**
 * "Sign in with Google" / "Sign up with Google" button. Renders nothing unless the API reports a
 * configured Google client ID. Google returns a signed ID token, which the API verifies before
 * signing the person in (or creating their driver account on first use).
 */
export default function GoogleSignInButton({ mode = 'login', language = 'en', onAuthenticated, onError, onBusyChange }) {
  const [clientId, setClientId] = useState(null);
  const containerRef = useRef(null);
  const callbacks = useRef({ onAuthenticated, onError, onBusyChange });
  callbacks.current = { onAuthenticated, onError, onBusyChange };

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/google/config', { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (!cancelled && data?.enabled && data.clientId) setClientId(data.clientId); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!clientId) return undefined;
    let cancelled = false;
    async function handleCredential(response) {
      const { onAuthenticated: done, onError: report, onBusyChange: busy } = callbacks.current;
      busy?.(true);
      try {
        const result = await fetch('/api/auth/google', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential: response.credential })
        });
        const data = await result.json().catch(() => ({}));
        if (!result.ok) throw new Error(data?.error?.message || 'Google sign-in failed. Try again.');
        done?.(data.user);
      } catch (error) {
        report?.(error.message || 'Google sign-in failed. Try again.');
      } finally {
        busy?.(false);
      }
    }
    loadGoogleIdentity().then(() => {
      if (cancelled || !containerRef.current) return;
      window.google.accounts.id.initialize({ client_id: clientId, callback: handleCredential, ux_mode: 'popup', auto_select: false, cancel_on_tap_outside: true, context: mode === 'register' ? 'signup' : 'signin' });
      containerRef.current.replaceChildren();
      const dark = document.documentElement.classList.contains('sp-dark-theme');
      window.google.accounts.id.renderButton(containerRef.current, {
        type: 'standard',
        theme: dark ? 'filled_black' : 'outline',
        size: 'large',
        shape: 'pill',
        text: mode === 'register' ? 'signup_with' : 'signin_with',
        logo_alignment: 'center',
        locale: language,
        width: Math.max(200, Math.min(400, Math.floor(containerRef.current.getBoundingClientRect().width) || 320))
      });
    }).catch((error) => { if (!cancelled) callbacks.current.onError?.(error.message); });
    return () => { cancelled = true; };
  }, [clientId, mode, language]);

  if (!clientId) return null;
  return (
    <div className="auth-google">
      <div className="auth-divider" role="separator"><span>or</span></div>
      <div className="auth-google-button" ref={containerRef} />
    </div>
  );
}
