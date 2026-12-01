"use strict";

// Write the existing padded attribute words verbatim, including UV signed zero.
function interleavePortalVertices(streams, count) {
    if (!Number.isSafeInteger(count) || count < 0 || !streams.length) throw new Error("Invalid vertex layout");
    let stride = 0;
    const attributes = streams.map(({ data, width }) => {
        const bytes = width * data.BYTES_PER_ELEMENT;
        if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes % 4 || data.length !== count * width) throw new Error("Invalid vertex stream");
        const offset = stride;
        stride += bytes;
        return { src: Buffer.from(data.buffer, data.byteOffset, data.byteLength), bytes, offset };
    });
    const data = Buffer.alloc(count * stride);
    for (const { src, bytes, offset } of attributes) {
        for (let i = 0; i < count; i++) src.copy(data, i * stride + offset, i * bytes, (i + 1) * bytes);
    }
    return { data, stride, offsets: attributes.map(a => a.offset) };
}

module.exports = { interleavePortalVertices };
