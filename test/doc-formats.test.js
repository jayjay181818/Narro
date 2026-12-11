import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { extractEpub } from '../src/epub-extract.js';
import { extractDocx } from '../src/docx-extract.js';
import { extractMarkdown, looksLikeMarkdown, stripInlineMarkdown } from '../src/markdown-extract.js';
import {
  detectFormat,
  extractDocument,
  extractHtmlDocument,
  extractPlainText,
  formatProblem,
  titleFromFileName,
} from '../src/doc-formats.js';
import { readPastedText } from '../src/reader-files.js';
import { setUpPdf } from '../src/reader-pdf.js';
import { readerDocOf, renderDoc } from '../src/reader-doc.js';
import { makeZip } from './helpers/zip-fixture.js';
import { makePdf } from './pdf-fixture.js';
import { openPage, wait } from './page-fixture.js';

const { DOMParser } = new JSDOM().window;

// --- Synthetic EPUB & DOCX builders --------------------------------------------------------------

function makeEpub({
  title = 'The Northern River',
  lang = 'en-US',
  opfPath = 'OEBPS/content.opf',
  chapters = [],
  extraEntries = [],
  guide = '',
} = {}) {
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const manifestItems = chapters.map((ch) => {
    const props = ch.properties ? ` properties="${ch.properties}"` : '';
    const media = ch.mediaType ?? 'application/xhtml+xml';
    return `<item id="${ch.id}" href="${ch.href}" media-type="${media}"${props}/>`;
  });
  for (const extra of extraEntries) {
    if (extra.manifest) {
      manifestItems.push(`<item id="${extra.manifest.id}" href="${extra.manifest.href}" media-type="${extra.manifest.mediaType}"/>`);
    }
  }
  const spineItems = chapters
    .filter((ch) => ch.inSpine !== false)
    .map((ch) => `<itemref idref="${ch.id}"${ch.linear === false ? ' linear="no"' : ''}/>`);

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="${opfPath}" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const opfXml = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    ${title ? `<dc:title>${title}</dc:title>` : ''}
    ${lang ? `<dc:language>${lang}</dc:language>` : ''}
  </metadata>
  <manifest>${manifestItems.join('')}</manifest>
  <spine>${spineItems.join('')}</spine>
  ${guide ? `<guide>${guide}</guide>` : ''}
</package>`;

  const entries = [
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'META-INF/container.xml', data: containerXml, method: 8 },
    { name: opfPath, data: opfXml, method: 8 },
  ];
  for (const ch of chapters) {
    if (ch.data === undefined) continue;
    const entryPath = ch.path ?? (opfDir ? `${opfDir}/${ch.href.replace(/^\.\//, '')}` : ch.href);
    entries.push({ name: entryPath, data: ch.data, method: ch.method ?? 8 });
  }
  for (const extra of extraEntries) {
    entries.push({ name: extra.name, data: extra.data, method: extra.method ?? 8 });
  }
  return makeZip(entries);
}

function makeDocx({ bodyXml, title = '', stylesXml = '', extraEntries = [] } = {}) {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>${bodyXml}</w:body>
</w:document>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/word/document.xml"/>
</Relationships>`;

  const entries = [
    { name: '_rels/.rels', data: relsXml, method: 8 },
    { name: 'word/document.xml', data: documentXml, method: 8 },
  ];
  if (title) {
    entries.push({
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title></cp:coreProperties>`,
      method: 8,
    });
  }
  if (stylesXml) {
    entries.push({ name: 'word/styles.xml', data: stylesXml, method: 8 });
  }
  for (const extra of extraEntries) entries.push(extra);
  return makeZip(entries);
}

// --- EPUB tests ----------------------------------------------------------------------------------

