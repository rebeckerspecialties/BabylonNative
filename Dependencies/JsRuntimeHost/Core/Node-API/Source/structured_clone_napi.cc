#include <napi/structured_clone.h>
#include <napi/js_native_api.h>

#include <cstring>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace Napi::StructuredClone
{
    namespace
    {
        enum Tag : uint8_t
        {
            TagUndefined = 0,
            TagNull = 1,
            TagFalse = 2,
            TagTrue = 3,
            TagNumber = 4,
            TagString = 5,
            TagDate = 6,
            TagArray = 7,
            TagObject = 8,
            TagArrayBuffer = 9,
            TagTypedArray = 10,
            TagDataView = 11,
            TagRef = 12,
        };

        class Writer final
        {
        public:
            explicit Writer(std::vector<uint8_t>& buf)
                : m_buf{buf}
            {
            }

            void WriteU8(uint8_t v) { m_buf.push_back(v); }

            void WriteU32(uint32_t v)
            {
                const size_t pos = m_buf.size();
                m_buf.resize(pos + sizeof(uint32_t));
                std::memcpy(m_buf.data() + pos, &v, sizeof(uint32_t));
            }

            void WriteF64(double v)
            {
                const size_t pos = m_buf.size();
                m_buf.resize(pos + sizeof(double));
                std::memcpy(m_buf.data() + pos, &v, sizeof(double));
            }

            void WriteBytes(const void* data, size_t len)
            {
                if (len == 0)
                {
                    return;
                }
                const size_t pos = m_buf.size();
                m_buf.resize(pos + len);
                std::memcpy(m_buf.data() + pos, data, len);
            }

        private:
            std::vector<uint8_t>& m_buf;
        };

        class Reader final
        {
        public:
            Reader(const uint8_t* data, size_t size)
                : m_data{data}
                , m_size{size}
            {
            }

            bool ReadU8(uint8_t& out)
            {
                if (m_pos + 1 > m_size) return false;
                out = m_data[m_pos++];
                return true;
            }

            bool ReadU32(uint32_t& out)
            {
                if (m_pos + sizeof(uint32_t) > m_size) return false;
                std::memcpy(&out, m_data + m_pos, sizeof(uint32_t));
                m_pos += sizeof(uint32_t);
                return true;
            }

            bool ReadF64(double& out)
            {
                if (m_pos + sizeof(double) > m_size) return false;
                std::memcpy(&out, m_data + m_pos, sizeof(double));
                m_pos += sizeof(double);
                return true;
            }

            bool ReadSlice(size_t len, const uint8_t*& outPtr)
            {
                if (len > m_size - m_pos) return false;
                outPtr = m_data + m_pos;
                m_pos += len;
                return true;
            }

        private:
            const uint8_t* m_data;
            size_t m_size;
            size_t m_pos{0};
        };

        bool IsPlainObject(napi_env env, napi_value obj, napi_value objectProto)
        {
            napi_value proto{};
            if (napi_get_prototype(env, obj, &proto) != napi_ok)
            {
                return false;
            }
            bool isPlain = false;
            return napi_strict_equals(env, proto, objectProto, &isPlain) == napi_ok && isPlain;
        }

        Status EncodeValue(napi_env env,
                           napi_value value,
                           napi_value objectProto,
                           Writer& writer,
                           std::vector<napi_value>& seen,
                           std::string& outError,
                           uint32_t depth)
        {
            if (depth > 256)
            {
                return Status::FallbackToScript;
            }

            napi_valuetype type{};
            if (napi_typeof(env, value, &type) != napi_ok)
            {
                return Status::FallbackToScript;
            }

            switch (type)
            {
                case napi_undefined:
                    writer.WriteU8(TagUndefined);
                    return Status::Ok;
                case napi_null:
                    writer.WriteU8(TagNull);
                    return Status::Ok;
                case napi_boolean:
                {
                    bool b = false;
                    if (napi_get_value_bool(env, value, &b) != napi_ok) return Status::FallbackToScript;
                    writer.WriteU8(b ? TagTrue : TagFalse);
                    return Status::Ok;
                }
                case napi_number:
                {
                    double d = 0.0;
                    if (napi_get_value_double(env, value, &d) != napi_ok) return Status::FallbackToScript;
                    writer.WriteU8(TagNumber);
                    writer.WriteF64(d);
                    return Status::Ok;
                }
                case napi_string:
                {
                    size_t len = 0;
                    if (napi_get_value_string_utf8(env, value, nullptr, 0, &len) != napi_ok) return Status::FallbackToScript;
                    writer.WriteU8(TagString);
                    writer.WriteU32(static_cast<uint32_t>(len));
                    if (len > 0)
                    {
                        std::string tmp(len + 1, '\0');
                        size_t copied = 0;
                        if (napi_get_value_string_utf8(env, value, tmp.data(), tmp.size(), &copied) != napi_ok) return Status::FallbackToScript;
                        writer.WriteBytes(tmp.data(), copied);
                    }
                    return Status::Ok;
                }
                case napi_symbol:
                case napi_function:
                    outError = "The value could not be cloned";
                    return Status::DataCloneError;
                case napi_bigint:
                case napi_external:
                    return Status::FallbackToScript;
                case napi_object:
                    break;
            }

            for (uint32_t i = 0; i < static_cast<uint32_t>(seen.size()); ++i)
            {
                bool same = false;
                if (napi_strict_equals(env, seen[i], value, &same) == napi_ok && same)
                {
                    writer.WriteU8(TagRef);
                    writer.WriteU32(i);
                    return Status::Ok;
                }
            }

            bool isDate = false;
            if (napi_is_date(env, value, &isDate) == napi_ok && isDate)
            {
                double ms = 0.0;
                if (napi_get_date_value(env, value, &ms) != napi_ok) return Status::FallbackToScript;
                seen.push_back(value);
                writer.WriteU8(TagDate);
                writer.WriteF64(ms);
                return Status::Ok;
            }

            bool isArrayBuffer = false;
            if (napi_is_arraybuffer(env, value, &isArrayBuffer) == napi_ok && isArrayBuffer)
            {
                void* data = nullptr;
                size_t byteLen = 0;
                if (napi_get_arraybuffer_info(env, value, &data, &byteLen) != napi_ok) return Status::FallbackToScript;
                seen.push_back(value);
                writer.WriteU8(TagArrayBuffer);
                writer.WriteU32(static_cast<uint32_t>(byteLen));
                if (data != nullptr && byteLen > 0)
                {
                    writer.WriteBytes(data, byteLen);
                }
                return Status::Ok;
            }

            bool isTypedArray = false;
            if (napi_is_typedarray(env, value, &isTypedArray) == napi_ok && isTypedArray)
            {
                napi_typedarray_type taType{};
                size_t length = 0;
                void* data = nullptr;
                napi_value ab{};
                size_t byteOffset = 0;
                if (napi_get_typedarray_info(env, value, &taType, &length, &data, &ab, &byteOffset) != napi_ok)
                {
                    return Status::FallbackToScript;
                }
                seen.push_back(value);
                writer.WriteU8(TagTypedArray);
                writer.WriteU8(static_cast<uint8_t>(taType));
                writer.WriteU32(static_cast<uint32_t>(byteOffset));
                writer.WriteU32(static_cast<uint32_t>(length));
                return EncodeValue(env, ab, objectProto, writer, seen, outError, depth + 1);
            }

            bool isDataView = false;
            if (napi_is_dataview(env, value, &isDataView) == napi_ok && isDataView)
            {
                size_t byteLength = 0;
                void* data = nullptr;
                napi_value ab{};
                size_t byteOffset = 0;
                if (napi_get_dataview_info(env, value, &byteLength, &data, &ab, &byteOffset) != napi_ok)
                {
                    return Status::FallbackToScript;
                }
                seen.push_back(value);
                writer.WriteU8(TagDataView);
                writer.WriteU32(static_cast<uint32_t>(byteOffset));
                writer.WriteU32(static_cast<uint32_t>(byteLength));
                return EncodeValue(env, ab, objectProto, writer, seen, outError, depth + 1);
            }

            bool isArray = false;
            if (napi_is_array(env, value, &isArray) == napi_ok && isArray)
            {
                uint32_t len = 0;
                if (napi_get_array_length(env, value, &len) != napi_ok) return Status::FallbackToScript;
                // Check for sparse holes or extra own keys: keep fast path for dense arrays.
                napi_value propNames{};
                uint32_t ownCount = 0;
                if (napi_get_all_property_names(
                        env, value, napi_key_own_only,
                        static_cast<napi_key_filter>(napi_key_enumerable | napi_key_skip_symbols),
                        napi_key_numbers_to_strings, &propNames) != napi_ok ||
                    napi_get_array_length(env, propNames, &ownCount) != napi_ok ||
                    ownCount != len)
                {
                    return Status::FallbackToScript;
                }
                seen.push_back(value);
                writer.WriteU8(TagArray);
                writer.WriteU32(len);
                for (uint32_t i = 0; i < len; ++i)
                {
                    bool hasEl = false;
                    if (napi_has_element(env, value, i, &hasEl) != napi_ok || !hasEl)
                    {
                        return Status::FallbackToScript;
                    }
                    napi_value el{};
                    if (napi_get_element(env, value, i, &el) != napi_ok) return Status::FallbackToScript;
                    const Status s = EncodeValue(env, el, objectProto, writer, seen, outError, depth + 1);
                    if (s != Status::Ok) return s;
                }
                return Status::Ok;
            }

            if (!IsPlainObject(env, value, objectProto))
            {
                // RegExp, Map, Set, Error, Promise, WeakMap, Object.create(null), etc.
                return Status::FallbackToScript;
            }

            napi_value keys{};
            if (napi_get_all_property_names(
                    env, value, napi_key_own_only,
                    static_cast<napi_key_filter>(napi_key_enumerable | napi_key_skip_symbols),
                    napi_key_numbers_to_strings, &keys) != napi_ok)
            {
                return Status::FallbackToScript;
            }
            uint32_t keyCount = 0;
            if (napi_get_array_length(env, keys, &keyCount) != napi_ok) return Status::FallbackToScript;

            seen.push_back(value);
            writer.WriteU8(TagObject);
            writer.WriteU32(keyCount);
            for (uint32_t i = 0; i < keyCount; ++i)
            {
                napi_value key{};
                napi_value propVal{};
                if (napi_get_element(env, keys, i, &key) != napi_ok)
                {
                    return Status::FallbackToScript;
                }
                if (napi_get_property(env, value, key, &propVal) != napi_ok)
                {
                    bool pending = false;
                    if (napi_is_exception_pending(env, &pending) == napi_ok && pending)
                    {
                        return Status::Error;
                    }
                    return Status::FallbackToScript;
                }
                size_t keyLen = 0;
                if (napi_get_value_string_utf8(env, key, nullptr, 0, &keyLen) != napi_ok) return Status::FallbackToScript;
                writer.WriteU32(static_cast<uint32_t>(keyLen));
                if (keyLen > 0)
                {
                    std::string tmp(keyLen + 1, '\0');
                    size_t copied = 0;
                    if (napi_get_value_string_utf8(env, key, tmp.data(), tmp.size(), &copied) != napi_ok) return Status::FallbackToScript;
                    writer.WriteBytes(tmp.data(), copied);
                }
                const Status s = EncodeValue(env, propVal, objectProto, writer, seen, outError, depth + 1);
                if (s != Status::Ok) return s;
            }
            return Status::Ok;
        }

        bool DecodeValue(napi_env env, Reader& reader, std::vector<napi_value>& seen, napi_value* out)
        {
            uint8_t tag = 0;
            if (!reader.ReadU8(tag)) return false;

            switch (tag)
            {
                case TagUndefined:
                    return napi_get_undefined(env, out) == napi_ok;
                case TagNull:
                    return napi_get_null(env, out) == napi_ok;
                case TagFalse:
                    return napi_get_boolean(env, false, out) == napi_ok;
                case TagTrue:
                    return napi_get_boolean(env, true, out) == napi_ok;
                case TagNumber:
                {
                    double d = 0.0;
                    if (!reader.ReadF64(d)) return false;
                    return napi_create_double(env, d, out) == napi_ok;
                }
                case TagString:
                {
                    uint32_t len = 0;
                    const uint8_t* ptr = nullptr;
                    if (!reader.ReadU32(len) || !reader.ReadSlice(len, ptr)) return false;
                    return napi_create_string_utf8(env, reinterpret_cast<const char*>(ptr), len, out) == napi_ok;
                }
                case TagDate:
                {
                    double ms = 0.0;
                    if (!reader.ReadF64(ms)) return false;
                    if (napi_create_date(env, ms, out) != napi_ok) return false;
                    seen.push_back(*out);
                    return true;
                }
                case TagRef:
                {
                    uint32_t idx = 0;
                    if (!reader.ReadU32(idx) || idx >= seen.size()) return false;
                    *out = seen[idx];
                    return true;
                }
                case TagArrayBuffer:
                {
                    uint32_t len = 0;
                    const uint8_t* ptr = nullptr;
                    if (!reader.ReadU32(len) || !reader.ReadSlice(len, ptr)) return false;
                    void* dst = nullptr;
                    if (napi_create_arraybuffer(env, len, &dst, out) != napi_ok) return false;
                    if (len > 0 && dst != nullptr) std::memcpy(dst, ptr, len);
                    seen.push_back(*out);
                    return true;
                }
                case TagTypedArray:
                {
                    uint8_t taType = 0;
                    uint32_t offset = 0;
                    uint32_t len = 0;
                    if (!reader.ReadU8(taType) || !reader.ReadU32(offset) || !reader.ReadU32(len)) return false;
                    const size_t slot = seen.size();
                    seen.push_back(nullptr);
                    napi_value ab{};
                    if (!DecodeValue(env, reader, seen, &ab)) return false;
                    if (napi_create_typedarray(env, static_cast<napi_typedarray_type>(taType), len, ab, offset, out) != napi_ok) return false;
                    seen[slot] = *out;
                    return true;
                }
                case TagDataView:
                {
                    uint32_t offset = 0;
                    uint32_t len = 0;
                    if (!reader.ReadU32(offset) || !reader.ReadU32(len)) return false;
                    const size_t slot = seen.size();
                    seen.push_back(nullptr);
                    napi_value ab{};
                    if (!DecodeValue(env, reader, seen, &ab)) return false;
                    if (napi_create_dataview(env, len, ab, offset, out) != napi_ok) return false;
                    seen[slot] = *out;
                    return true;
                }
                case TagArray:
                {
                    uint32_t len = 0;
                    if (!reader.ReadU32(len)) return false;
                    if (napi_create_array_with_length(env, len, out) != napi_ok) return false;
                    seen.push_back(*out);
                    for (uint32_t i = 0; i < len; ++i)
                    {
                        napi_value el{};
                        if (!DecodeValue(env, reader, seen, &el)) return false;
                        if (napi_set_element(env, *out, i, el) != napi_ok) return false;
                    }
                    return true;
                }
                case TagObject:
                {
                    uint32_t count = 0;
                    if (!reader.ReadU32(count)) return false;
                    if (napi_create_object(env, out) != napi_ok) return false;
                    seen.push_back(*out);
                    for (uint32_t i = 0; i < count; ++i)
                    {
                        uint32_t keyLen = 0;
                        const uint8_t* keyPtr = nullptr;
                        if (!reader.ReadU32(keyLen) || !reader.ReadSlice(keyLen, keyPtr)) return false;
                        napi_value key{};
                        if (napi_create_string_utf8(env, reinterpret_cast<const char*>(keyPtr), keyLen, &key) != napi_ok) return false;
                        napi_value propVal{};
                        if (!DecodeValue(env, reader, seen, &propVal)) return false;
                        if (napi_set_property(env, *out, key, propVal) != napi_ok) return false;
                    }
                    return true;
                }
                default:
                    return false;
            }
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

        // If a transfer list is present on non-V8 runtimes, fall back to WorkerScripts so
        // backend-specific ArrayBuffer detach ordering (e.g. JSC slice-before-transfer) is preserved.
        if (transfer != nullptr)
        {
            napi_valuetype tType{};
            if (napi_typeof(env, transfer, &tType) == napi_ok && tType != napi_undefined && tType != napi_null)
            {
                bool emptyArray = false;
                bool isArr = false;
                uint32_t len = 0;
                if (napi_is_array(env, transfer, &isArr) == napi_ok && isArr &&
                    napi_get_array_length(env, transfer, &len) == napi_ok && len == 0)
                {
                    emptyArray = true;
                }
                if (!emptyArray)
                {
                    return Status::FallbackToScript;
                }
            }
        }

        napi_value global{};
        napi_value objectCtor{};
        napi_value objectProto{};
        if (napi_get_global(env, &global) != napi_ok ||
            napi_get_named_property(env, global, "Object", &objectCtor) != napi_ok ||
            napi_get_named_property(env, objectCtor, "prototype", &objectProto) != napi_ok)
        {
            return Status::FallbackToScript;
        }

        outPayload = {};
        outPayload.Bytes.reserve(256);
        Writer writer{outPayload.Bytes};
        std::vector<napi_value> seen{};
        const Status status = EncodeValue(env, value, objectProto, writer, seen, outError, 0);
        if (status != Status::Ok)
        {
            outPayload = {};
            return status;
        }

        outPayload.Format = Codec::PortableNapi;
        return Status::Ok;
    }

    Status Deserialize(napi_env env,
                       Payload& payload,
                       napi_value* outValue,
                       std::string& outError)
    {
        if (env == nullptr || outValue == nullptr || payload.Format != Codec::PortableNapi)
        {
            outError = "Invalid portable structured-clone payload";
            return Status::Error;
        }

        Reader reader{payload.Bytes.data(), payload.Bytes.size()};
        std::vector<napi_value> seen{};
        if (!DecodeValue(env, reader, seen, outValue))
        {
            outError = "Failed to deserialize portable structured-clone payload";
            return Status::Error;
        }
        return Status::Ok;
    }
}
