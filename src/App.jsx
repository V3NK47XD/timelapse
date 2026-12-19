import { lazy, Suspense, useMemo } from 'react';
import { Loader2 } from 'lucide-react';
import MobileGate from './components/MobileGate';
import { isDesktopBrowser } from './utils/isDesktopBrowser';

// Only download the recorder + FFmpeg bundle on PC browsers
const Recorder = lazy(() => import('./components/Recorder'));

export default function App() {
  const isDesktop = useMemo(() => isDesktopBrowser(), []);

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
          <Recorder />
        </Suspense>
      ) : (
        <MobileGate />
      )}
    </div>
  );
}
