import { FFmpeg } from '@ffmpeg/ffmpeg';
import { OUTPUT_FPS } from './timelapseConfig';

const CORE_VERSION = '0.12.10';
const FFMPEG_CACHE_PREFIX = 'timelapse-ffmpeg-';
const FFMPEG_CACHE_NAME = `${FFMPEG_CACHE_PREFIX}${CORE_VERSION}`;

const CORE_CDN_BASES = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
];

const CORE_FILES = [
  { name: 'ffmpeg-core.js', mime: 'text/javascript' },
  { name: 'ffmpeg-core.wasm', mime: 'application/wasm' },
];

let ffmpegInstance = null;
let loadPromise = null;
let cachePromise = null;
let currentProgressHandler = null;
let currentLogHandler = null;

function cacheKeyFor(name) {
  // Stable canonical same-origin key inside Cache Storage so any CDN mirror hits the same entry
  const origin = typeof self !== 'undefined' && self.location ? self.location.origin : 'https://local.timelapse';
  return `${origin}/__ffmpeg_cache__/${CORE_VERSION}/${name}`;
}

async function cleanupOldFFmpegCaches() {
  if (typeof caches === 'undefined') return;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith(FFMPEG_CACHE_PREFIX) && k !== FFMPEG_CACHE_NAME)
        .map((k) => caches.delete(k))
    );
  } catch {
    // Ignore storage cleanup errors
  }
}

/**
 * Checks whether both FFmpeg core files are already persisted in local Cache Storage.
 */
export async function isFFmpegCached() {
  if (typeof caches === 'undefined') return false;
  try {
    const cache = await caches.open(FFMPEG_CACHE_NAME);
    const matches = await Promise.all(
      CORE_FILES.map((file) => cache.match(cacheKeyFor(file.name)))
    );
    return matches.every(Boolean);
  } catch {
    return false;
  }
}

