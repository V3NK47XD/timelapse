/**
 * Lightweight WebGPU bilinear scaler for live screen-capture frames.
 * Uses `importExternalTexture` + WGSL fullscreen triangle to downscale on GPU
 * into an even-dimensioned canvas ready for WebCodecs `new VideoFrame(canvas)`.
 * Gracefully returns `null` if WebGPU isn't available or fails to initialize.
 */
const SCALE_SHADER = /* wgsl */ `
@group(0) @binding(0) var mySampler: sampler;
@group(0) @binding(1) var myTexture: texture_external;

struct VertexOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0)
  );
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var out: VertexOut;
  out.pos = vec4f(positions[idx], 0.0, 1.0);
  out.uv = uvs[idx];
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4f {
  return textureSampleBaseClampToEdge(myTexture, mySampler, in.uv);
}
`;

export async function isWebGpuAvailable() {
  if (typeof navigator === 'undefined' || !navigator.gpu) return false;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

export async function createWebGpuScaler({ width, height, powerPreference = 'default' }) {
  if (typeof navigator === 'undefined' || !navigator.gpu) return null;

  let device = null;
  let lost = false;

  try {
    const adapterOpts =
      powerPreference && powerPreference !== 'default' ? { powerPreference } : undefined;
    const adapter = await navigator.gpu.requestAdapter(adapterOpts);
    if (!adapter) return null;

    device = await adapter.requestDevice();
    device.lost.then(() => {
      lost = true;
    });

    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(width, height)
        : Object.assign(document.createElement('canvas'), { width, height });

    const context = canvas.getContext('webgpu');
    if (!context) {
      device.destroy();
      return null;
    }

    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({
      device,
      format,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });

    const module = device.createShaderModule({ code: SCALE_SHADER });
    const pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });

    const sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    return {
      canvas,
      isAlive() {
        return !lost;
      },
      render(video) {
        if (lost) throw new Error('WebGPU device lost');

        const externalTexture = device.importExternalTexture({ source: video });
        const bindGroup = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: sampler },
            { binding: 1, resource: externalTexture },
          ],
        });

        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: context.getCurrentTexture().createView(),
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.draw(3);
        pass.end();

        device.queue.submit([encoder.finish()]);
        return canvas;
      },
      destroy() {
        lost = true;
        try {
          device.destroy();
        } catch {
          // Ignore destroy errors
        }
      },
    };
  } catch {
    if (device) {
      try {
        device.destroy();
      } catch {
        // Ignore
      }
    }
    return null;
  }
}
