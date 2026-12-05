#include <Babylon/AppRuntime.h>
#include <XR.h>
#include <napi/napi.h>

#include "../../../Plugins/NativeXr/Source/Constants.h"
#include "../../../Plugins/NativeXr/Source/XRRigidTransform.h"
#include "../../../Plugins/NativeXr/Source/XRReferenceSpace.h"
#include "../../../Plugins/NativeXr/Source/XRViewerPose.h"

#include <gtest/gtest.h>
#include <algorithm>
#include <cmath>
#include <chrono>
#include <future>
#include <vector>

#if defined(JSR_NAPI_ENGINE_JAVASCRIPTCORE) && defined(__APPLE__)
#include <napi/env.h>
#include <dlfcn.h>
#endif

namespace
{
    template<typename Callback>
    void RunReferenceSpaceTest(Callback callback)
    {
        Babylon::AppRuntime runtime{};
        std::promise<void> completed;
        auto future{completed.get_future()};
        runtime.Dispatch([&](Napi::Env env) {
            try
            {
                auto snapshot = Babylon::XRRigidTransform::Initialize(env);
                env.Global().Set("testSnapshot", snapshot);
                Babylon::XRReferenceSpace::Initialize(env, Babylon::CreateTransformInput(snapshot));
                callback(env);
                completed.set_value();
            }
            catch (...)
            {
                completed.set_exception(std::current_exception());
            }
        });
        future.get();
    }

    Napi::Object MakeTransform(Napi::Env env, const xr::Pose& pose)
    {
        auto transform{Babylon::XRRigidTransform::New(env)};
        Babylon::XRRigidTransform::Unwrap(transform)->Update(pose);
        return transform;
    }

    std::vector<xr::System::Session::Frame::View> MakeEyes()
    {
        std::vector<xr::System::Session::Frame::View> eyes(2);
        for (size_t eye = 0; eye < eyes.size(); ++eye)
        {
            eyes[eye].Space.Pose.Position.X = eye == 0 ? -0.032f : 0.032f;
            eyes[eye].ProjectionMatrix = Babylon::IDENTITY_MATRIX;
        }
        return eyes;
    }

    void ExpectPoseNear(const xr::Pose& actual, const xr::Pose& expected)
    {
        EXPECT_NEAR(actual.Position.X, expected.Position.X, 1e-5f);
        EXPECT_NEAR(actual.Position.Y, expected.Position.Y, 1e-5f);
        EXPECT_NEAR(actual.Position.Z, expected.Position.Z, 1e-5f);
        EXPECT_NEAR(actual.Orientation.X, expected.Orientation.X, 1e-5f);
        EXPECT_NEAR(actual.Orientation.Y, expected.Orientation.Y, 1e-5f);
        EXPECT_NEAR(actual.Orientation.Z, expected.Orientation.Z, 1e-5f);
        EXPECT_NEAR(actual.Orientation.W, expected.Orientation.W, 1e-5f);
    }
}

TEST(NativeXrReferenceSpace, MissingAndIdentityOffsetsLeaveNativePosesUnchanged)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const xr::Pose pose{{1.f, -2.f, 3.f}, {0.f, 0.f, 0.f, 1.f}};
        auto unbounded{env.Global().Get("XRReferenceSpace").As<Napi::Function>().New({Napi::String::New(env, "unbounded")})};
        auto* reference{Babylon::XRReferenceSpace::Unwrap(unbounded)};
        ExpectPoseNear(reference->GetPoseInReferenceSpace(pose), pose);
        ExpectPoseNear(reference->GetPoseInNativeSpace(pose), pose);
        reference->SetTransform(MakeTransform(env, {{0.f, 0.f, 0.f}, {0.f, 0.f, 0.f, 1.f}}));
        ExpectPoseNear(reference->GetPoseInReferenceSpace(pose), pose);
        ExpectPoseNear(reference->GetPoseInNativeSpace(pose), pose);
    });
}

