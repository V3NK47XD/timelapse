import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { OUTPUT_FPS } from './timelapseConfig';
import { createWebGpuScaler } from './webgpuScaler';

function getCodecCandidates(width, height) {
  const maxDim = Math.max(width, height);
  if (maxDim > 1920) {
    return ['avc1.640033', 'avc1.640032', 'avc1.4d0033', 'avc1.420033'];
  }
  if (maxDim > 1280) {
    return ['avc1.64002a', 'avc1.640028', 'avc1.4d002a', 'avc1.420028'];
  }
  return ['avc1.64001f', 'avc1.4d001f', 'avc1.42001f'];
}

export function isWebCodecsSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.VideoEncoder === 'function' &&
    typeof window.VideoFrame === 'function'
  );
}

/**
 * Finds the best supported live H.264 WebCodecs config for the requested
 * dimensions and CPU/quality preset. Prefers hardware/GPU encoding when available.
 */
export async function probeLiveEncoderConfig({ width, height, preset, fps = OUTPUT_FPS }) {
  if (!isWebCodecsSupported()) return null;

  const codecs = getCodecCandidates(width, height);
  const hwPrefs = [preset.hardwarePref || 'prefer-hardware', 'no-preference', 'prefer-software'];
  const latencyModes =
    preset.latencyMode === 'quality' ? ['quality', 'realtime'] : ['realtime', 'quality'];

  for (const hardwareAcceleration of hwPrefs) {
    for (const latencyMode of latencyModes) {
      for (const codec of codecs) {
        const config = {
          codec,
          width,
          height,
          bitrate: preset.recorderBitrate,
          framerate: fps,
          hardwareAcceleration,
          latencyMode,
          avc: { format: 'avc' },
        };
        try {
          const support = await VideoEncoder.isConfigSupported(config);
          if (support?.supported) {
            return {
              config: support.config || config,
              hardwareAcceleration,
              codec,
            };
          }
        } catch {
          // Try next candidate
        }
      }
    }
  }

  return null;
}

/**
 * Creates a live MP4 encoding session using WebCodecs (`VideoEncoder`) + `mp4-muxer`,
 * optionally accelerated with a WebGPU bilinear scaling pass for resized frames.
 * Every captured frame is encoded & muxed immediately during recording so Stop
 * finalizes almost instantaneously.
 */
export async function createLiveWebCodecsSession({
  width,
  height,
  preset,
  fps = OUTPUT_FPS,
  onStats,
  onError,
}) {
  const probed = await probeLiveEncoderConfig({ width, height, preset, fps });
  if (!probed) return null;

  let encodedFrames = 0;
  let encodedBytes = 0;
  let submittedFrames = 0;
  let fatalError = null;
  let closed = false;

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
      frameRate: fps,
    },
    fastStart: 'in-memory',
  });

  const encoder = new VideoEncoder({
    output(chunk, meta) {
      if (closed) return;
      muxer.addVideoChunk(chunk, meta);
      encodedFrames += 1;
      encodedBytes += chunk.byteLength;
      onStats?.({ encodedFrames, encodedBytes });
    },
    error(err) {
      fatalError = err;
      onError?.(err);
    },
  });

  encoder.configure(probed.config);

  // Initialize optional WebGPU scaler for GPU-accelerated resize
  let webgpuScaler = await createWebGpuScaler({
    width,
    height,
    powerPreference: preset.gpuPower,
  });
  let scalerMode = webgpuScaler ? 'webgpu' : 'canvas2d';

  // Fallback 2D canvas scaler if WebGPU unavailable or lost
  let canvas2d = null;
  let ctx2d = null;
  function renderCanvas2d(video) {
    if (!canvas2d) {
      canvas2d =
        typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(width, height)
          : Object.assign(document.createElement('canvas'), { width, height });
      ctx2d = canvas2d.getContext('2d', { alpha: false });
    }
    ctx2d.drawImage(video, 0, 0, width, height);
    return canvas2d;
  }

  const frameDurationUs = Math.round(1_000_000 / fps);
  const keyFrameInterval = fps * 2; // keyframe every 2s for crisp seeking

  function buildFrame(video, timestampUs) {
    // True zero-copy when source already matches target even dimensions
    if (video.videoWidth === width && video.videoHeight === height) {
      return new VideoFrame(video, {
        timestamp: timestampUs,
        duration: frameDurationUs,
      });
    }

    if (webgpuScaler && webgpuScaler.isAlive()) {
      try {
        const scaled = webgpuScaler.render(video);
        return new VideoFrame(scaled, {
          timestamp: timestampUs,
          duration: frameDurationUs,
        });
      } catch (err) {
        console.warn('[WebGPU Scaler] Falling back to 2D canvas:', err);
        webgpuScaler.destroy();
        webgpuScaler = null;
        scalerMode = 'canvas2d';
      }
    }

    const scaled = renderCanvas2d(video);
    return new VideoFrame(scaled, {
      timestamp: timestampUs,
      duration: frameDurationUs,
    });
  }

  return {
    engine: 'webcodecs',
    usesWebGpu: Boolean(webgpuScaler),
    hardwareAcceleration: probed.hardwareAcceleration,
    codec: probed.codec,
    get scalerMode() {
      return scalerMode;
    },
    get encodedFrames() {
      return encodedFrames;
    },
    get encodedBytes() {
      return encodedBytes;
    },
    captureFrame(video) {
      if (closed || fatalError) return false;
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return false;
      }
      // Prevent runaway queue growth if encoder falls behind
      if (encoder.encodeQueueSize > 8) {
        return false;
      }

      const timestampUs = Math.round((submittedFrames * 1_000_000) / fps);
      let frame = null;
      try {
        frame = buildFrame(video, timestampUs);
        const keyFrame = submittedFrames % keyFrameInterval === 0;
        encoder.encode(frame, { keyFrame });
        submittedFrames += 1;
        return true;
      } finally {
        if (frame) {
          frame.close();
        }
      }
    },
    async finalize() {
      if (closed) {
        throw new Error('Encoder session already closed.');
      }
      if (fatalError) {
        throw fatalError;
      }
      if (submittedFrames === 0) {
        this.abort();
        throw new Error('No frames captured.');
      }

      await encoder.flush();
      if (fatalError) {
        this.abort();
        throw fatalError;
      }

      muxer.finalize();
      closed = true;

      if (webgpuScaler) {
        webgpuScaler.destroy();
        webgpuScaler = null;
      }
      try {
        encoder.close();
      } catch {
        // Ignore close errors
      }

      return {
        blob: new Blob([target.buffer], { type: 'video/mp4' }),
        encodedFrames,
      };
    },
    abort() {
      if (closed) return;
      closed = true;
      if (webgpuScaler) {
        webgpuScaler.destroy();
        webgpuScaler = null;
      }
      try {
        encoder.close();
      } catch {
        // Ignore
      }
    },
  };
}
