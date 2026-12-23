// "Install app": the browser's own install prompt where there is one (Chrome, Edge, Android), and the
// Add to Home Screen steps on iPhone and iPad, where a page cannot open the prompt itself.
import { useEffect, useState } from 'react';
import { Dialog } from './ui';

type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };
let offered: InstallEvent | null = null;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((l) => l());

/** Called once at start-up: the browser may offer the install before any page has drawn. */
export function startPwa() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    offered = e as InstallEvent;
    tell();
  });
  window.addEventListener('appinstalled', () => {
    offered = null;
    tell();
  });
  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
}

const installed = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
const isApple = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export function InstallButton({ className = 'button button-quiet' }: { className?: string }) {
  const [, redraw] = useState(0);
  const [help, setHelp] = useState(false);
  useEffect(() => {
    const l = () => redraw((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  if (installed()) return null;

  async function install() {
    if (!offered) return setHelp(true);
    const e = offered;
    await e.prompt();
    if ((await e.userChoice).outcome === 'accepted') offered = null;
    tell();
  }
  return (
    <>
      <button type="button" className={className} onClick={install}>
        Install app
      </button>
      <Dialog open={help} onClose={() => setHelp(false)} title="Install the Xmylo app">
        {isApple() ? (
          <ol className="plain-steps">
            <li>Open this page in Safari.</li>
            <li>Tap the Share button (a square with an arrow).</li>
            <li>Choose "Add to Home Screen", then "Add".</li>
          </ol>
        ) : (
          <ol className="plain-steps">
            <li>Open your browser's menu.</li>
            <li>Choose "Install app" or "Add to Home screen". On a computer it may be an icon in the address bar.</li>
          </ol>
        )}
        <div className="button-row">
          <button type="button" className="button" onClick={() => setHelp(false)}>
            Done
          </button>
        </div>
      </Dialog>
    </>
  );
}
