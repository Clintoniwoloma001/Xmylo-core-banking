// Writes a Word document (.docx) with the standard library: a heading and a table for each report, A3 landscape.
// A page has room for about a dozen columns, so a wide report shows its main ones and says where the rest are.
import { esc, zip } from './xlsx.mjs';

const MAX_COLUMNS = 12;
const MAX_ROWS = 5000; // Word becomes unusable well before Excel does
const PAGE = { w: 23811, h: 16838, margin: 720 };
const TONES = { stop: 'FF7C80', watch: 'FFEB84', go: 'A9D08E' };

const run = (text, { bold = false, size = 16 } = {}) => `<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/></w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
const para = (text, look = {}, more = '') => `<w:p><w:pPr>${more}<w:spacing w:after="${look.after ?? 40}"/>${look.right ? '<w:jc w:val="right"/>' : ''}</w:pPr>${text === '' ? '' : run(text, look)}</w:p>`;

function shown(v, column) {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'number') return String(v);
  if (/%$/.test(column)) return `${v.toFixed(1)}%`;
  return Number.isInteger(v) && !/NGN|Prin|Amount|Arrears|Interest|Bal\./.test(column) ? v.toLocaleString('en-NG') : v.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** @param {{ title: string, note?: string, columns: string[], rows: any[][], head?: any[][], word?: number[], total?: (row: any[]) => boolean, tone?: (row: any[]) => string, toneAt?: number }[]} sheets */
export function document(sheets) {
  const body = sheets.map((s, n) => {
    const pick = s.word ?? s.columns.map((_, i) => i).slice(0, MAX_COLUMNS);
    const width = Math.floor((PAGE.w - 2 * PAGE.margin) / Math.max(1, pick.length));
    const cell = (text, { fill, ...look } = {}) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''}</w:tcPr>${para(text, { after: 0, ...look })}</w:tc>`;
    const heading = `<w:tr><w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>${pick.map((i) => cell(s.columns[i], { bold: true, fill: '92D050' })).join('')}</w:tr>`;
    const rows = s.rows.slice(0, MAX_ROWS).map((r) => {
      const total = s.total?.(r) === true;
      return `<w:tr><w:trPr><w:cantSplit/></w:trPr>${pick.map((i) => cell(shown(r[i], s.columns[i]), { bold: total, right: typeof r[i] === 'number', fill: i === s.toneAt ? TONES[s.tone(r)] : total ? 'FFC000' : undefined })).join('')}</w:tr>`;
    });
    const missing = [pick.length < s.columns.length ? `${pick.length} of ${s.columns.length} columns are shown here; the Excel and CSV files have them all.` : '', s.rows.length > MAX_ROWS ? `The first ${MAX_ROWS} of ${s.rows.length} rows are shown here.` : ''].filter(Boolean).join(' ');
    const edge = (k) => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`;
    return [
      para(s.title, { bold: true, size: 32, after: 80 }, `<w:keepNext/>${n ? '<w:pageBreakBefore/>' : ''}`),
      ...(s.head ? s.head.map((l) => l.filter((v) => v !== null && v !== undefined && v !== '').join('   ')).filter((l) => l && l !== s.title) : [s.note ?? '']).map((l) => para(l, { size: 18 })),
      missing ? para(missing, { size: 18 }) : '',
      s.rows.length
        ? `<w:tbl><w:tblPr><w:tblW w:w="${width * pick.length}" w:type="dxa"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(edge).join('')}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="60" w:type="dxa"/><w:right w:w="60" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${pick.map(() => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>${heading}${rows.join('')}</w:tbl>`
        : para('Nothing to report.', { size: 18 }),
      para('')
    ].join('');
  }).join('');
  const x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return zip([
    ['[Content_Types].xml', `${x}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ['_rels/.rels', `${x}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ['word/document.xml', `${x}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="${PAGE.w}" w:h="${PAGE.h}" w:orient="landscape"/><w:pgMar w:top="${PAGE.margin}" w:right="${PAGE.margin}" w:bottom="${PAGE.margin}" w:left="${PAGE.margin}" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr></w:body></w:document>`]
  ]);
}
