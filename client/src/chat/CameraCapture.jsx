// ─────────────────────────────────────────────────────────────
// src/chat/CameraCapture.jsx  —  take a photo or record a video straight into a message
// ─────────────────────────────────────────────────────────────
//   <CameraCapture onDone={(file) => …} onClose z />
//   Live camera (front / back), Photo · Video tabs; a photo is a JPEG of the
//   frame, a video is recorded with sound (MediaRecorder, WebM / MP4 — what
//   the browser makes), up to MAX_SECONDS so it stays under the 25 MB file
//   limit. Then Retake or Use → the file goes into the message as an
//   attachment (the sender still presses Send). Used by the chat composer
//   and the meeting chat.
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Check, Circle, Loader2, RefreshCcw, RotateCcw, Square, Video, X } from 'lucide-react';

const MAX_SECONDS = 120;
const stamp = () => new Date().toLocaleString('en-CA', { hour12: false }).replace(/[^\d]/g, '').slice(0, 14);
const pickType = () => ['video/mp4;codecs=avc1,mp4a', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
  .find((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(t)) || '';

export default function CameraCapture({ onDone, onClose, z = 'z-[120]' }) {
  const video = useRef(null);
  const stream = useRef(null);
  const rec = useRef(null);
  const chunks = useRef([]);
  const timer = useRef(null);
  const [mode, setMode] = useState('photo');       // photo | video
  const [facing, setFacing] = useState('user');    // user (front) | environment (back)
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [recording, setRecording] = useState(false);
  const [secs, setSecs] = useState(0);
  const [shot, setShot] = useState(null);          // { file, url, kind }
  const [cams, setCams] = useState(1);

  const stop = useCallback(() => { stream.current?.getTracks().forEach((t) => t.stop()); stream.current = null; setReady(false); }, []);
  const start = useCallback(async () => {
    stop(); setError('');
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: mode === 'video' });
      stream.current = s;
      if (video.current) { video.current.srcObject = s; await video.current.play().catch(() => {}); }
      setReady(true);
      navigator.mediaDevices.enumerateDevices?.().then((d) => setCams(d.filter((x) => x.kind === 'videoinput').length)).catch(() => {});
    } catch (e) {
      setError(e?.name === 'NotAllowedError' ? 'Camera access was blocked — allow the camera for this site (and the microphone for video), then try again.' : 'No camera found, or it is in use by another app.');
    }
  }, [facing, mode, stop]);

  useEffect(() => { if (!shot) start(); return undefined; }, [start, shot]);
  useEffect(() => () => { stop(); clearInterval(timer.current); if (rec.current?.state === 'recording') rec.current.stop(); }, [stop]);
  useEffect(() => () => { if (shot?.url) URL.revokeObjectURL(shot.url); }, [shot]);
  useEffect(() => { const esc = (e) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc); }, [onClose]);

  function takePhoto() {
    const v = video.current; if (!v?.videoWidth) return;
    const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
    const g = c.getContext('2d');
    if (facing === 'user') { g.translate(c.width, 0); g.scale(-1, 1); }   // as seen in the (mirrored) preview
    g.drawImage(v, 0, 0);
    c.toBlob((b) => {
      if (!b) return;
      const file = new File([b], `Photo ${stamp()}.jpg`, { type: 'image/jpeg' });
      stop(); setShot({ file, url: URL.createObjectURL(file), kind: 'photo' });
    }, 'image/jpeg', 0.9);
  }
  function startRec() {
    if (!stream.current || typeof MediaRecorder === 'undefined') { toast.error('Video recording isn’t supported in this browser'); return; }
    const type = pickType();
    try {
      const r = new MediaRecorder(stream.current, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: 1_200_000, audioBitsPerSecond: 64_000 });
      chunks.current = [];
      r.ondataavailable = (e) => { if (e.data?.size) chunks.current.push(e.data); };
      r.onstop = () => {
        clearInterval(timer.current); setRecording(false);
        const t = (r.mimeType || type || 'video/webm').split(';')[0];
        const blob = new Blob(chunks.current, { type: t });
        if (!blob.size) { toast.error('Nothing was recorded'); return; }
        if (blob.size > 25 * 1024 * 1024) { toast.error('The video is over 25 MB — record a shorter one'); return; }
        const file = new File([blob], `Video ${stamp()}.${t.includes('mp4') ? 'mp4' : 'webm'}`, { type: t });
        stop(); setShot({ file, url: URL.createObjectURL(file), kind: 'video' });
      };
      r.start(1000); rec.current = r; setRecording(true); setSecs(0);
      timer.current = setInterval(() => setSecs((n) => { if (n + 1 >= MAX_SECONDS) rec.current?.state === 'recording' && rec.current.stop(); return n + 1; }), 1000);
    } catch { toast.error('Could not start recording'); }
  }
  const stopRec = () => { if (rec.current?.state === 'recording') rec.current.stop(); };
  const retake = () => { setShot(null); };
  const use = () => { if (shot) { onDone(shot.file); } };
  const mmss = (n) => `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;

  return (
    <div className={`fixed inset-0 ${z} flex items-center justify-center bg-slate-950/80 p-3`} role="dialog" aria-modal="true" aria-label="Camera">
      <div className="flex w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-slate-900 text-white shadow-2xl">
        <div className="flex items-center gap-2 px-4 py-3">
          <Camera className="h-5 w-5 text-emerald-400" />
          <b className="flex-1">{shot ? (shot.kind === 'photo' ? 'Photo' : 'Video') : 'Camera'}</b>
          {!shot && !recording && (
            <span className="flex rounded-lg bg-white/10 p-0.5 text-[0.8125rem]" role="tablist">
              {[['photo', 'Photo', Camera], ['video', 'Video', Video]].map(([k, l, I]) => <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-semibold ${mode === k ? 'bg-white text-slate-900' : 'text-white/80 hover:text-white'}`}><I className="h-4 w-4" />{l}</button>)}
            </span>
          )}
          <button type="button" onClick={onClose} aria-label="Close camera" className="rounded-lg p-1.5 text-white/80 hover:bg-white/10"><X className="h-5 w-5" /></button>
        </div>
        <div className="relative flex aspect-video items-center justify-center bg-black">
          {shot ? (shot.kind === 'photo'
            ? <img src={shot.url} alt="Your photo" className="max-h-full max-w-full" />
            : <video src={shot.url} controls autoPlay className="max-h-full max-w-full" aria-label="Your video" />)
            : <video ref={video} muted playsInline className={`h-full w-full object-contain ${facing === 'user' ? '-scale-x-100' : ''}`} aria-label="Camera preview" />}
          {!shot && !ready && !error && <Loader2 className="absolute h-8 w-8 animate-spin text-white/70" />}
          {error && <p className="absolute max-w-sm px-6 text-center text-[0.9375rem] text-white/90">{error}</p>}
          {recording && <span className="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-rose-600 px-2.5 py-1 text-[0.8125rem] font-bold"><span className="h-2 w-2 animate-pulse rounded-full bg-white" />{mmss(secs)} / {mmss(MAX_SECONDS)}</span>}
        </div>
        <div className="flex items-center justify-center gap-4 px-4 py-4">
          {shot ? (
            <>
              <button type="button" onClick={retake} className="inline-flex h-11 items-center gap-2 rounded-xl bg-white/10 px-5 font-semibold hover:bg-white/20"><RotateCcw className="h-4 w-4" />Retake</button>
              <button type="button" onClick={use} className="inline-flex h-11 items-center gap-2 rounded-xl bg-emerald-600 px-6 font-semibold hover:bg-emerald-700"><Check className="h-4 w-4" />Use {shot.kind}</button>
            </>
          ) : (
            <>
              <span className="w-11" />
              {mode === 'photo'
                ? <button type="button" onClick={takePhoto} disabled={!ready} aria-label="Take photo" className="flex h-16 w-16 items-center justify-center rounded-full border-4 border-white bg-white/20 hover:bg-white/30 disabled:opacity-40"><span className="h-11 w-11 rounded-full bg-white" /></button>
                : recording
                  ? <button type="button" onClick={stopRec} aria-label="Stop recording" className="flex h-16 w-16 items-center justify-center rounded-full border-4 border-white bg-rose-600 hover:bg-rose-700"><Square className="h-6 w-6 fill-white" /></button>
                  : <button type="button" onClick={startRec} disabled={!ready} aria-label="Start recording" className="flex h-16 w-16 items-center justify-center rounded-full border-4 border-white bg-white/10 hover:bg-white/20 disabled:opacity-40"><Circle className="h-10 w-10 fill-rose-600 text-rose-600" /></button>}
              <button type="button" onClick={() => setFacing((f) => (f === 'user' ? 'environment' : 'user'))} disabled={recording || cams < 2} aria-label="Switch camera" title={cams < 2 ? 'Only one camera' : 'Switch camera'} className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-30"><RefreshCcw className="h-5 w-5" /></button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
