/**
 * Dec 20 (SPEC-ASSETS sections 3 and 4, lane ASSETS-BE): PDF and Word import.
 *
 *  - PDF: magic, size and page checks before any browser; the real render
 *    (puppeteer's Chrome + pdf.js 2.0.550, skipped when Chrome is missing)
 *    stores one hidden 'page' image per page with its size in points, its
 *    text and its tone; maxPages and truncated; a password PDF answers
 *    pdf_password, a broken one bad_pdf; at most 2 imports at once (429
 *    import_busy); timeout; all or nothing; the caps before rendering; the
 *    render page is network-dead and pdf.js never evaluates code.
 *  - DOCX: the zip check (bombs, ZIP64, encryption, no document); mammoth +
 *    cheerio to blocks (headings, bold, https links, lists, tables, images
 *    by index with alt, merged paragraphs, caps); old .doc and broken files;
 *    images are never data: URIs.
 *  - Controller and routes: raw bodies on the import routes only, 413 JSON,
 *    the per-user limiter.
 * Fixtures are built in the test (no binary files in the repo).
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const ReportAsset = require('../src/models/ReportAsset');
const assets = require('../src/services/reportAssetService');
const svc = require('../src/services/reportImportService');
const controller = require('../src/controllers/reportAssetController');
const auditService = require('../src/services/auditService');

const WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();

// ─── Builders ────────────────────────────────────────────────────

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w = 3, h = 2) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 0x80);
  for (let y = 0; y < h; y += 1) raw[y * (w + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * A zip of { name: Buffer|string } (deflated). `lie`: { [name]: declared
 * uncompressed size } to forge the headers (a zip bomb); `flags` per name.
 */