TEST(NativeXrReferenceSpace, RetainedEyeViewsMaterializeIndependentSnapshots)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const auto create = Babylon::XRViewerPose::Initialize(env, env.Global().Get("testSnapshot").As<Napi::Function>());
        auto eyes = MakeEyes();
        eyes[1].ProjectionMatrix[8] = 0.13f;
        const auto pose = Babylon::XRViewerPose::New(env, create, eyes, {}, true, {}, {});
        eyes.clear();
        const auto views = pose.Get("views").As<Napi::Array>();
        const auto left = views.Get(uint32_t{0}).As<Napi::Object>(), right = views.Get(uint32_t{1}).As<Napi::Object>();
        auto projection = left.Get("projectionMatrix").As<Napi::Float32Array>();
        auto transform = left.Get("transform").As<Napi::Object>();
        EXPECT_TRUE(projection.StrictEquals(left.Get("projectionMatrix")));
        EXPECT_TRUE(transform.StrictEquals(left.Get("transform")));
        EXPECT_FALSE(transform.StrictEquals(right.Get("transform")));
        EXPECT_FLOAT_EQ(projection[8], 0.f);
        EXPECT_FLOAT_EQ(right.Get("projectionMatrix").As<Napi::Float32Array>()[8], 0.13f);
        EXPECT_FLOAT_EQ(transform.Get("matrix").As<Napi::Float32Array>()[12], -0.032f);
        EXPECT_FLOAT_EQ(right.Get("transform").As<Napi::Object>().Get("matrix").As<Napi::Float32Array>()[12], 0.032f);
    });
}

TEST(NativeXrReferenceSpace, MonoscopicEyeKeepsTextureZeroWithoutBecomingAnObserver)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const auto create = Babylon::XRViewerPose::Initialize(env, env.Global().Get("testSnapshot").As<Napi::Function>());
        auto source = MakeEyes();
        source.resize(1);
        const auto session = Napi::Object::New(env);
        for (bool mono : {false, true})
        {
            source.front().IsMonoscopic = mono;
            const auto pose = Babylon::XRViewerPose::New(env, create, source, {}, true, session, {}, 7);
            const auto view = pose.Get("views").As<Napi::Array>().Get(uint32_t{0}).As<Napi::Object>();
            EXPECT_EQ(view.Get("eye").As<Napi::String>().Utf8Value(), mono ? "none" : "left");
            EXPECT_FALSE(view.Get("isFirstPersonObserver").As<Napi::Boolean>().Value());
            EXPECT_EQ(create.Get("currentEye").As<Napi::Function>().Call({view, session, Napi::Number::New(env, 7)}).As<Napi::Number>().Int32Value(), 0);
        }
    });
}

TEST(NativeXrReferenceSpace, ViewerPoseKeepsItsOwnTransformAndFrozenEyeList)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const auto create = Babylon::XRViewerPose::Initialize(env, env.Global().Get("testSnapshot").As<Napi::Function>());
        const auto eyes = MakeEyes();
        const xr::Space head{{{1, 0, 0}, {}}};
        auto global = env.Global();
        global.Set("a", Babylon::XRViewerPose::New(env, create, eyes, head, true, {}, {}));
        global.Set("again", Babylon::XRViewerPose::New(env, create, eyes, head, true, {}, {}));
        // No viewer space: the first eye stands in, expressed in the offset reference space.
        global.Set("b", Babylon::XRViewerPose::New(env, create, {eyes[1]}, {}, false, {}, xr::Pose{{2, 0, 0}, {}}));
        global.Set("none", Babylon::XRViewerPose::New(env, create, {}, {}, false, {}, {}));
        EXPECT_EQ(Napi::Eval(env, R"JS(
            (function () {
                var near = function (actual, expected) { return Math.abs(actual - expected) < 1e-6; };
                var checks = {
                    "runtime poses are XRViewerPose instances": a instanceof XRViewerPose && Object.getPrototypeOf(none) === XRViewerPose.prototype,
                    "views is one frozen array": Object.isFrozen(a.views) && Array.isArray(a.views) && a.views === a.views,
                    "views are ordered left, right": a.views.length === 2 && a.views[0].eye === "left" && a.views[1].eye === "right" &&
                        a.views[0] instanceof XRView,
                    "transform is one object per pose": a.transform === a.transform && a.transform !== b.transform &&
                        a.transform instanceof XRRigidTransform && a.transform.matrix instanceof Float32Array,
                    "transform is the viewer": a.transform.position.x === 1 && near(a.views[0].transform.position.x, -0.032),
                    "first eye stands in for a missing viewer": b.views.length === 1 && near(b.transform.position.x, 2.032) &&
                        near(b.views[0].transform.position.x, 2.032),
                    "emulatedPosition follows tracking": a.emulatedPosition === false && b.emulatedPosition === true,
                    "velocities are null, not undefined": a.linearVelocity === null && a.angularVelocity === null,
                    "a pose without views is still a pose": none.views.length === 0 && Object.isFrozen(none.views) &&
                        none.transform.position.x === 0 && none.transform.orientation.w === 1,
                    "each pose has its own views": again !== a && again.views !== a.views && again.views[0] !== a.views[0] &&
                        again.transform !== a.transform,
                    "state is not reflected on the pose": Object.getOwnPropertyNames(a).length === 0 &&
                        Object.getOwnPropertySymbols(a).length === 0
                };
                var failed = Object.keys(checks).filter(function (name) { return !checks[name]; });
                return failed.join("; ");
            })()
        )JS", "viewer-pose-snapshots.js").As<Napi::String>().Utf8Value(), "");
    });
}

