#pragma once

#include <napi/napi.h>
#include <memory>

namespace Babylon
{
    // Private per-realm conversion. Constructors hold the reader for their instances;
    // there is no process-wide registry, lock, or script-visible conversion hook.
    using XRTransformInput = std::shared_ptr<Napi::FunctionReference>;

    inline XRTransformInput CreateTransformInput(const Napi::Function& snapshot)
    {
        return std::make_shared<Napi::FunctionReference>(Napi::Persistent(snapshot.Get("materialize").As<Napi::Function>()));
    }

    inline Napi::Object NativeTransform(const XRTransformInput& input, const Napi::Value& value)
    {
        return input->Value().Call({value}).As<Napi::Object>();
    }

    template<typename Define>
    Napi::Function BindTransformInput(const XRTransformInput& input, Define define)
    {
        auto owner = std::make_unique<XRTransformInput>(input);
        auto ctor = define(owner.get());
        ctor.AddFinalizer([](Napi::Env, XRTransformInput* value) { delete value; }, owner.get());
        owner.release();
        return ctor;
    }

    inline XRTransformInput TransformInputFor(const Napi::CallbackInfo& info)
    {
        return *static_cast<XRTransformInput*>(info.Data());
    }
}
