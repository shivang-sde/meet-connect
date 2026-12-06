// ─────────────────────────────────────────────────────────────
// src/media/backgroundBlur.js  —  your camera background: blur, a colour or a picture
// ─────────────────────────────────────────────────────────────
// Runs on this device only (nothing is uploaded): Google MediaPipe's selfie
// segmenter finds the person in each frame; behind them goes the blurred room,
// a plain colour or a picture, and the result goes out as a new camera track.
//   createBlurredTrack(cameraTrack) → { track, input, stop() }
//   blurProcessor()                 → a LiveKit track processor (meetings)
//   bgPref() / setBgPref({ mode, color, image })   mode: none · blur · color · image
//                                   (kept on this browser; a change shows at once — no restart)
//   blurPref / setBlurPref          → an effect on / off (blur), as before
// The wasm runtime and the model are served from /mediapipe (public/).
// ─────────────────────────────────────────────────────────────

const KEY = 'allatone.camera.blur';
const BG_KEY = 'allatone.camera.bg';
const EVENT = 'allatone-blur';
const MODES = ['none', 'blur', 'color', 'image'];
function readBg() {
  try {
    const v = JSON.parse(localStorage.getItem(BG_KEY) || 'null');
    if (v && MODES.includes(v.mode)) return { mode: v.mode, color: v.color || '#1e3a5f', image: v.image || null };
    return { mode: localStorage.getItem(KEY) === '1' ? 'blur' : 'none', color: '#1e3a5f', image: null };   // the old on / off blur
  } catch { return { mode: 'none', color: '#1e3a5f', image: null }; }
}
let bg = readBg();
let bgImg = null;   // the picture, ready to draw
const loadImg = () => {
  bgImg = null;
  if (bg.mode !== 'image' || !bg.image) return;
  const im = new Image(); im.onload = () => { bgImg = im; }; im.src = bg.image;
};
loadImg();
export const bgPref = () => bg;
export function setBgPref(next) {
  bg = { ...bg, ...next };
  if (bg.mode === 'image' && !bg.image) bg.mode = 'none';
  try { localStorage.setItem(BG_KEY, JSON.stringify(bg)); localStorage.setItem(KEY, bg.mode === 'none' ? '0' : '1'); } catch { /* private mode / too big */ }
  loadImg();
  window.dispatchEvent(new Event(EVENT));
}
export const blurPref = () => bg.mode !== 'none';
export function setBlurPref(on) { setBgPref({ mode: on ? (bg.mode !== 'none' ? bg.mode : 'blur') : 'none' }); }
// an uploaded picture → a small JPEG (fits this browser's storage) — a data: URL
export function pictureToBackground(file, max = 1280) {
  return new Promise((resolve, reject) => {
    if (!/^image\//.test(file?.type || '')) { reject(new Error('Choose a picture (JPG, PNG, WebP)')); return; }
    const url = URL.createObjectURL(file); const im = new Image();
    im.onload = () => {
      const k = Math.min(1, max / Math.max(im.width, im.height));
      const c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That picture couldn’t be opened')); };
    im.src = url;
  });
}
export const onBlurPref = (fn) => { window.addEventListener(EVENT, fn); return () => window.removeEventListener(EVENT, fn); };
export const blurSupported = () => typeof HTMLCanvasElement !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream && typeof WebAssembly === 'object';

// One segmenter for the page (GPU when it can, else CPU)
let segP = null;
function segmenter() {
  if (!segP) {
    segP = (async () => {
      const { FilesetResolver, ImageSegmenter } = await import('@mediapipe/tasks-vision');
      const files = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
      const make = (delegate) => ImageSegmenter.createFromOptions(files, {
        baseOptions: { modelAssetPath: '/mediapipe/selfie_segmenter.tflite', delegate },
        runningMode: 'VIDEO', outputCategoryMask: false, outputConfidenceMasks: true,
      });
      try { return await make('GPU'); } catch { return make('CPU'); }
    })().catch((e) => { segP = null; throw e; });
  }
  return segP;
}

const SEG_W = 256;      // the model works on a small copy of the frame
const BLUR_PX = 14;

export async function createBlurredTrack(input) {
  const seg = await segmenter();
  const s = input.getSettings?.() || {};
  const W = s.width || 1280; const H = s.height || 720;
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.srcObject = new MediaStream([input]);
  await video.play().catch(() => {});

  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const ctx = out.getContext('2d');
  const fg = document.createElement('canvas'); fg.width = W; fg.height = H;
  const fctx = fg.getContext('2d');
  const sw = SEG_W; const sh = Math.max(16, Math.round((SEG_W * H) / W));
  const small = document.createElement('canvas'); small.width = sw; small.height = sh;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  const mask = document.createElement('canvas'); mask.width = sw; mask.height = sh;
  const mctx = mask.getContext('2d');
  const img = mctx.createImageData(sw, sh);

  let live = true; let last = -1;
  const draw = () => {
    if (!live) return;
    if (video.readyState >= 2) {
      // 1. where is the person (confidence 0…1 per pixel of the small copy)
      sctx.drawImage(video, 0, 0, sw, sh);
      let t = performance.now(); if (t <= last) t = last + 1; last = t;
      try {
        const r = seg.segmentForVideo(small, t);
        const m = r.confidenceMasks?.[0];
        if (m) {
          const a = m.getAsFloat32Array();
          for (let i = 0; i < a.length; i++) { const o = i * 4; img.data[o] = 255; img.data[o + 1] = 255; img.data[o + 2] = 255; img.data[o + 3] = a[i] * 255; }
          mctx.putImageData(img, 0, 0);
        }
        r.close?.();
      } catch { /* a dropped frame */ }
      // 2. behind the person: the room blurred, a colour, or the picture (cover-fitted)
      ctx.globalCompositeOperation = 'copy';
      if (bg.mode === 'color') { ctx.fillStyle = bg.color || '#1e3a5f'; ctx.fillRect(0, 0, W, H); }
      else if (bg.mode === 'image' && bgImg) {
        const k = Math.max(W / bgImg.width, H / bgImg.height); const iw = bgImg.width * k; const ih = bgImg.height * k;
        ctx.drawImage(bgImg, (W - iw) / 2, (H - ih) / 2, iw, ih);
      } else { ctx.filter = `blur(${BLUR_PX}px)`; ctx.drawImage(video, 0, 0, W, H); ctx.filter = 'none'; }
      ctx.globalCompositeOperation = 'source-over';
      // 3. … with the person sharp on top (the small mask, scaled up softly)
      fctx.globalCompositeOperation = 'copy'; fctx.drawImage(video, 0, 0, W, H);
      fctx.globalCompositeOperation = 'destination-in'; fctx.filter = 'blur(3px)';
      fctx.drawImage(mask, 0, 0, W, H);
      fctx.filter = 'none';
      ctx.drawImage(fg, 0, 0);
    }
    schedule();
  };
  // every new camera frame; a timer as fallback (and when the page is in the background)
  let timer = 0;
  const schedule = () => {
    if (!live) return;
    if (video.requestVideoFrameCallback && !document.hidden) video.requestVideoFrameCallback(() => draw());
    else timer = setTimeout(draw, 40);
  };
  schedule();

  const track = out.captureStream(Math.min(30, s.frameRate || 30)).getVideoTracks()[0];
  const stop = () => {
    live = false; clearTimeout(timer);
    track.stop(); video.pause(); video.srcObject = null;
  };
  input.addEventListener('ended', stop, { once: true });
  return { track, input, stop };
}

// LiveKit: LocalVideoTrack.setProcessor(blurProcessor())
export function blurProcessor() {
  let fx = null;
  return {
    name: 'allatone-blur',
    processedTrack: undefined,
    async init({ track }) { fx = await createBlurredTrack(track); this.processedTrack = fx.track; },
    async restart({ track }) { fx?.stop(); fx = await createBlurredTrack(track); this.processedTrack = fx.track; },
    async destroy() { fx?.stop(); fx = null; this.processedTrack = undefined; },
  };
}