TEST(NativeXrReferenceSpace, ViewerPoseCannotBeConstructedOrForgedFromScript)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const auto create = Babylon::XRViewerPose::Initialize(env, env.Global().Get("testSnapshot").As<Napi::Function>());
        env.Global().Set("pose", Babylon::XRViewerPose::New(env, create, MakeEyes(), {}, true, {}, {}));
        EXPECT_EQ(Napi::Eval(env, R"JS(
            (function () {
                "use strict";
                var throwsTypeError = function (action) {
                    try { action(); } catch (error) { return error instanceof TypeError; }
                    return false;
                };
                var getter = function (name) { return Object.getOwnPropertyDescriptor(XRViewerPose.prototype, name).get; };
                var forged = Object.create(XRViewerPose.prototype);
                var views = pose.views, transform = pose.transform;
                var checks = {
                    "new XRViewerPose() is illegal": throwsTypeError(function () { new XRViewerPose(); }) &&
                        throwsTypeError(function () { new XRViewerPose([new XRView()], new XRRigidTransform(), false); }) &&
                        throwsTypeError(function () { XRViewerPose(); }),
                    "no factory is published": typeof NativeXRViewerPose === "undefined" &&
                        (typeof _native === "undefined" || Object.getOwnPropertyNames(_native).every(function (name) {
                            return !/ViewerPose/i.test(name);
                        })) && Object.getOwnPropertyNames(XRViewerPose).every(function (name) {
                            return ["length", "name", "prototype", "arguments", "caller"].indexOf(name) >= 0;
                        }),
                    "attributes reject foreign receivers": ["views", "transform", "emulatedPosition", "linearVelocity", "angularVelocity"]
                        .every(function (name) {
                            return [forged, {}, 1, undefined, null].every(function (receiver) {
                                return throwsTypeError(function () { getter(name).call(receiver); });
                            });
                        }),
                    "attributes are read-only": throwsTypeError(function () { pose.views = []; }) &&
                        throwsTypeError(function () { pose.transform = new XRRigidTransform(); }) &&
                        throwsTypeError(function () { pose.views.push(new XRView()); }) &&
                        throwsTypeError(function () { pose.views[0] = new XRView(); }) &&
                        pose.views === views && pose.transform === transform && views.length === 2,
                    "the prototype cannot be swapped": throwsTypeError(function () { XRViewerPose.prototype = {}; }) &&
                        pose instanceof XRViewerPose
                };
                return Object.keys(checks).filter(function (name) { return !checks[name]; }).join("; ");
            })()
        )JS", "viewer-pose-illegal-constructor.js").As<Napi::String>().Utf8Value(), "");
    });
}

// What one XR frame costs in native wrappers (each has a finalizer) when the pose is read
// the way Babylon.js's WebXRCamera reads it.
TEST(NativeXrReferenceSpace, ReadingViewerTransformsAndInverseDoesNotConstructNativeObjects)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        Napi::Eval(env, R"JS(
            var wrappers = { XRRigidTransform: 0 };
            (function (global) {
                Object.keys(wrappers).forEach(function (name) {
                    var Native = global[name];
                    var Counting = function () { wrappers[name]++; return new Native(); };
                    Counting.prototype = Native.prototype;
                    global[name] = Counting;
                });
            })(this);
        )JS", "count-wrappers.js");
        const auto create = Babylon::XRViewerPose::Initialize(env, env.Global().Get("testSnapshot").As<Napi::Function>());
        const auto count = [env](const char* name) {
            return env.Global().Get("wrappers").As<Napi::Object>().Get(name).ToNumber().Int32Value();
        };
        env.Global().Set("pose", Babylon::XRViewerPose::New(env, create, MakeEyes(), xr::Space{}, true, {}, {}));
        EXPECT_EQ(count("XRRigidTransform"), 0);
        Napi::Eval(env, "pose.views[1].projectionMatrix[0]; pose.views[0].eye", "projection-only.js");
        EXPECT_EQ(count("XRRigidTransform"), 0);
        const auto readLikeWebXRCamera = R"JS(
            (function () {
                var sum = pose.emulatedPosition ? 1 : 0;
                sum += pose.transform.position.x + pose.transform.orientation.w;
                for (var i = 0; i < pose.views.length; i++) {
                    var view = pose.views[i];
                    sum += view.eye.length + view.transform.position.x + view.transform.orientation.w + view.projectionMatrix[5] + view.transform.inverse.matrix[12];
                }
                return sum;
            })()
        )JS";
        for (int read = 0; read < 2; ++read)
        {
            Napi::Eval(env, readLikeWebXRCamera, "read-like-webxr-camera.js");
            EXPECT_EQ(count("XRRigidTransform"), 0);
        }
    });
}