test('EPUB: extracts metadata, spine reading order, headings/lists/quotes, skips nav/cover/scripts/hidden', async () => {
  const epub = makeEpub({
    title: 'River Tales',
    lang: 'en-GB',
    opfPath: 'OEBPS/opf/content.opf',
    chapters: [
      {
        id: 'cover',
        href: '../text/cover.xhtml',
        path: 'OEBPS/text/cover.xhtml',
        data: '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="cover"><img src="cover.jpg" alt="Cover"/><p>Cover</p></body></html>',
      },
      {
        id: 'nav',
        href: '../text/nav.xhtml',
        path: 'OEBPS/text/nav.xhtml',
        properties: 'nav',
        data: '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Table of Contents</h1><nav><ol><li><a href="ch1.xhtml">Chapter 1</a></li></ol></nav></body></html>',
      },
      {
        id: 'ch1',
        href: '../text/chapter%201.xhtml#start',
        path: 'OEBPS/text/chapter 1.xhtml',
        data: `<html xmlns="http://www.w3.org/1999/xhtml">
          <head><style>body { color: red; }</style><script>globalThis.__pwned = true;</script></head>
          <body>
            <h1>Chapter One</h1>
            <p>The river bends <em>twice</em> before the old mill<sup><a href="#fn1">1</a></sup>.</p>
            <p hidden="hidden">Hidden secret paragraph.</p>
            <p style="display: none">CSS hidden text.</p>
            <p aria-hidden="true">Screen-reader hidden.</p>
            <nav><p>Skip chapter navigation</p></nav>
            <blockquote><p>Water remembers its path.</p></blockquote>
            <ul><li>First stone</li><li>Second stone</li></ul>
          </body></html>`,
      },
      {
        id: 'ch2',
        href: '../text/ch2.xhtml',
        path: 'OEBPS/text/ch2.xhtml',
        data: '<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>Chapter Two</h2><p>In spring the snow melts.</p></body></html>',
      },
    ],
  });

  const doc = await extractEpub(epub, { DOMParser });
  assert.equal(globalThis.__pwned, undefined, 'scripts never execute');
  assert.equal(doc.title, 'River Tales');
  assert.equal(doc.lang, 'en-GB');
  assert.equal(doc.truncated, false);
  assert.deepEqual(doc.blocks, [
    { kind: 'h1', text: 'Chapter One' },
    { kind: 'p', text: 'The river bends twice before the old mill.' },
    { kind: 'quote', text: 'Water remembers its path.' },
    { kind: 'li', text: 'First stone' },
    { kind: 'li', text: 'Second stone' },
    { kind: 'h2', text: 'Chapter Two' },
    { kind: 'p', text: 'In spring the snow melts.' },
  ]);
});

test('EPUB: allows obfuscated fonts in encryption.xml, rejects DRM on content resources', async () => {
  const fontOnlyEpub = makeEpub({
    chapters: [{ id: 'ch1', href: 'ch1.xhtml', data: '<html><body><h1>Book</h1><p>Readable chapter.</p></body></html>' }],
    extraEntries: [
      {
        name: 'OEBPS/fonts/book.woff2',
        data: new Uint8Array([1, 2, 3, 4]),
        manifest: { id: 'f1', href: 'fonts/book.woff2', mediaType: 'font/woff2' },
      },
      {
        name: 'META-INF/encryption.xml',
        data: `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
          <enc:EncryptedData>
            <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
            <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/book.woff2"/></enc:CipherData>
          </enc:EncryptedData>
        </encryption>`,
      },
    ],
  });
  const ok = await extractEpub(fontOnlyEpub, { DOMParser });
  assert.equal(ok.blocks.length, 2);

  const drmEpub = makeEpub({
    chapters: [{ id: 'ch1', href: 'ch1.xhtml', data: 'encrypted-bytes' }],
    extraEntries: [
      {
        name: 'META-INF/encryption.xml',
        data: `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
          <enc:EncryptedData>
            <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
            <enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData>
          </enc:EncryptedData>
        </encryption>`,
      },
    ],
  });
  await assert.rejects(
    extractEpub(drmEpub, { DOMParser }),
    (err) => err.code === 'drm' && err.message === "This EPUB is DRM-protected and can't be opened.",
  );
});

test('EPUB: rejects path traversal in spine href and enforces truncation limits', async () => {
  const traversalEpub = makeEpub({
    opfPath: 'OEBPS/content.opf',
    chapters: [{ id: 'evil', href: '../../etc/passwd', path: 'OEBPS/ch1.xhtml', data: '<html><body><p>x</p></body></html>' }],
  });
  await assert.rejects(extractEpub(traversalEpub, { DOMParser }), (err) => err.code === 'path-traversal');

  const multiChapter = makeEpub({
    chapters: [
      { id: 'c1', href: 'c1.xhtml', data: '<html><body><p>1234567890</p></body></html>' },
      { id: 'c2', href: 'c2.xhtml', data: '<html><body><p>abcdefghij</p></body></html>' },
    ],
  });
  const cut = await extractEpub(multiChapter, { DOMParser, maxChars: 10 });
  assert.deepEqual(cut.blocks, [{ kind: 'p', text: '1234567890' }]);
  assert.equal(cut.truncated, true, 'truncation right at a chapter boundary is flagged');

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(extractEpub(multiChapter, { DOMParser, signal: ac.signal }), (err) => err.code === 'cancelled');
});

// --- DOCX tests ----------------------------------------------------------------------------------

