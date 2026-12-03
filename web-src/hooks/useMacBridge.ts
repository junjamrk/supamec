import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        spyMac?: { postMessage: (payload: unknown) => void };
      };
    };
    __ghostLarkOpenSession?: (sessionKey: string) => void;
    __ghostLarkOpenView?: (viewKey: string) => void;
  }
}

function mapViewKeyToPath(viewKey: string): string {
  const normalized = viewKey.trim().toLowerCase();
  if (normalized === 'settings' || normalized === 'autonomy') return '/settings';
  if (normalized === 'partner' || normalized === 'dev' || normalized === 'coding') return '/partner';
  if (normalized === 'meeting' || normalized === 'advisor' || normalized === 'hud') return '/meeting';
  return '/';
}

export function useMacBridge(): { readonly isMacEmbedded: boolean } {
  const navigate = useNavigate();
  const [isMacEmbedded, setIsMacEmbedded] = useState(false);

  useEffect(() => {
    const embedded = Boolean(window.webkit?.messageHandlers?.spyMac);
    setIsMacEmbedded(embedded);
    document.body.classList.toggle('is-mac-embedded', embedded);

    window.__ghostLarkOpenSession = (sessionKey: string) => {
      if (sessionKey) {
        navigate(`/session/${encodeURIComponent(sessionKey)}`);
      }
    };

    window.__ghostLarkOpenView = (viewKey: string) => {
      navigate(mapViewKeyToPath(viewKey));
    };

    const syncLegacyHash = () => {
      const raw = window.location.hash.replace(/^#/, '');
      if (raw.startsWith('session=')) {
        const key = decodeURIComponent(raw.slice('session='.length));
        if (key) {
          navigate(`/session/${encodeURIComponent(key)}`, { replace: true });
        }
      } else if (raw.startsWith('view=')) {
        const viewKey = decodeURIComponent(raw.slice('view='.length));
        navigate(mapViewKeyToPath(viewKey), { replace: true });
      }
    };

    syncLegacyHash();
    window.addEventListener('hashchange', syncLegacyHash);

    return () => {
      window.removeEventListener('hashchange', syncLegacyHash);
    };
  }, [navigate]);

  return { isMacEmbedded };
}
