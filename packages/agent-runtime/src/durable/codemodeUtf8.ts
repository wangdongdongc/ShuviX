import type { CodemodeToolOptions } from '@earendil-works/pi-durable/codemode'

// Runs entirely in QuickJS, with no new bridge or host calls. Keep this source
// independent of the bundler and on one line so script stack line numbers survive.
// Bump the fingerprint suffix whenever the VM-visible behavior changes.
const UTF8 = `;(() => {
  if (!globalThis.TextEncoder) globalThis.TextEncoder = class TextEncoder {
    get encoding() { return 'utf-8' }
    encode(input = '') {
      const bytes = unescape(encodeURIComponent(String(input).toWellFormed()));
      const out = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) out[i] = bytes.charCodeAt(i);
      return out;
    }
  };
  if (!globalThis.TextDecoder) globalThis.TextDecoder = class TextDecoder {
    get encoding() { return 'utf-8' }
    constructor(label = 'utf-8', options = {}) {
      if (!['utf-8','utf8','unicode-1-1-utf-8'].includes(String(label).trim().toLowerCase()))
        throw new RangeError('Only UTF-8 is supported');
      this.fatal = !!options.fatal;
      this.ignoreBOM = !!options.ignoreBOM;
    }
    decode(input = new Uint8Array(), options = {}) {
      if (options.stream) throw new TypeError('Streaming decode is not supported');
      if (!(input instanceof ArrayBuffer) && !ArrayBuffer.isView(input)) throw new TypeError('Expected a buffer or view');
      const bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
      let out = '';
      for (let i = 0; i < bytes.length;) {
        const lead = bytes[i++];
        if (lead < 128) { out += String.fromCharCode(lead); continue; }
        let left = lead < 0xc2 || lead > 0xf4 ? -1 : lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
        let cp = lead & (0x3f >> left);
        let lo = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
        let hi = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
        while (left > 0 && bytes[i] >= lo && bytes[i] <= hi) {
          cp = (cp << 6) | (bytes[i++] & 63);
          left--; lo = 0x80; hi = 0xbf;
        }
        if (left !== 0) {
          if (this.fatal) throw new TypeError('Invalid UTF-8');
          cp = 0xfffd;
        }
        if (cp !== 0xfeff || i !== 3 || this.ignoreBOM) out += String.fromCodePoint(cp);
      }
      return out;
    }
  };
})();`.replace(/\n */g, ' ')

type Sandbox = CodemodeToolOptions['sandbox']

export function withCodemodeUtf8(sandbox: Sandbox): Sandbox {
  const wrapped: Sandbox = Object.create(sandbox)
  wrapped.start = (code, options) =>
    sandbox.start(`${UTF8}{${code}\n}`, {
      ...options,
      onStarted: (id) => options.onStarted?.(`${id}:shuvix-utf8-v1`)
    })
  return wrapped
}