test('DOCX: extracts headings, custom styles, lists, quotes, tabs/breaks, tables, and skips deletions/instrText', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="en-US"/></w:rPr></w:rPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:styleId="CustomSection">
    <w:name w:val="Section Banner"/>
    <w:basedOn w:val="Heading2"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Titre1">
    <w:name w:val="heading 1"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="MyList">
    <w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr>
  </w:style>
</w:styles>`;

  const bodyXml = `
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Annual Report</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Subtitle"/></w:pPr><w:r><w:t>Summary of Findings</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Titre1"/><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>1. Overview</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="CustomSection"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>
    <w:p>
      <w:r><w:t>First</w:t><w:tab/><w:t>column</w:t><w:br/><w:t>next line</w:t><w:cr/><w:t>final part.</w:t></w:r>
      <w:del><w:r><w:delText>Deleted words</w:delText></w:r></w:del>
      <w:r><w:instrText>HYPERLINK "https://ignored.test"</w:instrText></w:r>
      <w:ins><w:r><w:t> Added.</w:t></w:r></w:ins>
    </w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Bullet item one</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="MyList"/></w:pPr><w:r><w:t>Styled list item</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="MyList"/><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr><w:r><w:t>Plain override</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="IntenseQuote"/></w:pPr><w:r><w:t>Measure twice, cut once.</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Quarter</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Revenue</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Q1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>12 million</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>`;

  const docx = makeDocx({ bodyXml, title: 'Quarterly Memo', stylesXml });
  const doc = await extractDocx(docx, { DOMParser });
  assert.equal(doc.title, 'Quarterly Memo');
  assert.equal(doc.lang, 'en-US');
  assert.equal(doc.truncated, false);
  assert.deepEqual(doc.blocks, [
    { kind: 'h1', text: 'Annual Report' },
    { kind: 'h2', text: 'Summary of Findings' },
    { kind: 'h1', text: '1. Overview' },
    { kind: 'h2', text: 'Details' },
    { kind: 'p', text: 'First column next line final part. Added.' },
    { kind: 'li', text: 'Bullet item one' },
    { kind: 'li', text: 'Styled list item' },
    { kind: 'p', text: 'Plain override' },
    { kind: 'quote', text: 'Measure twice, cut once.' },
    { kind: 'p', text: 'Quarter' },
    { kind: 'p', text: 'Revenue' },
    { kind: 'p', text: 'Q1' },
    { kind: 'p', text: '12 million' },
  ]);
});

test('DOCX: detects password-protected OLE CFBF and EncryptedPackage Word files and respects truncation', async () => {
  const oleProtected = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  await assert.rejects(
    extractDocx(oleProtected, { DOMParser }),
    (err) => err.code === 'password' && err.message === "This Word document is password-protected and can't be opened.",
  );

  const zipProtected = makeZip([
    { name: 'EncryptedPackage', data: new Uint8Array([1, 2, 3, 4]), method: 0 },
    { name: 'EncryptionInfo', data: new Uint8Array([5, 6, 7, 8]), method: 0 },
  ]);
  await assert.rejects(
    extractDocx(zipProtected, { DOMParser }),
    (err) => err.code === 'password' && err.message === "This Word document is password-protected and can't be opened.",
  );

  const big = makeDocx({
    bodyXml: '<w:p><w:r><w:t>Alpha block</w:t></w:r></w:p><w:p><w:r><w:t>Beta block</w:t></w:r></w:p><w:p><w:r><w:t>Gamma block</w:t></w:r></w:p>',
  });
  const cut = await extractDocx(big, { DOMParser, maxBlocks: 2 });
  assert.equal(cut.blocks.length, 2);
  assert.equal(cut.truncated, true);
});

// --- Markdown, Plain Text & Local HTML tests -----------------------------------------------------

test('Markdown: parses headings, quotes, lists, paragraphs, and strips code fences, HRs, inline syntax, and HTML', () => {
  const md = `\uFEFF---
title: Frontmatter Title
author: Test
---

# Main Heading ###

Setext H1
=========

Setext H2
---------

A paragraph with **bold**, *italic*, ~~strike~~, \`my_var_name\`,
and a soft line break plus [Wikipedia](https://en.wikipedia.org/wiki/River_(disambiguation)).

![A sunlit meadow](meadow.png) and ![](spacer.gif) and ![photo.jpg](photo.jpg) and snake_case_stays.

> First quoted line
> continues cleanly.
>
> Second quote paragraph.

---

- [x] First bullet item
  with continuation
* Second bullet with <b>HTML</b> <script>alert(1)</script> and <scr<b>ipt>alert(2)</scr<b>ipt>safe
* Raw script edge cases <script>x()</script > and <style>a{color:red}</style	> and <!-- hidden --!>keep 2 < 3 > 1
+ Third bullet with \\*escaped\\* stars

1. Ordered one
2. Ordered two

\`\`\`javascript
const raw = "should not be read aloud! () {} []";
\`\`\`

~~~
tilde fenced code skipped too
~~~

[ref]: https://example.com/hidden`;

  const doc = extractMarkdown(md);
  assert.equal(doc.title, 'Frontmatter Title');
  assert.equal(doc.truncated, false);
  assert.deepEqual(doc.blocks, [
    { kind: 'h1', text: 'Main Heading' },
    { kind: 'h1', text: 'Setext H1' },
    { kind: 'h2', text: 'Setext H2' },
    { kind: 'p', text: 'A paragraph with bold, italic, strike, my_var_name, and a soft line break plus Wikipedia.' },
    { kind: 'p', text: 'A sunlit meadow and and and snake_case_stays.' },
    { kind: 'quote', text: 'First quoted line continues cleanly.' },
    { kind: 'quote', text: 'Second quote paragraph.' },
    { kind: 'li', text: 'First bullet item with continuation' },
    { kind: 'li', text: 'Second bullet with HTML and safe' },
    { kind: 'li', text: 'Raw script edge cases and and keep 2 < 3 > 1' },
    { kind: 'li', text: 'Third bullet with *escaped* stars' },
    { kind: 'li', text: 'Ordered one' },
    { kind: 'li', text: 'Ordered two' },
  ]);

  assert.equal(stripInlineMarkdown('[![Build passing](badge.svg)](https://ci.example.com)'), 'Build passing');
  assert.equal(looksLikeMarkdown('# Heading\n\nSome text'), true);
  assert.equal(looksLikeMarkdown('This is **bold** markdown.'), true);
  assert.equal(looksLikeMarkdown('Just a normal sentence with plain notes.'), false);

  const cut = extractMarkdown('# One\n\nTwo\n\nThree', { maxBlocks: 2 });
  assert.deepEqual(cut.blocks, [{ kind: 'h1', text: 'One' }, { kind: 'p', text: 'Two' }]);
  assert.equal(cut.truncated, true);

  // GFM pipe tables and h3-h6 headings.
  const tableMd = '### Section\n\n| Name | Role |\n| --- | --- |\n| Ada | Engineer |\n| Lin | Writer |';
  const tableDoc = extractMarkdown(tableMd);
  assert.deepEqual(tableDoc.blocks, [
    { kind: 'h3', text: 'Section' },
    { kind: 'p', text: 'Name — Role' },
    { kind: 'p', text: 'Ada — Engineer' },
    { kind: 'p', text: 'Lin — Writer' },
  ]);
});

