// Optional portal-scene experiment. Return a point-in-cone witness per eye using
// the most positive corner of the world AABB for each aperture side plane.
function createPortalApertureCull() {
    const planes = new Float64Array(32);
    let valid = false;
    function update(center, right, normal, halfWidth, halfHeight, leftEye, rightEye, inside) {
        valid = false;
        if (inside || !leftEye || !rightEye || !(halfWidth > 0 && halfHeight > 0)) return;
        for (let k = 0; k < 2; k++) {
            const eye = k ? rightEye : leftEye;
            const dx = eye.x - center.x, dy = eye.y - center.y, dz = eye.z - center.z;
            const z = dx * normal.x + dz * normal.z;
            if (!Number.isFinite(z) || Math.abs(z) < 0.4 || !Number.isFinite(dy)) return;
            const sign = Math.sign(z);
            const x = dx * right.x + dz * right.z;
            for (let j = 0; j < 4; j++) {
                const horizontal = j < 2;
                const side = (j & 1) ? 1 : -1;
                const axis = -side * Math.abs(z);
                const n = sign * (side * (horizontal ? x : dy) - (horizontal ? halfWidth : halfHeight));
                const a = (horizontal ? axis * right.x : 0) + n * normal.x;
                const b = horizontal ? 0 : axis;
                const c = (horizontal ? axis * right.z : 0) + n * normal.z;
                const i = 16 * k + 4 * j;
                planes[i] = a; planes[i+1] = b; planes[i+2] = c;
                planes[i+3] = -(a*eye.x + b*eye.y + c*eye.z);
            }
        }
        valid = true;
    }
    function outside(min, max) {
        if (!valid) return false;
        for (let eye = 0; eye < 2; eye++) {
            let rejected = false;
            for (let j = 0; j < 4; j++) {
                const i = 16*eye + 4*j, a = planes[i], b = planes[i+1], c = planes[i+2];
                if (a*(a < 0 ? min.x : max.x) + b*(b < 0 ? min.y : max.y) +
                    c*(c < 0 ? min.z : max.z) + planes[i+3] < -0.001) { rejected = true; break; }
            }
            if (!rejected) return false;
        }
        return true;
    }
    return { update, outside };
}
