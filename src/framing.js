/**
 * Strict LF-only JSONL framing for pi --mode rpc and MCP stdio.
 *
 * Never uses Node's readline module because readline splits on Unicode
 * U+2028 (Line Separator) and U+2029 (Paragraph Separator), which are valid
 * inside JSON string literals.
 */

export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB

export function encodeJsonl(record) {
  return `${JSON.stringify(record)}\n`;
}

export class JsonlLineSplitter {
  constructor(onLine, options = {}) {
    if (typeof onLine !== "function") {
      throw new TypeError("JsonlLineSplitter requires an onLine callback");
    }
    this.onLine = onLine;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.chunks = [];
    this.bufferedBytes = 0;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    if (buf.length === 0) return;

    let start = 0;
    while (start < buf.length) {
      const lfIndex = buf.indexOf(0x0a, start);
      if (lfIndex === -1) {
        const rest = buf.subarray(start);
        this.bufferedBytes += rest.length;
        if (this.bufferedBytes > this.maxLineBytes) {
          this.reset();
          throw new Error(`JSONL line exceeded maxLineBytes (${this.maxLineBytes})`);
        }
        this.chunks.push(rest);
        return;
      }

      const slice = buf.subarray(start, lfIndex);
      const totalLength = this.bufferedBytes + slice.length;
      if (totalLength > this.maxLineBytes) {
        this.reset();
        throw new Error(`JSONL line exceeded maxLineBytes (${this.maxLineBytes})`);
      }

      let lineBuf;
      if (this.chunks.length === 0) {
        lineBuf = slice;
      } else {
        this.chunks.push(slice);
        lineBuf = Buffer.concat(this.chunks, totalLength);
        this.chunks = [];
        this.bufferedBytes = 0;
      }

      // Strip optional trailing CR (\r) for CRLF compatibility.
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }

      if (lineBuf.length > 0) {
        this.onLine(lineBuf.toString("utf8"));
      }
      start = lfIndex + 1;
    }
  }

  flush() {
    if (this.bufferedBytes === 0) return;
    let lineBuf = Buffer.concat(this.chunks, this.bufferedBytes);
    this.reset();
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
      lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    }
    if (lineBuf.length > 0) {
      this.onLine(lineBuf.toString("utf8"));
    }
  }

  reset() {
    this.chunks = [];
    this.bufferedBytes = 0;
  }
}