test('Plain text: strips BOM, splits blank-line paragraphs, and handles single-line-break docs gracefully', () => {
  const withBlanks = extractPlainText('\uFEFFFirst line\ncontinues here.\r\n\r\nSecond paragraph.\n\n   ***   \n\nThird.', { title: 'Notes' });
  assert.equal(withBlanks.title, 'Notes');
  assert.equal(withBlanks.truncated, false);
  assert.deepEqual(withBlanks.blocks, [
    { kind: 'p', text: 'First line continues here.' },
    { kind: 'p', text: 'Second paragraph.' },
    { kind: 'p', text: 'Third.' },
  ]);

  const singleBreakNotes = extractPlainText('First note.\nSecond note.\nThird note.');
  assert.deepEqual(singleBreakNotes.blocks, [
    { kind: 'p', text: 'First note.' },
    { kind: 'p', text: 'Second note.' },
    { kind: 'p', text: 'Third note.' },
  ]);

  const wrappedProse = extractPlainText(
    'The river bent twice before it reached the old mill in the\nvalley below the ridge where nobody remembered who built it.',
  );
  assert.deepEqual(wrappedProse.blocks, [
    { kind: 'p', text: 'The river bent twice before it reached the old mill in the valley below the ridge where nobody remembered who built it.' },
  ]);

  const cut = extractPlainText('First.\n\nSecond.\n\nThird.', { maxChars: 10 });
  assert.deepEqual(cut.blocks, [{ kind: 'p', text: 'First.' }]);
  assert.equal(cut.truncated, true);
});