async function fetchAndCacheFile(cache, file, baseURL) {
  const remoteURL = `${baseURL}/${file.name}`;
  const resp = await fetch(remoteURL, { mode: 'cors', cache: 'no-cache' });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} for ${file.name}`);
  }
  const buffer = await resp.arrayBuffer();
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`Empty response for ${file.name}`);
  }

  const headers = new Headers({
    'Content-Type': file.mime,
    'Content-Length': String(buffer.byteLength),
    'X-FFmpeg-Source': remoteURL,
  });
  const etag = resp.headers.get('etag');
  if (etag) headers.set('X-FFmpeg-Etag', etag);

  const stored = new Response(buffer, { status: 200, headers });
  if (cache) {
    await cache.put(cacheKeyFor(file.name), stored.clone());
  }
  return new Blob([buffer], { type: file.mime });
}

/**
 * Lightweight online check: compares cached ETag against CDN HEAD header.
 * Returns true if the remote file appears to have changed.
 */
async function checkRemoteChanged(cache, file) {
  try {
    const cached = await cache.match(cacheKeyFor(file.name));
    if (!cached) return true;
    const storedEtag = cached.headers.get('x-ffmpeg-etag');
    const sourceUrl = cached.headers.get('x-ffmpeg-source');
    if (!storedEtag || !sourceUrl) return false;

    const head = await fetch(sourceUrl, { method: 'HEAD', mode: 'cors', cache: 'no-store' });
    if (!head.ok) return false;
    const remoteEtag = head.headers.get('etag');
    if (!remoteEtag) return false;
    return remoteEtag !== storedEtag;
  } catch {
    // Offline or CORS HEAD blocked — keep using valid local cache
    return false;
  }
}

/**
 * Downloads (or refreshes if changed online) FFmpeg core files into local Cache Storage.
 * Safe to call repeatedly — deduplicated via `cachePromise`.
 */
export async function cacheFFmpegCore({ onStatus, forceRefresh = false } = {}) {
  if (cachePromise) return cachePromise;

  cachePromise = (async () => {
    const hasCacheApi = typeof caches !== 'undefined';
    const cache = hasCacheApi ? await caches.open(FFMPEG_CACHE_NAME) : null;

    if (cache) {
      await cleanupOldFFmpegCaches();
    }

    const alreadyCached = hasCacheApi ? await isFFmpegCached() : false;
    if (alreadyCached && !forceRefresh) {
      if (typeof navigator !== 'undefined' && navigator.onLine && cache) {
        const changes = await Promise.all(
          CORE_FILES.map((file) => checkRemoteChanged(cache, file))
        );
        if (!changes.some(Boolean)) {
          return true;
        }
        onStatus?.('Updating cached FFmpeg');
      } else {
        return true;
      }
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (alreadyCached) return true;
      throw new Error('Offline — connect once to cache FFmpeg locally.');
    }

    onStatus?.('Caching FFmpeg locally');
    let lastError = null;
    for (const baseURL of CORE_CDN_BASES) {
      try {
        await Promise.all(
          CORE_FILES.map((file) => fetchAndCacheFile(cache, file, baseURL))
        );
        return true;
      } catch (err) {
        lastError = err;
        console.warn(`[FFmpeg Cache] Failed from ${baseURL}:`, err);
      }
    }

    // If refresh failed but we already have a working local copy, keep it
    if (alreadyCached) return true;
    throw new Error(
      `Failed to cache FFmpeg WASM. ${lastError?.message || 'Check connection and retry.'}`
    );
  })();

  try {
    return await cachePromise;
  } finally {
    cachePromise = null;
  }
}

async function getCoreBlobURLs({ onStatus }) {
  const hasCacheApi = typeof caches !== 'undefined';

  if (hasCacheApi) {
    const cache = await caches.open(FFMPEG_CACHE_NAME);
    const cachedPairs = await Promise.all(
      CORE_FILES.map(async (file) => ({
        file,
        resp: await cache.match(cacheKeyFor(file.name)),
      }))
    );

    if (cachedPairs.every((p) => Boolean(p.resp))) {
      // Serve immediately from local Cache Storage (works 100% offline!)
      const urls = {};
      for (const { file, resp } of cachedPairs) {
        const blob = new Blob([await resp.arrayBuffer()], { type: file.mime });
        urls[file.name] = URL.createObjectURL(blob);
      }
      return urls;
    }

    // Not cached yet — fetch and cache persistently
    await cacheFFmpegCore({ onStatus });
    const urls = {};
    for (const file of CORE_FILES) {
      const resp = await cache.match(cacheKeyFor(file.name));
      if (!resp) {
        throw new Error(`Missing cached file: ${file.name}`);
      }
      const blob = new Blob([await resp.arrayBuffer()], { type: file.mime });
      urls[file.name] = URL.createObjectURL(blob);
    }
    return urls;
  }

  // Fallback for browsers without Cache Storage API
  let lastError = null;
  for (const baseURL of CORE_CDN_BASES) {
    try {
      onStatus?.('Loading FFmpeg WASM');
      const urls = {};
      for (const file of CORE_FILES) {
        const blob = await fetchAndCacheFile(null, file, baseURL);
        urls[file.name] = URL.createObjectURL(blob);
      }
      return urls;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Failed to load FFmpeg WASM. ${lastError?.message || 'Check connection.'}`
  );
}

/**
 * Lazily loads single-threaded @ffmpeg/core from local Cache Storage (downloading once if missing).
 * Runs on GitHub Pages without COOP/COEP headers or SharedArrayBuffer.
 */