function zip(files, { lie = {}, flags = {}, store = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = store ? data : zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const size = Object.prototype.hasOwnProperty.call(lie, name) ? lie[name] : data.length;
    const crc = crc32(data);
    const method = store ? 0 : 8;
    const f = flags[name] || 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(f, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(f, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const xml = (s) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${s}`;
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const wr = (t, b) => `<w:r>${b ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
const wp = (inner, style, num) =>
  `<w:p>${style || num ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${num ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${num}"/></w:numPr>` : ''}</w:pPr>` : ''}${inner}</w:p>`;
const drawing = (rid, descr) => `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="2743200" cy="1543050"/><wp:docPr id="1" name="Picture 1" descr="${descr}"/>
<a:graphic xmlns:a="${NS_A}"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="i.png"/><pic:cNvPicPr/></pic:nvPicPr>
<pic:blipFill><a:blip r:embed="${rid}" xmlns:r="${NS_R}"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="1543050"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
const tc = (t) => `<w:tc><w:p>${wr(t)}</w:p></w:tc>`;
const tr = (cells) => `<w:tr>${cells.map(tc).join('')}</w:tr>`;

/** A real .docx: `body` is the w:body XML; media are extra word/media files. */
function docx(body, { media = { 'image1.png': png(4, 3) }, extraRels = '' } = {}) {
  const style = (id, name) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/></w:style>`;
  const absNum = (id, fmt, text) =>
    `<w:abstractNum w:abstractNumId="${id}"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/></w:lvl></w:abstractNum>`;
  const files = {
    '[Content_Types].xml': xml(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="emf" ContentType="image/x-emf"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`),
    '_rels/.rels': xml(`<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/_rels/document.xml.rels': xml(`<Relationships xmlns="${PKG_REL}">
<Relationship Id="rId1" Type="${NS_R}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${NS_R}/numbering" Target="numbering.xml"/>
<Relationship Id="rId10" Type="${NS_R}/image" Target="media/image1.png"/>
<Relationship Id="rId11" Type="${NS_R}/hyperlink" Target="https://example.com/audit" TargetMode="External"/>
<Relationship Id="rId12" Type="${NS_R}/hyperlink" Target="http://example.com/plain" TargetMode="External"/>${extraRels}</Relationships>`),
    'word/styles.xml': xml(
      `<w:styles xmlns:w="${NS_W}">${style('Normal', 'Normal')}${style('Title', 'Title')}${style('Heading1', 'heading 1')}${style('Heading2', 'heading 2')}${style('Heading4', 'heading 4')}${style('ListParagraph', 'List Paragraph')}</w:styles>`
    ),
    'word/numbering.xml': xml(`<w:numbering xmlns:w="${NS_W}">${absNum(0, 'bullet', '•')}${absNum(1, 'decimal', '%1.')}
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`),
    'word/document.xml': xml(`<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}"><w:body>${body}<w:sectPr/></w:body></w:document>`),
  };
  for (const [name, bytes] of Object.entries(media)) files[`word/media/${name}`] = bytes;
  return zip(files);
}

const SAMPLE_BODY = [
  wp(wr('Acme November Report'), 'Title'),
  wp(wr('Summary'), 'Heading1'),
  wp(wr('Organic clicks grew ') + wr('18 percent', true) + wr(' month over month.')),
  wp(wr('A second paragraph.')),
  wp(wr('Ranked 42 keywords in the top 10'), 'ListParagraph', 1),
  wp(wr('Won 3 AI Overview citations'), 'ListParagraph', 1),
  wp(wr('Next steps'), 'Heading2'),
  wp(wr('Refresh the pricing page'), 'ListParagraph', 2),
  wp(wr('Pitch two guest posts'), 'ListParagraph', 2),
  wp(wr('Deep detail'), 'Heading4'),
  wp(drawing('rId10', 'Traffic chart')),
  `<w:tbl>${tr(['Query', 'Clicks', 'Position'])}${tr(['acme widgets', '1,204', '2.1'])}${tr(['buy widgets', '388', '5.4'])}</w:tbl>`,
  wp(`<w:hyperlink r:id="rId11">${wr('Read the full audit')}</w:hyperlink>`),
  wp(`<w:hyperlink r:id="rId12">${wr('Plain link')}</w:hyperlink>`),
].join('');

/**
 * A hand-written PDF (no Chrome needed to make it). `pages`: [{ w, h, ops }]
 * where ops is the content stream. `encrypt`: a Standard security handler
 * whose U value matches no password (pdf.js then asks for one).
 */
function pdfDoc(pages, { encrypt = false } = {}) {
  const objs = [];
  const add = (body) => {
    objs.push(body);
    return objs.length;
  };
  const catalog = add(null);
  const pagesId = add(null);
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = [];
  for (const p of pages) {
    const content = add(`<< /Length ${Buffer.byteLength(p.ops, 'latin1')} >>\nstream\n${p.ops}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${p.w} ${p.h}] /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let enc = 0;
  if (encrypt) enc = add(`<< /Filter /Standard /V 1 /R 2 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> /P -44 >>`);
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R${enc ? ` /Encrypt ${enc} 0 R /ID [<${'01'.repeat(16)}> <${'01'.repeat(16)}>]` : ''} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const DARK_PAGE = { w: 960, h: 540, ops: '0.08 0.1 0.25 rg 0 0 960 540 re f BT /F1 48 Tf 1 1 1 rg 64 400 Td (Acme Monthly SEO Report) Tj ET' };
const LIGHT_PAGE = { w: 960, h: 540, ops: 'BT /F1 40 Tf 0 0 0 rg 64 400 Td (Top queries) Tj ET' };

async function chromeAvailable() {
  try {
    return await require('../src/services/reportPdfService').isAvailable();
  } catch {
    return false;
  }
}

const code = async (p) => {
  try {
    await p;
  } catch (e) {
    return { status: e.status, code: e.code, message: e.message, retryAfter: e.retryAfter };
  }
  return null;
};

// ─── A fake browser (the launch seam) ────────────────────────────

/**
 * A puppeteer-like browser. `pages`: what _inPageRender answers per page;
 * `open`: what _inPageOpen answers; `hang`: a step that never settles.
 */
function fakeBrowser({ open = { numPages: 1 }, render = () => ({ widthPt: 960, heightPt: 540, tone: 'light', text: 'Hi', mime: 'image/png', base64: png(8, 4).toString('base64') }), hang = null } = {}) {
  const state = { closed: false, handler: null, interception: false, contexts: 0, scripts: [], evaluated: [] };
  const never = () => new Promise(() => {});
  const page = {
    setRequestInterception: async (v) => {
      state.interception = v;
    },
    on: (ev, fn) => {
      if (ev === 'request') state.handler = fn;
    },
    goto: async (url) => {
      if (hang === 'goto') return never();
      state.url = url;
      return null;
    },
    addScriptTag: async ({ content }) => {
      state.scripts.push(content.length);
    },
    evaluate: async (fn, ...args) => {
      state.evaluated.push(fn.name || 'anonymous');
      // pdf.js goes in through a main-world evaluate (WEDGE: no addScriptTag).
      if (fn.name === 'inject') {
        state.scripts.push(String(args[0]).length);
        return true;
      }
      if (fn.name === '_inPageOpen') {
        state.openSource = String(fn);
        return typeof open === 'function' ? open() : open;
      }
      if (fn.name === '_inPageRender') {
        if (hang === 'render') return never();
        return render(args[0]);
      }
      return undefined;
    },
  };
  const browser = {
    createBrowserContext: async () => {
      state.contexts += 1;
      return { newPage: async () => page };
    },
    close: async () => {
      state.closed = true;
    },
  };
  return { browser, state, launch: async () => browser };
}

// ─── Pure ────────────────────────────────────────────────────────

describe('PDF checks (pure)', () => {
  it('isPdf: %PDF- within the first 1024 bytes', () => {
    assert.equal(svc.isPdf(Buffer.from('%PDF-1.7\n...')), true);
    assert.equal(svc.isPdf(Buffer.concat([Buffer.alloc(500, 0x20), Buffer.from('%PDF-1.4\n')])), true, 'junk before the header');
    assert.equal(svc.isPdf(Buffer.concat([Buffer.alloc(1100, 0x20), Buffer.from('%PDF-1.4\n')])), false);
    assert.equal(svc.isPdf(Buffer.from('<html>%PDF</html>')), false);
    assert.equal(svc.isPdf(png()), false);
    assert.equal(svc.isPdf('not a buffer'), false);
  });

  it('clampMaxPages: 1..30, default 30', () => {
    assert.equal(svc.clampMaxPages(undefined), 30);
    assert.equal(svc.clampMaxPages('5'), 5);
    assert.equal(svc.clampMaxPages(0), 30);
    assert.equal(svc.clampMaxPages('-3'), 30);
    assert.equal(svc.clampMaxPages('99'), 30);
    assert.equal(svc.clampMaxPages('abc'), 30);
    assert.equal(svc.clampMaxPages(2.7), 2);
  });

  it('baseName: no folder, no extension, cleaned, with a fallback', () => {
    assert.equal(svc.baseName('C:\\deck\\Q4 deck.pdf', 'PDF'), 'Q4 deck');
    assert.equal(svc.baseName('a/b/report.final.pdf', 'PDF'), 'report.final');
    assert.equal(svc.baseName('', 'PDF'), 'PDF');
    assert.equal(svc.baseName(undefined, 'PDF'), 'PDF');
    assert.equal(svc.baseName('\u0007.pdf', 'PDF'), 'PDF');
  });

  it('every message is plain copy (no em dash, no semicolon, no product name)', () => {
    for (const m of Object.values(svc.MESSAGES)) assert.doesNotMatch(m, /[—;]|SupaRank/, m);
  });

  it('SEC-3: the import Chrome gets a minimal env (no secrets) and browser-wide network denial', () => {
    const env = { PATH: '/usr/bin', HOME: '/home/app', TMPDIR: '/tmp', MONGODB_URI: 'mongodb://secret', STRIPE_SECRET_KEY: 'sk_live_x', JWT_SECRET: 'j', OPENROUTER_API_KEY: 'k' };
    assert.deepStrictEqual(svc.chromeEnv(env), { PATH: '/usr/bin', HOME: '/home/app', TMPDIR: '/tmp' });
    const o = svc.chromeLaunchOptions({ sandbox: false, env });
    assert.deepStrictEqual(o.env, { PATH: '/usr/bin', HOME: '/home/app', TMPDIR: '/tmp' });
    assert.ok(o.args.includes('--no-sandbox'));
    assert.ok(o.args.includes('--host-resolver-rules=MAP * ~NOTFOUND'));
    assert.ok(o.args.includes('--proxy-server=127.0.0.1:9'));
    assert.ok(o.args.some((a) => a.startsWith('--js-flags=--max-old-space-size=')));
    const sandboxed = svc.chromeLaunchOptions({ sandbox: true, env });
    assert.ok(!sandboxed.args.includes('--no-sandbox'));
    // The real launch uses these options (never puppeteer's default env = process.env).
    const src = fs.readFileSync(path.join(__dirname, '../src/services/reportImportService.js'), 'utf8');
    assert.equal((src.match(/puppeteer\.launch\(chromeLaunchOptions\(/g) || []).length, 2);
    assert.ok(!/puppeteer\.launch\(\{/.test(src));
  });

  it('SEC-4: pdf.js gets a 40 megapixel image cap; pages are size-checked before any canvas', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/services/reportImportService.js'), 'utf8');
    assert.ok(src.includes('maxImageSize: window.__pdfMaxImagePixels'));
    assert.equal(svc.PDF_MAX_IMAGE_PIXELS, 40 * 1000 * 1000);
    assert.ok(src.indexOf("return { error: 'PageSize' }") < src.indexOf("document.createElement('canvas')"));
  });

  it('pdf.js never evaluates code: isEvalSupported is always false in the source', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'reportImportService.js'), 'utf8');
    const uses = src.match(/isEvalSupported:\s*(\w+)/g) || [];
    assert.ok(uses.length >= 1);
    for (const u of uses) assert.match(u, /false$/);
  });
});

describe('DOCX zip check (pure)', () => {
  const minimal = () => ({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document/>' });
  const refuses = (buf) =>
    assert.throws(() => svc.checkDocxZip(buf), (e) => {
      assert.equal(e.status, 400);
      assert.equal(e.code, 'bad_docx');
      return true;
    });

  it('a small real docx passes, deflated or stored', () => {
    svc.checkDocxZip(zip(minimal()));
    svc.checkDocxZip(zip(minimal(), { store: true }));
    svc.checkDocxZip(docx(SAMPLE_BODY));
  });

  it('refuses junk, a cut file, an encrypted entry and other methods', () => {
    refuses(Buffer.from('not a zip at all, just some words'));
    refuses(zip(minimal()).subarray(0, 40));
    refuses(zip(minimal(), { flags: { 'word/document.xml': 1 } }));
    refuses(Buffer.alloc(10));
  });

  it('refuses a zip bomb: declared sizes over the caps (real sizes: see the openDocxFile tests)', () => {
    // Declares more than 100 MB for one entry.
    refuses(zip(minimal(), { lie: { 'word/document.xml': 101 * 1024 * 1024 } }));
    // ZIP64 markers.
    refuses(zip(minimal(), { lie: { 'word/document.xml': 0xffffffff } }));
    // XML parts mammoth would parse: over 8 MB each or 16 MB in all is a
    // size answer (413 docx_too_large), not "not a Word file".
    const tooMuchText = (buf) =>
      assert.throws(() => svc.checkDocxZip(buf), (e) => {
        assert.deepStrictEqual([e.status, e.code, e.message], [413, 'docx_too_large', svc.MESSAGES.docx_text_too_large]);
        return true;
      });
    tooMuchText(zip({ ...minimal(), 'word/document.xml': Buffer.alloc(26 * 1024 * 1024, 0x20) }));
    tooMuchText(zip({ ...minimal(), 'word/a.xml': Buffer.alloc(20 * 1024 * 1024, 0x20), 'word/b.xml': Buffer.alloc(20 * 1024 * 1024, 0x20), 'word/c.xml': Buffer.alloc(20 * 1024 * 1024, 0x20) }));
    // A broken zip that also declares too much XML is still bad_docx.
    refuses(zip({ ...minimal(), 'word/document.xml': Buffer.alloc(9 * 1024 * 1024, 0x20) }, { flags: { '[Content_Types].xml': 1 } }));
    // A big image is fine (only XML is parsed in memory).
    svc.checkDocxZip(zip({ ...minimal(), 'word/media/big.bmp': Buffer.alloc(40 * 1024 * 1024, 0x20) }));
  });
});

// ─── SEC-1 / SEC-2 / BE-2 / BE-4 regressions ─────────────────────

/** Zip parts as [name, local+data Buffer, central header Buffer] for forging. */
function zipParts(files) {
  const out = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    const lb = Buffer.concat([local, nameBuf, comp]);
    out.push({ local: lb, central: Buffer.concat([central, nameBuf]) });
    offset += lb.length;
  }
  return out;
}
function eocdRecord(count, cdSize, cdOffset) {
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(count, 8);
  e.writeUInt16LE(count, 10);
  e.writeUInt32LE(cdSize, 12);
  e.writeUInt32LE(cdOffset, 16);
  return e;
}

describe('DOCX zip: one reader, every header (SEC-1)', () => {
  const docXml = (t) => xml(`<w:document xmlns:w="${NS_W}"><w:body>${wp(wr(t))}</w:body></w:document>`);
  const base = () => [
    ['[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'],
    ['word/document.xml', docXml('CHECKED')],
  ];

  it('a hidden extra central header (the end record counts fewer) is refused, by the check and by the import', async () => {
    const parts = zipParts([...base(), ['word/document.xml', docXml('UNCHECKED')]]);
    const locals = Buffer.concat(parts.map((x) => x.local));
    const cd = Buffer.concat(parts.map((x) => x.central));
    // The end record says 2 entries; the directory holds 3.
    const buf = Buffer.concat([locals, cd, eocdRecord(2, cd.length, locals.length)]);
    assert.throws(() => svc.checkDocxZip(buf), (e) => e.code === 'bad_docx');
    assert.equal((await code(svc.importDocx({ bytes: buf }))).code, 'bad_docx');
  });

  it('a repeated name is refused even when the counts agree', () => {
    const parts = zipParts([...base(), ['word/document.xml', docXml('UNCHECKED')]]);
    const locals = Buffer.concat(parts.map((x) => x.local));
    const cd = Buffer.concat(parts.map((x) => x.central));
    const buf = Buffer.concat([locals, cd, eocdRecord(3, cd.length, locals.length)]);
    assert.throws(() => svc.checkDocxZip(buf), (e) => e.code === 'bad_docx');
  });

  it('a gap between the directory and the end record (a shifted second zip) is refused', () => {
    const parts = zipParts(base());
    const locals = Buffer.concat(parts.map((x) => x.local));
    const cd = Buffer.concat(parts.map((x) => x.central));
    const buf = Buffer.concat([locals, cd, Buffer.alloc(64), eocdRecord(2, cd.length, locals.length)]);
    assert.throws(() => svc.checkDocxZip(buf), (e) => e.code === 'bad_docx');
  });

  it('mammoth never sees the raw bytes: it reads our zip object only', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/services/reportImportService.js'), 'utf8');
    assert.ok(src.includes('mammoth.convertToHtml(\n      { file },'));
    assert.ok(!/convertToHtml\(\s*\{\s*buffer/.test(src));
  });

  it('a part that inflates past its declared size is refused while inflating (import answers bad_docx)', async () => {
    const lying = zip(
      { '[Content_Types].xml': '<Types/>', 'word/document.xml': Buffer.from(docXml('x') + ' '.repeat(2 * 1024 * 1024)) },
      { lie: { 'word/document.xml': 1024 } }
    );
    svc.checkDocxZip(lying); // declared sizes are fine
    assert.equal((await code(svc.importDocx({ bytes: lying }))).code, 'bad_docx');
  });

  it('openDocxFile inflates each part once and gives the same Buffer back', async () => {
    const buf = zip({ 'word/media/a.png': png(4, 3) });
    const f = svc.openDocxFile(buf, svc.checkDocxZip(buf));
    const a = await f.read('word/media/a.png');
    const b = await f.read('word/media/a.png');
    assert.equal(a, b);
    assert.equal(f.stats.inflated, 1);
  });
});

describe('DOCX images: one per part, a total budget (SEC-2, BE-2)', () => {
  const imgRels = (n) => Array.from({ length: n }, (_, i) => `<Relationship Id="rIdM${i}" Type="${NS_R}/image" Target="media/m${i}.png"/>`).join('');

  it('one image referenced 60 times: inflated once, answered once, every block points at it', async () => {
    const body = Array.from({ length: 60 }, () => wp(drawing('rId10', 'same'))).join('');
    const out = await svc.importDocx({ bytes: docx(body) });
    assert.equal(out.images.length, 1);
    const imgs = out.blocks.filter((b) => b.type === 'image');
    assert.equal(imgs.length, 60);
    assert.ok(imgs.every((b) => b.image === 0));
    assert.deepStrictEqual(out.warnings, []);
  });

  it('more than 40 different images: the first 40 come in, with a note', async () => {
    const media = {};
    for (let i = 0; i < 42; i += 1) media[`m${i}.png`] = png(4 + i, 3);
    const body = Array.from({ length: 42 }, (_, i) => wp(drawing(`rIdM${i}`, `x${i}`))).join('');
    const out = await svc.importDocx({ bytes: docx(body, { media, extraRels: imgRels(42) }) });
    assert.equal(out.images.length, 40);
    assert.equal(out.blocks.filter((b) => b.type === 'image').length, 40);
    assert.ok(out.warnings.includes('Images after the first 40 were left out.'));
  });

  it('images stop at 25 MB in all, before inflating the next one, with a note', async () => {
    const media = {};
    // 4 images of 9 MB: the 3rd would pass 25 MB.
    for (let i = 0; i < 4; i += 1) {
      const b = Buffer.alloc(9 * 1024 * 1024, 0);
      png(4, 3).copy(b);
      b[100] = i;
      media[`m${i}.png`] = b;
    }
    const body = Array.from({ length: 4 }, (_, i) => wp(drawing(`rIdM${i}`, `x${i}`))).join('');
    const out = await svc.importDocx({ bytes: docx(body, { media, extraRels: imgRels(4) }) });
    assert.equal(out.images.length, 2);
    const total = out.images.reduce((n, im) => n + Buffer.from(im.base64, 'base64').length, 0);
    assert.ok(total <= svc.DOCX_IMAGES_MAX_TOTAL_BYTES);
    assert.ok(out.warnings.includes('Images after the first 25 MB were left out.'));
  });

  it('an image over 10 MB is left out without being inflated', async () => {
    const big = Buffer.alloc(11 * 1024 * 1024, 0);
    const out = await svc.importDocx({ bytes: docx(wp(drawing('rId10', 'big')), { media: { 'image1.png': big } }) });
    assert.equal(out.images.length, 0);
    assert.ok(out.warnings.includes('Images over 10 MB were left out.'));
  });
});

describe('DOCX main part from _rels/.rels (BE-4)', () => {
  it('word/document2.xml named by the officeDocument relationship imports like mammoth reads it', async () => {
    const buf = zip({
      '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`,
      '_rels/.rels': xml(`<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="word/document2.xml"/></Relationships>`),
      'word/document2.xml': xml(`<w:document xmlns:w="${NS_W}"><w:body>${wp(wr('Hello from document2'))}</w:body></w:document>`),
    });
    const out = await svc.importDocx({ bytes: buf });
    assert.deepStrictEqual(out.blocks, [{ type: 'text', text: 'Hello from document2' }]);
  });

  it('a zip with no main part at all is still bad_docx', async () => {
    assert.equal((await code(svc.importDocx({ bytes: zip({ 'ppt/presentation.xml': '<p/>' }) }))).code, 'bad_docx');
  });
});