test('Local HTML: parses inertly without running scripts, picks main content, preserves lang and structure', () => {
  const html = `<!doctype html>
<html lang="de">
<head><title>Der Fluss</title><style>.x{display:block}</style></head>
<body>
  <nav><a href="/">Startseite</a></nav>
  <main>
    <h1>Der Fluss</h1>
    <script>globalThis.__htmlPwned = true;</script>
    <p>Im Frühling stieg das Wasser.</p>
    <p hidden>Geheim.</p>
    <blockquote><p>Ein Zitat.</p></blockquote>
    <ul><li>Erstens</li><li>Zweitens</li></ul>
  </main>
  <footer>Impressum</footer>
</body>
</html>`;

  const doc = extractHtmlDocument(html, { DOMParser });
  assert.equal(globalThis.__htmlPwned, undefined, 'inert DOMParser never executes scripts');
  assert.equal(doc.title, 'Der Fluss');
  assert.equal(doc.lang, 'de');
  assert.equal(doc.truncated, false);
  assert.deepEqual(doc.blocks, [
    { kind: 'h1', text: 'Der Fluss' },
    { kind: 'p', text: 'Im Frühling stieg das Wasser.' },
    { kind: 'quote', text: 'Ein Zitat.' },
    { kind: 'li', text: 'Erstens' },
    { kind: 'li', text: 'Zweitens' },
  ]);
});

// --- Unified dispatcher tests --------------------------------------------------------------------

test('Unified dispatcher: detects formats by extension, MIME, and magic bytes, enforces size limits, delegates PDF', async () => {
  assert.equal(titleFromFileName('C:\\Docs\\My Report.docx'), 'My Report');
  assert.equal(detectFormat({ name: 'book.epub' }), 'epub');
  assert.equal(detectFormat({ name: 'notes.markdown' }), 'markdown');
  assert.equal(detectFormat({ type: 'text/plain; charset=utf-8' }), 'text');
  assert.equal(detectFormat({ bytes: new TextEncoder().encode('%PDF-1.7\n') }), 'pdf');
  assert.equal(detectFormat({ name: 'locked.docx', bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0]) }), 'docx');
  assert.equal(detectFormat({ name: 'unknown.bin', bytes: new Uint8Array([1, 2, 3, 4]) }), null);

  // Extensionless EPUB and DOCX detected via ZIP contents.
  const epubBytes = makeEpub({ chapters: [{ id: 'c1', href: 'c1.xhtml', data: '<html><body><p>Hello EPUB.</p></body></html>' }] });
  const docxBytes = makeDocx({ bodyXml: '<w:p><w:r><w:t>Hello DOCX.</w:t></w:r></w:p>' });
  assert.equal(detectFormat({ name: 'download', bytes: epubBytes }), 'epub');
  assert.equal(detectFormat({ name: 'download', bytes: docxBytes }), 'docx');

  // Dispatches across all 6 formats including real PDF.
  const pdfBytes = makePdf([[[72, 700, 12, 'Hello from synthetic PDF.']]]);
  const pdfDoc = await extractDocument({ bytes: pdfBytes, name: 'report.pdf' });
  assert.equal(pdfDoc.format, 'pdf');
  assert.equal(pdfDoc.title, 'report');
  assert.match(pdfDoc.blocks[0].text, /Hello from synthetic PDF/);

  const epubDoc = await extractDocument({ bytes: epubBytes, name: 'story.epub' }, { DOMParser });
  assert.equal(epubDoc.format, 'epub');
  assert.equal(epubDoc.blocks[0].text, 'Hello EPUB.');

  const docxDoc = await extractDocument({ bytes: docxBytes, name: 'memo.docx' }, { DOMParser });
  assert.equal(docxDoc.format, 'docx');
  assert.equal(docxDoc.blocks[0].text, 'Hello DOCX.');

  const mdDoc = await extractDocument({ bytes: new TextEncoder().encode('# Hello\n\nBody.'), name: 'readme.md' });
  assert.equal(mdDoc.format, 'markdown');
  assert.equal(mdDoc.blocks[0].kind, 'h1');

  const txtDoc = await extractDocument({ bytes: new TextEncoder().encode('Line one.\n\nLine two.'), name: 'notes.txt' });
  assert.equal(txtDoc.format, 'text');
  assert.equal(txtDoc.blocks.length, 2);

  const htmlDoc = await extractDocument({ bytes: new TextEncoder().encode('<!doctype html><title>Hi</title><body><p>Hello HTML.</p></body>'), name: 'page.htm' }, { DOMParser });
  assert.equal(htmlDoc.format, 'html');
  assert.equal(htmlDoc.title, 'Hi');

  // Size limit enforcement & unsupported format error.
  await assert.rejects(
    extractDocument({ bytes: new Uint8Array(2048), name: 'big.txt' }, { maxFileBytes: 1024 }),
    (err) => err.code === 'too-large' && /can't be opened/.test(err.message),
  );
  await assert.rejects(
    extractDocument({ bytes: new Uint8Array([1, 2, 3]), name: 'archive.rar' }),
    (err) => err.code === 'unsupported' && /Supported formats/.test(formatProblem(err)),
  );
});

