// Plain-text extraction for binary documents (PDF, Word, Excel, PowerPoint,
// Hangul .hwpx) so their body can be read. Office formats are zip
// files of XML; we pull the text runs out with a small tokenizer instead of a
// heavy library. Layout, images and formulas are dropped on purpose.
import { unzipSync, strFromU8 } from 'fflate';
type FileMeta = { name: string; mimeType: string };

export type Extracted = { text: string; via: string; note?: string };

const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  hwpx: 'application/hwp+zip',
};

export type Kind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'hwpx';

export function extractKind(meta: FileMeta): Kind | null {
  const ext = meta.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  for (const [k, m] of Object.entries(MIME)) if (meta.mimeType === m) return k as Kind;
  if (ext === 'pdf' || ext === 'docx' || ext === 'xlsx' || ext === 'pptx' || ext === 'hwpx') return ext;
  if (ext === 'docm' || ext === 'dotx') return 'docx';
  if (ext === 'xlsm') return 'xlsx';
  if (ext === 'pptm' || ext === 'potx') return 'pptx';
  return null;
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

const tidy = (s: string) =>
  s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// Walk XML and collect text from `textTag` elements. Paragraph ends become
// newlines; table cells are joined with " | " and rows end a line.
function runs(
  xml: string,
  o: { textTag: string; para: string; breaks: string[]; tab?: string; cell?: string; row?: string },
): string {
  const re = /<(\/?)([\w:]+)([^>]*?)(\/?)>|([^<]+)/g;
  let out = '';
  let inText = 0;
  let cellDepth = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[5] !== undefined) {
      if (inText) out += unescapeXml(m[5]);
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2];
    const selfClosing = m[4] === '/';
    if (tag === o.textTag) {
      if (selfClosing) continue;
      inText += closing ? -1 : 1;
      if (inText < 0) inText = 0;
    } else if (tag === o.para && closing) {
      out += cellDepth ? ' ' : '\n';
    } else if (o.breaks.includes(tag) && !closing) {
      out += cellDepth ? ' ' : '\n';
    } else if (o.tab && tag === o.tab && !closing) {
      out += '\t';
    } else if (o.cell && tag === o.cell) {
      if (selfClosing) out += ' | ';
      else if (closing) {
        cellDepth = Math.max(0, cellDepth - 1);
        out = out.replace(/ +$/, '') + ' | ';
      } else cellDepth++;
    } else if (o.row && tag === o.row && closing) {
      out = out.replace(/ \| $/, '') + '\n';
    }
  }
  return out;
}

const byNumber = (a: string, b: string) => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);

function unzip(buf: Uint8Array, want: (name: string) => boolean) {
  const files = unzipSync(buf, { filter: (f) => want(f.name) });
  const get = (n: string) => (files[n] ? strFromU8(files[n]) : undefined);
  return { names: Object.keys(files), get };
}

function docx(buf: Uint8Array): Extracted {
  const z = unzip(buf, (n) => n === 'word/document.xml' || /^word\/(footnotes|endnotes)\.xml$/.test(n));
  const body = z.get('word/document.xml');
  if (body === undefined) throw new Error('word/document.xml not found; this is not a Word file.');
  const opts = { textTag: 'w:t', para: 'w:p', breaks: ['w:br', 'w:cr'], tab: 'w:tab', cell: 'w:tc', row: 'w:tr' };
  let text = runs(body, opts);
  const notes = ['word/footnotes.xml', 'word/endnotes.xml'].map((n) => z.get(n)).filter(Boolean).map((x) => tidy(runs(x!, opts))).filter(Boolean);
  if (notes.length) text += `\n\n--- notes ---\n${notes.join('\n')}`;
  return { text: tidy(text), via: 'extract docx' };
}

function pptx(buf: Uint8Array): Extracted {
  const z = unzip(buf, (n) => /^ppt\/(slides|notesSlides)\/(_rels\/)?[^/]+\.xml(\.rels)?$/.test(n));
  const slides = z.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
  if (!slides.length) throw new Error('No slides found; this is not a PowerPoint file.');
  const opts = { textTag: 'a:t', para: 'a:p', breaks: ['a:br'], cell: 'a:tc', row: 'a:tr' };
  const parts = slides.map((s, i) => {
    let t = tidy(runs(z.get(s)!, opts));
    const rels = z.get(s.replace('slides/', 'slides/_rels/') + '.rels') || '';
    const target = rels.match(/Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/)?.[1];
    const notes = target ? z.get(`ppt/notesSlides/${target}`) : undefined;
    if (notes) {
      // Notes pages repeat the slide number in a placeholder; keep the body text only.
      const n = tidy(runs(notes, opts)).replace(/^\d+$/m, '').trim();
      if (n) t += `\n\n[notes]\n${n}`;
    }
    return `--- slide ${i + 1} ---\n${t}`;
  });
  return { text: parts.join('\n\n'), via: 'extract pptx' };
}