export async function ensureFFmpegLoaded({ onStatus } = {}) {
  if (ffmpegInstance && ffmpegInstance.loaded) {
    return ffmpegInstance;
  }
  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = (async () => {
    const urls = await getCoreBlobURLs({ onStatus });
    const ffmpeg = new FFmpeg();

    ffmpeg.on('progress', ({ progress }) => {
      if (currentProgressHandler) {
        currentProgressHandler(Math.max(0, Math.min(1, progress || 0)));
      }
    });

    ffmpeg.on('log', ({ message }) => {
      if (currentLogHandler) {
        currentLogHandler(message);
      }
    });

    onStatus?.('Initializing encoder');
    await ffmpeg.load({
      coreURL: urls['ffmpeg-core.js'],
      wasmURL: urls['ffmpeg-core.wasm'],
    });
    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await loadPromise;
  } catch (err) {
    loadPromise = null;
    throw err;
  }
}

export function isFFmpegLoaded() {
  return Boolean(ffmpegInstance && ffmpegInstance.loaded);
}

/**
 * Creates a live chunked FFmpeg WASM encoding session for browsers without
 * WebCodecs H.264 support. Encodes rolling batches of frames into MP4 segments
 * during recording, then concatenates them near-instantly with `-c copy` on Stop.
 */
export function createLiveFfmpegSession({
  width,
  height,
  preset,
  fps = OUTPUT_FPS,
  batchSize = 60,
  onStatus,
  onStats,
}) {
  let pendingFrames = [];
  let segments = [];
  let encodedFrames = 0;
  let encodedBytes = 0;
  let segmentIndex = 0;
  let chain = Promise.resolve();
  let aborted = false;

  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
  const ctx = canvas.getContext('2d', { alpha: false });

  async function encodeBatch(blobs) {
    if (aborted || blobs.length === 0) return;
    const ffmpeg = await ensureFFmpegLoaded({ onStatus });
    if (aborted) return;

    const segName = `seg_${String(segmentIndex).padStart(4, '0')}.mp4`;
    segmentIndex += 1;

    const written = [];
    try {
      for (let i = 0; i < blobs.length; i += 1) {
        const name = `b_${segmentIndex}_${String(i + 1).padStart(4, '0')}.jpg`;
        const buf = new Uint8Array(await blobs[i].arrayBuffer());
        await ffmpeg.writeFile(name, buf);
        written.push(name);
      }

      const args = [
        '-framerate',
        String(fps),
        '-i',
        `b_${segmentIndex}_%04d.jpg`,
        '-vf',
        `scale=${width}:${height}`,
        '-c:v',
        'libx264',
        '-preset',
        preset.ffmpegPreset,
        '-crf',
        String(preset.crf),
        '-pix_fmt',
        'yuv420p',
        '-g',
        String(fps * 2),
        '-sc_threshold',
        '0',
        '-video_track_timescale',
        '15360',
        '-y',
        segName,
      ];

      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) {
        throw new Error(`FFmpeg segment encode failed (code ${exitCode}).`);
      }

      const segData = await ffmpeg.readFile(segName);
      encodedBytes += segData.byteLength || segData.length || 0;
      encodedFrames += blobs.length;
      segments.push(segName);
      onStats?.({ encodedFrames, encodedBytes });
    } finally {
      for (const file of written) {
        await safeDelete(ffmpeg, file);
      }
    }
  }

  function scheduleFlush() {
    if (pendingFrames.length === 0) return;
    const batch = pendingFrames;
    pendingFrames = [];
    chain = chain.then(() => encodeBatch(batch));
  }

  async function frameToJpegBlob(video) {
    ctx.drawImage(video, 0, 0, width, height);
    if (typeof canvas.convertToBlob === 'function') {
      return canvas.convertToBlob({ type: 'image/jpeg', quality: preset.jpegQuality });
    }
    return new Promise((resolve) => {
      canvas.toBlob(resolve, 'image/jpeg', preset.jpegQuality);
    });
  }

  return {
    engine: 'ffmpeg-live',
    usesWebGpu: false,
    scalerMode: 'canvas2d',
    get encodedFrames() {
      return encodedFrames;
    },
    get encodedBytes() {
      return encodedBytes;
    },
    async captureFrame(video) {
      if (aborted || !video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return false;
      }
      const blob = await frameToJpegBlob(video);
      if (!blob || aborted) return false;
      pendingFrames.push(blob);
      if (pendingFrames.length >= batchSize) {
        scheduleFlush();
      }
      return true;
    },
    async finalize() {
      scheduleFlush();
      await chain;

      if (aborted) throw new Error('Recording aborted.');
      if (segments.length === 0) {
        throw new Error('No frames captured.');
      }

      const ffmpeg = await ensureFFmpegLoaded({ onStatus });
      const outputName = 'live_final.mp4';
      const concatName = 'live_concat.txt';

      try {
        let finalFile = segments[0];
        if (segments.length > 1) {
          onStatus?.('Merging live segments');
          const listContent = segments.map((s) => `file '${s}'`).join('\n');
          await ffmpeg.writeFile(concatName, new TextEncoder().encode(listContent));
          const exitCode = await ffmpeg.exec([
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            concatName,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            '-y',
            outputName,
          ]);
          if (exitCode !== 0) {
            throw new Error(`FFmpeg concat failed (code ${exitCode}).`);
          }
          finalFile = outputName;
        }

        const data = await ffmpeg.readFile(finalFile);
        const mp4Bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data);
        return {
          blob: new Blob([mp4Bytes], { type: 'video/mp4' }),
          encodedFrames,
        };
      } finally {
        await safeDelete(ffmpeg, concatName);
        await safeDelete(ffmpeg, outputName);
        for (const s of segments) {
          await safeDelete(ffmpeg, s);
        }
        segments = [];
      }
    },
    abort() {
      aborted = true;
      pendingFrames = [];
      if (ffmpegInstance && ffmpegInstance.loaded && segments.length > 0) {
        const toDelete = [...segments];
        segments = [];
        chain = chain.then(async () => {
          for (const s of toDelete) {
            await safeDelete(ffmpegInstance, s);
          }
        });
      }
    },
  };
}

