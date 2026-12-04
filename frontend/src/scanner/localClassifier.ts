/**
 * Classificatore Documenti, Scontrini, Buste Paga e Referti — 100% Locale in RAM.
 * Porting fedele di `ScannerCloud.gs` + `Code.gs` così che il testo letto dal documento
 * non debba mai lasciare il dispositivo per determinare nome file, cartella, data e importo.
 */
import type { ScanAnalysisResult, ScanSourceType } from '../types';

export const SCANNER_TARGET_FOLDERS: string[] = [
  'Personale/Finanze/Scontrini_e_Ricevute',
  'Personale/Finanze/Buste_Paga',
  'Personale/Salute',
  'Personale/Finanze/Bollette_e_Utenze',
  'Personale/Finanze/Fatture_e_Ricevute',
  'Personale/Finanze/Fisco_e_730',
  'Personale/Finanze/Estratti_Conto_Archivio',
  'Personale/Auto_e_Veicoli',
  'Personale/Documenti_Identita',
  'Personale/Viaggi_e_Trasporti',
  'Universita/Documenti_e_Piani_di_Studio',
  'Universita/Altri_Corsi_e_Progetti',
  'Lavoro',
  'Lavoro/Curriculum',
  '_Inbox_Da_Smistare/Da_Rivedere',
];

export const EXCEL_EXPENSE_CATEGORIES: string[] = [
  'Cene fuori & Bar',
  'Spesa & Supermercati',
  'Salute & Cura Persona',
  'Sigarette & Tabacchi',
  'Shopping & Acquisti',
  'Trasporti & Auto',
  'Casa & Bollette',
  'Svago & Tempo Libero',
  'Abbonamenti & Digitale',
  'Prelievi & Contanti',
  'Commissioni & Banca',
  'Da Verificare',
  'Entrate',
];

const ITALIAN_MONTHS: Record<string, string> = {
  gennaio: '01', gen: '01',
  febbraio: '02', feb: '02',
  marzo: '03', mar: '03',
  aprile: '04', apr: '04',
  maggio: '05', mag: '05',
  giugno: '06', giu: '06',
  luglio: '07', lug: '07',
  agosto: '08', ago: '08',
  settembre: '09', set: '09', sett: '09',
  ottobre: '10', ott: '10',
  novembre: '11', nov: '11',
  dicembre: '12', dic: '12',
};

function todayIsoLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function splitFilename(name: string): { base: string; ext: string } {
  const trimmed = (name || '').trim();
  const idx = trimmed.lastIndexOf('.');
  if (idx <= 0 || idx === trimmed.length - 1) {
    return { base: trimmed, ext: '' };
  }
  return { base: trimmed.slice(0, idx), ext: trimmed.slice(idx) };
}

function sanitizePascal(raw: string): string {
  if (!raw) return '';
  const normalized = String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9\s_-]/g, ' ')
    .trim();
  if (!normalized) return '';
  return normalized
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}

function hasAny(lowerText: string, phrases: string[]): boolean {
  for (const p of phrases) {
    if (lowerText.indexOf(p) !== -1) return true;
  }
  return false;
}

function matchPattern(lowerText: string, pairs: [RegExp, string][], fallback: string): string {
  for (const [regex, label] of pairs) {
    if (regex.test(lowerText)) return label;
  }
  return fallback;
}

