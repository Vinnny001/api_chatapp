import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';

// PDF documents (statements and admin reports), A4, built from simple blocks:
//   renderPdf({ title, subtitle, info: [[label, value]], blocks: [
//     { heading, kv: [[label, value]] },
//     { heading, table: { columns: [{ label, width, align }], rows: [[...]], totals: [...] } },
//     { heading, text } ], footer })
// The built-in Helvetica font only has Latin letters: anything else (emoji, other scripts) is left out.

const GREEN = '#0b7a55';
const INK = '#1d2329';
const MUTED = '#66707a';
const LINE = '#d9dee3';
const STRIPE = '#f4f6f8';

// The app's logo, top right of the first page (api/assets/logo.png, the app icon).
const LOGO = (() => {
  try {
    return fs.readFileSync(fileURLToPath(new URL('../../assets/logo.png', import.meta.url)));
  } catch {
    return null;
  }
})();
const LOGO_SIZE = 52;

const clean = (v) =>
  String(v ?? '')
    .replace(/[^\n\x20-\x7E\xA0-\xFF‘’“”–—•…·€]/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();

export function renderPdf({ title, subtitle, info = [], blocks = [], footer = '' }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: clean(title), Author: 'ChatApp', Producer: 'ChatApp' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom - 24;
    const ensure = (h) => {
      if (doc.y + h > bottom()) doc.addPage();
    };

    // Header
    doc.rect(0, 0, doc.page.width, 6).fill(GREEN);
    if (LOGO) doc.image(LOGO, left + width - LOGO_SIZE, 20, { width: LOGO_SIZE, height: LOGO_SIZE });
    const textW = width - (LOGO ? LOGO_SIZE + 12 : 0);
    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(11).text('ChatApp', left, 24);
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(18).text(clean(title), left, 42, { width: textW });
    if (subtitle) doc.fillColor(MUTED).font('Helvetica').fontSize(10).text(clean(subtitle), { width: textW });
    doc.y = Math.max(doc.y, 20 + LOGO_SIZE + 4);
    doc.moveDown(0.6);
    if (info.length) {
      const y0 = doc.y;
      const colW = width / 2;
      info.forEach(([k, v], i) => {
        const x = left + (i % 2) * colW;
        const y = y0 + Math.floor(i / 2) * 28;
        doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(clean(k).toUpperCase(), x, y, { width: colW - 10 });
        doc.fillColor(INK).font('Helvetica-Bold').fontSize(10).text(clean(v), x, y + 10, { width: colW - 10, lineBreak: false, ellipsis: true });
      });
      doc.y = y0 + Math.ceil(info.length / 2) * 28 + 4;
      doc.x = left;
    }

    for (const b of blocks) {
      ensure(60);
      doc.moveDown(0.6);
      if (b.heading) {
        doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text(clean(b.heading), left, doc.y, { width });
        doc.moveTo(left, doc.y + 2).lineTo(left + width, doc.y + 2).lineWidth(0.6).strokeColor(LINE).stroke();
        doc.moveDown(0.5);
      }
      if (b.text) {
        doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(clean(b.text), left, doc.y, { width });
      }
      if (b.kv) {
        for (const [k, v, strong] of b.kv) {
          ensure(16);
          const y = doc.y;
          doc.fillColor(MUTED).font('Helvetica').fontSize(9.5).text(clean(k), left, y, { width: width * 0.6 });
          doc.fillColor(INK).font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).text(clean(v), left + width * 0.6, y, { width: width * 0.4, align: 'right' });
          doc.y = Math.max(doc.y, y + 14);
        }
      }
      if (b.table) table(doc, b.table, { left, width, ensure, bottom });
      doc.x = left;
    }

    // Footer on every page
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      // (below the bottom margin: without lifting it, writing there would start a new page)
      const margin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const y = doc.page.height - margin - 8;
      doc.fillColor(MUTED).font('Helvetica').fontSize(7.5);
      doc.text(clean(footer), left, y, { width: width - 70, lineBreak: false, ellipsis: true });
      doc.text(`Page ${i + 1} of ${range.count}`, left + width - 70, y, { width: 70, align: 'right', lineBreak: false });
      doc.page.margins.bottom = margin;
    }
    doc.end();
  });
}

function table(doc, { columns, rows, totals, empty = 'Nothing in this period.' }, { left, width, ensure, bottom }) {
  const total = columns.reduce((n, c) => n + (c.width || 1), 0);
  const cols = columns.map((c) => ({ ...c, w: ((c.width || 1) / total) * width }));
  const pad = 3;
  const head = () => {
    const y = doc.y;
    doc.rect(left, y, width, 16).fill(GREEN);
    let x = left;
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff');
    for (const c of cols) {
      doc.text(clean(c.label), x + pad, y + 4.5, { width: c.w - pad * 2, align: c.align || 'left', lineBreak: false, ellipsis: true });
      x += c.w;
    }
    doc.y = y + 16;
  };
  const row = (cells, { bold = false, stripe = false } = {}) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
    const h = Math.max(14, ...cells.map((v, i) => doc.heightOfString(clean(v), { width: cols[i].w - pad * 2 }) + 6));
    if (doc.y + h > bottom()) {
      doc.addPage();
      head();
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
    }
    const y = doc.y;
    if (stripe) doc.rect(left, y, width, h).fill(STRIPE);
    let x = left;
    cells.forEach((v, i) => {
      doc.fillColor(INK).text(clean(v), x + pad, y + 3, { width: cols[i].w - pad * 2, align: cols[i].align || 'left' });
      x += cols[i].w;
    });
    doc.y = y + h;
  };
  ensure(40);
  head();
  if (!rows.length) {
    doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(empty, left + pad, doc.y + 4, { width });
    doc.moveDown(0.4);
  }
  rows.forEach((r, i) => row(r, { stripe: i % 2 === 1 }));
  if (totals) {
    doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.8).strokeColor(INK).stroke();
    row(totals, { bold: true });
  }
}
