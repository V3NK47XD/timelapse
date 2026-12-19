import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import MobileGate from './components/MobileGate';
import { isDesktopBrowser } from './utils/isDesktopBrowser';
import { registerServiceWorker } from './utils/registerSW';

// Only download the recorder + FFmpeg bundle on PC browsers
const Recorder = lazy(() => import('./components/Recorder'));

export default function App() {
  const isDesktop = useMemo(() => isDesktopBrowser(), []);
  const [offlineReady, setOfflineReady] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    return registerServiceWorker({
      onOfflineReady: () => setOfflineReady(true),
      onUpdateReady: () => setUpdateReady(true),
    });
  }, []);

  return (
    <div className="app-shell">
      {isDesktop ? (
        <Suspense
          fallback={
            <div className="mobile-gate">
              <Loader2 size={24} className="spin" color="#71717a" />
            </div>
          }
        >
          <Recorder offlineReady={offlineReady} updateReady={updateReady} />
        </Suspense>
      ) : (
        <MobileGate />
      )}
    </div>
  );
}
