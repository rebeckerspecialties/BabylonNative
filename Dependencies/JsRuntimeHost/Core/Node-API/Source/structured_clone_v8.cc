#include <napi/structured_clone.h>
#include <napi/env.h>
#include "js_native_api_v8.h"

#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace Napi::StructuredClone
{
    namespace
    {
        class V8SerializerDelegate final : public v8::ValueSerializer::Delegate
        {
        public:
            explicit V8SerializerDelegate(v8::Isolate* isolate)
                : m_isolate{isolate}
            {
            }

            void ThrowDataCloneError(v8::Local<v8::String> message) override
            {
                v8::String::Utf8Value utf8{m_isolate, message};
                m_dataCloneError = *utf8 ? std::string{*utf8, static_cast<size_t>(utf8.length())} : std::string{"The value could not be cloned"};
                m_hasDataCloneError = true;
            }

            v8::Maybe<bool> WriteHostObject(v8::Isolate*, v8::Local<v8::Object>) override
            {
                m_unsupportedHostObject = true;
                return v8::Nothing<bool>();
            }

            bool HasDataCloneError() const { return m_hasDataCloneError; }
            bool HasUnsupportedHostObject() const { return m_unsupportedHostObject; }
            const std::string& DataCloneError() const { return m_dataCloneError; }

        private:
            v8::Isolate* m_isolate;
            bool m_hasDataCloneError{false};
            bool m_unsupportedHostObject{false};
            std::string m_dataCloneError{};
        };

        class V8DeserializerDelegate final : public v8::ValueDeserializer::Delegate
        {
        public:
            v8::MaybeLocal<v8::Object> ReadHostObject(v8::Isolate*) override
            {
                return v8::MaybeLocal<v8::Object>();
            }
        };

        Status ExtractTransferList(v8::Isolate* isolate,
                                   v8::Local<v8::Context> context,
                                   v8::Local<v8::Value> transferArg,
                                   std::vector<v8::Local<v8::ArrayBuffer>>& outBuffers,
                                   std::string& outError)
        {
            if (transferArg.IsEmpty() || transferArg->IsUndefined() || transferArg->IsNull())
            {
                return Status::Ok;
            }

            v8::Local<v8::Value> listVal;
            if (transferArg->IsArray())
            {
                listVal = transferArg;
            }
            else if (transferArg->IsObject())
            {
                const v8::Local<v8::String> key = v8::String::NewFromUtf8Literal(isolate, "transfer");
                if (!transferArg.As<v8::Object>()->Get(context, key).ToLocal(&listVal))
                {
                    return Status::FallbackToScript;
                }
                if (listVal->IsUndefined() || listVal->IsNull())
                {
                    return Status::Ok;
                }
            }
            else
            {
                return Status::FallbackToScript;
            }

            if (!listVal->IsArray())
            {
                // Non-array iterables (e.g. Set/generator) or invalid non-iterables fall back
                // to WorkerScripts.normalizeTransfers to preserve exact TypeError semantics.
                return Status::FallbackToScript;
            }

            const auto arr = listVal.As<v8::Array>();
            const uint32_t len = arr->Length();
            outBuffers.reserve(len);
            for (uint32_t i = 0; i < len; ++i)
            {
                v8::Local<v8::Value> item;
                if (!arr->Get(context, i).ToLocal(&item))
                {
                    return Status::FallbackToScript;
                }
                if (!item->IsArrayBuffer())
                {
                    outError = "Only ArrayBuffer transfer is supported";
                    return Status::DataCloneError;
                }
                const auto ab = item.As<v8::ArrayBuffer>();
                if (ab->WasDetached())
                {
                    outError = "A detached ArrayBuffer cannot be transferred";
                    return Status::DataCloneError;
                }
                if (!ab->IsDetachable())
                {
                    outError = "ArrayBuffer is not detachable";
                    return Status::DataCloneError;
                }
                for (const auto& existing : outBuffers)
                {
                    if (existing->StrictEquals(ab))
                    {
                        outError = "Transfer list contains a duplicate ArrayBuffer";
                        return Status::DataCloneError;
                    }
                }
                outBuffers.push_back(ab);
            }
            return Status::Ok;
        }
    }

    Status Serialize(napi_env env,
                     napi_value value,
                     napi_value transfer,
                     Payload& outPayload,
                     std::string& outError)
    {
        if (env == nullptr)
        {
            outError = "Invalid N-API environment";
            return Status::Error;
        }

        v8::Isolate* isolate = env->isolate;
        v8::HandleScope handleScope{isolate};
        v8::Local<v8::Context> context = env->context();
        v8::Context::Scope contextScope{context};
        v8::TryCatch tryCatch{isolate};

        const v8::Local<v8::Value> v8Value = v8impl::V8LocalValueFromJsValue(value);
        const v8::Local<v8::Value> v8Transfer = transfer != nullptr
            ? v8impl::V8LocalValueFromJsValue(transfer)
            : v8::Local<v8::Value>{};

        std::vector<v8::Local<v8::ArrayBuffer>> transferBuffers{};
        const Status transferStatus = ExtractTransferList(isolate, context, v8Transfer, transferBuffers, outError);
        if (transferStatus != Status::Ok)
        {
            if (tryCatch.HasCaught())
            {
                tryCatch.Reset();
            }
            return transferStatus;
        }

        // Preserve exact custom own properties on Error/DOMException/Object.create(null)
        // when those are the root value; V8's ValueSerializer follows HTML spec for standard graphs.
        if (v8Value->IsSharedArrayBuffer())
        {
            outError = "SharedArrayBuffer is not available across native runtimes";
            return Status::DataCloneError;
        }

        V8SerializerDelegate delegate{isolate};
        v8::ValueSerializer serializer{isolate, &delegate};
        serializer.WriteHeader();

        for (uint32_t i = 0; i < static_cast<uint32_t>(transferBuffers.size()); ++i)
        {
            serializer.TransferArrayBuffer(i, transferBuffers[i]);
        }

        const v8::Maybe<bool> writeResult = serializer.WriteValue(context, v8Value);
        if (!writeResult.FromMaybe(false) || tryCatch.HasCaught() || delegate.HasDataCloneError())
        {
            if (delegate.HasUnsupportedHostObject())
            {
                if (tryCatch.HasCaught())
                {
                    tryCatch.Reset();
                }
                return Status::FallbackToScript;
            }
            if (delegate.HasDataCloneError())
            {
                if (tryCatch.HasCaught())
                {
                    tryCatch.Reset();
                }
                outError = delegate.DataCloneError();
                return Status::DataCloneError;
            }
            if (tryCatch.HasCaught())
            {
                // Preserve exceptions thrown by user getters during traversal without replacing
                // them with DataCloneError (HTML structured-clone spec).
                tryCatch.ReThrow();
                return Status::Error;
            }
            outError = "The value could not be cloned";
            return Status::DataCloneError;
        }

        auto [rawPtr, rawLen] = serializer.Release();
        outPayload.Bytes.clear();
        if (rawPtr != nullptr && rawLen > 0)
        {
            outPayload.Bytes.resize(rawLen);
            std::memcpy(outPayload.Bytes.data(), rawPtr, rawLen);
        }
        std::free(rawPtr);

        outPayload.TransferredBuffers.clear();
        outPayload.TransferredBufferSizes.clear();
        outPayload.TransferredBuffers.reserve(transferBuffers.size());
        outPayload.TransferredBufferSizes.reserve(transferBuffers.size());

        // Zero-copy cross-isolate transfer: capture each BackingStore shared_ptr
        // (allocated from AppRuntime's process-lifetime shared ArrayBuffer::Allocator)
        // and detach the sender's ArrayBuffer without copying its payload bytes.
        for (const auto& ab : transferBuffers)
        {
            const size_t byteLen = ab->ByteLength();
            std::shared_ptr<v8::BackingStore> backingStore = ab->GetBackingStore();
            if (!ab->Detach(v8::Local<v8::Value>()).FromMaybe(false))
            {
                outPayload = {};
                outError = "Failed to detach transferred ArrayBuffer";
                return Status::DataCloneError;
            }
            outPayload.TransferredBuffers.push_back(std::static_pointer_cast<void>(std::move(backingStore)));
            outPayload.TransferredBufferSizes.push_back(byteLen);
        }

        outPayload.Format = Codec::V8;
        return Status::Ok;
    }

    Status Deserialize(napi_env env,
                       Payload& payload,
                       napi_value* outValue,
                       std::string& outError)
    {
        if (env == nullptr || outValue == nullptr || payload.Format != Codec::V8)
        {
            outError = "Invalid V8 structured-clone payload";
            return Status::Error;
        }

        v8::Isolate* isolate = env->isolate;
        v8::EscapableHandleScope handleScope{isolate};
        v8::Local<v8::Context> context = env->context();
        v8::Context::Scope contextScope{context};
        v8::TryCatch tryCatch{isolate};

        V8DeserializerDelegate delegate{};
        v8::ValueDeserializer deserializer{isolate, payload.Bytes.data(), payload.Bytes.size(), &delegate};

        for (uint32_t i = 0; i < static_cast<uint32_t>(payload.TransferredBuffers.size()); ++i)
        {
            auto backingStore = std::static_pointer_cast<v8::BackingStore>(std::move(payload.TransferredBuffers[i]));
            v8::Local<v8::ArrayBuffer> ab = backingStore
                ? v8::ArrayBuffer::New(isolate, std::move(backingStore))
                : v8::ArrayBuffer::New(isolate, 0);
            deserializer.TransferArrayBuffer(i, ab);
        }

        if (!deserializer.ReadHeader(context).FromMaybe(false))
        {
            if (tryCatch.HasCaught())
            {
                tryCatch.Reset();
            }
            outError = "Failed to read V8 structured-clone header";
            return Status::Error;
        }

        v8::Local<v8::Value> result;
        if (!deserializer.ReadValue(context).ToLocal(&result) || tryCatch.HasCaught())
        {
            if (tryCatch.HasCaught())
            {
                tryCatch.Reset();
            }
            outError = "Failed to deserialize V8 structured-clone value";
            return Status::Error;
        }

        *outValue = v8impl::JsValueFromV8LocalValue(handleScope.Escape(result));
        return Status::Ok;
    }
}