describe('DOCX HTML to blocks (pure)', () => {
  it('headings, bold, https links only, lists, tables, images by index, merged paragraphs', () => {
    const html = [
      '<h1>Title</h1>',
      '<p>One <strong>bold</strong> word.</p>',
      '<p>See <a href="https://ex.com/a b(c)">the audit</a> and <a href="http://ex.com">plain</a> and <a href="javascript:alert(1)">bad</a>.</p>',
      '<ul><li>First<ul><li>Nested</li></ul></li><li>Second</li></ul>',
      '<ol><li>Step one</li><li>Step two</li></ol>',
      '<h5>Small</h5>',
      '<p><img src="asset:0" alt="Chart" />Caption text</p>',
      '<table><tr><th><p>Q</p></th><th>Clicks</th></tr><tr><td>a</td><td>1</td></tr><tr><td></td><td></td></tr></table>',
      '<p><img src="" alt="skipped" /></p>',
    ].join('');
    const { blocks, notes } = svc.htmlToBlocks(html);
    assert.deepStrictEqual(notes, []);
    assert.deepStrictEqual(blocks, [
      { type: 'heading', level: 'h1', text: 'Title' },
      {
        type: 'text',
        text: 'One **bold** word.\n\nSee [the audit](https://ex.com/a%20b%28c%29) and plain and bad.\n\n- First\n- Nested\n- Second\n\n1. Step one\n2. Step two',
      },
      { type: 'heading', level: 'h3', text: 'Small' },
      { type: 'image', image: 0, alt: 'Chart' },
      { type: 'text', text: 'Caption text' },
      { type: 'table', rows: [['Q', 'Clicks'], ['a', '1']] },
    ]);
  });

  it('a text block holds at most 4000 characters (on paragraph boundaries)', () => {
    const para = `<p>${'word '.repeat(300).trim()}</p>`; // 1499 characters
    const { blocks } = svc.htmlToBlocks(para.repeat(5));
    assert.equal(blocks.length, 3);
    assert.ok(blocks.every((b) => b.type === 'text' && b.text.length <= 4000));
  });

  it('caps blocks and says so', () => {
    const html = Array.from({ length: 20 }, (_, i) => `<h2>H${i}</h2><p>P${i}</p>`).join('');
    const { blocks, notes } = svc.htmlToBlocks(html, { maxBlocks: 5 });
    assert.equal(blocks.length, 5);
    assert.deepStrictEqual(notes, ['The document was cut after 5 blocks.']);
  });

  it('headings are clipped to 200 characters; empty ones are skipped', () => {
    const { blocks } = svc.htmlToBlocks(`<h2>${'x'.repeat(300)}</h2><h1>  </h1>`);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].text.length, 200);
  });
});

