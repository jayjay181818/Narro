// PDF.js's worker, with the polyfill it needs on Chrome 116 loaded first (see pdf-polyfills.js).
// Built to dist/pdf/pdf.worker.min.mjs.
import './pdf-polyfills.js';
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