function buildValidIsoDate(yyyyStr: string, mmStr: string, ddStr: string, maxYear: number): string | null {
  const y = Number(yyyyStr);
  const m = Number(mmStr);
  const d = Number(ddStr);
  if (y < 2000 || y > maxYear || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return `${String(y)}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function extractBestDate(ocrText: string, origBase: string, fallbackDate: string): string {
  const maxYear = new Date().getFullYear() + 1;

  const fnIso = origBase.match(/\b(20\d{2})[-_.](0[1-9]|1[0-2])[-_.](0[1-9]|[12]\d|3[01])\b/);
  if (fnIso && Number(fnIso[1]) <= maxYear) return `${fnIso[1]}-${fnIso[2]}-${fnIso[3]}`;

  const fnCompact = origBase.match(/(?:^|\D)(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:\D|$)/);
  if (fnCompact && Number(fnCompact[1]) <= maxYear) return `${fnCompact[1]}-${fnCompact[2]}-${fnCompact[3]}`;

  const fnIt = origBase.match(/\b(0[1-9]|[12]\d|3[01])[-_.](0[1-9]|1[0-2])[-_.](20\d{2})\b/);
  if (fnIt && Number(fnIt[3]) <= maxYear) return `${fnIt[3]}-${fnIt[2]}-${fnIt[1]}`;

  if (!ocrText) return fallbackDate;

  const headText = ocrText.slice(0, 4000);
  const cleanedText = headText.replace(
    /(?:nat[oa]\s+(?:a\s+[A-Za-zÀ-ÿ\s']+\s+)?il|data\s+di\s+nascita)[:\s]*\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}/gi,
    ' '
  );

  const ctxNumeric = cleanedText.match(
    /(?:data\s+(?:emissione|documento|fattura|referto|accettazione|contabile|operazione)|emess[oa]\s+il|\bdel\b)[:\s]*([0-3]?\d)[\/\-.]([01]?\d)[\/\-.](20\d{2})/i
  );
  if (ctxNumeric) {
    const parsed = buildValidIsoDate(ctxNumeric[3], ctxNumeric[2], ctxNumeric[1], maxYear);
    if (parsed) return parsed;
  }

  const monthNamesPattern = Object.keys(ITALIAN_MONTHS).join('|');
  const textualRe = new RegExp(`\\b([0-3]?\\d)\\s+(${monthNamesPattern})\\.?\\s+(20\\d{2})\\b`, 'i');
  const txtMatch = cleanedText.match(textualRe);
  if (txtMatch) {
    const mm = ITALIAN_MONTHS[txtMatch[2].toLowerCase()];
    const parsed = buildValidIsoDate(txtMatch[3], mm, txtMatch[1], maxYear);
    if (parsed) return parsed;
  }

  const anyNumRe = /\b([0-3]?\d)[\/\-.]([01]?\d)[\/\-.](20\d{2})\b/g;
  let m: RegExpExecArray | null;
  while ((m = anyNumRe.exec(cleanedText)) !== null) {
    const before = cleanedText.slice(Math.max(0, m.index - 25), m.index).toLowerCase();
    if (/scadenz/.test(before)) continue;
    const parsed = buildValidIsoDate(m[3], m[2], m[1], maxYear);
    if (parsed) return parsed;
  }

  return fallbackDate;
}

function extractUsefulOriginalTokens(origBase: string): string[] {
  const noise = new Set([
    'scan', 'scansione', 'scanner', 'doc', 'documento', 'document', 'file', 'nuovo', 'new',
    'copia', 'copy', 'download', 'whatsapp', 'image', 'img', 'dsc', 'pxl', 'photo', 'foto',
    'screenshot', 'schermata', 'screen', 'shot', 'cattura', 'final', 'finale', 'definitivo', 'pdf',
  ]);

  const strippedDates = origBase
    .replace(/\b20\d{2}[-_.]?\d{2}[-_.]?\d{2}\b/g, ' ')
    .replace(/\b\d{2}[-_.]\d{2}[-_.]20\d{2}\b/g, ' ')
    .replace(/\b\d{2}[_.-]\d{2}[_.-]\d{2}\b/g, ' ');

  const rawTokens = strippedDates.split(/[^A-Za-z0-9À-ÿ]+/).filter(Boolean);
  const kept: string[] = [];
  for (const t of rawTokens) {
    const low = t.toLowerCase();
    if (noise.has(low)) continue;
    if (/^\d+$/.test(t) && t.length > 6) continue;
    if (t.length < 2) continue;
    kept.push(sanitizePascal(t));
    if (kept.length >= 5) break;
  }
  return kept;
}

function parseEuroFloat(raw: string): number {
  if (!raw) return 0;
  let s = String(raw).replace(/\s+/g, '');
  if (s.indexOf(',') !== -1 && s.indexOf('.') !== -1) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (s.indexOf(',') !== -1) {
    s = s.replace(',', '.');
  }
  const n = parseFloat(s);
  return Number.isNaN(n) ? 0 : Math.round(n * 100) / 100;
}

function extractReceiptTotalAmount(textClean: string): number {
  if (!textClean) return 0;
  const lines = textClean.split(/\n+/).map((l) => l.trim()).filter(Boolean);

  // Priorità 1: pattern forti (inclusi piccoli refusi OCR su scontrini termici: T0TALE, TOT., EUR, €)
  const strongPatterns = [
    /t[o0]t(?:ale|\.)\s+complessiv[oa][^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
    /t[o0]t(?:ale|\.)\s*(?:euro|eur|€)[^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
    /(?:importo|imp\.?)\s+pagat[oa][^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
    /pagamento\s+(?:contant[ei]|elettronic[oa])[^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
    /(?:pagobancomat|bancomat|carta\s+di\s+(?:credito|debito)|contactless)[^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
    /t[o0]t(?:ale|\.)\s+documento[^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
    /t[o0]t(?:ale|\.)\s+a\s+pagare[^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
    /t[o0]t(?:ale|\.)\s+generale[^\d]*(\d{1,5}\s*[.,]\s*\d{2})\b/i,
  ];

  for (let i = 0; i < lines.length; i++) {
    const joined2 = lines[i] + ' ' + (lines[i + 1] || '');
    for (const pat of strongPatterns) {
      const m = joined2.match(pat);
      if (m) {
        const val = parseEuroFloat(m[1]);
        if (val > 0 && val < 50000) return val;
      }
    }
  }

  // Priorità 2: riga con "TOTALE" / "TOT." (escludendo IVA, imposte, sconti, pezzi)
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/(?:^|\b)t[o0]t(?:ale|\.)\b/i.test(ln) && !/iva|impost|scont|pezzi|quantit|artic/i.test(ln)) {
      const m = (ln + ' ' + (lines[i + 1] || '')).match(/(\d{1,5}\s*[.,]\s*\d{2})\b/);
      if (m) {
        const val = parseEuroFloat(m[1]);
        if (val > 0 && val < 50000) return val;
      }
    }
  }

  // Priorità 3: riga "CONTANTI" / "ELETTRONICO" seguita da importo > 0 (ignora 0,00)
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/\b(?:contant[ei]|elettronic[oa]|pagato)\b/i.test(ln) && !/resto|iva/i.test(ln)) {
      const m = (ln + ' ' + (lines[i + 1] || '')).match(/(\d{1,5}\s*[.,]\s*\d{2})\b/);
      if (m) {
        const val = parseEuroFloat(m[1]);
        if (val > 0 && val < 50000) return val;
      }
    }
  }

  return 0;
}

function detectReceiptPaymentMethod(low: string): 'CONTANTI' | 'ELETTRONICO' | 'SCONOSCIUTO' {
  const hasElectronic =
    /pagamento\s+elettronico\s*[1-9]|pagobancomat|carta\s+di\s+(?:credito|debito)|contactless|apple\s*pay|google\s*pay|satispay|\bpos\b|\baut\.?\s*\d{4,}/i.test(
      low
    );
  if (hasElectronic) return 'ELETTRONICO';

  const cashZero = /pagamento\s+contant[ei]\s*(?:euro|€)?\s*0[.,]00\b/i.test(low);
  const elecPositive = /pagamento\s+elettronico\s*(?:euro|€)?\s*[1-9]\d*[.,]\d{2}\b/i.test(low);
  if (elecPositive) return 'ELETTRONICO';

  const cashPositive =
    /pagamento\s+contant[ei]\s*(?:euro|€)?\s*[1-9]\d*[.,]\d{2}\b/i.test(low) ||
    (/\bcontant[ei]\b/i.test(low) && !cashZero);
  if (cashPositive) return 'CONTANTI';

  return 'SCONOSCIUTO';
}

function extractReceiptMerchant(textClean: string, low: string): string {
  const known = matchPattern(
    low,
    [
      [/conad/, 'Conad'],
      [/\bcoop\b/, 'Coop'],
      [/esselunga/, 'Esselunga'],
      [/\blidl\b/, 'Lidl'],
      [/eurospin/, 'Eurospin'],
      [/\baldi\b/, 'Aldi'],
      [/despar|interspar|eurospar/, 'Despar'],
      [/al[iì]\s*supermercati|\baliper\b/, 'Ali Supermercati'],
      [/mcdonald/, "McDonald's"],
      [/burger\s*king/, 'Burger King'],
      [/starbucks/, 'Starbucks'],
      [/farmacia/, 'Farmacia'],
      [/tabaccheria|rivendita\s+tabacchi/, 'Tabaccheria'],
      [/ikea/, 'IKEA'],
      [/decathlon/, 'Decathlon'],
      [/leroy\s*merlin/, 'Leroy Merlin'],
      [/amazon/, 'Amazon'],
      [/eni\s*station|agip/, 'Distributore Eni'],
      [/tamoil/, 'Distributore Tamoil'],
      [/q8\b|kuwait/, 'Distributore Q8'],
    ],
    ''
  );
  if (known) return known;

  const lines = textClean.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < Math.min(8, lines.length); i++) {
    const ln = lines[i];
    if (ln.length < 3 || ln.length > 45) continue;
    if (
      /documento\s+commerciale|vendita|prestazione|via\s+|piazza\s+|viale\s+|corso\s+|p\.?\s*iva|cod\.?\s*fisc|tel\.?|scontrino|\d{5}/i.test(
        ln
      )
    ) {
      continue;
    }
    if (/[A-Za-zÀ-ÿ]{3,}/.test(ln)) {
      return ln.replace(/\s+/g, ' ').trim();
    }
  }
  return '';
}

function guessExcelCategoryFromReceipt(low: string, merchant: string): string {
  const mLow = (merchant + ' ' + low).toLowerCase();
  if (/tabacch|sigarett|iqos|vape/.test(mLow)) return 'Sigarette & Tabacchi';
  if (/farmaci|medicinal|ticket\s+sanitari|parafarmaci|ulss|visita/.test(mLow)) return 'Salute & Cura Persona';
  if (/conad|coop|esselunga|lidl|eurospin|aldi|despar|supermercat|alimentari|iper|ortofrutta|macelleri|panifici/.test(mLow)) {
    return 'Spesa & Supermercati';
  }
  if (/bar\b|pasticceri|caff[eè]|pizzeri|ristorant|trattori|osteri|mcdonald|burger|sushi|birreri|gelateri|coperto|cappuccin|brioche|spritz/.test(mLow)) {
    return 'Cene fuori & Bar';
  }
  if (/benzina|gasolio|diesel|carburant|distributore|tamoil|eni\b|q8\b|autostrad|parcheggi|trenitalia|actv/.test(mLow)) {
    return 'Trasporti & Auto';
  }
  if (/enel|plenitude|bolletta|acqua|luce|gas|ikea|brico|ferramenta/.test(mLow)) return 'Casa & Bollette';
  if (/cinema|museo|palestra|sport|biglietto|evento|concerto/.test(mLow)) return 'Svago & Tempo Libero';
  return 'Shopping & Acquisti';
}

function extractPayslipEmployer(textClean: string): string {
  const m = textClean.match(
    /\b([A-ZÀ-Ý][A-Za-z0-9&.'\s]{2,34}?)\s+(?:S\.?\s*r\.?\s*l\.?|S\.?\s*p\.?\s*A\.?|S\.?\s*n\.?\s*c\.?|S\.?\s*a\.?\s*s\.?|Soc\.?\s*Coop)/i
  );
  return m ? m[1].trim() : '';
}

function extractPayslipNetAmount(textClean: string): number {
  const patterns = [
    /netto\s+(?:del\s+mese|in\s+busta|a\s+pagare)[^\d]*(\d{1,2}(?:[.\s]\d{3})*[.,]\d{2})\b/i,
    /retribuzione\s+netta[^\d]*(\d{1,2}(?:[.\s]\d{3})*[.,]\d{2})\b/i,
    /totale\s+netto[^\d]*(\d{1,2}(?:[.\s]\d{3})*[.,]\d{2})\b/i,
  ];
  const flat = textClean.replace(/\s+/g, ' ');
  for (const pat of patterns) {
    const m = flat.match(pat);
    if (m) {
      const val = parseEuroFloat(m[1]);
      if (val > 0 && val < 50000) return val;
    }
  }
  return 0;
}

function extractCompetenceMonthLabel(low: string, fallbackIsoDate: string): string {
  const months: [string, string][] = [
    ['gennaio', 'Gennaio'], ['febbraio', 'Febbraio'], ['marzo', 'Marzo'], ['aprile', 'Aprile'],
    ['maggio', 'Maggio'], ['giugno', 'Giugno'], ['luglio', 'Luglio'], ['agosto', 'Agosto'],
    ['settembre', 'Settembre'], ['ottobre', 'Ottobre'], ['novembre', 'Novembre'], ['dicembre', 'Dicembre'],
  ];
  for (const [k, label] of months) {
    const re = new RegExp(`\\b${k}\\s*(20\\d{2})\\b`, 'i');
    const m = low.match(re);
    if (m) return `${label}${m[1]}`;
  }
  return fallbackIsoDate.slice(0, 7).replace('-', '_');
}

function extractInvoiceIssuer(text: string): string {
  if (!text) return '';
  const m = text.match(/\b([A-Z][A-Za-z0-9&.'\s]{2,28})\s+(?:S\.?r\.?l\.?|S\.?p\.?A\.?|S\.?n\.?c\.?|S\.?a\.?s\.?)\b/);
  if (m) return sanitizePascal(m[1].trim().split(/\s+/).slice(0, 3).join(' '));
  return '';
}

function extractCapitalizedEntity(text: string): string {
  if (!text) return '';
  const m = text.match(/\b(?:Comune di|Studio|Dott\.?|Università|Azienda)\s+([A-ZÀ-Ý][A-Za-zÀ-ÿ']+(?:\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ']+)?)/);
  if (m) return sanitizePascal(m[0].split(/\s+/).slice(0, 3).join(' '));
  return '';
}

interface GenericRuleResult {
  confident: boolean;
  targetPath: string;
  proposedName: string;
  issuer: string;
  reason: string;
}

function finalizeGenericRule(
  targetPath: string,
  docDate: string,
  categoria: string,
  emittente: string,
  dettaglioBase: string,
  extraTokens: string[],
  reason: string
): GenericRuleResult | null {
  const cleanCat = sanitizePascal(categoria);
  const cleanEmit = sanitizePascal(emittente);
  const detailParts = [sanitizePascal(dettaglioBase)].filter(Boolean);

  const lowerUsed = `${cleanCat}_${cleanEmit}_${detailParts.join('_')}`.toLowerCase();
  for (const tok of extraTokens) {
    const cleanTok = sanitizePascal(tok);
    if (cleanTok && cleanTok.length >= 2 && lowerUsed.indexOf(cleanTok.toLowerCase()) === -1) {
      detailParts.push(cleanTok);
      if (detailParts.length >= 4) break;
    }
  }

  const cleanDetail = detailParts.join('_').slice(0, 60).replace(/_+$/g, '');
  const forbidden = new Set(['', 'documento', 'file', 'generico', 'sconosciuto', 'varie', 'allegato']);
  if (!docDate || forbidden.has(cleanCat.toLowerCase()) || forbidden.has(cleanEmit.toLowerCase()) || forbidden.has(cleanDetail.toLowerCase())) {
    return null;
  }

  return {
    confident: true,
    targetPath,
    proposedName: `${docDate}_${cleanCat}_${cleanEmit}_${cleanDetail}.pdf`,
    issuer: cleanEmit,
    reason,
  };
}

function classifyGenericDocument(
  origBase: string,
  textNorm: string,
  low: string,
  docDate: string,
  preservedTokens: string[]
): GenericRuleResult | null {
  // Come Archibo Drive e Swipo: conta solo ciò che sta nel nome del file o nell'intestazione
  const head = low.slice(0, 300);
  const combined = `${origBase.replace(/[_-]+/g, ' ')} \n ${textNorm}`;
  const plateMatch = combined.match(/\b([A-Z]{2}\s?\d{3}\s?[A-Z]{2})\b/);
  const plateToken = plateMatch ? plateMatch[1].replace(/\s+/g, '') : '';

  // 1. SALUTE E REFERTI
  if (
    hasAny(head, [
      'referto', 'esami del sangue', 'esame ematochimico', 'laboratorio analisi',
      'azienda ulss', 'aulss', 'ulss ', 'ricetta elettronica', 'promemoria ricetta',
      'visita specialistica', 'certificato medico', 'idoneità sportiva', 'idoneita sportiva',
      'ecografia', 'radiografia', 'risonanza magnetica', 'verbale di pronto soccorso',
      'lettera di dimissione', 'fascicolo sanitario', 'vaccinazione',
    ])
  ) {
    const ulssMatch = combined.match(/\b(?:A?ULSS)\s*(\d{1,2})\b/i);
    const issuer = ulssMatch
      ? `ULSS${ulssMatch[1]}`
      : matchPattern(
          low,
          [
            [/synlab/, 'Synlab'],
            [/centro di medicina/, 'CentroDiMedicina'],
            [/data\s*medica/, 'DataMedica'],
            [/ospedale/, 'Ospedale'],
            [/regione del veneto|servizio sanitario/, 'SSN'],
            [/farmacia/, 'Farmacia'],
          ],
          'Sanita'
        );

    const detail = matchPattern(
      low,
      [
        [/esam[ei].*sangue|ematochimic|emocromo|urine/, 'EsamiSangue'],
        [/ricetta|prescrizione/, 'RicettaMedica'],
        [/certificato.*sportiv|idoneit.*sportiv/, 'CertificatoSportivo'],
        [/certificato medico/, 'CertificatoMedico'],
        [/ecografi/, 'Ecografia'],
        [/radiografi|rx\b/, 'Radiografia'],
        [/risonanza/, 'Risonanza'],
        [/visita/, 'VisitaMedica'],
        [/vaccin/, 'Vaccinazione'],
        [/dimission/, 'Dimissione'],
      ],
      'RefertoMedico'
    );

    return finalizeGenericRule('Personale/Salute', docDate, 'Referto', issuer, detail, preservedTokens, 'Documento sanitario/referto riconosciuto');
  }

  // 2. FISCO E 730
  if (
    hasAny(head, [
      'modello 730', '730-', 'modello f24', 'delega irrevocabile', 'certificazione unica',
      'agenzia delle entrate', 'cassetto fiscale', 'attestazione isee', 'dichiarazione dsu',
      'redditi pf', 'acconto irpef', 'saldo irpef', 'ravvedimento', 'tributo ',
    ])
  ) {
    const issuer = matchPattern(
      low,
      [
        [/agenzia delle entrate/, 'AgenziaEntrate'],
        [/\binps\b/, 'INPS'],
        [/\bcaf\b|acli|cgil|cisl/, 'CAF'],
        [/pagopa/, 'PagoPA'],
        [/comune di ([a-zàèéìòù]+)/i, 'Comune'],
      ],
      'AgenziaEntrate'
    );
    const detail = matchPattern(
      low,
      [
        [/730/, 'Modello730'],
        [/\bf24\b/, 'PagamentoF24'],
        [/certificazione unica|\bcu\s*20\d{2}\b/, 'CertificazioneUnica'],
        [/\bisee\b|\bdsu\b/, 'AttestazioneISEE'],
        [/\bimu\b/, 'IMU'],
        [/redditi/, 'ModelloRedditi'],
      ],
      'PraticaFiscale'
    );
    return finalizeGenericRule('Personale/Finanze/Fisco_e_730', docDate, 'Fisco', issuer, detail, preservedTokens, 'Documento fiscale/tributario riconosciuto');
  }

  // 3. BOLLETTE E UTENZE
  if (
    hasAny(head, [
      'bolletta', 'fornitura di energia', 'fornitura energia', 'fornitura gas',
      'codice pod', 'codice pdr', 'mercato libero', 'servizio elettrico',
      'consumi fatturati', 'servizio idrico', 'conto telefonico', 'offerta fibra', 'tari ',
    ])
  ) {
    const issuer = matchPattern(
      low,
      [
        [/plenitude|\beni\b/, 'EniPlenitude'],
        [/enel/, 'Enel'],
        [/\ba2a\b/, 'A2A'],
        [/\bhera\b/, 'Hera'],
        [/\biren\b/, 'Iren'],
        [/edison/, 'Edison'],
        [/sorgenia/, 'Sorgenia'],
        [/veritas/, 'Veritas'],
        [/\betra\b/, 'ETRA'],
        [/alto trevigiano|\bats\b/, 'ATS'],
        [/\btim\b|telecom italia/, 'TIM'],
        [/vodafone/, 'Vodafone'],
        [/fastweb/, 'Fastweb'],
        [/wind\s*tre|windtre/, 'WindTre'],
        [/iliad/, 'Iliad'],
        [/\bsky\b/, 'Sky'],
      ],
      ''
    );
    const detail = matchPattern(
      low,
      [
        [/energia elettrica|\bluce\b|\bkwh\b|\bpod\b/, 'Luce'],
        [/\bgas\b|\bsmc\b|\bpdr\b/, 'Gas'],
        [/idric|\bacqua\b|acquedotto/, 'Acqua'],
        [/fibra|internet|adsl|telefon/, 'InternetTelefono'],
        [/\btari\b|rifiuti/, 'RifiutiTARI'],
      ],
      'Utenza'
    );
    if (issuer) {
      return finalizeGenericRule('Personale/Finanze/Bollette_e_Utenze', docDate, 'Bolletta', issuer, detail, preservedTokens, 'Bolletta/utenza riconosciuta');
    }
  }

  // 4. ESTRATTI CONTO
  if (
    hasAny(head, [
      'estratto conto', 'riepilogo competenze', 'conto scalare', 'giacenza media',
      'documento di sintesi', 'contabile bancaria', 'disposizione di bonifico', 'ricevuta bonifico',
    ])
  ) {
    const issuer = matchPattern(
      low,
      [
        [/intesa\s*sanpaolo|isibank|isybank/, 'IntesaSanpaolo'],
        [/fineco/, 'Fineco'],
        [/unicredit/, 'UniCredit'],
        [/revolut/, 'Revolut'],
        [/poste\s*italiane|bancoposta|postepay/, 'PosteItaliane'],
        [/paypal/, 'PayPal'],
        [/bbva/, 'BBVA'],
        [/\bn26\b/, 'N26'],
        [/satispay/, 'Satispay'],
        [/\bhype\b/, 'Hype'],
      ],
      'Banca'
    );
    const detail = matchPattern(
      low,
      [
        [/giacenza media/, 'GiacenzaMedia'],
        [/bonifico/, 'RicevutaBonifico'],
        [/documento di sintesi/, 'DocumentoSintesi'],
        [/estratto conto|scalare/, 'ContoCorrente'],
      ],
      'Rendiconto'
    );
    return finalizeGenericRule('Personale/Finanze/Estratti_Conto_Archivio', docDate, 'EstrattoConto', issuer, detail, preservedTokens, 'Estratto conto / contabile bancaria');
  }

  // 5. AUTO E VEICOLI
  if (
    hasAny(head, [
      'certificato di assicurazione', 'polizza auto', 'responsabilità civile auto', 'rc auto',
      'carta verde', 'carta di circolazione', 'documento unico di circolazione',
      'tassa automobilistica', 'bollo auto', 'revisione veicolo', 'tagliando auto',
      'constatazione amichevole', 'aci - pubblico registro', 'verbale di contestazione',
    ])
  ) {
    const issuer = matchPattern(
      low,
      [
        [/unipol/, 'UnipolSai'],
        [/generali/, 'Generali'],
        [/allianz/, 'Allianz'],
        [/\baxa\b/, 'AXA'],
        [/prima\.it|prima assicurazioni/, 'Prima'],
        [/linear/, 'Linear'],
        [/verti/, 'Verti'],
        [/zurich/, 'Zurich'],
        [/sara assicurazioni/, 'Sara'],
        [/telepass/, 'Telepass'],
        [/\baci\b|pubblico registro/, 'ACI'],
        [/regione del veneto/, 'RegioneVeneto'],
      ],
      'Assicurazione'
    );
    let detail = matchPattern(
      low,
      [
        [/assicurazione|polizza|carta verde|rc auto/, 'PolizzaRCA'],
        [/bollo|tassa automobilistica/, 'BolloAuto'],
        [/revisione/, 'Revisione'],
        [/circolazione|libretto/, 'LibrettoCircolazione'],
        [/tagliando|officina/, 'Manutenzione'],
        [/verbale|multa/, 'VerbaleStradale'],
      ],
      'PraticaVeicolo'
    );
    if (plateToken) detail = `${detail}_${plateToken}`;
    return finalizeGenericRule('Personale/Auto_e_Veicoli', docDate, 'Auto', issuer, detail, preservedTokens, 'Documento veicolo/assicurazione');
  }

  // 6. UNIVERSITÀ
  if (
    hasAny(head, [
      'università', 'universita', 'piano di studi', 'tassa universitaria',
      'iscrizione universit', 'libretto universitario', "appello d'esame", 'corso di laurea',
      'laboratorio di progettazione', 'architettura', 'matricola ',
    ])
  ) {
    const isAdminUni = /piano di studi|tassa|iscrizione|immatricolazione|certificato di iscrizione|pagopa/i.test(low);
    const detail = isAdminUni
      ? 'CarrieraUniversitaria'
      : preservedTokens.length > 0
      ? preservedTokens.slice(0, 3).join('_')
      : 'MaterialeCorso';
    const destUni = isAdminUni ? 'Universita/Documenti_e_Piani_di_Studio' : 'Universita/Altri_Corsi_e_Progetti';
    return finalizeGenericRule(destUni, docDate, 'Universita', 'Ateneo', detail, preservedTokens, 'Documento universitario');
  }

  // 7. VIAGGI E BIGLIETTI
  if (
    hasAny(head, [
      "carta d'imbarco", 'boarding pass', 'biglietto elettronico', 'codice pnr',
      'trenitalia', 'italo - nuovo trasporto', 'ryanair', 'easyjet', 'wizz air',
      'prenotazione alberghiera', 'booking.com', 'airbnb',
    ]) &&
    !hasAny(low, ['fattura elettronica'])
  ) {
    const issuer = matchPattern(
      low,
      [
        [/trenitalia|frecciarossa|regionale/, 'Trenitalia'],
        [/italo/, 'Italo'],
        [/ryanair/, 'Ryanair'],
        [/easyjet/, 'EasyJet'],
        [/wizz/, 'WizzAir'],
        [/booking\.com/, 'Booking'],
        [/airbnb/, 'Airbnb'],
      ],
      'Viaggio'
    );
    const detail = /imbarco|boarding|ryanair|easyjet|wizz/i.test(low)
      ? 'Volo'
      : /trenitalia|italo/i.test(low)
      ? 'Treno'
      : 'Prenotazione';
    return finalizeGenericRule('Personale/Viaggi_e_Trasporti', docDate, 'Viaggio', issuer, detail, preservedTokens, 'Biglietto o prenotazione viaggio');
  }

  // 8. IDENTITÀ E CONTRATTI
  if (
    hasAny(head, [
      "carta d'identit", 'carta di identit', 'passaporto', 'patente di guida',
      'tessera sanitaria', 'codice fiscale', 'contratto di locazione', 'contratto di lavoro',
      'lettera di assunzione', 'scrittura privata', 'incarico professionale',
      'dichiarazione sostitutiva', 'autocertificazione',
    ])
  ) {
    const issuer = matchPattern(
      low,
      [
        [/ministero dell'interno|comune/, 'StatoItaliano'],
        [/motorizzazione|mit\b/, 'Motorizzazione'],
        [/sistema tessera sanitaria/, 'TesseraSanitaria'],
        [/inps/, 'INPS'],
      ],
      extractCapitalizedEntity(textNorm) || 'Ente'
    );
    const detail = matchPattern(
      low,
      [
        [/identit/, 'CartaIdentita'],
        [/passaporto/, 'Passaporto'],
        [/patente/, 'PatenteGuida'],
        [/tessera sanitaria|codice fiscale/, 'TesseraSanitaria'],
        [/locazione|affitto/, 'ContrattoLocazione'],
        [/assunzione|lavoro/, 'ContrattoLavoro'],
        [/autocertificazione|dichiarazione sostitutiva/, 'Autocertificazione'],
      ],
      'Contratto'
    );
    return finalizeGenericRule('Personale/Documenti_Identita', docDate, 'Documento', issuer, detail, preservedTokens, 'Documento identità o contratto');
  }

  // 9. FATTURE E RICEVUTE
  if (
    hasAny(head, [
      'fattura n', 'fattura elettronica', 'documento commerciale', 'ricevuta di pagamento',
      'ricevuta fiscale', 'ordine #', 'numero ordine', 'riepilogo ordine', 'totale documento',
      'imponibile', 'partita iva', 'cedente/prestatore',
    ])
  ) {
    const issuer = matchPattern(
      low,
      [
        [/amazon/, 'Amazon'],
        [/apple\s*(?:distribution|italia|inc)?/, 'Apple'],
        [/google/, 'Google'],
        [/adobe/, 'Adobe'],
        [/paypal/, 'PayPal'],
        [/stripe/, 'Stripe'],
        [/trenitalia/, 'Trenitalia'],
        [/italo/, 'Italo'],
        [/ryanair/, 'Ryanair'],
        [/booking\.com/, 'Booking'],
        [/ikea/, 'IKEA'],
        [/leroy\s*merlin/, 'LeroyMerlin'],
        [/decathlon/, 'Decathlon'],
      ],
      extractInvoiceIssuer(textNorm)
    );
    const invNumMatch = combined.match(/(?:fattura|ricevuta|ordine)\s*(?:n\.?|num\.?|#)?\s*([A-Z0-9\/-]{2,14})/i);
    const invToken = invNumMatch ? 'N' + sanitizePascal(invNumMatch[1]) : 'Acquisto';
    const catLabel = /fattura/i.test(low) ? 'Fattura' : 'Ricevuta';
    if (issuer) {
      return finalizeGenericRule('Personale/Finanze/Fatture_e_Ricevute', docDate, catLabel, issuer, invToken, preservedTokens, 'Fattura/ricevuta con emittente identificato');
    }
  }

  // 10. LAVORO / CV
  if (hasAny(head, ['preventivo', 'proposta commerciale', 'capitolato', 'relazione tecnica', 'curriculum vitae', 'brief progetto'])) {
    const isCv = /curriculum/i.test(low);
    const issuer = isCv ? 'Personale' : extractCapitalizedEntity(textNorm) || preservedTokens[0] || '';
    const detail = isCv ? 'CurriculumVitae' : /preventivo/i.test(low) ? 'Preventivo' : 'Elaborato';
    if (issuer) {
      return finalizeGenericRule(
        isCv ? 'Lavoro/Curriculum' : 'Lavoro',
        docDate,
        'Lavoro',
        issuer,
        detail,
        preservedTokens.slice(isCv ? 0 : 1),
        'Documento di lavoro/progetto'
      );
    }
  }

  return null;
}

/**
 * Classifica 100% in locale (nella RAM del browser) il testo estratto da PDF digitale o OCR locale.
 */
export function analyzeScannedTextLocally(
  extractedText: string,
  origName: string,
  sourceType: ScanSourceType
): ScanAnalysisResult {
  const split = splitFilename(origName);
  const origBase = split.base;
  const textClean = (extractedText || '').replace(/\r/g, '\n');
  const textSingle = textClean.replace(/\s+/g, ' ').trim();
  const low = `${origBase.replace(/[_-]+/g, ' ')} \n ${textSingle}`.toLowerCase();

  const alphaCount = (textSingle.match(/[A-Za-zÀ-ÿ]/g) || []).length;
  const lowTextQuality = sourceType !== 'digital_pdf' && alphaCount < 25;

  const todayIso = todayIsoLocal();
  const docDate = extractBestDate(textSingle, origBase, todayIso);
  const preservedTokens = extractUsefulOriginalTokens(origBase);

  // 1. BUSTA PAGA / CEDOLINO
  const isPayslip = hasAny(low, [
    'busta paga', 'cedolino', 'prospetto paga', 'libro unico del lavoro',
    'retribuzione netta', 'netto del mese', 'netto in busta', 'totale competenze',
    'trattenute irpef', 'imponibile previdenziale',
  ]);

  if (isPayslip) {
    const employer = extractPayslipEmployer(textClean) || preservedTokens[0] || 'DatoreLavoro';
    const netAmt = extractPayslipNetAmount(textClean);
    const compPeriod = extractCompetenceMonthLabel(low, docDate);
    const proposedName = `${docDate}_BustaPaga_${sanitizePascal(employer)}_${compPeriod}.pdf`;
    const payMethod: 'CONTANTI' | 'ELETTRONICO' = /bonifico|iban|accredito.*conto|banca/i.test(low)
      ? 'ELETTRONICO'
      : /contanti|assegno/i.test(low)
      ? 'CONTANTI'
      : 'ELETTRONICO';

    return {
      docKind: 'busta_paga',
      docKindLabel: 'Busta Paga / Cedolino',
      docDate,
      merchant: employer,
      proposedFileName: proposedName,
      targetFolder: 'Personale/Finanze/Buste_Paga',
      amount: netAmt,
      isIncome: true,
      paymentMethod: payMethod,
      excelCategory: 'Entrate',
      shouldAddToExcel: payMethod === 'CONTANTI' && netAmt > 0,
      duplicateFound: null,
      advice:
        payMethod === 'CONTANTI' && netAmt > 0
          ? 'Busta paga in contanti riconosciuta in locale: pronta per le Entrate.'
          : 'Archiviazione in Personale/Finanze/Buste_Paga (accredito bancario rilevato, nessun duplicato).',
      ocrPreview: textSingle.slice(0, 280),
      sourceType,
      confident: true,
      lowTextQuality,
    };
  }

  // 2. SCONTRINO FISCALE / RICEVUTA POS
  const isReceipt = hasAny(low, [
    'documento commerciale', 'vendita o prestazione', 'registratore telematico',
    'scontrino', 'totale complessivo', 'importo pagato', 'pagamento contanti',
    'pagamento elettronico', 'iva %', 'subtotale', 'resto ',
  ]);

  if (isReceipt) {
    const merchant = extractReceiptMerchant(textClean, low) || preservedTokens[0] || 'Esercente';
    const amountAbs = extractReceiptTotalAmount(textClean);
    const payMethod = detectReceiptPaymentMethod(low);
    const guessedCat = guessExcelCategoryFromReceipt(low, merchant);
    const amtLabel = amountAbs > 0 ? `${Math.round(amountAbs)}EUR` : 'Spesa';
    const cleanMerchPascal = sanitizePascal(merchant).slice(0, 28) || 'Esercente';
    const proposedName = `${docDate}_Scontrino_${cleanMerchPascal}_${amtLabel}.pdf`;

    const confident = amountAbs > 0 && (payMethod === 'CONTANTI' || payMethod === 'ELETTRONICO');
    let advice = '';
    if (amountAbs <= 0) {
      advice = 'Totale non leggibile con certezza: inseriscilo qui sotto se vuoi registrare la spesa in contanti.';
    } else if (payMethod === 'CONTANTI') {
      advice = '💵 Rilevato pagamento in CONTANTI (letto in locale): verrà aggiunto automaticamente alle Spese!';
    } else if (payMethod === 'ELETTRONICO') {
      advice = '💳 Rilevato pagamento con Carta/POS: verrà archiviato solo il PDF senza creare doppioni bancari.';
    } else {
      advice = 'Metodo di pagamento non indicato sullo scontrino: attiva "Aggiungi a Excel" se hai pagato in contanti.';
    }

    return {
      docKind: 'scontrino',
      docKindLabel: 'Scontrino / Ricevuta',
      docDate,
      merchant,
      proposedFileName: proposedName,
      targetFolder: 'Personale/Finanze/Scontrini_e_Ricevute',
      amount: amountAbs,
      isIncome: false,
      paymentMethod: payMethod,
      excelCategory: guessedCat,
      shouldAddToExcel: payMethod === 'CONTANTI' && amountAbs > 0,
      duplicateFound: null,
      advice,
      ocrPreview: textSingle.slice(0, 280),
      sourceType,
      confident,
      lowTextQuality,
    };
  }

  // 3. ALTRI DOCUMENTI RICONOSCIUTI (Salute, Bollette, Fatture, Fisco, IUAV, Auto, Viaggi, Identità...)
  const cls = classifyGenericDocument(origBase, textSingle, low, docDate, preservedTokens);
  if (cls && cls.confident) {
    const isMedical = cls.targetPath === 'Personale/Salute';
    const isBillOrInvoice = cls.targetPath.startsWith('Personale/Finanze/');
    const detectedAmt = isBillOrInvoice ? extractReceiptTotalAmount(textClean) : 0;

    return {
      docKind: isMedical ? 'salute' : 'documento',
      docKindLabel: isMedical ? 'Referto / Salute' : 'Documento Riconosciuto',
      docDate,
      merchant: cls.issuer || 'Ente',
      proposedFileName: cls.proposedName,
      targetFolder: cls.targetPath,
      amount: detectedAmt,
      isIncome: false,
      paymentMethod: 'ELETTRONICO',
      excelCategory:
        cls.targetPath.includes('Bollette')
          ? 'Casa & Bollette'
          : isMedical
          ? 'Salute & Cura Persona'
          : 'Shopping & Acquisti',
      shouldAddToExcel: false,
      duplicateFound: null,
      advice: `Classificato in locale per ${cls.targetPath} (${cls.reason}).`,
      ocrPreview: textSingle.slice(0, 280),
      sourceType,
      confident: true,
      lowTextQuality,
    };
  }

  // 4. DOCUMENTO NON RICONOSCIUTO CON CERTEZZA -> Smart Fallback
  const fallbackTok = preservedTokens.length > 0 ? preservedTokens.slice(0, 3).join('_') : 'Acquisizione';
  return {
    docKind: 'altro',
    docKindLabel: 'Documento da Confermare',
    docDate,
    merchant: preservedTokens[0] || 'Documento',
    proposedFileName: `${docDate}_Documento_Archivio_${fallbackTok}.pdf`,
    targetFolder: '_Inbox_Da_Smistare/Da_Rivedere',
    amount: 0,
    isIncome: false,
    paymentMethod: 'SCONOSCIUTO',
    excelCategory: 'Shopping & Acquisti',
    shouldAddToExcel: false,
    duplicateFound: null,
    advice: lowTextQuality
      ? 'Testo poco leggibile dall’OCR locale: verifica cartella/nome o prova con l’OCR privato Drive.'
      : 'Documento non riconosciuto automaticamente: scegli la cartella prima di archiviare.',
    ocrPreview: textSingle.slice(0, 280),
    sourceType,
    confident: false,
    lowTextQuality,
  };
}
