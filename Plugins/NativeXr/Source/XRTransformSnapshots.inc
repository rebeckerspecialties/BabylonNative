R"JS(
(function (Native, fromPose) {
    "use strict";
    const proto = Native.prototype, slots = new WeakMap(), native = new WeakSet(), peers = new WeakMap();
    const make = Object.create, freeze = Object.freeze, Matrix = Float32Array;
    const get = slots.get.bind(slots), set = slots.set.bind(slots);
    const hasNative = native.has.bind(native), mark = native.add.bind(native);
    const pair = peers.set.bind(peers), peer = peers.get.bind(peers);
    function XRRigidTransform(position, orientation) {
        if (!new.target) throw new TypeError("XRRigidTransform requires new");
        const obj = new.target === XRRigidTransform ? new Native(position, orientation) :
            Reflect.construct(Native, [position, orientation], new.target);
        mark(obj);
        return obj;
    }
    XRRigidTransform.prototype = proto;
    Object.defineProperty(proto, "constructor", {value:XRRigidTransform, configurable:true, writable:true});
    function snapshot(data, offset) {
        const object = make(proto);
        set(object, {data, offset});
        return object;
    }
    function requireNative(value) {
        if (!hasNative(value)) throw new TypeError("Expected an XRRigidTransform");
        return value;
    }
    snapshot.materialize = function (value) {
        const s = get(value);
        if (!s) return requireNative(value);
        return s.native || (s.native = fromPose(new XRRigidTransform(), s.data, s.offset));
    };
    function matrix(s) {
        const d = s.data, i = s.offset, x = d[i+3], y = d[i+4], z = d[i+5], w = d[i+6];
        const m = new Matrix(16);
        m[0]=1-2*(y*y+z*z); m[1]=2*(x*y+z*w); m[2]=2*(z*x-y*w);
        m[4]=2*(x*y-z*w); m[5]=1-2*(z*z+x*x); m[6]=2*(y*z+x*w);
        m[8]=2*(z*x+y*w); m[9]=2*(y*z-x*w); m[10]=1-2*(y*y+x*x);
        m[12]=d[i]; m[13]=d[i+1]; m[14]=d[i+2]; m[15]=1;
        return m;
    }
    function inverse(s) {
        const d=s.data, i=s.offset, x=d[i+3], y=d[i+4], z=d[i+5], w=d[i+6];
        const a=-d[i], b=-d[i+1], c=-d[i+2];
        // Rotate -translation by the conjugate, independently of the public mutable matrix.
        const tx=2*(z*b-y*c), ty=2*(x*c-z*a), tz=2*(y*a-x*b);
        const values = new Matrix(7);
        values[0]=a+w*tx-y*tz+z*ty; values[1]=b+w*ty-z*tx+x*tz; values[2]=c+w*tz-x*ty+y*tx;
        values[3]=-x; values[4]=-y; values[5]=-z; values[6]=w;
        return snapshot(values,0);
    }
    function getter(name, read) {
        const descriptor = Object.getOwnPropertyDescriptor(proto,name);
        const original = Function.prototype.call.bind(descriptor.get);
        Object.defineProperty(proto,name,{enumerable:descriptor.enumerable,get:function () {
            const s=get(this);
            return s ? read(s) : original(requireNative(this));
        }});
    }
    getter("matrix", s => s.matrix || (s.matrix=matrix(s)));
    getter("position", s => s.position || (s.position=freeze({x:s.data[s.offset],y:s.data[s.offset+1],z:s.data[s.offset+2],w:1})));
    getter("orientation", s => s.orientation || (s.orientation=freeze({x:s.data[s.offset+3],y:s.data[s.offset+4],z:s.data[s.offset+5],w:s.data[s.offset+6]})));
    const nativeInverse = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(proto,"inverse").get);
    Object.defineProperty(proto,"inverse",{configurable:false,get:function () {
        const other=peer(this);
        if (other) return other;
        const s=get(this), result=s ? inverse(s) : nativeInverse(requireNative(this));
        pair(this,result); pair(result,this);
        return result;
    }});
    return [XRRigidTransform,snapshot];
})
)JS"
