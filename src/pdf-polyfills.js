// PDF.js's legacy build polyfills most newer built-ins, but still calls Promise.withResolvers, which
// Chrome has only from version 119; Tellry supports 116. Imported before PDF.js, in the offscreen
// document (pdf-extract.js) and in PDF.js's worker (pdf-worker.js).
if (typeof Promise.withResolvers !== 'function') {
  Object.defineProperty(Promise, 'withResolvers', {
    configurable: true,
    writable: true,
    value: function withResolvers() {
      let resolve;
      let reject;
      const promise = new this((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    },
  });
}
