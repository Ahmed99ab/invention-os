// Installable app: manifest, icons and service worker from dashboard/pwa (bundled). Served without sign-in;
// they hold no data, and the browser needs them to offer "Install app" / "Add to Home Screen".
import { PWA_ASSETS } from './dashboard.js';

export function pwaAsset(pathname: string): Response | null {
  const a = PWA_ASSETS[pathname]; if (!a) return null;
  const body = Uint8Array.from(atob(a.b64), c => c.charCodeAt(0));
  const cache = pathname === '/sw.js' ? 'no-cache' : 'public, max-age=86400';
  return new Response(body, { headers: { 'content-type': a.type + (a.type.startsWith('text/') || a.type.includes('json') ? '; charset=utf-8' : ''), 'cache-control': cache } });
}
