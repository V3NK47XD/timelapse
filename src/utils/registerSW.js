/**
 * Registers the offline-first Service Worker and continuously checks whether
 * the live website differs from the local cache whenever the browser is online.
 */
async function getActiveSwVersion(registration) {
  const sw = registration.active || navigator.serviceWorker.controller;
  if (!sw) return null;

  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 1500);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data?.version || null);
    };
    try {
      sw.postMessage('GET_VERSION', [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

async function checkSiteVersion(registration) {
  if (!navigator.onLine) return;
  try {
    const [cachedVersion, resp] = await Promise.all([
      getActiveSwVersion(registration),
      fetch('./version.json', { cache: 'no-store' }),
    ]);
    if (!resp.ok) return;
    const remote = await resp.json();
    if (remote?.version && cachedVersion && remote.version !== cachedVersion) {
      await registration.update();
    }
  } catch {
    // Offline or transient network error — keep using cached site
  }
}

export function registerServiceWorker({ onOfflineReady, onUpdateReady } = {}) {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return () => {};
  }

  let initialVersion = null;
  let registrationRef = null;
  let disposed = false;

  const onMessage = (event) => {
    if (event.data?.type !== 'CACHE_READY') return;
    const nextVersion = event.data.version;
    if (!initialVersion) {
      initialVersion = nextVersion;
      onOfflineReady?.(nextVersion);
    } else if (nextVersion && nextVersion !== initialVersion) {
      onUpdateReady?.(nextVersion);
    }
  };

  const onOnline = () => {
    if (registrationRef) {
      registrationRef.update().catch(() => {});
      checkSiteVersion(registrationRef);
    }
  };

  const onVisibility = () => {
    if (document.visibilityState === 'visible' && registrationRef && navigator.onLine) {
      checkSiteVersion(registrationRef);
    }
  };

  navigator.serviceWorker.addEventListener('message', onMessage);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibility);

  // Only register in production builds where sw.js exists
  if (import.meta.env.PROD) {
    navigator.serviceWorker
      .register('./sw.js', { scope: './', updateViaCache: 'none' })
      .then(async (reg) => {
        if (disposed) return;
        registrationRef = reg;
        initialVersion = await getActiveSwVersion(reg);
        if (initialVersion) {
          onOfflineReady?.(initialVersion);
        }
        // Always check live website vs local cache on load when online
        if (navigator.onLine) {
          reg.update().catch(() => {});
          checkSiteVersion(reg);
        }
      })
      .catch((err) => {
        console.warn('[SW] Registration failed:', err);
      });
  }

  return () => {
    disposed = true;
    navigator.serviceWorker.removeEventListener('message', onMessage);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
