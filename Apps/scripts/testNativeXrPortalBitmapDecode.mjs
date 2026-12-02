import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const context = vm.createContext({ ArrayBuffer, Blob });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), context);
const decoder = context.createPortalEncodedBitmapDecoder;
const unexpected = () => assert.fail("unexpected second decode");

test("native decoder receives the original Blob without an extra read", async () => {
    const blob = { arrayBuffer: unexpected };
    let count = 0;
    assert.equal(await decoder(source => { assert.equal(source, blob); return ++count; }, unexpected)(blob), 1);
    assert.equal(count, 1);
});

test("a typed subview preserves its byte range and content type", async () => {
    const bytes = new Uint8Array([0, 1, 2, 3]);
    const blob = await decoder(source => source, unexpected)(bytes.subarray(1, 3), "image/png");
    assert.equal(blob.type, "image/png");
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2]);
});

test("legacy Blob decoder reads once and preserves the original rejection", async () => {
    const bytes = new ArrayBuffer(2), error = new Error("bad image");
    let reads = 0, decodes = 0;
    const blob = { type: "image/jpeg", async arrayBuffer() { ++reads; return bytes; } };
    const decode = decoder(null, (data, type) => {
        ++decodes;
        assert.equal(data, bytes);
        assert.equal(type, "image/jpeg");
        throw error;
    });
    await assert.rejects(decode(blob), e => e === error);
    assert.deepEqual([reads, decodes], [1, 1]);
    await assert.rejects(decode({}), /Expected encoded image/);
});
