import { useState, type FormEvent, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import type { AgentItem } from '../types';
import { Sheet } from './ui';

type Template = 'mac' | 'cloud' | 'passive';

function sdkSnippet(template: Template, id: string, name: string, hours: string, autoRetry: boolean): string {
  const slug = (id || 'mio_nuovo_agente').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_') || 'mio_nuovo_agente';
  const manifest =
    template === 'mac'
      ? `hub.register_manifest(
    AgentManifest(
        id="${slug}",
        name="${(name || 'Mio Nuovo Agente').trim()}",
        expected_interval_hours=${Number(hours) > 0 ? Math.round(Number(hours)) : 24},
        auto_retry=${autoRetry ? 'True' : 'False'},
    ),
    local_run_cmd=["/usr/bin/python3", "percorso/script.py"],
)
`
      : '';
  return `from hub_sdk import HubClient${template === 'mac' ? ', AgentManifest' : ''}

hub = HubClient()
${manifest}if hub.is_enabled("${slug}"):
    # ... logica agente ...
    hub.report_run("${slug}", "Operazione completata", status="success")`;
}

export function NewAgentSheet({
  busy,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  onClose: () => void;
  onSubmit: (agent: Partial<AgentItem>) => void;
}) {
  const [template, setTemplate] = useState<Template>('mac');
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [schedule, setSchedule] = useState('Ogni giorno · 09:00');
  const [hours, setHours] = useState('24');
  const [autoRetry, setAutoRetry] = useState(true);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const snippet = sdkSnippet(template, id, name, hours, autoRetry);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!id.trim() || !name.trim()) return;
    const isMac = template === 'mac';
    const isWebhook = template === 'cloud' && Boolean(webhookUrl.trim());
    onSubmit({
      id: id.trim(),
      name: name.trim(),
      subtitle: subtitle.trim() || 'Agente personale',
      platform: isMac ? 'macos_launchd' : 'custom',
      platformBadge: isMac ? 'Agente Mac' : 'Cloud Agent',
      runsWhenMacOff: !isMac,
      scheduleLabel: schedule.trim() || 'Automatico',
      canRunNow: isMac || isWebhook,
      canUndo: false,
      manifest: {
        expectedIntervalHours: Number(hours) > 0 ? Math.round(Number(hours)) : null,
        maxRunningMinutes: 15,
        autoRetry,
        dispatchType: isMac ? 'mac_queue' : isWebhook ? 'webhook' : 'passive',
        webhookUrl: isWebhook ? webhookUrl.trim() : '',
      },
    });
  };

  return (
    <Sheet title="Nuovo agente" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <div className="flex flex-wrap gap-2">
          {([['mac', 'Script sul Mac'], ['cloud', 'Cloud'], ['passive', 'Solo resoconti']] as [Template, string][]).map(
            ([value, label]) => (
              <button key={value} type="button" aria-pressed={template === value} onClick={() => setTemplate(value)} className="chip">
                {label}
              </button>
            )
          )}
        </div>
        <Field label="Nome">
          <input required placeholder="Backup foto" value={name} onChange={(e) => setName(e.target.value)} className="field" />
        </Field>
        <Field label="Codice (senza spazi)">
          <input required placeholder="backup_foto" autoCapitalize="none" value={id} onChange={(e) => setId(e.target.value)} className="field" />
        </Field>
        <Field label="Cosa fa">
          <input value={subtitle} onChange={(e) => setSubtitle(e.target.value)} className="field" />
        </Field>
        <Field label="Quando lavora">
          <input value={schedule} onChange={(e) => setSchedule(e.target.value)} className="field" />
        </Field>
        <Field label="Avvisami se non lavora da (ore)">
          <input type="number" min="1" max="720" value={hours} onChange={(e) => setHours(e.target.value)} className="field" />
        </Field>
        {template === 'cloud' && (
          <Field label="Indirizzo di avvio (facoltativo)">
            <input type="url" placeholder="https://" value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} className="field" />
          </Field>
        )}
        <label className="flex min-h-11 items-center gap-3 text-[15px]">
          <input type="checkbox" checked={autoRetry} onChange={(e) => setAutoRetry(e.target.checked)} className="h-5 w-5 accent-ink" />
          Se si blocca, riprova una volta da solo
        </label>
        <details className="card p-4">
          <summary className="text-[15px] font-semibold">Codice da incollare nello script</summary>
          <pre className="my-3 overflow-x-auto font-mono text-[12px] leading-relaxed">{snippet}</pre>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void navigator.clipboard.writeText(snippet).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              });
            }}
          >
            {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copied ? 'Copiato' : 'Copia codice'}
          </button>
        </details>
        <button type="submit" disabled={busy} className="btn btn-ink">{busy ? 'Aggiungo…' : 'Aggiungi agente'}</button>
      </form>
    </Sheet>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-[14px] font-medium text-muted [&>input]:text-ink">
      {label}
      {children}
    </label>
  );
}
