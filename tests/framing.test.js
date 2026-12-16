import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JsonlLineSplitter, encodeJsonl } from "../src/framing.js";

describe("framing", () => {
  it("preserves unicode line separators inside json strings", () => {
    const lines = [];
    const splitter = new JsonlLineSplitter((line) => lines.push(line));
    const payload = { text: "before\u2028middle\u2029after" };
    const encoded = encodeJsonl(payload);

    splitter.push(encoded.slice(0, 12));
    splitter.push(encoded.slice(12));

    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), payload);
  });

  it("strips crlf and rejects oversized lines", () => {
    const lines = [];
    const splitter = new JsonlLineSplitter((line) => lines.push(line), {
      maxLineBytes: 32,
    });
    splitter.push('{"a":1}\r\n{"b":2}\n');
    assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);

    assert.throws(() => splitter.push("x".repeat(40)), /maxLineBytes/);
  });
});
