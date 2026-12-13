#pragma once

#include <cstddef>
#include <cstdint>

// Shared C ABI declarations for the GraphicsWgpu Rust backend.
// Keep this header as the single declaration source used by both
// Core/GraphicsWgpu and Plugins/NativeWgpu.

struct BabylonWgpuConfig final
{
    uint32_t width{};
    uint32_t height{};
    void* surface_layer{};
    uint8_t prefer_low_power{};
    uint8_t enable_validation{};
    uint8_t hdr10{};
    uint8_t reserved1{};
};

struct BabylonWgpuInfo final
{
    uint32_t backend{};
    uint32_t vendor_id{};
    uint32_t device_id{};
    char adapter_name[128]{};
};

struct BabylonWgpuFeatureInfo final
{
    uint32_t shader_f16{};
    uint32_t indirect_first_instance{};
    uint32_t float32_filterable{};
    uint32_t bgra8unorm_storage{};
    uint32_t texture_compression_bc{};
    uint32_t texture_compression_bc_sliced_3d{};
    uint32_t texture_compression_etc2{};
    uint32_t texture_compression_astc{};
    uint32_t texture_compression_astc_sliced_3d{};
    uint32_t subgroup{};
    uint32_t subgroup_barrier{};
    uint32_t multi_draw_indirect_count{};
    uint32_t min_subgroup_size{};
    uint32_t max_subgroup_size{};
    uint32_t timestamp_query{};
    uint32_t xr_stereo_multiview{};
    uint32_t multisample_array{};
};

struct BabylonWgpuMappedRangeWrite final
{
    uint64_t offset{};
    const uint8_t* data{};
    size_t data_len{};
};

struct BabylonWgpuBindGroupEntry final
{
    uint32_t binding{};
    uint32_t kind{};
    uint64_t resource{};
    uint64_t offset{};
    uint64_t size{};
};

enum BabylonWgpuTextureViewDimension : uint32_t
{
    BABYLON_WGPU_VIEW_DIM_DEFAULT = 0,
    BABYLON_WGPU_VIEW_DIM_1D = 1,
    BABYLON_WGPU_VIEW_DIM_2D = 2,
    BABYLON_WGPU_VIEW_DIM_2D_ARRAY = 3,
    BABYLON_WGPU_VIEW_DIM_CUBE = 4,
    BABYLON_WGPU_VIEW_DIM_CUBE_ARRAY = 5,
    BABYLON_WGPU_VIEW_DIM_3D = 6,
};

enum BabylonWgpuTextureAspect : uint32_t
{
    BABYLON_WGPU_ASPECT_ALL = 0,
    BABYLON_WGPU_ASPECT_STENCIL_ONLY = 1,
    BABYLON_WGPU_ASPECT_DEPTH_ONLY = 2,
};

enum BabylonWgpuLoadOp : uint32_t
{
    BABYLON_WGPU_LOAD_OP_NONE = 0,
    BABYLON_WGPU_LOAD_OP_LOAD = 1,
    BABYLON_WGPU_LOAD_OP_CLEAR = 2,
};

enum BabylonWgpuStoreOp : uint32_t
{
    BABYLON_WGPU_STORE_OP_NONE = 0,
    BABYLON_WGPU_STORE_OP_STORE = 1,
    BABYLON_WGPU_STORE_OP_DISCARD = 2,
};

struct alignas(64) BabylonWgpuTextureViewDesc final
{
    const char* label{};
    const char* format{};
    uint32_t dimension{};
    uint32_t aspect{};
    uint32_t base_mip_level{};
    uint32_t mip_level_count{}; // 0 = unset (remaining mip levels)
    uint32_t base_array_layer{};
    uint32_t array_layer_count{}; // 0 = unset (remaining array layers)
};

struct alignas(64) BabylonWgpuColorAttachmentDesc final
{
    uint64_t view_id{}; // 0 = null slot
    uint64_t resolve_target_id{}; // 0 = none
    double clear_r{};
    double clear_g{};
    double clear_b{};
    double clear_a{};
    uint32_t load_op{};
    uint32_t store_op{};
    uint32_t depth_slice{};
    uint32_t has_depth_slice{};
};

struct alignas(64) BabylonWgpuDepthStencilAttachmentDesc final
{
    uint64_t view_id{}; // 0 = none
    float depth_clear_value{1.0f};
    uint32_t depth_load_op{};
    uint32_t depth_store_op{};
    uint32_t stencil_clear_value{};
    uint32_t stencil_load_op{};
    uint32_t stencil_store_op{};
    uint32_t depth_read_only{};
    uint32_t stencil_read_only{};
};