// ─── DOCX through mammoth ────────────────────────────────────────

describe('importDocx (mammoth + cheerio)', () => {
  it('turns a real .docx into blocks and images; never a data: URI', async () => {
    const out = await svc.importDocx({ bytes: docx(SAMPLE_BODY) });
    assert.deepStrictEqual(out.blocks, [
      { type: 'heading', level: 'h1', text: 'Acme November Report' },
      { type: 'heading', level: 'h1', text: 'Summary' },
      {
        type: 'text',
        text: 'Organic clicks grew **18 percent** month over month.\n\nA second paragraph.\n\n- Ranked 42 keywords in the top 10\n- Won 3 AI Overview citations',
      },
      { type: 'heading', level: 'h2', text: 'Next steps' },
      { type: 'text', text: '1. Refresh the pricing page\n2. Pitch two guest posts' },
      { type: 'heading', level: 'h3', text: 'Deep detail' },
      { type: 'image', image: 0, alt: 'Traffic chart' },
      { type: 'table', rows: [['Query', 'Clicks', 'Position'], ['acme widgets', '1,204', '2.1'], ['buy widgets', '388', '5.4']] },
      { type: 'text', text: '[Read the full audit](https://example.com/audit)\n\nPlain link' },
    ]);
    assert.equal(out.images.length, 1);
    assert.deepStrictEqual([out.images[0].mime, out.images[0].alt], ['image/png', 'Traffic chart']);
    assert.ok(Buffer.from(out.images[0].base64, 'base64').equals(png(4, 3)));
    assert.deepStrictEqual(out.warnings, []);
    assert.doesNotMatch(JSON.stringify(out.blocks), /data:/);
  });

  it('an EMF image is left out with a note; the others keep their order', async () => {
    const body = [wp(drawing('rId20', 'Old chart')), wp(drawing('rId10', 'New chart'))].join('');
    const out = await svc.importDocx({
      bytes: docx(body, {
        media: { 'image1.png': png(4, 3), 'old.emf': Buffer.from('EMF data here') },
        extraRels: `<Relationship Id="rId20" Type="${NS_R}/image" Target="media/old.emf"/>`,
      }),
    });
    assert.deepStrictEqual(out.blocks, [{ type: 'image', image: 0, alt: 'New chart' }]);
    assert.equal(out.images.length, 1);
    assert.deepStrictEqual(out.warnings, ['Images in EMF format were left out. Save them as PNG or JPG to add them.']);
  });

  it('an empty document says so', async () => {
    const out = await svc.importDocx({ bytes: docx(wp('')) });
    assert.deepStrictEqual(out.blocks, []);
    assert.deepStrictEqual(out.warnings, ['This document has no text or images to add.']);
  });

  it('old .doc or a password: its own message; not a zip, a broken zip, empty or over 15 MB refused', async () => {
    const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]);
    assert.deepStrictEqual(await code(svc.importDocx({ bytes: ole })), {
      status: 400,
      code: 'bad_docx',
      message: 'This is an old Word file (.doc) or it has a password. Save it as .docx without a password and try again.',
      retryAfter: undefined,
    });
    for (const bad of [Buffer.from('not a docx'), zip({ 'a.txt': 'x' }), Buffer.alloc(0), null, docx(SAMPLE_BODY).subarray(0, 200), Buffer.from([0x50]), Buffer.from([0x50, 0x4b, 3, 4])]) {
      const r = await code(svc.importDocx({ bytes: bad }));
      assert.equal(r.status, 400);
      assert.equal(r.code, 'bad_docx');
      assert.equal(r.message, 'This file is not a Word .docx file. Save it as .docx and try again.');
    }
    // document.xml that is not XML: mammoth fails, we answer bad_docx.
    const broken = zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<<<not xml' });
    assert.equal((await code(svc.importDocx({ bytes: broken }))).code, 'bad_docx');
    const big = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(svc.DOCX_MAX_BYTES)]);
    assert.deepStrictEqual((await code(svc.importDocx({ bytes: big }))).status, 413);
  });
});

// ─── PDF with a database ─────────────────────────────────────────

const logs = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
let audits = [];
const realFromReq = auditService.fromReq;

before(async () => {
  await connect();
  await ReportAsset.init();
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  audits = [];
  auditService.fromReq = (_req, entry) => audits.push(entry);
  logs.length = 0;
  for (const k of Object.keys(realConsole)) console[k] = (...a) => logs.push(a.join(' '));
});
afterEach(() => {
  auditService.fromReq = realFromReq;
  Object.assign(console, realConsole);
});

const input = (extra = {}) => ({ workspaceId: WS, organizationId: ORG, userId: String(USER), bytes: pdfDoc([LIGHT_PAGE]), name: 'Q4 deck.pdf', ...extra });

