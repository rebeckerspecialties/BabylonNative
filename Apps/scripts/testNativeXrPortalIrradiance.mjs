import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import B from "babylonjs";

const asset = new URL("../Playground/Scripts/native_xr_portal_assets/native_xr_portal_environment.ktx", import.meta.url);
const baked = JSON.parse(readFileSync(new URL(asset.href + ".json"), "utf8"));

test("the diffuse integral belongs to the packaged specular cubemap", () => {
    assert.equal(createHash("sha256").update(readFileSync(asset)).digest("hex"), baked.sha256);
});

test("the baked source irradiance matches the nine Quest hardware-decoded ASTC coefficients", () => {
    // Linear RGB, full 128x128 mip, six layers. The source JPEG integral can
    // differ slightly from the lossy compressed cube, but not reorder axes.
    const sampled = {
        x: [-.006834, -.006548, -.016382], y: [.042215, .062132, .183917], z: [.003341, .003345, .004872],
        xx: [.256839, .316410, .305267], yy: [.265691, .330137, .316515], zz: [.262675, .323468, .311022],
        xy: [.002219, .001584, .001463], yz: [-.001407, -.001569, .000152], zx: [-.005900, -.006530, -.006865],
    };
    const polynomial = B.SphericalPolynomial.FromArray(baked.coefficients);
    for (const [axis, rgb] of Object.entries(sampled)) {
        polynomial[axis].asArray().forEach((actual, i) => assert.ok(Math.abs(actual - rgb[i]) < .001, axis + "[" + i + "]"));
    }
});
