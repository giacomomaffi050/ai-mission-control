import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import jsQR from 'jsqr';
import { Camera, ImageUp, Loader2 } from 'lucide-react';
import { fetchHubState, parseCredentialsFromQrPayload, saveStoredCredentials } from '../api/hubClient';
import type { HubCredentials, HubState } from '../types';

async function decodeQrFromImageFile(file: File): Promise<string | null> {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Immagine non leggibile'));
      el.src = bitmapUrl;
    });
    const scale = Math.min(1, 1200 / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    return jsQR(imageData.data, w, h, { inversionAttempts: 'attemptBoth' })?.data || null;
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

export function Login({ onConnected }: { onConnected: (creds: HubCredentials, state: HubState) => void }) {
  const [cameraActive, setCameraActive] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const frameRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const stopCamera = useCallback(() => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraActive(false);
  }, []);
  useEffect(() => stopCamera, [stopCamera]);

  const connect = async (candidate: HubCredentials) => {
    setTesting(true);
    setError(null);
    try {
      const fresh = await fetchHubState(candidate);
      saveStoredCredentials(candidate);
      stopCamera();
      onConnected(candidate, fresh);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(
        msg.includes('UNAUTHORIZED')
          ? 'La chiave non è valida. Crea un nuovo QR da un dispositivo già collegato.'
          : `Il centro di controllo non risponde (${msg}). Controlla la connessione e riprova.`
      );
      setTesting(false);
    }
  };

  const handleQrText = async (raw: string) => {
    const parsed = parseCredentialsFromQrPayload(raw);
    if (parsed) await connect(parsed);
    else setError('Questo QR non è un accesso ad AI Mission Control.');
  };

  const handleImage = async (file: File | null | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const raw = await decodeQrFromImageFile(file);
      if (raw) await handleQrText(raw);
      else setError('Non c’è nessun QR leggibile in questa immagine.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Immagine non leggibile');
    }
  };

  const startCamera = async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Qui la fotocamera non è disponibile: scegli un’immagine del QR.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);
      requestAnimationFrame(() => {
        if (!videoRef.current) return;
        videoRef.current.srcObject = stream;
        void videoRef.current.play();
      });
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const tick = () => {
        const video = videoRef.current;
        if (video && video.readyState === video.HAVE_ENOUGH_DATA && ctx) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const hit = jsQR(img.data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' });
          if (hit?.data) {
            stopCamera();
            void handleQrText(hit.data);
            return;
          }
        }
        frameRef.current = requestAnimationFrame(tick);
      };
      frameRef.current = requestAnimationFrame(tick);
    } catch {
      setError('Permesso fotocamera negato: scegli un’immagine del QR.');
      stopCamera();
    }
  };

  return (
    <main
      className="warehouse flex min-h-dvh items-center justify-center px-5 py-10"
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        void handleImage(e.dataTransfer.files?.[0]);
      }}
      onPaste={(e) => {
        const image = Array.from(e.clipboardData.items).find((i) => i.type.startsWith('image/'))?.getAsFile();
        if (image) {
          void handleImage(image);
          return;
        }
        const pasted = parseCredentialsFromQrPayload(e.clipboardData.getData('text'));
        if (pasted) {
          e.preventDefault();
          void connect(pasted);
        }
      }}
    >
      <div className={`w-full max-w-sm rounded-[28px] ${dragOver ? 'outline-2 outline-offset-8 outline-ink' : ''}`}>
        <img src="./icon-192.png" alt="" className="mb-7 h-20 w-20 rounded-[18px] border-4 border-white" />
        <h1 className="text-[42px] font-extrabold leading-[1.02] tracking-tight">I tuoi agenti, in un solo posto.</h1>
        <p className="mb-8 mt-4 text-[17px] font-medium leading-relaxed">
          Inquadra il QR da un dispositivo già collegato. Serve una volta sola.
        </p>

        {cameraActive ? (
          <div className="relative overflow-hidden rounded-[24px] bg-black">
            <video ref={videoRef} playsInline muted className="h-72 w-full object-cover" />
            <button type="button" onClick={stopCamera} className="btn absolute bottom-3 left-1/2 -translate-x-1/2">
              Chiudi fotocamera
            </button>
          </div>
        ) : (
          <div className="grid gap-3">
            <button type="button" disabled={testing} onClick={startCamera} className="btn bg-on-wall text-wall">
              {testing ? <Loader2 className="h-5 w-5 animate-spin" /> : <Camera className="h-5 w-5" />}
              {testing ? 'Collegamento…' : 'Inquadra il QR'}
            </button>
            <button type="button" disabled={testing} onClick={() => fileRef.current?.click()} className="btn">
              <ImageUp className="h-5 w-5" /> Scegli un’immagine del QR
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                void handleImage(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>
        )}

        {error && <p role="alert" className="card mt-4 p-3 text-[15px] font-medium text-err">{error}</p>}

        <details className="mt-6">
          <summary className="py-2 text-[15px] font-medium underline underline-offset-4">Inserisci i dati a mano</summary>
          <form
            className="card mt-3 grid gap-3 p-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              if (url.trim() && key.trim()) void connect({ hubUrl: url.trim(), masterKey: key.trim() });
            }}
          >
            <label className="grid gap-1 text-[13px] text-muted">
              Indirizzo
              <input type="url" required value={url} onChange={(e) => setUrl(e.target.value)} className="field text-ink" />
            </label>
            <label className="grid gap-1 text-[13px] text-muted">
              Chiave
              <input type="password" required value={key} onChange={(e) => setKey(e.target.value)} className="field text-ink" />
            </label>
            <button type="submit" disabled={testing} className="btn btn-ink">Collega</button>
          </form>
        </details>
      </div>
    </main>
  );
}