TEST(NativeXrReferenceSpace, NativeInputsUseThePrivateSnapshotAfterPublicMatrixMutation)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const auto snapshot = env.Global().Get("testSnapshot").As<Napi::Function>();
        auto eyes = MakeEyes();
        const auto k = std::sqrt(.5f);
        const xr::Pose expected{{2.f, -3.f, 4.f}, {0, k, 0, k}};
        eyes[0].Space.Pose = expected;
        const auto pose = Babylon::XRViewerPose::New(env, Babylon::XRViewerPose::Initialize(env, snapshot), eyes, {}, true, {}, {});
        env.Global().Set("viewPose", pose);
        Napi::Eval(env, R"JS(
            const t = viewPose.views[0].transform;
            const inv = t.inverse;
            if (t !== inv.inverse || t.matrix !== t.matrix || t.orientation !== t.orientation) throw Error("SameObject");
            t.matrix.fill(99); inv.matrix.fill(-99);
            Object.freeze(t); Object.freeze(inv);
            const space = new XRReferenceSpace("local");
            var forwardSpace = space.getOffsetReferenceSpace(t);
            var inverseSpace = space.getOffsetReferenceSpace(inv);
            if (testSnapshot.materialize(t) !== testSnapshot.materialize(t)) throw Error("Repeated materialization");
            let rejects = 0;
            for (const forged of [{}, Object.create(XRRigidTransform.prototype), viewPose.views[0]]) {
                try { space.getOffsetReferenceSpace(forged); } catch (e) { if (e instanceof TypeError) rejects++; }
            }
            if (rejects !== 3) throw Error("Unbranded transform accepted");
        )JS", "snapshot-native-consumers.js");
        for (auto name : {"t", "inv"})
        {
            auto reader = Napi::Eval(env, name, "snapshot-value.js").As<Napi::Object>();
            void* payload{};
            EXPECT_NE(napi_unwrap(env, reader, &payload), napi_ok);
        }
        ExpectPoseNear(Babylon::XRReferenceSpace::Unwrap(env.Global().Get("forwardSpace").As<Napi::Object>())->GetTransform()->GetNativePose(), expected);
        ExpectPoseNear(Babylon::XRReferenceSpace::Unwrap(env.Global().Get("inverseSpace").As<Napi::Object>())->GetTransform()->GetNativePose(), Babylon::InvertPose(expected));
    });
}

TEST(NativeXrReferenceSpace, RetainedViewsCannotBeRebrandedForAnotherSessionOrFrame)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const auto create = Babylon::XRViewerPose::Initialize(env, env.Global().Get("testSnapshot").As<Napi::Function>());
        const auto current = create.Get("currentEye").As<Napi::Function>();
        const auto session = Napi::Object::New(env), other = Napi::Object::New(env);
        const auto pose = Babylon::XRViewerPose::New(env, create, MakeEyes(), {}, true, session, {}, 81);
        const auto views = pose.Get("views").As<Napi::Array>();
        const auto right = views.Get(uint32_t{1}).As<Napi::Object>();
        const auto index = [&](Napi::Value view, Napi::Value brand, double serial) {
            return current.Call({view, brand, Napi::Number::New(env, serial)}).As<Napi::Number>().Int32Value();
        };
        EXPECT_EQ(index(right, session, 81), 1);
        EXPECT_EQ(index(right, other, 81), -1);
        EXPECT_EQ(index(right, session, 82), -1);
        EXPECT_EQ(index(Napi::Eval(env, "Object.create(XRView.prototype)", "forged-view.js"), session, 81), -1);
        auto projection = right.Get("projectionMatrix").As<Napi::Float32Array>();
        EXPECT_EQ(projection.ArrayBuffer().ByteLength(), 16 * sizeof(float));
        projection[12] = 100;
        EXPECT_FLOAT_EQ(right.Get("transform").As<Napi::Object>().Get("matrix").As<Napi::Float32Array>()[12], 0.032f);
    });
}

