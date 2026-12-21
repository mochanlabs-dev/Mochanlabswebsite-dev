// Save-as files for the CLMS lists: an Excel workbook or a PDF table of whatever the screen shows.
//
// A spec describes one list: { title, sheet, columns: [{ header, width, type, value(row) }] }.
//   type: 'text' (default) | 'number' | 'date' | 'datetime'
// Both formats read the same spec, so a screen needs describing only once.

// The two libraries are loaded only when a file is asked for. They are big, and a problem loading either must never
// take the rest of the admin API (or the licence check) down with it.

const TZ = 'Asia/Kolkata';
const dateText = (d) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: TZ });
const dateTimeText = (d) => new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: TZ });

/** What a cell shows as plain text (used by the PDF, and for width hints). */
function cellText(col, row) {
  const v = col.value(row);
  if (v == null || v === '') return '';
  if (col.type === 'date') return dateText(v);
  if (col.type === 'datetime') return dateTimeText(v);
  return String(v);
}

async function toXlsx(spec, rows) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Mochan Labs CLMS';
  wb.created = new Date();
  const ws = wb.addWorksheet(spec.sheet || spec.title, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = spec.columns.map((c) => ({ header: c.header, width: c.width || 18 }));

  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D1B3E' } };
  head.alignment = { vertical: 'middle' };
  head.height = 22;

  for (const row of rows) {
    // Strings stay text in Excel, so a client called "=SUM(A1)" is shown as typed, never run as a formula.
    ws.addRow(spec.columns.map((c) => {
      const v = c.value(row);
      if (v == null || v === '') return null;
      if (c.type === 'date' || c.type === 'datetime') return new Date(v);
      if (c.type === 'number') return Number(v);
      return String(v);
    }));
  }
  spec.columns.forEach((c, i) => {
    if (c.type === 'date') ws.getColumn(i + 1).numFmt = 'dd mmm yyyy';
    if (c.type === 'datetime') ws.getColumn(i + 1).numFmt = 'dd mmm yyyy hh:mm';
  });
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: spec.columns.length } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function toPdf(spec, rows, meta = {}) {
  // import(), not require(): the PDF library pulls in a module that only loads as ESM on the hosting runtime.
  const { default: PDFDocument } = await import('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true, info: { Title: `${spec.title} - Mochan Labs CLMS` } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const usable = doc.page.width - left - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom - 14;

    // Column widths follow the spec's widths, scaled to fill the page.
    const total = spec.columns.reduce((n, c) => n + (c.width || 18), 0);
    const widths = spec.columns.map((c) => ((c.width || 18) / total) * usable);
    const PAD = 4, SIZE = 8, MAX_LINES = 3;

    const heading = () => {
      doc.font('Helvetica-Bold').fontSize(14).fillColor('#0d1b3e').text(spec.title, left, doc.page.margins.top, { lineBreak: false });
      doc.font('Helvetica').fontSize(8).fillColor('#6b6b70')
        .text(`${rows.length} row${rows.length === 1 ? '' : 's'}${meta.note ? ' - ' + meta.note : ''}   |   Made ${dateTimeText(new Date())}`, left, doc.page.margins.top + 19, { lineBreak: false });
      doc.y = doc.page.margins.top + 38;
    };

    const header = () => {
      const y = doc.y;
      doc.rect(left, y, usable, 18).fill('#0d1b3e');
      doc.font('Helvetica-Bold').fontSize(SIZE).fillColor('#ffffff');
      let x = left;
      spec.columns.forEach((c, i) => { doc.text(c.header, x + PAD, y + 5, { width: widths[i] - PAD * 2, lineBreak: false, ellipsis: true }); x += widths[i]; });
      doc.y = y + 18;
    };

    heading();
    header();
    doc.font('Helvetica').fontSize(SIZE);

    rows.forEach((row, n) => {
      const cells = spec.columns.map((c) => cellText(c, row));
      // Tall enough for the longest cell, up to a few lines; anything longer is cut with "...".
      const lineH = doc.currentLineHeight(true);
      let lines = 1;
      cells.forEach((t, i) => {
        const h = doc.heightOfString(t || ' ', { width: widths[i] - PAD * 2 });
        lines = Math.max(lines, Math.min(MAX_LINES, Math.round(h / lineH)));
      });
      const h = lines * lineH + 8;
      if (doc.y + h > bottom()) { doc.addPage(); heading(); header(); doc.font('Helvetica').fontSize(SIZE); }

      const y = doc.y;
      if (n % 2) doc.rect(left, y, usable, h).fill('#f4f5f7');
      doc.fillColor('#1a1a1f');
      let x = left;
      cells.forEach((t, i) => {
        doc.text(t, x + PAD, y + 4, { width: widths[i] - PAD * 2, height: lines * lineH, ellipsis: true });
        x += widths[i];
      });
      doc.y = y + h;
    });

    if (!rows.length) doc.font('Helvetica').fontSize(10).fillColor('#6b6b70').text('Nothing to show.', left, doc.y + 10);

    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(pages.start + i);
      doc.page.margins.bottom = 0; // writing inside the bottom margin would otherwise start a new page
      doc.font('Helvetica').fontSize(7).fillColor('#6b6b70')
        .text(`Page ${i + 1} of ${pages.count}`, left, doc.page.height - 24, { width: usable, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

module.exports = { toXlsx, toPdf, cellText };
