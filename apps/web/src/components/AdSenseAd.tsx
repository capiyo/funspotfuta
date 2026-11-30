import { useEffect, useRef, useState } from 'react';
import { useFanColors } from '@/theme/use-fan-colors';

const ADSENSE_CLIENT_ID = 'ca-pub-4829747375056254';
const ADSENSE_LAYOUT_KEY = '-fb+5w+4e-db+86';
const ADSENSE_SCRIPT = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT_ID}`;
let adsenseScriptPromise: Promise<void> | null = null;
function ensureAdSenseScript(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('Browser unavailable'));
  const loaded = document.querySelector<HTMLScriptElement>(`script[src="${ADSENSE_SCRIPT}"]`);
  if (loaded?.dataset.loaded === 'true') return Promise.resolve();
  if (adsenseScriptPromise) return adsenseScriptPromise;
  adsenseScriptPromise = new Promise((resolve, reject) => {
    const script = loaded ?? document.createElement('script');
    script.addEventListener('load', () => { script.dataset.loaded = 'true'; resolve(); }, { once: true });
    script.addEventListener('error', () => { adsenseScriptPromise = null; reject(new Error('AdSense script failed')); }, { once: true });
    if (!loaded) { script.async = true; script.crossOrigin = 'anonymous'; script.src = ADSENSE_SCRIPT; document.head.appendChild(script); }
  });
  return adsenseScriptPromise;
}

type AdSenseAdProps = {
  /** Existing AdSense in-feed unit slot created for the Funspot publisher. */
  slotId: string;
  // Placement labels are shared across public fixture discussions, the
  // channel-messaging carousel, feed, leaderboard, and voting modal.
  placement: 'feed' | 'chats' | 'leaderboard' | 'voting';
  enabled?: boolean;
};

declare global {
  interface Window {
    adsbygoogle?: Array<Record<string, never>>;
  }
}

/**
 * Browser-only AdSense unit. Kept under apps/web so native React Native never
 * imports browser APIs or receives AdSense identifiers.
 *
 * The wrapper collapses when AdSense reports an unfilled slot, and ads are
 * labelled separately from interactive voting/chat controls.
 */
export function AdSenseAd({ slotId, placement, enabled = true }: AdSenseAdProps) {
  const colors = useFanColors();
  const adRef = useRef<HTMLElement | null>(null);
  const pushedRef = useRef(false);
  const [status, setStatus] = useState<'pending' | 'filled' | 'unfilled'>('pending');

  useEffect(() => {
    if (
      !import.meta.env.PROD
      || !['funspot.co.ke', 'www.funspot.co.ke'].includes(window.location.hostname)
      || !enabled
      || !adRef.current
    ) {
      if (!enabled) pushedRef.current = false;
      return;
    }

    let cancelled = false;
    let poll: number | undefined;
    setStatus('pending');
    void ensureAdSenseScript().then(() => {
      if (cancelled || pushedRef.current || !adRef.current) return;
      try {
        window.adsbygoogle = window.adsbygoogle || [];
        window.adsbygoogle.push({});
        pushedRef.current = true;

        // Start the fill-status timeout only after the script is ready and the
        // slot has actually been submitted. Slow script downloads get no penalty.
        let attempts = 0;
        poll = window.setInterval(() => {
          attempts += 1;
          const adStatus = adRef.current?.getAttribute('data-ad-status');
          if (adStatus === 'filled') {
            setStatus('filled');
            if (poll !== undefined) window.clearInterval(poll);
          } else if (adStatus === 'unfilled' || attempts >= 60) {
            setStatus('unfilled');
            if (poll !== undefined) window.clearInterval(poll);
          }
        }, 500);
      } catch {
        // Ad blockers and unavailable inventory must not break the app.
      }
    }).catch(() => { /* Ad script failure is non-fatal. */ });

    return () => {
      cancelled = true;
      if (poll !== undefined) window.clearInterval(poll);
    };
  }, [enabled]);

  // Production ads are enabled by default on the verified canonical domains.
  // Set VITE_ADSENSE_ENABLED=false only to disable manually placed units; the
  // script loading is scoped to the moment an enabled ad placement mounts.
  if (
    !import.meta.env.PROD
    || import.meta.env.VITE_ADSENSE_ENABLED === 'false'
    || !enabled
    || !['funspot.co.ke', 'www.funspot.co.ke'].includes(window.location.hostname)
  ) return null;

  return (
    <aside
      className={`funspot-adsense funspot-adsense--${placement}`}
      aria-label="Advertisement"
      data-ad-placement={placement}
      style={{
        display: status === 'unfilled' ? 'none' : 'block',
        width: '100%',
        minWidth: 0,
        margin: '0',
        padding: '3px 0',
        background: colors.surface,
        borderRadius: 6,
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          color: colors.textTertiary,
          fontSize: 9,
          lineHeight: '11px',
          letterSpacing: '0.04em',
          textTransform: 'uppercase',
          marginBottom: 4,
          visibility: status === 'filled' ? 'visible' : 'hidden',
        }}
      >
        Advertisement
      </div>
      <ins
        ref={(node) => { adRef.current = node; }}
        className="adsbygoogle"
        style={{ display: 'block', width: '100%', minHeight: 64 }}
        data-ad-client={ADSENSE_CLIENT_ID}
        data-ad-slot={slotId}
        data-ad-format="fluid"
        data-ad-layout-key={ADSENSE_LAYOUT_KEY}
        data-full-width-responsive="true"
      />
    </aside>
  );
}