TEST(NativeXrReferenceSpace, ViewerPoseCacheKeepsTwoReferenceSpacesWithoutEvictingEither)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        Babylon::XRViewerPoseCache cache{};
        const auto spaceA = Napi::Object::New(env), spaceB = Napi::Object::New(env), spaceC = Napi::Object::New(env);
        const auto poseA = Napi::Object::New(env), poseB = Napi::Object::New(env), poseC = Napi::Object::New(env);
        EXPECT_TRUE(cache.Find(spaceA).IsEmpty());
        cache.Insert(spaceA, poseA);
        cache.Insert(spaceB, poseB);
        // Babylon.js alternates between its reference space and its base reference space.
        for (int i = 0; i < 4; ++i)
        {
            EXPECT_TRUE(cache.Find(spaceA).StrictEquals(poseA));
            EXPECT_TRUE(cache.Find(spaceB).StrictEquals(poseB));
        }
        EXPECT_TRUE(cache.Find(spaceC).IsEmpty());
        cache.Insert(spaceC, poseC);
        EXPECT_TRUE(cache.Find(spaceA).IsEmpty());
        EXPECT_TRUE(cache.Find(spaceB).StrictEquals(poseB));
        EXPECT_TRUE(cache.Find(spaceC).StrictEquals(poseC));
        cache.Clear();
        for (const auto& space : {spaceA, spaceB, spaceC})
            EXPECT_TRUE(cache.Find(space).IsEmpty());
        cache.Insert(spaceA, poseC);
        EXPECT_TRUE(cache.Find(spaceA).StrictEquals(poseC));
    });
}

TEST(NativeXrReferenceSpace, PositionOnlyLayerTransformDefaultsAndCopiesItsDictionary)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        auto position = Napi::Object::New(env);
        position.Set("z", -2);
        auto transform = env.Global().Get("XRRigidTransform").As<Napi::Function>().New({position});
        position.Set("z", 4);
        ExpectPoseNear(Babylon::XRRigidTransform::Unwrap(transform)->GetNativePose(),
            {{0, 0, -2}, {0, 0, 0, 1}});
        EXPECT_FLOAT_EQ(transform.Get("matrix").As<Napi::Float32Array>()[14], -2.f);
        EXPECT_FLOAT_EQ(transform.Get("inverse").As<Napi::Object>().Get("matrix").As<Napi::Float32Array>()[14], 2.f);
    });
}

TEST(NativeXrReferenceSpace, TransformComponentsMaterializeOnEitherSideOfNativeUpdate)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        auto transform = MakeTransform(env, {{1, 2, 3}, {}});
        auto position = transform.Get("position").As<Napi::Object>();
        auto inverse = transform.Get("inverse").As<Napi::Object>();
        auto inverseMatrix = inverse.Get("matrix").As<Napi::Float32Array>();
        EXPECT_FLOAT_EQ(inverseMatrix[12], -1.f);
        Babylon::XRRigidTransform::Unwrap(transform)->Update(xr::Pose{{4, 5, 6}, {0, 0, 1, 0}});
        EXPECT_TRUE(position.StrictEquals(transform.Get("position")));
        EXPECT_EQ(position.Get("x").ToNumber().DoubleValue(), 4);
        EXPECT_EQ(transform.Get("orientation").As<Napi::Object>().Get("z").ToNumber().DoubleValue(), 1);
        EXPECT_FLOAT_EQ(transform.Get("matrix").As<Napi::Float32Array>()[14], 6.f);
        EXPECT_TRUE(inverseMatrix.StrictEquals(inverse.Get("matrix")));
        EXPECT_FLOAT_EQ(inverseMatrix[14], -6.f);
        EXPECT_TRUE(inverse.Get("inverse").StrictEquals(transform));
    });
}

TEST(NativeXrReferenceSpace, ConstructorCopiesDoublePrecisionMembersOnlyOnce)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        auto result = Napi::Eval(env, R"JS(
            (() => {
                let reads = 0;
                const value = 1 + 2 ** -40;
                const pose = new XRRigidTransform({get x() { ++reads; return value; }}, {w: 2});
                Object.freeze(pose);
                return reads === 1 && pose.position.x === value && pose.orientation.w === 1 &&
                    pose.inverse.inverse === pose && pose.matrix === pose.matrix;
            })()
        )JS", "rigid-transform-constructor.js");
        EXPECT_TRUE(result.As<Napi::Boolean>().Value());
    });
}

