"use strict";

// Work on the exported bytes, after quantization. A seam or a hard edge
// survives even when the positions on its two sides have become identical.
function compactPortalVertices(streams, indices) {
    if (!streams.length) throw new Error("Missing portal vertex streams");
    const count = streams[0].data.length / streams[0].width;
    if (!Number.isSafeInteger(count) || streams.some(({ data, width }) => !Number.isInteger(width) || width <= 0 || data.length !== width * count)) {
        throw new Error("Mismatched portal vertex streams");
    }
    const rows = streams.map(({ data, width }) => ({
        bytes: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
        stride: width * data.BYTES_PER_ELEMENT,
    }));
    const remap = new Int32Array(count).fill(-1);
    const source = [];
    const byTuple = new Map();
    function intern(i) {
        if (remap[i] !== -1) return remap[i];
        let key = "";
        for (const { bytes, stride } of rows) key += bytes.toString("latin1", i * stride, (i + 1) * stride);
        let compact = byTuple.get(key);
        if (compact === undefined) {
            compact = source.length;
            source.push(i);
            byTuple.set(key, compact);
        }
        remap[i] = compact;
        return compact;
    }
    const remappedIndices = Uint32Array.from(indices, i => {
        if (!Number.isSafeInteger(i) || i < 0 || i >= count) throw new Error("Portal index outside vertex stream: " + i);
        return intern(i);
    });
    // Retain bounds even for unreferenced extrema. Referenced records are in
    // first-use order, without changing the order of *any* draw's triangles.
    for (let i = 0; i < count; ++i) intern(i);
    return {
        indices: remappedIndices,
        count: source.length,
        streams: streams.map(({ data, width }, stream) => {
            const output = new data.constructor(source.length * width);
            const dest = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
            const { bytes, stride } = rows[stream];
            source.forEach((i, j) => bytes.copy(dest, j * stride, i * stride, (i + 1) * stride));
            return output;
        }),
    };
}

module.exports = { compactPortalVertices };