describe('importPdf (fake browser)', () => {
  it('stores each page as a hidden page image, answers size, text and tone; never listed', async () => {
    const fb = fakeBrowser({
      open: { numPages: 2 },
      render: (n) => ({ widthPt: 960, heightPt: 540, tone: n === 1 ? 'dark' : 'light', text: `Page ${n}`, mime: 'image/png', base64: png(16, 9).toString('base64') }),
    });
    const out = await svc.importPdf(input(), { launch: fb.launch });
    assert.equal(out.pageCount, 2);
    assert.equal(out.truncated, false);
    assert.deepStrictEqual(out.pages.map((p) => [p.widthPt, p.heightPt, p.text, p.tone, p.asset.kind, p.asset.name]), [
      [960, 540, 'Page 1', 'dark', 'page', 'Q4 deck page 1'],
      [960, 540, 'Page 2', 'light', 'page', 'Q4 deck page 2'],
    ]);
    const rows = await ReportAsset.find({ workspaceId: WS }).lean();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.kind === 'page' && r.hiddenAt instanceof Date && String(r.organizationId) === String(ORG)));
    assert.deepStrictEqual(await assets.listAssets(WS), [], 'pages never show in the library');
    assert.ok(await assets.getPublicAsset(out.pages[0].asset.id), 'served publicly like any image');
    // The render page: a fresh context, network-dead, closed after.
    assert.equal(fb.state.contexts, 1);
    assert.equal(fb.state.interception, true);
    assert.equal(fb.state.url, 'about:blank');
    assert.equal(fb.state.closed, true);
    assert.equal(fb.state.scripts.length, 2, 'pdf.worker.js and pdf.js injected');
    assert.match(fb.state.openSource, /isEvalSupported: false/);
    assert.equal(svc.activeImports(), 0);
  });

  it('the render page aborts every request but about:blank', async () => {
    const fb = fakeBrowser();
    await svc.importPdf(input(), { launch: fb.launch });
    const req = (url) => {
      const r = { url: () => url, continued: false, aborted: null };
      r.continue = async () => {
        r.continued = true;
      };
      r.abort = async (why) => {
        r.aborted = why;
      };
      fb.state.handler(r);
      return r;
    };
    assert.equal(req('about:blank').continued, true);
    for (const u of ['https://evil.test/x.png', 'http://169.254.169.254/latest', 'file:///etc/passwd', 'data:text/html,hi']) {
      const r = req(u);
      assert.equal(r.continued, false, u);
      assert.equal(r.aborted, 'blockedbyclient', u);
    }
  });

  it('maxPages renders only the first pages and says truncated', async () => {
    const fb = fakeBrowser({ open: { numPages: 12 } });
    const out = await svc.importPdf(input({ maxPages: '3' }), { launch: fb.launch });
    assert.deepStrictEqual([out.pages.length, out.pageCount, out.truncated], [3, 12, true]);
  });

  it('password, broken, empty and missing pdf.js map to plain errors; the browser always closes', async () => {
    const cases = [
      [{ error: 'PasswordException' }, 400, 'pdf_password', 'This PDF has a password. Remove the password and try again.'],
      [{ error: 'InvalidPDFException' }, 400, 'bad_pdf', svc.MESSAGES.bad_pdf],
      [{ error: 'MissingPDFException' }, 400, 'bad_pdf', svc.MESSAGES.bad_pdf],
      [{ numPages: 0 }, 400, 'bad_pdf', 'This PDF has no pages.'],
      [{ error: 'PdfJsMissing' }, 501, 'pdf_unavailable', svc.MESSAGES.pdf_unavailable],
    ];
    for (const [open, status, c, message] of cases) {
      const fb = fakeBrowser({ open });
      const r = await code(svc.importPdf(input(), { launch: fb.launch }));
      assert.deepStrictEqual([r.status, r.code, r.message], [status, c, message], JSON.stringify(open));
      assert.equal(fb.state.closed, true);
    }
    assert.equal(await ReportAsset.countDocuments(), 0);
  });

  it('checks the bytes before any browser: not a PDF, empty, over 30 MB', async () => {
    let launched = 0;
    const launch = async () => {
      launched += 1;
      return fakeBrowser().browser;
    };
    for (const bytes of [png(), Buffer.alloc(0), null, Buffer.from('hello world, not a pdf')]) {
      assert.equal((await code(svc.importPdf(input({ bytes }), { launch }))).code, 'bad_pdf');
    }
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(svc.PDF_MAX_BYTES)]);
    assert.deepStrictEqual(await code(svc.importPdf(input({ bytes: big }), { launch })), {
      status: 413,
      code: 'too_large',
      message: 'PDF files can be up to 30 MB.',
      retryAfter: undefined,
    });
    assert.equal(launched, 0);
  });

  it('a browser that does not start is 501 pdf_unavailable', async () => {
    const r = await code(svc.importPdf(input(), { launch: async () => { throw new Error('no chrome'); } }));
    assert.deepStrictEqual([r.status, r.code], [501, 'pdf_unavailable']);
    assert.equal(svc.activeImports(), 0);
  });

  it('at most 2 imports at once: the third is 429 import_busy with a retry time; slots come back', async () => {
    const gates = [];
    const slow = () => {
      const fb = fakeBrowser();
      return async () => {
        await new Promise((r) => gates.push(r));
        return fb.browser;
      };
    };
    // SEC-6: one running import per person, so three people here.
    const a = svc.importPdf(input({ userId: 'user-a' }), { launch: slow() });
    const b = svc.importPdf(input({ userId: 'user-b' }), { launch: slow() });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(svc.activeImports(), 2);
    const r = await code(svc.importPdf(input({ userId: 'user-c' }), { launch: fakeBrowser().launch }));
    assert.deepStrictEqual([r.status, r.code, r.retryAfter], [429, 'import_busy', 15]);
    assert.equal(r.message, 'Other imports are running right now. Try again in a few seconds.');
    gates.forEach((g) => g());
    await Promise.all([a, b]);
    assert.equal(svc.activeImports(), 0);
    assert.ok(await svc.importPdf(input(), { launch: fakeBrowser().launch }));
  });

  it('a render that never ends is 504 import_timeout; the browser closes and stored pages go', async () => {
    let calls = 0;
    const fb = fakeBrowser({ open: { numPages: 2 } });
    const realEvaluate = null;
    void realEvaluate;
    const browser = fb.browser;
    const launch = async () => browser;
    // Page 1 renders, page 2 hangs.
    const page = await (await browser.createBrowserContext()).newPage();
    const evaluate = page.evaluate;
    page.evaluate = async (fn, ...args) => {
      if (fn.name === '_inPageRender') {
        calls += 1;
        if (calls === 2) return new Promise(() => {});
      }
      return evaluate(fn, ...args);
    };
    const r = await code(svc.importPdf(input(), { launch, timeoutMs: 300 }));
    assert.deepStrictEqual([r.status, r.code], [504, 'import_timeout']);
    assert.equal(r.message, 'This PDF took too long to read. Try fewer pages or a smaller file.');
    assert.equal(fb.state.closed, true);
    assert.equal(await ReportAsset.countDocuments(), 0, 'page 1 was discarded');
    assert.equal(svc.activeImports(), 0);
  });

  it('all or nothing: a page the checks refuse removes the pages stored before it', async () => {
    const fb = fakeBrowser({
      open: { numPages: 3 },
      render: (n) => ({ widthPt: 10, heightPt: 10, tone: 'light', text: '', mime: 'image/png', base64: (n === 3 ? Buffer.from('not an image') : png()).toString('base64') }),
    });
    const r = await code(svc.importPdf(input(), { launch: fb.launch }));
    assert.equal(r.code, 'bad_image');
    assert.equal(await ReportAsset.countDocuments(), 0);
  });

  it('a page too detailed for 5 MB even when smaller is 413 too_large', async () => {
    const fb = fakeBrowser({ render: () => ({ widthPt: 10, heightPt: 10, tone: 'light', text: '', error: 'TooLarge' }) });
    const r = await code(svc.importPdf(input(), { launch: fb.launch }));
    assert.deepStrictEqual([r.status, r.code, r.message], [413, 'too_large', 'Page 1 is too detailed to import. Try a smaller file.']);
  });

  it('a workspace at its stored limit is refused before rendering (purging old hidden images first)', async () => {
    const row = (extra = {}) => ({ assetId: assets.newAssetId(), workspaceId: WS, kind: 'upload', mime: 'image/png', bytes: Buffer.from([1]), size: 1, width: 1, height: 1, ...extra });
    await ReportAsset.insertMany(Array.from({ length: assets.ASSETS_STORED_MAX }, () => row({ hiddenAt: new Date() })));
    let launched = 0;
    const r = await code(svc.importPdf(input(), { launch: async () => { launched += 1; return fakeBrowser().browser; } }));
    assert.deepStrictEqual([r.status, r.code], [409, 'asset_cap']);
    assert.equal(launched, 0);
    // Old hidden images nothing uses are purged, then it works.
    await ReportAsset.updateMany({}, { $set: { hiddenAt: new Date(Date.now() - assets.PURGE_AFTER_MS - 1000) } });
    const out = await svc.importPdf(input(), { launch: fakeBrowser().launch });
    assert.equal(out.pages.length, 1);
  });

  it('the 200 listed cap never refuses pages: a library full of uploads can still import a PDF', async () => {
    const row = () => ({ assetId: assets.newAssetId(), workspaceId: WS, kind: 'upload', mime: 'image/png', bytes: Buffer.from([1]), size: 1, width: 1, height: 1 });
    await ReportAsset.insertMany(Array.from({ length: assets.ASSETS_PER_WORKSPACE }, row));
    await rejectsUpload();
    const out = await svc.importPdf(input(), { launch: fakeBrowser({ open: { numPages: 2 } }).launch });
    assert.equal(out.pages.length, 2);
    async function rejectsUpload() {
      await assert.rejects(assets.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }), (e) => e.code === 'asset_cap');
    }
  });

  it('a request that goes away stops before the next page and leaves nothing stored', async () => {
    const gone = new AbortController();
    const fb = fakeBrowser({
      open: { numPages: 3 },
      render: (n) => {
        if (n === 2) gone.abort();
        return { widthPt: 10, heightPt: 10, tone: 'light', text: '', mime: 'image/png', base64: png().toString('base64') };
      },
    });
    const r = await code(svc.importPdf(input({ signal: gone.signal }), { launch: fb.launch }));
    assert.deepStrictEqual([r.status, r.code], [499, 'import_cancelled']);
    assert.equal(await ReportAsset.countDocuments(), 0);
    assert.equal(fb.state.closed, true);
    assert.equal(svc.activeImports(), 0);
  });

  it('BE-3: an abort during a long page stops at once: 499, slot back, browser closed (no wait for the page)', async () => {
    const gone = new AbortController();
    const fb = fakeBrowser({ hang: 'render' });
    const started = Date.now();
    const p = code(svc.importPdf(input({ signal: gone.signal }), { launch: fb.launch, timeoutMs: 60_000 }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(svc.activeImports(), 1);
    gone.abort();
    const r = await p;
    assert.deepStrictEqual([r.status, r.code], [499, 'import_cancelled']);
    assert.ok(Date.now() - started < 5000);
    assert.equal(svc.activeImports(), 0);
    assert.equal(fb.state.closed, true);
  });

  it('SEC-6: one running PDF import per person: a second one from the same person is 429, others still run', async () => {
    let gate;
    const fb = fakeBrowser();
    const slow = async () => {
      await new Promise((r) => { gate = r; });
      return fb.browser;
    };
    const a = svc.importPdf(input({ userId: 'same-user' }), { launch: slow });
    await new Promise((r) => setTimeout(r, 30));
    const r = await code(svc.importPdf(input({ userId: 'same-user' }), { launch: fakeBrowser().launch }));
    assert.deepStrictEqual([r.status, r.code, r.retryAfter], [429, 'import_busy', 15]);
    assert.equal(r.message, 'Your other PDF import is still running. Try again when it is done.');
    assert.ok(await svc.importPdf(input({ userId: 'other-user' }), { launch: fakeBrowser().launch }));
    gate();
    await a;
    assert.equal(svc.activeImports(), 0);
    assert.ok(await svc.importPdf(input({ userId: 'same-user' }), { launch: fakeBrowser().launch }));
  });

  it('SEC-4: a page that draws past its own budget is 413 too detailed, even with time left overall', async () => {
    const fb = fakeBrowser({ hang: 'render' });
    const r = await code(svc.importPdf(input(), { launch: fb.launch, timeoutMs: 60_000, pageTimeoutMs: 60 }));
    assert.deepStrictEqual([r.status, r.code], [413, 'too_large']);
    assert.equal(r.message, 'Page 1 is too detailed to import. Try a smaller file.');
    assert.equal(fb.state.closed, true);
    assert.equal(svc.activeImports(), 0);
  });

  it('SEC-4: an absurd page size is refused with a plain message', async () => {
    const fb = fakeBrowser({ render: () => ({ error: 'PageSize' }) });
    const r = await code(svc.importPdf(input(), { launch: fb.launch }));
    assert.deepStrictEqual([r.status, r.code], [400, 'bad_pdf']);
    assert.equal(r.message, 'Page 1 is too big to import. Save it smaller and try again.');
  });

  it('SEC-4: a renderer that crashes (out of memory) is 413 too detailed, not a broken file', async () => {
    const fb = fakeBrowser();
    const page = await (await fb.browser.createBrowserContext()).newPage();
    const handlers = {};
    page.on = (ev, fn) => {
      handlers[ev] = fn;
      if (ev === 'request') fb.state.handler = fn;
    };
    const evaluate = page.evaluate;
    page.evaluate = async (fn, ...args) => {
      if (fn.name === '_inPageRender') {
        handlers.error(new Error('Page crashed!'));
        throw new Error('Target closed');
      }
      return evaluate(fn, ...args);
    };
    const r = await code(svc.importPdf(input(), { launch: fb.launch }));
    assert.deepStrictEqual([r.status, r.code], [413, 'too_large']);
  });

  it('a browser that starts after the deadline is closed once it does', async () => {
    const fb = fakeBrowser();
    let resolveLaunch;
    const launch = () => new Promise((r) => { resolveLaunch = r; });
    const r = await code(svc.importPdf(input(), { launch, timeoutMs: 30 }));
    assert.equal(r.code, 'import_timeout');
    resolveLaunch(fb.browser);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(fb.state.closed, true);
  });

  it('pages are purged an hour after an import no report kept; pages a report uses stay', async () => {
    const fb = fakeBrowser({ open: { numPages: 2 } });
    const out = await svc.importPdf(input(), { launch: fb.launch });
    const [kept, dropped] = out.pages.map((p) => p.asset.id);
    const ReportDesign = require('../src/models/ReportDesign');
    await ReportDesign.collection.insertOne({
      workspaceId: WS,
      name: 'Uses page 1',
      doc: { schemaVersion: 1, format: 'slide-16x9', pages: [{ id: 'p1', blocks: [], backgroundImage: { assetId: kept, fit: 'cover', opacity: 100, tone: 'dark' } }] },
    });
    assert.deepStrictEqual(await assets.purgeHiddenAssets(WS), { purged: 0 }, 'within the hour nothing goes');
    const later = new Date(Date.now() + assets.PURGE_AFTER_MS + 1000);
    assert.deepStrictEqual(await assets.purgeHiddenAssets(WS, { now: later }), { purged: 1 });
    assert.ok(await assets.getPublicAsset(kept));
    assert.equal(await assets.getPublicAsset(dropped), null);
  });
});