TEST(NativeXrReferenceSpace, FrozenRigidTransformsKeepPrivateIndependentInversePairs)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        EXPECT_TRUE(Napi::Eval(env, R"JS(
            (() => {
                const a = Object.freeze(new XRRigidTransform({x: 2}));
                const b = Object.freeze(new XRRigidTransform({x: 2}));
                const ai = Object.freeze(a.inverse);
                const bi = b.inverse;
                // Neither wrapper may expose a writable inverse slot through reflection.
                for (const key of Object.getOwnPropertySymbols(a)) {
                    if (a[key] && a[key].value === ai) a[key].value = bi;
                }
                return ai !== bi && a.inverse === ai && ai.inverse === a &&
                    b.inverse === bi && bi.inverse === b && ai.position.x === -2;
            })()
        )JS", "rigid-transform-inverse-pairs.js").As<Napi::Boolean>().Value());
    });
}

TEST(NativeXrReferenceSpace, NativeUpdatesReachTheQueriedInverseFromEitherSide)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        auto transform = MakeTransform(env, {{1, 2, 3}, {}});
        auto inverse = transform.Get("inverse").As<Napi::Object>();
        auto inversePosition = inverse.Get("position").As<Napi::Object>();
        Babylon::XRRigidTransform::Unwrap(transform)->Update(xr::Pose{{4, 5, 6}, {}});
        EXPECT_EQ(inversePosition.Get("x").ToNumber().DoubleValue(), -4);
        ExpectPoseNear(Babylon::XRRigidTransform::Unwrap(inverse)->GetNativePose(), {{-4, -5, -6}, {}});
        Babylon::XRRigidTransform::Unwrap(inverse)->Update(xr::Pose{{7, 8, 9}, {}});
        ExpectPoseNear(Babylon::XRRigidTransform::Unwrap(transform)->GetNativePose(), {{-7, -8, -9}, {}});
        EXPECT_EQ(transform.Get("position").As<Napi::Object>().Get("z").ToNumber().DoubleValue(), -9);
        EXPECT_TRUE(inverse.Get("inverse").StrictEquals(transform));
        EXPECT_TRUE(transform.Get("inverse").StrictEquals(inverse));
    });
}

TEST(NativeXrReferenceSpace, InverseRejectsReceiversThatAreNotRigidTransforms)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        EXPECT_EQ(Napi::Eval(env, R"JS(
            (function () {
                var inverse = Object.getOwnPropertyDescriptor(XRRigidTransform.prototype, "inverse");
                var receivers = { "plain object": {}, "prototype copy": Object.create(XRRigidTransform.prototype),
                    "function": function () {}, "number": 1, "undefined": undefined, "null": null };
                var failed = Object.keys(receivers).filter(function (name) {
                    try { inverse.get.call(receivers[name]); } catch (error) { return !(error instanceof TypeError); }
                    return true;
                });
                if (inverse.configurable || inverse.set !== undefined) failed.push("accessor can be replaced");
                var real = new XRRigidTransform({ x: 1 });
                if (inverse.get.call(real) !== real.inverse) failed.push("real receiver lost its inverse");
                return failed.join("; ");
            })()
        )JS", "rigid-transform-inverse-receivers.js").As<Napi::String>().Utf8Value(), "");
    });
}

