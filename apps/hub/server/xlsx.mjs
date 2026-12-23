// Writes an Excel workbook (.xlsx) with the standard library: one sheet per report. Text is always written as
// text, so nothing a customer typed can run as a formula.
import { crc32, deflateRawSync } from 'node:zlib';

// eslint-disable-next-line no-control-regex
export const esc = (v) => String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const column = (i) => (i >= 26 ? column(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));

export function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(data);
    const file = Buffer.from(name, 'utf8');
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0);
    head.writeUInt16LE(0x0800, 2); // names are UTF-8
    head.writeUInt16LE(8, 4);
    head.writeUInt32LE(0x00210000, 6); // a fixed date: 1980-01-01
    head.writeUInt32LE(crc32(data), 10);
    head.writeUInt32LE(packed.length, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(file.length, 22);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), head, file, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), head, tail, file);
    offset += 30 + file.length + packed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(central.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, central, Buffer.from('PK\x05\x06', 'latin1'), end]);
}

const FILLS = { heading: 'FF92D050', total: 'FFFFC000', stop: 'FFFF7C80', watch: 'FFFFEB84', go: 'FFA9D08E' };
/** Looks a cell can have, by name. Colours follow the bank's own portfolio monitor. */
const LOOKS = ['plain', 'bold', 'money', 'count', 'percent', 'heading', 'title', 'total', 'totalMoney', 'totalCount', 'totalPercent', 'stop', 'watch', 'go'];
const look = (n) => LOOKS.indexOf(n);
const xf = (n) => {
  const fill = n === 'heading' ? 2 : n.startsWith('total') ? 3 : { stop: 4, watch: 5, go: 6 }[n] ?? 0;
  const font = n === 'title' ? 2 : /^(bold|heading|total)/.test(n) ? 1 : 0;
  const format = /money$/i.test(n) ? 4 : /count$/i.test(n) ? 3 : /percent$/i.test(n) ? 164 : 0;
  const border = n === 'heading' || n.startsWith('total') ? 1 : 0;
  return `<xf xfId="0" numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="${border}" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"${n === 'heading' ? ' applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' : '/>'}`;
};

/**
 * One sheet per report. `head`: lines above the table instead of the usual title and note. `groups`: a heading row over
 * several columns, [text, first column, last column]. `total(row)`: true for rows to stress. `tone(row)`: stop, watch or
 * go, colours the column `toneAt`.
 * @param {{ title: string, note?: string, columns: string[], rows: any[][], head?: any[][], groups?: [string, number, number][], total?: (row: any[]) => boolean, tone?: (row: any[]) => string, toneAt?: number }[]} sheets
 */
export function workbook(sheets) {
  const used = new Set();
  const names = sheets.map((s) => {
    const base = s.title.replace(/[\\/?*[\]:']/g, ' ').trim().slice(0, 31) || 'Report';
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, 28)} ${i}`;
    used.add(name.toLowerCase());
    return name;
  });
  const cell = (v, at, name) => {
    const style = look(name);
    if (v === null || v === undefined || v === '') return style > 4 ? `<c r="${at}" s="${style}"/>` : '';
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${at}" s="${style}"><v>${/percent$/i.test(name) ? Number((v / 100).toFixed(6)) : v}</v></c>`;
    return `<c r="${at}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${esc(v).slice(0, 32_000)}</t></is></c>`;
  };
  const MONEY = /\bNGN\b|^amount$|^fee$|\bBal\.|Prin\.|Past Due Interest|Loan Fees|Outstanding Amount|Loan Arrears|Loan Amount|^Paid |^Due Interest|Unpaid Interest|Payment Amount|Collateral Value/i;
  const sheet = (s) => {
    const head = s.head ?? [[s.title], [s.note ?? ''], []];
    const kinds = s.columns.map((c) => (MONEY.test(c) ? 'money' : /%$/.test(c) ? 'percent' : /number$/i.test(c) ? 'count' : 'plain'));
    const top = head.length + (s.groups ? 1 : 0) + 1;
    const widths = s.columns.map((c, i) => Math.min(48, Math.max(10, Math.min(String(c).length, 18) + 2, ...s.rows.slice(0, 500).map((r) => String(r[i] ?? '').length + 4))));
    const cols = widths.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
    const line = (cells, y, tall) => `<row r="${y}"${tall ? ` ht="${tall}" customHeight="1"` : ''}>${cells.join('')}</row>`;
    const out = head.map((r, y) => line(r.map((v, x) => cell(v, `${column(x)}${y + 1}`, y === 0 ? 'title' : x === 0 && s.head ? 'bold' : 'plain')), y + 1));
    if (s.groups) {
      const over = s.columns.map(() => '');
      for (const [text, from] of s.groups) over[from] = text;
      out.push(line(over.map((v, x) => cell(v, `${column(x)}${top - 1}`, 'heading')), top - 1, 32));
    }
    out.push(line(s.columns.map((v, x) => cell(v, `${column(x)}${top}`, 'heading')), top, 32));
    s.rows.forEach((r, n) => {
      const total = s.total?.(r) === true;
      out.push(line(r.map((v, x) => {
        const kind = kinds[x];
        const name = x === s.toneAt ? s.tone(r) : total ? (kind === 'plain' ? 'total' : `total${kind[0].toUpperCase()}${kind.slice(1)}`) : kind;
        return cell(v, `${column(x)}${top + 1 + n}`, name);
      }), top + 1 + n));
    });
    const merges = (s.groups ?? []).filter(([, a, b]) => b > a).map(([, a, b]) => `<mergeCell ref="${column(a)}${top - 1}:${column(b)}${top - 1}"/>`);
    const left = s.freeze ?? 0;
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane${left ? ` xSplit="${left}"` : ''} ySplit="${top}" topLeftCell="${column(left)}${top + 1}" activePane="${left ? 'bottomRight' : 'bottomLeft'}" state="frozen"/></sheetView></sheetViews>${cols}<sheetData>${out.join('')}</sheetData>${s.rows.length ? `<autoFilter ref="A${top}:${column(s.columns.length - 1)}${top + s.rows.length}"/>` : ''}${merges.length ? `<mergeCells count="${merges.length}">${merges.join('')}</mergeCells>` : ''}<pageSetup orientation="landscape"/></worksheet>`;
  };
  const x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zip([
    ['[Content_Types].xml', `${x}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `${x}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${x}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${x}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${names.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${x}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.0%"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="16"/><name val="Calibri"/></font></fonts><fills count="${2 + Object.keys(FILLS).length}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${Object.values(FILLS).map((c) => `<fill><patternFill patternType="solid"><fgColor rgb="${c}"/><bgColor indexed="64"/></patternFill></fill>`).join('')}</fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="${LOOKS.length}">${LOOKS.map(xf).join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheet(s)])
  ]);
}