describe('importPdf (real Chrome + pdf.js)', () => {
  it('renders a 2-page PDF: 2560 px pages, text, tone; maxPages; password and broken files', async (t) => {
    if (!(await chromeAvailable())) {
      t.skip('Chrome is not installed here');
      return;
    }
    const bytes = pdfDoc([DARK_PAGE, LIGHT_PAGE]);
    const out = await svc.importPdf(input({ bytes }));
    assert.equal(out.pageCount, 2);
    assert.equal(out.truncated, false);
    const [p1, p2] = out.pages;
    assert.deepStrictEqual([p1.widthPt, p1.heightPt, p1.tone, p2.tone], [960, 540, 'dark', 'light']);
    assert.match(p1.text, /Acme Monthly SEO Report/);
    assert.match(p2.text, /Top queries/);
    assert.deepStrictEqual([p1.asset.width, p1.asset.height, p1.asset.kind], [2560, 1440, 'page']);
    assert.ok(['image/png', 'image/jpeg'].includes(p1.asset.mime));
    const stored = await assets.getPublicAsset(p1.asset.id);
    assert.ok(assets.imageInfo(stored.bytes), 'a readable image');

    const one = await svc.importPdf(input({ bytes, maxPages: 1 }));
    assert.deepStrictEqual([one.pages.length, one.pageCount, one.truncated], [1, 2, true]);

    const locked = await code(svc.importPdf(input({ bytes: pdfDoc([LIGHT_PAGE], { encrypt: true }) })));
    assert.deepStrictEqual([locked.status, locked.code], [400, 'pdf_password']);
    const broken = await code(svc.importPdf(input({ bytes: Buffer.from('%PDF-1.4\nthis is not really a pdf\n%%EOF') })));
    assert.deepStrictEqual([broken.status, broken.code], [400, 'bad_pdf']);
    assert.equal(svc.activeImports(), 0);
  });
});

// ─── Controller and routes ───────────────────────────────────────

