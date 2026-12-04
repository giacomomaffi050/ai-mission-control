import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Download } from 'lucide-react';
import type { HubCredentials } from '../types';
import { Sheet } from './ui';

export function PairSheet({ creds, onClose }: { creds: HubCredentials; onClose: () => void }) {
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  const params = new URLSearchParams({ setup: creds.hubUrl, key: creds.masterKey });
  const link = `${window.location.origin}${window.location.pathname}#${params}`;

  useEffect(() => {
    QRCode.toDataURL(link, { width: 640, margin: 2, color: { dark: '#1e2126', light: '#ffffff' } })
      .then(setQr)
      .catch(() => setQr(''));
  }, [link]);

  return (
    <Sheet title="Collega un dispositivo" onClose={onClose}>
      <p className="mb-5 text-[15px] leading-snug text-muted">
        Apri l’app sull’altro dispositivo e inquadra questo QR. Non condividerlo: chi lo ha può controllare i tuoi agenti.
      </p>
      <div className="mx-auto mb-5 aspect-square w-full max-w-72 overflow-hidden rounded-[24px] bg-white p-3">
        {qr && <img src={qr} alt="QR di accesso" className="h-full w-full" />}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <a href={qr || undefined} download="QR_Accesso_Privato_Mission_Control.png" className="btn btn-ink">
          <Download className="h-4 w-4" /> Salva QR
        </a>
        <button
          type="button"
          className="btn"
          onClick={() => {
            void navigator.clipboard.writeText(link).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2500);
            });
          }}
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copied ? 'Copiato' : 'Copia link'}
        </button>
      </div>
    </Sheet>
  );
}
