#pragma once

#include <napi/js_native_api_types.h>

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace Napi::StructuredClone
{
    enum class Status : uint8_t
    {
        Ok = 0,
        FallbackToScript = 1,
        DataCloneError = 2,
        Error = 3,
    };

    enum class Codec : uint8_t
    {
        None = 0,
        V8 = 1,
        PortableNapi = 2,
    };

    struct Payload
    {
        std::vector<uint8_t> Bytes{};
        // Engine-owned transferred backing stores (e.g. std::shared_ptr<v8::BackingStore> on V8,
        // or std::shared_ptr<std::vector<uint8_t>> on portable N-API backends).
        std::vector<std::shared_ptr<void>> TransferredBuffers{};
        std::vector<size_t> TransferredBufferSizes{};
        Codec Format{Codec::None};
    };

    Status Serialize(napi_env env,
                     napi_value value,
                     napi_value transfer,
                     Payload& outPayload,
                     std::string& outError);

    Status Deserialize(napi_env env,
                       Payload& payload,
                       napi_value* outValue,
                       std::string& outError);
}