struct alignas(64) BabylonWgpuRenderPassDesc final
{
    const char* label{};
    const BabylonWgpuColorAttachmentDesc* color_attachments{};
    const BabylonWgpuDepthStencilAttachmentDesc* depth_stencil_attachment{};
    uint64_t timestamp_query_set_id{}; // 0 = none
    uint32_t color_attachment_count{};
    uint32_t view_count{}; // 0 or 1 = single view, >=2 = multiview
    uint32_t multiview_mask{}; // 0 = derive from view_count
    uint32_t timestamp_beginning_index{UINT32_MAX};
    uint32_t timestamp_end_index{UINT32_MAX};
};

struct alignas(64) BabylonWgpuComputePassDesc final
{
    const char* label{};
    uint64_t timestamp_query_set_id{}; // 0 = none
    uint32_t timestamp_beginning_index{UINT32_MAX};
    uint32_t timestamp_end_index{UINT32_MAX};
};

static_assert(sizeof(BabylonWgpuTextureViewDesc) == 64);
static_assert(sizeof(BabylonWgpuColorAttachmentDesc) == 64);
static_assert(sizeof(BabylonWgpuDepthStencilAttachmentDesc) == 64);
static_assert(sizeof(BabylonWgpuRenderPassDesc) == 64);
static_assert(sizeof(BabylonWgpuComputePassDesc) == 64);

struct BabylonWgpuVulkanBinding final
{
    uint64_t instance{};
    uint64_t physical_device{};
    uint64_t device{};
    uint64_t queue{};
    uint32_t api_version{};
    uint32_t queue_family_index{};
    uint32_t queue_index{};
    uint32_t max_texture_dimension_2d{};
    uint32_t fragment_density_map{};
};

