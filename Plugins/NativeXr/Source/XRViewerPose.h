#pragma once

#include "XRRigidTransform.h"
#include <napi/env.h>
#include <array>
#include <memory>
#include <optional>
#include <vector>

namespace Babylon
{
    // XRViewerPose (https://immersive-web.github.io/webxr/#xrviewerpose-interface) as a script
    // object: the pose owns its transform and eye list through ordinary JavaScript edges, so a
    // retained pose keeps them alive and a dropped one is collected with them in one pass. No
    // native wrapper or finalizer exists per pose.
    class XRViewerPose final
    {
        static constexpr auto JS_CLASS_NAME = "XRViewerPose";

    public:
        // Publishes the interface object and returns the function that makes a pose. The caller
        // keeps that function: it is deliberately not reachable from script, which can therefore
        // neither construct a pose nor attach its own "views" to one.
        static Napi::Function Initialize(Napi::Env env)
        {
            // ES2015 only: this is evaluated on every supported engine (no class fields).
            const auto parts = Napi::Eval(env, R"JS(
                (function (materializeTransform, Transform) {
                    "use strict";
                    var slots = new WeakMap();
                    var get = slots.get.bind(slots), set = slots.set.bind(slots);
                    var eyeSlots = new WeakMap();
                    var getEye = eyeSlots.get.bind(eyeSlots), setEye = eyeSlots.set.bind(eyeSlots);
                    var make = Object.create, freeze = Object.freeze, Matrix = Float32Array;
                    var names = ["left", "right", "none"];
                    function XRView() { throw new TypeError("Illegal constructor"); }
                    function eye(view) {
                        var state = getEye(view);
                        if (!state) throw new TypeError("Illegal invocation");
                        return state;
                    }
                    function transform(state, data, offset) {
                        return state.transform || (state.transform = materializeTransform(new Transform(), data, offset));
                    }
                    Object.defineProperties(XRView.prototype, {
                        eye: attribute(function () { return names[eye(this).index]; }),
                        isFirstPersonObserver: attribute(function () {
                            var e = eye(this);
                            return e.pose.data[e.offset + 23] !== 0;
                        }),
                        transform: attribute(function () {
                            var e = eye(this);
                            return transform(e, e.pose.data, e.offset + 16);
                        }),
                        projectionMatrix: attribute(function () {
                            var e = eye(this);
                            if (!e.matrix) {
                                var m = new Matrix(16);
                                for (var i = 0; i < 16; i++) m[i] = e.pose.data[e.offset + i];
                                e.matrix = m;
                            }
                            return e.matrix;
                        })
                    });
                    Object.defineProperty(XRView, "prototype", { writable: false });
                    function XRViewerPose() {
                        throw new TypeError("Illegal constructor");
                    }
                    function read(pose) {
                        var state = get(pose);
                        if (state === undefined) throw new TypeError("Illegal invocation");
                        return state;
                    }
                    function attribute(getter) {
                        return { configurable: true, enumerable: true, get: getter };
                    }
                    var proto = XRViewerPose.prototype;
                    Object.defineProperties(proto, {
                        transform: attribute(function () { var p = read(this); return transform(p, p.data, 0); }),
                        linearVelocity: attribute(function () { read(this); return null; }),
                        angularVelocity: attribute(function () { read(this); return null; }),
                        emulatedPosition: attribute(function () { return read(this).emulatedPosition; }),
                        views: attribute(function () {
                            var p = read(this);
                            if (!p.views) {
                                var views = [];
                                for (var i = 0, offset = 7; offset < p.data.length; i++, offset += 24) {
                                    var v = make(XRView.prototype);
                                    setEye(v, { pose: p, index: i, offset: offset, matrix: null, transform: null });
                                    views[i] = v;
                                }
                                p.views = freeze(views);
                            }
                            return p.views;
                        })
                    });
                    Object.defineProperty(XRViewerPose, "prototype", { writable: false });
                    function create(data, emulatedPosition, session, serial) {
                        var pose = make(proto);
                        set(pose, { data: data, session: session, serial: serial, emulatedPosition: emulatedPosition, views: null, transform: null });
                        return pose;
                    }
                    create.currentEye = function (view, session, serial) {
                        var e = getEye(view);
                        return e && e.pose.session === session && e.pose.serial === serial ? e.index : -1;
                    };
                    return [XRViewerPose, create, XRView];
                })
            )JS", "babylon-native://plugins/NativeXr/XRViewerPose.js").As<Napi::Function>().Call({
                Napi::Function::New(env, [](const Napi::CallbackInfo& info) {
                    const auto result = info[0].As<Napi::Object>();
                    auto data = info[1].As<Napi::Float32Array>();
                    const auto offset = info[2].As<Napi::Number>().Uint32Value();
                    auto* p = data.Data() + offset;
                    XRRigidTransform::Unwrap(result)->Update(xr::Pose{{p[0], p[1], p[2]}, {p[3], p[4], p[5], p[6]}});
                    return result;
                }), env.Global().Get("XRRigidTransform")}).As<Napi::Array>();
            env.Global().Set(JS_CLASS_NAME, parts.Get(uint32_t{0}));
            env.Global().Set("XRView", parts.Get(uint32_t{2}));
            return parts.Get(uint32_t{1}).As<Napi::Function>();
        }

        // A snapshot of the viewer and its eyes in one reference space. Every call makes new
        // objects: script may have retained the previous pose and its views.
        static Napi::Object New(Napi::Env env, const Napi::Function& create,
            const std::vector<xr::System::Session::Frame::View>& sourceViews, const std::optional<xr::Space>& viewerSpace, bool isTracking,
            const Napi::Value& session, const std::optional<xr::Pose>& referenceSpaceInverse, double serial = 0)
        {
            const auto adjust = [&](const xr::Space& space) {
                return referenceSpaceInverse ? xr::Space{ComposePoses(*referenceSpaceInverse, space.Pose)} : space;
            };
            if (sourceViews.size() > 3)
                throw std::runtime_error{"Unsupported eye index"};
            // Script owns this snapshot, never a pointer into a recycled native frame. Each eye
            // contributes projection[16], pose[7] and an observer flag. No per-eye finalizers.
            auto data = Napi::Float32Array::New(env, 7 + 24 * sourceViews.size());
            auto* out = data.Data();
            auto writePose = [](float* dest, const xr::Pose& pose) {
                const std::array<float, 7> values{pose.Position.X, pose.Position.Y, pose.Position.Z,
                    pose.Orientation.X, pose.Orientation.Y, pose.Orientation.Z, pose.Orientation.W};
                std::copy(values.begin(), values.end(), dest);
            };
            if (viewerSpace || !sourceViews.empty())
                writePose(out, adjust(viewerSpace ? *viewerSpace : sourceViews.front().Space).Pose);
            else
                out[6] = 1;
            out += 7;
            for (const auto& source : sourceViews)
            {
                std::copy(source.ProjectionMatrix.begin(), source.ProjectionMatrix.end(), out);
                writePose(out + 16, adjust(source.Space).Pose);
                out[23] = source.IsFirstPersonObserver ? 1.f : 0.f;
                out += 24;
            }
            return create.Call({data, Napi::Boolean::New(env, !isTracking), session.IsEmpty() ? env.Undefined() : session, Napi::Number::New(env, serial)}).As<Napi::Object>();
        }
    };

    // The poses already made for the current device frame, by reference space. Babylon.js asks
    // for its reference space and for its base reference space within one frame, so one slot
    // would rebuild a pose and its views on every alternation.
    class XRViewerPoseCache final
    {
    public:
        // Empty when no pose was made for this space in this frame.
        Napi::Value Find(const Napi::Object& space) const
        {
            for (const auto& entry : m_entries)
            {
                if (!entry.Space.IsEmpty() && entry.Space.Value().StrictEquals(space))
                    return entry.Pose.Value();
            }
            return {};
        }

        void Insert(const Napi::Object& space, const Napi::Object& pose)
        {
            auto& entry = m_entries[m_next];
            m_next = (m_next + 1) % m_entries.size();
            entry.Space = Napi::Persistent(space);
            entry.Pose = Napi::Persistent(pose);
        }

        void Clear()
        {
            for (auto& entry : m_entries)
            {
                entry.Space.Reset();
                entry.Pose.Reset();
            }
            m_next = 0;
        }

    private:
        struct Entry
        {
            Napi::ObjectReference Space{};
            Napi::ObjectReference Pose{};
        };
        std::array<Entry, 2> m_entries{};
        size_t m_next{};
    };
}