// --- Reader view & popup integration tests -------------------------------------------------------

function readerOpenerPage(search = '?open') {
  const html = readFileSync(new URL('../src/reader.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: `https://narro.test/reader.html${search}` });
  const { window } = dom;
  const record = { said: [], shown: [], loading: [] };
  window.chrome = {
    runtime: { id: 'narro' },
    extension: { isAllowedFileSchemeAccess: (cb) => cb(true) },
    tabs: { create: async () => {} },
    permissions: { contains: async () => true, request: async () => true },
  };
  Object.assign(globalThis, {
    document: window.document,
    history: window.history,
    chrome: window.chrome,
    addEventListener: window.addEventListener.bind(window),
  });
  const params = new URLSearchParams(search);
  const ready = setUpPdf(
    { url: params.get('pdf') ?? '', file: params.get('pdf-file') ?? '', openFile: params.get('open-file') ?? '', read: params.get('read') ?? '' },
    {
      send: async () => ({}),
      say: (text) => record.said.push(text),
      loading: (on) => record.loading.push(on),
      startReading: () => {},
      show: async (opened, how) => {
        const doc = readerDocOf({ ...opened, id: '0123456789abcdef0123456789abcdef' });
        renderDoc(doc, window.document.querySelector('#reader-article'), { heading: how.heading });
        record.shown.push({ doc, how });
      },
    },
  );
  return { window, $: (s) => window.document.querySelector(s), record, ready };
}

test('Reader view: opens local EPUB, DOCX, Markdown, HTML via picker/drop and pasted text with safe textContent rendering', async () => {
  const page = readerOpenerPage('?open');
  await page.ready;
  assert.equal(page.$('#reader-pdf').hidden, false);
  const accept = page.$('#pdf-file').getAttribute('accept');
  for (const ext of ['.pdf', '.epub', '.docx', '.md', '.markdown', '.txt', '.html', '.htm']) {
    assert.ok(accept.includes(ext), `file input accepts ${ext}`);
  }

  // 1. Pasted Markdown (auto-detected) with malicious HTML payload rendered safely via textContent.
  page.$('#paste-title').value = 'My Notes';
  page.$('#paste-text').value = '## Summary\n\nRead **carefully** and check `<img src=x onerror=alert(1)>`.\n\n- Item A\n- Item B';
  page.$('#reader-paste').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(10);

  assert.equal(page.$('#reader-pdf').hidden, true, 'opener hides once pasted text is shown');
  assert.equal(page.record.shown.at(-1).how.source, 'Pasted text');
  assert.equal(page.record.shown.at(-1).doc.title, 'My Notes');
  const article = page.$('#reader-article');
  assert.equal(article.querySelectorAll('img, script, iframe, a').length, 0, 'strict textContent-only invariant');
  assert.deepEqual([...article.children].map((el) => el.tagName), ['H1', 'H2', 'P', 'UL']);
  assert.match(article.querySelector('p').textContent, /Read carefully and check <img src=x onerror=alert\(1\)>\./);

  // 2. Plain text override via #paste-format keeps asterisks literal.
  const plain = await readPastedText({ text: 'Keep **stars** literal.', format: 'text', title: 'Raw' });
  assert.equal(plain.format, 'text');
  assert.equal(plain.doc.blocks[0].text, 'Keep **stars** literal.');
  await assert.rejects(readPastedText({ text: '   ' }), (err) => err.code === 'empty');

  // 3. Opening a local EPUB via the file input.
  const epubPage = readerOpenerPage('?open');
  await epubPage.ready;
  const epubBytes = makeEpub({
    title: 'Pocket Book',
    lang: 'en',
    chapters: [{ id: 'c1', href: 'c1.xhtml', data: '<html><body><h1>Start</h1><p>First chapter text.</p></body></html>' }],
  });
  const epubFile = new epubPage.window.File([epubBytes], 'Pocket Book.epub', { type: 'application/epub+zip' });
  const input = epubPage.$('#pdf-file');
  Object.defineProperty(input, 'files', { value: [epubFile], configurable: true });
  input.dispatchEvent(new epubPage.window.Event('change'));
  await wait(30);
  assert.equal(epubPage.$('#reader-pdf').hidden, true);
  assert.equal(epubPage.record.shown.at(-1).how.source, 'Pocket Book.epub');
  assert.equal(epubPage.record.shown.at(-1).doc.title, 'Pocket Book');
  assert.equal(epubPage.window.location.search, `?open-file=${encodeURIComponent('Pocket Book.epub')}`);

  // 4. Reloading ?open-file=<name> prompts user cleanly.
  const reloaded = readerOpenerPage(`?open-file=${encodeURIComponent('Pocket Book.epub')}`);
  await reloaded.ready;
  assert.equal(reloaded.record.said.at(-1), "Choose “Pocket Book.epub” again to read it: Tellry doesn't keep files.");

  // 5. Dropping a DRM-protected EPUB keeps opener open and shows the exact DRM error.
  const drmPage = readerOpenerPage('?pdf');
  await drmPage.ready;
  const drmBytes = makeEpub({
    chapters: [{ id: 'c1', href: 'c1.xhtml', data: 'locked' }],
    extraEntries: [{
      name: 'META-INF/encryption.xml',
      data: '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:CipherData><enc:CipherReference URI="OEBPS/c1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>',
    }],
  });
  const drmFile = new drmPage.window.File([drmBytes], 'Protected.epub', { type: 'application/epub+zip' });
  const dropEvent = new drmPage.window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(dropEvent, 'dataTransfer', { value: { files: [drmFile] } });
  drmPage.window.document.dispatchEvent(dropEvent);
  await wait(30);
  assert.equal(drmPage.$('#reader-pdf').hidden, false);
  assert.equal(drmPage.record.said.at(-1), "This EPUB is DRM-protected and can't be opened.");

  // 6. Opening a local DOCX and a local HTML file via the file picker on ?pdf and ?open.
  const docxPage = readerOpenerPage('?pdf');
  await docxPage.ready;
  const docxBytes = makeDocx({
    title: 'Design Doc',
    bodyXml: '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Goals</w:t></w:r></w:p><w:p><w:r><w:t>Keep &lt;script&gt; inert.</w:t></w:r></w:p>',
  });
  const docxFile = new docxPage.window.File([docxBytes], 'Design Doc.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const docxInput = docxPage.$('#pdf-file');
  Object.defineProperty(docxInput, 'files', { value: [docxFile], configurable: true });
  docxInput.dispatchEvent(new docxPage.window.Event('change'));
  await wait(30);
  assert.equal(docxPage.$('#reader-pdf').hidden, true);
  assert.equal(docxPage.record.shown.at(-1).how.source, 'Design Doc.docx');
  assert.equal(docxPage.$('#reader-article').querySelectorAll('script').length, 0);
  assert.match(docxPage.$('#reader-article').textContent, /Keep <script> inert\./);

  const htmlPage = readerOpenerPage('?open');
  await htmlPage.ready;
  const htmlFile = new htmlPage.window.File(
    ['<!doctype html><html lang="en"><head><title>Saved Note</title></head><body><script>globalThis.__readerHtmlXss=true;</script><main><h1>Saved Note</h1><p>Plain &amp; safe.</p></main></body></html>'],
    'saved.html',
    { type: 'text/html' },
  );
  const htmlInput = htmlPage.$('#pdf-file');
  Object.defineProperty(htmlInput, 'files', { value: [htmlFile], configurable: true });
  htmlInput.dispatchEvent(new htmlPage.window.Event('change'));
  await wait(30);
  assert.equal(globalThis.__readerHtmlXss, undefined);
  assert.equal(htmlPage.$('#reader-pdf').hidden, true);
  assert.equal(htmlPage.$('#reader-article').querySelectorAll('script').length, 0);
  assert.deepEqual(
    [...htmlPage.$('#reader-article').children].map((el) => `${el.tagName}:${el.textContent}`),
    ['H1:Saved Note', 'P:Plain & safe.'],
  );
});

test('Popup: Open file or text opens reader.html?open beside the active tab while Open a PDF stays intact', async () => {
  const page = await openPage('popup.html', { tab: { id: 7, index: 3, url: 'https://example.com/story', windowId: 1, title: 'Story' } });
  assert.equal(page.$('#open-pdf').textContent.trim(), 'Open a PDF…');
  const openFileBtn = page.$('#open-file');
  assert.ok(openFileBtn, '#open-file button is present');
  assert.equal(openFileBtn.disabled, false);
  openFileBtn.click();
  await wait();
  assert.deepEqual(structuredClone(page.record.tabsCreated), [{ url: 'chrome-extension://narro/reader.html?open', index: 4 }]);
  assert.equal(page.record.closed, 1);
});

test('DOCX: excludes hidden text (w:vanish) across direct runs and styles while respecting explicit false overrides', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="HiddenPara">
    <w:rPr><w:vanish/></w:rPr>
  </w:style>
  <w:style w:type="character" w:styleId="HiddenNote">
    <w:rPr><w:vanish w:val="true"/></w:rPr>
  </w:style>
</w:styles>`;

  const bodyXml = `
    <w:p>
      <w:r><w:t>Visible sentence.</w:t></w:r>
      <w:r><w:rPr><w:vanish/></w:rPr><w:t> Secret reviewer note.</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="HiddenNote"/></w:rPr><w:t> Character style secret.</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="HiddenNote"/><w:vanish w:val="0"/></w:rPr><w:t> Shown override.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="HiddenPara"/></w:pPr>
      <w:r><w:t>Entirely hidden paragraph.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="HiddenPara"/></w:pPr>
      <w:r><w:t>Still hidden.</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>Explicitly visible run.</w:t></w:r>
    </w:p>`;

  const docx = makeDocx({ bodyXml, stylesXml });
  const doc = await extractDocx(docx, { DOMParser });
  assert.deepEqual(doc.blocks, [
    { kind: 'p', text: 'Visible sentence. Shown override.' },
    { kind: 'p', text: 'Explicitly visible run.' },
  ]);
});

test('HTML & EPUB: preserves scientific/math superscripts while skipping genuine footnote references', async () => {
  const html = `<!doctype html><html lang="en"><body><main>
    <p>Area is 10 m<sup>2</sup> and volume is 30 cm<sup>3</sup> while citations<sup><a href="#fn1">1</a></sup>, <sup class="reference">[2]</sup>, and <sup role="doc-noteref">3</sup> are skipped.</p>
  </main></body></html>`;
  const doc = extractHtmlDocument(html, { DOMParser });
  assert.deepEqual(doc.blocks, [
    { kind: 'p', text: 'Area is 10 m2 and volume is 30 cm3 while citations, , and are skipped.' },
  ]);

  const epub = makeEpub({
    chapters: [{
      id: 'c1',
      href: 'c1.xhtml',
      data: '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><p>Energy is mc<sup>2</sup><sup epub:type="noteref">1</sup>.</p></body></html>',
    }],
  });
  const epubDoc = await extractEpub(epub, { DOMParser });
  assert.deepEqual(epubDoc.blocks, [{ kind: 'p', text: 'Energy is mc2.' }]);
});

test('Markdown: unmatched link/paren delimiters parse in linear time without UI freeze', () => {
  const t0 = performance.now();
  const nastyBrackets = `${'['.repeat(50_000)}hello [world](https://example.com)`;
  const out1 = stripInlineMarkdown(nastyBrackets);
  const nastyParens = `[label]${'('.repeat(50_000)}end`;
  const out2 = stripInlineMarkdown(nastyParens);
  const elapsed = performance.now() - t0;
  assert.ok(out1.endsWith('hello world'));
  assert.ok(out2.startsWith('[label]'));
  assert.ok(elapsed < 1000, `expected linear-time parse (<1s), took ${elapsed.toFixed(1)}ms`);
});

test('Plain text & unified extractor: decodes UTF-16LE/BE BOM files and truncates oversized single paragraphs cleanly', async () => {
  // UTF-16LE with BOM (FF FE)
  const msg = 'Hello UTF-16 world.';
  const le = new Uint8Array(2 + msg.length * 2);
  le[0] = 0xff; le[1] = 0xfe;
  for (let i = 0; i < msg.length; i++) {
    le[2 + i * 2] = msg.charCodeAt(i) & 0xff;
    le[2 + i * 2 + 1] = msg.charCodeAt(i) >> 8;
  }
  const leDoc = await extractDocument({ bytes: le, name: 'le.txt' });
  assert.deepEqual(leDoc.blocks, [{ kind: 'p', text: 'Hello UTF-16 world.' }]);

  // UTF-16BE with BOM (FE FF)
  const be = new Uint8Array(2 + msg.length * 2);
  be[0] = 0xfe; be[1] = 0xff;
  for (let i = 0; i < msg.length; i++) {
    be[2 + i * 2] = msg.charCodeAt(i) >> 8;
    be[2 + i * 2 + 1] = msg.charCodeAt(i) & 0xff;
  }
  const beDoc = await extractDocument({ bytes: be, name: 'be.txt' });
  assert.deepEqual(beDoc.blocks, [{ kind: 'p', text: 'Hello UTF-16 world.' }]);

  // Single paragraph exceeding maxChars truncates prefix instead of throwing no-text.
  const huge = 'word '.repeat(500);
  const cut = await extractDocument({ text: huge, format: 'text' }, { maxChars: 120 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.blocks.length, 1);
  assert.ok(cut.blocks[0].text.length <= 120 && cut.blocks[0].text.length >= 100);
});