#if defined(JSR_NAPI_ENGINE_JAVASCRIPTCORE) && defined(__APPLE__)
// A queried inverse and a viewer pose are held by script edges only. If native code pinned
// either (the earlier inverse cache did), nothing below would ever be collected.
TEST(NativeXrReferenceSpace, DroppedInversePairsAndPosesAreCollected)
{
    using Collect = void (*)(JSContextRef);
    const auto collect = reinterpret_cast<Collect>(dlsym(RTLD_DEFAULT, "JSSynchronousGarbageCollectForDebugging"));
    if (!collect)
    {
        GTEST_SKIP() << "JavaScriptCore's synchronous test collector is unavailable";
    }
    RunReferenceSpaceTest([collect](Napi::Env env) {
        const auto create = Babylon::XRViewerPose::Initialize(env, env.Global().Get("testSnapshot").As<Napi::Function>());
        constexpr size_t rounds = 64;
        std::vector<Napi::ObjectReference> transforms, inverses, views;
        Napi::ObjectReference keptTransform, keptPose;
        {
            auto track = Napi::Function::New(env, [&](const Napi::CallbackInfo& info) {
                transforms.push_back(Napi::Weak(info[0].As<Napi::Object>()));
                inverses.push_back(Napi::Weak(info[1].As<Napi::Object>()));
            });
            Napi::Eval(env, R"JS(
                (function (track) {
                    for (var i = 0; i < 64; i++) {
                        var transform = new XRRigidTransform({ x: i });
                        track(transform, Object.freeze(transform).inverse);
                    }
                })
            )JS", "make-inverse-pairs.js").As<Napi::Function>().Call({track});
            for (size_t i = 0; i < rounds; ++i)
            {
                auto pose = Babylon::XRViewerPose::New(env, create, MakeEyes(), xr::Space{}, true, {}, {});
                auto view = pose.Get("views").As<Napi::Object>().Get(uint32_t{0}).As<Napi::Object>();
                view.Get("transform").As<Napi::Object>().Get("inverse");
                views.push_back(Napi::Weak(view));
            }
            // One pair and one pose stay reachable: collection must not take those.
            auto transform = MakeTransform(env, {{1, 2, 3}, {}});
            transform.Get("inverse");
            keptTransform = Napi::Persistent(transform);
            keptPose = Napi::Persistent(Babylon::XRViewerPose::New(env, create, MakeEyes(), xr::Space{}, true, {}, {}));
        }
        for (int pass = 0; pass < 3; ++pass)
            collect(Napi::GetContext(env));
        const auto collected = [](const std::vector<Napi::ObjectReference>& references) {
            return static_cast<size_t>(std::count_if(references.begin(), references.end(), [](const auto& reference) {
                return reference.Value().IsEmpty();
            }));
        };
        // The collector scans the native stack conservatively, so allow a few survivors.
        EXPECT_GE(collected(transforms), rounds - 4);
        EXPECT_GE(collected(inverses), rounds - 4);
        EXPECT_GE(collected(views), rounds - 4);
        // The survivors still work, and a native update after the collection is safe.
        auto transform = keptTransform.Value();
        Babylon::XRRigidTransform::Unwrap(transform)->Update(xr::Pose{{4, 5, 6}, {}});
        EXPECT_EQ(transform.Get("inverse").As<Napi::Object>().Get("position").As<Napi::Object>().Get("x").ToNumber().DoubleValue(), -4);
        EXPECT_EQ(keptPose.Value().Get("views").As<Napi::Object>().Get("length").ToNumber().Int32Value(), 2);
    });
}
#endif

TEST(NativeXrReferenceSpace, OffsetViewerOriginTracksTheHeadButOffsetLocalOriginDoesNot)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const auto offset = MakeTransform(env, {{0, 0, -2}, {}});
        for (const bool viewer : {false, true})
        {
            auto base = Babylon::XRReferenceSpace::FromType(env, Napi::String::New(env, viewer ? "viewer" : "local"));
            auto space = base.Get("getOffsetReferenceSpace").As<Napi::Function>().Call(base, {offset}).As<Napi::Object>();
            auto* ref = Babylon::XRReferenceSpace::Unwrap(space);
            for (const float height : {1.f, 2.f})
            {
                xr::Pose head{{0, height, 0}, {0, 1, 0, 0}};
                ExpectPoseNear(ref->OriginInNativeFrame(head), viewer ? xr::Pose{{0, height, 2}, head.Orientation} : xr::Pose{{0, 0, -2}, {}});
            }
        }
    });
}