extern "C"
{
    // Error kinds: 1 validation, 2 out-of-memory, 3 internal, 4 physical device loss.
    void babylon_wgpu_native_set_error_device(uint64_t device, bool active);
    void babylon_wgpu_native_set_error_notify(void (*notify)(void*), void* data);
    size_t babylon_wgpu_native_take_error(uint64_t* device, uint32_t* kind, char* output, size_t capacity);
    void babylon_wgpu_native_invalidate_resource(uint32_t kind, uint64_t id);
    void* babylon_wgpu_create(const BabylonWgpuConfig* config);
    void babylon_wgpu_destroy(void* context);
    bool babylon_wgpu_resize(void* context, uint32_t width, uint32_t height);
    bool babylon_wgpu_render(void* context);
    bool babylon_wgpu_request_screenshot(void* context);
    bool babylon_wgpu_get_screenshot_info(const void* context, uint32_t* width, uint32_t* height, size_t* byte_len);
    bool babylon_wgpu_copy_screenshot(const void* context, uint8_t* output, size_t output_len);
    bool babylon_wgpu_get_info(const void* context, BabylonWgpuInfo* output_info);
    bool babylon_wgpu_get_active_info(BabylonWgpuInfo* output_info);
    bool babylon_wgpu_has_active_context();
    bool babylon_wgpu_get_feature_info(BabylonWgpuFeatureInfo* output_info);
    uint64_t babylon_wgpu_native_create_query_set(bool timestamp, uint32_t count, const char* label);
    void babylon_wgpu_native_resolve_query_set(uint64_t encoder, uint64_t queries, uint32_t first, uint32_t count, uint64_t destination, uint64_t offset);
    bool babylon_wgpu_get_last_error(char* output, size_t output_len);

    bool babylon_wgpu_dispatch_compute_global(
        const char* shader_source,
        const char* entry_point,
        uint32_t x,
        uint32_t y,
        uint32_t z);
    void babylon_wgpu_mark_webgpu_draw_requested();
    bool babylon_wgpu_is_webgpu_draw_enabled();
    bool babylon_wgpu_native_is_device_lost();
    uint64_t babylon_wgpu_get_render_frame_count();
    uint64_t babylon_wgpu_get_canvas_texture_hash();
    uint32_t babylon_wgpu_get_canvas_texture_width();
    uint32_t babylon_wgpu_get_canvas_texture_height();
    // TODO(bgfx-removal): Remove these legacy debug_texture aliases once all call
    // sites have migrated to the canvas-prefixed names above.
    uint64_t babylon_wgpu_get_debug_texture_hash();
    uint32_t babylon_wgpu_get_debug_texture_width();
    uint32_t babylon_wgpu_get_debug_texture_height();
    uint64_t babylon_wgpu_get_estimated_gpu_memory_bytes();
    uint64_t babylon_wgpu_refresh_estimated_gpu_memory_bytes();
    uint64_t babylon_wgpu_get_canvas_texture_import_skip_count();
    // TODO(bgfx-removal): Remove this legacy alias.
    uint64_t babylon_wgpu_get_debug_texture_import_skip_count();
    void babylon_wgpu_reset_webgpu_draw_requested();
    bool babylon_wgpu_import_canvas_texture_from_native(const void* native_texture, uint32_t width, uint32_t height);
    // TODO(bgfx-removal): Remove this legacy alias.
    bool babylon_wgpu_set_debug_texture_from_native(const void* native_texture, uint32_t width, uint32_t height);

    uint64_t babylon_wgpu_native_create_buffer(uint64_t size, uint32_t usage, bool mapped_at_creation);
    bool babylon_wgpu_native_write_buffer(uint64_t buffer_id, uint64_t offset, const uint8_t* data, size_t data_len);
    bool babylon_wgpu_native_write_mapped_ranges(
        uint64_t buffer_id,
        uint64_t mapped_offset,
        uint64_t mapped_size,
        const BabylonWgpuMappedRangeWrite* ranges,
        size_t range_count);
    bool babylon_wgpu_native_read_buffer(uint64_t buffer_id, uint64_t offset, uint8_t* data, size_t data_len);
    bool babylon_wgpu_native_begin_map(uint64_t buffer_id, uint32_t mode, uint64_t offset, uint64_t size, void (*completed)(uintptr_t, bool), uintptr_t context);
    bool babylon_wgpu_native_finish_map(uint64_t buffer_id);
    bool babylon_wgpu_native_work_done(void (*completed)(uintptr_t, bool), uintptr_t context);
    void babylon_wgpu_native_unmap_buffer(uint64_t buffer_id);
    uint64_t babylon_wgpu_native_create_texture(const char* descriptor_json);
    uint64_t babylon_wgpu_native_import_metal_texture(const void* native_texture, const char* descriptor_json);
    void* babylon_wgpu_native_get_metal_device();
    // Borrowed queue owned by the active backend; native consumers must retain it.
    void* babylon_wgpu_native_get_metal_queue();
    uint64_t babylon_wgpu_native_import_vulkan_texture(uint64_t native_image, uint32_t width, uint32_t height, int64_t vk_format, const char* descriptor_json, uint64_t right_cube_image);
    bool babylon_wgpu_native_set_eye_density_map(uint64_t color, uint64_t map);
    uint64_t babylon_wgpu_native_import_openxr_data_texture(uint64_t native_image, uint32_t width, uint32_t height, int64_t vk_format, const char* descriptor_json);
    int64_t babylon_wgpu_native_openxr_vk_format(const char* webgpu_format);
    bool babylon_wgpu_native_watch_warp_images(uint64_t motion, uint64_t depth);
    bool babylon_wgpu_native_finish_warp_images(uint32_t views);
    bool babylon_wgpu_native_get_vulkan_binding(BabylonWgpuVulkanBinding* output_binding);
#ifdef __ANDROID__
    void babylon_wgpu_suspend_window_presentation();
    void babylon_wgpu_resume_window_presentation();
#endif
    uint64_t babylon_wgpu_native_create_texture_view(uint64_t texture_id, const char* descriptor_json);
    uint64_t babylon_wgpu_native_create_texture_view_v2(uint64_t texture_id, const BabylonWgpuTextureViewDesc* descriptor);
    uint64_t babylon_wgpu_native_create_sampler(const char* descriptor_json);
    uint64_t babylon_wgpu_native_create_shader_module(const char* code);
    uint64_t babylon_wgpu_native_create_bind_group_layout(const char* descriptor_json);
    uint64_t babylon_wgpu_native_create_pipeline_layout(const char* descriptor_json);
    uint64_t babylon_wgpu_native_create_bind_group(uint64_t layout, const char* label, const BabylonWgpuBindGroupEntry* entries, size_t count);
    uint64_t babylon_wgpu_native_create_render_pipeline(const char* descriptor_json);
    const void* babylon_wgpu_native_start_pipeline(const char* descriptor, bool compute, void (*completed)(uintptr_t, bool), uintptr_t context);
    const char* babylon_wgpu_native_pipeline_failure(const void* job, bool* internal);
    uint64_t babylon_wgpu_native_adopt_pipeline(const void* job);
    void babylon_wgpu_native_drop_pipeline_job(const void* job);
    uint64_t babylon_wgpu_native_render_pipeline_get_bind_group_layout(uint64_t pipeline_id, uint32_t index);
    uint64_t babylon_wgpu_native_create_compute_pipeline(const char* descriptor_json);
    uint64_t babylon_wgpu_native_compute_pipeline_get_bind_group_layout(uint64_t pipeline_id, uint32_t index);
    uint64_t babylon_wgpu_native_create_command_encoder();
    uint64_t babylon_wgpu_native_create_bundle_encoder(const char* descriptorJson);
    uint64_t babylon_wgpu_native_finish_bundle(uint64_t id, const char* label);
    uint64_t babylon_wgpu_native_execute_bundles(uint64_t pass, const uint64_t* ids, size_t count);
    uint64_t babylon_wgpu_native_command_encoder_begin_render_pass(uint64_t encoder_id, const char* descriptor_json);
    uint64_t babylon_wgpu_native_command_encoder_begin_render_pass_v2(uint64_t encoder_id, const BabylonWgpuRenderPassDesc* descriptor);
    bool babylon_wgpu_native_discard_resolved_msaa(uint64_t encoder_id, uint64_t color_id, uint64_t depth_id, uint64_t resolve_id);
    uint64_t babylon_wgpu_native_command_encoder_begin_compute_pass(uint64_t encoder_id, const char* descriptor_json);
    uint64_t babylon_wgpu_native_command_encoder_begin_compute_pass_v2(uint64_t encoder_id, const BabylonWgpuComputePassDesc* descriptor);
    bool babylon_wgpu_native_command_encoder_copy_buffer_to_buffer(
        uint64_t encoder_id,
        uint64_t source_id,
        uint64_t source_offset,
        uint64_t destination_id,
        uint64_t destination_offset,
        uint64_t size);
    bool babylon_wgpu_native_command_encoder_copy_buffer_to_texture(
        uint64_t encoder_id,
        const char* source_json,
        const char* destination_json,
        const char* size_json);
    bool babylon_wgpu_native_command_encoder_copy_texture_to_buffer(
        uint64_t encoder_id,
        const char* source_json,
        const char* destination_json,
        const char* size_json);
    bool babylon_wgpu_native_command_encoder_copy_texture_to_texture(
        uint64_t encoder_id,
        const char* source_json,
        const char* destination_json,
        const char* size_json);
    bool babylon_wgpu_native_command_encoder_clear_buffer(
        uint64_t encoder_id,
        uint64_t buffer_id,
        uint64_t offset,
        uint64_t size);
    uint64_t babylon_wgpu_native_command_encoder_finish(uint64_t encoder_id);
    bool babylon_wgpu_native_render_pass_set_pipeline(uint64_t pass_id, uint64_t pipeline_id);
    bool babylon_wgpu_native_render_pass_set_bind_group(
        uint64_t pass_id,
        uint32_t index,
        uint64_t bind_group_id,
        const uint32_t* dynamic_offsets,
        size_t dynamic_offset_count);
    bool babylon_wgpu_native_render_pass_set_vertex_buffer(
        uint64_t pass_id,
        uint32_t slot,
        uint64_t buffer_id,
        uint64_t offset,
        uint64_t size);
    bool babylon_wgpu_native_render_pass_set_index_buffer(
        uint64_t pass_id,
        uint64_t buffer_id,
        const char* format,
        uint64_t offset,
        uint64_t size);
    bool babylon_wgpu_native_render_pass_set_viewport(
        uint64_t pass_id,
        float x,
        float y,
        float width,
        float height,
        float min_depth,
        float max_depth);
    bool babylon_wgpu_native_render_pass_set_scissor_rect(
        uint64_t pass_id,
        uint32_t x,
        uint32_t y,
        uint32_t width,
        uint32_t height);
    bool babylon_wgpu_native_render_pass_set_blend_constant(
        uint64_t pass_id,
        double r,
        double g,
        double b,
        double a);
    bool babylon_wgpu_native_render_pass_set_stencil_reference(uint64_t pass_id, uint32_t reference);
    bool babylon_wgpu_native_render_pass_draw(
        uint64_t pass_id,
        uint32_t vertex_count,
        uint32_t instance_count,
        uint32_t first_vertex,
        uint32_t first_instance);
    bool babylon_wgpu_native_render_pass_draw_indexed(
        uint64_t pass_id,
        uint32_t index_count,
        uint32_t instance_count,
        uint32_t first_index,
        int32_t base_vertex,
        uint32_t first_instance);
    bool babylon_wgpu_native_render_pass_draw_indirect(
        uint64_t pass_id,
        uint64_t buffer_id,
        uint64_t offset);
    bool babylon_wgpu_native_render_pass_draw_indexed_indirect(
        uint64_t pass_id,
        uint64_t buffer_id,
        uint64_t offset);
    bool babylon_wgpu_native_render_pass_multi_draw_indirect(
        uint64_t pass_id,
        uint64_t buffer_id,
        uint64_t offset,
        uint32_t count);
    bool babylon_wgpu_native_render_pass_multi_draw_indexed_indirect(
        uint64_t pass_id,
        uint64_t buffer_id,
        uint64_t offset,
        uint32_t count);
    bool babylon_wgpu_native_render_pass_record_commands(
        uint64_t pass_id,
        const uint32_t* commands,
        size_t command_word_count);
    bool babylon_wgpu_native_render_pass_end(uint64_t pass_id);
    bool babylon_wgpu_native_compute_pass_set_pipeline(uint64_t pass_id, uint64_t pipeline_id);
    bool babylon_wgpu_native_compute_pass_set_bind_group(
        uint64_t pass_id,
        uint32_t index,
        uint64_t bind_group_id,
        const uint32_t* dynamic_offsets,
        size_t dynamic_offset_count);
    bool babylon_wgpu_native_compute_pass_dispatch_workgroups(
        uint64_t pass_id,
        uint32_t x,
        uint32_t y,
        uint32_t z);
    bool babylon_wgpu_native_compute_pass_dispatch_workgroups_indirect(
        uint64_t pass_id,
        uint64_t buffer_id,
        uint64_t offset);
    bool babylon_wgpu_native_compute_pass_end(uint64_t pass_id);
    bool babylon_wgpu_native_queue_submit(const uint64_t* command_buffer_ids, size_t command_buffer_count);
    bool babylon_wgpu_native_maintain();
    void babylon_wgpu_native_set_pre_submit_hook(void (*hook)());
    bool babylon_wgpu_native_queue_wait_submitted_work();
    enum BabylonWgpuOpenXrReleaseWaitMode : uint32_t
    {
        BabylonWgpuOpenXrReleaseWaitNone = 0,
        BabylonWgpuOpenXrReleaseWaitCurrent = 1,
        BabylonWgpuOpenXrReleaseWaitAdaptivePaced = 2,
        BabylonWgpuOpenXrReleaseWaitPreWaitFrame = 3,
    };

    bool babylon_wgpu_native_wait_previous_openxr_frame();
    bool babylon_wgpu_native_prepare_openxr_textures_for_release(const uint64_t* texture_ids, size_t count);
    bool babylon_wgpu_native_finish_openxr_images(
        const uint64_t* texture_ids,
        size_t count,
        uint32_t waitMode,
        bool emitReleaseBarrier);
    bool babylon_wgpu_native_queue_write_texture(
        const char* destination_json,
        const uint8_t* data,
        size_t data_len,
        const char* layout_json,
        const char* size_json);
    bool babylon_wgpu_native_queue_copy_external_image_to_texture(
        const void* native_texture,
        uint32_t source_width,
        uint32_t source_height,
        uint32_t source_origin_x,
        uint32_t source_origin_y,
        uint32_t flip_y,
        const char* destination_json,
        const char* size_json);
    bool babylon_wgpu_native_queue_copy_external_image_rgba_to_texture(
        const uint8_t* rgba,
        size_t rgba_len,
        uint32_t source_width,
        uint32_t source_height,
        uint32_t source_origin_x,
        uint32_t source_origin_y,
        uint32_t flip_y,
        const char* destination_json,
        const char* size_json);
    uint64_t babylon_wgpu_native_canvas_get_current_texture(
        uint64_t canvas_id,
        uint32_t width,
        uint32_t height,
        const char* format,
        uint32_t usage);
    bool babylon_wgpu_native_canvas_destroy(uint64_t canvas_id);
    bool babylon_wgpu_native_test_read_texture_pixel(
        uint64_t texture_id,
        uint32_t x,
        uint32_t y,
        uint8_t* out_rgba,
        size_t out_rgba_len);
    uint64_t babylon_wgpu_native_get_external_image_upload_borrowed_count();
    uint64_t babylon_wgpu_native_get_external_image_upload_borrowed_bytes();
    uint64_t babylon_wgpu_native_get_external_image_upload_owned_count();
    uint64_t babylon_wgpu_native_get_canvas_snapshot_count(bool cpu);
    uint64_t babylon_wgpu_native_get_external_image_upload_owned_bytes();
    void babylon_wgpu_native_reset_external_image_upload_stats();
    bool babylon_wgpu_native_destroy_resource(uint32_t kind, uint64_t resource_id);
}