function hwpx(buf: Uint8Array): Extracted {
  const z = unzip(buf, (n) => /^Contents\/section\d+\.xml$/.test(n));
  const sections = z.names.sort(byNumber);
  if (!sections.length) throw new Error('No Contents/section*.xml found; this is not an .hwpx file.');
  const opts = { textTag: 'hp:t', para: 'hp:p', breaks: ['hp:lineBreak'], tab: 'hp:tab', cell: 'hp:tc', row: 'hp:tr' };
  return { text: tidy(sections.map((s) => runs(z.get(s)!, opts)).join('\n')), via: 'extract hwpx' };
}

function colIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/)?.[0] || 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

function xlsx(buf: Uint8Array, maxRows = 2000): Extracted {
  const z = unzip(buf, (n) => n === 'xl/workbook.xml' || n === 'xl/_rels/workbook.xml.rels' || n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/[^/]+\.xml$/.test(n));
  const wb = z.get('xl/workbook.xml');
  if (wb === undefined) throw new Error('xl/workbook.xml not found; this is not an Excel file.');
  const rels = z.get('xl/_rels/workbook.xml.rels') || '';
  const relTarget = new Map<string, string>();
  for (const r of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = r[0].match(/\bId="([^"]+)"/)?.[1];
    const target = r[0].match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target) relTarget.set(id, target.replace(/^\/?xl\//, '').replace(/^\//, ''));
  }
  const shared: string[] = [];
  const ss = z.get('xl/sharedStrings.xml');
  if (ss) for (const si of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push([...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unescapeXml(t[1])).join(''));

  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((s) => ({
    name: unescapeXml(s[0].match(/\bname="([^"]*)"/)?.[1] || 'Sheet'),
    hidden: /\bstate="(hidden|veryHidden)"/.test(s[0]),
    rid: s[0].match(/\br:id="([^"]+)"/)?.[1] || '',
  }));
  let truncated = false;
  const out = sheets.map((s) => {
    const xml = z.get(`xl/${relTarget.get(s.rid) || ''}`);
    if (xml === undefined) return `## ${s.name}\n(sheet data not found)`;
    const rows: string[] = [];
    for (const row of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      // Keep the sheet's own row numbers: rows Excel did not store are blank lines.
      const rn = Number(row[1].match(/\br="(\d+)"/)?.[1] || rows.length + 1);
      while (rows.length < rn - 1 && rows.length < maxRows) rows.push('');
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      const cells: string[] = [];
      for (const c of (row[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const inner = c[2] || '';
        const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
        const type = attrs.match(/\bt="([^"]+)"/)?.[1];
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let value = '';
        if (type === 's' && v !== undefined) value = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') value = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unescapeXml(t[1])).join('');
        else if (type === 'b' && v !== undefined) value = v === '1' ? 'TRUE' : 'FALSE';
        else if (v) value = unescapeXml(v);
        else {
          const f = inner.match(/<f\b[^>]*>([\s\S]*?)<\/f>/)?.[1];
          if (f) value = `=${unescapeXml(f)}`;
        }
        const idx = ref ? colIndex(ref) : cells.length;
        while (cells.length < idx) cells.push('');
        cells[idx] = csvCell(value);
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      rows.push(cells.join(','));
    }
    while (rows.length && rows[rows.length - 1] === '') rows.pop();
    return `## ${s.name}${s.hidden ? ' (hidden)' : ''}\n${rows.join('\n')}`;
  });
  return {
    text: out.join('\n\n'),
    via: 'extract xlsx',
    note: `Cell values only (formulas show their last saved result; dates appear as Excel serial numbers).${truncated ? ` Each sheet is cut at ${maxRows} rows.` : ''}`,
  };
}

async function pdf(buf: Uint8Array): Promise<Extracted> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(buf);
  const { totalPages, text } = await extractText(doc, { mergePages: false });
  const pages = (text as string[]).map((t, i) => `--- page ${i + 1} ---\n${tidy(t)}`);
  const empty = (text as string[]).every((t) => !t.trim());
  return {
    text: pages.join('\n\n'),
    via: `extract pdf (${totalPages} pages)`,
    ...(empty ? { note: 'No text layer found. This looks like a scanned PDF; its text needs OCR, which this server does not do.' } : {}),
  };
}

export async function extract(kind: Kind, buf: Uint8Array): Promise<Extracted> {
  switch (kind) {
    case 'pdf':
      return pdf(buf);
    case 'docx':
      return docx(buf);
    case 'pptx':
      return pptx(buf);
    case 'xlsx':
      return xlsx(buf);
    case 'hwpx':
      return hwpx(buf);
  }
}
