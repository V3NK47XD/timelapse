export const OUTPUT_FPS = 30;

export const TIMELAPSE_SPEEDS = [1, 2, 5, 10, 20, 50, 100, 200, 500];

export function getCaptureMode(speed) {
  return speed <= 5 ? 'continuous' : 'snapshot';
}

export function getSnapshotIntervalMs(speed, outputFps = OUTPUT_FPS) {
  return Math.round((1000 * speed) / outputFps);
}

export const ENCODING_PRESETS = [
  {
    id: 'fast',
    label: 'Fast',
    cpuLabel: 'Low CPU',
    ffmpegPreset: 'veryfast',
    crf: 26,
    maxWidth: 1280,
    maxHeight: 720,
    jpegQuality: 0.72,
    recorderBitrate: 2_500_000,
    latencyMode: 'realtime',
    hardwarePref: 'prefer-hardware',
    gpuPower: 'low-power',
    accent: '#10b981',
  },
  {
    id: 'medium',
    label: 'Medium',
    cpuLabel: 'Balanced',
    ffmpegPreset: 'medium',
    crf: 23,
    maxWidth: 1920,
    maxHeight: 1080,
    jpegQuality: 0.85,
    recorderBitrate: 5_000_000,
    latencyMode: 'quality',
    hardwarePref: 'prefer-hardware',
    gpuPower: 'default',
    accent: '#f59e0b',
  },
  {
    id: 'slow',
    label: 'Slow',
    cpuLabel: 'High CPU',
    ffmpegPreset: 'slow',
    crf: 20,
    maxWidth: 2560,
    maxHeight: 1440,
    jpegQuality: 0.92,
    recorderBitrate: 10_000_000,
    latencyMode: 'quality',
    hardwarePref: 'prefer-hardware',
    gpuPower: 'high-performance',
    accent: '#f43f5e',
  },
];

export function computeEvenDimensions(srcWidth, srcHeight, maxWidth, maxHeight) {
  const safeW = Math.max(2, srcWidth || 1280);
  const safeH = Math.max(2, srcHeight || 720);
  const scale = Math.min(1, maxWidth / safeW, maxHeight / safeH);
  return {
    width: Math.max(2, Math.floor((safeW * scale) / 2) * 2),
    height: Math.max(2, Math.floor((safeH * scale) / 2) * 2),
  };
}

export function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatInterval(ms) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  return `${seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2)}s`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function pickRecorderMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

export function buildOutputFilename(speed, ext = 'mp4') {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return `timelapse-${speed}x-${stamp}.${ext}`;
}
