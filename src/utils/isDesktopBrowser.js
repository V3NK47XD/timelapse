/**
 * Detects whether the current browser is a desktop (PC) browser with Screen Capture API support.
 * Returns false on phones, tablets (including iPadOS desktop-mode spoofing), and unsupported browsers.
 */
export function isDesktopBrowser() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }

  if (
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getDisplayMedia !== 'function'
  ) {
    return false;
  }

  if (navigator.userAgentData && navigator.userAgentData.mobile === true) {
    return false;
  }

  const ua = navigator.userAgent || '';
  const mobileRegex =
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Silk|Kindle|PlayBook|BB10|Mobi/i;
  if (mobileRegex.test(ua)) {
    return false;
  }

  const isIpadDesktopSpoof =
    navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  if (isIpadDesktopSpoof) {
    return false;
  }

  if (typeof window.matchMedia === 'function') {
    const isCoarseOnly =
      window.matchMedia('(pointer: coarse)').matches &&
      !window.matchMedia('(any-pointer: fine)').matches;
    if (isCoarseOnly) {
      return false;
    }
  }

  return true;
}
