import { useState } from 'react';
import { Monitor, Copy, Check } from 'lucide-react';

export default function MobileGate() {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored if clipboard permission denied
    }
  };

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <div className="brand-dot" />
          </div>
          <span>Timelapse</span>
        </div>
      </header>

      <main className="mobile-gate">
      <div className="mobile-card">
        <div className="mobile-icon">
          <Monitor size={26} />
        </div>
        <h1 className="mobile-title">Open on a PC</h1>
        <p className="mobile-sub">
          Screen recording only works on desktop browsers. Open this link on your computer.
        </p>
        <button className="btn btn-secondary btn-sm" onClick={handleCopy}>
          {copied ? <Check size={14} color="#34d399" /> : <Copy size={14} />}
          {copied ? 'Link copied' : 'Copy link'}
        </button>
      </div>
    </main>
    </>
  );
}
