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
  Zap,
} from 'lucide-react';
import {
  OUTPUT_FPS,
  TIMELAPSE_SPEEDS,
  ENCODING_PRESETS,
  getSnapshotIntervalMs,
  computeEvenDimensions,
  formatDuration,
  formatInterval,
  formatBytes,
  buildOutputFilename,
} from '../utils/timelapseConfig';
import {
  isFFmpegCached,
  cacheFFmpegCore,
  createLiveFfmpegSession,
} from '../utils/ffmpegEncoder';
import {
  isWebCodecsSupported,
  probeLiveEncoderConfig,
  createLiveWebCodecsSession,
} from '../utils/liveWebCodecsEncoder';
import { isWebGpuAvailable } from '../utils/webgpuScaler';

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
  worker.postMessage({ intervalMs: Math.max(16, intervalMs) });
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

function describeEngine(meta) {
  if (!meta) return '';
  if (meta.engine === 'webcodecs') {
    const accel = meta.usesWebGpu ? 'WebGPU + HW H.264' : 'Live HW H.264';
    return meta.hardwareAcceleration === 'prefer-software' ? 'Live SW H.264' : accel;
  }
  return 'FFmpeg Live Chunks';
}

export default function Recorder({ offlineReady = false, updateReady = false }) {
  const [presetIndex, setPresetIndex] = useState(1); // Medium
  const [speedIndex, setSpeedIndex] = useState(3); // 10x
  const [hidePreview, setHidePreview] = useState(false);

  const [phase, setPhase] = useState('idle'); // idle | recording | paused | finalizing | done | error
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [finalizeStatus, setFinalizeStatus] = useState('');

  // Capabilities detected once on mount
  const [liveCapLabel, setLiveCapLabel] = useState('Detecting...');
  const [hasLiveGpu, setHasLiveGpu] = useState(false);
  const [ffmpegCached, setFfmpegCached] = useState(false);
  const [isCachingFfmpeg, setIsCachingFfmpeg] = useState(false);

  // Live encoding metrics
  const [elapsedSec, setElapsedSec] = useState(0);
  const [encodedFrames, setEncodedFrames] = useState(0);
  const [encodedBytes, setEncodedBytes] = useState(0);
  const [captureDims, setCaptureDims] = useState({ width: 0, height: 0 });
  const [sessionMeta, setSessionMeta] = useState(null);

  // Completed output state
  const [outputUrl, setOutputUrl] = useState('');
  const [outputSize, setOutputSize] = useState(0);

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const liveSessionRef = useRef(null);
  const workerTimerRef = useRef(null);
  const elapsedTimerRef = useRef(null);
  const startedAtRef = useRef(0);
  const pausedAccumMsRef = useRef(0);
  const pausedAtRef = useRef(0);
  const isPausedRef = useRef(false);
  const isStoppingRef = useRef(false);
  const isCapturingRef = useRef(false);
  const outputUrlRef = useRef('');
  const sessionMetaRef = useRef(null);

  const preset = ENCODING_PRESETS[presetIndex];
  const speed = TIMELAPSE_SPEEDS[speedIndex];
  const captureIntervalMs = getSnapshotIntervalMs(speed, OUTPUT_FPS);
  const isRecordingActive = phase === 'recording' || phase === 'paused';
  const controlsLocked = isRecordingActive || phase === 'finalizing';

  const exampleOutputSec = useMemo(() => (10 * 60) / speed, [speed]);
  const liveEstOutputSec = encodedFrames / OUTPUT_FPS;

  // Detect WebCodecs + WebGPU live encoding support on mount
  useEffect(() => {
    let active = true;
    async function detectCapabilities() {
      const [gpuOk, wcProbe] = await Promise.all([
        isWebGpuAvailable(),
        isWebCodecsSupported()
          ? probeLiveEncoderConfig({
              width: 1280,
              height: 720,
              preset: ENCODING_PRESETS[1],
              fps: OUTPUT_FPS,
            })
          : Promise.resolve(null),
      ]);
      if (!active) return;

      if (wcProbe && gpuOk) {
        setHasLiveGpu(true);
        setLiveCapLabel('Live · WebGPU + WebCodecs');
      } else if (wcProbe) {
        setHasLiveGpu(true);
        setLiveCapLabel('Live · WebCodecs H.264');
      } else {
        setHasLiveGpu(false);
        setLiveCapLabel('Live · FFmpeg Chunks');
      }
    }
    detectCapabilities();
    return () => {
      active = false;
    };
  }, []);

  // Keep FFmpeg WASM cached locally for offline fallback
  useEffect(() => {
    let active = true;
    async function syncFFmpegCache() {
      const cached = await isFFmpegCached();
      if (!active) return;
      if (cached) {
        setFfmpegCached(true);
        if (navigator.onLine) {
          cacheFFmpegCore().catch(() => {});
        }
        return;
      }
      if (!navigator.onLine) return;
      setIsCachingFfmpeg(true);
      try {
        await cacheFFmpegCore();
        if (active) setFfmpegCached(true);
      } catch (err) {
        console.warn('[FFmpeg] Background cache skipped:', err);
      } finally {
        if (active) setIsCachingFfmpeg(false);
      }
    }

    syncFFmpegCache();
    window.addEventListener('online', syncFFmpegCache);
    return () => {
      active = false;
      window.removeEventListener('online', syncFFmpegCache);
    };
  }, []);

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
      if (liveSessionRef.current) {
        liveSessionRef.current.abort();
        liveSessionRef.current = null;
      }
      revokeOutputUrl();
    };
  }, [stopWorkerAndElapsed, stopStreamTracks, revokeOutputUrl]);

  const captureLiveTick = useCallback(async () => {
    const session = liveSessionRef.current;
    const video = videoRef.current;
    if (!session || !video || isPausedRef.current || isStoppingRef.current || isCapturingRef.current) {
      return;
    }
    isCapturingRef.current = true;
    try {
      await session.captureFrame(video);
    } catch (err) {
      console.warn('[LiveEncoder] Frame capture skipped:', err);
    } finally {
      isCapturingRef.current = false;
    }
  }, []);

  const handleStop = useCallback(async () => {
    if (isStoppingRef.current) return;
    isStoppingRef.current = true;

    const session = liveSessionRef.current;
    if (!session) {
      isStoppingRef.current = false;
      return;
    }

    const now = Date.now();
    const pausedMs = isPausedRef.current
      ? pausedAccumMsRef.current + (now - pausedAtRef.current)
      : pausedAccumMsRef.current;
    setElapsedSec(Math.max(0, Math.floor((now - startedAtRef.current - pausedMs) / 1000)));

    stopWorkerAndElapsed();

    // Wait briefly if a frame capture is mid-flight
    let waits = 0;
    while (isCapturingRef.current && waits < 15) {
      await new Promise((r) => setTimeout(r, 25));
      waits += 1;
    }

    stopStreamTracks();
    setPhase('finalizing');
    setFinalizeStatus(
      session.engine === 'webcodecs' ? 'Finalizing MP4' : 'Finishing last chunk'
    );

    try {
      const result = await session.finalize();
      liveSessionRef.current = null;
      revokeOutputUrl();
      const url = URL.createObjectURL(result.blob);
      outputUrlRef.current = url;
      setOutputUrl(url);
      setOutputSize(result.blob.size);
      setEncodedFrames(result.encodedFrames);
      setPhase('done');
    } catch (err) {
      console.error('[Timelapse] Finalize error:', err);
      session.abort();
      liveSessionRef.current = null;
      setErrorMsg(err?.message || 'Failed to finalize MP4.');
      setPhase('error');
    } finally {
      isStoppingRef.current = false;
    }
  }, [stopWorkerAndElapsed, stopStreamTracks, revokeOutputUrl]);

  const handleStart = useCallback(async () => {
    setErrorMsg('');
    setNotice('');
    revokeOutputUrl();

    setEncodedFrames(0);
    setEncodedBytes(0);
    setElapsedSec(0);
    setCaptureDims({ width: 0, height: 0 });
    setHidePreview(false);
    isPausedRef.current = false;
    isStoppingRef.current = false;
    isCapturingRef.current = false;
    pausedAccumMsRef.current = 0;
    pausedAtRef.current = 0;

    const chosenPreset = ENCODING_PRESETS[presetIndex];
    const chosenSpeed = TIMELAPSE_SPEEDS[speedIndex];
    const intervalMs = getSnapshotIntervalMs(chosenSpeed, OUTPUT_FPS);

    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: chosenSpeed <= 2 ? { ideal: OUTPUT_FPS, max: OUTPUT_FPS } : { ideal: 15, max: 30 },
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
        if (!isStoppingRef.current && liveSessionRef.current) {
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

    const onStats = ({ encodedFrames: frames, encodedBytes: bytes }) => {
      setEncodedFrames(frames);
      setEncodedBytes(bytes);
    };

    // Prefer hardware-accelerated live WebCodecs + WebGPU scaling; fall back to chunked FFmpeg WASM
    let session = await createLiveWebCodecsSession({
      width: dims.width,
      height: dims.height,
      preset: chosenPreset,
      fps: OUTPUT_FPS,
      onStats,
      onError: (err) => {
        console.error('[WebCodecs] Encoder error:', err);
        setErrorMsg(err?.message || 'Live encoder error.');
      },
    });

    if (!session) {
      session = createLiveFfmpegSession({
        width: dims.width,
        height: dims.height,
        preset: chosenPreset,
        fps: OUTPUT_FPS,
        batchSize: 60,
        onStatus: (msg) => setFinalizeStatus(msg),
        onStats,
      });
    }

    liveSessionRef.current = session;

    const meta = {
      engine: session.engine,
      usesWebGpu: session.usesWebGpu,
      hardwareAcceleration: session.hardwareAcceleration,
      speed: chosenSpeed,
      preset: chosenPreset,
      intervalMs,
      dims,
    };
    sessionMetaRef.current = meta;
    setSessionMeta(meta);

    // Grab an immediate frame so short recordings always have content
    setTimeout(() => {
      if (!isStoppingRef.current && !isPausedRef.current) {
        captureLiveTick();
      }
    }, 100);

    workerTimerRef.current = createWorkerTimer(intervalMs, captureLiveTick);

    startedAtRef.current = Date.now();
    elapsedTimerRef.current = setInterval(() => {
      if (isPausedRef.current) return;
      const elapsed = Math.floor(
        (Date.now() - startedAtRef.current - pausedAccumMsRef.current) / 1000
      );
      setElapsedSec(Math.max(0, elapsed));
    }, 250);

    setPhase('recording');
  }, [presetIndex, speedIndex, revokeOutputUrl, handleStop, captureLiveTick]);

  const handleTogglePause = useCallback(() => {
    if (!liveSessionRef.current) return;
    if (!isPausedRef.current) {
      isPausedRef.current = true;
      pausedAtRef.current = Date.now();
      setPhase('paused');
    } else {
      isPausedRef.current = false;
      pausedAccumMsRef.current += Date.now() - pausedAtRef.current;
      pausedAtRef.current = 0;
      setPhase('recording');
    }
  }, []);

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

  const handleDownloadMp4 = useCallback(() => {
    if (!outputUrl) return;
    const a = document.createElement('a');
    a.href = outputUrl;
    a.download = buildOutputFilename(sessionMeta?.speed || speed, 'mp4');
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [outputUrl, sessionMeta, speed]);

  const handleReset = useCallback(() => {
    stopWorkerAndElapsed();
    stopStreamTracks();
    if (liveSessionRef.current) {
      liveSessionRef.current.abort();
      liveSessionRef.current = null;
    }
    revokeOutputUrl();
    sessionMetaRef.current = null;
    setSessionMeta(null);
    setEncodedFrames(0);
    setEncodedBytes(0);
    setElapsedSec(0);
    setCaptureDims({ width: 0, height: 0 });
    setErrorMsg('');
    setNotice('');
    setFinalizeStatus('');
    setPhase('idle');
  }, [stopWorkerAndElapsed, stopStreamTracks, revokeOutputUrl]);

  const handleApplyUpdate = useCallback(() => {
    window.location.reload();
  }, []);

  useEffect(() => {
    if (updateReady && phase === 'idle') {
      window.location.reload();
    }
  }, [updateReady, phase]);

  const activeSpeed = sessionMeta?.speed || speed;
  const activeEngineLabel = describeEngine(sessionMeta);
  const speedFill = `${(speedIndex / (TIMELAPSE_SPEEDS.length - 1)) * 100}%`;
  const presetFill = `${(presetIndex / (ENCODING_PRESETS.length - 1)) * 100}%`;

  const topbarChip = hasLiveGpu ? (
    <span className="status-chip ready" title="Live hardware-accelerated encoding enabled">
      <Zap size={12} />
      {offlineReady ? 'Offline · Live GPU' : 'Live GPU Ready'}
    </span>
  ) : ffmpegCached ? (
    <span className="status-chip ready">
      <CheckCircle2 size={13} />
      {offlineReady ? 'Offline Ready' : 'FFmpeg Cached'}
    </span>
  ) : (
    <span className="status-chip">
      {isCachingFfmpeg ? <Loader2 size={12} className="spin" /> : <Cpu size={12} />}
      {isCachingFfmpeg ? 'Caching...' : 'FFmpeg Fallback'}
    </span>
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

            {isRecordingActive && (
              <div className="hud-top">
                <div className="hud-pill">
                  <span className={`rec-dot ${phase === 'paused' ? 'paused' : ''}`} />
                  <span>{phase === 'paused' ? 'PAUSED' : 'LIVE'}</span>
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
                <div className="stage-idle-sub">Live encoding · Instant MP4</div>
              </div>
            )}

            {isRecordingActive && hidePreview && (
              <div className="stage-hidden-note">
                <EyeOff size={22} />
                <div className="stage-hidden-clock">{formatDuration(elapsedSec)}</div>
                <span>Preview hidden</span>
              </div>
            )}

            {phase === 'finalizing' && (
              <div className="stage-encode">
                <Loader2 size={28} color="#fb7185" className="spin" />
                <div className="stage-encode-title">{finalizeStatus || 'Finalizing MP4'}</div>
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

          {/* Live Encoding Footer */}
          {isRecordingActive && (
            <div className="stage-footer">
              <div className="metrics-inline">
                <span>
                  Out <strong>{formatDuration(liveEstOutputSec)}</strong>
                </span>
                <span className="metrics-dot" />
                <span>
                  Encoded <strong>{encodedFrames}</strong>
                </span>
                <span className="metrics-dot" />
                <strong>{formatBytes(encodedBytes)}</strong>
                {captureDims.width > 0 && (
                  <>
                    <span className="metrics-dot" />
                    <span>
                      {captureDims.width}×{captureDims.height}
                    </span>
                  </>
                )}
              </div>
              <div className="spec-chip">{activeEngineLabel || 'Space to pause'}</div>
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
                {activeEngineLabel && (
                  <>
                    <span className="metrics-dot" />
                    <span>{activeEngineLabel}</span>
                  </>
                )}
              </div>

              <div className="stage-actions">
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

          {phase === 'error' && (
            <div className="stage-footer">
              <div className="stage-actions">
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
                disabled={phase === 'finalizing'}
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
                1 frame / <strong>{formatInterval(captureIntervalMs)}</strong>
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
                CPU &amp; Quality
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
              aria-label="CPU and quality preset"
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
                <strong>{(preset.recorderBitrate / 1_000_000).toFixed(1)} Mbps</strong>
              </span>
              <span className="spec-chip">
                <strong>{OUTPUT_FPS} fps</strong>
              </span>
            </div>
          </div>

          <div className="panel-foot">
            <span>{liveCapLabel}</span>
          </div>
        </aside>
      </main>
    </>
  );
}
