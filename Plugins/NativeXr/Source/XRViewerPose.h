#pragma once

#include "XRView.h"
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
                (function () {
                    "use strict";
                    var slots = new WeakMap();
                    var get = slots.get.bind(slots), set = slots.set.bind(slots);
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
                        transform: attribute(function () { return read(this).transform; }),
                        linearVelocity: attribute(function () { read(this); return null; }),
                        angularVelocity: attribute(function () { read(this); return null; }),
                        emulatedPosition: attribute(function () { return read(this).emulatedPosition; }),
                        views: attribute(function () { return read(this).views; })
                    });
                    Object.defineProperty(XRViewerPose, "prototype", { writable: false });
                    return [XRViewerPose, function (views, transform, emulatedPosition) {
                        var pose = Object.create(proto);
                        set(pose, { views: Object.freeze(views), transform: transform, emulatedPosition: emulatedPosition });
                        return pose;
                    }];
                })()
            )JS", "babylon-native://plugins/NativeXr/XRViewerPose.js").As<Napi::Array>();
            env.Global().Set(JS_CLASS_NAME, parts.Get(uint32_t{0}));
            return parts.Get(uint32_t{1}).As<Napi::Function>();
        }

        // A snapshot of the viewer and its eyes in one reference space. Every call makes new
        // objects: script may have retained the previous pose and its views.
        static Napi::Object New(Napi::Env env, const Napi::Function& create,
            const std::vector<xr::System::Session::Frame::View>& sourceViews, const std::optional<xr::Space>& viewerSpace, bool isTracking,
            const std::shared_ptr<const xr::System::Session::Frame>& frame, const std::optional<xr::Pose>& referenceSpaceInverse)
        {
            const auto adjust = [&](const xr::Space& space) {
                return referenceSpaceInverse ? xr::Space{ComposePoses(*referenceSpaceInverse, space.Pose)} : space;
            };
            auto transform = XRRigidTransform::New(env);
            if (viewerSpace || !sourceViews.empty())
            {
                const auto& origin = viewerSpace ? *viewerSpace : sourceViews.front().Space;
                XRRigidTransform::Unwrap(transform)->Update(adjust(origin), false);
            }
            const auto count = static_cast<uint32_t>(sourceViews.size());
            auto views = Napi::Array::New(env, count);
            for (uint32_t i = 0; i < count; ++i)
            {
                const auto& source = sourceViews[i];
                auto view = XRView::New(env);
                XRView::Unwrap(view)->Update(i, source.ProjectionMatrix, adjust(source.Space), source.IsFirstPersonObserver, frame);
                views.Set(i, view);
            }
            // Views carry the native frame brand that getViewSubImage checks; the pose carries none.
            return create.Call({views, transform, Napi::Boolean::New(env, !isTracking)}).As<Napi::Object>();
        }

        static Napi::Object New(Napi::Env env, const Napi::Function& create,
            const std::shared_ptr<const xr::System::Session::Frame>& frame, const std::optional<xr::Pose>& referenceSpaceInverse)
        {
            return New(env, create, frame->Views, frame->ViewerSpace, frame->IsTracking, frame, referenceSpaceInverse);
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