async function safeDelete(ffmpeg, filename) {
  try {
    await ffmpeg.deleteFile(filename);
  } catch {
    // Ignore missing virtual files
  }
}

export async function encodeTimelapse({
  mode,
  webmBlob,
  frames,
  speed,
  preset,
  outputFps = OUTPUT_FPS,
  onStatus,
  onProgress,
  onLog,
}) {
  const ffmpeg = await ensureFFmpegLoaded({ onStatus });

  currentProgressHandler = onProgress || null;
  currentLogHandler = onLog || null;

  const outputName = 'output.mp4';
  const writtenFiles = [];

  try {
    onProgress?.(0);

    if (mode === 'continuous') {
      if (!webmBlob || webmBlob.size === 0) {
        throw new Error('No video data captured.');
      }

      const inputName = 'input.webm';
      onStatus?.('Preparing video');
      const bytes = new Uint8Array(await webmBlob.arrayBuffer());
      await ffmpeg.writeFile(inputName, bytes);
      writtenFiles.push(inputName);

      const filters = [];
      if (speed > 1) filters.push(`setpts=PTS/${speed}`);
      filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');

      const args = [
        '-i',
        inputName,
        '-vf',
        filters.join(','),
        '-r',
        String(outputFps),
        '-c:v',
        'libx264',
        '-preset',
        preset.ffmpegPreset,
        '-crf',
        String(preset.crf),
        '-pix_fmt',
        'yuv420p',
        '-an',
        '-movflags',
        '+faststart',
        '-y',
        outputName,
      ];

      onStatus?.(`Encoding MP4 · ${speed}x`);
      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with code ${exitCode}.`);
      }
    } else {
      if (!frames || frames.length === 0) {
        throw new Error('No frames captured.');
      }

      onStatus?.(`Writing ${frames.length} frames`);
      for (let i = 0; i < frames.length; i += 1) {
        const name = `frame_${String(i + 1).padStart(6, '0')}.jpg`;
        const buf = new Uint8Array(await frames[i].arrayBuffer());
        await ffmpeg.writeFile(name, buf);
        writtenFiles.push(name);
      }

      const args = [
        '-framerate',
        String(outputFps),
        '-i',
        'frame_%06d.jpg',
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v',
        'libx264',
        '-preset',
        preset.ffmpegPreset,
        '-crf',
        String(preset.crf),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-y',
        outputName,
      ];

      onStatus?.(`Encoding ${frames.length} frames`);
      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with code ${exitCode}.`);
      }
    }

    onStatus?.('Finalizing');
    const data = await ffmpeg.readFile(outputName);
    const mp4Bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data);
    onProgress?.(1);
    return new Blob([mp4Bytes], { type: 'video/mp4' });
  } finally {
    currentProgressHandler = null;
    currentLogHandler = null;
    await safeDelete(ffmpeg, outputName);
    for (const file of writtenFiles) {
      await safeDelete(ffmpeg, file);
    }
  }
}
