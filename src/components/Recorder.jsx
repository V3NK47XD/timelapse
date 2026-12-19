import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  Video,
  Square,
  Pause,
  Play,
  Download,
  RotateCcw,
  Cpu,
  Gauge,
  Eye,
  EyeOff,
  Loader2,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';
import {
  OUTPUT_FPS,
  TIMELAPSE_SPEEDS,
  ENCODING_PRESETS,
  getCaptureMode,
  getSnapshotIntervalMs,
  computeEvenDimensions,
  formatDuration,
  formatInterval,
  formatBytes,
  pickRecorderMimeType,
  buildOutputFilename,
} from '../utils/timelapseConfig';
import {
  ensureFFmpegLoaded,
  isFFmpegLoaded,
  isFFmpegCached,
  cacheFFmpegCore,
  encodeTimelapse,
} from '../utils/ffmpegEncoder';

function createWorkerTimer(intervalMs, onTick) {
  const code = `
    let id = null;
    self.onmessage = (e) => {
      if (e.data === 'stop') {
        if (id !== null) clearInterval(id);
        id = null;
        return;
      }
      if (e.data && typeof e.data.intervalMs === 'number') {
        if (id !== null) clearInterval(id);
        id = setInterval(() => self.postMessage('tick'), e.data.intervalMs);
      }
    };
  `;
  const blob = new Blob([code], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  worker.onmessage = () => onTick();
  worker.postMessage({ intervalMs });
  return {
    stop() {
      try {
        worker.postMessage('stop');
        worker.terminate();
      } catch {
        // Ignore termination errors
      }
      URL.revokeObjectURL(url);
    },
  };
}

export default function Recorder({ offlineReady = false, updateReady = false }) {
  const [presetIndex, setPresetIndex] = useState(1); // Medium
  const [speedIndex, setSpeedIndex] = useState(3); // 10x
  const [hidePreview, setHidePreview] = useState(false);

  const [phase, setPhase] = useState('idle'); // idle | recording | paused | encoding | done | error
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const [encoderReady, setEncoderReady] = useState(() => isFFmpegLoaded());
  const [ffmpegCached, setFfmpegCached] = useState(false);
  const [isCaching, setIsCaching] = useState(false);
  const [encodeStatus, setEncodeStatus] = useState('');
  const [encodeProgress, setEncodeProgress] = useState(0);

  const [elapsedSec, setElapsedSec] = useState(0);
  const [frameCount, setFrameCount] = useState(0);
  const [rawBytes, setRawBytes] = useState(0);
  const [captureDims, setCaptureDims] = useState({ width: 0, height: 0 });

  const [sessionMeta, setSessionMeta] = useState(null);
  const [hasRawCapture, setHasRawCapture] = useState(false);
  const [hasWebmFallback, setHasWebmFallback] = useState(false);

  const [outputUrl, setOutputUrl] = useState('');
  const [outputSize, setOutputSize] = useState(0);
  const [outputPresetId, setOutputPresetId] = useState('medium');

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const webmChunksRef = useRef([]);
  const webmBlobRef = useRef(null);
  const framesRef = useRef([]);
  const workerTimerRef = useRef(null);
  const elapsedTimerRef = useRef(null);
  const startedAtRef = useRef(0);
  const pausedAccumMsRef = useRef(0);
  const pausedAtRef = useRef(0);
  const isPausedRef = useRef(false);
  const isStoppingRef = useRef(false);
  const isCapturingFrameRef = useRef(false);
  const outputUrlRef = useRef('');
  const sessionMetaRef = useRef(null);

  const preset = ENCODING_PRESETS[presetIndex];
  const speed = TIMELAPSE_SPEEDS[speedIndex];
  const captureMode = getCaptureMode(speed);
  const snapshotIntervalMs = getSnapshotIntervalMs(speed, OUTPUT_FPS);
  const isRecordingActive = phase === 'recording' || phase === 'paused';
  const controlsLocked = isRecordingActive || phase === 'encoding';

  const exampleOutputSec = useMemo(() => (10 * 60) / speed, [speed]);
  const liveEstOutputSec = useMemo(() => {
    const activeSpeed = sessionMeta?.speed || speed;
    const activeMode = sessionMeta?.mode || captureMode;
    return activeMode === 'snapshot' ? frameCount / OUTPUT_FPS : elapsedSec / activeSpeed;
  }, [sessionMeta, speed, captureMode, frameCount, elapsedSec]);

  const stopWorkerAndElapsed = useCallback(() => {
    if (workerTimerRef.current) {
      workerTimerRef.current.stop();
      workerTimerRef.current = null;
    }
    if (elapsedTimerRef.current) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
  }, []);

  const stopStreamTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const revokeOutputUrl = useCallback(() => {
    if (outputUrlRef.current) {
      URL.revokeObjectURL(outputUrlRef.current);
      outputUrlRef.current = '';
    }
    setOutputUrl('');
    setOutputSize(0);
  }, []);

  useEffect(() => {
    return () => {
      stopWorkerAndElapsed();
      stopStreamTracks();
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // Ignore
        }
      }
      revokeOutputUrl();
    };
  }, [stopWorkerAndElapsed, stopStreamTracks, revokeOutputUrl]);

  const runEncode = useCallback(
    async (meta, selectedPreset) => {
      setPhase('encoding');
      setErrorMsg('');
      setEncodeProgress(0);
      setEncodeStatus('Preparing encoder');

      try {
        const mp4Blob = await encodeTimelapse({
          mode: meta.mode,
          webmBlob: webmBlobRef.current,
          frames: framesRef.current,
          speed: meta.speed,
          preset: selectedPreset,
          outputFps: OUTPUT_FPS,
          onStatus: (msg) => setEncodeStatus(msg),
          onProgress: (p) => setEncodeProgress(p),
        });

        setEncoderReady(true);
        revokeOutputUrl();
        const url = URL.createObjectURL(mp4Blob);
        outputUrlRef.current = url;
        setOutputUrl(url);
        setOutputSize(mp4Blob.size);
        setOutputPresetId(selectedPreset.id);
        setPhase('done');
      } catch (err) {
        console.error('[Timelapse] Encoding error:', err);
        setErrorMsg(err?.message || 'Encoding failed.');
        setPhase('error');
      }
    },
    [revokeOutputUrl]
  );

  const captureSnapshotFrame = useCallback((targetPreset) => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return;
    }
    if (isCapturingFrameRef.current || isPausedRef.current) return;
    isCapturingFrameRef.current = true;

    let canvas = canvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvasRef.current = canvas;
    }

    const dims = computeEvenDimensions(
      video.videoWidth,
      video.videoHeight,
      targetPreset.maxWidth,
      targetPreset.maxHeight
    );

    if (canvas.width !== dims.width || canvas.height !== dims.height) {
      canvas.width = dims.width;
      canvas.height = dims.height;
      setCaptureDims(dims);
    }

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      isCapturingFrameRef.current = false;
      return;
    }

    ctx.drawImage(video, 0, 0, dims.width, dims.height);

    canvas.toBlob(
      (blob) => {
        isCapturingFrameRef.current = false;
        if (!blob || isStoppingRef.current) return;
        framesRef.current.push(blob);
        setFrameCount(framesRef.current.length);
        setRawBytes((prev) => prev + blob.size);
      },
      'image/jpeg',
      targetPreset.jpegQuality
    );
  }, []);

  const handleStop = useCallback(async () => {
    if (isStoppingRef.current) return;
    isStoppingRef.current = true;

    const meta = sessionMetaRef.current;
    if (!meta) {
      isStoppingRef.current = false;
      return;
    }

    const now = Date.now();
    const pausedMs = isPausedRef.current
      ? pausedAccumMsRef.current + (now - pausedAtRef.current)
      : pausedAccumMsRef.current;
    setElapsedSec(Math.max(0, Math.floor((now - startedAtRef.current - pausedMs) / 1000)));

    stopWorkerAndElapsed();

    if (meta.mode === 'continuous') {
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        await new Promise((resolve) => {
          recorder.addEventListener('stop', resolve, { once: true });
          try {
            recorder.stop();
          } catch {
            resolve();
          }
        });
      }
      mediaRecorderRef.current = null;
      stopStreamTracks();

      const mime = recorder?.mimeType || 'video/webm';
      const blob = new Blob(webmChunksRef.current, { type: mime });
      webmBlobRef.current = blob;
      setRawBytes(blob.size);
      setHasRawCapture(blob.size > 0);
      setHasWebmFallback(blob.size > 0);
      isStoppingRef.current = false;

      if (blob.size === 0) {
        setErrorMsg('No video data captured.');
        setPhase('error');
        return;
      }
      await runEncode(meta, meta.preset);
    } else {
      let waits = 0;
      while (isCapturingFrameRef.current && waits < 15) {
        await new Promise((r) => setTimeout(r, 40));
        waits += 1;
      }
      stopStreamTracks();
      isStoppingRef.current = false;
      setHasRawCapture(framesRef.current.length > 0);
      setHasWebmFallback(false);

      if (framesRef.current.length === 0) {
        setErrorMsg('No frames captured.');
        setPhase('error');
        return;
      }
      await runEncode(meta, meta.preset);
    }
  }, [stopWorkerAndElapsed, stopStreamTracks, runEncode]);

  const handleStart = useCallback(async () => {
    setErrorMsg('');
    setNotice('');
    revokeOutputUrl();

    webmChunksRef.current = [];
    webmBlobRef.current = null;
    framesRef.current = [];
    setFrameCount(0);
    setRawBytes(0);
    setHasRawCapture(false);
    setHasWebmFallback(false);
    setElapsedSec(0);
    setCaptureDims({ width: 0, height: 0 });
    setHidePreview(false);
    isPausedRef.current = false;
    isStoppingRef.current = false;
    pausedAccumMsRef.current = 0;
    pausedAtRef.current = 0;

    const chosenPreset = ENCODING_PRESETS[presetIndex];
    const chosenSpeed = TIMELAPSE_SPEEDS[speedIndex];
    const chosenMode = getCaptureMode(chosenSpeed);
    const intervalMs = getSnapshotIntervalMs(chosenSpeed, OUTPUT_FPS);

    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: chosenMode === 'continuous' ? { ideal: OUTPUT_FPS, max: OUTPUT_FPS } : { ideal: 10, max: 15 },
          width: { ideal: chosenPreset.maxWidth },
          height: { ideal: chosenPreset.maxHeight },
        },
        audio: false,
      });
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') {
        setNotice('Capture cancelled');
        return;
      }
      setErrorMsg(err?.message || 'Screen capture failed.');
      return;
    }

    streamRef.current = stream;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.addEventListener('ended', () => {
        if (!isStoppingRef.current && sessionMetaRef.current) {
          handleStop();
        }
      });
    }

    const video = videoRef.current;
    if (video) {
      video.srcObject = stream;
      await video.play().catch(() => {});
      if (!video.videoWidth) {
        await new Promise((resolve) => {
          const onMeta = () => {
            video.removeEventListener('loadedmetadata', onMeta);
            resolve();
          };
          video.addEventListener('loadedmetadata', onMeta);
          setTimeout(resolve, 1200);
        });
      }
    }

    const dims = computeEvenDimensions(
      video?.videoWidth || 1280,
      video?.videoHeight || 720,
      chosenPreset.maxWidth,
      chosenPreset.maxHeight
    );
    setCaptureDims(dims);

    const meta = {
      mode: chosenMode,
      speed: chosenSpeed,
      preset: chosenPreset,
      intervalMs,
      dims,
    };
    sessionMetaRef.current = meta;
    setSessionMeta(meta);

    if (chosenMode === 'continuous') {
      const mimeType = pickRecorderMimeType();
      try {
        const recorder = new MediaRecorder(stream, {
          videoBitsPerSecond: chosenPreset.recorderBitrate,
          ...(mimeType ? { mimeType } : {}),
        });
        recorder.addEventListener('dataavailable', (e) => {
          if (e.data && e.data.size > 0) {
            webmChunksRef.current.push(e.data);
            setRawBytes((prev) => prev + e.data.size);
          }
        });
        recorder.start(1000);
        mediaRecorderRef.current = recorder;
      } catch (err) {
        stopStreamTracks();
        setErrorMsg(err?.message || 'MediaRecorder failed to start.');
        return;
      }
    } else {
      setTimeout(() => {
        if (!isStoppingRef.current && !isPausedRef.current) {
          captureSnapshotFrame(chosenPreset);
        }
      }, 150);

      workerTimerRef.current = createWorkerTimer(intervalMs, () => {
        if (!isPausedRef.current && !isStoppingRef.current) {
          captureSnapshotFrame(chosenPreset);
        }
      });
    }

    startedAtRef.current = Date.now();
    elapsedTimerRef.current = setInterval(() => {
      if (isPausedRef.current) return;
      const elapsed = Math.floor(
        (Date.now() - startedAtRef.current - pausedAccumMsRef.current) / 1000
      );
      setElapsedSec(Math.max(0, elapsed));
    }, 250);

    setPhase('recording');
  }, [
    presetIndex,
    speedIndex,
    revokeOutputUrl,
    handleStop,
    stopStreamTracks,
    captureSnapshotFrame,
  ]);

  const handleTogglePause = useCallback(() => {
    const meta = sessionMetaRef.current;
    if (!meta) return;

    if (!isPausedRef.current) {
      isPausedRef.current = true;
      pausedAtRef.current = Date.now();
      if (meta.mode === 'continuous' && mediaRecorderRef.current?.state === 'recording') {
        try {
          mediaRecorderRef.current.pause();
        } catch {
          // Ignore
        }
      }
      setPhase('paused');
    } else {
      isPausedRef.current = false;
      pausedAccumMsRef.current += Date.now() - pausedAtRef.current;
      pausedAtRef.current = 0;
      if (meta.mode === 'continuous' && mediaRecorderRef.current?.state === 'paused') {
        try {
          mediaRecorderRef.current.resume();
        } catch {
          // Ignore
        }
      }
      setPhase('recording');
    }
  }, []);

  // Space shortcut for Pause / Resume while recording
  useEffect(() => {
    if (!isRecordingActive) return;
    const onKeyDown = (e) => {
      if (e.code !== 'Space') return;
      const tag = e.target?.tagName;
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      handleTogglePause();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRecordingActive, handleTogglePause]);

  // Auto-cache FFmpeg WASM core locally on PC first load (and silently verify when online)
  useEffect(() => {
    let active = true;

    async function syncFFmpegCache() {
      const cached = await isFFmpegCached();
      if (!active) return;
      if (cached) {
        setFfmpegCached(true);
        // Lightweight online ETag check — replaces cache only if remote file changed
        if (navigator.onLine) {
          cacheFFmpegCore().catch(() => {});
        }
        return;
      }

      if (!navigator.onLine) return;
      setIsCaching(true);
      try {
        await cacheFFmpegCore();
        if (active) setFfmpegCached(true);
      } catch (err) {
        console.warn('[FFmpeg] Background cache skipped:', err);
      } finally {
        if (active) setIsCaching(false);
      }
    }

    syncFFmpegCache();
    window.addEventListener('online', syncFFmpegCache);
    return () => {
      active = false;
      window.removeEventListener('online', syncFFmpegCache);
    };
  }, []);

  const handleCacheOrPreload = useCallback(async () => {
    if (isCaching || encoderReady) return;
    setIsCaching(true);
    setErrorMsg('');
    try {
      await ensureFFmpegLoaded();
      setFfmpegCached(true);
      setEncoderReady(true);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to cache FFmpeg.');
    } finally {
      setIsCaching(false);
    }
  }, [isCaching, encoderReady]);

  const handleDownloadMp4 = useCallback(() => {
    if (!outputUrl) return;
    const a = document.createElement('a');
    a.href = outputUrl;
    a.download = buildOutputFilename(sessionMeta?.speed || speed, 'mp4');
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [outputUrl, sessionMeta, speed]);

  const handleDownloadFallbackWebm = useCallback(() => {
    if (!webmBlobRef.current) return;
    const url = URL.createObjectURL(webmBlobRef.current);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildOutputFilename(sessionMeta?.speed || speed, 'webm');
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [sessionMeta, speed]);

  const handleReencodeWith = useCallback(
    async (idx) => {
      const meta = sessionMetaRef.current;
      if (!meta || idx < 0) return;
      setPresetIndex(idx);
      await runEncode(meta, ENCODING_PRESETS[idx]);
    },
    [runEncode]
  );

  const handleRetry = useCallback(async () => {
    const meta = sessionMetaRef.current;
    if (!meta) return;
    await runEncode(meta, meta.preset);
  }, [runEncode]);

  const handleReset = useCallback(() => {
    stopWorkerAndElapsed();
    stopStreamTracks();
    revokeOutputUrl();
    webmChunksRef.current = [];
    webmBlobRef.current = null;
    framesRef.current = [];
    sessionMetaRef.current = null;
    setSessionMeta(null);
    setHasRawCapture(false);
    setHasWebmFallback(false);
    setFrameCount(0);
    setRawBytes(0);
    setElapsedSec(0);
    setCaptureDims({ width: 0, height: 0 });
    setErrorMsg('');
    setNotice('');
    setEncodeStatus('');
    setEncodeProgress(0);
    setPhase('idle');
  }, [stopWorkerAndElapsed, stopStreamTracks, revokeOutputUrl]);

  const activeSpeed = sessionMeta?.speed || speed;
  const activeMode = sessionMeta?.mode || captureMode;
  const progressPct = Math.round(encodeProgress * 100);
  const speedFill = `${(speedIndex / (TIMELAPSE_SPEEDS.length - 1)) * 100}%`;
  const presetFill = `${(presetIndex / (ENCODING_PRESETS.length - 1)) * 100}%`;

  const handleApplyUpdate = useCallback(() => {
    window.location.reload();
  }, []);

  // Auto-reload to apply a freshly synced website cache only when completely idle
  useEffect(() => {
    if (updateReady && phase === 'idle' && !hasRawCapture) {
      window.location.reload();
    }
  }, [updateReady, phase, hasRawCapture]);

  const topbarChip = encoderReady ? (
    <span className="status-chip ready">
      <CheckCircle2 size={13} />
      {offlineReady ? 'Offline Ready' : 'FFmpeg Ready'}
    </span>
  ) : ffmpegCached ? (
    <button
      type="button"
      className="status-chip ready status-chip-btn"
      onClick={handleCacheOrPreload}
      disabled={isCaching}
      title="FFmpeg is cached locally — click to initialize in memory"
    >
      <CheckCircle2 size={13} />
      {offlineReady ? 'Offline Ready' : 'FFmpeg Cached'}
    </button>
  ) : (
    <button
      type="button"
      className="status-chip status-chip-btn"
      onClick={handleCacheOrPreload}
      disabled={isCaching}
      title="Cache FFmpeg WASM locally for offline use"
    >
      {isCaching ? <Loader2 size={13} className="spin" /> : <Cpu size={13} />}
      {isCaching ? 'Caching FFmpeg...' : 'Cache FFmpeg'}
    </button>
  );

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <div className="brand-dot" />
          </div>
          <span>Timelapse</span>
        </div>
        <div className="topbar-right">
          {updateReady && (
            <button
              type="button"
              className="status-chip update status-chip-btn"
              onClick={handleApplyUpdate}
              title="New version cached — click to refresh"
            >
              <RefreshCw size={12} />
              Update
            </button>
          )}
          {topbarChip}
        </div>
      </header>

      <main className="workspace">

      {/* Stage */}
      <section className="stage-card">
        <div className={`stage-viewport ${phase === 'recording' ? 'is-recording' : ''}`}>
          <video
            ref={videoRef}
            muted
            playsInline
            autoPlay
            className={isRecordingActive && !hidePreview ? 'stage-video' : 'stage-video-hidden'}
          />

          {/* Glass HUD during recording */}
          {isRecordingActive && (
            <div className="hud-top">
              <div className="hud-pill">
                <span className={`rec-dot ${phase === 'paused' ? 'paused' : ''}`} />
                <span>{phase === 'paused' ? 'PAUSED' : 'REC'}</span>
                <span className="hud-sep">·</span>
                <span>{activeSpeed}x</span>
                <span className="hud-sep">·</span>
                <span>{formatDuration(elapsedSec)}</span>
              </div>

              <button
                type="button"
                className="hud-pill hud-btn"
                onClick={() => setHidePreview((v) => !v)}
              >
                {hidePreview ? <Eye size={13} /> : <EyeOff size={13} />}
                <span>{hidePreview ? 'Show' : 'Hide'}</span>
              </button>
            </div>
          )}

          {phase === 'idle' && (
            <div className="stage-idle">
              <button
                type="button"
                className="stage-record-orb"
                onClick={handleStart}
                aria-label="Start Recording"
              >
                <Video size={28} />
              </button>
              <div className="stage-idle-title">Record your screen</div>
              <div className="stage-idle-sub">Local MP4 · No uploads</div>
            </div>
          )}

          {isRecordingActive && hidePreview && (
            <div className="stage-hidden-note">
              <EyeOff size={22} />
              <div className="stage-hidden-clock">{formatDuration(elapsedSec)}</div>
              <span>Preview hidden</span>
            </div>
          )}

          {phase === 'encoding' && (
            <div className="stage-encode">
              <Loader2 size={28} color="#fb7185" className="spin" />
              <div className="stage-encode-title">{encodeStatus || 'Encoding MP4'}</div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${Math.max(progressPct, 4)}%` }} />
              </div>
              <div className="progress-pct">{progressPct}%</div>
            </div>
          )}

          {phase === 'done' && outputUrl && (
            <video src={outputUrl} controls playsInline className="stage-video" />
          )}

          {phase === 'error' && (
            <div className="stage-error">
              <AlertCircle size={28} color="#f87171" />
              <div className="stage-error-msg">{errorMsg || 'Something went wrong.'}</div>
            </div>
          )}
        </div>

        {/* Live Recording Footer */}
        {isRecordingActive && (
          <div className="stage-footer">
            <div className="metrics-inline">
              <span>
                Out <strong>{formatDuration(liveEstOutputSec)}</strong>
              </span>
              <span className="metrics-dot" />
              <span>
                {activeMode === 'snapshot' ? (
                  <>
                    Frames <strong>{frameCount}</strong>
                  </>
                ) : (
                  <>
                    Buffer <strong>{formatBytes(rawBytes)}</strong>
                  </>
                )}
              </span>
              {captureDims.width > 0 && (
                <>
                  <span className="metrics-dot" />
                  <strong>
                    {captureDims.width}×{captureDims.height}
                  </strong>
                </>
              )}
            </div>
            <div className="spec-chip">Space to {phase === 'paused' ? 'resume' : 'pause'}</div>
          </div>
        )}

        {/* Result Footer */}
        {phase === 'done' && (
          <div className="stage-footer">
            <div className="metrics-inline">
              <strong>MP4</strong>
              <span className="metrics-dot" />
              <strong>{formatBytes(outputSize)}</strong>
              <span className="metrics-dot" />
              <span>{activeSpeed}x</span>
              {captureDims.width > 0 && (
                <>
                  <span className="metrics-dot" />
                  <span>
                    {captureDims.width}×{captureDims.height}
                  </span>
                </>
              )}
            </div>

            <div className="stage-actions">
              {hasRawCapture && (
                <div className="reencode-group" role="group" aria-label="Re-encode preset">
                  {ENCODING_PRESETS.map((p, idx) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`seg-btn ${outputPresetId === p.id ? 'active' : ''}`}
                      onClick={() => handleReencodeWith(idx)}
                      title={`Re-encode with ${p.label}`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}

              <button type="button" className="btn btn-secondary btn-sm" onClick={handleReset}>
                <RotateCcw size={13} />
                New
              </button>

              <button type="button" className="btn btn-primary btn-sm" onClick={handleDownloadMp4}>
                <Download size={13} />
                Download
              </button>
            </div>
          </div>
        )}

        {/* Error Recovery Footer */}
        {phase === 'error' && (
          <div className="stage-footer">
            <div className="stage-actions">
              {hasRawCapture && (
                <button type="button" className="btn btn-primary btn-sm" onClick={handleRetry}>
                  <RefreshCw size={13} />
                  Retry
                </button>
              )}
              {hasWebmFallback && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleDownloadFallbackWebm}
                >
                  <Download size={13} />
                  WebM
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleReset}>
                <RotateCcw size={13} />
                Reset
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Controls */}
      <aside className="control-panel">
        <div className="cta-row">
          {!isRecordingActive ? (
            <button
              type="button"
              className="btn btn-primary btn-full"
              onClick={handleStart}
              disabled={phase === 'encoding'}
            >
              <Video size={17} />
              {phase === 'done' ? 'Record Again' : 'Start Recording'}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-flex"
                onClick={handleTogglePause}
              >
                {phase === 'paused' ? <Play size={16} /> : <Pause size={16} />}
                {phase === 'paused' ? 'Resume' : 'Pause'}
              </button>
              <button type="button" className="btn btn-primary btn-flex" onClick={handleStop}>
                <Square size={14} fill="#fff" />
                Stop
              </button>
            </>
          )}
        </div>

        {notice && <div className="inline-note">{notice}</div>}
        {errorMsg && phase === 'idle' && <div className="inline-note error">{errorMsg}</div>}

        {/* Speed Slider */}
        <div className="control-block">
          <div className="control-head">
            <span className="control-label">
              <Gauge size={14} color="#38bdf8" />
              Speed
            </span>
            <span
              className="control-value"
              style={{
                color: '#38bdf8',
                borderColor: 'rgba(56, 189, 248, 0.35)',
                background: 'rgba(56, 189, 248, 0.1)',
              }}
            >
              {speed}x
            </span>
          </div>

          <input
            type="range"
            min="0"
            max={TIMELAPSE_SPEEDS.length - 1}
            step="1"
            value={speedIndex}
            disabled={controlsLocked}
            onChange={(e) => setSpeedIndex(parseInt(e.target.value, 10))}
            className="range"
            style={{ '--slider-accent': '#38bdf8', '--fill': speedFill }}
            aria-label="Timelapse speed"
          />

          <div className="ticks-9">
            {TIMELAPSE_SPEEDS.map((s, idx) => (
              <button
                key={s}
                type="button"
                className="tick-btn align-center"
                disabled={controlsLocked}
                onClick={() => setSpeedIndex(idx)}
                style={speedIndex === idx ? { color: '#38bdf8', fontWeight: 700 } : undefined}
              >
                {s}x
              </button>
            ))}
          </div>

          <div className="chip-row">
            <span className="spec-chip">
              {captureMode === 'continuous'
                ? 'Live video'
                : `1 frame / ${formatInterval(snapshotIntervalMs)}`}
            </span>
            <span className="spec-chip">
              10m →{' '}
              <strong>
                {exampleOutputSec < 60
                  ? `${exampleOutputSec.toFixed(exampleOutputSec < 10 ? 1 : 0)}s`
                  : formatDuration(exampleOutputSec)}
              </strong>
            </span>
          </div>
        </div>

        {/* Encoding / CPU Slider */}
        <div className="control-block">
          <div className="control-head">
            <span className="control-label">
              <Cpu size={14} color={preset.accent} />
              CPU &amp; Encode
            </span>
            <span
              className="control-value"
              style={{
                color: preset.accent,
                borderColor: `${preset.accent}55`,
                background: `${preset.accent}18`,
              }}
            >
              {preset.label}
            </span>
          </div>

          <input
            type="range"
            min="0"
            max="2"
            step="1"
            value={presetIndex}
            disabled={controlsLocked}
            onChange={(e) => setPresetIndex(parseInt(e.target.value, 10))}
            className="range"
            style={{ '--slider-accent': preset.accent, '--fill': presetFill }}
            aria-label="CPU and encoding preset"
          />

          <div className="ticks-3">
            {ENCODING_PRESETS.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={`tick-btn ${idx === 0 ? 'align-left' : idx === 1 ? 'align-center' : 'align-right'}`}
                disabled={controlsLocked}
                onClick={() => setPresetIndex(idx)}
                style={presetIndex === idx ? { color: item.accent, fontWeight: 700 } : undefined}
              >
                {item.cpuLabel}
              </button>
            ))}
          </div>

          <div className="chip-row">
            <span className="spec-chip">
              Max <strong>{preset.maxHeight}p</strong>
            </span>
            <span className="spec-chip">
              x264 <strong>{preset.ffmpegPreset}</strong>
            </span>
            <span className="spec-chip">
              CRF <strong>{preset.crf}</strong>
            </span>
          </div>
        </div>

        <div className="panel-foot">
          <span>{OUTPUT_FPS} fps H.264 MP4</span>
          <span>·</span>
          <span>FFmpeg WASM</span>
        </div>
      </aside>
    </main>
    </>
  );
}