describe('through a real express app (raw bodies on the import routes only)', () => {
  let server;
  let base;
  before(async () => {
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((rq, _rs, next) => {
      rq.workspace = { _id: WS, organizationId: ORG, workspaceNumber: 7 };
      rq.user = { userId: String(USER) };
      next();
    });
    app.post('/ws/report-assets/import/pdf', controller.pdfBody, controller.importPdf);
    app.post('/ws/report-assets/import/docx', controller.docxBody, controller.importDocx);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const post = (p, body, type) => fetch(`${base}${p}`, { method: 'POST', headers: type ? { 'content-type': type } : {}, body });

  it('docx: 200 { blocks, images, warnings }; a wrong type or junk is 400 bad_docx JSON; over 15 MB 413 JSON', async () => {
    const ok = await post('/ws/report-assets/import/docx', docx(SAMPLE_BODY), svc.DOCX_MIME);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.deepStrictEqual(Object.keys(body), ['blocks', 'images', 'warnings']);
    assert.equal(body.images.length, 1);
    for (const [b, type] of [[docx(SAMPLE_BODY), 'text/plain'], [Buffer.from('junk'), svc.DOCX_MIME], [Buffer.alloc(0), svc.DOCX_MIME]]) {
      const r = await post('/ws/report-assets/import/docx', b, type);
      assert.equal(r.status, 400, type);
      assert.equal((await r.json()).code, 'bad_docx');
    }
    const big = await post('/ws/report-assets/import/docx', Buffer.alloc(svc.DOCX_MAX_BYTES + 10), svc.DOCX_MIME);
    assert.equal(big.status, 413);
    assert.deepStrictEqual(await big.json(), { error: 'Word files can be up to 15 MB.', code: 'too_large' });
  });

  it('pdf: junk 400 bad_pdf JSON, over 30 MB 413 JSON, nothing stored', async () => {
    const r = await post('/ws/report-assets/import/pdf', Buffer.from('not a pdf'), 'application/pdf');
    assert.equal(r.status, 400);
    assert.deepStrictEqual(await r.json(), { error: svc.MESSAGES.bad_pdf, code: 'bad_pdf' });
    const wrongType = await post('/ws/report-assets/import/pdf', pdfDoc([LIGHT_PAGE]), 'image/png');
    assert.equal(wrongType.status, 400);
    const big = await post('/ws/report-assets/import/pdf', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(svc.PDF_MAX_BYTES)]), 'application/pdf');
    assert.equal(big.status, 413);
    assert.deepStrictEqual(await big.json(), { error: 'PDF files can be up to 30 MB.', code: 'too_large' });
    assert.equal(await ReportAsset.countDocuments(), 0);
  });

  it('pdf: 201 with the pages and an audit entry (real Chrome)', async (t) => {
    if (!(await chromeAvailable())) {
      t.skip('Chrome is not installed here');
      return;
    }
    const r = await fetch(`${base}/ws/report-assets/import/pdf?name=${encodeURIComponent('deck.pdf')}&maxPages=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf' },
      body: pdfDoc([LIGHT_PAGE, DARK_PAGE]),
    });
    assert.equal(r.status, 201);
    const body = await r.json();
    assert.deepStrictEqual(Object.keys(body), ['pages', 'pageCount', 'truncated']);
    assert.deepStrictEqual([body.pages.length, body.pageCount, body.truncated], [1, 2, true]);
    assert.equal(body.pages[0].asset.name, 'deck page 1');
    assert.deepStrictEqual(audits.map((a) => [a.action, a.meta.pages, a.meta.pageCount]), [['report.asset_import_pdf', 1, 2]]);
  });

  it('import_busy answers 429 with Retry-After', async () => {
    const res = { headers: {}, statusCode: 0 };
    res.setHeader = (k, v) => {
      res.headers[k.toLowerCase()] = v;
    };
    res.status = (s) => {
      res.statusCode = s;
      return res;
    };
    res.json = (b) => {
      res.body = b;
      return res;
    };
    const realImport = svc.importPdf;
    svc.importPdf = async () => {
      const e = new Error(svc.MESSAGES.import_busy);
      e.status = 429;
      e.code = 'import_busy';
      e.retryAfter = 15;
      throw e;
    };
    try {
      await controller.importPdf({ workspace: { _id: WS }, query: {}, body: Buffer.from('%PDF-'), headers: {}, user: {} }, res);
    } finally {
      svc.importPdf = realImport;
    }
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers['retry-after'], '15');
    assert.deepStrictEqual(res.body, { error: svc.MESSAGES.import_busy, code: 'import_busy', retryAfter: 15 });
  });
});

describe('wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  const line = (method, p) => src.split('\n').find((l) => l.startsWith(`router.${method}('/:workspaceNumber${p}',`));

  it('routes: rename and both imports are analysis:use, no credit or feature gate; imports have their limiter', () => {
    assert.match(line('patch', '/report-assets/:assetId'), /rwr, rp\('analysis', 'use'\), reportAssetController\.renameAsset\)/);
    assert.match(line('post', '/report-assets/import/pdf'), /reportImportLimiter, rwr, rp\('analysis', 'use'\), reportAssetController\.pdfBody, reportAssetController\.importPdf\)/);
    assert.match(line('post', '/report-assets/import/docx'), /reportImportLimiter, rwr, rp\('analysis', 'use'\), reportAssetController\.docxBody, reportAssetController\.importDocx\)/);
    for (const l of [line('post', '/report-assets/import/pdf'), line('post', '/report-assets/import/docx')]) assert.doesNotMatch(l, /\brc\(|\brf\(/);
  });

  it('the router registers the raw parsers on their own routes only', () => {
    const router = require('../src/routes/workspaceRoutes');
    const handles = (method, p) =>
      router.stack.find((l) => l.route && l.route.path === `/:workspaceNumber${p}` && l.route.methods[method]).route.stack.map((s) => s.handle);
    assert.ok(handles('post', '/report-assets/import/pdf').includes(controller.pdfBody));
    assert.ok(!handles('post', '/report-assets/import/pdf').includes(controller.docxBody));
    assert.ok(handles('post', '/report-assets/import/docx').includes(controller.docxBody));
    assert.ok(!handles('patch', '/report-assets/:assetId').includes(controller.pdfBody));
    assert.equal(typeof handles('post', '/report-assets/import/pdf')[0].resetKey, 'function', 'a rate limiter first');
  });

  it('the import limiter: per user, 20 per 10 minutes in production, JSON 429', async () => {
    const { buildReportImportLimiter, REPORT_IMPORT_WINDOW_MS } = require('../src/middleware/apiRateLimit');
    assert.equal(REPORT_IMPORT_WINDOW_MS, 10 * 60 * 1000);
    const limiter = buildReportImportLimiter({ max: 2 });
    const run = (userId) =>
      new Promise((resolve) => {
        const res = { headers: {}, statusCode: 200, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader() {}, status(s) { this.statusCode = s; return this; }, json(b) { this.body = b; resolve(this); return this; } };
        limiter({ user: { userId }, ip: '10.0.0.1', method: 'POST', originalUrl: '/api/workspace/7/report-assets/import/pdf', headers: {}, app: { get: () => false } }, res, () => resolve(res));
      });
    assert.equal((await run('u1')).statusCode, 200);
    assert.equal((await run('u1')).statusCode, 200);
    const third = await run('u1');
    assert.equal(third.statusCode, 429);
    assert.equal(third.body.error, 'rate_limited');
    assert.equal((await run('u2')).statusCode, 200, 'another user has their own bucket');
  });

  it('the test list runs this file', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.match(pkg.scripts.test, /tests\/reportImport\.test\.js/);
  });
});

// ─── Polish P-BACKEND (Dec 20): wedge, DOCX bomb, distinct images, sandbox ───

describe('P-BACKEND polish', () => {
  it('WEDGE: a browser whose close() hangs is killed after 5 s at most; the slot and the live count come back', async () => {
    let killed = 0;
    const b = { close: () => new Promise(() => {}), process: () => ({ exitCode: null, kill: () => { killed += 1; } }) };
    const t0 = Date.now();
    await svc._closeBrowser(b, 50);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(killed, 1);
    assert.equal(svc.liveBrowsers(), 0);
  });

  it('WEDGE: a browser that disconnects mid-setup ends the import at once (not at the 100 s deadline)', async () => {
    const { EventEmitter } = require('events');
    const browser = new EventEmitter();
    browser.close = async () => {};
    browser.newPage = () => {
      setTimeout(() => browser.emit('disconnected'), 20);
      return new Promise(() => {});
    };
    const t0 = Date.now();
    const r = await code(svc.renderPdfPages(pdfDoc([LIGHT_PAGE]), { onPage: async () => {} }, { launch: async () => browser }));
    assert.equal(r.code, 'pdf_unavailable');
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(svc.liveBrowsers(), 0);
  });

  it('WEDGE: a setup step that hangs ends within its own budget, slot back', async () => {
    const browser = { close: async () => {}, newPage: () => new Promise(() => {}) };
    const t0 = Date.now();
    const r = await code(svc.renderPdfPages(pdfDoc([LIGHT_PAGE]), { onPage: async () => {}, setupStepMs: 50 }, { launch: async () => browser }));
    assert.equal(r.code, 'import_timeout');
    assert.ok(Date.now() - t0 < 2000);
  });

  it('sandbox: one failed probe is tried again after the retry window', () => {
    const now = 1_000_000_000;
    svc._sandboxResult(false, now);
    assert.equal(svc._trySandbox(now + 1000), false);
    assert.equal(svc._trySandbox(now + svc.SANDBOX_RETRY_MS), true);
    svc._sandboxResult(true, now + svc.SANDBOX_RETRY_MS);
    assert.equal(svc._trySandbox(now + svc.SANDBOX_RETRY_MS + 1), true);
  });

  it('DOCX bomb: a document.xml over 8 MB is refused before mammoth parses it, with a size message', async () => {
    const filler = `<w:p><w:r><w:t>${'x'.repeat(1000)}</w:t></w:r></w:p>`.repeat(9000);
    const t0 = Date.now();
    const r = await code(svc.importDocx({ bytes: docx(filler) }));
    assert.deepStrictEqual([r.status, r.code, r.message], [413, 'docx_too_large', 'This Word file has too much text to import. Split it into smaller files and try again.']);
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(svc.ZIP_MAX_XML_ENTRY_BYTES, 8 * 1024 * 1024);
    assert.equal(svc.ZIP_MAX_XML_TOTAL_BYTES, 16 * 1024 * 1024);
  });

  it('DOCX: at most 2 at once (429 import_busy), and a deadline answers 504 with a plain message', async () => {
    const body = wp(drawing('rId10', 'a'));
    const a = svc.importDocx({ bytes: docx(body) });
    const b = svc.importDocx({ bytes: docx(body) });
    const c = await code(svc.importDocx({ bytes: docx(body) }));
    assert.equal(c.status, 429);
    assert.equal(c.code, 'import_busy');
    await Promise.all([a, b]);
    assert.equal(svc.activeDocxImports(), 0);
    const t = await code(svc.importDocx({ bytes: docx(body) }, { timeoutMs: 0 }));
    assert.equal(t.status, 504);
    assert.equal(t.message, svc.MESSAGES.docx_timeout);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(svc.activeDocxImports(), 0);
  });

  it('DOCX: 520 references to one image bring it in and say nothing about a 40 image cap', async () => {
    const body = Array.from({ length: 520 }, () => wp(drawing('rId10', 'same'))).join('');
    const out = await svc.importDocx({ bytes: docx(body) });
    assert.equal(out.images.length, 1);
    assert.ok(!out.warnings.some((w) => /first 40/.test(w)), out.warnings.join(' | '));
  });
});

// ─── Q-BE (Dec 20 final): size answers, honest image notes, reader stops ───

describe('Q-BE final', () => {
  it('Q-BE 1: an XML read over the caps answers 413 docx_too_large through mammoth (not bad_docx)', async () => {
    // The read path on its own: a declared XML part over 8 MB.
    const big = svc.openDocxFile(Buffer.alloc(16), new Map([['word/document.xml', { method: 0, compSize: 16, size: 9 * 1024 * 1024, start: 0 }]]));
    await assert.rejects(big.read('word/document.xml', 'utf-8'), (e) => e.status === 413 && e.code === 'docx_too_large');
    // Through importDocx: a reader that reads a 6 MB document.xml three times passes 16 MB of XML.
    const mammoth = require('mammoth');
    const original = mammoth.convertToHtml;
    mammoth.convertToHtml = async ({ file }) => {
      for (let i = 0; i < 3; i += 1) await file.read('word/document.xml', 'utf-8');
      return { value: '<p>never</p>' };
    };
    try {
      const filler = `<w:p><w:r><w:t>${'x'.repeat(1000)}</w:t></w:r></w:p>`.repeat(6000);
      const r = await code(svc.importDocx({ bytes: docx(filler) }));
      assert.deepStrictEqual([r.status, r.code, r.message], [413, 'docx_too_large', svc.MESSAGES.docx_text_too_large]);
    } finally {
      mammoth.convertToHtml = original;
    }
    // Plain copy: no em dash, no semicolon.
    for (const m of [svc.MESSAGES.docx_text_too_large, svc.MESSAGES.pdf_reader_stopped]) assert.ok(!/[\u2014;]/.test(m), m);
  });

  it('Q-BE 2: a new image past 500 references says what happened, not "first 40"', async () => {
    const rels = `<Relationship Id="rIdNew" Type="${NS_R}/image" Target="media/new.png"/>`;
    const body = [...Array.from({ length: 501 }, () => wp(drawing('rId10', 'same'))), wp(drawing('rIdNew', 'new'))].join('');
    const out = await svc.importDocx({ bytes: docx(body, { media: { 'image1.png': png(4, 3), 'new.png': png(5, 3) }, extraRels: rels }) });
    assert.equal(out.images.length, 1);
    assert.ok(!out.warnings.some((w) => /first 40/.test(w)), out.warnings.join(' | '));
    assert.ok(out.warnings.includes('Some images after the first 500 in the document were left out.'), out.warnings.join(' | '));
    // openDocxFile: over the part cap is 'over_cap', past the reference cap alone is 'over_refs'.
    const entries = new Map([
      ['a.png', { method: 0, compSize: 4, size: 4, start: 0 }],
      ['b.png', { method: 0, compSize: 4, size: 4, start: 4 }],
    ]);
    const f = svc.openDocxFile(Buffer.alloc(8, 1), entries, { mediaMaxParts: 1 });
    await f.read('a.png');
    await assert.rejects(f.read('b.png'), (e) => e.code === 'over_cap');
    const g = svc.openDocxFile(Buffer.alloc(8, 1), entries);
    await g.read('a.png');
    g.stats.cachedOnly = true;
    assert.equal((await g.read('a.png')).length, 4, 'a part read before still comes back');
    await assert.rejects(g.read('b.png'), (e) => e.code === 'over_refs');
    assert.deepStrictEqual([g.stats.refusedParts.size, g.stats.refusedRefParts.size], [0, 1]);
  });

  describe('Q-BE 3: a browser that goes away during a page', () => {
    const { EventEmitter } = require('events');
    /** A fake browser that emits 'disconnected' (or a page crash) once the render starts. */
    async function goneDuringRender({ proc = null, crash = false } = {}) {
      const fb = fakeBrowser();
      const em = new EventEmitter();
      fb.browser.once = em.once.bind(em);
      fb.browser.off = em.off.bind(em);
      fb.browser.process = () => proc;
      const page = await (await fb.browser.createBrowserContext()).newPage();
      const handlers = {};
      page.on = (ev, fn) => {
        handlers[ev] = fn;
        if (ev === 'request') fb.state.handler = fn;
      };
      const evaluate = page.evaluate;
      page.evaluate = async (fn, ...args) => {
        if (fn.name === '_inPageRender') {
          setTimeout(() => {
            if (crash) handlers.error(new Error('Page crashed!'));
            else em.emit('disconnected');
          }, 10);
          return new Promise(() => {});
        }
        return evaluate(fn, ...args);
      };
      return fb;
    }

    it('not memory (process exited on its own, or no process): 503 pdf_reader_stopped, slot back, browser closed', async () => {
      for (const proc of [{ exitCode: 1, signalCode: null }, null]) {
        const fb = await goneDuringRender({ proc });
        const t0 = Date.now();
        const r = await code(svc.importPdf(input(), { launch: fb.launch, timeoutMs: 60_000 }));
        assert.deepStrictEqual([r.status, r.code, r.message], [503, 'pdf_reader_stopped', 'The PDF reader stopped. Try again.']);
        assert.ok(Date.now() - t0 < 2000);
        assert.equal(svc.activeImports(), 0);
        assert.equal(fb.state.closed, true);
        assert.equal(svc.liveBrowsers(), 0);
      }
    });

    it('memory (the process was SIGKILLed, the out-of-memory killer): 413 too detailed', async () => {
      const proc = new EventEmitter();
      proc.exitCode = null;
      proc.signalCode = null;
      const fb = await goneDuringRender({ proc });
      // The process exit comes a moment after the disconnect.
      fb.browser.once('disconnected', () => setTimeout(() => {
        proc.signalCode = 'SIGKILL';
        proc.emit('exit', null, 'SIGKILL');
      }, 20));
      const r = await code(svc.importPdf(input(), { launch: fb.launch, timeoutMs: 60_000 }));
      assert.deepStrictEqual([r.status, r.code, r.message], [413, 'too_large', 'Page 1 is too detailed to import. Try a smaller file.']);
      assert.equal(svc.activeImports(), 0);
    });

    it('Chrome reports the page crashed: 413 too detailed at once (no wait for the page budget)', async () => {
      const fb = await goneDuringRender({ crash: true });
      const t0 = Date.now();
      const r = await code(svc.importPdf(input(), { launch: fb.launch, timeoutMs: 60_000 }));
      assert.deepStrictEqual([r.status, r.code], [413, 'too_large']);
      assert.ok(Date.now() - t0 < 2000);
      assert.equal(svc.activeImports(), 0);
      assert.equal(fb.state.closed, true);
    });
  });
});