TEST(NativeXrReferenceSpace, HonorsSessionGrantsAndPreservesConversionErrors)
{
    Babylon::AppRuntime runtime{};
    auto done = std::make_shared<std::promise<std::string>>();
    auto result = done->get_future();
    runtime.Dispatch([done](Napi::Env env) {
        try
        {
            auto snapshot = Babylon::XRRigidTransform::Initialize(env);
                env.Global().Set("testSnapshot", snapshot);
                Babylon::XRReferenceSpace::Initialize(env, Babylon::CreateTransformInput(snapshot));
            env.Global().Set("request", Napi::Function::New(env, [](const Napi::CallbackInfo& info) {
                return Babylon::XRReferenceSpace::Request(info, {"local", "viewer", "local-floor"});
            }));
            env.Global().Set("finish", Napi::Function::New(env, [done](const Napi::CallbackInfo& info) {
                done->set_value(info[0].As<Napi::String>().Utf8Value());
            }));
            Napi::Eval(env, R"JS(
                (async () => {
                    const check = (test, message) => { if (!test) throw Error(message); };
                    const reject = p => p.then(() => { throw Error("unexpected success"); }, e => e);
                    for (const type of ["local", "viewer", "local-floor"])
                        check(await request(type) instanceof XRReferenceSpace, type);
                    for (const type of ["unbounded", "bounded-floor"])
                        check((await reject(request(type))).name === "NotSupportedError", type);
                    check((await reject(request("floor"))) instanceof TypeError, "invalid enum");
                    check((await reject(request())) instanceof TypeError, "missing argument");
                    let conversions = 0;
                    check(await request({toString() { conversions++; return "local"; }}) instanceof XRReferenceSpace, "coercion");
                    check(conversions === 1, "double coercion");
                    const failure = Error("toString failed");
                    check(await reject(request({toString() { throw failure; }})) === failure, "lost exception");
                    check(await request("viewer") instanceof XRReferenceSpace, "recovery");
                })().then(() => finish(""), e => finish(String(e)));
            )JS", "session-reference-space.js");
        }
        catch (const std::exception& error)
        {
            done->set_value(error.what());
        }
    });
    ASSERT_EQ(result.wait_for(std::chrono::seconds{10}), std::future_status::ready);
    EXPECT_EQ(result.get(), "");
}

TEST(NativeXrReferenceSpace, TranslationIsInvertedForReadsAndAppliedForAnchorCreation)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        for (const float sign : {-1.f, 1.f})
        {
            auto space{Babylon::XRReferenceSpace::New(env, MakeTransform(env, {{2.f * sign, 3.f * sign, 4.f * sign}, {0.f, 0.f, 0.f, 1.f}}))};
            auto* reference{Babylon::XRReferenceSpace::Unwrap(space)};
            const xr::Pose native{{5.f, 6.f, 7.f}, {0.f, 0.f, 0.f, 1.f}};
            const xr::Pose local{{5.f - 2.f * sign, 6.f - 3.f * sign, 7.f - 4.f * sign}, native.Orientation};
            ExpectPoseNear(reference->GetPoseInReferenceSpace(native), local);
            ExpectPoseNear(reference->GetPoseInNativeSpace(local), native);
        }
    });
}

TEST(NativeXrReferenceSpace, RotatesPositionsAndOrientationsInBothDirections)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const float halfAngle{std::sqrt(0.5f)};
        for (const float sign : {-1.f, 1.f})
        {
            auto space{Babylon::XRReferenceSpace::New(env, MakeTransform(env, {{2.f, 0.f, 0.f}, {0.f, sign * halfAngle, 0.f, halfAngle}}))};
            auto* reference{Babylon::XRReferenceSpace::Unwrap(space)};
            const xr::Pose native{{3.f, 0.f, 0.f}, {0.f, 0.f, 0.f, 1.f}};
            const xr::Pose local{{0.f, 0.f, sign}, {0.f, -sign * halfAngle, 0.f, halfAngle}};
            ExpectPoseNear(reference->GetPoseInReferenceSpace(native), local);
            ExpectPoseNear(reference->GetPoseInNativeSpace(local), native);
        }
    });
}

TEST(NativeXrReferenceSpace, ChainedOffsetsComposeInOrderAndPreserveRoundTrips)
{
    RunReferenceSpaceTest([](Napi::Env env) {
        const float halfAngle{std::sqrt(0.5f)};
        auto space{Babylon::XRReferenceSpace::New(env, MakeTransform(env, {{2.f, 0.f, 0.f}, {0.f, halfAngle, 0.f, halfAngle}}))};
        auto offset{MakeTransform(env, {{1.f, 0.f, 0.f}, {0.f, 0.f, 0.f, 1.f}})};
        auto chained{space.Get("getOffsetReferenceSpace").As<Napi::Function>().Call(space, {offset}).As<Napi::Object>()};
        auto* reference{Babylon::XRReferenceSpace::Unwrap(chained)};
        ExpectPoseNear(reference->GetPoseInNativeSpace({{0.f, 0.f, 0.f}, {0.f, 0.f, 0.f, 1.f}}),
            {{2.f, 0.f, -1.f}, {0.f, halfAngle, 0.f, halfAngle}});
        const xr::Pose native{{4.f, -1.f, 6.f}, {halfAngle, 0.f, 0.f, halfAngle}};
        ExpectPoseNear(reference->GetPoseInNativeSpace(reference->GetPoseInReferenceSpace(native)), native);
    });
}
