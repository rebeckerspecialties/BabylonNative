// Threading contract: The `BackendContext` returned by `babylon_wgpu_create` is
// exclusively owned by a single C++ thread (the render/JS thread). The C++ side
// must never call `babylon_wgpu_render`, `babylon_wgpu_resize`, or
// `babylon_wgpu_destroy` concurrently. Global state (atomics and mutexes) is
// safe for concurrent access from any thread.

#[cfg(feature = "wgpu-native-rlib")]
#[allow(unused_extern_crates)]
extern crate wgpu_native;

mod error_bridge;
mod pipeline_compiler;
mod presentation_damage;
#[cfg(target_os = "android")]
mod xr_eye_resolve;
#[cfg(target_os = "android")]
mod xr_depth_clear;
#[cfg(target_os = "android")]
mod xr_eye_timing;
#[cfg(any(target_os = "android", test))]
mod xr_eye_sample;
#[cfg(any(target_os = "android", test))]
mod xr_direct_depth_clear;
#[cfg(any(target_os = "android", test))]
mod xr_warp_writes;
mod canvas_snapshot;
#[cfg(any(target_os = "android", test))]
mod vulkan_instance_retry;
mod presentation_retirement;

use std::any::Any;
#[cfg(target_os = "android")]
use std::ffi::CString;
use std::ffi::{c_char, c_void, CStr};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

static WEBGPU_DRAW_ENABLED: AtomicBool = AtomicBool::new(false);
/// Set by the wgpu device-lost callback for any reason other than an explicit destroy; cleared
/// when a new device is bootstrapped. Backs `Device::IsDeviceLost` on the WebGPU backend.
static DEVICE_LOST: AtomicBool = AtomicBool::new(false);
static RENDER_FRAME_COUNTER: AtomicU64 = AtomicU64::new(0);
static UPSTREAM_WGPU_NATIVE_VERSION: AtomicU32 = AtomicU32::new(0);
static ESTIMATED_GPU_MEMORY_BYTES: AtomicU64 = AtomicU64::new(0);
static EXTERNAL_IMAGE_UPLOAD_BORROWED_COUNT: AtomicU64 = AtomicU64::new(0);
static EXTERNAL_IMAGE_UPLOAD_BORROWED_BYTES: AtomicU64 = AtomicU64::new(0);
static EXTERNAL_IMAGE_UPLOAD_OWNED_COUNT: AtomicU64 = AtomicU64::new(0);
static CANVAS_GPU_SNAPSHOTS: AtomicU64 = AtomicU64::new(0);
static CANVAS_CPU_SNAPSHOTS: AtomicU64 = AtomicU64::new(0);
static EXTERNAL_IMAGE_UPLOAD_OWNED_BYTES: AtomicU64 = AtomicU64::new(0);
static ACTIVE_CONTEXT: AtomicPtr<BackendContext> = AtomicPtr::new(ptr::null_mut());

// The host presents on the display thread; NativeWgpu can resize or replace the
// same canvas texture on the JS thread. An atomic pointer publishes the context,
// but does not protect a borrow of its contents or a lookup racing destruction.
static CONTEXT_ACCESS: Mutex<()> = Mutex::new(());

fn lock_context() -> std::sync::MutexGuard<'static, ()> {
    CONTEXT_ACCESS.lock().unwrap_or_else(|e| e.into_inner())
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_has_active_context() -> bool {
    !ACTIVE_CONTEXT.load(Ordering::Acquire).is_null()
}
type RendererDeviceQueue = (wgpu::Device, wgpu::Queue);
struct RendererGpu {
    device_queue: RendererDeviceQueue,
    compute_cache: Mutex<upstream_wgpu_native::ComputeCache>,
}
// Canvas may be created on another JS thread. Publish handles, not the mutable context.
static RENDERER_DEVICE: Mutex<std::sync::Weak<RendererGpu>> = Mutex::new(std::sync::Weak::new());

fn active_renderer() -> Result<std::sync::Arc<RendererGpu>, String> {
    RENDERER_DEVICE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .upgrade()
        .ok_or_else(|| "GraphicsWgpu renderer is not initialized".to_owned())
}
#[cfg(target_os = "android")]
static WINDOW_PRESENTATION_LEASES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn babylon_wgpu_suspend_window_presentation() {
    WINDOW_PRESENTATION_LEASES.fetch_add(1, Ordering::AcqRel);
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn babylon_wgpu_resume_window_presentation() {
    WINDOW_PRESENTATION_LEASES.fetch_sub(1, Ordering::AcqRel);
}

fn window_presentation_suspended() -> bool {
    #[cfg(target_os = "android")]
    { WINDOW_PRESENTATION_LEASES.load(Ordering::Acquire) != 0 }
    #[cfg(not(target_os = "android"))]
    { false }
}
static LAST_ERROR: OnceLock<Mutex<String>> = OnceLock::new();

/// Ids of the NativeXR depth attachment textures and their views. Render-pass
/// parsing uses them to report the load/store operations Babylon.js actually
/// issues on that attachment, which decides whether it can be transient
/// (memoryless): wgpu only allows a transient attachment to be cleared and
/// discarded.
fn xr_depth_textures() -> &'static Mutex<std::collections::HashSet<u64>> {
    static IDS: OnceLock<Mutex<std::collections::HashSet<u64>>> = OnceLock::new();
    IDS.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn xr_depth_views() -> &'static Mutex<std::collections::HashSet<u64>> {
    static IDS: OnceLock<Mutex<std::collections::HashSet<u64>>> = OnceLock::new();
    IDS.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn xr_depth_ops_seen() -> &'static Mutex<std::collections::HashSet<String>> {
    static SEEN: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    SEEN.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn describe_ops<T>(ops: &Option<wgpu::Operations<T>>) -> String {
    match ops {
        None => "none".to_owned(),
        Some(ops) => {
            let load = match ops.load {
                wgpu::LoadOp::Clear(_) => "clear",
                wgpu::LoadOp::Load => "load",
                wgpu::LoadOp::DontCare(_) => "dont-care",
            };
            let store = match ops.store {
                wgpu::StoreOp::Store => "store",
                wgpu::StoreOp::Discard => "discard",
            };
            format!("{load}/{store}")
        }
    }
}

fn webgpu_memory_trace_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("BABYLON_NATIVE_WEBGPU_MEMORY_TRACE").is_some())
}

fn bytes_to_mib(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

fn estimated_gpu_memory_bytes() -> u64 {
    ESTIMATED_GPU_MEMORY_BYTES.load(Ordering::Relaxed)
}

fn set_estimated_gpu_memory_bytes(bytes: u64) {
    ESTIMATED_GPU_MEMORY_BYTES.store(bytes, Ordering::Relaxed);
}

fn add_estimated_gpu_memory_bytes(bytes: u64) {
    if bytes != 0 {
        let _ = ESTIMATED_GPU_MEMORY_BYTES.fetch_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |current| Some(current.saturating_add(bytes)),
        );
    }
}

fn subtract_estimated_gpu_memory_bytes(bytes: u64) {
    if bytes != 0 {
        let _ = ESTIMATED_GPU_MEMORY_BYTES.fetch_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |current| Some(current.saturating_sub(bytes)),
        );
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct BabylonWgpuConfig {
    pub width: u32,
    pub height: u32,
    pub surface_layer: *mut c_void,
    pub prefer_low_power: u8,
    pub enable_validation: u8,
    pub hdr10: u8,
    pub _reserved1: u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct BabylonWgpuInfo {
    pub backend: u32,
    pub vendor_id: u32,
    pub device_id: u32,
    pub adapter_name: [c_char; 128],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct BabylonWgpuFeatureInfo {
    pub shader_f16: u32,
    pub indirect_first_instance: u32,
    pub float32_filterable: u32,
    pub bgra8unorm_storage: u32,
    pub texture_compression_bc: u32,
    pub texture_compression_bc_sliced_3d: u32,
    pub texture_compression_etc2: u32,
    pub texture_compression_astc: u32,
    pub texture_compression_astc_sliced_3d: u32,
    pub subgroup: u32,
    pub subgroup_barrier: u32,
    pub multi_draw_indirect_count: u32,
    pub min_subgroup_size: u32,
    pub max_subgroup_size: u32,
    pub timestamp_query: u32,
    pub xr_stereo_multiview: u32,
    pub multisample_array: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct BabylonWgpuMappedRangeWrite {
    pub offset: u64,
    pub data: *const u8,
    pub data_len: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct BabylonWgpuVulkanBinding {
    pub instance: u64,
    pub physical_device: u64,
    pub device: u64,
    pub queue: u64,
    pub api_version: u32,
    pub queue_family_index: u32,
    pub queue_index: u32,
    pub max_texture_dimension_2d: u32,
    pub fragment_density_map: u32,
}

struct BackendContext {
    shared_gpu: std::sync::Arc<RendererGpu>,
    backend: upstream_wgpu_native::InteropBackendContext,
    info: BabylonWgpuInfo,
    feature_info: BabylonWgpuFeatureInfo,
    screenshot_requested: bool,
    screenshot_rgba: Vec<u8>,
    screenshot_width: u32,
    screenshot_height: u32,
}

impl BackendContext {
    fn publish_estimated_gpu_memory_bytes(&self) {
        set_estimated_gpu_memory_bytes(self.backend.estimated_gpu_memory_bytes());
    }

    fn install_debug_texture(
        &mut self,
        upload: &upstream_wgpu_native::DebugTextureUploadData,
    ) -> bool {
        self.backend
            .install_debug_texture(upload.width, upload.height, &upload.rgba)
    }

    fn apply_pending_debug_texture(&mut self) {
        if let Some(upload) = upstream_wgpu_native::take_pending_debug_texture_upload() {
            let applied = self.install_debug_texture(&upload);
            if !applied {
                set_last_error("Failed to install native debug texture upload.");
            } else {
                // A successful texture import confirms JS -> native interop traffic.
                // Keep presentation enabled even when JS-side draw markers are delayed.
                WEBGPU_DRAW_ENABLED.store(true, Ordering::Release);
            }
            self.publish_estimated_gpu_memory_bytes();
            upstream_wgpu_native::recycle_debug_texture_upload(upload);
        }
    }

    fn resize(&mut self, width: u32, height: u32) {
        self.backend.resize(width, height);
        self.publish_estimated_gpu_memory_bytes();
    }

    fn render(&mut self) {
        RENDER_FRAME_COUNTER.fetch_add(1, Ordering::Relaxed);
        self.apply_pending_debug_texture();
        let draw_enabled = WEBGPU_DRAW_ENABLED.load(Ordering::Acquire);
        let screenshot_requested = self.screenshot_requested;
        self.screenshot_requested = false;
        if screenshot_requested {
            self.screenshot_rgba.clear();
            self.screenshot_width = 0;
            self.screenshot_height = 0;
        }

        match self.backend.render(draw_enabled, screenshot_requested) {
            Ok(Some(screenshot)) => {
                self.screenshot_width = screenshot.width;
                self.screenshot_height = screenshot.height;
                self.screenshot_rgba = screenshot.rgba;
            }
            Ok(None) => {}
            Err(error) => {
                log_backend_error(&format!("Render submission failed: {error}"));
            }
        }

        self.publish_estimated_gpu_memory_bytes();
        if webgpu_memory_trace_enabled() {
            let frame = RENDER_FRAME_COUNTER.load(Ordering::Relaxed);
            let estimated = ESTIMATED_GPU_MEMORY_BYTES.load(Ordering::Relaxed);
            if frame <= 5 || screenshot_requested {
                eprintln!(
                    "NativeWebGPU memory render frame={} liveEstimated={} ({:.1} MiB) screenshotRequested={} screenshot={}x{} screenshotBytes={}",
                    frame,
                    estimated,
                    bytes_to_mib(estimated),
                    screenshot_requested,
                    self.screenshot_width,
                    self.screenshot_height,
                    self.screenshot_rgba.len()
                );
            }
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_mark_webgpu_draw_requested() {
    WEBGPU_DRAW_ENABLED.store(true, Ordering::Release);
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_is_device_lost() -> bool {
    DEVICE_LOST.load(Ordering::Acquire)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_is_webgpu_draw_enabled() -> bool {
    WEBGPU_DRAW_ENABLED.load(Ordering::Acquire)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_render_frame_count() -> u64 {
    RENDER_FRAME_COUNTER.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_debug_texture_hash() -> u64 {
    upstream_wgpu_native::debug_texture_import_stats().hash
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_canvas_texture_hash() -> u64 {
    babylon_wgpu_get_debug_texture_hash()
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_debug_texture_width() -> u32 {
    upstream_wgpu_native::debug_texture_import_stats().width
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_canvas_texture_width() -> u32 {
    babylon_wgpu_get_debug_texture_width()
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_debug_texture_height() -> u32 {
    upstream_wgpu_native::debug_texture_import_stats().height
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_canvas_texture_height() -> u32 {
    babylon_wgpu_get_debug_texture_height()
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_estimated_gpu_memory_bytes() -> u64 {
    estimated_gpu_memory_bytes()
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_refresh_estimated_gpu_memory_bytes() -> u64 {
    estimated_gpu_memory_bytes()
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_debug_texture_import_skip_count() -> u64 {
    upstream_wgpu_native::debug_texture_import_stats().import_skip_count
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_canvas_texture_import_skip_count() -> u64 {
    babylon_wgpu_get_debug_texture_import_skip_count()
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_reset_webgpu_draw_requested() {
    WEBGPU_DRAW_ENABLED.store(false, Ordering::Release);
}

fn read_config_or_default(config: *const BabylonWgpuConfig) -> BabylonWgpuConfig {
    let config_ptr = config.cast::<c_void>();
    opaque_ptr_as_ref::<BabylonWgpuConfig>(config_ptr)
        .copied()
        .unwrap_or_else(default_config)
}

fn opaque_ptr_as_ref<'a, T>(opaque_ptr: *const c_void) -> Option<&'a T> {
    if opaque_ptr.is_null() {
        return None;
    }

    debug_assert!(
        opaque_ptr.align_offset(std::mem::align_of::<T>()) == 0,
        "opaque_ptr_as_ref: pointer is not properly aligned for {}",
        std::any::type_name::<T>()
    );

    // SAFETY: The caller guarantees `opaque_ptr` points to a valid `T` for the
    // duration of the borrow.
    unsafe { (opaque_ptr as *const T).as_ref() }
}

fn clear_debug_texture_uploads() {
    upstream_wgpu_native::clear_debug_texture_import_state();
}

fn import_canvas_texture_from_native(
    native_texture: *const c_void,
    width: u32,
    height: u32,
) -> bool {
    if native_texture.is_null() {
        return false;
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        upstream_wgpu_native::set_debug_texture_from_native(native_texture, width, height)
    }));
    match result {
        Ok(Ok(_stats)) => {
            // Treat native texture import as an active WebGPU draw-path signal.
            WEBGPU_DRAW_ENABLED.store(true, Ordering::Release);
            true
        }
        Ok(Err(error)) => {
            set_last_error(&format!("Failed to import native debug texture: {error}"));
            false
        }
        Err(_) => {
            set_last_error("Native debug texture import panicked.");
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_import_canvas_texture_from_native(
    native_texture: *const c_void,
    width: u32,
    height: u32,
) -> bool {
    import_canvas_texture_from_native(native_texture, width, height)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_set_debug_texture_from_native(
    native_texture: *const c_void,
    width: u32,
    height: u32,
) -> bool {
    // Back-compat alias retained for migration scripts and tests.
    import_canvas_texture_from_native(native_texture, width, height)
}

fn fill_adapter_name(name: &str) -> [c_char; 128] {
    let mut output = [0 as c_char; 128];
    let bytes = name.as_bytes();
    let max_count = output.len().saturating_sub(1);
    let copy_count = bytes.len().min(max_count);

    for (dst, src) in output.iter_mut().zip(bytes.iter()).take(copy_count) {
        *dst = *src as c_char;
    }

    output
}

fn format_upstream_wgpu_native_version(version: u32) -> Option<String> {
    if version == 0 {
        return None;
    }

    let major = (version >> 24) & 0xFF;
    let minor = (version >> 16) & 0xFF;
    let patch = (version >> 8) & 0xFF;
    let build = version & 0xFF;

    let formatted = if build != 0 {
        format!("{major}.{minor}.{patch}.{build}")
    } else if patch != 0 {
        format!("{major}.{minor}.{patch}")
    } else {
        format!("{major}.{minor}")
    };

    Some(formatted)
}

fn decorated_adapter_name(name: &str) -> String {
    let upstream_version = UPSTREAM_WGPU_NATIVE_VERSION.load(Ordering::Relaxed);
    if let Some(version_text) = format_upstream_wgpu_native_version(upstream_version) {
        return format!("{name} (wgpu-native {version_text})");
    }

    name.to_owned()
}

#[cfg(target_os = "android")]
fn log_backend_error(message: &str) {
    unsafe extern "C" {
        fn __android_log_write(prio: i32, tag: *const c_char, text: *const c_char) -> i32;
    }

    const ANDROID_LOG_ERROR: i32 = 6;
    if let (Ok(tag), Ok(text)) = (CString::new("BabylonNative"), CString::new(message)) {
        // SAFETY: Strings are NUL-terminated and valid for the call duration.
        unsafe {
            let _ = __android_log_write(ANDROID_LOG_ERROR, tag.as_ptr(), text.as_ptr());
        }
    }
}

#[cfg(not(target_os = "android"))]
fn log_backend_error(_message: &str) {}

#[cfg(target_os = "android")]
fn log_backend_info(message: &str) {
    unsafe extern "C" {
        fn __android_log_write(prio: i32, tag: *const c_char, text: *const c_char) -> i32;
    }

    const ANDROID_LOG_INFO: i32 = 4;
    if let (Ok(tag), Ok(text)) = (CString::new("BabylonNative"), CString::new(message)) {
        // SAFETY: Strings are NUL-terminated and valid for the call duration.
        unsafe {
            let _ = __android_log_write(ANDROID_LOG_INFO, tag.as_ptr(), text.as_ptr());
        }
    }
}

#[cfg(not(target_os = "android"))]
fn log_backend_info(_message: &str) {}

fn set_last_error(message: &str) {
    let storage = LAST_ERROR.get_or_init(|| Mutex::new(String::new()));
    let mut value = match storage.lock() {
        Ok(lock) => lock,
        Err(poisoned) => poisoned.into_inner(),
    };
    value.clear();
    value.push_str(message);

    log_backend_error(message);
}

fn clear_last_error() {
    let storage = LAST_ERROR.get_or_init(|| Mutex::new(String::new()));
    let mut value = match storage.lock() {
        Ok(lock) => lock,
        Err(poisoned) => poisoned.into_inner(),
    };
    value.clear();
}

fn panic_payload_to_string(payload: &(dyn Any + Send)) -> String {
    if let Some(message) = payload.downcast_ref::<&str>() {
        return (*message).to_owned();
    }
    if let Some(message) = payload.downcast_ref::<String>() {
        return message.clone();
    }

    "non-string panic payload".to_owned()
}

fn copy_last_error(output: *mut c_char, output_len: usize) -> bool {
    if output.is_null() || output_len == 0 {
        return false;
    }

    let storage = LAST_ERROR.get_or_init(|| Mutex::new(String::new()));
    let message = match storage.lock() {
        Ok(value) if !value.is_empty() => value,
        Err(poisoned) => {
            let value = poisoned.into_inner();
            if value.is_empty() {
                return false;
            }
            value
        }
        _ => return false,
    };

    let bytes = message.as_bytes();
    let max_copy = output_len.saturating_sub(1);
    let copy_len = bytes.len().min(max_copy);

    // SAFETY: Caller provides a valid writable output buffer with `output_len`
    // bytes by C ABI contract.
    let output_slice = unsafe { std::slice::from_raw_parts_mut(output.cast::<u8>(), output_len) };
    output_slice[..copy_len].copy_from_slice(&bytes[..copy_len]);
    output_slice[copy_len] = 0;

    true
}

fn create_context(config: BabylonWgpuConfig) -> Result<Box<BackendContext>, String> {
    let backend = upstream_wgpu_native::InteropBackendContext::create(
        upstream_wgpu_native::LocalBootstrapConfig {
            width: config.width.max(1),
            height: config.height.max(1),
            surface_layer: config.surface_layer,
            prefer_low_power: config.prefer_low_power != 0,
            hdr10: config.hdr10 != 0,
        },
    )?;

    if backend.used_fallback_adapter() {
        log_backend_error(
            "No hardware Vulkan adapter found; continuing with fallback Vulkan adapter.",
        );
    }
    let adapter_info = backend.resolved_adapter_info();

    let context_info = BabylonWgpuInfo {
        backend: adapter_info.backend,
        vendor_id: adapter_info.vendor_id,
        device_id: adapter_info.device_id,
        adapter_name: fill_adapter_name(
            decorated_adapter_name(adapter_info.adapter_name.as_str()).as_str(),
        ),
    };
    let feature_info = adapter_info.feature_info;

    let context = BackendContext {
        shared_gpu: std::sync::Arc::new(RendererGpu {
            device_queue: backend.device_queue(),
            compute_cache: Mutex::default(),
        }),
        backend,
        info: context_info,
        feature_info,
        screenshot_requested: false,
        screenshot_rgba: Vec::new(),
        screenshot_width: 0,
        screenshot_height: 0,
    };

    context.publish_estimated_gpu_memory_bytes();
    Ok(Box::new(context))
}

fn dispatch_compute_global(shader_source: &str, entry_point: &str, x: u32, y: u32, z: u32) -> bool {
    if let Err(error) =
        upstream_wgpu_native::dispatch_compute_global(shader_source, entry_point, x, y, z)
    {
        log_backend_error(&format!(
            "upstream wgpu-native compute dispatch failed: {error}"
        ));
        return false;
    }

    true
}

fn read_c_string<'a>(value: *const c_char, label: &str) -> Result<&'a str, String> {
    if value.is_null() {
        return Err(format!("{label} pointer was null"));
    }

    unsafe { CStr::from_ptr(value) }
        .to_str()
        .map_err(|_| format!("{label} was not valid UTF-8"))
}

fn read_optional_c_string<'a>(value: *const c_char) -> Result<&'a str, String> {
    if value.is_null() {
        return Ok("");
    }

    unsafe { CStr::from_ptr(value) }
        .to_str()
        .map_err(|_| "optional string argument was not valid UTF-8".to_string())
}

fn run_with_active_backend<T, F>(operation: &str, fallback: T, f: F) -> T
where
    F: FnOnce(&mut upstream_wgpu_native::InteropBackendContext) -> Result<T, String>,
{
    access_active_backend(operation, fallback, true, f)
}

fn access_active_backend<T, F>(operation: &str, fallback: T, report_to_device: bool, f: F) -> T
where
    F: FnOnce(&mut upstream_wgpu_native::InteropBackendContext) -> Result<T, String>,
{
    // Lost logical JS devices must not issue work on the shared physical renderer.
    if !error_bridge::active() && !operation.starts_with("GPUObject.") {
        return fallback;
    }
    let error_serial = error_bridge::serial();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = lock_context();
        let context = ACTIVE_CONTEXT.load(Ordering::Acquire);
        if context.is_null() {
            return Err(format!(
                "{operation} called before WGPU backend initialization"
            ));
        }
        let context_ref = unsafe { &mut *context };
        let value = f(&mut context_ref.backend)?;
        Ok(value)
    }));

    match result {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => {
            set_last_error(&error);
            if report_to_device && error_bridge::serial() == error_serial {
                error_bridge::record(1, error);
            }
            fallback
        }
        Err(payload) => {
            let error = format!(
                    "{operation} panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                );
            set_last_error(&error);
            if report_to_device { error_bridge::record(3, error); }
            fallback
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_buffer(
    size: u64,
    usage: u32,
    mapped_at_creation: bool,
) -> u64 {
    run_with_active_backend("GPUDevice.createBuffer", 0, |backend| {
        backend.create_buffer(size, usage, mapped_at_creation)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_invalidate_resource(kind: u32, id: u64) {
    run_with_active_backend("GPUObject.invalidate", (), |backend| {
        backend.invalidate_resource(kind, id);
        Ok(())
    });
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_write_buffer(
    buffer_id: u64,
    offset: u64,
    data: *const u8,
    data_len: usize,
) -> bool {
    run_with_active_backend("GPUQueue.writeBuffer", false, |backend| {
        let bytes = if data_len == 0 {
            &[]
        } else {
            if data.is_null() {
                return Err("GPUQueue.writeBuffer data pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(data, data_len) }
        };
        backend.write_buffer(buffer_id, offset, bytes)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_write_mapped_ranges(
    buffer_id: u64,
    mapped_offset: u64,
    mapped_size: u64,
    ranges: *const BabylonWgpuMappedRangeWrite,
    range_count: usize,
) -> bool {
    run_with_active_backend("GPUBuffer.unmap", false, |backend| {
        let ranges = if range_count == 0 {
            &[]
        } else {
            if ranges.is_null() {
                return Err("GPUBuffer.unmap mapped range list was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(ranges, range_count) }
        };

        for range in ranges {
            if range.data_len > 0 && range.data.is_null() {
                return Err("GPUBuffer.unmap mapped range data pointer was null".to_string());
            }
        }

        backend.write_mapped_ranges(buffer_id, mapped_offset, mapped_size, ranges)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_begin_map(buffer_id: u64, mode: u32, offset: u64, size: u64, completed: extern "C" fn(usize, bool), context: usize) -> bool {
    run_with_active_backend("GPUBuffer.mapAsync", false, |backend| {
        backend.begin_map(buffer_id, mode, offset, size, completed, context)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_finish_map(buffer_id: u64) -> bool {
    run_with_active_backend("GPUBuffer.mapAsync", false, |backend| {
        backend.finish_map(buffer_id)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_work_done(completed: extern "C" fn(usize, bool), context: usize) -> bool {
    run_with_active_backend("GPUQueue.onSubmittedWorkDone", false, |backend| {
        backend.notify_work_done(completed, context)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_unmap_buffer(buffer_id: u64) {
    run_with_active_backend("GPUObject.unmap", (), |backend| {
        backend.unmap_buffer(buffer_id);
        Ok(())
    });
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_read_buffer(
    buffer_id: u64,
    offset: u64,
    data: *mut u8,
    data_len: usize,
) -> bool {
    run_with_active_backend("GPUBuffer.getMappedRange", false, |backend| {
        let output = if data_len == 0 {
            &mut []
        } else {
            if data.is_null() {
                return Err("GPUBuffer.getMappedRange output pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts_mut(data, data_len) }
        };
        backend.read_buffer(buffer_id, offset, output)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_texture(descriptor_json: *const c_char) -> u64 {
    run_with_active_backend("GPUDevice.createTexture", 0, |backend| {
        backend.create_texture(read_c_string(descriptor_json, "GPUTextureDescriptor")?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_import_metal_texture(
    native_texture: *const c_void,
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("NativeWebGPU.importMetalTexture", 0, |backend| {
        backend.import_metal_texture(
            native_texture,
            read_c_string(descriptor_json, "GPUTextureDescriptor")?,
        )
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_metal_device() -> *mut c_void {
    run_with_active_backend("NativeWebGPU.getMetalDevice", ptr::null_mut(), |backend| {
        backend.get_metal_device()
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_metal_queue() -> *mut c_void {
    run_with_active_backend("NativeWebGPU.getMetalQueue", ptr::null_mut(), |backend| {
        backend.get_metal_queue()
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_import_vulkan_texture(
    native_image: u64,
    width: u32,
    height: u32,
    vk_format: i64,
    descriptor_json: *const c_char,
    right_cube_image: u64,
) -> u64 {
    run_with_active_backend("NativeWebGPU.importVulkanTexture", 0, |backend| {
        backend.import_vulkan_texture(
            native_image,
            width, height, vk_format,
            read_c_string(descriptor_json, "GPUTextureDescriptor")?,
            false, right_cube_image,
        )
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_openxr_vk_format(webgpu_format: *const c_char) -> i64 {
    run_with_active_backend("NativeWebGPU.openXRTextureFormat", 0, |backend| {
        backend.openxr_vk_format(read_c_string(webgpu_format, "WebGPU texture format")?)
    })
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn babylon_wgpu_native_set_eye_density_map(color: u64, map: u64) -> bool {
    run_with_active_backend("NativeWebGPU.setEyeDensityMap", false, |backend| backend.set_eye_density_map(color, map))
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn babylon_wgpu_native_watch_warp_images(motion: u64, depth: u64) -> bool {
    run_with_active_backend("NativeWebGPU.watchWarpImages", false, |backend| {
        backend.warp_writes = Some(xr_warp_writes::Writes::new(motion, depth));
        Ok(true)
    })
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn babylon_wgpu_native_finish_warp_images(views: u32) -> bool {
    run_with_active_backend("NativeWebGPU.finishWarpImages", false, |backend| {
        Ok(backend.warp_writes.take().is_some_and(|writes| writes.complete(views)))
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_import_openxr_data_texture(
    native_image: u64, width: u32, height: u32, vk_format: i64, descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("NativeWebGPU.importOpenXRDataTexture", 0, |backend| {
        backend.import_vulkan_texture(native_image, width, height, vk_format,
            read_c_string(descriptor_json, "GPUTextureDescriptor")?, true, 0)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_vulkan_binding(
    output_binding: *mut BabylonWgpuVulkanBinding,
) -> bool {
    run_with_active_backend("NativeWebGPU.getVulkanBinding", false, |backend| {
        if output_binding.is_null() {
            return Err("Vulkan binding output pointer was null".to_string());
        }
        let binding = backend.get_vulkan_binding()?;
        unsafe {
            *output_binding = binding;
        }
        Ok(true)
    })
}

#[repr(C, align(64))]
pub struct BabylonWgpuTextureViewDesc {
    label: *const c_char,
    format: *const c_char,
    dimension: u32,
    aspect: u32,
    base_mip_level: u32,
    mip_level_count: u32,
    base_array_layer: u32,
    array_layer_count: u32,
}

#[repr(C, align(64))]
pub struct BabylonWgpuColorAttachmentDesc {
    view_id: u64,
    resolve_target_id: u64,
    clear_r: f64,
    clear_g: f64,
    clear_b: f64,
    clear_a: f64,
    load_op: u32,
    store_op: u32,
    depth_slice: u32,
    has_depth_slice: u32,
}

#[repr(C, align(64))]
pub struct BabylonWgpuDepthStencilAttachmentDesc {
    view_id: u64,
    depth_clear_value: f32,
    depth_load_op: u32,
    depth_store_op: u32,
    stencil_clear_value: u32,
    stencil_load_op: u32,
    stencil_store_op: u32,
    depth_read_only: u32,
    stencil_read_only: u32,
}

#[repr(C, align(64))]
pub struct BabylonWgpuRenderPassDesc {
    label: *const c_char,
    color_attachments: *const BabylonWgpuColorAttachmentDesc,
    depth_stencil_attachment: *const BabylonWgpuDepthStencilAttachmentDesc,
    timestamp_query_set_id: u64,
    color_attachment_count: u32,
    view_count: u32,
    multiview_mask: u32,
    timestamp_beginning_index: u32,
    timestamp_end_index: u32,
}

#[repr(C, align(64))]
pub struct BabylonWgpuComputePassDesc {
    label: *const c_char,
    timestamp_query_set_id: u64,
    timestamp_beginning_index: u32,
    timestamp_end_index: u32,
}

const _: () = assert!(std::mem::size_of::<BabylonWgpuTextureViewDesc>() == 64);
const _: () = assert!(std::mem::size_of::<BabylonWgpuColorAttachmentDesc>() == 64);
const _: () = assert!(std::mem::size_of::<BabylonWgpuDepthStencilAttachmentDesc>() == 64);
const _: () = assert!(std::mem::size_of::<BabylonWgpuRenderPassDesc>() == 64);
const _: () = assert!(std::mem::size_of::<BabylonWgpuComputePassDesc>() == 64);

static PRE_SUBMIT_HOOK: std::sync::atomic::AtomicPtr<c_void> =
    std::sync::atomic::AtomicPtr::new(std::ptr::null_mut());

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_set_pre_submit_hook(hook: Option<extern "C" fn()>) {
    let ptr = hook.map_or(std::ptr::null_mut(), |f| f as *mut c_void);
    PRE_SUBMIT_HOOK.store(ptr, std::sync::atomic::Ordering::Release);
    if hook.is_none() {
        let _guard = lock_context();
        let context = ACTIVE_CONTEXT.load(Ordering::Acquire);
        if !context.is_null() {
            unsafe {
                (*context).backend.reset_openxr_release_pacer();
            }
        }
    }
}

#[inline]
fn invoke_pre_submit_hook() {
    let ptr = PRE_SUBMIT_HOOK.load(std::sync::atomic::Ordering::Acquire);
    if !ptr.is_null() {
        let f: extern "C" fn() = unsafe { std::mem::transmute(ptr) };
        f();
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_texture_view(
    texture_id: u64,
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("GPUTexture.createView", 0, |backend| {
        backend.create_texture_view(texture_id, read_optional_c_string(descriptor_json)?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_texture_view_v2(
    texture_id: u64,
    descriptor: *const BabylonWgpuTextureViewDesc,
) -> u64 {
    run_with_active_backend("GPUTexture.createView", 0, |backend| {
        let desc = if descriptor.is_null() {
            None
        } else {
            Some(unsafe { &*descriptor })
        };
        backend.create_texture_view_v2(texture_id, desc)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_sampler(descriptor_json: *const c_char) -> u64 {
    run_with_active_backend("GPUDevice.createSampler", 0, |backend| {
        backend.create_sampler(read_optional_c_string(descriptor_json)?.if_empty_object())
    })
}

trait EmptyObjectJson {
    fn if_empty_object(&self) -> &str;
}

impl EmptyObjectJson for str {
    fn if_empty_object(&self) -> &str {
        if self.is_empty() {
            "{}"
        } else {
            self
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_shader_module(code: *const c_char) -> u64 {
    run_with_active_backend("GPUDevice.createShaderModule", 0, |backend| {
        backend.create_shader_module(read_c_string(code, "GPUShaderModule code")?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_bind_group_layout(
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("GPUDevice.createBindGroupLayout", 0, |backend| {
        backend.create_bind_group_layout(read_c_string(
            descriptor_json,
            "GPUBindGroupLayoutDescriptor",
        )?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_pipeline_layout(
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("GPUDevice.createPipelineLayout", 0, |backend| {
        backend.create_pipeline_layout(read_c_string(
            descriptor_json,
            "GPUPipelineLayoutDescriptor",
        )?)
    })
}

#[repr(C)]
pub struct BabylonWgpuBindGroupEntry {
    binding: u32,
    kind: u32,
    resource: u64,
    offset: u64,
    size: u64,
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_bind_group(
    layout: u64,
    label: *const c_char,
    entries: *const BabylonWgpuBindGroupEntry,
    count: usize,
) -> u64 {
    run_with_active_backend("GPUDevice.createBindGroup", 0, |backend| {
        let entries = if count == 0 {
            &[][..]
        } else if entries.is_null() {
            return Err("GPUBindGroupDescriptor entries are missing".to_owned());
        } else {
            // The C++ caller owns count initialized entries for the duration of this call.
            unsafe { std::slice::from_raw_parts(entries, count) }
        };
        backend.create_bind_group(layout, read_c_string(label, "GPUBindGroupDescriptor.label")?, entries)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_start_pipeline(
    descriptor: *const c_char, compute: bool, completed: extern "C" fn(usize, bool), context: usize,
) -> *const c_void {
    access_active_backend("GPUDevice.createPipelineAsync", ptr::null(), false, |backend| {
        backend.start_pipeline(read_c_string(descriptor, "pipeline descriptor")?, compute, completed, context).map(|job| job.cast())
    })
}

#[no_mangle]
pub unsafe extern "C" fn babylon_wgpu_native_pipeline_failure(job: *const c_void, internal: *mut bool) -> *const c_char {
    let job = unsafe { &*job.cast::<upstream_wgpu_native::AsyncPipeline>() };
    job.error().map_or(ptr::null(), |(reason, msg)| {
        unsafe { *internal = reason; }
        msg
    })
}

#[no_mangle]
pub unsafe extern "C" fn babylon_wgpu_native_adopt_pipeline(job: *const c_void) -> u64 {
    let job = unsafe { &*job.cast::<upstream_wgpu_native::AsyncPipeline>() };
    access_active_backend("GPUDevice.createPipelineAsync", 0, false, |backend| backend.adopt_pipeline(job))
}

#[no_mangle]
pub unsafe extern "C" fn babylon_wgpu_native_drop_pipeline_job(job: *const c_void) {
    if !job.is_null() {
        drop(unsafe { std::sync::Arc::from_raw(job.cast::<upstream_wgpu_native::AsyncPipeline>()) });
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_render_pipeline(
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("GPUDevice.createRenderPipeline", 0, |backend| {
        backend.create_render_pipeline(read_c_string(
            descriptor_json,
            "GPURenderPipelineDescriptor",
        )?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pipeline_get_bind_group_layout(
    pipeline_id: u64,
    index: u32,
) -> u64 {
    run_with_active_backend("GPURenderPipeline.getBindGroupLayout", 0, |backend| {
        backend.render_pipeline_get_bind_group_layout(pipeline_id, index)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_compute_pipeline(
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("GPUDevice.createComputePipeline", 0, |backend| {
        backend.create_compute_pipeline(read_c_string(
            descriptor_json,
            "GPUComputePipelineDescriptor",
        )?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_compute_pipeline_get_bind_group_layout(
    pipeline_id: u64,
    index: u32,
) -> u64 {
    run_with_active_backend("GPUComputePipeline.getBindGroupLayout", 0, |backend| {
        backend.compute_pipeline_get_bind_group_layout(pipeline_id, index)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_query_set(timestamp: bool, count: u32, label: *const c_char) -> u64 {
    run_with_active_backend("GPUDevice.createQuerySet", 0, |backend| {
        backend.create_query_set(timestamp, count, read_c_string(label, "GPUQuerySet.label")?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_resolve_query_set(encoder: u64, queries: u64, first: u32, count: u32, dst: u64, offset: u64) {
    run_with_active_backend("GPUCommandEncoder.resolveQuerySet", (), |backend| {
        backend.resolve_query_set(encoder, queries, first, count, dst, offset)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_bundle_encoder(desc: *const c_char) -> u64 {
    run_with_active_backend("GPUDevice.createRenderBundleEncoder", 0, |backend| {
        backend.create_bundle_encoder(read_c_string(desc, "GPURenderBundleEncoderDescriptor")?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_finish_bundle(id: u64, label: *const c_char) -> u64 {
    run_with_active_backend("GPURenderBundleEncoder.finish", 0, |backend| {
        backend.finish_bundle(id, read_c_string(label, "GPURenderBundleDescriptor.label")?)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_execute_bundles(pass: u64, ids: *const u64, count: usize) -> u64 {
    run_with_active_backend("GPURenderPassEncoder.executeBundles", 0, |backend| {
        let ids = if count == 0 { &[] } else if ids.is_null() { return Err("Missing bundle ids".into()); }
            else { unsafe { std::slice::from_raw_parts(ids, count) } };
        backend.execute_bundles(pass, ids)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_create_command_encoder() -> u64 {
    run_with_active_backend("GPUDevice.createCommandEncoder", 0, |backend| {
        backend.create_command_encoder()
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_discard_resolved_msaa(encoder: u64, color: u64, depth: u64, resolve: u64) -> bool {
    run_with_active_backend("discard resolved MSAA attachments", false, |backend| {
        Ok(backend.discard_resolved_msaa(encoder, color, depth, resolve))
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_begin_render_pass(
    encoder_id: u64,
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("GPUCommandEncoder.beginRenderPass", 0, |backend| {
        backend.command_encoder_begin_render_pass(
            encoder_id,
            read_c_string(descriptor_json, "GPURenderPassDescriptor")?,
        )
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_begin_render_pass_v2(
    encoder_id: u64,
    descriptor: *const BabylonWgpuRenderPassDesc,
) -> u64 {
    run_with_active_backend("GPUCommandEncoder.beginRenderPass", 0, |backend| {
        if descriptor.is_null() {
            return Err("GPURenderPassDescriptor was null".to_string());
        }
        backend.command_encoder_begin_render_pass_v2(encoder_id, unsafe { &*descriptor })
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_begin_compute_pass(
    encoder_id: u64,
    descriptor_json: *const c_char,
) -> u64 {
    run_with_active_backend("GPUCommandEncoder.beginComputePass", 0, |backend| {
        backend.command_encoder_begin_compute_pass(
            encoder_id,
            read_c_string(descriptor_json, "GPUComputePassDescriptor")?,
        )
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_begin_compute_pass_v2(
    encoder_id: u64,
    descriptor: *const BabylonWgpuComputePassDesc,
) -> u64 {
    run_with_active_backend("GPUCommandEncoder.beginComputePass", 0, |backend| {
        let desc = if descriptor.is_null() {
            None
        } else {
            Some(unsafe { &*descriptor })
        };
        backend.command_encoder_begin_compute_pass_v2(encoder_id, desc)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_copy_buffer_to_buffer(
    encoder_id: u64,
    source_id: u64,
    source_offset: u64,
    destination_id: u64,
    destination_offset: u64,
    size: u64,
) -> bool {
    run_with_active_backend("GPUCommandEncoder.copyBufferToBuffer", false, |backend| {
        backend.command_encoder_copy_buffer_to_buffer(
            encoder_id,
            source_id,
            source_offset,
            destination_id,
            destination_offset,
            size,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_copy_buffer_to_texture(
    encoder_id: u64,
    source_json: *const c_char,
    destination_json: *const c_char,
    size_json: *const c_char,
) -> bool {
    run_with_active_backend("GPUCommandEncoder.copyBufferToTexture", false, |backend| {
        backend.command_encoder_copy_buffer_to_texture(
            encoder_id,
            read_c_string(source_json, "GPUImageCopyBuffer")?,
            read_c_string(destination_json, "GPUImageCopyTexture")?,
            read_c_string(size_json, "GPUExtent3D")?,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_copy_texture_to_buffer(
    encoder_id: u64,
    source_json: *const c_char,
    destination_json: *const c_char,
    size_json: *const c_char,
) -> bool {
    run_with_active_backend("GPUCommandEncoder.copyTextureToBuffer", false, |backend| {
        backend.command_encoder_copy_texture_to_buffer(
            encoder_id,
            read_c_string(source_json, "GPUImageCopyTexture")?,
            read_c_string(destination_json, "GPUImageCopyBuffer")?,
            read_c_string(size_json, "GPUExtent3D")?,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_copy_texture_to_texture(
    encoder_id: u64,
    source_json: *const c_char,
    destination_json: *const c_char,
    size_json: *const c_char,
) -> bool {
    run_with_active_backend("GPUCommandEncoder.copyTextureToTexture", false, |backend| {
        backend.command_encoder_copy_texture_to_texture(
            encoder_id,
            read_c_string(source_json, "GPUImageCopyTexture source")?,
            read_c_string(destination_json, "GPUImageCopyTexture destination")?,
            read_c_string(size_json, "GPUExtent3D")?,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_clear_buffer(
    encoder_id: u64,
    buffer_id: u64,
    offset: u64,
    size: u64,
) -> bool {
    run_with_active_backend("GPUCommandEncoder.clearBuffer", false, |backend| {
        backend.command_encoder_clear_buffer(encoder_id, buffer_id, offset, size)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_command_encoder_finish(encoder_id: u64) -> u64 {
    run_with_active_backend("GPUCommandEncoder.finish", 0, |backend| {
        backend.command_encoder_finish(encoder_id)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_pipeline(
    pass_id: u64,
    pipeline_id: u64,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.setPipeline", false, |backend| {
        backend.render_pass_set_pipeline(pass_id, pipeline_id)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_bind_group(
    pass_id: u64,
    index: u32,
    bind_group_id: u64,
    dynamic_offsets: *const u32,
    dynamic_offset_count: usize,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.setBindGroup", false, |backend| {
        let offsets = if dynamic_offset_count == 0 {
            &[]
        } else {
            if dynamic_offsets.is_null() {
                return Err("dynamic offsets pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(dynamic_offsets, dynamic_offset_count) }
        };
        backend.render_pass_set_bind_group(pass_id, index, bind_group_id, offsets)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_vertex_buffer(
    pass_id: u64,
    slot: u32,
    buffer_id: u64,
    offset: u64,
    size: u64,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.setVertexBuffer", false, |backend| {
        backend.render_pass_set_vertex_buffer(pass_id, slot, buffer_id, offset, size)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_index_buffer(
    pass_id: u64,
    buffer_id: u64,
    format: *const c_char,
    offset: u64,
    size: u64,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.setIndexBuffer", false, |backend| {
        backend.render_pass_set_index_buffer(
            pass_id,
            buffer_id,
            read_c_string(format, "GPUIndexFormat")?,
            offset,
            size,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_viewport(
    pass_id: u64,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    min_depth: f32,
    max_depth: f32,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.setViewport", false, |backend| {
        backend.render_pass_push_command(
            pass_id,
            upstream_wgpu_native::RenderPassCommand::SetViewport {
                x,
                y,
                width,
                height,
                min_depth,
                max_depth,
            },
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_scissor_rect(
    pass_id: u64,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.setScissorRect", false, |backend| {
        backend.render_pass_push_command(
            pass_id,
            upstream_wgpu_native::RenderPassCommand::SetScissorRect {
                x,
                y,
                width,
                height,
            },
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_blend_constant(
    pass_id: u64,
    r: f64,
    g: f64,
    b: f64,
    a: f64,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.setBlendConstant", false, |backend| {
        backend.render_pass_push_command(
            pass_id,
            upstream_wgpu_native::RenderPassCommand::SetBlendConstant(wgpu::Color { r, g, b, a }),
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_set_stencil_reference(
    pass_id: u64,
    reference: u32,
) -> bool {
    run_with_active_backend(
        "GPURenderPassEncoder.setStencilReference",
        false,
        |backend| {
            backend.render_pass_push_command(
                pass_id,
                upstream_wgpu_native::RenderPassCommand::SetStencilReference(reference),
            )?;
            Ok(true)
        },
    )
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_draw(
    pass_id: u64,
    vertex_count: u32,
    instance_count: u32,
    first_vertex: u32,
    first_instance: u32,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.draw", false, |backend| {
        backend.render_pass_push_command(
            pass_id,
            upstream_wgpu_native::RenderPassCommand::Draw {
                vertices: first_vertex..first_vertex.saturating_add(vertex_count),
                instances: first_instance..first_instance.saturating_add(instance_count),
            },
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_draw_indexed(
    pass_id: u64,
    index_count: u32,
    instance_count: u32,
    first_index: u32,
    base_vertex: i32,
    first_instance: u32,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.drawIndexed", false, |backend| {
        backend.render_pass_push_command(
            pass_id,
            upstream_wgpu_native::RenderPassCommand::DrawIndexed {
                indices: first_index..first_index.saturating_add(index_count),
                base_vertex,
                instances: first_instance..first_instance.saturating_add(instance_count),
            },
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_draw_indirect(
    pass_id: u64,
    buffer_id: u64,
    offset: u64,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.drawIndirect", false, |backend| {
        backend.render_pass_draw_indirect(pass_id, buffer_id, offset)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_draw_indexed_indirect(
    pass_id: u64,
    buffer_id: u64,
    offset: u64,
) -> bool {
    run_with_active_backend(
        "GPURenderPassEncoder.drawIndexedIndirect",
        false,
        |backend| {
            backend.render_pass_draw_indexed_indirect(pass_id, buffer_id, offset)?;
            Ok(true)
        },
    )
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_multi_draw_indirect(
    pass_id: u64,
    buffer_id: u64,
    offset: u64,
    count: u32,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder.multiDrawIndirect", false, |backend| {
        backend.render_pass_multi_draw_indirect(pass_id, buffer_id, offset, count)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_multi_draw_indexed_indirect(
    pass_id: u64,
    buffer_id: u64,
    offset: u64,
    count: u32,
) -> bool {
    run_with_active_backend(
        "GPURenderPassEncoder.multiDrawIndexedIndirect",
        false,
        |backend| {
            backend.render_pass_multi_draw_indexed_indirect(pass_id, buffer_id, offset, count)?;
            Ok(true)
        },
    )
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_record_commands(
    pass_id: u64,
    commands: *const u32,
    command_word_count: usize,
) -> bool {
    run_with_active_backend("GPURenderPassEncoder._recordCommands", false, |backend| {
        let words = if command_word_count == 0 {
            &[]
        } else {
            if commands.is_null() {
                return Err("render pass command stream pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(commands, command_word_count) }
        };

        // The engine-side contract (Babylon.js webgpuRenderPassCommandStream.ts) is
        // all-or-nothing: on failure nothing of the batch may remain recorded, so the
        // engine can replay the whole batch through direct encoder calls.
        let recorded_before = backend.render_pass_command_count(pass_id)?;
        if let Err(error) = decode_render_pass_command_stream(backend, pass_id, words) {
            backend.render_pass_truncate_commands(pass_id, recorded_before);
            return Err(error);
        }
        Ok(true)
    })
}

fn decode_render_pass_command_stream(
    backend: &mut upstream_wgpu_native::InteropBackendContext,
    pass_id: u64,
    words: &[u32],
) -> Result<(), String> {
    {
        let mut cursor = 0usize;
        let read_u32 = |cursor: &mut usize| -> Result<u32, String> {
            let value = *words.get(*cursor).ok_or_else(|| {
                format!(
                    "render pass command stream ended at word {} of {}",
                    *cursor,
                    words.len()
                )
            })?;
            *cursor += 1;
            Ok(value)
        };
        let read_u64 = |cursor: &mut usize| -> Result<u64, String> {
            let low = read_u32(cursor)? as u64;
            let high = read_u32(cursor)? as u64;
            Ok(low | (high << 32))
        };
        let read_f32 =
            |cursor: &mut usize| -> Result<f32, String> { Ok(f32::from_bits(read_u32(cursor)?)) };

        while cursor < words.len() {
            let command_start = cursor;
            let opcode = read_u32(&mut cursor)?;
            match opcode {
                // setPipeline(pipeline)
                1 => {
                    let pipeline_id = read_u64(&mut cursor)?;
                    backend.try_render_pass_set_pipeline(pass_id, pipeline_id)?;
                }
                // setBindGroup(index, bindGroup, dynamicOffsets)
                2 => {
                    let index = read_u32(&mut cursor)?;
                    let bind_group_id = read_u64(&mut cursor)?;
                    let dynamic_offset_count = read_u32(&mut cursor)? as usize;
                    if cursor.saturating_add(dynamic_offset_count) > words.len() {
                        return Err(format!(
                                "render pass command stream bind group at word {command_start} requested {dynamic_offset_count} dynamic offsets beyond {} words",
                                words.len()
                            ));
                    }
                    let dynamic_offsets = &words[cursor..cursor + dynamic_offset_count];
                    cursor += dynamic_offset_count;
                    backend.render_pass_set_bind_group(
                        pass_id,
                        index,
                        bind_group_id,
                        dynamic_offsets,
                    )?;
                }
                // setVertexBuffer(slot, buffer, offset, size)
                3 => {
                    let slot = read_u32(&mut cursor)?;
                    let buffer_id = read_u64(&mut cursor)?;
                    let offset = read_u64(&mut cursor)?;
                    let size = read_u64(&mut cursor)?;
                    backend
                        .render_pass_set_vertex_buffer(pass_id, slot, buffer_id, offset, size)?;
                }
                // setIndexBuffer(buffer, formatCode, offset, size)
                4 => {
                    let buffer_id = read_u64(&mut cursor)?;
                    let format_code = read_u32(&mut cursor)?;
                    let offset = read_u64(&mut cursor)?;
                    let size = read_u64(&mut cursor)?;
                    let format = if format_code == 1 { "uint32" } else { "uint16" };
                    backend
                        .render_pass_set_index_buffer(pass_id, buffer_id, format, offset, size)?;
                }
                // setViewport(x, y, width, height, minDepth, maxDepth)
                5 => {
                    let x = read_f32(&mut cursor)?;
                    let y = read_f32(&mut cursor)?;
                    let width = read_f32(&mut cursor)?;
                    let height = read_f32(&mut cursor)?;
                    let min_depth = read_f32(&mut cursor)?;
                    let max_depth = read_f32(&mut cursor)?;
                    backend.render_pass_push_command(
                        pass_id,
                        upstream_wgpu_native::RenderPassCommand::SetViewport {
                            x,
                            y,
                            width,
                            height,
                            min_depth,
                            max_depth,
                        },
                    )?;
                }
                // setScissorRect(x, y, width, height)
                6 => {
                    let x = read_u32(&mut cursor)?;
                    let y = read_u32(&mut cursor)?;
                    let width = read_u32(&mut cursor)?;
                    let height = read_u32(&mut cursor)?;
                    backend.render_pass_push_command(
                        pass_id,
                        upstream_wgpu_native::RenderPassCommand::SetScissorRect {
                            x,
                            y,
                            width,
                            height,
                        },
                    )?;
                }
                // setStencilReference(reference)
                7 => {
                    let reference = read_u32(&mut cursor)?;
                    backend.render_pass_push_command(
                        pass_id,
                        upstream_wgpu_native::RenderPassCommand::SetStencilReference(reference),
                    )?;
                }
                // setBlendConstant(r, g, b, a)
                8 => {
                    let r = read_f32(&mut cursor)? as f64;
                    let g = read_f32(&mut cursor)? as f64;
                    let b = read_f32(&mut cursor)? as f64;
                    let a = read_f32(&mut cursor)? as f64;
                    backend.render_pass_push_command(
                        pass_id,
                        upstream_wgpu_native::RenderPassCommand::SetBlendConstant(wgpu::Color {
                            r,
                            g,
                            b,
                            a,
                        }),
                    )?;
                }
                // draw(vertexCount, instanceCount, firstVertex, firstInstance)
                9 => {
                    let vertex_count = read_u32(&mut cursor)?;
                    let instance_count = read_u32(&mut cursor)?;
                    let first_vertex = read_u32(&mut cursor)?;
                    let first_instance = read_u32(&mut cursor)?;
                    backend.render_pass_push_command(
                        pass_id,
                        upstream_wgpu_native::RenderPassCommand::Draw {
                            vertices: first_vertex..first_vertex.saturating_add(vertex_count),
                            instances: first_instance
                                ..first_instance.saturating_add(instance_count),
                        },
                    )?;
                }
                // drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance)
                10 => {
                    let index_count = read_u32(&mut cursor)?;
                    let instance_count = read_u32(&mut cursor)?;
                    let first_index = read_u32(&mut cursor)?;
                    let base_vertex = read_u32(&mut cursor)? as i32;
                    let first_instance = read_u32(&mut cursor)?;
                    backend.render_pass_push_command(
                        pass_id,
                        upstream_wgpu_native::RenderPassCommand::DrawIndexed {
                            indices: first_index..first_index.saturating_add(index_count),
                            base_vertex,
                            instances: first_instance
                                ..first_instance.saturating_add(instance_count),
                        },
                    )?;
                }
                // drawIndirect(buffer, offset)
                11 => {
                    let buffer_id = read_u64(&mut cursor)?;
                    let offset = read_u64(&mut cursor)?;
                    backend.render_pass_draw_indirect(pass_id, buffer_id, offset)?;
                }
                // drawIndexedIndirect(buffer, offset)
                12 => {
                    let buffer_id = read_u64(&mut cursor)?;
                    let offset = read_u64(&mut cursor)?;
                    backend.render_pass_draw_indexed_indirect(pass_id, buffer_id, offset)?;
                }
                // multiDrawIndirect(buffer, offset, count)
                13 => {
                    let buffer_id = read_u64(&mut cursor)?;
                    let offset = read_u64(&mut cursor)?;
                    let count = read_u32(&mut cursor)?;
                    backend.render_pass_multi_draw_indirect(pass_id, buffer_id, offset, count)?;
                }
                // multiDrawIndexedIndirect(buffer, offset, count)
                14 => {
                    let buffer_id = read_u64(&mut cursor)?;
                    let offset = read_u64(&mut cursor)?;
                    let count = read_u32(&mut cursor)?;
                    backend.render_pass_multi_draw_indexed_indirect(
                        pass_id, buffer_id, offset, count,
                    )?;
                }
                _ => {
                    return Err(format!(
                            "unsupported render pass command stream opcode {opcode} at word {command_start}"
                        ));
                }
            }
        }

        Ok(())
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_render_pass_end(pass_id: u64) -> bool {
    run_with_active_backend("GPURenderPassEncoder.end", false, |backend| {
        backend.render_pass_end(pass_id)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_compute_pass_set_pipeline(
    pass_id: u64,
    pipeline_id: u64,
) -> bool {
    run_with_active_backend("GPUComputePassEncoder.setPipeline", false, |backend| {
        backend.compute_pass_set_pipeline(pass_id, pipeline_id)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_compute_pass_set_bind_group(
    pass_id: u64,
    index: u32,
    bind_group_id: u64,
    dynamic_offsets: *const u32,
    dynamic_offset_count: usize,
) -> bool {
    run_with_active_backend("GPUComputePassEncoder.setBindGroup", false, |backend| {
        let offsets = if dynamic_offset_count == 0 {
            &[]
        } else {
            if dynamic_offsets.is_null() {
                return Err("compute dynamic offsets pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(dynamic_offsets, dynamic_offset_count) }
        };
        backend.compute_pass_set_bind_group(pass_id, index, bind_group_id, offsets)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_compute_pass_dispatch_workgroups(
    pass_id: u64,
    x: u32,
    y: u32,
    z: u32,
) -> bool {
    run_with_active_backend(
        "GPUComputePassEncoder.dispatchWorkgroups",
        false,
        |backend| {
            backend.compute_pass_dispatch_workgroups(pass_id, x, y, z)?;
            Ok(true)
        },
    )
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_compute_pass_dispatch_workgroups_indirect(
    pass_id: u64,
    buffer_id: u64,
    offset: u64,
) -> bool {
    run_with_active_backend(
        "GPUComputePassEncoder.dispatchWorkgroupsIndirect",
        false,
        |backend| {
            backend.compute_pass_dispatch_workgroups_indirect(pass_id, buffer_id, offset)?;
            Ok(true)
        },
    )
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_compute_pass_end(pass_id: u64) -> bool {
    run_with_active_backend("GPUComputePassEncoder.end", false, |backend| {
        backend.compute_pass_end(pass_id)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_queue_submit(
    command_buffer_ids: *const u64,
    command_buffer_count: usize,
) -> bool {
    run_with_active_backend("GPUQueue.submit", false, |backend| {
        let ids = if command_buffer_count == 0 {
            &[]
        } else {
            if command_buffer_ids.is_null() {
                return Err("GPUQueue.submit command buffer pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(command_buffer_ids, command_buffer_count) }
        };
        backend.queue_submit(ids)?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_maintain() -> bool {
    run_with_active_backend("GPUDevice.maintain", false, |backend| {
        backend.maintain();
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_queue_wait_submitted_work() -> bool {
    run_with_active_backend("GPUQueue.onSubmittedWorkDone", false, |backend| {
        backend.queue_wait_submitted_work()?;
        Ok(true)
    })
}

const OPENXR_RELEASE_WAIT_NONE: u32 = 0;
const OPENXR_RELEASE_WAIT_CURRENT: u32 = 1;
const OPENXR_RELEASE_WAIT_ADAPTIVE_PACED: u32 = 2;
const OPENXR_RELEASE_WAIT_PRE_WAIT_FRAME: u32 = 3;

const OPENXR_PACER_ENTER_DRAIN_MS: f64 = 82.0;
const OPENXR_PACER_EXIT_DRAIN_TAIL_MS: f64 = 72.0;
const OPENXR_PACER_MIN_GPU_BOUND_WAIT_MS: f64 = 1.0;
const OPENXR_PACER_EXIT_STREAK: u32 = 4;
const OPENXR_PRE_WAIT_HEAVY_ENTER_MS: f64 = 42.0;
const OPENXR_PRE_WAIT_HEAVY_EXIT_MS: f64 = 36.0;
const OPENXR_PRE_WAIT_LIGHT_STREAK: u32 = 4;

#[derive(Default)]
pub(crate) struct OpenXrAdaptivePacer {
    prev_submission: Option<wgpu::SubmissionIndex>,
    prev_release_returned: Option<std::time::Instant>,
    drain_current: bool,
    below_exit_streak: u32,
    in_flight: std::collections::VecDeque<(wgpu::SubmissionIndex, std::time::Instant)>,
    last_gpu_finish: Option<std::time::Instant>,
    heavy_queue_cap: bool,
    light_streak: u32,
}

impl OpenXrAdaptivePacer {
    fn reset(&mut self) {
        self.prev_submission = None;
        self.prev_release_returned = None;
        self.drain_current = false;
        self.below_exit_streak = 0;
        self.in_flight.clear();
        self.last_gpu_finish = None;
        self.heavy_queue_cap = false;
        self.light_streak = 0;
    }

    fn take_pre_wait_submission(&mut self) -> Option<(wgpu::SubmissionIndex, std::time::Instant)> {
        let max_pending = if self.heavy_queue_cap { 0 } else { 1 };
        if self.in_flight.len() > max_pending {
            self.in_flight.pop_front()
        } else {
            None
        }
    }

    fn record_pre_wait_completion(
        &mut self,
        submit_time: std::time::Instant,
        finish_time: std::time::Instant,
    ) {
        let gpu_start = match self.last_gpu_finish {
            Some(prev) if prev > submit_time => prev,
            _ => submit_time,
        };
        let gpu_ms = finish_time.saturating_duration_since(gpu_start).as_secs_f64() * 1000.0;
        self.last_gpu_finish = Some(finish_time);
        if gpu_ms >= OPENXR_PRE_WAIT_HEAVY_ENTER_MS {
            self.heavy_queue_cap = true;
            self.light_streak = 0;
        } else if gpu_ms <= OPENXR_PRE_WAIT_HEAVY_EXIT_MS {
            self.light_streak = self.light_streak.saturating_add(1);
            if self.light_streak >= OPENXR_PRE_WAIT_LIGHT_STREAK {
                self.heavy_queue_cap = false;
                self.light_streak = 0;
            }
        } else {
            self.light_streak = 0;
        }
    }

    // Checks whether a pipelined wait on the previous frame's submission crossed the
    // FenceChecker margin and requires draining the current frame before xrEndFrame.
    // `fence_ms` matches the Oculus FenceChecker window (from previous xrEndFrame to GPU finish).
    // `wait_ms` is the actual host wait; if < 1 ms the GPU already finished before the CPU.
    fn should_drain_on_pipelined_wait(&self, fence_ms: f64, wait_ms: f64) -> bool {
        wait_ms >= OPENXR_PACER_MIN_GPU_BOUND_WAIT_MS && fence_ms >= OPENXR_PACER_ENTER_DRAIN_MS
    }

    // Decides whether to stay in synchronous drain mode after draining the current frame
    // in response to a slow previous frame. `curr_total_ms` is the wall time from submitting
    // the current frame until it completes on the GPU (an upper bound on its GPU time).
    // A single-frame spike (e.g. a reflection probe face update) whose follow-up frame still
    // completes within the exit budget is absorbed without forcing multiple drained frames;
    // sustained close-up load keeps `drain_current` active.
    fn record_trigger_drain(&mut self, curr_total_ms: f64) -> bool {
        self.below_exit_streak = 0;
        if curr_total_ms > OPENXR_PACER_EXIT_DRAIN_TAIL_MS {
            self.drain_current = true;
            true
        } else {
            self.drain_current = false;
            false
        }
    }

    // Evaluates a synchronous drain wait on the current frame's submission.
    // `tail_ms` is the remaining GPU time after CPU frame encoding finished.
    // Returns true when hysteresis completes and the pacer returns to 1-in-flight pipelining.
    fn record_drained_wait(&mut self, tail_ms: f64) -> bool {
        if tail_ms <= OPENXR_PACER_EXIT_DRAIN_TAIL_MS {
            self.below_exit_streak = self.below_exit_streak.saturating_add(1);
            if self.below_exit_streak >= OPENXR_PACER_EXIT_STREAK {
                self.drain_current = false;
                self.below_exit_streak = 0;
                return true;
            }
        } else {
            self.below_exit_streak = 0;
        }
        false
    }
}

fn poll_openxr_submission(device: &wgpu::Device, index: wgpu::SubmissionIndex) -> bool {
    // Polling can run callbacks. Never poll while holding the global active-context mutex.
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        device.poll(wgpu::PollType::Wait {
            submission_index: Some(index),
            timeout: None,
        })
    })) {
        Ok(Ok(_)) => true,
        Ok(Err(error)) => {
            set_last_error(&format!("Waiting for OpenXR image release: {error}"));
            false
        }
        Err(payload) => {
            set_last_error(&format!(
                "Waiting for OpenXR image release: {}",
                panic_payload_to_string(payload.as_ref())
            ));
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_wait_previous_openxr_frame() -> bool {
    loop {
        let pending = run_with_active_backend(
            "NativeXR.waitPreviousOpenXrFrame",
            None,
            |backend| {
                let next = backend.openxr_pacer_mut().take_pre_wait_submission();
                Ok(next.map(|(index, submit_time)| (backend.release_device(), index, submit_time)))
            },
        );
        let Some((device, index, submit_time)) = pending else {
            return true;
        };
        if !poll_openxr_submission(&device, index) {
            return false;
        }
        let finish_time = std::time::Instant::now();
        run_with_active_backend(
            "NativeXR.recordPreWaitCompletion",
            (),
            |backend| {
                backend
                    .openxr_pacer_mut()
                    .record_pre_wait_completion(submit_time, finish_time);
                Ok(())
            },
        );
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_prepare_openxr_textures_for_release(
    texture_ids: *const u64,
    count: usize,
) -> bool {
    babylon_wgpu_native_finish_openxr_images(texture_ids, count, OPENXR_RELEASE_WAIT_NONE, false)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_finish_openxr_images(
    texture_ids: *const u64,
    count: usize,
    wait_mode: u32,
    emit_release_barrier: bool,
) -> bool {
    if count == 0 {
        return true;
    }
    enum Release {
        Failed,
        Submitted,
        WaitCurrent(wgpu::Device, wgpu::SubmissionIndex),
        AdaptiveDrain {
            device: wgpu::Device,
            curr: wgpu::SubmissionIndex,
            submit_time: std::time::Instant,
        },
        AdaptivePipelined {
            device: wgpu::Device,
            prev: Option<wgpu::SubmissionIndex>,
            prev_return: Option<std::time::Instant>,
            curr: wgpu::SubmissionIndex,
            submit_time: std::time::Instant,
        },
    }
    let ticket = run_with_active_backend(
        "NativeXR.prepareOpenXRTexturesForRelease",
        Release::Failed,
        |backend| {
            if texture_ids.is_null() {
                return Err("NativeXR color texture list was null".to_string());
            }
            let ids = unsafe { std::slice::from_raw_parts(texture_ids, count) };
            let submitted = backend.prepare_openxr_textures_for_release(ids, emit_release_barrier)?;
            let Some(index) = submitted else {
                return Ok(Release::Submitted);
            };
            let submit_time = std::time::Instant::now();
            match wait_mode {
                OPENXR_RELEASE_WAIT_CURRENT => {
                    backend.openxr_pacer_mut().reset();
                    Ok(Release::WaitCurrent(backend.release_device(), index))
                }
                OPENXR_RELEASE_WAIT_ADAPTIVE_PACED => {
                    let device = backend.release_device();
                    let pacer = backend.openxr_pacer_mut();
                    if pacer.drain_current {
                        pacer.prev_submission = None;
                        pacer.prev_release_returned = None;
                        Ok(Release::AdaptiveDrain {
                            device,
                            curr: index,
                            submit_time,
                        })
                    } else {
                        let prev = pacer.prev_submission.take();
                        let prev_return = pacer.prev_release_returned.take();
                        Ok(Release::AdaptivePipelined {
                            device,
                            prev,
                            prev_return,
                            curr: index,
                            submit_time,
                        })
                    }
                }
                OPENXR_RELEASE_WAIT_PRE_WAIT_FRAME => {
                    let pacer = backend.openxr_pacer_mut();
                    pacer.prev_submission = None;
                    pacer.prev_release_returned = None;
                    pacer.drain_current = false;
                    pacer.below_exit_streak = 0;
                    pacer.in_flight.push_back((index, submit_time));
                    Ok(Release::Submitted)
                }
                _ => {
                    backend.openxr_pacer_mut().reset();
                    Ok(Release::Submitted)
                }
            }
        },
    );
    match ticket {
        Release::Failed => false,
        Release::Submitted => true,
        Release::WaitCurrent(device, index) => poll_openxr_submission(&device, index),
        Release::AdaptiveDrain {
            device,
            curr,
            submit_time,
        } => {
            if !poll_openxr_submission(&device, curr) {
                return false;
            }
            let done = std::time::Instant::now();
            let tail_ms = done.saturating_duration_since(submit_time).as_secs_f64() * 1000.0;
            let exited = run_with_active_backend(
                "NativeXR.adaptivePacerUpdate",
                false,
                |backend| Ok(backend.openxr_pacer_mut().record_drained_wait(tail_ms)),
            );
            if exited {
                log_backend_info(&format!(
                    "OpenXR adaptive release pacing: returning to pipelined (tail={tail_ms:.1}ms)"
                ));
            }
            true
        }
        Release::AdaptivePipelined {
            device,
            prev,
            prev_return,
            curr,
            submit_time,
        } => {
            let Some(prev_sub) = prev else {
                let now = std::time::Instant::now();
                let _ = run_with_active_backend(
                    "NativeXR.adaptivePacerUpdate",
                    (),
                    |backend| {
                        let pacer = backend.openxr_pacer_mut();
                        pacer.prev_submission = Some(curr);
                        pacer.prev_release_returned = Some(now);
                        Ok(())
                    },
                );
                return true;
            };
            let wait_start = std::time::Instant::now();
            if !poll_openxr_submission(&device, prev_sub) {
                return false;
            }
            let wait_done = std::time::Instant::now();
            let wait_ms = wait_done.saturating_duration_since(wait_start).as_secs_f64() * 1000.0;
            let fence_ms = prev_return.map_or(wait_ms, |t| {
                wait_done.saturating_duration_since(t).as_secs_f64() * 1000.0
            });
            let trigger_drain = run_with_active_backend(
                "NativeXR.adaptivePacerUpdate",
                false,
                |backend| Ok(backend.openxr_pacer_mut().should_drain_on_pipelined_wait(fence_ms, wait_ms)),
            );
            if trigger_drain {
                if !poll_openxr_submission(&device, curr) {
                    return false;
                }
                let drain_done = std::time::Instant::now();
                let curr_tail_ms = drain_done.saturating_duration_since(wait_done).as_secs_f64() * 1000.0;
                let curr_total_ms = drain_done.saturating_duration_since(submit_time).as_secs_f64() * 1000.0;
                let entered_drain = run_with_active_backend(
                    "NativeXR.adaptivePacerUpdate",
                    true,
                    |backend| {
                        let pacer = backend.openxr_pacer_mut();
                        pacer.prev_submission = None;
                        pacer.prev_release_returned = None;
                        Ok(pacer.record_trigger_drain(curr_total_ms))
                    },
                );
                if entered_drain {
                    log_backend_info(&format!(
                        "OpenXR adaptive release pacing: entering drain (prevFence={fence_ms:.1}ms wait={wait_ms:.1}ms currTotal={curr_total_ms:.1}ms currTail={curr_tail_ms:.1}ms)"
                    ));
                } else {
                    log_backend_info(&format!(
                        "OpenXR adaptive release pacing: absorbed transient spike (prevFence={fence_ms:.1}ms wait={wait_ms:.1}ms currTotal={curr_total_ms:.1}ms currTail={curr_tail_ms:.1}ms)"
                    ));
                }
            } else {
                let _ = run_with_active_backend(
                    "NativeXR.adaptivePacerUpdate",
                    (),
                    |backend| {
                        let pacer = backend.openxr_pacer_mut();
                        pacer.prev_submission = Some(curr);
                        pacer.prev_release_returned = Some(wait_done);
                        Ok(())
                    },
                );
            }
            true
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_queue_write_texture(
    destination_json: *const c_char,
    data: *const u8,
    data_len: usize,
    layout_json: *const c_char,
    size_json: *const c_char,
) -> bool {
    run_with_active_backend("GPUQueue.writeTexture", false, |backend| {
        let bytes = if data_len == 0 {
            &[]
        } else {
            if data.is_null() {
                return Err("GPUQueue.writeTexture data pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(data, data_len) }
        };
        backend.queue_write_texture(
            read_c_string(destination_json, "GPUImageCopyTexture")?,
            bytes,
            read_c_string(layout_json, "GPUImageDataLayout")?,
            read_c_string(size_json, "GPUExtent3D")?,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_queue_copy_external_image_to_texture(
    native_texture: *const c_void,
    source_width: u32,
    source_height: u32,
    source_origin_x: u32,
    source_origin_y: u32,
    flip_y: u32,
    destination_json: *const c_char,
    size_json: *const c_char,
) -> bool {
    run_with_active_backend("GPUQueue.copyExternalImageToTexture", false, |backend| {
        backend.queue_copy_external_image_to_texture(
            native_texture,
            source_width,
            source_height,
            [source_origin_x, source_origin_y],
            flip_y != 0,
            read_c_string(destination_json, "GPUImageCopyTexture")?,
            read_c_string(size_json, "GPUExtent3D")?,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_queue_copy_external_image_rgba_to_texture(
    rgba: *const u8,
    rgba_len: usize,
    source_width: u32,
    source_height: u32,
    source_origin_x: u32,
    source_origin_y: u32,
    flip_y: u32,
    destination_json: *const c_char,
    size_json: *const c_char,
) -> bool {
    run_with_active_backend("GPUQueue.copyExternalImageToTexture", false, |backend| {
        let bytes = if rgba_len == 0 {
            &[]
        } else {
            if rgba.is_null() {
                return Err("copyExternalImageToTexture RGBA data pointer was null".to_string());
            }
            unsafe { std::slice::from_raw_parts(rgba, rgba_len) }
        };
        backend.queue_copy_external_image_rgba_to_texture(
            bytes,
            source_width,
            source_height,
            source_origin_x,
            source_origin_y,
            flip_y != 0,
            read_c_string(destination_json, "GPUImageCopyTexture")?,
            read_c_string(size_json, "GPUExtent3D")?,
        )?;
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_canvas_get_current_texture(
    canvas_id: u64,
    width: u32,
    height: u32,
    format: *const c_char,
    usage: u32,
) -> u64 {
    run_with_active_backend("GPUCanvasContext.getCurrentTexture", 0, |backend| {
        backend.canvas_get_current_texture(
            canvas_id,
            width,
            height,
            read_c_string(format, "GPUTextureFormat")?,
            usage,
        )
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_canvas_destroy(canvas_id: u64) -> bool {
    run_with_active_backend("GPUCanvasContext.unconfigure", false, |backend| {
        backend.canvas_destroy(canvas_id);
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_test_read_texture_pixel(
    texture_id: u64,
    x: u32,
    y: u32,
    out_rgba: *mut u8,
    out_rgba_len: usize,
) -> bool {
    if out_rgba.is_null() || out_rgba_len < 4 {
        set_last_error("NativeWebGPU test texture readback output buffer was too small.");
        return false;
    }

    run_with_active_backend("NativeWebGPU._testReadTexturePixel", false, |backend| {
        let pixel = backend.read_texture_pixel_rgba(texture_id, x, y)?;
        // SAFETY: The pointer was checked for null above and the caller provides
        // at least four writable bytes by C ABI contract.
        let out = unsafe { std::slice::from_raw_parts_mut(out_rgba, out_rgba_len) };
        out[..4].copy_from_slice(&pixel);
        Ok(true)
    })
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_external_image_upload_borrowed_count() -> u64 {
    EXTERNAL_IMAGE_UPLOAD_BORROWED_COUNT.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_external_image_upload_borrowed_bytes() -> u64 {
    EXTERNAL_IMAGE_UPLOAD_BORROWED_BYTES.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_external_image_upload_owned_count() -> u64 {
    EXTERNAL_IMAGE_UPLOAD_OWNED_COUNT.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_external_image_upload_owned_bytes() -> u64 {
    EXTERNAL_IMAGE_UPLOAD_OWNED_BYTES.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_get_canvas_snapshot_count(cpu: bool) -> u64 {
    if cpu { &CANVAS_CPU_SNAPSHOTS } else { &CANVAS_GPU_SNAPSHOTS }.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_reset_external_image_upload_stats() {
    CANVAS_GPU_SNAPSHOTS.store(0, Ordering::Relaxed);
    CANVAS_CPU_SNAPSHOTS.store(0, Ordering::Relaxed);
    EXTERNAL_IMAGE_UPLOAD_BORROWED_COUNT.store(0, Ordering::Relaxed);
    EXTERNAL_IMAGE_UPLOAD_BORROWED_BYTES.store(0, Ordering::Relaxed);
    EXTERNAL_IMAGE_UPLOAD_OWNED_COUNT.store(0, Ordering::Relaxed);
    EXTERNAL_IMAGE_UPLOAD_OWNED_BYTES.store(0, Ordering::Relaxed);
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_native_destroy_resource(kind: u32, resource_id: u64) -> bool {
    run_with_active_backend("GPUObject.release", false, |backend| {
        Ok(backend.destroy_resource(kind, resource_id))
    })
}

fn default_config() -> BabylonWgpuConfig {
    BabylonWgpuConfig {
        width: 1,
        height: 1,
        surface_layer: ptr::null_mut(),
        prefer_low_power: 0,
        enable_validation: 0,
        hdr10: 0,
        _reserved1: 0,
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_create(config: *const BabylonWgpuConfig) -> *mut c_void {
    clear_last_error();
    clear_debug_texture_uploads();

    let upstream_version = upstream_wgpu_native::version();
    UPSTREAM_WGPU_NATIVE_VERSION.store(upstream_version, Ordering::Relaxed);
    if let Some(version_text) = format_upstream_wgpu_native_version(upstream_version) {
        log_backend_error(&format!(
            "GraphicsWgpu upstream probe active: wgpu-native {version_text}"
        ));
    }

    let config_value = read_config_or_default(config);

    let result = std::panic::catch_unwind(|| create_context(config_value));
    match result {
        Ok(Ok(context)) => {
            let _guard = lock_context();
            let mut published = RENDERER_DEVICE.lock().unwrap_or_else(|e| e.into_inner());
            *published = std::sync::Arc::downgrade(&context.shared_gpu);
            let raw = Box::into_raw(context);
            ACTIVE_CONTEXT.store(raw, Ordering::Release);
            raw as *mut c_void
        }
        Ok(Err(error)) => {
            set_last_error(&error);
            ptr::null_mut()
        }
        Err(payload) => {
            set_last_error(
                format!(
                    "WGPU backend initialization panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                )
                .as_str(),
            );
            ptr::null_mut()
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_destroy(context: *mut c_void) {
    if context.is_null() {
        return;
    }

    {
        let _guard = lock_context();
        let mut published = RENDERER_DEVICE.lock().unwrap_or_else(|e| e.into_inner());
        if ACTIVE_CONTEXT.load(Ordering::Acquire) == context.cast::<BackendContext>() {
            ACTIVE_CONTEXT.store(ptr::null_mut(), Ordering::Release);
            *published = std::sync::Weak::new();
        }
    }

    // SAFETY: The pointer was allocated by babylon_wgpu_create and is owned by the caller.
    unsafe {
        drop(Box::from_raw(context as *mut BackendContext));
    }
    clear_debug_texture_uploads();
    ESTIMATED_GPU_MEMORY_BYTES.store(0, Ordering::Relaxed);
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_resize(context: *mut c_void, width: u32, height: u32) -> bool {
    if context.is_null() {
        set_last_error("WGPU resize received null backend context pointer.");
        return false;
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: `context` comes from `babylon_wgpu_create` and remains exclusively
        // owned by the caller for the duration of this call.
        let _guard = lock_context();
        let context_ref = unsafe { &mut *(context as *mut BackendContext) };
        context_ref.resize(width, height);
    }));

    match result {
        Ok(()) => true,
        Err(payload) => {
            set_last_error(
                format!(
                    "WGPU resize panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                )
                .as_str(),
            );
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_render(context: *mut c_void) -> bool {
    if context.is_null() {
        set_last_error("WGPU render received null backend context pointer.");
        return false;
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: `context` comes from `babylon_wgpu_create` and remains valid for
        // this call by C ABI contract.
        let _guard = lock_context();
        let context_ref = unsafe { &mut *(context as *mut BackendContext) };
        context_ref.render();
    }));

    match result {
        Ok(()) => true,
        Err(payload) => {
            set_last_error(
                format!(
                    "WGPU render panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                )
                .as_str(),
            );
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_request_screenshot(context: *mut c_void) -> bool {
    if context.is_null() {
        set_last_error("WGPU screenshot request received null backend context pointer.");
        return false;
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: `context` comes from `babylon_wgpu_create` and remains valid for
        // this call by C ABI contract.
        let _guard = lock_context();
        let context_ref = unsafe { &mut *(context as *mut BackendContext) };
        context_ref.screenshot_requested = true;
    }));

    match result {
        Ok(()) => true,
        Err(payload) => {
            set_last_error(
                format!(
                    "WGPU screenshot request panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                )
                .as_str(),
            );
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_screenshot_info(
    context: *const c_void,
    width: *mut u32,
    height: *mut u32,
    byte_len: *mut usize,
) -> bool {
    if context.is_null() || width.is_null() || height.is_null() || byte_len.is_null() {
        set_last_error("WGPU screenshot info received null pointer.");
        return false;
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: pointers were checked for null and are valid by C ABI contract.
        let _guard = lock_context();
        let context_ref = unsafe { &*(context as *const BackendContext) };
        unsafe {
            *width = context_ref.screenshot_width;
            *height = context_ref.screenshot_height;
            *byte_len = context_ref.screenshot_rgba.len();
        }
    }));

    match result {
        Ok(()) => true,
        Err(payload) => {
            set_last_error(
                format!(
                    "WGPU screenshot info panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                )
                .as_str(),
            );
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_copy_screenshot(
    context: *const c_void,
    output: *mut u8,
    output_len: usize,
) -> bool {
    if context.is_null() || output.is_null() {
        set_last_error("WGPU screenshot copy received null pointer.");
        return false;
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: pointers were checked for null and are valid by C ABI contract.
        let _guard = lock_context();
        let context_ref = unsafe { &*(context as *const BackendContext) };
        if output_len < context_ref.screenshot_rgba.len() {
            return false;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(
                context_ref.screenshot_rgba.as_ptr(),
                output,
                context_ref.screenshot_rgba.len(),
            );
        }
        true
    }));

    match result {
        Ok(value) => value,
        Err(payload) => {
            set_last_error(
                format!(
                    "WGPU screenshot copy panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                )
                .as_str(),
            );
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_info(
    context: *const c_void,
    output_info: *mut BabylonWgpuInfo,
) -> bool {
    if output_info.is_null() {
        return false;
    }

    if context.is_null() {
        set_last_error("WGPU info requested with null backend context pointer.");
        return false;
    }

    // This interop layer is trusted app code (not untrusted web content), so
    // we keep ABI checks minimal and rely on upstream/runtime validation for
    // deeper invariants that are covered by WebGPU conformance paths.
    // SAFETY: pointers come from the C++ layer and are expected to remain valid.
    let _guard = lock_context();
    let context_ref = unsafe { &*(context as *const BackendContext) };
    // SAFETY: caller provides a valid writable output pointer.
    let output_info_ref = unsafe { &mut *output_info };
    *output_info_ref = context_ref.info;
    true
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_active_info(output_info: *mut BabylonWgpuInfo) -> bool {
    if output_info.is_null() {
        return false;
    }

    let _guard = lock_context();
    let context = ACTIVE_CONTEXT.load(Ordering::Acquire);
    if context.is_null() {
        set_last_error("WGPU info requested before backend context creation.");
        return false;
    }

    let context_ref = unsafe { &*context };
    let output_info_ref = unsafe { &mut *output_info };
    *output_info_ref = context_ref.info;
    true
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_feature_info(output_info: *mut BabylonWgpuFeatureInfo) -> bool {
    if output_info.is_null() {
        return false;
    }

    let _guard = lock_context();
    let context = ACTIVE_CONTEXT.load(Ordering::Acquire);
    if context.is_null() {
        set_last_error("WGPU feature info requested before backend context creation.");
        return false;
    }

    let context_ref = unsafe { &*context };
    let output_info_ref = unsafe { &mut *output_info };
    *output_info_ref = context_ref.feature_info;
    true
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_get_last_error(output: *mut c_char, output_len: usize) -> bool {
    copy_last_error(output, output_len)
}

#[no_mangle]
pub extern "C" fn babylon_wgpu_dispatch_compute_global(
    shader_source: *const c_char,
    entry_point: *const c_char,
    x: u32,
    y: u32,
    z: u32,
) -> bool {
    if shader_source.is_null() {
        set_last_error("Compute dispatch shader source pointer was null.");
        return false;
    }
    if entry_point.is_null() {
        set_last_error("Compute dispatch entry point pointer was null.");
        return false;
    }

    // Keep conversion strict for deterministic diagnostics while avoiding
    // extra wrapper layers that duplicate downstream validation.
    // SAFETY: pointers are expected to reference NUL-terminated strings.
    let shader = match unsafe { CStr::from_ptr(shader_source) }.to_str() {
        Ok(value) => value,
        Err(_) => {
            set_last_error("Compute dispatch shader source was not valid UTF-8.");
            return false;
        }
    };
    // SAFETY: pointers are expected to reference NUL-terminated strings.
    let entry = match unsafe { CStr::from_ptr(entry_point) }.to_str() {
        Ok(value) => value,
        Err(_) => {
            set_last_error("Compute dispatch entry point was not valid UTF-8.");
            return false;
        }
    };

    let result = std::panic::catch_unwind(|| dispatch_compute_global(shader, entry, x, y, z));
    match result {
        Ok(value) => value,
        Err(payload) => {
            set_last_error(
                format!(
                    "Compute dispatch panicked: {}",
                    panic_payload_to_string(payload.as_ref())
                )
                .as_str(),
            );
            false
        }
    }
}

mod upstream_wgpu_native {
    mod render_bundle;
    use super::{
        add_estimated_gpu_memory_bytes, bytes_to_mib, estimated_gpu_memory_bytes,
        opaque_ptr_as_ref, subtract_estimated_gpu_memory_bytes, webgpu_memory_trace_enabled,
        EXTERNAL_IMAGE_UPLOAD_BORROWED_BYTES, EXTERNAL_IMAGE_UPLOAD_BORROWED_COUNT,
        EXTERNAL_IMAGE_UPLOAD_OWNED_BYTES, EXTERNAL_IMAGE_UPLOAD_OWNED_COUNT,
    };
    use bytemuck::{Pod, Zeroable};
    use serde_json::Value;
    use std::borrow::Cow;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;
    use wgpu::util::DeviceExt;

    #[derive(Clone, Debug)]
    pub struct AdapterProbeInfo {
        pub backend: u32,
        pub vendor_id: u32,
        pub device_id: u32,
        pub adapter_name: String,
        pub feature_info: super::BabylonWgpuFeatureInfo,
    }

    fn make_feature_info(
        adapter_info: &wgpu::AdapterInfo,
        features: wgpu::Features,
        timestamp_period_ns: f32,
    ) -> super::BabylonWgpuFeatureInfo {
        super::BabylonWgpuFeatureInfo {
            shader_f16: features.contains(wgpu::Features::SHADER_F16) as u32,
            indirect_first_instance: features.contains(wgpu::Features::INDIRECT_FIRST_INSTANCE)
                as u32,
            float32_filterable: features.contains(wgpu::Features::FLOAT32_FILTERABLE) as u32,
            bgra8unorm_storage: features.contains(wgpu::Features::BGRA8UNORM_STORAGE) as u32,
            texture_compression_bc: features.contains(wgpu::Features::TEXTURE_COMPRESSION_BC)
                as u32,
            texture_compression_bc_sliced_3d: features
                .contains(wgpu::Features::TEXTURE_COMPRESSION_BC_SLICED_3D)
                as u32,
            texture_compression_etc2: features.contains(wgpu::Features::TEXTURE_COMPRESSION_ETC2)
                as u32,
            texture_compression_astc: features.contains(wgpu::Features::TEXTURE_COMPRESSION_ASTC)
                as u32,
            texture_compression_astc_sliced_3d: features
                .contains(wgpu::Features::TEXTURE_COMPRESSION_ASTC_SLICED_3D)
                as u32,
            subgroup: features.contains(wgpu::Features::SUBGROUP) as u32,
            subgroup_barrier: features.contains(wgpu::Features::SUBGROUP_BARRIER) as u32,
            multi_draw_indirect_count: features.contains(wgpu::Features::MULTI_DRAW_INDIRECT_COUNT)
                as u32,
            min_subgroup_size: adapter_info.subgroup_min_size,
            max_subgroup_size: adapter_info.subgroup_max_size,
            // WebGPU returns nanoseconds, not backend-specific clock ticks.
            timestamp_query: (features.contains(wgpu::Features::TIMESTAMP_QUERY)
                && timestamp_period_ns == 1.0) as u32,
            xr_stereo_multiview: features.contains(wgpu::Features::MULTIVIEW) as u32,
            multisample_array: features.contains(wgpu::Features::MULTISAMPLE_ARRAY) as u32,
        }
    }

    pub struct LocalBootstrapRuntime {
        pub adapter: wgpu::Adapter,
        pub adapter_info: wgpu::AdapterInfo,
        pub limits: wgpu::Limits,
        pub enabled_features: wgpu::Features,
        pub device: wgpu::Device,
        pub queue: wgpu::Queue,
        pub used_fallback_adapter: bool,
    }

    pub struct LocalBootstrapConfig {
        pub width: u32,
        pub height: u32,
        pub surface_layer: *mut c_void,
        pub prefer_low_power: bool,
        pub hdr10: bool,
    }

    pub struct LocalRuntimeState {
        pub device: wgpu::Device,
        pub queue: wgpu::Queue,
        pub surface: Option<wgpu::Surface<'static>>,
        pub instance: wgpu::Instance,
        pub adapter: wgpu::Adapter,
        pub surface_config: Option<wgpu::SurfaceConfiguration>,
        pub resolved_adapter_info: AdapterProbeInfo,
        pub max_texture_dimension_2d: u32,
        pub width: u32,
        pub height: u32,
        pub render_target_format: wgpu::TextureFormat,
        pub hdr10: bool,
        pub used_fallback_adapter: bool,
        pub surface_acquire_failures: u32,
        presentation_retirement: super::presentation_retirement::PresentationRetirement<wgpu::SubmissionIndex>,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CanvasNativeTextureHandle {
        pub texture: *const c_void,
        pub device: *const c_void,
        pub queue: *const c_void,
        pub width: u32,
        pub height: u32,
        pub generation: u64,
    }

    pub struct DebugCubeRenderer {
        offscreen_texture: Option<wgpu::Texture>,
        offscreen_view: Option<wgpu::TextureView>,
        depth_texture: wgpu::Texture,
        depth_view: wgpu::TextureView,
        render_pipeline: wgpu::RenderPipeline,
        uniform_bind_group_layout: wgpu::BindGroupLayout,
        uniform_buffer: wgpu::Buffer,
        uniform_buffer_size: u64,
        uniform_bind_group: wgpu::BindGroup,
        canvas_sampler: wgpu::Sampler,
        canvas_texture: wgpu::Texture,
        canvas_texture_view: wgpu::TextureView,
        canvas_texture_width: u32,
        canvas_texture_height: u32,
        vertex_buffer: wgpu::Buffer,
        vertex_buffer_size: u64,
        index_buffer: wgpu::Buffer,
        index_buffer_size: u64,
        index_count: u32,
        width: u32,
        height: u32,
        frame_index: u64,
    }

    pub struct InteropBackendContext {
        runtime: LocalRuntimeState,
        resources: WebGpuResourceTable,
        pipeline_compiler: Option<crate::pipeline_compiler::PipelineCompiler>,
        pipeline_cache: Option<wgpu::PipelineCache>,
        offscreen_texture: Option<wgpu::Texture>,
        offscreen_view: Option<wgpu::TextureView>,
        offscreen_width: u32,
        offscreen_height: u32,
        offscreen_format: wgpu::TextureFormat,
        canvas_targets: FastU64Map<CanvasTarget>,
        current_surface_frame: Option<wgpu::SurfaceTexture>,
        current_surface_frame_submitted: bool,
        direct_canvas_id: Option<u64>,
        direct_texture_id: Option<u64>,
        current_canvas_texture: Option<wgpu::Texture>,
        current_canvas_texture_id: Option<u64>,
        current_canvas_id: Option<u64>,
        presentation_blitter: Option<(wgpu::TextureFormat, wgpu::util::TextureBlitter)>,
        #[cfg(target_os = "android")]
        eye_resolvers: HashMap<wgpu::TextureFormat, crate::xr_eye_resolve::Pipeline>,
        #[cfg(target_os = "android")]
        pub(super) warp_writes: Option<crate::xr_warp_writes::Writes>,
        #[cfg(target_os = "android")]
        xr_depth_clears: HashMap<(wgpu::TextureFormat, wgpu::TextureFormat, bool, Option<std::num::NonZeroU32>), wgpu::RenderBundle>,
        #[cfg(target_os = "android")]
        needs_layered_depth_clear: bool,
        #[cfg(target_os = "android")]
        eye_timer: crate::xr_eye_timing::Timer,
        canvas_snapshots: super::canvas_snapshot::CanvasSnapshots,
        progress_worker: Option<std::sync::mpsc::SyncSender<()>>,
        presentation_damage: super::presentation_damage::PresentationDamage,
        staging_belt: wgpu::util::StagingBelt,
        pending_buffer_writes: Vec<PendingBufferWrite>,
        free_buffer_write_data: Vec<Vec<u8>>,
        free_external_image_upload_data: Vec<Vec<u8>>,
        openxr_pacer: crate::OpenXrAdaptivePacer,
    }

    pub struct ScreenshotData {
        pub width: u32,
        pub height: u32,
        pub rgba: Vec<u8>,
    }

    struct BufferResource {
        buffer: wgpu::Buffer,
        size: u64,
        mapped: bool,
        mapped_for_write: bool,
        // MAP_WRITE buffers cannot be written by GPU commands (their only
        // companion usage is COPY_SRC). Keep bytes from previous host writes;
        // never read out of wgpu's write-only, possibly write-combined view.
        write_map_shadow: Vec<u8>,
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum XrReleaseState {
        FirstUse,
        Initialized,
        MayDiscard,
    }

    #[cfg(target_os = "android")]
    enum EyeTarget {
        None,
        Direct,
        Resolve(crate::xr_eye_resolve::Target),
    }

    /// See `xr_direct_depth_clear`. Called only on the affected driver; every other device pays
    /// for the caller's one flag test and nothing else.
    #[cfg(target_os = "android")]
    fn materialize_direct_eye_depth_clear(
        encoder: &mut wgpu::CommandEncoder,
        resources: &WebGpuResourceTable,
        descriptor: &RenderPassDescriptorCommand,
        depth: Option<&mut wgpu::RenderPassDepthStencilAttachment<'_>>,
        timestamps: &mut Option<wgpu::RenderPassTimestampWrites<'_>>,
    ) {
        use crate::xr_direct_depth_clear::{applies, split_timestamps, Color, Depth, Output, Pass};
        let color = descriptor.color_attachments.first().and_then(Option::as_ref);
        let clear = depth.as_deref().and_then(|depth| match depth.depth_ops {
            Some(wgpu::Operations { load: wgpu::LoadOp::Clear(value), .. }) => Some(value),
            _ => None,
        });
        let pass = Pass {
            color_slots: descriptor.color_attachments.len(),
            color: color.map(|color| Color { loads: color.load == wgpu::LoadOp::Load, resolves: color.resolve_target.is_some() }),
            depth: depth.as_deref().map(|depth| {
                let texture = depth.view.texture();
                Depth {
                    clears: clear.is_some(),
                    format: texture.format(),
                    layers: texture.depth_or_array_layers(),
                    samples: texture.sample_count(),
                    usage: texture.usage(),
                }
            }),
            multiview: descriptor.multiview_mask.is_some(),
        };
        let output = || color.and_then(|color| resources.textures.get(&color.output_texture_id))
            .map_or(Output::NotAnEye, TextureResource::eye_output);
        let (Some(depth), Some(value)) = (depth, clear) else { return };
        if !applies(&pass, output) {
            return;
        }

        // Store the requested value first; the draw pass loads it and keeps the caller's store.
        let query_set = timestamps.as_ref().map(|writes| writes.query_set);
        let (clear_stamps, draw_stamps) = split_timestamps(
            timestamps.as_ref().map_or((None, None), |writes| (writes.beginning_of_pass_write_index, writes.end_of_pass_write_index)));
        let writes = |(beginning, end): (Option<u32>, Option<u32>)| {
            query_set.filter(|_| beginning.is_some() || end.is_some()).map(|query_set| wgpu::RenderPassTimestampWrites {
                query_set,
                beginning_of_pass_write_index: beginning,
                end_of_pass_write_index: end,
            })
        };
        drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("XR direct eye depth clear"),
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: depth.view,
                depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(value), store: wgpu::StoreOp::Store }),
                stencil_ops: None,
            }),
            timestamp_writes: writes(clear_stamps),
            ..Default::default()
        }));
        *timestamps = writes(draw_stamps);
        if let Some(ops) = depth.depth_ops.as_mut() {
            ops.load = wgpu::LoadOp::Load;
        }
    }

    struct TextureResource {
        xr_release: XrReleaseState,
        texture: wgpu::Texture,
        default_binding_view: std::sync::OnceLock<wgpu::TextureView>,
        #[cfg(target_os = "android")]
        eye_target: EyeTarget,
        width: u32,
        height: u32,
        depth_or_array_layers: u32,
        mip_level_count: u32,
        sample_count: u32,
        dimension: wgpu::TextureDimension,
        format: wgpu::TextureFormat,
    }

    #[cfg(target_os = "android")]
    impl TextureResource {
        fn eye_output(&self) -> crate::xr_direct_depth_clear::Output {
            use crate::xr_direct_depth_clear::Output;
            match self.eye_target {
                EyeTarget::Direct => Output::DirectEye { layers: self.depth_or_array_layers, samples: self.sample_count },
                EyeTarget::Resolve(_) => Output::ResolvedEye,
                EyeTarget::None => Output::NotAnEye,
            }
        }
    }

    struct CanvasTarget {
        texture: wgpu::Texture,
        view: wgpu::TextureView,
        texture_id: u64,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
        usage: u32,
    }

    struct TextureViewResource {
        #[cfg(target_os = "android")]
        base_array_layer: u32,
        format: wgpu::TextureFormat,
        texture_id: u64,
        view: wgpu::TextureView,
        width: u32,
        height: u32,
    }

    struct SamplerResource {
        sampler: wgpu::Sampler,
    }

    struct ShaderModuleResource {
        module: wgpu::ShaderModule,
        uses_view_instancing: bool,
    }

    struct BindGroupLayoutResource {
        layout: wgpu::BindGroupLayout,
    }

    struct PipelineLayoutResource {
        layout: wgpu::PipelineLayout,
    }

    struct BindGroupResource {
        bind_group: wgpu::BindGroup,
    }

    struct RenderPipelineResource {
        pipeline: wgpu::RenderPipeline,
        vertex_buffer_slot_map: Option<Vec<(u32, u32)>>,
    }

    fn xr_view_mask_from_counts(
        view_count: u32,
        multiview_mask: u32,
        device: &wgpu::Device,
    ) -> Result<Option<std::num::NonZeroU32>, String> {
        let mask = if multiview_mask != 0 {
            multiview_mask
        } else if view_count <= 1 {
            return Ok(None);
        } else if view_count <= 31 {
            (1u32 << view_count) - 1
        } else {
            return Err(format!("Unsupported multiview viewCount ({view_count})"));
        };
        let highest_view = 32 - mask.leading_zeros();
        if highest_view <= 1 {
            return Ok(None);
        }
        if device.features().contains(wgpu::Features::MULTIVIEW)
            && device.limits().max_multiview_view_count >= highest_view
        {
            Ok(std::num::NonZeroU32::new(mask))
        } else {
            Err(format!(
                "Multiview requires supported view-instancing (requested views={highest_view}, mask=0x{mask:x})"
            ))
        }
    }

    // Supports draft WebGPU view-instancing (`viewCount` / `multiviewMask` / `viewMask`)
    // as well as legacy `_xrViewCount`.
    fn xr_view_mask(descriptor: &Value, device: &wgpu::Device) -> Result<Option<std::num::NonZeroU32>, String> {
        if let Some(raw_mask) = descriptor
            .get("multiviewMask")
            .or_else(|| descriptor.get("viewMask"))
            .and_then(Value::as_u64)
        {
            return xr_view_mask_from_counts(0, raw_mask.min(u64::from(u32::MAX)) as u32, device);
        }
        match descriptor
            .get("viewCount")
            .or_else(|| descriptor.get("_xrViewCount"))
            .map(Value::as_u64)
        {
            None | Some(Some(0)) | Some(Some(1)) => Ok(None),
            Some(Some(count)) if count <= 31 => xr_view_mask_from_counts(count as u32, 0, device),
            _ => Err("XR render target requires supported view count (1..=maxViewCount)".into()),
        }
    }

    struct ComputePipelineResource {
        pipeline: wgpu::ComputePipeline,
    }

    enum CompiledPipeline {
        Render(RenderPipelineResource),
        Compute(ComputePipelineResource),
    }

    type PipelineBuild = Box<dyn FnOnce(&wgpu::Device, &mut dyn FnMut(wgpu::Error)) -> Result<CompiledPipeline, String> + Send>;

    pub(super) struct AsyncPipeline {
        device: wgpu::Device,
        pipeline: Mutex<Option<CompiledPipeline>>,
        failure: OnceLock<(bool, std::ffi::CString)>,
    }

    impl AsyncPipeline {
        pub(super) fn error(&self) -> Option<(bool, *const std::ffi::c_char)> {
            self.failure.get().map(|(internal, msg)| (*internal, msg.as_ptr()))
        }
    }

    #[derive(Clone)]
    struct ColorAttachmentCommand {
        #[cfg(target_os = "android")]
        output_layer: u32,
        format: wgpu::TextureFormat,
        #[cfg(target_os = "android")]
        output_texture_id: u64,
        view: wgpu::TextureView,
        depth_slice: Option<u32>,
        resolve_target: Option<wgpu::TextureView>,
        load: wgpu::LoadOp<wgpu::Color>,
        store: wgpu::StoreOp,
        width: u32,
        height: u32,
    }

    #[derive(Clone)]
    struct DepthStencilAttachmentCommand {
        #[cfg(target_os = "android")]
        output: (u64, u32),
        view: wgpu::TextureView,
        depth_ops: Option<wgpu::Operations<f32>>,
        stencil_ops: Option<wgpu::Operations<u32>>,
        width: u32,
        height: u32,
    }

    #[derive(Clone)]
    struct PassTimestamps {
        query_set: wgpu::QuerySet,
        begin: Option<u32>,
        end: Option<u32>,
    }

    #[derive(Clone)]
    struct RenderPassDescriptorCommand {
        multiview_mask: Option<std::num::NonZeroU32>,
        timestamps: Option<PassTimestamps>,
        label: Option<String>,
        color_attachments: Vec<Option<ColorAttachmentCommand>>,
        depth_stencil_attachment: Option<DepthStencilAttachmentCommand>,
    }

    #[derive(Clone)]
    pub(super) enum RenderPassCommand {
        ExecuteBundles { bundles: Vec<wgpu::RenderBundle>, draws: bool },
        SetPipeline {
            id: u64,
            pipeline: wgpu::RenderPipeline,
            vertex_buffer_slot_map: Option<Vec<(u32, u32)>>,
        },
        SetBindGroup {
            index: u32,
            id: u64,
            bind_group: Option<wgpu::BindGroup>,
            dynamic_offsets: Vec<u32>,
        },
        SetVertexBuffer {
            slot: u32,
            id: u64,
            buffer: wgpu::Buffer,
            offset: u64,
            size: Option<u64>,
        },
        SetIndexBuffer {
            buffer: wgpu::Buffer,
            format: wgpu::IndexFormat,
            offset: u64,
            size: Option<u64>,
        },
        SetViewport {
            x: f32,
            y: f32,
            width: f32,
            height: f32,
            min_depth: f32,
            max_depth: f32,
        },
        SetScissorRect {
            x: u32,
            y: u32,
            width: u32,
            height: u32,
        },
        SetBlendConstant(wgpu::Color),
        SetStencilReference(u32),
        Draw {
            vertices: std::ops::Range<u32>,
            instances: std::ops::Range<u32>,
        },
        DrawIndexed {
            indices: std::ops::Range<u32>,
            base_vertex: i32,
            instances: std::ops::Range<u32>,
        },
        DrawIndirect {
            buffer: wgpu::Buffer,
            offset: u64,
        },
        DrawIndexedIndirect {
            buffer: wgpu::Buffer,
            offset: u64,
        },
        MultiDrawIndirect {
            buffer: wgpu::Buffer,
            offset: u64,
            count: u32,
        },
        MultiDrawIndexedIndirect {
            buffer: wgpu::Buffer,
            offset: u64,
            count: u32,
        },
    }

    struct RenderPassResource {
        encoder_id: u64,
        descriptor: RenderPassDescriptorCommand,
        commands: Vec<RenderPassCommand>,
        ended: bool,
    }

    #[derive(Clone)]
    enum ComputePassCommand {
        SetPipeline(wgpu::ComputePipeline),
        SetBindGroup {
            index: u32,
            bind_group: Option<wgpu::BindGroup>,
            dynamic_offsets: Vec<u32>,
        },
        DispatchWorkgroups {
            x: u32,
            y: u32,
            z: u32,
        },
        DispatchWorkgroupsIndirect {
            buffer: wgpu::Buffer,
            offset: u64,
        },
    }

    struct ComputePassResource {
        timestamps: Option<PassTimestamps>,
        encoder_id: u64,
        label: Option<String>,
        commands: Vec<ComputePassCommand>,
    }

    #[derive(Clone)]
    enum EncoderCommand {
        RenderPass {
            descriptor: RenderPassDescriptorCommand,
            commands: Vec<RenderPassCommand>,
        },
        ComputePass {
            label: Option<String>,
            timestamps: Option<PassTimestamps>,
            commands: Vec<ComputePassCommand>,
        },
        ResolveQuerySet {
            queries: wgpu::QuerySet,
            range: std::ops::Range<u32>,
            destination: wgpu::Buffer,
            offset: u64,
        },
        CopyBufferToBuffer {
            source: wgpu::Buffer,
            source_offset: u64,
            destination: wgpu::Buffer,
            destination_offset: u64,
            size: u64,
        },
        CopyBufferToTexture {
            source: wgpu::Buffer,
            source_layout: wgpu::TexelCopyBufferLayout,
            destination: wgpu::Texture,
            destination_mip_level: u32,
            destination_origin: wgpu::Origin3d,
            destination_aspect: wgpu::TextureAspect,
            size: wgpu::Extent3d,
        },
        CopyTextureToBuffer {
            source: wgpu::Texture,
            source_mip_level: u32,
            source_origin: wgpu::Origin3d,
            source_aspect: wgpu::TextureAspect,
            destination: wgpu::Buffer,
            destination_layout: wgpu::TexelCopyBufferLayout,
            size: wgpu::Extent3d,
        },
        CopyTextureToTexture {
            source: wgpu::Texture,
            source_mip_level: u32,
            source_origin: wgpu::Origin3d,
            source_aspect: wgpu::TextureAspect,
            destination: wgpu::Texture,
            destination_mip_level: u32,
            destination_origin: wgpu::Origin3d,
            destination_aspect: wgpu::TextureAspect,
            size: wgpu::Extent3d,
        },
        ClearBuffer {
            buffer: wgpu::Buffer,
            offset: u64,
            size: Option<u64>,
        },
    }

    struct CommandEncoderResource {
        commands: Vec<EncoderCommand>,
        validation_error: Option<String>,
    }

    struct CommandBufferResource {
        buffer: wgpu::CommandBuffer,
        #[cfg(target_os = "android")]
        warp: Option<Box<crate::xr_warp_writes::Writes>>,
    }

    struct PendingBufferWrite {
        buffer: wgpu::Buffer,
        offset: u64,
        data: Vec<u8>,
    }

    const MAX_RETAINED_BUFFER_WRITE_DATA_BUFFERS: usize = 256;
    const MAX_RETAINED_BUFFER_WRITE_DATA_BYTES: usize = 1024 * 1024;
    const MAX_RETAINED_EXTERNAL_IMAGE_UPLOAD_BUFFERS: usize = 64;
    const MAX_RETAINED_EXTERNAL_IMAGE_UPLOAD_BYTES: usize = 4 * 1024 * 1024;

    fn profile_trace_enabled() -> bool {
        static ENABLED: OnceLock<bool> = OnceLock::new();
        *ENABLED.get_or_init(|| std::env::var_os("BABYLON_NATIVE_WEBGPU_PROFILE_TRACE").is_some())
    }

    fn profile_pipeline_markers_enabled() -> bool {
        static ENABLED: OnceLock<bool> = OnceLock::new();
        *ENABLED.get_or_init(|| std::env::var_os("BABYLON_NATIVE_WEBGPU_PROFILE_PIPELINE_MARKERS").is_some())
    }

    fn webgpu_trace_enabled() -> bool {
        static ENABLED: OnceLock<bool> = OnceLock::new();
        *ENABLED.get_or_init(|| std::env::var_os("BABYLON_NATIVE_WEBGPU_TRACE").is_some())
    }

    fn staging_trace_enabled() -> bool {
        static ENABLED: OnceLock<bool> = OnceLock::new();
        *ENABLED.get_or_init(|| std::env::var_os("BABYLON_NATIVE_WEBGPU_STAGING_TRACE").is_some())
    }

    fn elapsed_us(start: Instant, end: Instant) -> u128 {
        end.duration_since(start).as_micros()
    }

    fn create_with_error_scopes<T>(
        device: &wgpu::Device,
        operation: &str,
        report: &mut dyn FnMut(wgpu::Error),
        create: impl FnOnce() -> T,
    ) -> Result<T, String> {
        let out_of_memory_scope = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let internal_scope = device.push_error_scope(wgpu::ErrorFilter::Internal);
        let validation_scope = device.push_error_scope(wgpu::ErrorFilter::Validation);

        let value = create();
        let errors = [
            ("validation", pollster::block_on(validation_scope.pop())),
            ("internal", pollster::block_on(internal_scope.pop())),
            (
                "out-of-memory",
                pollster::block_on(out_of_memory_scope.pop()),
            ),
        ];
        let details = errors
            .into_iter()
            .filter_map(|(kind, error)| error.map(|error| {
                let detail = format!("{kind} error: {error}");
                report(error);
                detail
            }))
            .collect::<Vec<_>>();

        if details.is_empty() {
            Ok(value)
        } else {
            Err(format!("{operation} failed: {}", details.join("; ")))
        }
    }

    #[derive(Default)]
    struct FxU64Hasher {
        hash: u64,
    }

    impl std::hash::Hasher for FxU64Hasher {
        #[inline]
        fn finish(&self) -> u64 {
            self.hash
        }

        #[inline]
        fn write(&mut self, bytes: &[u8]) {
            for &b in bytes {
                self.hash = self.hash.rotate_left(5) ^ (b as u64);
                self.hash = self.hash.wrapping_mul(0x517cc1b727220a95);
            }
        }

        #[inline]
        fn write_u64(&mut self, value: u64) {
            self.hash = (self.hash ^ value).wrapping_mul(0x517cc1b727220a95);
        }
    }

    type FastU64Map<V> = HashMap<u64, V, std::hash::BuildHasherDefault<FxU64Hasher>>;

    #[derive(Default)]
    struct WebGpuResourceTable {
        query_sets: FastU64Map<wgpu::QuerySet>,
        next_id: u64,
        buffers: FastU64Map<BufferResource>,
        textures: FastU64Map<TextureResource>,
        texture_views: FastU64Map<TextureViewResource>,
        samplers: FastU64Map<SamplerResource>,
        shader_modules: FastU64Map<ShaderModuleResource>,
        bind_group_layouts: FastU64Map<BindGroupLayoutResource>,
        pipeline_layouts: FastU64Map<PipelineLayoutResource>,
        bind_groups: FastU64Map<BindGroupResource>,
        render_pipelines: FastU64Map<RenderPipelineResource>,
        compute_pipelines: FastU64Map<ComputePipelineResource>,
        command_encoders: FastU64Map<CommandEncoderResource>,
        render_passes: FastU64Map<RenderPassResource>,
        bundle_encoders: FastU64Map<render_bundle::Recording>,
        render_bundles: FastU64Map<(wgpu::RenderBundle, u64)>,
        empty_bundle: Option<(render_bundle::EmptyLayout, wgpu::RenderBundle)>,
        compute_passes: FastU64Map<ComputePassResource>,
        command_buffers: FastU64Map<CommandBufferResource>,
    }

    impl WebGpuResourceTable {
        fn next(&mut self) -> u64 {
            self.next_id = self.next_id.saturating_add(1).max(1);
            self.next_id
        }
    }

    fn estimated_texture_resource_bytes(texture: &TextureResource) -> u64 {
        estimated_texture_allocation_bytes(
            texture.width,
            texture.height,
            texture.depth_or_array_layers,
            texture.format,
            texture.mip_level_count,
            texture.sample_count,
        )
    }

    fn json_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
        value.get(key).and_then(Value::as_str)
    }

    fn json_bool(value: &Value, key: &str, fallback: bool) -> bool {
        value.get(key).and_then(Value::as_bool).unwrap_or(fallback)
    }

    fn value_u32(value: &Value, fallback: u32) -> u32 {
        if let Some(raw) = value.as_u64() {
            return raw.min(u64::from(u32::MAX)) as u32;
        }

        if let Some(raw) = value.as_f64() {
            if raw.is_finite() && raw >= 0.0 {
                return raw.floor().min(f64::from(u32::MAX)) as u32;
            }
        }

        fallback
    }

    fn json_u32(value: &Value, key: &str, fallback: u32) -> u32 {
        value
            .get(key)
            .map(|raw| value_u32(raw, fallback))
            .unwrap_or(fallback)
    }

    fn json_u64(value: &Value, key: &str, fallback: u64) -> u64 {
        value.get(key).and_then(Value::as_u64).unwrap_or(fallback)
    }

    fn json_f64(value: &Value, key: &str, fallback: f64) -> f64 {
        value.get(key).and_then(Value::as_f64).unwrap_or(fallback)
    }

    fn native_id(value: &Value) -> Option<u64> {
        value
            .get("$nativeId")
            .or_else(|| value.get("__nativeId"))
            .and_then(Value::as_u64)
    }

    fn parse_json(json: &str) -> Result<Value, String> {
        serde_json::from_str(json)
            .map_err(|error| format!("invalid WebGPU descriptor JSON: {error}"))
    }

    fn map_buffer_usage(bits: u32) -> wgpu::BufferUsages {
        let mut usage = wgpu::BufferUsages::empty();
        if bits & 0x0001 != 0 {
            usage |= wgpu::BufferUsages::MAP_READ;
        }
        if bits & 0x0002 != 0 {
            usage |= wgpu::BufferUsages::MAP_WRITE;
        }
        if bits & 0x0004 != 0 {
            usage |= wgpu::BufferUsages::COPY_SRC;
        }
        if bits & 0x0008 != 0 {
            usage |= wgpu::BufferUsages::COPY_DST;
        }
        if bits & 0x0010 != 0 {
            usage |= wgpu::BufferUsages::INDEX;
        }
        if bits & 0x0020 != 0 {
            usage |= wgpu::BufferUsages::VERTEX;
        }
        if bits & 0x0040 != 0 {
            usage |= wgpu::BufferUsages::UNIFORM;
        }
        if bits & 0x0080 != 0 {
            usage |= wgpu::BufferUsages::STORAGE;
        }
        if bits & 0x0100 != 0 {
            usage |= wgpu::BufferUsages::INDIRECT;
        }
        if bits & 0x0200 != 0 {
            usage |= wgpu::BufferUsages::QUERY_RESOLVE;
        }
        usage
    }

    fn map_texture_usage(bits: u32) -> wgpu::TextureUsages {
        let mut usage = wgpu::TextureUsages::empty();
        if bits & 0x01 != 0 {
            usage |= wgpu::TextureUsages::COPY_SRC;
        }
        if bits & 0x02 != 0 {
            usage |= wgpu::TextureUsages::COPY_DST;
        }
        if bits & 0x04 != 0 {
            usage |= wgpu::TextureUsages::TEXTURE_BINDING;
        }
        if bits & 0x08 != 0 {
            usage |= wgpu::TextureUsages::STORAGE_BINDING;
        }
        if bits & 0x10 != 0 {
            usage |= wgpu::TextureUsages::RENDER_ATTACHMENT;
        }
        usage
    }

    fn map_shader_stage(bits: u32) -> wgpu::ShaderStages {
        let mut stages = wgpu::ShaderStages::empty();
        if bits & 0x1 != 0 {
            stages |= wgpu::ShaderStages::VERTEX;
        }
        if bits & 0x2 != 0 {
            stages |= wgpu::ShaderStages::FRAGMENT;
        }
        if bits & 0x4 != 0 {
            stages |= wgpu::ShaderStages::COMPUTE;
        }
        stages
    }

    fn map_astc_block(block: &str) -> Option<wgpu::AstcBlock> {
        Some(match block {
            "4x4" => wgpu::AstcBlock::B4x4,
            "5x4" => wgpu::AstcBlock::B5x4,
            "5x5" => wgpu::AstcBlock::B5x5,
            "6x5" => wgpu::AstcBlock::B6x5,
            "6x6" => wgpu::AstcBlock::B6x6,
            "8x5" => wgpu::AstcBlock::B8x5,
            "8x6" => wgpu::AstcBlock::B8x6,
            "8x8" => wgpu::AstcBlock::B8x8,
            "10x5" => wgpu::AstcBlock::B10x5,
            "10x6" => wgpu::AstcBlock::B10x6,
            "10x8" => wgpu::AstcBlock::B10x8,
            "10x10" => wgpu::AstcBlock::B10x10,
            "12x10" => wgpu::AstcBlock::B12x10,
            "12x12" => wgpu::AstcBlock::B12x12,
            _ => return None,
        })
    }

    fn map_texture_format(format: &str) -> Option<wgpu::TextureFormat> {
        if let Some(block) = format
            .strip_prefix("astc-")
            .and_then(|value| value.strip_suffix("-unorm-srgb"))
            .and_then(map_astc_block)
        {
            return Some(wgpu::TextureFormat::Astc {
                block,
                channel: wgpu::AstcChannel::UnormSrgb,
            });
        }
        if let Some(block) = format
            .strip_prefix("astc-")
            .and_then(|value| value.strip_suffix("-unorm"))
            .and_then(map_astc_block)
        {
            return Some(wgpu::TextureFormat::Astc {
                block,
                channel: wgpu::AstcChannel::Unorm,
            });
        }

        Some(match format {
            "bc1-rgba-unorm" => wgpu::TextureFormat::Bc1RgbaUnorm,
            "bc1-rgba-unorm-srgb" => wgpu::TextureFormat::Bc1RgbaUnormSrgb,
            "bc2-rgba-unorm" => wgpu::TextureFormat::Bc2RgbaUnorm,
            "bc2-rgba-unorm-srgb" => wgpu::TextureFormat::Bc2RgbaUnormSrgb,
            "bc3-rgba-unorm" => wgpu::TextureFormat::Bc3RgbaUnorm,
            "bc3-rgba-unorm-srgb" => wgpu::TextureFormat::Bc3RgbaUnormSrgb,
            "bc4-r-unorm" => wgpu::TextureFormat::Bc4RUnorm,
            "bc4-r-snorm" => wgpu::TextureFormat::Bc4RSnorm,
            "bc5-rg-unorm" => wgpu::TextureFormat::Bc5RgUnorm,
            "bc5-rg-snorm" => wgpu::TextureFormat::Bc5RgSnorm,
            "bc6h-rgb-ufloat" => wgpu::TextureFormat::Bc6hRgbUfloat,
            "bc6h-rgb-float" => wgpu::TextureFormat::Bc6hRgbFloat,
            "bc7-rgba-unorm" => wgpu::TextureFormat::Bc7RgbaUnorm,
            "bc7-rgba-unorm-srgb" => wgpu::TextureFormat::Bc7RgbaUnormSrgb,
            "etc2-rgb8unorm" => wgpu::TextureFormat::Etc2Rgb8Unorm,
            "etc2-rgb8unorm-srgb" => wgpu::TextureFormat::Etc2Rgb8UnormSrgb,
            "etc2-rgb8a1unorm" => wgpu::TextureFormat::Etc2Rgb8A1Unorm,
            "etc2-rgb8a1unorm-srgb" => wgpu::TextureFormat::Etc2Rgb8A1UnormSrgb,
            "etc2-rgba8unorm" => wgpu::TextureFormat::Etc2Rgba8Unorm,
            "etc2-rgba8unorm-srgb" => wgpu::TextureFormat::Etc2Rgba8UnormSrgb,
            "eac-r11unorm" => wgpu::TextureFormat::EacR11Unorm,
            "eac-r11snorm" => wgpu::TextureFormat::EacR11Snorm,
            "eac-rg11unorm" => wgpu::TextureFormat::EacRg11Unorm,
            "eac-rg11snorm" => wgpu::TextureFormat::EacRg11Snorm,
            "r8unorm" => wgpu::TextureFormat::R8Unorm,
            "r8snorm" => wgpu::TextureFormat::R8Snorm,
            "r8uint" => wgpu::TextureFormat::R8Uint,
            "r8sint" => wgpu::TextureFormat::R8Sint,
            "r16uint" => wgpu::TextureFormat::R16Uint,
            "r16sint" => wgpu::TextureFormat::R16Sint,
            "r16float" => wgpu::TextureFormat::R16Float,
            "rg8unorm" => wgpu::TextureFormat::Rg8Unorm,
            "rg8snorm" => wgpu::TextureFormat::Rg8Snorm,
            "rg8uint" => wgpu::TextureFormat::Rg8Uint,
            "rg8sint" => wgpu::TextureFormat::Rg8Sint,
            "r32uint" => wgpu::TextureFormat::R32Uint,
            "r32sint" => wgpu::TextureFormat::R32Sint,
            "r32float" => wgpu::TextureFormat::R32Float,
            "rg16uint" => wgpu::TextureFormat::Rg16Uint,
            "rg16sint" => wgpu::TextureFormat::Rg16Sint,
            "rg16float" => wgpu::TextureFormat::Rg16Float,
            "rgba8unorm" => wgpu::TextureFormat::Rgba8Unorm,
            "rgba8unorm-srgb" => wgpu::TextureFormat::Rgba8UnormSrgb,
            "rgba8snorm" => wgpu::TextureFormat::Rgba8Snorm,
            "rgba8uint" => wgpu::TextureFormat::Rgba8Uint,
            "rgba8sint" => wgpu::TextureFormat::Rgba8Sint,
            "bgra8unorm" => wgpu::TextureFormat::Bgra8Unorm,
            "bgra8unorm-srgb" => wgpu::TextureFormat::Bgra8UnormSrgb,
            "rgb10a2uint" => wgpu::TextureFormat::Rgb10a2Uint,
            "rgb10a2unorm" => wgpu::TextureFormat::Rgb10a2Unorm,
            "rg11b10ufloat" => wgpu::TextureFormat::Rg11b10Ufloat,
            "rgb9e5ufloat" => wgpu::TextureFormat::Rgb9e5Ufloat,
            "rg32uint" => wgpu::TextureFormat::Rg32Uint,
            "rg32sint" => wgpu::TextureFormat::Rg32Sint,
            "rg32float" => wgpu::TextureFormat::Rg32Float,
            "rgba16uint" => wgpu::TextureFormat::Rgba16Uint,
            "rgba16sint" => wgpu::TextureFormat::Rgba16Sint,
            "rgba16float" => wgpu::TextureFormat::Rgba16Float,
            "rgba32uint" => wgpu::TextureFormat::Rgba32Uint,
            "rgba32sint" => wgpu::TextureFormat::Rgba32Sint,
            "rgba32float" => wgpu::TextureFormat::Rgba32Float,
            "stencil8" => wgpu::TextureFormat::Stencil8,
            "depth16unorm" => wgpu::TextureFormat::Depth16Unorm,
            "depth24plus" => wgpu::TextureFormat::Depth24Plus,
            "depth24plus-stencil8" => wgpu::TextureFormat::Depth24PlusStencil8,
            "depth32float" => wgpu::TextureFormat::Depth32Float,
            "depth32float-stencil8" => wgpu::TextureFormat::Depth32FloatStencil8,
            _ => return None,
        })
    }

    fn texture_format_bytes_per_pixel(format: wgpu::TextureFormat) -> Option<u32> {
        let (block_width, block_height) = format.block_dimensions();
        if block_width != 1 || block_height != 1 {
            return None;
        }

        format.block_copy_size(None)
    }

    fn div_ceil_u32(value: u32, divisor: u32) -> u32 {
        if divisor == 0 {
            return 0;
        }
        value.saturating_add(divisor - 1) / divisor
    }

    fn estimated_texture_allocation_bytes(
        width: u32,
        height: u32,
        depth_or_array_layers: u32,
        format: wgpu::TextureFormat,
        mip_level_count: u32,
        sample_count: u32,
    ) -> u64 {
        let Some(block_bytes) = format.block_copy_size(None) else {
            return 0;
        };
        let (block_width, block_height) = format.block_dimensions();

        let mut total = 0u64;
        let mips = mip_level_count.max(1);
        for mip in 0..mips {
            let mip_width = width.checked_shr(mip).unwrap_or(0).max(1);
            let mip_height = height.checked_shr(mip).unwrap_or(0).max(1);
            let mip_blocks_wide = div_ceil_u32(mip_width, block_width);
            let mip_blocks_high = div_ceil_u32(mip_height, block_height);
            total = total.saturating_add(
                u64::from(mip_blocks_wide)
                    .saturating_mul(u64::from(mip_blocks_high))
                    .saturating_mul(u64::from(depth_or_array_layers.max(1)))
                    .saturating_mul(u64::from(block_bytes)),
            );
        }

        total.saturating_mul(u64::from(sample_count.max(1)))
    }

    fn f32_to_f16_bits(value: f32) -> u16 {
        let bits = value.clamp(0.0, 1.0).to_bits();
        let sign = ((bits >> 16) & 0x8000) as u16;
        let exponent = ((bits >> 23) & 0xff) as i32 - 127 + 15;
        let mantissa = bits & 0x7fffff;

        if exponent <= 0 {
            if exponent < -10 {
                return sign;
            }
            let mantissa = mantissa | 0x800000;
            let shift = (14 - exponent) as u32;
            return sign | ((mantissa >> shift) as u16);
        }

        if exponent >= 31 {
            return sign | 0x7c00;
        }

        sign | ((exponent as u16) << 10) | (((mantissa + 0x1000) >> 13) as u16)
    }

    fn premultiply_u8(value: u8, alpha: u8) -> u8 {
        ((u32::from(value) * u32::from(alpha) + 127) / 255) as u8
    }

    fn unpremultiply_u8(value: u8, alpha: u8) -> u8 {
        if alpha == 0 {
            return 0;
        }

        let unpremultiplied = (u32::from(value) * 255 + u32::from(alpha) / 2) / u32::from(alpha);
        unpremultiplied.min(255) as u8
    }

    fn convert_alpha_mode(
        r: u8,
        g: u8,
        b: u8,
        a: u8,
        source_premultiplied_alpha: bool,
        destination_premultiplied_alpha: bool,
    ) -> [u8; 4] {
        if source_premultiplied_alpha == destination_premultiplied_alpha {
            return [r, g, b, a];
        }

        if destination_premultiplied_alpha {
            [
                premultiply_u8(r, a),
                premultiply_u8(g, a),
                premultiply_u8(b, a),
                a,
            ]
        } else {
            [
                unpremultiply_u8(r, a),
                unpremultiply_u8(g, a),
                unpremultiply_u8(b, a),
                a,
            ]
        }
    }

    fn can_borrow_external_image_upload(
        source_width: u32,
        source_origin_x: u32,
        source_origin_y: u32,
        copy_width: u32,
        flip_y: bool,
        source_premultiplied_alpha: bool,
        destination_premultiplied_alpha: bool,
        format: wgpu::TextureFormat,
    ) -> bool {
        !flip_y
            && source_origin_x == 0
            && source_origin_y == 0
            && copy_width == source_width
            && source_premultiplied_alpha == destination_premultiplied_alpha
            && matches!(
                format,
                wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rgba8UnormSrgb
            )
    }

    fn encode_external_image_upload(
        rgba: &[u8],
        source_width: u32,
        source_origin_x: u32,
        source_origin_y: u32,
        copy_width: u32,
        copy_height: u32,
        flip_y: bool,
        source_premultiplied_alpha: bool,
        destination_premultiplied_alpha: bool,
        format: wgpu::TextureFormat,
        reusable_upload: Option<Vec<u8>>,
    ) -> Result<(Cow<'_, [u8]>, u32), String> {
        let source_stride = source_width as usize * 4;
        let pixel_count = copy_width as usize * copy_height as usize;
        let bytes_per_pixel = texture_format_bytes_per_pixel(format).ok_or_else(|| {
            format!("copyExternalImageToTexture unsupported destination format {format:?}")
        })?;
        let upload_stride = copy_width as usize * bytes_per_pixel as usize;
        if can_borrow_external_image_upload(
            source_width,
            source_origin_x,
            source_origin_y,
            copy_width,
            flip_y,
            source_premultiplied_alpha,
            destination_premultiplied_alpha,
            format,
        ) {
            let upload_len = upload_stride * copy_height as usize;
            if rgba.len() < upload_len {
                return Err("external image RGBA data contained too few bytes".to_string());
            }
            EXTERNAL_IMAGE_UPLOAD_BORROWED_COUNT.fetch_add(1, Ordering::Relaxed);
            EXTERNAL_IMAGE_UPLOAD_BORROWED_BYTES.fetch_add(upload_len as u64, Ordering::Relaxed);
            return Ok((Cow::Borrowed(&rgba[..upload_len]), upload_stride as u32));
        }

        let mut upload = reusable_upload.unwrap_or_default();
        upload.resize(upload_stride * copy_height as usize, 0);

        let mut previous_source: Option<&[u8]> = None;
        for row in 0..copy_height as usize {
            let source_row = if flip_y {
                source_origin_y as usize + copy_height as usize - 1 - row
            } else {
                source_origin_y as usize + row
            };
            let source_start = source_row * source_stride;
            let upload_start = row * upload_stride;
            let first = source_start + source_origin_x as usize * 4;
            let source = &rgba[first..first + copy_width as usize * 4];
            // Flat canvas regions often repeat across adjacent scanlines. Identical
            // source bytes have identical output, even for flipped or cropped uploads.
            if previous_source == Some(source) {
                upload.copy_within(upload_start - upload_stride..upload_start, upload_start);
                continue;
            }
            previous_source = Some(source);
            if source_premultiplied_alpha == destination_premultiplied_alpha
                && matches!(format, wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rgba8UnormSrgb)
            {
                upload[upload_start..upload_start + upload_stride].copy_from_slice(source);
                continue;
            }
            for column in 0..copy_width as usize {
                let src = source_start + (source_origin_x as usize + column) * 4;
                let dst = upload_start + column * bytes_per_pixel as usize;
                let r = rgba[src];
                let g = rgba[src + 1];
                let b = rgba[src + 2];
                let a = rgba[src + 3];
                let [r, g, b, a] = convert_alpha_mode(
                    r,
                    g,
                    b,
                    a,
                    source_premultiplied_alpha,
                    destination_premultiplied_alpha,
                );
                match format {
                    wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rgba8UnormSrgb => {
                        upload[dst..dst + 4].copy_from_slice(&[r, g, b, a]);
                    }
                    wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => {
                        upload[dst..dst + 4].copy_from_slice(&[b, g, r, a]);
                    }
                    wgpu::TextureFormat::Rgba16Float => {
                        let values = [
                            f32_to_f16_bits(r as f32 / 255.0),
                            f32_to_f16_bits(g as f32 / 255.0),
                            f32_to_f16_bits(b as f32 / 255.0),
                            f32_to_f16_bits(a as f32 / 255.0),
                        ];
                        for (index, value) in values.iter().enumerate() {
                            upload[dst + index * 2..dst + index * 2 + 2]
                                .copy_from_slice(&value.to_le_bytes());
                        }
                    }
                    wgpu::TextureFormat::Rgba32Float => {
                        let values = [
                            r as f32 / 255.0,
                            g as f32 / 255.0,
                            b as f32 / 255.0,
                            a as f32 / 255.0,
                        ];
                        for (index, value) in values.iter().enumerate() {
                            upload[dst + index * 4..dst + index * 4 + 4]
                                .copy_from_slice(&value.to_le_bytes());
                        }
                    }
                    _ => {
                        return Err(format!(
                            "copyExternalImageToTexture unsupported destination format {format:?}"
                        ));
                    }
                }
            }
        }

        debug_assert_eq!(upload.len(), pixel_count * bytes_per_pixel as usize);
        EXTERNAL_IMAGE_UPLOAD_OWNED_COUNT.fetch_add(1, Ordering::Relaxed);
        EXTERNAL_IMAGE_UPLOAD_OWNED_BYTES.fetch_add(upload.len() as u64, Ordering::Relaxed);
        Ok((Cow::Owned(upload), upload_stride as u32))
    }

    fn depth_stencil_write_usage(format: wgpu::TextureFormat) -> wgpu::TextureUses {
        let mut usage = wgpu::TextureUses::empty();
        if format.has_depth_aspect() {
            usage |= wgpu::TextureUses::DEPTH_WRITE;
        }
        if format.has_stencil_aspect() {
            usage |= wgpu::TextureUses::STENCIL_WRITE;
        }
        usage
    }

    fn compatible_view_formats(format: wgpu::TextureFormat) -> Vec<wgpu::TextureFormat> {
        match format {
            wgpu::TextureFormat::Bgra8Unorm => vec![wgpu::TextureFormat::Bgra8UnormSrgb],
            wgpu::TextureFormat::Bgra8UnormSrgb => vec![wgpu::TextureFormat::Bgra8Unorm],
            wgpu::TextureFormat::Rgba8Unorm => vec![wgpu::TextureFormat::Rgba8UnormSrgb],
            wgpu::TextureFormat::Rgba8UnormSrgb => vec![wgpu::TextureFormat::Rgba8Unorm],
            _ => Vec::new(),
        }
    }

    fn map_texture_dimension(dimension: Option<&str>) -> wgpu::TextureDimension {
        match dimension.unwrap_or("2d") {
            "1d" => wgpu::TextureDimension::D1,
            "3d" => wgpu::TextureDimension::D3,
            _ => wgpu::TextureDimension::D2,
        }
    }

    fn map_texture_view_dimension(dimension: Option<&str>) -> Option<wgpu::TextureViewDimension> {
        Some(match dimension.unwrap_or("2d") {
            "1d" => wgpu::TextureViewDimension::D1,
            "2d" => wgpu::TextureViewDimension::D2,
            "2d-array" => wgpu::TextureViewDimension::D2Array,
            "cube" => wgpu::TextureViewDimension::Cube,
            "cube-array" => wgpu::TextureViewDimension::CubeArray,
            "3d" => wgpu::TextureViewDimension::D3,
            _ => return None,
        })
    }

    fn default_texture_view_dimension(texture: &TextureResource) -> wgpu::TextureViewDimension {
        match texture.dimension {
            wgpu::TextureDimension::D1 => wgpu::TextureViewDimension::D1,
            wgpu::TextureDimension::D2 if texture.depth_or_array_layers > 1 => {
                wgpu::TextureViewDimension::D2Array
            }
            wgpu::TextureDimension::D2 => wgpu::TextureViewDimension::D2,
            wgpu::TextureDimension::D3 => wgpu::TextureViewDimension::D3,
        }
    }

    fn map_texture_aspect(aspect: Option<&str>) -> wgpu::TextureAspect {
        match aspect.unwrap_or("all") {
            "depth-only" => wgpu::TextureAspect::DepthOnly,
            "stencil-only" => wgpu::TextureAspect::StencilOnly,
            _ => wgpu::TextureAspect::All,
        }
    }

    fn map_vertex_format(format: &str) -> Option<wgpu::VertexFormat> {
        Some(match format {
            "uint8x2" => wgpu::VertexFormat::Uint8x2,
            "uint8x4" => wgpu::VertexFormat::Uint8x4,
            "sint8x2" => wgpu::VertexFormat::Sint8x2,
            "sint8x4" => wgpu::VertexFormat::Sint8x4,
            "unorm8x2" => wgpu::VertexFormat::Unorm8x2,
            "unorm8x4" => wgpu::VertexFormat::Unorm8x4,
            "snorm8x2" => wgpu::VertexFormat::Snorm8x2,
            "snorm8x4" => wgpu::VertexFormat::Snorm8x4,
            "uint16x2" => wgpu::VertexFormat::Uint16x2,
            "uint16x4" => wgpu::VertexFormat::Uint16x4,
            "sint16x2" => wgpu::VertexFormat::Sint16x2,
            "sint16x4" => wgpu::VertexFormat::Sint16x4,
            "unorm16x2" => wgpu::VertexFormat::Unorm16x2,
            "unorm16x4" => wgpu::VertexFormat::Unorm16x4,
            "snorm16x2" => wgpu::VertexFormat::Snorm16x2,
            "snorm16x4" => wgpu::VertexFormat::Snorm16x4,
            "float16x2" => wgpu::VertexFormat::Float16x2,
            "float16x4" => wgpu::VertexFormat::Float16x4,
            "float32" => wgpu::VertexFormat::Float32,
            "float32x2" => wgpu::VertexFormat::Float32x2,
            "float32x3" => wgpu::VertexFormat::Float32x3,
            "float32x4" => wgpu::VertexFormat::Float32x4,
            "uint32" => wgpu::VertexFormat::Uint32,
            "uint32x2" => wgpu::VertexFormat::Uint32x2,
            "uint32x3" => wgpu::VertexFormat::Uint32x3,
            "uint32x4" => wgpu::VertexFormat::Uint32x4,
            "sint32" => wgpu::VertexFormat::Sint32,
            "sint32x2" => wgpu::VertexFormat::Sint32x2,
            "sint32x3" => wgpu::VertexFormat::Sint32x3,
            "sint32x4" => wgpu::VertexFormat::Sint32x4,
            _ => return None,
        })
    }

    fn map_index_format(format: &str) -> Option<wgpu::IndexFormat> {
        Some(match format {
            "uint16" => wgpu::IndexFormat::Uint16,
            "uint32" => wgpu::IndexFormat::Uint32,
            _ => return None,
        })
    }

    fn map_step_mode(step_mode: Option<&str>) -> wgpu::VertexStepMode {
        match step_mode.unwrap_or("vertex") {
            "instance" => wgpu::VertexStepMode::Instance,
            _ => wgpu::VertexStepMode::Vertex,
        }
    }

    fn map_primitive_topology(topology: Option<&str>) -> wgpu::PrimitiveTopology {
        match topology.unwrap_or("triangle-list") {
            "point-list" => wgpu::PrimitiveTopology::PointList,
            "line-list" => wgpu::PrimitiveTopology::LineList,
            "line-strip" => wgpu::PrimitiveTopology::LineStrip,
            "triangle-strip" => wgpu::PrimitiveTopology::TriangleStrip,
            _ => wgpu::PrimitiveTopology::TriangleList,
        }
    }

    fn map_front_face(front_face: Option<&str>) -> wgpu::FrontFace {
        match front_face.unwrap_or("ccw") {
            "cw" => wgpu::FrontFace::Cw,
            _ => wgpu::FrontFace::Ccw,
        }
    }

    fn map_cull_mode(cull_mode: Option<&str>) -> Option<wgpu::Face> {
        match cull_mode.unwrap_or("none") {
            "front" => Some(wgpu::Face::Front),
            "back" => Some(wgpu::Face::Back),
            _ => None,
        }
    }

    fn map_compare(compare: Option<&str>) -> Option<wgpu::CompareFunction> {
        Some(match compare? {
            "never" => wgpu::CompareFunction::Never,
            "less" => wgpu::CompareFunction::Less,
            "equal" => wgpu::CompareFunction::Equal,
            "less-equal" => wgpu::CompareFunction::LessEqual,
            "greater" => wgpu::CompareFunction::Greater,
            "not-equal" => wgpu::CompareFunction::NotEqual,
            "greater-equal" => wgpu::CompareFunction::GreaterEqual,
            "always" => wgpu::CompareFunction::Always,
            _ => return None,
        })
    }

    fn map_address_mode(mode: Option<&str>) -> wgpu::AddressMode {
        match mode.unwrap_or("clamp-to-edge") {
            "repeat" => wgpu::AddressMode::Repeat,
            "mirror-repeat" => wgpu::AddressMode::MirrorRepeat,
            _ => wgpu::AddressMode::ClampToEdge,
        }
    }

    fn map_filter_mode(mode: Option<&str>) -> wgpu::FilterMode {
        match mode.unwrap_or("nearest") {
            "linear" => wgpu::FilterMode::Linear,
            _ => wgpu::FilterMode::Nearest,
        }
    }

    fn map_mipmap_filter_mode(mode: Option<&str>) -> wgpu::MipmapFilterMode {
        match mode.unwrap_or("nearest") {
            "linear" => wgpu::MipmapFilterMode::Linear,
            _ => wgpu::MipmapFilterMode::Nearest,
        }
    }

    fn map_blend_factor(factor: Option<&str>) -> wgpu::BlendFactor {
        match factor.unwrap_or("one") {
            "zero" => wgpu::BlendFactor::Zero,
            "one" => wgpu::BlendFactor::One,
            "src" => wgpu::BlendFactor::Src,
            "one-minus-src" => wgpu::BlendFactor::OneMinusSrc,
            "src-alpha" => wgpu::BlendFactor::SrcAlpha,
            "one-minus-src-alpha" => wgpu::BlendFactor::OneMinusSrcAlpha,
            "dst" => wgpu::BlendFactor::Dst,
            "one-minus-dst" => wgpu::BlendFactor::OneMinusDst,
            "dst-alpha" => wgpu::BlendFactor::DstAlpha,
            "one-minus-dst-alpha" => wgpu::BlendFactor::OneMinusDstAlpha,
            "src-alpha-saturated" => wgpu::BlendFactor::SrcAlphaSaturated,
            "constant" => wgpu::BlendFactor::Constant,
            "one-minus-constant" => wgpu::BlendFactor::OneMinusConstant,
            "src1" => wgpu::BlendFactor::Src1,
            "one-minus-src1" => wgpu::BlendFactor::OneMinusSrc1,
            "src1-alpha" => wgpu::BlendFactor::Src1Alpha,
            "one-minus-src1-alpha" => wgpu::BlendFactor::OneMinusSrc1Alpha,
            _ => wgpu::BlendFactor::One,
        }
    }

    fn map_blend_operation(operation: Option<&str>) -> wgpu::BlendOperation {
        match operation.unwrap_or("add") {
            "subtract" => wgpu::BlendOperation::Subtract,
            "reverse-subtract" => wgpu::BlendOperation::ReverseSubtract,
            "min" => wgpu::BlendOperation::Min,
            "max" => wgpu::BlendOperation::Max,
            _ => wgpu::BlendOperation::Add,
        }
    }

    fn parse_blend_component(value: Option<&Value>) -> wgpu::BlendComponent {
        let Some(value) = value else {
            return wgpu::BlendComponent::REPLACE;
        };
        wgpu::BlendComponent {
            src_factor: map_blend_factor(json_str(value, "srcFactor")),
            dst_factor: map_blend_factor(json_str(value, "dstFactor")),
            operation: map_blend_operation(json_str(value, "operation")),
        }
    }

    fn parse_blend_state(value: Option<&Value>) -> Option<wgpu::BlendState> {
        let value = value?;
        Some(wgpu::BlendState {
            color: parse_blend_component(value.get("color")),
            alpha: parse_blend_component(value.get("alpha")),
        })
    }

    fn parse_color(value: Option<&Value>) -> wgpu::Color {
        let Some(value) = value else {
            return wgpu::Color::BLACK;
        };
        if let Some(array) = value.as_array() {
            return wgpu::Color {
                r: array.get(0).and_then(Value::as_f64).unwrap_or(0.0),
                g: array.get(1).and_then(Value::as_f64).unwrap_or(0.0),
                b: array.get(2).and_then(Value::as_f64).unwrap_or(0.0),
                a: array.get(3).and_then(Value::as_f64).unwrap_or(1.0),
            };
        }
        wgpu::Color {
            r: json_f64(value, "r", 0.0),
            g: json_f64(value, "g", 0.0),
            b: json_f64(value, "b", 0.0),
            a: json_f64(value, "a", 1.0),
        }
    }

    fn parse_extent3d(value: &Value) -> wgpu::Extent3d {
        let size = parse_copy_extent3d(value);
        wgpu::Extent3d {
            width: size.width.max(1), height: size.height.max(1), depth_or_array_layers: size.depth_or_array_layers.max(1),
        }
    }

    fn parse_copy_extent3d(value: &Value) -> wgpu::Extent3d {
        let component = |key: &str, index: usize| {
            value.get(key).or_else(|| value.get(index)).map_or(1, |v| value_u32(v, 1))
        };
        wgpu::Extent3d {
            width: component("width", 0), height: component("height", 1), depth_or_array_layers: component("depthOrArrayLayers", 2),
        }
    }

    fn parse_origin3d(value: Option<&Value>) -> wgpu::Origin3d {
        let Some(value) = value else {
            return wgpu::Origin3d::ZERO;
        };
        if let Some(array) = value.as_array() {
            return wgpu::Origin3d {
                x: array.get(0).and_then(Value::as_u64).unwrap_or(0) as u32,
                y: array.get(1).and_then(Value::as_u64).unwrap_or(0) as u32,
                z: array.get(2).and_then(Value::as_u64).unwrap_or(0) as u32,
            };
        }
        wgpu::Origin3d {
            x: json_u32(value, "x", 0),
            y: json_u32(value, "y", 0),
            z: json_u32(value, "z", 0),
        }
    }

    fn parse_buffer_layout(value: &Value) -> wgpu::TexelCopyBufferLayout {
        wgpu::TexelCopyBufferLayout {
            offset: json_u64(value, "offset", 0),
            bytes_per_row: value
                .get("bytesPerRow")
                .and_then(Value::as_u64)
                .map(|raw| raw.min(u64::from(u32::MAX)) as u32),
            rows_per_image: value
                .get("rowsPerImage")
                .and_then(Value::as_u64)
                .map(|raw| raw.min(u64::from(u32::MAX)) as u32),
        }
    }

    fn encode_canvas_presentation(
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        destination: &wgpu::Texture,
        blitter: &mut Option<(wgpu::TextureFormat, wgpu::util::TextureBlitter)>,
    ) {
        if source.size() == destination.size()
            && source.format().remove_srgb_suffix() == destination.format().remove_srgb_suffix()
            && destination.usage().contains(wgpu::TextureUsages::COPY_DST)
        {
            encoder.copy_texture_to_texture(
                source.as_image_copy(),
                destination.as_image_copy(),
                source.size(),
            );
            return;
        }

        // Canvas backing dimensions need not match the native drawable (DPR,
        // hardware scaling, window resizing). Present the whole image at its size.
        let format = destination.format();
        if blitter.as_ref().map(|(cached, _)| *cached) != Some(format) {
            *blitter = Some((format, wgpu::util::TextureBlitter::new(device, format)));
        }
        blitter.as_ref().unwrap().1.copy(
            device,
            encoder,
            &source.create_view(&wgpu::TextureViewDescriptor::default()),
            &destination.create_view(&wgpu::TextureViewDescriptor::default()),
        );
    }

    impl InteropBackendContext {
        pub(super) fn device_queue(&self) -> super::RendererDeviceQueue {
            (self.runtime.device.clone(), self.runtime.queue.clone())
        }

        pub fn create(config: LocalBootstrapConfig) -> Result<Self, String> {
            let runtime = LocalRuntimeState::bootstrap(config)?;
            #[cfg(target_os = "android")]
            let needs_layered_depth_clear = {
                let info = runtime.adapter.get_info();
                crate::xr_direct_depth_clear::affected_driver(info.vendor, info.device, &info.driver_info)
            };
            let render_target_format = runtime.render_target_format;
            let staging_belt = wgpu::util::StagingBelt::new(runtime.device.clone(), 1024 * 1024);
            let pipeline_cache = runtime.device.features().contains(wgpu::Features::PIPELINE_CACHE).then(|| {
                // SAFETY: the initial cache is empty; no driver binary data is imported.
                unsafe {
                    runtime.device.create_pipeline_cache(&wgpu::PipelineCacheDescriptor {
                        label: Some("Renderer pipeline cache"),
                        data: None,
                        fallback: true,
                    })
                }
            });
            Ok(Self {
                runtime,
                resources: WebGpuResourceTable::default(),
                pipeline_compiler: None,
                pipeline_cache,
                offscreen_texture: None,
                offscreen_view: None,
                offscreen_width: 0,
                offscreen_height: 0,
                offscreen_format: render_target_format,
                canvas_targets: FastU64Map::default(),
                current_surface_frame: None,
                current_surface_frame_submitted: false,
                direct_canvas_id: None,
                direct_texture_id: None,
                current_canvas_texture: None,
                current_canvas_texture_id: None,
                current_canvas_id: None,
                presentation_blitter: None,
                #[cfg(target_os = "android")]
                eye_resolvers: HashMap::new(),
                #[cfg(target_os = "android")]
                warp_writes: None,
                #[cfg(target_os = "android")]
                xr_depth_clears: HashMap::new(),
                #[cfg(target_os = "android")]
                needs_layered_depth_clear,
                #[cfg(target_os = "android")]
                eye_timer: Default::default(),
                canvas_snapshots: Default::default(),
                progress_worker: None,
                presentation_damage: Default::default(),
                staging_belt,
                pending_buffer_writes: Vec::new(),
                free_buffer_write_data: Vec::new(),
                free_external_image_upload_data: Vec::new(),
                openxr_pacer: crate::OpenXrAdaptivePacer::default(),
            })
        }

        pub fn resolved_adapter_info(&self) -> &AdapterProbeInfo {
            &self.runtime.resolved_adapter_info
        }

        pub fn used_fallback_adapter(&self) -> bool {
            self.runtime.used_fallback_adapter
        }

        pub fn estimated_gpu_memory_bytes(&self) -> u64 {
            estimated_gpu_memory_bytes()
        }

        fn encode_pending_buffer_writes(&mut self, encoder: &mut wgpu::CommandEncoder) -> bool {
            if self.pending_buffer_writes.is_empty() {
                return false;
            }

            let mut writes = std::mem::take(&mut self.pending_buffer_writes);
            for write in writes.drain(..) {
                let Some(size) = wgpu::BufferSize::new(write.data.len() as u64) else {
                    self.recycle_buffer_write_data(write.data);
                    continue;
                };
                let mut staging =
                    self.staging_belt
                        .write_buffer(encoder, &write.buffer, write.offset, size);
                staging.copy_from_slice(&write.data);
                self.recycle_buffer_write_data(write.data);
            }
            self.pending_buffer_writes = writes;

            true
        }

        fn take_buffer_write_data(&mut self, data: &[u8]) -> Vec<u8> {
            let mut owned = self
                .free_buffer_write_data
                .iter()
                .position(|buffer| buffer.capacity() >= data.len())
                .map(|index| self.free_buffer_write_data.swap_remove(index))
                .unwrap_or_else(|| Vec::with_capacity(data.len()));
            owned.clear();
            owned.extend_from_slice(data);
            owned
        }

        fn recycle_buffer_write_data(&mut self, mut data: Vec<u8>) {
            if data.capacity() > MAX_RETAINED_BUFFER_WRITE_DATA_BYTES
                || self.free_buffer_write_data.len() >= MAX_RETAINED_BUFFER_WRITE_DATA_BUFFERS
            {
                return;
            }

            data.clear();
            self.free_buffer_write_data.push(data);
        }

        fn take_external_image_upload_data(&mut self, len: usize) -> Vec<u8> {
            self.free_external_image_upload_data
                .iter()
                .position(|buffer| buffer.capacity() >= len)
                .map(|index| self.free_external_image_upload_data.swap_remove(index))
                .unwrap_or_else(|| Vec::with_capacity(len))
        }

        fn recycle_external_image_upload_data(&mut self, data: Vec<u8>) {
            if data.capacity() > MAX_RETAINED_EXTERNAL_IMAGE_UPLOAD_BYTES
                || self.free_external_image_upload_data.len()
                    >= MAX_RETAINED_EXTERNAL_IMAGE_UPLOAD_BUFFERS
            {
                return;
            }

            self.free_external_image_upload_data.push(data);
        }

        fn submit_pending_buffer_writes(&mut self, label: &str) {
            if self.pending_buffer_writes.is_empty() {
                return;
            }

            let trace = profile_trace_enabled();
            let trace_count = if trace {
                self.pending_buffer_writes.len()
            } else {
                0
            };
            let trace_bytes = if trace {
                self.pending_buffer_writes
                    .iter()
                    .fold(0usize, |acc, write| acc.saturating_add(write.data.len()))
            } else {
                0
            };
            let trace_start = if trace { Some(Instant::now()) } else { None };
            let mut encoder =
                self.runtime
                    .device
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("babylon-native-webgpu.staged-buffer-writes"),
                    });
            let trace_after_encoder = trace_start.as_ref().map(|_| Instant::now());
            if self.encode_pending_buffer_writes(&mut encoder) {
                let trace_after_encode = trace_start.as_ref().map(|_| Instant::now());
                self.staging_belt.finish();
                let trace_after_finish = trace_start.as_ref().map(|_| Instant::now());
                if staging_trace_enabled() {
                    eprintln!("NativeWebGPU staging submit: {label}");
                }
                self.runtime.queue.submit(Some(encoder.finish()));
                let trace_after_submit = trace_start.as_ref().map(|_| Instant::now());
                self.staging_belt.recall();
                if let (
                    Some(start),
                    Some(after_encoder),
                    Some(after_encode),
                    Some(after_finish),
                    Some(after_submit),
                ) = (
                    trace_start,
                    trace_after_encoder,
                    trace_after_encode,
                    trace_after_finish,
                    trace_after_submit,
                ) {
                    let after_recall = Instant::now();
                    eprintln!(
                        "NativeWebGPU profile stagedBufferWrites label={} count={} bytes={} createEncoderUs={} encodeUs={} finishUs={} submitUs={} recallUs={} totalUs={}",
                        label,
                        trace_count,
                        trace_bytes,
                        elapsed_us(start, after_encoder),
                        elapsed_us(after_encoder, after_encode),
                        elapsed_us(after_encode, after_finish),
                        elapsed_us(after_finish, after_submit),
                        elapsed_us(after_submit, after_recall),
                        elapsed_us(start, after_recall)
                    );
                }
            }
        }

        pub fn install_debug_texture(&mut self, width: u32, height: u32, rgba: &[u8]) -> bool {
            if self.current_canvas_texture.is_none() {
                return false;
            }
            let width = width.max(1);
            let height = height.max(1);
            let expected_len = width as usize * height as usize * 4;
            if rgba.len() < expected_len {
                return false;
            }
            self.submit_pending_buffer_writes("install_debug_texture");
            let Some(texture) = self.current_canvas_texture.as_ref() else {
                return false;
            };
            self.runtime.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &rgba[..expected_len],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(width.saturating_mul(4)),
                    rows_per_image: Some(height),
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
            self.presentation_damage.invalidate();
            true
        }

        pub fn resize(&mut self, width: u32, height: u32) {
            let (width, height) = self.runtime.clamped_extent(width, height);
            self.expire_direct_texture();
            self.current_surface_frame = None;
            self.current_surface_frame_submitted = false;
            // Host drawable size and individual canvas backing sizes are independent.
            self.runtime.reconfigure_surface(width, height);
            self.presentation_damage.invalidate();
        }

        pub fn render(
            &mut self,
            _draw_enabled: bool,
            screenshot_requested: bool,
        ) -> Result<Option<ScreenshotData>, String> {
            let screenshot = if screenshot_requested {
                let source = self
                    .current_canvas_texture
                    .as_ref()
                    .or_else(|| self.offscreen_texture.as_ref());
                if webgpu_trace_enabled() {
                    eprintln!(
                        "NativeWebGPU trace screenshotSource: currentCanvasId={:?} hasCurrent={} hasOffscreen={} size={}x{}",
                        self.current_canvas_texture_id,
                        self.current_canvas_texture.is_some(),
                        self.offscreen_texture.is_some(),
                        self.runtime.width,
                        self.runtime.height
                    );
                }
                if let Some(source_texture) = source {
                    let mut encoder = self.runtime.device.create_command_encoder(
                        &wgpu::CommandEncoderDescriptor {
                            label: Some("babylon-native-webgpu.screenshot-encoder"),
                        },
                    );
                    let capture_target = if source_texture.width() != self.runtime.width
                        || source_texture.height() != self.runtime.height
                    {
                        let texture = self.runtime.device.create_texture(&wgpu::TextureDescriptor {
                            label: Some("babylon-native-webgpu.screenshot-scaled"),
                            size: wgpu::Extent3d {
                                width: self.runtime.width,
                                height: self.runtime.height,
                                depth_or_array_layers: 1,
                            },
                            mip_level_count: 1,
                            sample_count: 1,
                            dimension: wgpu::TextureDimension::D2,
                            format: source_texture.format(),
                            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                                | wgpu::TextureUsages::COPY_SRC,
                            view_formats: &[],
                            texture_binding_view_dimension: None,
                        });
                        encode_canvas_presentation(
                            &self.runtime.device,
                            &mut encoder,
                            source_texture,
                            &texture,
                            &mut self.presentation_blitter,
                        );
                        Some(texture)
                    } else {
                        None
                    };
                    let source_texture = capture_target.as_ref().unwrap_or(source_texture);
                    let (staging_buffer, padded_bytes_per_row, unpadded_bytes_per_row) =
                        copy_texture_to_readback_buffer(
                            &self.runtime.device,
                            &mut encoder,
                            source_texture,
                            source_texture.width(),
                            source_texture.height(),
                            source_texture.format(),
                        )?;
                    self.runtime.queue.submit(Some(encoder.finish()));
                    Some(map_readback_buffer_to_rgba(
                        &self.runtime.device,
                        &staging_buffer,
                        padded_bytes_per_row,
                        unpadded_bytes_per_row,
                        source_texture.width(),
                        source_texture.height(),
                        source_texture.format(),
                        false,
                    )?)
                } else {
                    None
                }
            } else {
                None
            };

            static SKIP_UNCHANGED: OnceLock<bool> = OnceLock::new();
            if super::window_presentation_suspended() {
                self.expire_direct_texture();
                self.current_surface_frame = None;
                self.current_surface_frame_submitted = false;
                let _ = self.runtime.device.poll(wgpu::PollType::Poll);
                return Ok(screenshot);
            }
            let skip_unchanged = *SKIP_UNCHANGED.get_or_init(|| {
                std::env::var("BABYLON_NATIVE_WEBGPU_PROFILE_SKIP_UNCHANGED_PRESENT").as_deref() != Ok("0")
            });
            if let Some(frame) = self.current_surface_frame.take() {
                let mut encoder = self.runtime.device.create_command_encoder(
                    &wgpu::CommandEncoderDescriptor {
                        label: Some("babylon-native-webgpu.present-direct"),
                    },
                );
                // A different canvas can become the displayed source after acquisition.
                if self.current_canvas_texture_id != self.direct_texture_id {
                    if let Some(source) = self.offscreen_texture.as_ref() {
                        encode_canvas_presentation(
                            &self.runtime.device, &mut encoder, source, &frame.texture,
                            &mut self.presentation_blitter,
                        );
                    }
                }
                submit_and_present(
                    &self.runtime.device, &self.runtime.queue,
                    &mut self.runtime.presentation_retirement, encoder.finish(), Some(frame),
                );
                self.presentation_damage.presented();
                self.expire_direct_texture();
            } else if skip_unchanged && !self.presentation_damage.is_pending() {
                // Keep asynchronous callbacks and resource retirement progressing when idle.
                let _ = self.runtime.device.poll(wgpu::PollType::Poll);
            } else if self.runtime.surface.is_some() && self.offscreen_texture.is_some() {
                if let (Some(surface), Some(source_texture)) = (
                    self.runtime.surface.as_ref(),
                    self.offscreen_texture.as_ref(),
                ) {
                    match surface.get_current_texture() {
                        wgpu::CurrentSurfaceTexture::Success(frame)
                        | wgpu::CurrentSurfaceTexture::Suboptimal(frame) => {
                            let mut encoder = self.runtime.device.create_command_encoder(
                                &wgpu::CommandEncoderDescriptor {
                                    label: Some("babylon-native-webgpu.present-offscreen"),
                                },
                            );
                            encode_canvas_presentation(
                                &self.runtime.device,
                                &mut encoder,
                                source_texture,
                                &frame.texture,
                                &mut self.presentation_blitter,
                            );
                            submit_and_present(
                                &self.runtime.device,
                                &self.runtime.queue,
                                &mut self.runtime.presentation_retirement,
                                encoder.finish(),
                                Some(frame),
                            );
                            self.presentation_damage.presented();
                        }
                        wgpu::CurrentSurfaceTexture::Lost
                        | wgpu::CurrentSurfaceTexture::Outdated
                        | wgpu::CurrentSurfaceTexture::Validation => {
                            self.runtime
                                .reconfigure_surface(self.runtime.width, self.runtime.height);
                        }
                        wgpu::CurrentSurfaceTexture::Timeout
                        | wgpu::CurrentSurfaceTexture::Occluded => {}
                    }
                }
            }
            self.current_surface_frame = None;
            self.current_surface_frame_submitted = false;

            Ok(screenshot)
        }

        pub fn create_buffer(
            &mut self,
            size: u64,
            usage: u32,
            mapped_at_creation: bool,
        ) -> Result<u64, String> {
            let id = self.resources.next();
            if usage & !0x03ff != 0 {
                return Err(format!("GPUBuffer usage contains unknown flags: {usage:#x}"));
            }
            let effective_size = size;
            let buffer = self.runtime.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("babylon-native-webgpu.web-buffer"),
                size: effective_size,
                usage: map_buffer_usage(usage),
                mapped_at_creation,
            });
            self.resources.buffers.insert(
                id,
                BufferResource {
                    buffer,
                    size: effective_size,
                    mapped: mapped_at_creation,
                    mapped_for_write: mapped_at_creation,
                    write_map_shadow: Vec::new(),
                },
            );
            add_estimated_gpu_memory_bytes(effective_size);
            if webgpu_memory_trace_enabled() && effective_size >= 8 * 1024 * 1024 {
                let total = self.estimated_gpu_memory_bytes();
                eprintln!(
                    "NativeWebGPU memory createBuffer id={} size={} ({:.1} MiB) usage=0x{:x} mapped={} liveEstimated={} ({:.1} MiB)",
                    id,
                    effective_size,
                    bytes_to_mib(effective_size),
                    usage,
                    mapped_at_creation,
                    total,
                    bytes_to_mib(total)
                );
            }
            Ok(id)
        }

        pub fn write_mapped_ranges(
            &mut self,
            buffer_id: u64,
            mapped_offset: u64,
            mapped_size: u64,
            ranges: &[super::BabylonWgpuMappedRangeWrite],
        ) -> Result<(), String> {
            let (buffer, buffer_size, was_mapped) = {
                let resource = self
                    .resources
                    .buffers
                    .get(&buffer_id)
                    .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?;
                (resource.buffer.clone(), resource.size, resource.mapped)
            };

            let mapped_end = mapped_offset
                .checked_add(mapped_size)
                .ok_or_else(|| "GPUBuffer mapped range overflowed".to_string())?;
            if mapped_end > buffer_size {
                return Err(format!(
                    "GPUBuffer mapped range [{mapped_offset}, {mapped_end}) exceeds buffer size {buffer_size}"
                ));
            }

            for range in ranges {
                let range_end = range
                    .offset
                    .checked_add(range.data_len as u64)
                    .ok_or_else(|| "GPUBuffer mapped write range overflowed".to_string())?;
                if range.offset < mapped_offset || range_end > mapped_end {
                    return Err(format!(
                        "GPUBuffer mapped write range [{}, {}) is outside [{mapped_offset}, {mapped_end})",
                        range.offset, range_end
                    ));
                }
            }

            let resource = self.resources.buffers.get_mut(&buffer_id).unwrap();
            let shadow = &mut resource.write_map_shadow;
            if buffer.usage().contains(wgpu::BufferUsages::MAP_WRITE) {
                let written_end = ranges.iter().filter(|range| range.data_len != 0)
                    .map(|range| range.offset + range.data_len as u64).max().unwrap_or(0);
                let written_end = usize::try_from(written_end).map_err(|error| error.to_string())?;
                if written_end > shadow.len() {
                    shadow.try_reserve_exact(written_end - shadow.len()).map_err(|error| error.to_string())?;
                    shadow.resize(written_end, 0);
                }
            }

            if !was_mapped && mapped_size > 0 {
                let slice = buffer.slice(mapped_offset..mapped_end);
                let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
                slice.map_async(wgpu::MapMode::Write, move |result| {
                    let _ = tx.send(result.map_err(|error| error.to_string()));
                });
                self.runtime
                    .device
                    .poll(wgpu::PollType::wait_indefinitely())
                    .map_err(|error| {
                        format!("GPUBuffer.unmap write mapping poll failed: {error}")
                    })?;
                match rx.recv() {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => {
                        return Err(format!("GPUBuffer.unmap write mapping failed: {error}"))
                    }
                    Err(error) => {
                        return Err(format!(
                            "GPUBuffer.unmap write mapping channel failed: {error}"
                        ))
                    }
                }
            }

            for range in ranges {
                if range.data_len == 0 {
                    continue;
                }

                let range_end = range.offset + range.data_len as u64;
                let source = unsafe { std::slice::from_raw_parts(range.data, range.data_len) };
                let mut mapped = buffer
                    .slice(range.offset..range_end)
                    .get_mapped_range_mut()
                    .map_err(|error| format!("mapped range unavailable: {error}"))?;
                mapped.copy_from_slice(source);
                if !shadow.is_empty() {
                    shadow[range.offset as usize..range_end as usize].copy_from_slice(source);
                }
            }

            if was_mapped || mapped_size > 0 {
                buffer.unmap();
            }
            if let Some(resource) = self.resources.buffers.get_mut(&buffer_id) {
                resource.mapped = false;
                resource.mapped_for_write = false;
            }
            Ok(())
        }

        pub fn write_buffer(
            &mut self,
            buffer_id: u64,
            offset: u64,
            data: &[u8],
        ) -> Result<(), String> {
            let target_buffer = {
                let buffer = self
                    .resources
                    .buffers
                    .get_mut(&buffer_id)
                    .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?;
                if !buffer.buffer.usage().contains(wgpu::BufferUsages::COPY_DST)
                    || !offset.is_multiple_of(wgpu::COPY_BUFFER_ALIGNMENT)
                    || !(data.len() as u64).is_multiple_of(wgpu::COPY_BUFFER_ALIGNMENT)
                    || offset > buffer.size
                    || data.len() as u64 > buffer.size - offset
                {
                    return Err("GPUQueue.writeBuffer requires COPY_DST usage and an aligned, in-bounds destination range".into());
                }
                if !buffer.mapped {
                    buffer.buffer.clone()
                } else {
                    let start = offset.min(buffer.size);
                    let available = buffer.size.saturating_sub(start);
                    let copy_len = (data.len() as u64).min(available) as usize;
                    if copy_len > 0 {
                        let end = start + copy_len as u64;
                        let mut mapped = buffer
                            .buffer
                            .slice(start..end)
                            .get_mapped_range_mut()
                            .map_err(|error| format!("mapped range unavailable: {error}"))?;
                        mapped.copy_from_slice(&data[..copy_len]);
                        drop(mapped);
                    }
                    buffer.buffer.unmap();
                    buffer.mapped = false;
                    buffer.mapped_for_write = false;
                    return Ok(());
                }
            };

            if data.is_empty() {
                return Ok(());
            }
            let data_size = data.len() as u64;
            if offset.is_multiple_of(wgpu::COPY_BUFFER_ALIGNMENT)
                && data_size.is_multiple_of(wgpu::COPY_BUFFER_ALIGNMENT)
            {
                if wgpu::BufferSize::new(data_size).is_none() {
                    return Ok(());
                }
                let data = self.take_buffer_write_data(data);
                self.pending_buffer_writes.push(PendingBufferWrite {
                    buffer: target_buffer,
                    offset,
                    data,
                });
            } else {
                self.submit_pending_buffer_writes("unaligned write_buffer");
                self.runtime
                    .queue
                    .write_buffer(&target_buffer, offset, data);
            }
            Ok(())
        }

        // A headless device must also progress callbacks. Coalesce wakeups without
        // holding the renderer mutex, owning JS references, or spawning a thread per map.
        fn progress_worker(&mut self) -> Result<std::sync::mpsc::SyncSender<()>, String> {
            if let Some(worker) = &self.progress_worker { return Ok(worker.clone()); }
            let (wake, pending) = std::sync::mpsc::sync_channel(1);
            let device = self.runtime.device.clone();
            std::thread::Builder::new().name("WebGPU completions".into()).spawn(move || {
                while pending.recv().is_ok() {
                    let _ = device.poll(wgpu::PollType::wait_indefinitely());
                }
            }).map_err(|error| error.to_string())?;
            self.progress_worker = Some(wake.clone());
            Ok(wake)
        }

        pub fn notify_work_done(&mut self, completed: extern "C" fn(usize, bool), context: usize) -> Result<(), String> {
            self.submit_pending_buffer_writes("on_submitted_work_done");
            let wake = self.progress_worker()?;
            self.runtime.queue.on_submitted_work_done(move || completed(context, true));
            let _ = wake.try_send(());
            Ok(())
        }

        pub fn begin_map(&mut self, id: u64, mode: u32, offset: u64, size: u64, completed: extern "C" fn(usize, bool), context: usize) -> Result<(), String> {
            self.submit_pending_buffer_writes("map_buffer");
            let wake = self.progress_worker()?;
            let resource = self.resources.buffers.get_mut(&id)
                .ok_or_else(|| format!("GPUBuffer {id} was not found"))?;
            let mode = match mode {
                1 => wgpu::MapMode::Read,
                2 => wgpu::MapMode::Write,
                _ => return Err("Invalid GPUMapMode".into()),
            };
            resource.mapped_for_write = mode == wgpu::MapMode::Write;
            resource.buffer.map_async(mode, offset..offset + size, move |result| {
                completed(context, result.is_ok());
            });
            let _ = wake.try_send(());
            Ok(())
        }

        pub fn finish_map(&mut self, id: u64) -> Result<(), String> {
            let resource = self.resources.buffers.get_mut(&id)
                .ok_or_else(|| format!("GPUBuffer {id} was not found"))?;
            resource.mapped = true;
            Ok(())
        }

        pub fn unmap_buffer(&mut self, id: u64) {
            if let Some(resource) = self.resources.buffers.get_mut(&id) {
                resource.buffer.unmap();
                resource.mapped = false;
                resource.mapped_for_write = false;
            }
        }

        pub fn read_buffer(
            &mut self,
            buffer_id: u64,
            offset: u64,
            output: &mut [u8],
        ) -> Result<(), String> {
            if output.is_empty() {
                return Ok(());
            }

            let buffer_resource = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?;
            let start = offset.min(buffer_resource.size);
            let available = buffer_resource.size.saturating_sub(start);
            let copy_len = (output.len() as u64).min(available) as usize;
            if copy_len == 0 {
                return Ok(());
            }

            let end = start + copy_len as u64;
            let slice = buffer_resource.buffer.slice(start..end);
            if buffer_resource.mapped {
                if buffer_resource.mapped_for_write {
                    let shadow = &buffer_resource.write_map_shadow;
                    let len = copy_len.min(shadow.len().saturating_sub(start as usize));
                    if len > 0 {
                        output[..len].copy_from_slice(&shadow[start as usize..start as usize + len]);
                    }
                    output[len..copy_len].fill(0);
                    return Ok(());
                }
                let mapped = slice.get_mapped_range().map_err(|error| error.to_string())?;
                output[..copy_len].copy_from_slice(&mapped[..copy_len]);
                return Ok(());
            }
            let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
            slice.map_async(wgpu::MapMode::Read, move |result| {
                let _ = tx.send(result.map_err(|error| error.to_string()));
            });
            self.runtime
                .device
                .poll(wgpu::PollType::wait_indefinitely())
                .map_err(|error| format!("GPUBuffer.getMappedRange poll failed: {error}"))?;
            match rx.recv() {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    return Err(format!(
                        "GPUBuffer.getMappedRange map_async failed: {error}"
                    ))
                }
                Err(error) => {
                    return Err(format!(
                        "GPUBuffer.getMappedRange map_async channel failed: {error}"
                    ))
                }
            }

            let mapped = slice
                .get_mapped_range()
                .map_err(|error| format!("mapped range unavailable: {error}"))?;
            output[..copy_len].copy_from_slice(&mapped[..copy_len]);
            drop(mapped);
            buffer_resource.buffer.unmap();
            Ok(())
        }

        pub fn create_texture(&mut self, descriptor_json: &str) -> Result<u64, String> {
            let descriptor = parse_json(descriptor_json)?;
            let size = descriptor
                .get("size")
                .map(parse_extent3d)
                .unwrap_or(wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                });
            let format_text = json_str(&descriptor, "format").unwrap_or("rgba8unorm");
            let format = map_texture_format(format_text)
                .ok_or_else(|| format!("unsupported GPUTexture format '{format_text}'"))?;
            let usage = map_texture_usage(json_u32(&descriptor, "usage", 0x10));
            let view_formats = descriptor.get("viewFormats").and_then(Value::as_array)
                .into_iter().flatten()
                .map(|value| value.as_str().and_then(map_texture_format)
                    .ok_or_else(|| format!("unsupported GPUTexture view format {value}")))
                .collect::<Result<Vec<_>, _>>()?;
            let mip_level_count = json_u32(&descriptor, "mipLevelCount", 1).max(1);
            let sample_count = json_u32(&descriptor, "sampleCount", 1).max(1);
            let label = json_str(&descriptor, "label").map(str::to_owned);
            let dimension = map_texture_dimension(json_str(&descriptor, "dimension"));
            // `transient` asks for an attachment that never leaves tile memory
            // (Metal's MTLStorageModeMemoryless). Only meaningful for
            // render-attachment-only textures that are never sampled, read
            // back, or copied -- notably the XR depth buffer.
            let transient = json_bool(&descriptor, "transient", false);
            // wgpu maps TRANSIENT_ATTACHMENT to memoryless storage where the backend
            // has it (MTLStorageModeMemoryless on Apple GPUs), and validates that
            // such an attachment is only ever cleared and discarded. It is only
            // legal together with RENDER_ATTACHMENT, so any other usage mix keeps
            // an ordinary allocation.
            let usage = if transient && usage == wgpu::TextureUsages::RENDER_ATTACHMENT {
                eprintln!(
                    "NativeWebGPU transient texture: '{}' {}x{}x{} {:?} (memoryless where supported)",
                    label.as_deref().unwrap_or("<unlabeled>"),
                    size.width,
                    size.height,
                    size.depth_or_array_layers,
                    format
                );
                usage | wgpu::TextureUsages::TRANSIENT_ATTACHMENT
            } else {
                if transient {
                    eprintln!(
                        "NativeWebGPU transient texture: '{}' requested with usage {usage:?}; kept ordinary storage",
                        label.as_deref().unwrap_or("<unlabeled>")
                    );
                }
                usage
            };
            let texture = self
                .runtime
                .device
                .create_texture(&wgpu::TextureDescriptor {
                    label: label.as_deref(),
                    size,
                    mip_level_count,
                    sample_count,
                    dimension,
                    format,
                    usage,
                    view_formats: &view_formats,
                    texture_binding_view_dimension: None,
                });
            let id = self.resources.next();
            if label
                .as_deref()
                .is_some_and(|label| label.starts_with("NativeXR.depth"))
            {
                crate::xr_depth_textures().lock().unwrap().insert(id);
            }
            let estimated = estimated_texture_allocation_bytes(
                size.width,
                size.height,
                size.depth_or_array_layers,
                format,
                mip_level_count,
                sample_count,
            );
            self.resources.textures.insert(
                id,
                TextureResource {
                    xr_release: XrReleaseState::FirstUse,
                    texture,
                    default_binding_view: Default::default(),
                    #[cfg(target_os = "android")]
                    eye_target: EyeTarget::None,
                    width: size.width,
                    height: size.height,
                    depth_or_array_layers: size.depth_or_array_layers,
                    mip_level_count,
                    sample_count,
                    dimension,
                    format,
                },
            );
            add_estimated_gpu_memory_bytes(estimated);
            if webgpu_memory_trace_enabled() && estimated >= 8 * 1024 * 1024 {
                let total = self.estimated_gpu_memory_bytes();
                eprintln!(
                    "NativeWebGPU memory createTexture id={} label={} size={}x{}x{} format={:?} mips={} samples={} usage={:?} estimated={} ({:.1} MiB) liveEstimated={} ({:.1} MiB)",
                    id,
                    label.as_deref().unwrap_or("(unlabeled)"),
                    size.width,
                    size.height,
                    size.depth_or_array_layers,
                    format,
                    mip_level_count,
                    sample_count,
                    usage,
                    estimated,
                    bytes_to_mib(estimated),
                    total,
                    bytes_to_mib(total)
                );
            }
            Ok(id)
        }

        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        ))]
        pub fn import_metal_texture(
            &mut self,
            native_texture: *const c_void,
            descriptor_json: &str,
        ) -> Result<u64, String> {
            if native_texture.is_null() {
                return Err("native Metal texture pointer was null".to_string());
            }

            use objc2::rc::Retained;
            use objc2::runtime::ProtocolObject;
            use objc2_metal::MTLTexture as _;

            let descriptor = parse_json(descriptor_json)?;
            let size = descriptor
                .get("size")
                .map(parse_extent3d)
                .unwrap_or(wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                });
            let format_text = json_str(&descriptor, "format").unwrap_or("bgra8unorm");
            let format = map_texture_format(format_text)
                .ok_or_else(|| format!("unsupported GPUTexture format '{format_text}'"))?;
            let usage = map_texture_usage(json_u32(&descriptor, "usage", 0x10))
                | wgpu::TextureUsages::RENDER_ATTACHMENT;
            let view_formats = compatible_view_formats(format);
            let mip_level_count = json_u32(&descriptor, "mipLevelCount", 1).max(1);
            let sample_count = json_u32(&descriptor, "sampleCount", 1).max(1);
            let label = json_str(&descriptor, "label").map(str::to_owned);
            let dimension = map_texture_dimension(json_str(&descriptor, "dimension"));

            let raw = native_texture as *mut ProtocolObject<dyn objc2_metal::MTLTexture>;
            let retained = unsafe { Retained::retain(raw) }
                .ok_or_else(|| "failed to retain native Metal texture".to_string())?;
            let raw_type = retained.textureType();
            let copy_size = wgpu::hal::CopyExtent {
                width: size.width,
                height: size.height,
                depth: size.depth_or_array_layers,
            };
            let hal_texture = unsafe {
                wgpu::hal::metal::Device::texture_from_raw(
                    retained,
                    format,
                    raw_type,
                    size.depth_or_array_layers,
                    mip_level_count,
                    copy_size,
                    None,
                )
            };
            // The imported texture already holds content produced outside wgpu
            // (the XR compositor's camera image for color). Metal needs no layout
            // transitions, so this only seeds wgpu's usage tracker; describe the
            // texture as what it is rather than as uninitialized.
            let initial_state = if format.is_depth_stencil_format() {
                depth_stencil_write_usage(format)
            } else {
                wgpu::TextureUses::COLOR_TARGET
            };
            let texture = unsafe {
                self.runtime
                    .device
                    .create_texture_from_hal::<wgpu::hal::api::Metal>(
                        hal_texture,
                        &wgpu::TextureDescriptor {
                            label: label.as_deref(),
                            size,
                            mip_level_count,
                            sample_count,
                            dimension,
                            format,
                            usage,
                            view_formats: &view_formats,
                            texture_binding_view_dimension: None,
                        },
                        initial_state,
                        true,
                    )
            };

            let id = self.resources.next();
            let estimated = estimated_texture_allocation_bytes(
                size.width,
                size.height,
                size.depth_or_array_layers,
                format,
                mip_level_count,
                sample_count,
            );
            self.resources.textures.insert(
                id,
                TextureResource {
                    xr_release: XrReleaseState::FirstUse,
                    texture,
                    default_binding_view: Default::default(),
                    width: size.width,
                    height: size.height,
                    depth_or_array_layers: size.depth_or_array_layers,
                    mip_level_count,
                    sample_count,
                    dimension,
                    format,
                },
            );
            add_estimated_gpu_memory_bytes(estimated);
            if webgpu_memory_trace_enabled() {
                eprintln!(
                    "NativeWebGPU memory importMetalTexture id={} label={} size={}x{}x{} format={:?} usage={:?} estimated={} ({:.1} MiB) liveEstimated={} ({:.1} MiB)",
                    id,
                    label.as_deref().unwrap_or("(unlabeled)"),
                    size.width,
                    size.height,
                    size.depth_or_array_layers,
                    format,
                    usage,
                    estimated,
                    bytes_to_mib(estimated),
                    self.estimated_gpu_memory_bytes(),
                    bytes_to_mib(self.estimated_gpu_memory_bytes())
                );
            }
            Ok(id)
        }

        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        )))]
        pub fn import_metal_texture(
            &mut self,
            _native_texture: *const c_void,
            _descriptor_json: &str,
        ) -> Result<u64, String> {
            Err("native Metal texture import is only available on Apple platforms".to_string())
        }

        #[cfg(target_os = "android")]
        pub fn set_eye_density_map(&self, color: u64, map: u64) -> Result<bool, String> {
            use ash::vk::Handle;
            let texture = &self.resources.textures.get(&color).ok_or("Unknown eye color texture")?.texture;
            let hal = unsafe { texture.as_hal::<wgpu::hal::api::Vulkan>() }.ok_or("Eye texture is not Vulkan")?;
            // The swapchain supplies a fixed pairing per acquired image. This
            // wrapper is not reused across changes of application extent or map.
            unsafe { hal.set_fragment_density_image(ash::vk::Image::from_raw(map)); }
            Ok(true)
        }

        #[cfg(target_os = "android")]
        pub fn openxr_vk_format(&self, format: &str) -> Result<i64, String> {
            let format = map_texture_format(format).ok_or_else(|| format!("Unknown WebGPU format {format}"))?;
            let adapter = unsafe { self.runtime.adapter.as_hal::<wgpu::hal::api::Vulkan>() }
                .ok_or("OpenXR requires the Vulkan adapter")?;
            Ok(i64::from(adapter.texture_format_as_raw(format).as_raw()))
        }

        #[cfg(not(target_os = "android"))]
        pub fn openxr_vk_format(&self, _: &str) -> Result<i64, String> {
            Err("OpenXR Vulkan formats are only available on Android".into())
        }

        #[cfg(target_os = "android")]
        pub fn import_vulkan_texture(
            &mut self,
            native_image: u64,
            width: u32, height: u32, vk_format: i64,
            descriptor_json: &str,
            data_attachment: bool,
            right_cube_image: u64,
        ) -> Result<u64, String> {
            if native_image == 0 {
                return Err("native Vulkan image handle was null".to_string());
            }

            use ash::vk::Handle;

            let descriptor = parse_json(descriptor_json)?;
            let size = descriptor
                .get("size")
                .map(parse_extent3d)
                .unwrap_or(wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                });
            let format_text = json_str(&descriptor, "format").unwrap_or("rgba8unorm");
            let format = map_texture_format(format_text)
                .ok_or_else(|| format!("unsupported GPUTexture format '{format_text}'"))?;
            let usage = map_texture_usage(json_u32(&descriptor, "usage", 0x10))
                | wgpu::TextureUsages::RENDER_ATTACHMENT;
            let view_formats = compatible_view_formats(format);
            let mip_level_count = json_u32(&descriptor, "mipLevelCount", 1).max(1);
            let sample_count = json_u32(&descriptor, "sampleCount", 1).max(1);
            let label = json_str(&descriptor, "label").map(str::to_owned);
            let dimension = map_texture_dimension(json_str(&descriptor, "dimension"));

            let Some(hal_device) =
                (unsafe { self.runtime.device.as_hal::<wgpu::hal::api::Vulkan>() })
            else {
                return Err("NativeWebGPU device is not Vulkan-backed".to_string());
            };

            let mut hal_usage = wgpu::TextureUses::empty();
            if usage.contains(wgpu::TextureUsages::COPY_SRC) {
                hal_usage |= wgpu::TextureUses::COPY_SRC;
            }
            if usage.contains(wgpu::TextureUsages::COPY_DST) {
                hal_usage |= wgpu::TextureUses::COPY_DST;
            }
            if usage.contains(wgpu::TextureUsages::TEXTURE_BINDING) {
                hal_usage |= wgpu::TextureUses::RESOURCE;
            }
            if usage.contains(wgpu::TextureUsages::STORAGE_BINDING) {
                hal_usage |= wgpu::TextureUses::STORAGE_READ_WRITE;
            }
            if usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) {
                hal_usage |= if format.is_depth_stencil_format() {
                    depth_stencil_write_usage(format)
                } else {
                    wgpu::TextureUses::COLOR_TARGET
                };
            }

            let hal_descriptor = wgpu::hal::TextureDescriptor {
                label: label.as_deref(),
                size,
                mip_level_count,
                sample_count,
                dimension,
                format,
                usage: hal_usage,
                memory_flags: wgpu::hal::MemoryFlags::empty(),
                view_formats: view_formats.clone(),
                texture_binding_view_dimension: None,
            };
            let output_format = match i32::try_from(vk_format).ok().map(ash::vk::Format::from_raw) {
                Some(ash::vk::Format::R8G8B8A8_SRGB) => wgpu::TextureFormat::Rgba8UnormSrgb,
                Some(ash::vk::Format::B8G8R8A8_SRGB) => wgpu::TextureFormat::Bgra8UnormSrgb,
                Some(ash::vk::Format::R8G8B8A8_UNORM) => wgpu::TextureFormat::Rgba8Unorm,
                Some(ash::vk::Format::B8G8R8A8_UNORM) => wgpu::TextureFormat::Bgra8Unorm,
                Some(ash::vk::Format::R16G16B16A16_SFLOAT) => wgpu::TextureFormat::Rgba16Float,
                Some(_) if data_attachment && format.has_depth_aspect() && self.openxr_vk_format(format_text)? == vk_format => format,
                _ => return Err(format!("Unsupported OpenXR Vulkan image format {vk_format}")),
            };
            if width == 0 || height == 0 || size.depth_or_array_layers == 0 || dimension != wgpu::TextureDimension::D2 || sample_count != 1 || mip_level_count != 1 {
                return Err("Expected a single-sampled two-dimensional OpenXR projection image".into());
            }
            if right_cube_image != 0 && (data_attachment || width != height || size.depth_or_array_layers != 12 || native_image == right_cube_image) {
                return Err("Stereo cube needs two distinct six-face color images".into());
            }
            let extent = wgpu::Extent3d { width, height, depth_or_array_layers: if right_cube_image != 0 { 6 } else { size.depth_or_array_layers } };
            // The OpenXR swapchain was created with sampled/color-attachment usage only.
            // A WebXR application requesting copy or storage needs its own application image.
            let external_usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT;
            if data_attachment && (size != extent || format != output_format || !external_usage.contains(usage)
                || !(format == wgpu::TextureFormat::Rgba16Float || format.has_depth_aspect()))
            {
                return Err("OpenXR motion/depth images require a matching extent, format and supported usage; color conversion is not valid for data".into());
            }
            let resolve = !data_attachment && (size != extent || !output_format.has_srgb_suffix() || !external_usage.contains(usage));
            self.eye_timer.report_target(size, extent, format, output_format, resolve);
            let wrapped_format = if resolve { output_format } else { format };
            let import_formats = if resolve { &[][..] } else { &view_formats };
            let hal_descriptor = wgpu::hal::TextureDescriptor {
                size: extent, format: wrapped_format, view_formats: import_formats.to_vec(),
                texture_binding_view_dimension: None,
                usage: if resolve { wgpu::TextureUses::COLOR_TARGET | wgpu::TextureUses::RESOURCE } else { hal_descriptor.usage },
                ..hal_descriptor
            };
            // OpenXR owns the acquired images. The layer resolves before either is released.
            let import = |image: u64| unsafe {
                let hal_texture = hal_device.texture_from_raw(
                    ash::vk::Image::from_raw(image),
                    &hal_descriptor,
                    Some(Box::new(|| {})),
                    wgpu::hal::vulkan::TextureMemory::External,
                );
                self.runtime
                    .device
                    .create_texture_from_hal::<wgpu::hal::api::Vulkan>(
                        hal_texture,
                        &wgpu::TextureDescriptor {
                            label: label.as_deref(),
                            size: extent,
                            mip_level_count,
                            sample_count,
                            dimension,
                            format: wrapped_format,
                            usage: if resolve { external_usage } else { usage },
                            view_formats: import_formats,
                            texture_binding_view_dimension: None,
                        },
                        // The swapchain image is fully rendered every frame; nothing
                        // written before the import needs preserving.
                        wgpu::TextureUses::UNINITIALIZED,
                        false,
                    )
            };
            let texture = import(native_image);
            let right_cube = (right_cube_image != 0).then(|| import(right_cube_image));
            let (texture, eye_target) = if resolve {
                let device = &self.runtime.device;
                let source = device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("NativeXR application eye"), size, mip_level_count, sample_count,
                    dimension, format, usage: usage | wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
                    texture_binding_view_dimension: None,
                });
                let resolver = self.eye_resolvers.entry(output_format)
                    .or_insert_with(|| crate::xr_eye_resolve::Pipeline::new(device, output_format));
                let target = resolver.target(device, &source, &texture, right_cube.as_ref());
                (source, EyeTarget::Resolve(target))
            } else {
                (texture, if data_attachment { EyeTarget::None } else { EyeTarget::Direct })
            };
            let id = self.resources.next();
            self.resources.textures.insert(
                id,
                TextureResource {
                    xr_release: XrReleaseState::FirstUse,
                    texture,
                    default_binding_view: Default::default(),
                    eye_target,
                    width: size.width,
                    height: size.height,
                    depth_or_array_layers: size.depth_or_array_layers,
                    mip_level_count,
                    sample_count,
                    dimension,
                    format,
                },
            );
            add_estimated_gpu_memory_bytes(estimated_texture_allocation_bytes(
                size.width,
                size.height,
                size.depth_or_array_layers,
                format,
                mip_level_count,
                sample_count,
            ));
            Ok(id)
        }

        #[cfg(not(target_os = "android"))]
        pub fn import_vulkan_texture(
            &mut self,
            _native_image: u64,
            _width: u32, _height: u32, _vk_format: i64,
            _descriptor_json: &str,
            _data_attachment: bool,
            _right_cube_image: u64,
        ) -> Result<u64, String> {
            Err("native Vulkan texture import is only available on Android".to_string())
        }

        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        ))]
        pub fn get_metal_device(&mut self) -> Result<*mut c_void, String> {
            let Some(hal_device) =
                (unsafe { self.runtime.device.as_hal::<wgpu::hal::api::Metal>() })
            else {
                return Ok(ptr::null_mut());
            };
            Ok(&**hal_device.raw_device() as *const _ as *mut c_void)
        }

        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        )))]
        pub fn get_metal_device(&mut self) -> Result<*mut c_void, String> {
            Ok(ptr::null_mut())
        }

        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        ))]
        pub fn get_metal_queue(&mut self) -> Result<*mut c_void, String> {
            let Some(hal_queue) =
                (unsafe { self.runtime.queue.as_hal::<wgpu::hal::api::Metal>() })
            else {
                return Ok(ptr::null_mut());
            };
            // The runtime retains the queue; the receiving ARC owner retains it too.
            Ok(hal_queue.as_raw() as *const _ as *mut c_void)
        }

        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        )))]
        pub fn get_metal_queue(&mut self) -> Result<*mut c_void, String> {
            Ok(ptr::null_mut())
        }

        #[cfg(target_os = "android")]
        pub fn get_vulkan_binding(&mut self) -> Result<super::BabylonWgpuVulkanBinding, String> {
            use ash::vk::Handle;

            let Some(hal_instance) =
                (unsafe { self.runtime.instance.as_hal::<wgpu::hal::api::Vulkan>() })
            else {
                return Err("NativeWebGPU instance is not Vulkan-backed".to_string());
            };
            let Some(hal_device) =
                (unsafe { self.runtime.device.as_hal::<wgpu::hal::api::Vulkan>() })
            else {
                return Err("NativeWebGPU device is not Vulkan-backed".to_string());
            };

            let instance = hal_instance.shared_instance();
            let physical_device = hal_device.raw_physical_device();
            let physical_properties = unsafe {
                instance
                    .raw_instance()
                    .get_physical_device_properties(physical_device)
            };
            Ok(super::BabylonWgpuVulkanBinding {
                instance: instance.raw_instance().handle().as_raw(),
                physical_device: hal_device.raw_physical_device().as_raw(),
                device: hal_device.raw_device().handle().as_raw(),
                queue: hal_device.raw_queue().as_raw(),
                api_version: instance
                    .instance_api_version()
                    .min(physical_properties.api_version),
                queue_family_index: hal_device.queue_family_index(),
                queue_index: hal_device.queue_index(),
                max_texture_dimension_2d: self.runtime.device.limits().max_texture_dimension_2d,
                fragment_density_map: u32::from(hal_device.enabled_device_extensions().contains(&ash::ext::fragment_density_map::NAME)),
            })
        }

        #[cfg(not(target_os = "android"))]
        pub fn get_vulkan_binding(&mut self) -> Result<super::BabylonWgpuVulkanBinding, String> {
            Err("NativeWebGPU Vulkan binding is only available on Android".to_string())
        }

        pub fn create_texture_view(
            &mut self,
            texture_id: u64,
            descriptor_json: &str,
        ) -> Result<u64, String> {
            let descriptor = if descriptor_json.is_empty() {
                Value::Object(Default::default())
            } else {
                parse_json(descriptor_json)?
            };
            let texture = self
                .resources
                .textures
                .get(&texture_id)
                .ok_or_else(|| format!("GPUTexture {texture_id} was not found"))?;
            let format = json_str(&descriptor, "format")
                .map(|format| {
                    map_texture_format(format)
                        .ok_or_else(|| format!("unsupported GPUTextureView format '{format}'"))
                })
                .transpose()?;
            let dimension = json_str(&descriptor, "dimension")
                .and_then(|value| map_texture_view_dimension(Some(value)))
                .or_else(|| Some(default_texture_view_dimension(texture)));
            let base_mip_level = json_u32(&descriptor, "baseMipLevel", 0);
            let width = texture
                .width
                .checked_shr(base_mip_level)
                .unwrap_or(0)
                .max(1);
            let height = texture
                .height
                .checked_shr(base_mip_level)
                .unwrap_or(0)
                .max(1);
            let view = texture.texture.create_view(&wgpu::TextureViewDescriptor {
                label: json_str(&descriptor, "label"),
                format,
                dimension,
                usage: None,
                aspect: map_texture_aspect(json_str(&descriptor, "aspect")),
                base_mip_level,
                mip_level_count: descriptor
                    .get("mipLevelCount")
                    .map(|raw| value_u32(raw, u32::MAX)),
                base_array_layer: json_u32(&descriptor, "baseArrayLayer", 0),
                array_layer_count: descriptor
                    .get("arrayLayerCount")
                    .and_then(Value::as_u64)
                    .map(|raw| raw.min(u64::from(u32::MAX)) as u32),
                swizzle: wgpu::TextureComponentSwizzle::default(),
            });
            let view_format = format.unwrap_or(texture.format);
            let id = self.resources.next();
            if crate::xr_depth_textures().lock().unwrap().contains(&texture_id) {
                crate::xr_depth_views().lock().unwrap().insert(id);
            }
            self.resources.texture_views.insert(
                id,
                TextureViewResource {
                    #[cfg(target_os = "android")]
                    base_array_layer: json_u32(&descriptor, "baseArrayLayer", 0),
                    format: view_format,
                    texture_id,
                    view,
                    width,
                    height,
                },
            );
            Ok(id)
        }

        pub fn create_texture_view_v2(
            &mut self,
            texture_id: u64,
            descriptor: Option<&super::BabylonWgpuTextureViewDesc>,
        ) -> Result<u64, String> {
            let texture = self
                .resources
                .textures
                .get(&texture_id)
                .ok_or_else(|| format!("GPUTexture {texture_id} was not found"))?;
            let (label, format, dimension, aspect, base_mip_level, mip_level_count, base_array_layer, array_layer_count) =
                if let Some(desc) = descriptor {
                    let label = if desc.label.is_null() {
                        None
                    } else {
                        Some(super::read_optional_c_string(desc.label)?)
                    };
                    let format = if desc.format.is_null() {
                        None
                    } else {
                        let s = super::read_optional_c_string(desc.format)?;
                        if s.is_empty() {
                            None
                        } else {
                            Some(
                                map_texture_format(s)
                                    .ok_or_else(|| format!("unsupported GPUTextureView format '{s}'"))?,
                            )
                        }
                    };
                    let dimension = match desc.dimension {
                        1 => Some(wgpu::TextureViewDimension::D1),
                        2 => Some(wgpu::TextureViewDimension::D2),
                        3 => Some(wgpu::TextureViewDimension::D2Array),
                        4 => Some(wgpu::TextureViewDimension::Cube),
                        5 => Some(wgpu::TextureViewDimension::CubeArray),
                        6 => Some(wgpu::TextureViewDimension::D3),
                        _ => Some(default_texture_view_dimension(texture)),
                    };
                    let aspect = match desc.aspect {
                        1 => wgpu::TextureAspect::StencilOnly,
                        2 => wgpu::TextureAspect::DepthOnly,
                        _ => wgpu::TextureAspect::All,
                    };
                    (
                        label.filter(|s| !s.is_empty()),
                        format,
                        dimension,
                        aspect,
                        desc.base_mip_level,
                        if desc.mip_level_count == 0 { None } else { Some(desc.mip_level_count) },
                        desc.base_array_layer,
                        if desc.array_layer_count == 0 { None } else { Some(desc.array_layer_count) },
                    )
                } else {
                    (
                        None,
                        None,
                        Some(default_texture_view_dimension(texture)),
                        wgpu::TextureAspect::All,
                        0,
                        None,
                        0,
                        None,
                    )
                };
            let width = texture.width.checked_shr(base_mip_level).unwrap_or(0).max(1);
            let height = texture.height.checked_shr(base_mip_level).unwrap_or(0).max(1);
            let view = texture.texture.create_view(&wgpu::TextureViewDescriptor {
                label,
                format,
                dimension,
                usage: None,
                aspect,
                base_mip_level,
                mip_level_count,
                base_array_layer,
                array_layer_count,
                swizzle: wgpu::TextureComponentSwizzle::default(),
            });
            let view_format = format.unwrap_or(texture.format);
            let id = self.resources.next();
            if crate::xr_depth_textures().lock().unwrap().contains(&texture_id) {
                crate::xr_depth_views().lock().unwrap().insert(id);
            }
            self.resources.texture_views.insert(
                id,
                TextureViewResource {
                    #[cfg(target_os = "android")]
                    base_array_layer,
                    format: view_format,
                    texture_id,
                    view,
                    width,
                    height,
                },
            );
            Ok(id)
        }

        pub fn create_sampler(&mut self, descriptor_json: &str) -> Result<u64, String> {
            let descriptor = parse_json(descriptor_json)?;
            let sampler = self
                .runtime
                .device
                .create_sampler(&wgpu::SamplerDescriptor {
                    label: json_str(&descriptor, "label"),
                    address_mode_u: map_address_mode(json_str(&descriptor, "addressModeU")),
                    address_mode_v: map_address_mode(json_str(&descriptor, "addressModeV")),
                    address_mode_w: map_address_mode(json_str(&descriptor, "addressModeW")),
                    mag_filter: map_filter_mode(json_str(&descriptor, "magFilter")),
                    min_filter: map_filter_mode(json_str(&descriptor, "minFilter")),
                    mipmap_filter: map_mipmap_filter_mode(json_str(&descriptor, "mipmapFilter")),
                    lod_min_clamp: json_f64(&descriptor, "lodMinClamp", 0.0) as f32,
                    lod_max_clamp: json_f64(&descriptor, "lodMaxClamp", 32.0) as f32,
                    compare: map_compare(json_str(&descriptor, "compare")),
                    anisotropy_clamp: json_u32(&descriptor, "maxAnisotropy", 1).min(16) as u16,
                    border_color: None,
                });
            let id = self.resources.next();
            self.resources
                .samplers
                .insert(id, SamplerResource { sampler });
            Ok(id)
        }

        pub fn create_shader_module(&mut self, code: &str) -> Result<u64, String> {
            let uses_view_instancing =
                code.contains("view_instancing") || code.contains("@builtin(view_index)");
            let module = self
                .runtime
                .device
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("babylon-native-webgpu.web-shader"),
                    source: wgpu::ShaderSource::Wgsl(code.into()),
                });
            let id = self.resources.next();
            self.resources.shader_modules.insert(
                id,
                ShaderModuleResource {
                    module,
                    uses_view_instancing,
                },
            );
            if profile_pipeline_markers_enabled() {
                eprintln!("NativeWebGPU shader-profile: id={id} code={}", serde_json::to_string(code).unwrap());
            }
            Ok(id)
        }

        pub fn create_bind_group_layout(&mut self, descriptor_json: &str) -> Result<u64, String> {
            let descriptor = parse_json(descriptor_json)?;
            let mut entries = Vec::new();
            if let Some(array) = descriptor.get("entries").and_then(Value::as_array) {
                for entry in array {
                    let binding = json_u32(entry, "binding", 0);
                    let visibility = map_shader_stage(json_u32(entry, "visibility", 0));
                    let ty = if let Some(buffer) = entry.get("buffer") {
                        let buffer_type = match json_str(buffer, "type").unwrap_or("uniform") {
                            "storage" => wgpu::BufferBindingType::Storage { read_only: false },
                            "read-only-storage" => {
                                wgpu::BufferBindingType::Storage { read_only: true }
                            }
                            _ => wgpu::BufferBindingType::Uniform,
                        };
                        wgpu::BindingType::Buffer {
                            ty: buffer_type,
                            has_dynamic_offset: json_bool(buffer, "hasDynamicOffset", false),
                            min_binding_size: std::num::NonZeroU64::new(json_u64(
                                buffer,
                                "minBindingSize",
                                0,
                            )),
                        }
                    } else if let Some(sampler) = entry.get("sampler") {
                        let sampler_type = match json_str(sampler, "type").unwrap_or("filtering") {
                            "non-filtering" => wgpu::SamplerBindingType::NonFiltering,
                            "comparison" => wgpu::SamplerBindingType::Comparison,
                            _ => wgpu::SamplerBindingType::Filtering,
                        };
                        wgpu::BindingType::Sampler(sampler_type)
                    } else if let Some(texture) = entry.get("texture") {
                        let sample_type = match json_str(texture, "sampleType").unwrap_or("float") {
                            "unfilterable-float" => {
                                wgpu::TextureSampleType::Float { filterable: false }
                            }
                            "depth" => wgpu::TextureSampleType::Depth,
                            "sint" => wgpu::TextureSampleType::Sint,
                            "uint" => wgpu::TextureSampleType::Uint,
                            _ => wgpu::TextureSampleType::Float { filterable: true },
                        };
                        wgpu::BindingType::Texture {
                            sample_type,
                            view_dimension: map_texture_view_dimension(json_str(
                                texture,
                                "viewDimension",
                            ))
                            .unwrap_or(wgpu::TextureViewDimension::D2),
                            multisampled: json_bool(texture, "multisampled", false),
                        }
                    } else if let Some(storage_texture) = entry.get("storageTexture") {
                        let format_text =
                            json_str(storage_texture, "format").unwrap_or("rgba8unorm");
                        let access =
                            match json_str(storage_texture, "access").unwrap_or("write-only") {
                                "read-only" => wgpu::StorageTextureAccess::ReadOnly,
                                "read-write" => wgpu::StorageTextureAccess::ReadWrite,
                                _ => wgpu::StorageTextureAccess::WriteOnly,
                            };
                        wgpu::BindingType::StorageTexture {
                            access,
                            format: map_texture_format(format_text).ok_or_else(|| {
                                format!("unsupported storage texture format '{format_text}'")
                            })?,
                            view_dimension: map_texture_view_dimension(json_str(
                                storage_texture,
                                "viewDimension",
                            ))
                            .unwrap_or(wgpu::TextureViewDimension::D2),
                        }
                    } else {
                        continue;
                    };
                    entries.push(wgpu::BindGroupLayoutEntry {
                        binding,
                        visibility,
                        ty,
                        count: None,
                    });
                }
            }
            let layout =
                self.runtime
                    .device
                    .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                        label: json_str(&descriptor, "label"),
                        entries: &entries,
                    });
            let id = self.resources.next();
            self.resources
                .bind_group_layouts
                .insert(id, BindGroupLayoutResource { layout });
            Ok(id)
        }

        pub fn create_pipeline_layout(&mut self, descriptor_json: &str) -> Result<u64, String> {
            let descriptor = parse_json(descriptor_json)?;
            let mut layouts = Vec::new();
            if let Some(array) = descriptor.get("bindGroupLayouts").and_then(Value::as_array) {
                for value in array {
                    if value.is_null() {
                        layouts.push(None);
                        continue;
                    }
                    let layout_id = native_id(value)
                        .ok_or_else(|| "GPUPipelineLayout entry must be a bind group layout or null".to_string())?;
                    let layout = self
                        .resources
                        .bind_group_layouts
                        .get(&layout_id)
                        .ok_or_else(|| format!("GPUBindGroupLayout {layout_id} was not found"))?;
                    layouts.push(Some(&layout.layout));
                }
            }
            let layout =
                self.runtime
                    .device
                    .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                        label: json_str(&descriptor, "label"),
                        bind_group_layouts: &layouts,
                        immediate_size: 0,
                    });
            let id = self.resources.next();
            self.resources
                .pipeline_layouts
                .insert(id, PipelineLayoutResource { layout });
            Ok(id)
        }

        pub fn create_bind_group(
            &mut self,
            layout_id: u64,
            label: &str,
            bindings: &[super::BabylonWgpuBindGroupEntry],
        ) -> Result<u64, String> {
            let layout = self.resources.bind_group_layouts.get(&layout_id)
                .ok_or_else(|| format!("GPUBindGroupLayout {layout_id} was not found"))?;
            let mut entries = Vec::with_capacity(bindings.len());
            for entry in bindings {
                let id = entry.resource;
                let resource = match entry.kind {
                    1 => {
                        let buffer = self.resources.buffers.get(&id)
                            .ok_or_else(|| format!("GPUBuffer {id} was not found"))?;
                        wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &buffer.buffer,
                            offset: entry.offset,
                            size: if entry.size == u64::MAX {
                                None
                            } else {
                                Some(std::num::NonZeroU64::new(entry.size)
                                    .ok_or_else(|| "GPUBufferBinding size must be nonzero".to_owned())?)
                            },
                        })
                    }
                    2 => {
                        let texture = self.resources.textures.get(&id)
                            .ok_or_else(|| format!("GPUTexture {id} was not found"))?;
                        let view = texture.default_binding_view.get_or_init(|| {
                            texture.texture.create_view(&wgpu::TextureViewDescriptor::default())
                        });
                        wgpu::BindingResource::TextureView(view)
                    }
                    3 => wgpu::BindingResource::TextureView(&self.resources.texture_views.get(&id)
                        .ok_or_else(|| format!("GPUTextureView {id} was not found"))?.view),
                    4 => wgpu::BindingResource::Sampler(&self.resources.samplers.get(&id)
                        .ok_or_else(|| format!("GPUSampler {id} was not found"))?.sampler),
                    _ => return Err(format!("Unsupported resource for binding {}", entry.binding)),
                };
                entries.push(wgpu::BindGroupEntry { binding: entry.binding, resource });
            }
            let bind_group = self.runtime.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some(label),
                layout: &layout.layout,
                entries: &entries,
            });
            let id = self.resources.next();
            self.resources.bind_groups.insert(id, BindGroupResource { bind_group });
            Ok(id)
        }

        fn prepare_render_pipeline(&self, descriptor_json: &str) -> Result<PipelineBuild, String> {
            let descriptor = parse_json(descriptor_json)?;
            let mut multiview_mask = xr_view_mask(&descriptor, &self.runtime.device)?;
            let layout = descriptor.get("layout").and_then(native_id).and_then(|id| {
                self.resources
                    .pipeline_layouts
                    .get(&id)
                    .map(|value| value.layout.clone())
            });

            let vertex = descriptor
                .get("vertex")
                .ok_or_else(|| "GPURenderPipeline descriptor missing vertex state".to_string())?;
            let vertex_module_id = vertex
                .get("module")
                .and_then(native_id)
                .ok_or_else(|| "GPUVertexState missing shader module".to_string())?;
            let vertex_module_res = self
                .resources
                .shader_modules
                .get(&vertex_module_id)
                .ok_or_else(|| format!("GPUShaderModule {vertex_module_id} was not found"))?;
            if multiview_mask.is_none()
                && vertex_module_res.uses_view_instancing
                && self.runtime.device.features().contains(wgpu::Features::MULTIVIEW)
                && self.runtime.device.limits().max_multiview_view_count >= 2
            {
                multiview_mask = std::num::NonZeroU32::new(0b11);
            }
            let vertex_module = vertex_module_res.module.clone();
            let vertex_entry = json_str(vertex, "entryPoint").unwrap_or("main").to_owned();

            let mut attribute_storage: Vec<Vec<wgpu::VertexAttribute>> = Vec::new();
            let mut layout_specs: Vec<(u64, wgpu::VertexStepMode, usize)> = Vec::new();
            let mut vertex_buffer_slot_map = Vec::new();
            let mut has_null_vertex_slots = false;
            if let Some(buffers) = vertex.get("buffers").and_then(Value::as_array) {
                for (slot, buffer) in buffers.iter().enumerate() {
                    if buffer.is_null() {
                        has_null_vertex_slots = true;
                        continue;
                    }
                    let mut attributes = Vec::new();
                    if let Some(attribute_array) = buffer.get("attributes").and_then(Value::as_array) {
                        for attribute in attribute_array {
                            let Some(format_text) = json_str(attribute, "format") else {
                                continue;
                            };
                            let Some(format) = map_vertex_format(format_text) else {
                                return Err(format!(
                                    "unsupported GPUVertexAttribute format '{format_text}'"
                                ));
                            };
                            attributes.push(wgpu::VertexAttribute {
                                format,
                                offset: json_u64(attribute, "offset", 0),
                                shader_location: json_u32(attribute, "shaderLocation", 0),
                            });
                        }
                    }
                    let attribute_index = attribute_storage.len();
                    attribute_storage.push(attributes);
                    layout_specs.push((
                        json_u64(buffer, "arrayStride", 0),
                        map_step_mode(json_str(buffer, "stepMode")),
                        attribute_index,
                    ));
                    vertex_buffer_slot_map.push((slot as u32, (layout_specs.len() - 1) as u32));
                }
            }

            let fragment_state = if let Some(fragment) = descriptor
                .get("fragment")
                .filter(|fragment| !fragment.is_null())
            {
                let module_id = fragment
                    .get("module")
                    .and_then(native_id)
                    .ok_or_else(|| "GPUFragmentState missing shader module".to_string())?;
                let module = self
                    .resources
                    .shader_modules
                    .get(&module_id)
                    .ok_or_else(|| format!("GPUShaderModule {module_id} was not found"))?;
                let entry = json_str(fragment, "entryPoint").unwrap_or("main");
                let mut targets = Vec::new();
                if let Some(target_array) = fragment.get("targets").and_then(Value::as_array) {
                    for target in target_array {
                        if target.is_null() {
                            targets.push(None);
                            continue;
                        }
                        let format_text = json_str(target, "format").unwrap_or("bgra8unorm");
                        let format = map_texture_format(format_text).ok_or_else(|| {
                            format!("unsupported GPUColorTargetState format '{format_text}'")
                        })?;
                        targets.push(Some(wgpu::ColorTargetState {
                            format,
                            blend: parse_blend_state(target.get("blend")),
                            write_mask: wgpu::ColorWrites::from_bits_truncate(json_u32(
                                target,
                                "writeMask",
                                wgpu::ColorWrites::ALL.bits(),
                            )),
                        }));
                    }
                }
                if !targets.is_empty() && targets.iter().all(Option::is_none) {
                    targets.clear();
                }
                Some((module.module.clone(), entry.to_owned(), targets))
            } else {
                None
            };

            let primitive_value = descriptor.get("primitive").unwrap_or(&Value::Null);
            let primitive = wgpu::PrimitiveState {
                topology: map_primitive_topology(json_str(primitive_value, "topology")),
                strip_index_format: json_str(primitive_value, "stripIndexFormat")
                    .and_then(map_index_format),
                front_face: map_front_face(json_str(primitive_value, "frontFace")),
                cull_mode: map_cull_mode(json_str(primitive_value, "cullMode")),
                unclipped_depth: json_bool(primitive_value, "unclippedDepth", false),
                polygon_mode: wgpu::PolygonMode::Fill,
                conservative: false,
            };

            let depth_stencil = descriptor
                .get("depthStencil")
                .filter(|depth| !depth.is_null())
                .map(|depth| {
                    let format_text = json_str(depth, "format").unwrap_or("depth24plus");
                    let format =
                        map_texture_format(format_text).unwrap_or(wgpu::TextureFormat::Depth24Plus);
                    wgpu::DepthStencilState {
                        format,
                        depth_write_enabled: Some(json_bool(depth, "depthWriteEnabled", false)),
                        depth_compare: map_compare(json_str(depth, "depthCompare")),
                        stencil: wgpu::StencilState::default(),
                        bias: wgpu::DepthBiasState {
                            constant: json_u32(depth, "depthBias", 0) as i32,
                            slope_scale: json_f64(depth, "depthBiasSlopeScale", 0.0) as f32,
                            clamp: json_f64(depth, "depthBiasClamp", 0.0) as f32,
                        },
                    }
                });

            let multisample_value = descriptor.get("multisample").unwrap_or(&Value::Null);
            let multisample = wgpu::MultisampleState {
                count: json_u32(multisample_value, "count", 1).max(1),
                mask: json_u64(multisample_value, "mask", !0u64),
                alpha_to_coverage_enabled: json_bool(multisample_value, "alphaToCoverageEnabled", false),
            };

            let label = json_str(&descriptor, "label").map(str::to_owned);
            let cache = self.pipeline_cache.clone();
            Ok(Box::new(move |device, report| {
                let vertex_buffer_slots: Vec<_> = layout_specs
                    .iter()
                    .map(|&(array_stride, step_mode, index)| {
                        Some(wgpu::VertexBufferLayout {
                            array_stride,
                            step_mode,
                            attributes: &attribute_storage[index],
                        })
                    })
                    .collect();
                let fragment =
                    fragment_state
                        .as_ref()
                        .map(|(module, entry, targets)| wgpu::FragmentState {
                            module,
                            entry_point: Some(entry.as_str()),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            targets,
                        });

                let pipeline = create_with_error_scopes(
                    device,
                    &format!(
                        "GPURenderPipeline '{}'",
                        label.as_deref().unwrap_or("unlabeled")
                    ),
                    report,
                    || {
                        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                            label: label.as_deref(),
                            layout: layout.as_ref(),
                            vertex: wgpu::VertexState {
                                module: &vertex_module,
                                entry_point: Some(&vertex_entry),
                                compilation_options: wgpu::PipelineCompilationOptions::default(),
                                buffers: &vertex_buffer_slots,
                            },
                            primitive,
                            depth_stencil,
                            multisample,
                            fragment,
                            multiview_mask,
                            cache: cache.as_ref(),
                        })
                    },
                )?;

                Ok(CompiledPipeline::Render(RenderPipelineResource {
                    pipeline,
                    vertex_buffer_slot_map: if has_null_vertex_slots {
                        Some(vertex_buffer_slot_map)
                    } else {
                        None
                    },
                }))
            }))
        }

        fn install_pipeline(&mut self, pipeline: CompiledPipeline) -> u64 {
            let id = self.resources.next();
            match pipeline {
                CompiledPipeline::Render(value) => {
                    self.resources.render_pipelines.insert(id, value);
                }
                CompiledPipeline::Compute(value) => {
                    self.resources.compute_pipelines.insert(id, value);
                }
            }
            id
        }

        pub(super) fn start_pipeline(
            &mut self,
            descriptor: &str,
            compute: bool,
            completed: extern "C" fn(usize, bool),
            context: usize,
        ) -> Result<*const AsyncPipeline, String> {
            use std::sync::Arc;
            if self.pipeline_compiler.is_none() {
                self.pipeline_compiler = Some(
                    crate::pipeline_compiler::PipelineCompiler::new()
                        .map_err(|error| format!("Could not start WebGPU compiler: {error}"))?,
                );
            }
            // Resolve and retain handles on the renderer thread. The compiler never sees the resource table.
            let build = if compute {
                self.prepare_compute_pipeline(descriptor)
            } else {
                self.prepare_render_pipeline(descriptor)
            };
            let result = Arc::new(AsyncPipeline {
                device: self.runtime.device.clone(),
                pipeline: Mutex::new(None),
                failure: OnceLock::new(),
            });
            let worker = result.clone();
            self.pipeline_compiler.as_ref().unwrap().submit(move || {
                let mut internal = false;
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    build.and_then(|compile| {
                        compile(&worker.device, &mut |error| {
                            internal |= !matches!(error, wgpu::Error::Validation { .. });
                        })
                    })
                }))
                .unwrap_or_else(|panic| {
                    internal = true;
                    Err(format!(
                        "WebGPU compiler panicked: {}",
                        super::panic_payload_to_string(panic.as_ref())
                    ))
                });
                match outcome {
                    Ok(pipeline) => *worker.pipeline.lock().unwrap() = Some(pipeline),
                    Err(message) => {
                        let _ = worker.failure.set((
                            internal,
                            std::ffi::CString::new(message.replace('\0', "\\0")).unwrap(),
                        ));
                    }
                }
                completed(context, true);
            })?;
            Ok(Arc::into_raw(result))
        }

        pub(super) fn adopt_pipeline(&mut self, job: &AsyncPipeline) -> Result<u64, String> {
            if self.runtime.device != job.device {
                return Err("Pipeline compilation completed for a replaced renderer".to_owned());
            }
            let pipeline = job
                .pipeline
                .lock()
                .unwrap()
                .take()
                .ok_or("Pipeline result unavailable")?;
            Ok(self.install_pipeline(pipeline))
        }

        pub fn create_render_pipeline(&mut self, descriptor_json: &str) -> Result<u64, String> {
            let build = self.prepare_render_pipeline(descriptor_json)?;
            let pipeline = build(&self.runtime.device, &mut super::error_bridge::record_wgpu)?;
            let id = self.install_pipeline(pipeline);
            if profile_pipeline_markers_enabled() {
                eprintln!("NativeWebGPU pipeline-profile: id={id} descriptor={descriptor_json}");
            }
            Ok(id)
        }

        pub fn render_pipeline_get_bind_group_layout(
            &mut self,
            pipeline_id: u64,
            index: u32,
        ) -> Result<u64, String> {
            let pipeline = self
                .resources
                .render_pipelines
                .get(&pipeline_id)
                .ok_or_else(|| format!("GPURenderPipeline {pipeline_id} was not found"))?;
            let layout = pipeline.pipeline.get_bind_group_layout(index);
            let id = self.resources.next();
            self.resources
                .bind_group_layouts
                .insert(id, BindGroupLayoutResource { layout });
            Ok(id)
        }

        fn prepare_compute_pipeline(&self, descriptor_json: &str) -> Result<PipelineBuild, String> {
            let descriptor = parse_json(descriptor_json)?;
            let layout = descriptor.get("layout").and_then(native_id).and_then(|id| {
                self.resources
                    .pipeline_layouts
                    .get(&id)
                    .map(|value| value.layout.clone())
            });

            let compute = descriptor
                .get("compute")
                .ok_or_else(|| "GPUComputePipeline descriptor missing compute state".to_string())?;
            let module_id = compute
                .get("module")
                .and_then(native_id)
                .ok_or_else(|| "GPUComputeState missing shader module".to_string())?;
            let module = self
                .resources
                .shader_modules
                .get(&module_id)
                .ok_or_else(|| format!("GPUShaderModule {module_id} was not found"))?;
            let entry = json_str(compute, "entryPoint").unwrap_or("main").to_owned();
            let module = module.module.clone();

            let label = json_str(&descriptor, "label").map(str::to_owned);
            let cache = self.pipeline_cache.clone();
            Ok(Box::new(move |device, report| {
                let pipeline = create_with_error_scopes(
                    device,
                    &format!(
                        "GPUComputePipeline '{}'",
                        label.as_deref().unwrap_or("unlabeled")
                    ),
                    report,
                    || {
                        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                            label: label.as_deref(),
                            layout: layout.as_ref(),
                            module: &module,
                            entry_point: Some(&entry),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            cache: cache.as_ref(),
                        })
                    },
                )?;

                Ok(CompiledPipeline::Compute(ComputePipelineResource {
                    pipeline,
                }))
            }))
        }

        pub fn create_compute_pipeline(&mut self, descriptor_json: &str) -> Result<u64, String> {
            let build = self.prepare_compute_pipeline(descriptor_json)?;
            let pipeline = build(&self.runtime.device, &mut super::error_bridge::record_wgpu)?;
            Ok(self.install_pipeline(pipeline))
        }

        pub fn compute_pipeline_get_bind_group_layout(
            &mut self,
            pipeline_id: u64,
            index: u32,
        ) -> Result<u64, String> {
            let pipeline = self
                .resources
                .compute_pipelines
                .get(&pipeline_id)
                .ok_or_else(|| format!("GPUComputePipeline {pipeline_id} was not found"))?;
            let layout = pipeline.pipeline.get_bind_group_layout(index);
            let id = self.resources.next();
            self.resources
                .bind_group_layouts
                .insert(id, BindGroupLayoutResource { layout });
            Ok(id)
        }

        fn parse_texture_copy_view(
            &self,
            value: &Value,
        ) -> Result<(wgpu::Texture, u32, wgpu::Origin3d, wgpu::TextureAspect), String> {
            let texture_id = value
                .get("texture")
                .and_then(native_id)
                .ok_or_else(|| "GPUImageCopyTexture missing texture handle".to_string())?;
            let texture = self
                .resources
                .textures
                .get(&texture_id)
                .ok_or_else(|| format!("GPUTexture {texture_id} was not found"))?;
            Ok((
                texture.texture.clone(),
                json_u32(value, "mipLevel", 0),
                parse_origin3d(value.get("origin")),
                map_texture_aspect(json_str(value, "aspect")),
            ))
        }

        fn parse_render_pass_descriptor(
            &mut self,
            descriptor_json: &str,
        ) -> Result<RenderPassDescriptorCommand, String> {
            let descriptor = parse_json(descriptor_json)?;
            let mut color_attachments = Vec::new();
            if let Some(array) = descriptor.get("colorAttachments").and_then(Value::as_array) {
                for attachment in array {
                    if attachment.is_null() {
                        color_attachments.push(None);
                        continue;
                    }
                    let view_id = attachment
                        .get("view")
                        .and_then(native_id)
                        .ok_or_else(|| "GPURenderPassColorAttachment missing view".to_string())?;
                    let view = self
                        .resources
                        .texture_views
                        .get(&view_id)
                        .ok_or_else(|| format!("GPUTextureView {view_id} was not found"))?;
                    let resolve_target = attachment
                        .get("resolveTarget")
                        .and_then(native_id)
                        .map(|id| {
                            self.resources
                                .texture_views
                                .get(&id)
                                .map(|view| view.view.clone())
                                .ok_or_else(|| format!("GPUTextureView {id} was not found"))
                        })
                        .transpose()?;
                    let load = match json_str(attachment, "loadOp").unwrap_or("load") {
                        "clear" => wgpu::LoadOp::Clear(parse_color(attachment.get("clearValue"))),
                        _ => wgpu::LoadOp::Load,
                    };
                    let store = match json_str(attachment, "storeOp").unwrap_or("store") {
                        "discard" => wgpu::StoreOp::Discard,
                        _ => wgpu::StoreOp::Store,
                    };
                    // A recorded discard can be submitted after a later release, in any order.
                    // Keep wgpu's implicit initialization on release for that image's lifetime.
                    if store == wgpu::StoreOp::Discard {
                        if let Some(texture) = self.resources.textures.get_mut(&view.texture_id) {
                            texture.xr_release = XrReleaseState::MayDiscard;
                        }
                    }
                    color_attachments.push(Some(ColorAttachmentCommand {
                        #[cfg(target_os = "android")]
                        output_layer: attachment.get("resolveTarget").and_then(native_id)
                            .and_then(|id| self.resources.texture_views.get(&id))
                            .unwrap_or(view).base_array_layer,
                        format: view.format,
                        #[cfg(target_os = "android")]
                        output_texture_id: attachment.get("resolveTarget").and_then(native_id)
                            .and_then(|id| self.resources.texture_views.get(&id))
                            .unwrap_or(view).texture_id,
                        view: view.view.clone(),
                        depth_slice: attachment
                            .get("depthSlice")
                            .and_then(Value::as_u64)
                            .map(|value| value as u32),
                        resolve_target,
                        load,
                        store,
                        width: view.width,
                        height: view.height,
                    }));
                }
            }

            let depth_stencil_attachment = descriptor
                .get("depthStencilAttachment")
                .filter(|attachment| !attachment.is_null())
                .map(|attachment| {
                    let view_id = attachment.get("view").and_then(native_id).ok_or_else(|| {
                        "GPURenderPassDepthStencilAttachment missing view".to_string()
                    })?;
                    let view = self
                        .resources
                        .texture_views
                        .get(&view_id)
                        .ok_or_else(|| format!("GPUTextureView {view_id} was not found"))?;
                    let depth_ops =
                        attachment
                            .get("depthLoadOp")
                            .and_then(Value::as_str)
                            .map(|load_op| wgpu::Operations {
                                load: if load_op == "clear" {
                                    wgpu::LoadOp::Clear(
                                        json_f64(attachment, "depthClearValue", 1.0) as f32,
                                    )
                                } else {
                                    wgpu::LoadOp::Load
                                },
                                store: if json_str(attachment, "depthStoreOp").unwrap_or("store")
                                    == "discard"
                                {
                                    wgpu::StoreOp::Discard
                                } else {
                                    wgpu::StoreOp::Store
                                },
                            });
                    let stencil_ops =
                        attachment
                            .get("stencilLoadOp")
                            .and_then(Value::as_str)
                            .map(|load_op| wgpu::Operations {
                                load: if load_op == "clear" {
                                    wgpu::LoadOp::Clear(json_u32(
                                        attachment,
                                        "stencilClearValue",
                                        0,
                                    ))
                                } else {
                                    wgpu::LoadOp::Load
                                },
                                store: if json_str(attachment, "stencilStoreOp").unwrap_or("store")
                                    == "discard"
                                {
                                    wgpu::StoreOp::Discard
                                } else {
                                    wgpu::StoreOp::Store
                                },
                            });
                    if crate::xr_depth_views().lock().unwrap().contains(&view_id) {
                        let key = format!(
                            "depth {} / stencil {}",
                            crate::describe_ops(&depth_ops),
                            crate::describe_ops(&stencil_ops)
                        );
                        if crate::xr_depth_ops_seen().lock().unwrap().insert(key.clone()) {
                            eprintln!("NativeWebGPU XR depth attachment ops first seen: {key}");
                        }
                    }
                    Ok::<_, String>(DepthStencilAttachmentCommand {
                        #[cfg(target_os = "android")]
                        output: (view.texture_id, view.base_array_layer),
                        view: view.view.clone(),
                        depth_ops,
                        stencil_ops,
                        width: view.width,
                        height: view.height,
                    })
                })
                .transpose()?;

            Ok(RenderPassDescriptorCommand {
                multiview_mask: xr_view_mask(&descriptor, &self.runtime.device)?,
                timestamps: self.pass_timestamps(&descriptor)?,
                label: json_str(&descriptor, "label").map(ToOwned::to_owned),
                color_attachments,
                depth_stencil_attachment,
            })
        }

        pub(super) fn create_query_set(&mut self, timestamp: bool, count: u32, label: &str) -> Result<u64, String> {
            let query_set = self.runtime.device.create_query_set(&wgpu::QuerySetDescriptor {
                label: Some(label),
                ty: if timestamp { wgpu::QueryType::Timestamp } else { wgpu::QueryType::Occlusion },
                count,
            });
            let id = self.resources.next();
            self.resources.query_sets.insert(id, query_set);
            Ok(id)
        }

        fn pass_timestamps(&self, descriptor: &Value) -> Result<Option<PassTimestamps>, String> {
            let Some(writes) = descriptor.get("timestampWrites").filter(|v| !v.is_null()) else { return Ok(None) };
            let query_set = writes.get("querySet").and_then(native_id)
                .and_then(|id| self.resources.query_sets.get(&id))
                .ok_or("timestampWrites requires a live GPUQuerySet")?;
            let index = |key: &str| writes.get(key).map(|value| value.as_u64().and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| format!("invalid timestampWrites.{key}"))).transpose();
            Ok(Some(PassTimestamps {
                query_set: query_set.clone(),
                begin: index("beginningOfPassWriteIndex")?,
                end: index("endOfPassWriteIndex")?,
            }))
        }

        pub(super) fn resolve_query_set(&mut self, encoder: u64, queries: u64, first: u32, count: u32, dst: u64, offset: u64) -> Result<(), String> {
            let encoder = self.resources.command_encoders.get_mut(&encoder).ok_or("invalid query resolve encoder")?;
            match (self.resources.query_sets.get(&queries), self.resources.buffers.get(&dst), first.checked_add(count)) {
                (Some(queries), Some(dst), Some(end)) => encoder.commands.push(EncoderCommand::ResolveQuerySet {
                    queries: queries.clone(), range: first..end, destination: dst.buffer.clone(), offset,
                }),
                _ => { encoder.validation_error.get_or_insert_with(|| "invalid query set, resolve destination or range".into()); }
            }
            Ok(())
        }

        pub fn create_command_encoder(&mut self) -> Result<u64, String> {
            let id = self.resources.next();
            self.resources.command_encoders.insert(
                id,
                CommandEncoderResource {
                    commands: Vec::new(),
                    validation_error: None,
                },
            );
            Ok(id)
        }

        /// The owner has finished with both private multisample images. Only edit
        /// the last recorded pass, before finish; never search past another use.
        pub fn discard_resolved_msaa(&mut self, encoder: u64, color: u64, depth: u64, resolve: u64) -> bool {
            let textures = &self.resources.textures;
            let (Some(color), Some(depth), Some(resolve)) = (textures.get(&color), textures.get(&depth), textures.get(&resolve)) else {
                return false;
            };
            let Some(EncoderCommand::RenderPass { descriptor, .. }) =
                self.resources.command_encoders.get_mut(&encoder).and_then(|e| e.commands.last_mut()) else {
                return false;
            };
            let ([Some(c)], Some(d)) = (descriptor.color_attachments.as_mut_slice(), descriptor.depth_stencil_attachment.as_mut()) else {
                return false;
            };
            if color.texture.sample_count() <= 1
                || depth.texture.sample_count() != color.texture.sample_count()
                || c.view.texture() != &color.texture
                || d.view.texture() != &depth.texture
                || !matches!(c.load, wgpu::LoadOp::Clear(_))
                || !d.depth_ops.is_some_and(|ops| matches!(ops.load, wgpu::LoadOp::Clear(_)))
                || !d.stencil_ops.is_some_and(|ops| matches!(ops.load, wgpu::LoadOp::Clear(_)))
                || c.resolve_target.as_ref().map(|v| v.texture()) != Some(&resolve.texture)
            {
                return false;
            }
            c.store = wgpu::StoreOp::Discard;
            if let Some(ops) = &mut d.depth_ops { ops.store = wgpu::StoreOp::Discard; }
            if let Some(ops) = &mut d.stencil_ops { ops.store = wgpu::StoreOp::Discard; }
            true
        }

        pub fn command_encoder_begin_render_pass(
            &mut self,
            encoder_id: u64,
            descriptor_json: &str,
        ) -> Result<u64, String> {
            if !self.resources.command_encoders.contains_key(&encoder_id) {
                return Err(format!("GPUCommandEncoder {encoder_id} was not found"));
            }
            let descriptor = self.parse_render_pass_descriptor(descriptor_json)?;
            let id = self.resources.next();
            self.resources.render_passes.insert(
                id,
                RenderPassResource {
                    encoder_id,
                    descriptor,
                    commands: Vec::new(),
                    ended: false,
                },
            );
            Ok(id)
        }

        pub fn command_encoder_begin_compute_pass(
            &mut self,
            encoder_id: u64,
            descriptor_json: &str,
        ) -> Result<u64, String> {
            if !self.resources.command_encoders.contains_key(&encoder_id) {
                return Err(format!("GPUCommandEncoder {encoder_id} was not found"));
            }
            let descriptor = parse_json(descriptor_json)?;
            let id = self.resources.next();
            self.resources.compute_passes.insert(
                id,
                ComputePassResource {
                    timestamps: self.pass_timestamps(&descriptor)?,
                    encoder_id,
                    label: json_str(&descriptor, "label").map(ToOwned::to_owned),
                    commands: Vec::new(),
                },
            );
            Ok(id)
        }

        pub fn command_encoder_begin_render_pass_v2(
            &mut self,
            encoder_id: u64,
            desc: &super::BabylonWgpuRenderPassDesc,
        ) -> Result<u64, String> {
            if !self.resources.command_encoders.contains_key(&encoder_id) {
                return Err(format!("GPUCommandEncoder {encoder_id} was not found"));
            }
            let count = desc.color_attachment_count as usize;
            let raw_colors = if count == 0 {
                &[]
            } else {
                if desc.color_attachments.is_null() {
                    return Err("GPURenderPassDescriptor color_attachments was null".to_string());
                }
                unsafe { std::slice::from_raw_parts(desc.color_attachments, count) }
            };
            let mut color_attachments = Vec::with_capacity(count);
            for att in raw_colors {
                if att.view_id == 0 {
                    color_attachments.push(None);
                    continue;
                }
                let view = self
                    .resources
                    .texture_views
                    .get(&att.view_id)
                    .ok_or_else(|| format!("GPUTextureView {} was not found", att.view_id))?;
                let resolve_view_entry = if att.resolve_target_id != 0 {
                    Some(
                        self.resources
                            .texture_views
                            .get(&att.resolve_target_id)
                            .ok_or_else(|| format!("GPUTextureView {} was not found", att.resolve_target_id))?,
                    )
                } else {
                    None
                };
                let resolve_target = resolve_view_entry.map(|v| v.view.clone());
                let load = if att.load_op == 2 {
                    wgpu::LoadOp::Clear(wgpu::Color {
                        r: att.clear_r,
                        g: att.clear_g,
                        b: att.clear_b,
                        a: att.clear_a,
                    })
                } else {
                    wgpu::LoadOp::Load
                };
                let store = if att.store_op == 2 {
                    wgpu::StoreOp::Discard
                } else {
                    wgpu::StoreOp::Store
                };
                let view_texture_id = view.texture_id;
                let view_format = view.format;
                let view_width = view.width;
                let view_height = view.height;
                let view_handle = view.view.clone();
                #[cfg(target_os = "android")]
                let (output_layer, output_texture_id) = {
                    let out = resolve_view_entry.unwrap_or(view);
                    (out.base_array_layer, out.texture_id)
                };
                if store == wgpu::StoreOp::Discard {
                    if let Some(texture) = self.resources.textures.get_mut(&view_texture_id) {
                        texture.xr_release = XrReleaseState::MayDiscard;
                    }
                }
                color_attachments.push(Some(ColorAttachmentCommand {
                    #[cfg(target_os = "android")]
                    output_layer,
                    format: view_format,
                    #[cfg(target_os = "android")]
                    output_texture_id,
                    view: view_handle,
                    depth_slice: if att.has_depth_slice != 0 { Some(att.depth_slice) } else { None },
                    resolve_target,
                    load,
                    store,
                    width: view_width,
                    height: view_height,
                }));
            }

            let depth_stencil_attachment = if desc.depth_stencil_attachment.is_null() {
                None
            } else {
                let d = unsafe { &*desc.depth_stencil_attachment };
                if d.view_id == 0 {
                    None
                } else {
                    let view = self
                        .resources
                        .texture_views
                        .get(&d.view_id)
                        .ok_or_else(|| format!("GPUTextureView {} was not found", d.view_id))?;
                    let depth_ops = if d.depth_load_op != 0 {
                        Some(wgpu::Operations {
                            load: if d.depth_load_op == 2 {
                                wgpu::LoadOp::Clear(d.depth_clear_value)
                            } else {
                                wgpu::LoadOp::Load
                            },
                            store: if d.depth_store_op == 2 {
                                wgpu::StoreOp::Discard
                            } else {
                                wgpu::StoreOp::Store
                            },
                        })
                    } else {
                        None
                    };
                    let stencil_ops = if d.stencil_load_op != 0 {
                        Some(wgpu::Operations {
                            load: if d.stencil_load_op == 2 {
                                wgpu::LoadOp::Clear(d.stencil_clear_value)
                            } else {
                                wgpu::LoadOp::Load
                            },
                            store: if d.stencil_store_op == 2 {
                                wgpu::StoreOp::Discard
                            } else {
                                wgpu::StoreOp::Store
                            },
                        })
                    } else {
                        None
                    };
                    if crate::xr_depth_views().lock().unwrap().contains(&d.view_id) {
                        let key = format!(
                            "depth {} / stencil {}",
                            crate::describe_ops(&depth_ops),
                            crate::describe_ops(&stencil_ops)
                        );
                        if crate::xr_depth_ops_seen().lock().unwrap().insert(key.clone()) {
                            eprintln!("NativeWebGPU XR depth attachment ops first seen: {key}");
                        }
                    }
                    Some(DepthStencilAttachmentCommand {
                        #[cfg(target_os = "android")]
                        output: (view.texture_id, view.base_array_layer),
                        view: view.view.clone(),
                        depth_ops,
                        stencil_ops,
                        width: view.width,
                        height: view.height,
                    })
                }
            };

            let timestamps = if desc.timestamp_query_set_id != 0 {
                let query_set = self
                    .resources
                    .query_sets
                    .get(&desc.timestamp_query_set_id)
                    .ok_or("timestampWrites requires a live GPUQuerySet")?;
                Some(PassTimestamps {
                    query_set: query_set.clone(),
                    begin: if desc.timestamp_beginning_index == u32::MAX {
                        None
                    } else {
                        Some(desc.timestamp_beginning_index)
                    },
                    end: if desc.timestamp_end_index == u32::MAX {
                        None
                    } else {
                        Some(desc.timestamp_end_index)
                    },
                })
            } else {
                None
            };
            let label = if desc.label.is_null() {
                None
            } else {
                let s = super::read_optional_c_string(desc.label)?;
                if s.is_empty() { None } else { Some(s.to_owned()) }
            };
            let descriptor = RenderPassDescriptorCommand {
                multiview_mask: xr_view_mask_from_counts(desc.view_count, desc.multiview_mask, &self.runtime.device)?,
                timestamps,
                label,
                color_attachments,
                depth_stencil_attachment,
            };
            let id = self.resources.next();
            self.resources.render_passes.insert(
                id,
                RenderPassResource {
                    encoder_id,
                    descriptor,
                    commands: Vec::new(),
                    ended: false,
                },
            );
            Ok(id)
        }

        pub fn command_encoder_begin_compute_pass_v2(
            &mut self,
            encoder_id: u64,
            desc: Option<&super::BabylonWgpuComputePassDesc>,
        ) -> Result<u64, String> {
            if !self.resources.command_encoders.contains_key(&encoder_id) {
                return Err(format!("GPUCommandEncoder {encoder_id} was not found"));
            }
            let (label, timestamps) = if let Some(d) = desc {
                let label = if d.label.is_null() {
                    None
                } else {
                    let s = super::read_optional_c_string(d.label)?;
                    if s.is_empty() { None } else { Some(s.to_owned()) }
                };
                let timestamps = if d.timestamp_query_set_id != 0 {
                    let query_set = self
                        .resources
                        .query_sets
                        .get(&d.timestamp_query_set_id)
                        .ok_or("timestampWrites requires a live GPUQuerySet")?;
                    Some(PassTimestamps {
                        query_set: query_set.clone(),
                        begin: if d.timestamp_beginning_index == u32::MAX {
                            None
                        } else {
                            Some(d.timestamp_beginning_index)
                        },
                        end: if d.timestamp_end_index == u32::MAX {
                            None
                        } else {
                            Some(d.timestamp_end_index)
                        },
                    })
                } else {
                    None
                };
                (label, timestamps)
            } else {
                (None, None)
            };
            let id = self.resources.next();
            self.resources.compute_passes.insert(
                id,
                ComputePassResource {
                    timestamps,
                    encoder_id,
                    label,
                    commands: Vec::new(),
                },
            );
            Ok(id)
        }

        pub fn render_pass_set_pipeline(
            &mut self,
            pass_id: u64,
            pipeline_id: u64,
        ) -> Result<bool, String> {
            match self.try_render_pass_set_pipeline(pass_id, pipeline_id) {
                Ok(()) => Ok(true),
                Err(error) => {
                    // A failed direct bind invalidates the encoder. Dropping just the
                    // bind would replay subsequent draws with the previous pipeline.
                    if let Some(recording) = self.resources.bundle_encoders.get_mut(&pass_id) {
                        recording.error.get_or_insert(error);
                        return Ok(false);
                    }
                    let Some(encoder) = self.resources.render_passes.get(&pass_id)
                        .and_then(|pass| self.resources.command_encoders.get_mut(&pass.encoder_id))
                    else { return Err(error) };
                    encoder.validation_error.get_or_insert(error);
                    Ok(false)
                }
            }
        }

        pub(super) fn try_render_pass_set_pipeline(
            &mut self,
            pass_id: u64,
            pipeline_id: u64,
        ) -> Result<(), String> {
            let pipeline = self
                .resources
                .render_pipelines
                .get(&pipeline_id)
                .ok_or_else(|| format!("GPURenderPipeline {pipeline_id} was not found"))?;
            let pipeline_handle = pipeline.pipeline.clone();
            let vertex_buffer_slot_map = pipeline.vertex_buffer_slot_map.clone();
            self.render_pass_push_command(pass_id, RenderPassCommand::SetPipeline {
                id: pipeline_id,
                pipeline: pipeline_handle,
                vertex_buffer_slot_map,
            })
        }

        pub fn render_pass_set_bind_group(
            &mut self,
            pass_id: u64,
            index: u32,
            bind_group_id: u64,
            dynamic_offsets: &[u32],
        ) -> Result<(), String> {
            let bind_group = if bind_group_id == 0 {
                None
            } else {
                Some(
                    self.resources
                        .bind_groups
                        .get(&bind_group_id)
                        .ok_or_else(|| format!("GPUBindGroup {bind_group_id} was not found"))?
                        .bind_group
                        .clone(),
                )
            };
            self.render_pass_push_command(pass_id, RenderPassCommand::SetBindGroup {
                index,
                id: bind_group_id,
                bind_group,
                dynamic_offsets: dynamic_offsets.to_vec(),
            })
        }

        pub fn render_pass_set_vertex_buffer(
            &mut self,
            pass_id: u64,
            slot: u32,
            buffer_id: u64,
            offset: u64,
            size: u64,
        ) -> Result<(), String> {
            let buffer_resource = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?;
            let size = if size == u64::MAX {
                buffer_resource.size.saturating_sub(offset)
            } else {
                size
            };
            let buffer = buffer_resource.buffer.clone();
            self.render_pass_push_command(pass_id, RenderPassCommand::SetVertexBuffer {
                slot,
                id: buffer_id,
                buffer,
                offset,
                size: Some(size),
            })
        }

        pub fn render_pass_set_index_buffer(
            &mut self,
            pass_id: u64,
            buffer_id: u64,
            format: &str,
            offset: u64,
            size: u64,
        ) -> Result<(), String> {
            let format = map_index_format(format)
                .ok_or_else(|| format!("unsupported GPUIndexFormat '{format}'"))?;
            let buffer_resource = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?;
            let size = if size == u64::MAX {
                buffer_resource.size.saturating_sub(offset)
            } else {
                size
            };
            let buffer = buffer_resource.buffer.clone();
            self.render_pass_push_command(pass_id, RenderPassCommand::SetIndexBuffer {
                buffer,
                format,
                offset,
                size: Some(size),
            })
        }

        pub fn render_pass_push_command(
            &mut self,
            pass_id: u64,
            command: RenderPassCommand,
        ) -> Result<(), String> {
            if let Some(pass) = self.resources.render_passes.get_mut(&pass_id) {
                pass.commands.push(command);
            } else if let Some(encoder) = self.resources.bundle_encoders.get_mut(&pass_id) {
                encoder.commands.push(command);
            } else {
                return Err(format!("Render encoder {pass_id} was not found"));
            }
            Ok(())
        }

        pub fn render_pass_command_count(&self, pass_id: u64) -> Result<usize, String> {
            self.resources
                .render_passes
                .get(&pass_id)
                .map(|pass| pass.commands.len())
                .ok_or_else(|| format!("GPURenderPassEncoder {pass_id} was not found"))
        }

        /// Drops every command recorded after `len`, restoring the pass to the state it had
        /// before a rejected command-stream batch started applying.
        pub fn render_pass_truncate_commands(&mut self, pass_id: u64, len: usize) {
            if let Some(pass) = self.resources.render_passes.get_mut(&pass_id) {
                pass.commands.truncate(len);
            }
        }

        pub fn render_pass_draw_indirect(
            &mut self,
            pass_id: u64,
            buffer_id: u64,
            offset: u64,
        ) -> Result<(), String> {
            let buffer = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?
                .buffer
                .clone();
            self.render_pass_push_command(
                pass_id,
                RenderPassCommand::DrawIndirect { buffer, offset },
            )
        }

        pub fn render_pass_draw_indexed_indirect(
            &mut self,
            pass_id: u64,
            buffer_id: u64,
            offset: u64,
        ) -> Result<(), String> {
            let buffer = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?
                .buffer
                .clone();
            self.render_pass_push_command(
                pass_id,
                RenderPassCommand::DrawIndexedIndirect { buffer, offset },
            )
        }

        pub fn render_pass_multi_draw_indirect(
            &mut self,
            pass_id: u64,
            buffer_id: u64,
            offset: u64,
            count: u32,
        ) -> Result<(), String> {
            let buffer = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?
                .buffer
                .clone();
            self.render_pass_push_command(
                pass_id,
                RenderPassCommand::MultiDrawIndirect {
                    buffer,
                    offset,
                    count,
                },
            )
        }

        pub fn render_pass_multi_draw_indexed_indirect(
            &mut self,
            pass_id: u64,
            buffer_id: u64,
            offset: u64,
            count: u32,
        ) -> Result<(), String> {
            let buffer = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?
                .buffer
                .clone();
            self.render_pass_push_command(
                pass_id,
                RenderPassCommand::MultiDrawIndexedIndirect {
                    buffer,
                    offset,
                    count,
                },
            )
        }

        pub fn render_pass_end(&mut self, pass_id: u64) -> Result<(), String> {
            let pass = self
                .resources
                .render_passes
                .remove(&pass_id)
                .ok_or_else(|| format!("GPURenderPassEncoder {pass_id} was not found"))?;
            let encoder = self
                .resources
                .command_encoders
                .get_mut(&pass.encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {} was not found", pass.encoder_id))?;
            encoder.commands.push(EncoderCommand::RenderPass {
                descriptor: pass.descriptor,
                commands: pass.commands,
            });
            Ok(())
        }

        pub fn compute_pass_set_pipeline(
            &mut self,
            pass_id: u64,
            pipeline_id: u64,
        ) -> Result<(), String> {
            let pipeline = self
                .resources
                .compute_pipelines
                .get(&pipeline_id)
                .ok_or_else(|| format!("GPUComputePipeline {pipeline_id} was not found"))?
                .pipeline
                .clone();
            let pass = self
                .resources
                .compute_passes
                .get_mut(&pass_id)
                .ok_or_else(|| format!("GPUComputePassEncoder {pass_id} was not found"))?;
            pass.commands
                .push(ComputePassCommand::SetPipeline(pipeline));
            Ok(())
        }

        pub fn compute_pass_set_bind_group(
            &mut self,
            pass_id: u64,
            index: u32,
            bind_group_id: u64,
            dynamic_offsets: &[u32],
        ) -> Result<(), String> {
            let bind_group = if bind_group_id == 0 {
                None
            } else {
                Some(
                    self.resources
                        .bind_groups
                        .get(&bind_group_id)
                        .ok_or_else(|| format!("GPUBindGroup {bind_group_id} was not found"))?
                        .bind_group
                        .clone(),
                )
            };
            let pass = self
                .resources
                .compute_passes
                .get_mut(&pass_id)
                .ok_or_else(|| format!("GPUComputePassEncoder {pass_id} was not found"))?;
            pass.commands.push(ComputePassCommand::SetBindGroup {
                index,
                bind_group,
                dynamic_offsets: dynamic_offsets.to_vec(),
            });
            Ok(())
        }

        pub fn compute_pass_dispatch_workgroups(
            &mut self,
            pass_id: u64,
            x: u32,
            y: u32,
            z: u32,
        ) -> Result<(), String> {
            let pass = self
                .resources
                .compute_passes
                .get_mut(&pass_id)
                .ok_or_else(|| format!("GPUComputePassEncoder {pass_id} was not found"))?;
            pass.commands
                .push(ComputePassCommand::DispatchWorkgroups { x, y, z });
            Ok(())
        }

        pub fn compute_pass_dispatch_workgroups_indirect(
            &mut self,
            pass_id: u64,
            buffer_id: u64,
            offset: u64,
        ) -> Result<(), String> {
            let buffer = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?
                .buffer
                .clone();
            let pass = self
                .resources
                .compute_passes
                .get_mut(&pass_id)
                .ok_or_else(|| format!("GPUComputePassEncoder {pass_id} was not found"))?;
            pass.commands
                .push(ComputePassCommand::DispatchWorkgroupsIndirect { buffer, offset });
            Ok(())
        }

        pub fn compute_pass_end(&mut self, pass_id: u64) -> Result<(), String> {
            let pass = self
                .resources
                .compute_passes
                .remove(&pass_id)
                .ok_or_else(|| format!("GPUComputePassEncoder {pass_id} was not found"))?;
            let encoder = self
                .resources
                .command_encoders
                .get_mut(&pass.encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {} was not found", pass.encoder_id))?;
            encoder.commands.push(EncoderCommand::ComputePass {
                timestamps: pass.timestamps,
                label: pass.label,
                commands: pass.commands,
            });
            Ok(())
        }

        pub fn command_encoder_copy_buffer_to_buffer(
            &mut self,
            encoder_id: u64,
            source_id: u64,
            source_offset: u64,
            destination_id: u64,
            destination_offset: u64,
            size: u64,
        ) -> Result<(), String> {
            let source = self
                .resources
                .buffers
                .get(&source_id)
                .ok_or_else(|| format!("GPUBuffer {source_id} was not found"))?
                .buffer
                .clone();
            let destination = self
                .resources
                .buffers
                .get(&destination_id)
                .ok_or_else(|| format!("GPUBuffer {destination_id} was not found"))?
                .buffer
                .clone();
            let encoder = self
                .resources
                .command_encoders
                .get_mut(&encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {encoder_id} was not found"))?;
            encoder.commands.push(EncoderCommand::CopyBufferToBuffer {
                source,
                source_offset,
                destination,
                destination_offset,
                size,
            });
            Ok(())
        }

        pub fn command_encoder_copy_buffer_to_texture(
            &mut self,
            encoder_id: u64,
            source_json: &str,
            destination_json: &str,
            size_json: &str,
        ) -> Result<(), String> {
            let source = parse_json(source_json)?;
            let destination = parse_json(destination_json)?;
            let size = parse_extent3d(&parse_json(size_json)?);
            let buffer_id = source
                .get("buffer")
                .and_then(native_id)
                .ok_or_else(|| "GPUImageCopyBuffer missing buffer handle".to_string())?;
            let buffer = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?
                .buffer
                .clone();
            let (texture, mip_level, origin, aspect) =
                self.parse_texture_copy_view(&destination)?;
            let encoder = self
                .resources
                .command_encoders
                .get_mut(&encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {encoder_id} was not found"))?;
            encoder.commands.push(EncoderCommand::CopyBufferToTexture {
                source: buffer,
                source_layout: parse_buffer_layout(&source),
                destination: texture,
                destination_mip_level: mip_level,
                destination_origin: origin,
                destination_aspect: aspect,
                size,
            });
            Ok(())
        }

        pub fn command_encoder_copy_texture_to_buffer(
            &mut self,
            encoder_id: u64,
            source_json: &str,
            destination_json: &str,
            size_json: &str,
        ) -> Result<(), String> {
            let source = parse_json(source_json)?;
            let destination = parse_json(destination_json)?;
            let size = parse_extent3d(&parse_json(size_json)?);
            let (texture, mip_level, origin, aspect) = self.parse_texture_copy_view(&source)?;
            let buffer_id = destination
                .get("buffer")
                .and_then(native_id)
                .ok_or_else(|| "GPUImageCopyBuffer missing buffer handle".to_string())?;
            let buffer = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?
                .buffer
                .clone();
            let encoder = self
                .resources
                .command_encoders
                .get_mut(&encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {encoder_id} was not found"))?;
            encoder.commands.push(EncoderCommand::CopyTextureToBuffer {
                source: texture,
                source_mip_level: mip_level,
                source_origin: origin,
                source_aspect: aspect,
                destination: buffer,
                destination_layout: parse_buffer_layout(&destination),
                size,
            });
            Ok(())
        }

        pub fn command_encoder_copy_texture_to_texture(
            &mut self,
            encoder_id: u64,
            source_json: &str,
            destination_json: &str,
            size_json: &str,
        ) -> Result<(), String> {
            let source = parse_json(source_json)?;
            let destination = parse_json(destination_json)?;
            let size = parse_extent3d(&parse_json(size_json)?);
            let (source_texture, source_mip, source_origin, source_aspect) =
                self.parse_texture_copy_view(&source)?;
            let (destination_texture, destination_mip, destination_origin, destination_aspect) =
                self.parse_texture_copy_view(&destination)?;
            let encoder = self
                .resources
                .command_encoders
                .get_mut(&encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {encoder_id} was not found"))?;
            encoder.commands.push(EncoderCommand::CopyTextureToTexture {
                source: source_texture,
                source_mip_level: source_mip,
                source_origin,
                source_aspect,
                destination: destination_texture,
                destination_mip_level: destination_mip,
                destination_origin,
                destination_aspect,
                size,
            });
            Ok(())
        }

        pub fn command_encoder_clear_buffer(
            &mut self,
            encoder_id: u64,
            buffer_id: u64,
            offset: u64,
            size: u64,
        ) -> Result<(), String> {
            let buffer_resource = self
                .resources
                .buffers
                .get(&buffer_id)
                .ok_or_else(|| format!("GPUBuffer {buffer_id} was not found"))?;
            let offset = offset.min(buffer_resource.size);
            let available = buffer_resource.size.saturating_sub(offset);
            let size = if size == u64::MAX {
                None
            } else {
                Some(size.min(available))
            };
            let buffer = buffer_resource.buffer.clone();
            let encoder = self
                .resources
                .command_encoders
                .get_mut(&encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {encoder_id} was not found"))?;
            encoder.commands.push(EncoderCommand::ClearBuffer {
                buffer,
                offset,
                size,
            });
            Ok(())
        }

        pub fn command_encoder_finish(&mut self, encoder_id: u64) -> Result<u64, String> {
            let encoder = self
                .resources
                .command_encoders
                .remove(&encoder_id)
                .ok_or_else(|| format!("GPUCommandEncoder {encoder_id} was not found"))?;
            if let Some(error) = encoder.validation_error {
                return Err(format!("Invalid render pass: {error}"));
            }
            let id = self.resources.next();
            // Validate on the encoding timeline, before the caller can pop its scope.
            // Queue writes remain separate and are submitted before these commands.
            let mut native = self.runtime.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("babylon-native-webgpu.web-command-buffer"),
            });
            #[cfg(target_os = "android")]
            let mut warp = self.warp_writes.map(|watch| watch.empty_command());
            for command in &encoder.commands {
                #[cfg(target_os = "android")]
                if let (Some(writes), EncoderCommand::RenderPass { descriptor, commands }) = (&mut warp, command) {
                    let views = descriptor.multiview_mask.map_or(1, |mask| mask.get().count_ones());
                    let draw = commands.iter().any(|op| matches!(op, RenderPassCommand::ExecuteBundles { draws: true, .. }
                        | RenderPassCommand::Draw { .. } | RenderPassCommand::DrawIndexed { .. }
                        | RenderPassCommand::DrawIndirect { .. } | RenderPassCommand::DrawIndexedIndirect { .. }
                        | RenderPassCommand::MultiDrawIndirect { .. } | RenderPassCommand::MultiDrawIndexedIndirect { .. }));
                    for color in descriptor.color_attachments.iter().flatten() {
                        let stored = color.resolve_target.is_some() || color.store == wgpu::StoreOp::Store;
                        if draw || !stored || color.resolve_target.is_some() || matches!(color.load, wgpu::LoadOp::Clear(_)) {
                            writes.record(color.output_texture_id, color.output_layer, views, stored);
                        }
                    }
                    if let Some(depth) = &descriptor.depth_stencil_attachment {
                        if let Some(ops) = depth.depth_ops {
                            if draw || ops.store == wgpu::StoreOp::Discard || matches!(ops.load, wgpu::LoadOp::Clear(_)) {
                                writes.record(depth.output.0, depth.output.1, views, ops.store == wgpu::StoreOp::Store);
                            }
                        }
                    }
                }
                self.execute_encoder_command(&mut native, command);
            }
            self.resources.command_buffers.insert(
                id,
                CommandBufferResource {
                    buffer: native.finish(),
                    #[cfg(target_os = "android")]
                    warp: warp.filter(|writes| writes.any()).map(Box::new),
                },
            );
            Ok(id)
        }

        fn execute_encoder_command(
            &mut self,
            encoder: &mut wgpu::CommandEncoder,
            command: &EncoderCommand,
        ) {
            match command {
                EncoderCommand::RenderPass {
                    descriptor,
                    commands,
                } => {
                    // Attribution-only mode. Instruments on older Apple GPUs
                    // reports spills by encoder, not by shader. Split the scene
                    // at pipeline changes, carrying all state and attachments.
                    // Never use this mode for performance comparisons.
                    if profile_pipeline_markers_enabled()
                        && !commands.iter().any(|op| matches!(op, RenderPassCommand::ExecuteBundles { .. }))
                        && descriptor.label.as_deref().is_some_and(|label| label.contains("sceneprePassRT"))
                        && descriptor.color_attachments.iter().flatten().all(|a| a.resolve_target.is_none())
                        && commands.iter().any(|command| matches!(command,
                            RenderPassCommand::Draw { .. } | RenderPassCommand::DrawIndexed { .. }
                            | RenderPassCommand::DrawIndirect { .. } | RenderPassCommand::DrawIndexedIndirect { .. }
                            | RenderPassCommand::MultiDrawIndirect { .. } | RenderPassCommand::MultiDrawIndexedIndirect { .. }))
                        && {
                            static PASS_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
                            PASS_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 60 == 0
                        }
                    {
                        let mut part = descriptor.clone();
                        for attachment in part.color_attachments.iter_mut().flatten() {
                            attachment.store = wgpu::StoreOp::Store;
                        }
                        if let Some(depth) = &mut part.depth_stencil_attachment {
                            if let Some(ops) = &mut depth.depth_ops { ops.store = wgpu::StoreOp::Store; }
                            if let Some(ops) = &mut depth.stencil_ops { ops.store = wgpu::StoreOp::Store; }
                        }
                        let mut history = Vec::new();
                        let mut batch = Vec::new();
                        let mut pipeline_id = 0;
                        let mut has_draw = false;
                        for command in commands {
                            if let RenderPassCommand::SetPipeline { id, .. } = command {
                                if has_draw {
                                    part.label = Some(format!("pipeline-profile-{pipeline_id}"));
                                    self.execute_encoder_command(encoder, &EncoderCommand::RenderPass {
                                        descriptor: part.clone(), commands: std::mem::take(&mut batch),
                                    });
                                    for attachment in part.color_attachments.iter_mut().flatten() {
                                        attachment.load = wgpu::LoadOp::Load;
                                    }
                                    if let Some(depth) = &mut part.depth_stencil_attachment {
                                        if let Some(ops) = &mut depth.depth_ops { ops.load = wgpu::LoadOp::Load; }
                                        if let Some(ops) = &mut depth.stencil_ops { ops.load = wgpu::LoadOp::Load; }
                                    }
                                    batch.clone_from(&history);
                                    has_draw = false;
                                }
                                pipeline_id = *id;
                            }
                            let is_draw = matches!(command,
                                RenderPassCommand::Draw { .. } | RenderPassCommand::DrawIndexed { .. }
                                | RenderPassCommand::DrawIndirect { .. } | RenderPassCommand::DrawIndexedIndirect { .. }
                                | RenderPassCommand::MultiDrawIndirect { .. } | RenderPassCommand::MultiDrawIndexedIndirect { .. });
                            // Rebinding an old pipeline reports its compiler spill
                            // size even when that pipeline does not draw here.
                            if !is_draw && !matches!(command, RenderPassCommand::SetPipeline { .. }) {
                                history.push(command.clone());
                            }
                            has_draw |= is_draw;
                            batch.push(command.clone());
                        }
                        part.label = Some(format!("pipeline-profile-{pipeline_id}"));
                        self.execute_encoder_command(encoder, &EncoderCommand::RenderPass { descriptor: part, commands: batch });
                        return;
                    }
                    if webgpu_trace_enabled()
                        && descriptor
                            .label
                            .as_deref()
                            .map(|label| {
                                label.contains("MainRenderPass") || label.contains("shadowMap")
                            })
                            .unwrap_or(false)
                    {
                        let command_labels = commands
                            .iter()
                            .map(|command| match command {
                                RenderPassCommand::ExecuteBundles { bundles, .. } => format!("executeBundles({})", bundles.len()),
                                RenderPassCommand::SetPipeline { id, .. } => {
                                    format!("setPipeline({id})")
                                }
                                RenderPassCommand::SetBindGroup { index, id, .. } => {
                                    if let RenderPassCommand::SetBindGroup {
                                        dynamic_offsets, ..
                                    } = command
                                    {
                                        if *id == 0 {
                                            format!(
                                                "setBindGroup({index},null,{dynamic_offsets:?})"
                                            )
                                        } else {
                                            format!(
                                                "setBindGroup({index},id={id},{dynamic_offsets:?})"
                                            )
                                        }
                                    } else {
                                        format!("setBindGroup({index})")
                                    }
                                }
                                RenderPassCommand::SetVertexBuffer { slot, id, .. } => {
                                    format!("setVertexBuffer({slot},id={id})")
                                }
                                RenderPassCommand::SetIndexBuffer { .. } => {
                                    "setIndexBuffer".to_string()
                                }
                                RenderPassCommand::SetViewport { .. } => "setViewport".to_string(),
                                RenderPassCommand::SetScissorRect { .. } => {
                                    "setScissorRect".to_string()
                                }
                                RenderPassCommand::SetBlendConstant(_) => {
                                    "setBlendConstant".to_string()
                                }
                                RenderPassCommand::SetStencilReference(_) => {
                                    "setStencilReference".to_string()
                                }
                                RenderPassCommand::Draw {
                                    vertices,
                                    instances,
                                } => {
                                    format!("draw({:?},{:?})", vertices, instances)
                                }
                                RenderPassCommand::DrawIndexed {
                                    indices,
                                    base_vertex,
                                    instances,
                                } => format!(
                                    "drawIndexed({:?},base={},inst={:?})",
                                    indices, base_vertex, instances
                                ),
                                RenderPassCommand::DrawIndirect { .. } => {
                                    "drawIndirect".to_string()
                                }
                                RenderPassCommand::DrawIndexedIndirect { .. } => {
                                    "drawIndexedIndirect".to_string()
                                }
                                RenderPassCommand::MultiDrawIndirect { count, .. } => {
                                    format!("multiDrawIndirect({count})")
                                }
                                RenderPassCommand::MultiDrawIndexedIndirect { count, .. } => {
                                    format!("multiDrawIndexedIndirect({count})")
                                }
                            })
                            .collect::<Vec<_>>()
                            .join(",");
                        eprintln!(
                            "NativeWebGPU trace executeRenderPass: {} [{}]",
                            descriptor.label.as_deref().unwrap_or("(unlabeled)"),
                            command_labels
                        );
                    }
                    let mut color_attachments_stack: [Option<wgpu::RenderPassColorAttachment<'_>>; 8] =
                        [None, None, None, None, None, None, None, None];
                    let mut color_attachments_heap: Vec<Option<wgpu::RenderPassColorAttachment<'_>>> =
                        Vec::new();
                    let color_attachments: &[Option<wgpu::RenderPassColorAttachment<'_>>] =
                        if descriptor.color_attachments.iter().all(Option::is_none) {
                            &[]
                        } else if descriptor.color_attachments.len() <= color_attachments_stack.len()
                        {
                            for (dst, attachment) in color_attachments_stack
                                .iter_mut()
                                .zip(descriptor.color_attachments.iter())
                            {
                                *dst = attachment.as_ref().map(|attachment| {
                                    wgpu::RenderPassColorAttachment {
                                        view: &attachment.view,
                                        depth_slice: attachment.depth_slice,
                                        resolve_target: attachment.resolve_target.as_ref(),
                                        ops: wgpu::Operations {
                                            load: attachment.load,
                                            store: attachment.store,
                                        },
                                    }
                                });
                            }
                            &color_attachments_stack[..descriptor.color_attachments.len()]
                        } else {
                            color_attachments_heap.extend(descriptor.color_attachments.iter().map(
                                |attachment| {
                                    attachment.as_ref().map(|attachment| {
                                        wgpu::RenderPassColorAttachment {
                                            view: &attachment.view,
                                            depth_slice: attachment.depth_slice,
                                            resolve_target: attachment.resolve_target.as_ref(),
                                            ops: wgpu::Operations {
                                                load: attachment.load,
                                                store: attachment.store,
                                            },
                                        }
                                    })
                                },
                            ));
                            &color_attachments_heap
                        };
                    let depth_stencil_attachment = descriptor
                        .depth_stencil_attachment
                        .as_ref()
                        .map(|attachment| wgpu::RenderPassDepthStencilAttachment {
                            view: &attachment.view,
                            depth_ops: attachment.depth_ops,
                            stencil_ops: attachment.stencil_ops,
                        });
                    let render_target_extent = descriptor
                        .color_attachments
                        .iter()
                        .find_map(|attachment| {
                            attachment
                                .as_ref()
                                .map(|attachment| (attachment.width, attachment.height))
                        })
                        .or_else(|| {
                            descriptor
                                .depth_stencil_attachment
                                .as_ref()
                                .map(|attachment| (attachment.width, attachment.height))
                        });
                    let timestamp_writes = descriptor.timestamps.as_ref().map(|writes| wgpu::RenderPassTimestampWrites {
                        query_set: &writes.query_set,
                        beginning_of_pass_write_index: writes.begin,
                        end_of_pass_write_index: writes.end,
                    });
                    #[cfg(target_os = "android")]
                    let timestamp_writes = if self.eye_timer.active() {
                        let id = descriptor.color_attachments.iter().flatten().map(|a| (a.output_texture_id, a.output_layer))
                            .find(|(id, _)| self.resources.textures.get(id).is_some_and(|t| !matches!(t.eye_target, EyeTarget::None)));
                        id.and_then(|(id, layer)| {
                            use crate::xr_eye_sample::Target;
                            let target = if descriptor.multiview_mask.is_some() { Target::StereoArray(id) } else { Target::Slice(id, layer) };
                            self.eye_timer.pass(target, false, timestamp_writes.is_some())
                        }).or(timestamp_writes)
                    } else { timestamp_writes };
                    #[cfg(target_os = "android")]
                    let (mut depth_stencil_attachment, mut timestamp_writes) = (depth_stencil_attachment, timestamp_writes);
                    #[cfg(target_os = "android")]
                    if self.needs_layered_depth_clear {
                        materialize_direct_eye_depth_clear(encoder, &self.resources, descriptor, depth_stencil_attachment.as_mut(), &mut timestamp_writes);
                    }
                    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: descriptor.label.as_deref(),
                        color_attachments: &color_attachments,
                        depth_stencil_attachment,
                        occlusion_query_set: None,
                        timestamp_writes,
                        multiview_mask: descriptor.multiview_mask,
                    });
                    let mut current_vertex_buffer_slot_map: Option<&[(u32, u32)]> = None;
                    #[cfg(target_os = "android")]
                    if self.needs_layered_depth_clear {
                        if let ([Some(color)], Some(depth)) = (descriptor.color_attachments.as_slice(), &descriptor.depth_stencil_attachment) {
                            if let Some(wgpu::Operations { load: wgpu::LoadOp::Clear(value), .. }) = depth.depth_ops {
                                let depth_texture = depth.view.texture();
                                if depth_texture.depth_or_array_layers() > 1 && depth_texture.sample_count() == 1 &&
                                    color.resolve_target.is_none() && self.resources.textures.get(&color.output_texture_id).is_some_and(
                                        |t| crate::xr_direct_depth_clear::layered_eye(depth_texture.format(), t.eye_output())) {
                                    let key = (color.format, depth_texture.format(), depth.stencil_ops.is_none(), descriptor.multiview_mask);
                                    let bundle = self.xr_depth_clears.entry(key).or_insert_with(|| crate::xr_depth_clear::bundle(&self.runtime.device, key.0, key.1, key.2, key.3));
                                    pass.set_viewport(0., 0., depth.width as f32, depth.height as f32, 0., value);
                                    pass.execute_bundles(std::iter::once(&*bundle));
                                    pass.set_viewport(0., 0., depth.width as f32, depth.height as f32, 0., 1.);
                                }
                            }
                        }
                    }
                    // Diagnostic only: associate driver/compiler events with a
                    // pipeline without splitting render passes or changing draws.
                    let profile_pipeline_markers = profile_pipeline_markers_enabled();
                    let mut pipeline_group_open = false;
                    for command in commands {
                        match command {
                            RenderPassCommand::SetPipeline {
                                pipeline,
                                vertex_buffer_slot_map,
                                id,
                            } => {
                                if profile_pipeline_markers {
                                    if pipeline_group_open {
                                        pass.pop_debug_group();
                                    }
                                    pass.push_debug_group(&format!("pipeline-{id}"));
                                    pipeline_group_open = true;
                                }
                                pass.set_pipeline(pipeline);
                                current_vertex_buffer_slot_map = vertex_buffer_slot_map.as_deref();
                            }
                            RenderPassCommand::SetBindGroup {
                                index,
                                bind_group,
                                dynamic_offsets,
                                ..
                            } => pass.set_bind_group(*index, bind_group.as_ref(), dynamic_offsets),
                            RenderPassCommand::ExecuteBundles { bundles, .. } => {
                                pass.execute_bundles(bundles.iter());
                                current_vertex_buffer_slot_map = None;
                            }
                            RenderPassCommand::SetVertexBuffer {
                                slot,
                                buffer,
                                offset,
                                size,
                                ..
                            } => {
                                let mapped_slot = match current_vertex_buffer_slot_map.as_ref() {
                                    Some(slot_map) => {
                                        slot_map.iter().find_map(|(source, target)| {
                                            (*source == *slot).then_some(*target)
                                        })
                                    }
                                    None => Some(*slot),
                                };
                                let Some(mapped_slot) = mapped_slot else {
                                    continue;
                                };
                                if let Some(size) = size {
                                    pass.set_vertex_buffer(
                                        mapped_slot,
                                        buffer.slice(*offset..offset.saturating_add(*size)),
                                    );
                                } else {
                                    pass.set_vertex_buffer(mapped_slot, buffer.slice(*offset..));
                                }
                            }
                            RenderPassCommand::SetIndexBuffer {
                                buffer,
                                format,
                                offset,
                                size,
                            } => {
                                if let Some(size) = size {
                                    pass.set_index_buffer(
                                        buffer.slice(*offset..offset.saturating_add(*size)),
                                        *format,
                                    );
                                } else {
                                    pass.set_index_buffer(buffer.slice(*offset..), *format);
                                }
                            }
                            RenderPassCommand::SetViewport {
                                x,
                                y,
                                width,
                                height,
                                min_depth,
                                max_depth,
                            } => pass.set_viewport(*x, *y, *width, *height, *min_depth, *max_depth),
                            RenderPassCommand::SetScissorRect {
                                x,
                                y,
                                width,
                                height,
                            } => {
                                if let Some((target_width, target_height)) = render_target_extent {
                                    let clamped_x = (*x).min(target_width);
                                    let clamped_y = (*y).min(target_height);
                                    pass.set_scissor_rect(
                                        clamped_x,
                                        clamped_y,
                                        (*width).min(target_width.saturating_sub(clamped_x)),
                                        (*height).min(target_height.saturating_sub(clamped_y)),
                                    );
                                } else {
                                    pass.set_scissor_rect(*x, *y, *width, *height);
                                }
                            }
                            RenderPassCommand::SetBlendConstant(color) => {
                                pass.set_blend_constant(*color)
                            }
                            RenderPassCommand::SetStencilReference(reference) => {
                                pass.set_stencil_reference(*reference)
                            }
                            RenderPassCommand::Draw {
                                vertices,
                                instances,
                            } => pass.draw(vertices.clone(), instances.clone()),
                            RenderPassCommand::DrawIndexed {
                                indices,
                                base_vertex,
                                instances,
                            } => {
                                pass.draw_indexed(indices.clone(), *base_vertex, instances.clone())
                            }
                            RenderPassCommand::DrawIndirect { buffer, offset } => {
                                pass.draw_indirect(buffer, *offset)
                            }
                            RenderPassCommand::DrawIndexedIndirect { buffer, offset } => {
                                pass.draw_indexed_indirect(buffer, *offset)
                            }
                            RenderPassCommand::MultiDrawIndirect {
                                buffer,
                                offset,
                                count,
                            } => pass.multi_draw_indirect(buffer, *offset, *count),
                            RenderPassCommand::MultiDrawIndexedIndirect {
                                buffer,
                                offset,
                                count,
                            } => pass.multi_draw_indexed_indirect(buffer, *offset, *count),
                        }
                    }
                    if pipeline_group_open {
                        pass.pop_debug_group();
                    }
                }
                EncoderCommand::ResolveQuerySet { queries, range, destination, offset } => {
                    encoder.resolve_query_set(queries, range.clone(), destination, *offset);
                }
                EncoderCommand::ComputePass { label, timestamps, commands } => {
                    let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: label.as_deref(),
                        timestamp_writes: timestamps.as_ref().map(|writes| wgpu::ComputePassTimestampWrites {
                            query_set: &writes.query_set,
                            beginning_of_pass_write_index: writes.begin,
                            end_of_pass_write_index: writes.end,
                        }),
                    });
                    for command in commands {
                        match command {
                            ComputePassCommand::SetPipeline(pipeline) => {
                                pass.set_pipeline(pipeline)
                            }
                            ComputePassCommand::SetBindGroup {
                                index,
                                bind_group,
                                dynamic_offsets,
                            } => pass.set_bind_group(*index, bind_group.as_ref(), dynamic_offsets),
                            ComputePassCommand::DispatchWorkgroups { x, y, z } => {
                                pass.dispatch_workgroups(*x, *y, *z)
                            }
                            ComputePassCommand::DispatchWorkgroupsIndirect { buffer, offset } => {
                                pass.dispatch_workgroups_indirect(buffer, *offset)
                            }
                        }
                    }
                }
                EncoderCommand::CopyBufferToBuffer {
                    source,
                    source_offset,
                    destination,
                    destination_offset,
                    size,
                } => encoder.copy_buffer_to_buffer(
                    source,
                    *source_offset,
                    destination,
                    *destination_offset,
                    *size,
                ),
                EncoderCommand::CopyBufferToTexture {
                    source,
                    source_layout,
                    destination,
                    destination_mip_level,
                    destination_origin,
                    destination_aspect,
                    size,
                } => encoder.copy_buffer_to_texture(
                    wgpu::TexelCopyBufferInfo {
                        buffer: source,
                        layout: *source_layout,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: destination,
                        mip_level: *destination_mip_level,
                        origin: *destination_origin,
                        aspect: *destination_aspect,
                    },
                    *size,
                ),
                EncoderCommand::CopyTextureToBuffer {
                    source,
                    source_mip_level,
                    source_origin,
                    source_aspect,
                    destination,
                    destination_layout,
                    size,
                } => encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        texture: source,
                        mip_level: *source_mip_level,
                        origin: *source_origin,
                        aspect: *source_aspect,
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer: destination,
                        layout: *destination_layout,
                    },
                    *size,
                ),
                EncoderCommand::CopyTextureToTexture {
                    source,
                    source_mip_level,
                    source_origin,
                    source_aspect,
                    destination,
                    destination_mip_level,
                    destination_origin,
                    destination_aspect,
                    size,
                } => encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: source,
                        mip_level: *source_mip_level,
                        origin: *source_origin,
                        aspect: *source_aspect,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: destination,
                        mip_level: *destination_mip_level,
                        origin: *destination_origin,
                        aspect: *destination_aspect,
                    },
                    *size,
                ),
                EncoderCommand::ClearBuffer {
                    buffer,
                    offset,
                    size,
                } => encoder.clear_buffer(buffer, *offset, *size),
            }
        }

        pub fn queue_submit(&mut self, command_buffer_ids: &[u64]) -> Result<(), String> {
            super::invoke_pre_submit_hook();
            if command_buffer_ids.is_empty() {
                self.submit_pending_buffer_writes("empty submit");
                return Ok(());
            }

            for (index, id) in command_buffer_ids.iter().enumerate() {
                if !self.resources.command_buffers.contains_key(id)
                    || command_buffer_ids[..index].contains(id)
                {
                    return Err(format!("GPUCommandBuffer {id} is invalid or submitted more than once"));
                }
            }
            let mut buffers = Vec::with_capacity(command_buffer_ids.len() + 1);
            let encoded_pending_writes = !self.pending_buffer_writes.is_empty();
            if encoded_pending_writes {
                let mut uploads = self.runtime.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("babylon-native-webgpu.web-command-uploads"),
                });
                self.encode_pending_buffer_writes(&mut uploads);
                self.staging_belt.finish();
                buffers.push(uploads.finish());
            }
            #[cfg(target_os = "android")]
            let mut next_warp = self.warp_writes;
            for id in command_buffer_ids {
                let command = self.resources.command_buffers.remove(id).unwrap();
                #[cfg(target_os = "android")]
                if let (Some(frame), Some(writes)) = (&mut next_warp, command.warp) {
                    frame.submit(&writes);
                }
                buffers.push(command.buffer);
            }
            self.runtime.queue.submit(buffers);
            #[cfg(target_os = "android")]
            { self.warp_writes = next_warp; }
            self.presentation_damage.invalidate();
            if encoded_pending_writes {
                self.staging_belt.recall();
            }
            self.current_surface_frame_submitted = true;
            Ok(())
        }

        pub fn maintain(&mut self) {
            let _ = self.runtime.device.poll(wgpu::PollType::Poll);
        }

        pub fn queue_wait_submitted_work(&mut self) -> Result<(), String> {
            self.submit_pending_buffer_writes("wait_submitted_work");
            self.runtime
                .device
                .poll(wgpu::PollType::wait_indefinitely())
                .map_err(|error| format!("failed waiting for submitted GPU work: {error}"))?;
            Ok(())
        }

        pub(super) fn release_device(&self) -> wgpu::Device {
            self.runtime.device.clone()
        }

        pub(super) fn openxr_pacer_mut(&mut self) -> &mut crate::OpenXrAdaptivePacer {
            &mut self.openxr_pacer
        }

        pub(super) fn reset_openxr_release_pacer(&mut self) {
            self.openxr_pacer.reset();
        }

        pub fn prepare_openxr_textures_for_release(
            &mut self,
            texture_ids: &[u64],
            emit_release_barrier: bool,
        ) -> Result<Option<wgpu::SubmissionIndex>, String> {
            if texture_ids.is_empty() {
                return Ok(None);
            }
            let mut encoder =
                self.runtime
                    .device
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("NativeXR.prepareOpenXRTextureForRelease"),
                    });
            for (index, texture_id) in texture_ids.iter().enumerate() {
                if texture_ids[..index].contains(texture_id) {
                    continue;
                }
                let resource = self
                    .resources
                    .textures
                    .get(texture_id)
                    .ok_or_else(|| format!("NativeXR texture {texture_id} was not found"))?;
                let texture = &resource.texture;
                #[cfg(target_os = "android")]
                if matches!(resource.eye_target, EyeTarget::Direct) {
                    self.eye_timer.direct_release(*texture_id,texture.depth_or_array_layers());
                }
                #[cfg(target_os = "android")]
                if let EyeTarget::Resolve(target) = &resource.eye_target {
                    for layer in 0..target.layers() {
                        target.encode(layer, &mut encoder, self.eye_timer.pass(crate::xr_eye_sample::Target::Slice(*texture_id, layer as u32), true, false));
                    }
                    continue;
                }
                if resource.xr_release == XrReleaseState::Initialized {
                    encoder.transition_resources(std::iter::empty(), std::iter::once(wgpu::TextureTransition {
                        texture,
                        selector: None,
                        state: if resource.format.is_depth_stencil_format() {
                            depth_stencil_write_usage(resource.format)
                        } else {
                            wgpu::TextureUses::COLOR_TARGET
                        },
                    }));
                    continue;
                }
                for layer in 0..texture.depth_or_array_layers() {
                    let view = texture.create_view(&wgpu::TextureViewDescriptor {
                        dimension: Some(wgpu::TextureViewDimension::D2),
                        base_array_layer: layer,
                        array_layer_count: Some(1),
                        ..Default::default()
                    });
                    if resource.format.is_depth_stencil_format() {
                        let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                            label: Some("NativeXR.prepareOpenXRDepthForRelease"),
                            color_attachments: &[],
                            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                                view: &view,
                                depth_ops: resource.format.has_depth_aspect().then_some(wgpu::Operations {
                                    load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store,
                                }),
                                stencil_ops: resource.format.has_stencil_aspect().then_some(wgpu::Operations {
                                    load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store,
                                }),
                            }),
                            ..Default::default()
                        });
                        continue;
                    }
                    let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: Some("NativeXR.prepareOpenXRTextureForRelease"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view: &view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Load,
                                store: wgpu::StoreOp::Store,
                            },
                        })],
                        ..Default::default()
                    });
                }
            }
            #[cfg(target_os = "android")]
            self.eye_timer.finish(&self.runtime.device, &self.runtime.queue, &mut encoder);
            // Emit a GPU-side Vulkan color-attachment write-flush barrier only when the session
            // requires it (immersive-ar passthrough compositor on tiled GPUs such as Adreno 540),
            // avoiding an extra command encoder and VkCommandBuffer submission on VR apps.
            let mut command_buffers: Vec<wgpu::CommandBuffer> = Vec::with_capacity(if emit_release_barrier { 2 } else { 1 });
            command_buffers.push(encoder.finish());
            // Use a dedicated raw-only HAL CommandEncoder for the Vulkan write-flush barrier:
            // wgpu-core forbids mixing wgpu encoding API calls with as_hal_mut on the same encoder.
            #[cfg(target_os = "android")]
            if emit_release_barrier {
                let mut barrier_ids: Vec<u64> = Vec::with_capacity(texture_ids.len());
                for &id in texture_ids {
                    if !barrier_ids.contains(&id) {
                        barrier_ids.push(id);
                    }
                }
                if !barrier_ids.is_empty() {
                    let mut barrier_encoder =
                        self.runtime
                            .device
                            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                                label: Some("NativeXR.vulkanReleaseBarrier"),
                            });
                    let mut emitted = false;
                    unsafe {
                        barrier_encoder.as_hal_mut::<wgpu::hal::api::Vulkan, _, _>(|hal_enc| {
                            let Some(hal_enc) = hal_enc else { return };
                            use wgpu::hal::CommandEncoder as HalCommandEncoder;
                            for id in &barrier_ids {
                                let Some(resource) = self.resources.textures.get(id) else { continue };
                                let Some(hal_tex) = resource.texture.as_hal::<wgpu::hal::api::Vulkan>() else { continue };
                                let usage = if resource.format.is_depth_stencil_format() {
                                    depth_stencil_write_usage(resource.format)
                                } else {
                                    wgpu::TextureUses::COLOR_TARGET
                                };
                                let barrier = wgpu::hal::TextureBarrier {
                                    texture: &*hal_tex,
                                    range: wgpu::ImageSubresourceRange {
                                        aspect: wgpu::TextureAspect::All,
                                        base_mip_level: 0,
                                        mip_level_count: Some(1),
                                        base_array_layer: 0,
                                        array_layer_count: Some(resource.texture.depth_or_array_layers()),
                                    },
                                    usage: wgpu::hal::StateTransition { from: usage, to: usage },
                                    queue_family_ownership_transfer: None,
                                };
                                hal_enc.transition_textures(std::iter::once(barrier));
                                emitted = true;
                            }
                        });
                    }
                    if emitted {
                        command_buffers.push(barrier_encoder.finish());
                    }
                }
            }
            let submission: Option<wgpu::SubmissionIndex> = self.runtime.queue.submit(command_buffers).into();
            let submission = submission.ok_or_else(|| "OpenXR image release commands were not submitted".to_owned())?;
            for id in texture_ids {
                let texture = self.resources.textures.get_mut(id).unwrap();
                if texture.xr_release == XrReleaseState::FirstUse {
                    texture.xr_release = XrReleaseState::Initialized;
                }
            }
            Ok(Some(submission))
        }

        pub fn queue_write_texture(
            &mut self,
            destination_json: &str,
            data: &[u8],
            layout_json: &str,
            size_json: &str,
        ) -> Result<(), String> {
            let destination = parse_json(destination_json)?;
            let layout = parse_buffer_layout(&parse_json(layout_json)?);
            let size = parse_extent3d(&parse_json(size_json)?);
            let texture_id = destination
                .get("texture")
                .and_then(native_id)
                .ok_or_else(|| "GPUImageCopyTexture missing texture handle".to_string())?;
            let texture_format = self
                .resources
                .textures
                .get(&texture_id)
                .ok_or_else(|| format!("GPUTexture {texture_id} was not found"))?
                .format;
            if let (Some(bytes_per_row), Some(block_bytes)) =
                (layout.bytes_per_row, texture_format.block_copy_size(None))
            {
                let (block_width, _) = texture_format.block_dimensions();
                let required = div_ceil_u32(size.width, block_width).saturating_mul(block_bytes);
                if bytes_per_row < required {
                    return Err(format!(
                        "GPUQueue.writeTexture bytesPerRow {bytes_per_row} is less than required {required} for format {texture_format:?} and width {}",
                        size.width
                    ));
                }
            }
            let (texture, mip_level, origin, aspect) =
                self.parse_texture_copy_view(&destination)?;
            let trace_start = if profile_trace_enabled() {
                Some(Instant::now())
            } else {
                None
            };
            self.submit_pending_buffer_writes("write_texture");
            self.presentation_damage.invalidate();
            let trace_after_flush = trace_start.as_ref().map(|_| Instant::now());
            self.runtime.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level,
                    origin,
                    aspect,
                },
                data,
                layout,
                size,
            );
            if let (Some(start), Some(after_flush)) = (trace_start, trace_after_flush) {
                let after_write = Instant::now();
                eprintln!(
                    "NativeWebGPU profile queue.writeTexture bytes={} size={}x{}x{} mip={} origin={}x{}x{} bpr={:?} rows={:?} format={:?} flushUs={} writeUs={} totalUs={}",
                    data.len(),
                    size.width,
                    size.height,
                    size.depth_or_array_layers,
                    mip_level,
                    origin.x,
                    origin.y,
                    origin.z,
                    layout.bytes_per_row,
                    layout.rows_per_image,
                    texture_format,
                    elapsed_us(start, after_flush),
                    elapsed_us(after_flush, after_write),
                    elapsed_us(start, after_write)
                );
            }
            Ok(())
        }

        pub fn queue_copy_external_image_to_texture(
            &mut self,
            native_texture: *const c_void,
            source_width: u32,
            source_height: u32,
            src_xy: [u32; 2],
            flip_y: bool,
            destination_json: &str,
            size_json: &str,
        ) -> Result<(), String> {
            let trace_start = if profile_trace_enabled() {
                Some(Instant::now())
            } else {
                None
            };
            let size = parse_copy_extent3d(&parse_json(size_json)?);
            let destination = parse_json(destination_json)?;
            let destination_premultiplied_alpha =
                json_bool(&destination, "premultipliedAlpha", false);
            let texture_id = destination
                .get("texture")
                .and_then(native_id)
                .ok_or_else(|| "GPUImageCopyTexture missing texture handle".to_string())?;
            let texture_format = self
                .resources
                .textures
                .get(&texture_id)
                .ok_or_else(|| format!("GPUTexture {texture_id} was not found"))?
                .format;
            let (texture, mip_level, origin, aspect) =
                self.parse_texture_copy_view(&destination)?;
            let handle = opaque_ptr_as_ref::<CanvasNativeTextureHandle>(native_texture)
                .ok_or("Invalid Canvas texture handle")?;
            let source = opaque_ptr_as_ref::<wgpu::Texture>(handle.texture).ok_or("Invalid Canvas texture")?;
            let device = opaque_ptr_as_ref::<wgpu::Device>(handle.device).ok_or("Invalid Canvas device")?;
            let queue = opaque_ptr_as_ref::<wgpu::Queue>(handle.queue).ok_or("Invalid Canvas queue")?;
            if source_width != source.width() || source_height != source.height()
                || src_xy[0].checked_add(size.width).is_none_or(|end| end > source_width)
                || src_xy[1].checked_add(size.height).is_none_or(|end| end > source_height)
                || size.depth_or_array_layers != 1
            {
                return Err("Canvas snapshot exceeds the source bounds".into());
            }
            if device == &self.runtime.device && queue == &self.runtime.queue {
                self.submit_pending_buffer_writes("canvas_snapshot");
                self.presentation_damage.invalidate();
                self.canvas_snapshots.copy(device, queue, source, src_xy, flip_y,
                    destination_premultiplied_alpha,
                    wgpu::TexelCopyTextureInfo { texture: &texture, mip_level, origin, aspect }, size)?;
                super::CANVAS_GPU_SNAPSHOTS.fetch_add(1, Ordering::Relaxed);
                return Ok(());
            }
            super::CANVAS_CPU_SNAPSHOTS.fetch_add(1, Ordering::Relaxed);
            if size.width == 0 || size.height == 0 { return Ok(()); }
            let (width, height, upload, upload_stride, trace_after_import) = with_mapped_native_rgba(
                native_texture,
                source_width,
                source_height,
                |mapped, width, height, bytes_per_row| {
                    let imported = trace_start.map(|_| Instant::now());
                    let copy_width = size.width.min(width).max(1);
                    let copy_height = size.height.min(height).max(1);
                    let scratch = texture_format_bytes_per_pixel(texture_format).map(|bytes_per_pixel| {
                        self.take_external_image_upload_data(
                            copy_width as usize * copy_height as usize * bytes_per_pixel as usize,
                        )
                    });
                    // On Adreno 5xx, comparing or converting pixels directly in mapped
                    // Vulkan memory is much slower than one sequential copy into CPU RAM.
                    let info = &self.runtime.resolved_adapter_info;
                    let cached = if cfg!(target_os = "android")
                        && info.vendor_id == 0x5143
                        && (0x0500_0000..0x0600_0000).contains(&info.device_id)
                        && mapped.len() <= MAX_RETAINED_EXTERNAL_IMAGE_UPLOAD_BYTES
                    {
                        let mut bytes = self.take_external_image_upload_data(mapped.len());
                        bytes.clear();
                        bytes.extend_from_slice(mapped);
                        Some(bytes)
                    } else {
                        None
                    };
                    let (upload, stride) = encode_external_image_upload(
                        cached.as_deref().unwrap_or(mapped), bytes_per_row / 4, src_xy[0], src_xy[1], copy_width, copy_height,
                        flip_y, true, destination_premultiplied_alpha, texture_format, scratch,
                    )?;
                    let upload = upload.into_owned();
                    if let Some(bytes) = cached {
                        self.recycle_external_image_upload_data(bytes);
                    }
                    Ok((width, height, upload, stride, imported))
                },
            )?;
            let copy_width = size.width.min(width).max(1);
            let copy_height = size.height.min(height).max(1);
            let trace_after_encode = trace_start.as_ref().map(|_| Instant::now());
            let upload_bytes = upload.len();
            self.submit_pending_buffer_writes("copy_external_image_to_texture");
            self.presentation_damage.invalidate();
            let trace_after_flush = trace_start.as_ref().map(|_| Instant::now());
            self.runtime.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level,
                    origin,
                    aspect,
                },
                upload.as_ref(),
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(upload_stride),
                    rows_per_image: Some(copy_height),
                },
                wgpu::Extent3d {
                    width: copy_width,
                    height: copy_height,
                    depth_or_array_layers: 1,
                },
            );
            self.recycle_external_image_upload_data(upload);
            if let (Some(start), Some(after_import), Some(after_encode), Some(after_flush)) = (
                trace_start,
                trace_after_import,
                trace_after_encode,
                trace_after_flush,
            ) {
                let after_write = Instant::now();
                eprintln!(
                    "NativeWebGPU profile copyExternalImageToTexture src={}x{} native={}x{} copy={}x{} format={:?} borrowed={} uploadBytes={} uploadStride={} mip={} importUs={} encodeUs={} flushUs={} writeUs={} totalUs={}",
                    source_width,
                    source_height,
                    width,
                    height,
                    copy_width,
                    copy_height,
                    texture_format,
                    false,
                    upload_bytes,
                    upload_stride,
                    mip_level,
                    elapsed_us(start, after_import),
                    elapsed_us(after_import, after_encode),
                    elapsed_us(after_encode, after_flush),
                    elapsed_us(after_flush, after_write),
                    elapsed_us(start, after_write)
                );
            }
            Ok(())
        }

        pub fn queue_copy_external_image_rgba_to_texture(
            &mut self,
            rgba: &[u8],
            source_width: u32,
            source_height: u32,
            source_origin_x: u32,
            source_origin_y: u32,
            flip_y: bool,
            destination_json: &str,
            size_json: &str,
        ) -> Result<(), String> {
            let trace_start = if profile_trace_enabled() {
                Some(Instant::now())
            } else {
                None
            };
            if source_width == 0 || source_height == 0 {
                return Err(
                    "copyExternalImageToTexture source dimensions must be non-zero".to_string(),
                );
            }
            if source_origin_x >= source_width || source_origin_y >= source_height {
                return Err(
                    "copyExternalImageToTexture source origin was outside the image".to_string(),
                );
            }

            let size = parse_extent3d(&parse_json(size_json)?);
            let destination = parse_json(destination_json)?;
            let destination_premultiplied_alpha =
                json_bool(&destination, "premultipliedAlpha", false);
            let texture_id = destination
                .get("texture")
                .and_then(native_id)
                .ok_or_else(|| "GPUImageCopyTexture missing texture handle".to_string())?;
            let texture_format = self
                .resources
                .textures
                .get(&texture_id)
                .ok_or_else(|| format!("GPUTexture {texture_id} was not found"))?
                .format;
            let (texture, mip_level, origin, aspect) =
                self.parse_texture_copy_view(&destination)?;
            let copy_width = size.width.min(source_width - source_origin_x).max(1);
            let copy_height = size.height.min(source_height - source_origin_y).max(1);
            let source_stride = source_width as usize * 4;
            let expected_len =
                source_stride.saturating_mul((source_origin_y + copy_height) as usize);
            if rgba.len() < expected_len {
                return Err("external image RGBA data contained too few bytes".to_string());
            }

            let (upload, upload_stride) = encode_external_image_upload(
                rgba,
                source_width,
                source_origin_x,
                source_origin_y,
                copy_width,
                copy_height,
                flip_y,
                false,
                destination_premultiplied_alpha,
                texture_format,
                if can_borrow_external_image_upload(
                    source_width,
                    source_origin_x,
                    source_origin_y,
                    copy_width,
                    flip_y,
                    false,
                    destination_premultiplied_alpha,
                    texture_format,
                ) {
                    None
                } else {
                    texture_format_bytes_per_pixel(texture_format).map(|bytes_per_pixel| {
                        self.take_external_image_upload_data(
                            copy_width as usize * copy_height as usize * bytes_per_pixel as usize,
                        )
                    })
                },
            )?;
            let trace_after_encode = trace_start.as_ref().map(|_| Instant::now());
            let upload_borrowed = matches!(upload, Cow::Borrowed(_));
            let upload_bytes = upload.len();
            self.submit_pending_buffer_writes("copy_external_image_rgba_to_texture");
            self.presentation_damage.invalidate();
            let trace_after_flush = trace_start.as_ref().map(|_| Instant::now());
            self.runtime.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level,
                    origin,
                    aspect,
                },
                upload.as_ref(),
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(upload_stride),
                    rows_per_image: Some(copy_height),
                },
                wgpu::Extent3d {
                    width: copy_width,
                    height: copy_height,
                    depth_or_array_layers: 1,
                },
            );
            if let Cow::Owned(data) = upload {
                self.recycle_external_image_upload_data(data);
            }
            if let (Some(start), Some(after_encode), Some(after_flush)) =
                (trace_start, trace_after_encode, trace_after_flush)
            {
                let after_write = Instant::now();
                eprintln!(
                    "NativeWebGPU profile copyExternalImageRgbaToTexture src={}x{} origin={}x{} copy={}x{} flipY={} format={:?} borrowed={} uploadBytes={} uploadStride={} mip={} encodeUs={} flushUs={} writeUs={} totalUs={}",
                    source_width,
                    source_height,
                    source_origin_x,
                    source_origin_y,
                    copy_width,
                    copy_height,
                    flip_y,
                    texture_format,
                    upload_borrowed,
                    upload_bytes,
                    upload_stride,
                    mip_level,
                    elapsed_us(start, after_encode),
                    elapsed_us(after_encode, after_flush),
                    elapsed_us(after_flush, after_write),
                    elapsed_us(start, after_write)
                );
            }
            Ok(())
        }

        pub fn canvas_get_current_texture(
            &mut self,
            canvas_id: u64,
            width: u32,
            height: u32,
            format: &str,
            usage: u32,
        ) -> Result<u64, String> {
            if canvas_id == 0 {
                return Err("GPUCanvasContext had an invalid native canvas id".to_string());
            }

            let (width, height) = self.runtime.clamped_extent(width, height);

            let requested_format =
                map_texture_format(format).unwrap_or(self.runtime.render_target_format);
            let format = match (requested_format, self.runtime.render_target_format) {
                (
                    wgpu::TextureFormat::Bgra8Unorm
                    | wgpu::TextureFormat::Bgra8UnormSrgb
                    | wgpu::TextureFormat::Rgba8Unorm
                    | wgpu::TextureFormat::Rgba8UnormSrgb,
                    wgpu::TextureFormat::Rgba16Float,
                ) if self.runtime.hdr10 => self.runtime.render_target_format,
                (wgpu::TextureFormat::Bgra8Unorm, wgpu::TextureFormat::Bgra8UnormSrgb)
                | (wgpu::TextureFormat::Rgba8Unorm, wgpu::TextureFormat::Rgba8UnormSrgb) => {
                    self.runtime.render_target_format
                }
                _ => requested_format,
            };

            if let Some(id) = self.try_direct_canvas_texture(canvas_id, width, height, format, usage)? {
                return Ok(id);
            }

            if let Some(target) = self.canvas_targets.get(&canvas_id) {
                if target.width == width
                    && target.height == height
                    && target.format == format
                    && target.usage == usage
                {
                    if self.current_canvas_id != Some(canvas_id) {
                        self.presentation_damage.invalidate();
                    }
                    self.current_canvas_id = Some(canvas_id);
                    self.current_canvas_texture_id = Some(target.texture_id);
                    self.current_canvas_texture = Some(target.texture.clone());
                    self.offscreen_texture = Some(target.texture.clone());
                    self.offscreen_view = Some(target.view.clone());
                    self.offscreen_width = width;
                    self.offscreen_height = height;
                    self.offscreen_format = format;
                    return Ok(target.texture_id);
                }

                let old_id = target.texture_id;
                if let Some(texture) = self.resources.textures.remove(&old_id) {
                    subtract_estimated_gpu_memory_bytes(estimated_texture_resource_bytes(&texture));
                }
                self.canvas_targets.remove(&canvas_id);
            }

            let view_formats = compatible_view_formats(format);
            let texture = self
                .runtime
                .device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some("babylon-native-webgpu.canvas-offscreen"),
                    size: wgpu::Extent3d {
                        width,
                        height,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: map_texture_usage(usage)
                        | wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::RENDER_ATTACHMENT
                        | wgpu::TextureUsages::COPY_SRC
                        | wgpu::TextureUsages::COPY_DST,
                    view_formats: &view_formats,
                    texture_binding_view_dimension: None,
                });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());

            self.current_canvas_texture = Some(texture.clone());
            let id = self.resources.next();
            let estimated = estimated_texture_allocation_bytes(width, height, 1, format, 1, 1);
            self.resources.textures.insert(
                id,
                TextureResource {
                    xr_release: XrReleaseState::FirstUse,
                    texture: texture.clone(),
                    default_binding_view: Default::default(),
                    #[cfg(target_os = "android")]
                    eye_target: EyeTarget::None,
                    width,
                    height,
                    depth_or_array_layers: 1,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                },
            );
            add_estimated_gpu_memory_bytes(estimated);
            if webgpu_memory_trace_enabled() {
                let total = self.estimated_gpu_memory_bytes();
                eprintln!(
                    "NativeWebGPU memory canvasTexture id={} canvas={} size={}x{} format={:?} usage=0x{:x} estimated={} ({:.1} MiB) liveEstimated={} ({:.1} MiB)",
                    id,
                    canvas_id,
                    width,
                    height,
                    format,
                    usage,
                    estimated,
                    bytes_to_mib(estimated),
                    total,
                    bytes_to_mib(total)
                );
            }
            self.offscreen_texture = Some(texture.clone());
            self.offscreen_view = Some(view.clone());
            self.presentation_damage.invalidate();
            self.offscreen_width = width;
            self.offscreen_height = height;
            self.offscreen_format = format;
            self.current_canvas_texture_id = Some(id);
            self.current_canvas_id = Some(canvas_id);
            self.canvas_targets.insert(
                canvas_id,
                CanvasTarget {
                    texture,
                    view,
                    texture_id: id,
                    width,
                    height,
                    format,
                    usage,
                },
            );
            Ok(id)
        }

        fn try_direct_canvas_texture(
            &mut self, canvas_id: u64, width: u32, height: u32,
            format: wgpu::TextureFormat, usage: u32,
        ) -> Result<Option<u64>, String> {
            static DIRECT: OnceLock<bool> = OnceLock::new();
            if super::window_presentation_suspended() {
                return Ok(None);
            }
            if !*DIRECT.get_or_init(|| {
                std::env::var("BABYLON_NATIVE_WEBGPU_PROFILE_DIRECT_PRESENT").as_deref() == Ok("1")
            }) || self.direct_canvas_id.is_some_and(|owner| owner != canvas_id) {
                return Ok(None);
            }
            let Some(config) = self.runtime.surface_config.as_ref() else { return Ok(None); };
            let requested_usage = map_texture_usage(usage) | wgpu::TextureUsages::COPY_SRC;
            if width != config.width || height != config.height || format != config.format
                || !config.usage.contains(requested_usage) {
                return Ok(None);
            }
            if let Some(id) = self.direct_texture_id {
                let texture = self.resources.textures.get(&id)
                    .ok_or_else(|| "Current direct canvas texture was released before presentation".to_string())?;
                self.current_canvas_id = Some(canvas_id);
                self.current_canvas_texture_id = Some(id);
                self.current_canvas_texture = Some(texture.texture.clone());
                return Ok(Some(id));
            }
            let Some(surface) = self.runtime.surface.as_ref() else { return Ok(None); };
            let frame = match surface.get_current_texture() {
                wgpu::CurrentSurfaceTexture::Success(frame) | wgpu::CurrentSurfaceTexture::Suboptimal(frame) => frame,
                _ => return Ok(None),
            };
            self.direct_canvas_id = Some(canvas_id);
            let id = self.resources.next();
            self.resources.textures.insert(id, TextureResource {
                xr_release: XrReleaseState::FirstUse,
                default_binding_view: Default::default(),
                #[cfg(target_os = "android")]
                eye_target: EyeTarget::None,
                texture: frame.texture.clone(), width, height, depth_or_array_layers: 1,
                mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format,
            });
            add_estimated_gpu_memory_bytes(estimated_texture_allocation_bytes(width, height, 1, format, 1, 1));
            self.current_canvas_id = Some(canvas_id);
            self.current_canvas_texture_id = Some(id);
            self.current_canvas_texture = Some(frame.texture.clone());
            self.current_surface_frame = Some(frame);
            self.direct_texture_id = Some(id);
            self.presentation_damage.invalidate();
            Ok(Some(id))
        }

        fn expire_direct_texture(&mut self) {
            let Some(id) = self.direct_texture_id.take() else { return; };
            if let Some(texture) = self.resources.textures.remove(&id) {
                subtract_estimated_gpu_memory_bytes(estimated_texture_resource_bytes(&texture));
                // Expire canvas textures after presentation; retained JS views must not
                // retain an arbitrarily long queue of native drawable allocations.
                texture.texture.destroy();
            }
            if self.current_canvas_texture_id == Some(id) {
                self.current_canvas_texture_id = None;
                self.current_canvas_texture = None;
            }
        }

        pub fn canvas_destroy(&mut self, canvas_id: u64) {
            if self.direct_canvas_id == Some(canvas_id) {
                self.expire_direct_texture();
                self.current_surface_frame = None;
                self.direct_canvas_id = None;
            }
            let Some(target) = self.canvas_targets.remove(&canvas_id) else {
                return;
            };
            target.texture.destroy();

            if let Some(texture) = self.resources.textures.remove(&target.texture_id) {
                subtract_estimated_gpu_memory_bytes(estimated_texture_resource_bytes(&texture));
            }
            if self.current_canvas_id == Some(canvas_id) {
                self.current_canvas_id = None;
                self.current_canvas_texture_id = None;
                self.current_canvas_texture = None;
                self.offscreen_texture = None;
                self.offscreen_view = None;
            }
        }

        pub fn read_texture_pixel_rgba(
            &mut self,
            texture_id: u64,
            x: u32,
            y: u32,
        ) -> Result<[u8; 4], String> {
            self.submit_pending_buffer_writes("read_texture_pixel_rgba");
            let texture_resource = self
                .resources
                .textures
                .get(&texture_id)
                .ok_or_else(|| format!("GPUTexture {texture_id} was not found"))?;
            if x >= texture_resource.width || y >= texture_resource.height {
                return Err(format!(
                    "texture pixel coordinate {x},{y} outside {}x{} texture",
                    texture_resource.width, texture_resource.height
                ));
            }

            let mut encoder =
                self.runtime
                    .device
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("babylon-native-webgpu.test-read-texture-pixel"),
                    });
            let (staging_buffer, padded_bytes_per_row, unpadded_bytes_per_row) =
                copy_texture_to_readback_buffer(
                    &self.runtime.device,
                    &mut encoder,
                    &texture_resource.texture,
                    texture_resource.width,
                    texture_resource.height,
                    texture_resource.format,
                )?;
            self.runtime.queue.submit(Some(encoder.finish()));
            let rgba = map_readback_buffer_to_rgba(
                &self.runtime.device,
                &staging_buffer,
                padded_bytes_per_row,
                unpadded_bytes_per_row,
                texture_resource.width,
                texture_resource.height,
                texture_resource.format,
                true,
            )?;
            let offset = ((y as usize * texture_resource.width as usize) + x as usize) * 4;
            Ok([
                rgba.rgba[offset],
                rgba.rgba[offset + 1],
                rgba.rgba[offset + 2],
                rgba.rgba[offset + 3],
            ])
        }

        pub fn destroy_resource(&mut self, kind: u32, resource_id: u64) -> bool {
            if kind == 1 {
                self.submit_pending_buffer_writes("destroy_buffer");
            }
            match kind {
                1 => {
                    if let Some(buffer) = self.resources.buffers.remove(&resource_id) {
                        subtract_estimated_gpu_memory_bytes(buffer.size);
                        true
                    } else {
                        false
                    }
                }
                2 => {
                    if self.current_canvas_texture_id == Some(resource_id) {
                        self.current_canvas_texture_id = None;
                        self.current_canvas_texture = None;
                        self.current_canvas_id = None;
                        self.offscreen_texture = None;
                        self.offscreen_view = None;
                    }
                    self.canvas_targets
                        .retain(|_, target| target.texture_id != resource_id);
                    if let Some(texture) = self.resources.textures.remove(&resource_id) {
                        subtract_estimated_gpu_memory_bytes(estimated_texture_resource_bytes(
                            &texture,
                        ));
                        true
                    } else {
                        false
                    }
                }
                3 => self.resources.texture_views.remove(&resource_id).is_some(),
                4 => self.resources.samplers.remove(&resource_id).is_some(),
                5 => self.resources.shader_modules.remove(&resource_id).is_some(),
                6 => self
                    .resources
                    .bind_group_layouts
                    .remove(&resource_id)
                    .is_some(),
                7 => self
                    .resources
                    .pipeline_layouts
                    .remove(&resource_id)
                    .is_some(),
                8 => self.resources.bind_groups.remove(&resource_id).is_some(),
                9 => self
                    .resources
                    .render_pipelines
                    .remove(&resource_id)
                    .is_some(),
                10 => self
                    .resources
                    .command_encoders
                    .remove(&resource_id)
                    .is_some(),
                11 => self.resources.render_passes.remove(&resource_id).is_some(),
                12 => self
                    .resources
                    .command_buffers
                    .remove(&resource_id)
                    .is_some(),
                13 => self
                    .resources
                    .compute_pipelines
                    .remove(&resource_id)
                    .is_some(),
                14 => self.resources.compute_passes.remove(&resource_id).is_some(),
                15 => self.resources.query_sets.remove(&resource_id).is_some(),
                16 => self.resources.bundle_encoders.remove(&resource_id).is_some(),
                17 => self.resources.render_bundles.remove(&resource_id).is_some(),
                _ => false,
            }
        }

        pub fn invalidate_resource(&mut self, kind: u32, id: u64) {
            match kind {
                1 => {
                    if let Some(resource) = self.resources.buffers.get_mut(&id) {
                        self.pending_buffer_writes.retain(|write| write.buffer != resource.buffer);
                        resource.buffer.destroy();
                        resource.mapped = false;
                        resource.mapped_for_write = false;
                        resource.write_map_shadow = Vec::new();
                    }
                }
                2 => {
                    if let Some(resource) = self.resources.textures.get(&id) {
                        resource.texture.destroy();
                    }
                }
                15 => {
                    if let Some(queries) = self.resources.query_sets.get(&id) {
                        queries.destroy();
                    }
                }
                _ => {}
            }
        }
    }

    struct NativeReadbackCache {
        // Keep the HAL object alive until this cache entry is replaced.
        _owner: wgpu::Device,
        device_identity: usize,
        buffer: wgpu::Buffer,
    }

    static NATIVE_READBACK_CACHE: Mutex<Option<NativeReadbackCache>> = Mutex::new(None);
    static NATIVE_READBACK_IMPORT_GUARD: OnceLock<Mutex<()>> = OnceLock::new();
    static DEBUG_TEXTURE_IMPORT_STATE: OnceLock<Mutex<DebugTextureImportState>> = OnceLock::new();
    static DEBUG_TEXTURE_UPLOAD_PENDING: AtomicBool = AtomicBool::new(false);

    fn native_readback_import_guard() -> &'static Mutex<()> {
        NATIVE_READBACK_IMPORT_GUARD.get_or_init(|| Mutex::new(()))
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct DebugTextureSourceSignature {
        texture_ptr: usize,
        width: u32,
        height: u32,
        generation: u64,
    }

    #[derive(Default)]
    pub struct DebugTextureUploadData {
        pub width: u32,
        pub height: u32,
        pub rgba: Vec<u8>,
    }

    #[derive(Clone, Copy, Default)]
    pub struct DebugTextureImportStats {
        pub hash: u64,
        pub width: u32,
        pub height: u32,
        pub import_skip_count: u64,
    }

    #[derive(Default)]
    struct DebugTextureImportState {
        source_signature: Option<DebugTextureSourceSignature>,
        pending: Option<DebugTextureUploadData>,
        reusable: Option<DebugTextureUploadData>,
        stats: DebugTextureImportStats,
    }

    fn debug_texture_import_state() -> &'static Mutex<DebugTextureImportState> {
        DEBUG_TEXTURE_IMPORT_STATE.get_or_init(|| Mutex::new(DebugTextureImportState::default()))
    }

    fn hash_bytes(bytes: &[u8]) -> u64 {
        // 64-bit FNV-1a keeps this lightweight and deterministic across platforms.
        let mut hash = 0xcbf29ce484222325u64;
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash
    }

    fn make_debug_texture_source_signature(
        native_texture: *const c_void,
        width: u32,
        height: u32,
    ) -> DebugTextureSourceSignature {
        let mut texture_ptr = native_texture as usize;
        let mut generation = 0u64;

        if let Some(handle) = opaque_ptr_as_ref::<CanvasNativeTextureHandle>(native_texture) {
            if !handle.texture.is_null() {
                texture_ptr = handle.texture as usize;
            }

            generation = handle.generation;
        }

        DebugTextureSourceSignature {
            texture_ptr,
            width: width.max(1),
            height: height.max(1),
            generation,
        }
    }

    pub fn clear_debug_texture_import_state() {
        let mut state = match debug_texture_import_state().lock() {
            Ok(lock) => lock,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.source_signature = None;
        state.pending = None;
        state.reusable = None;
        state.stats = DebugTextureImportStats::default();
        DEBUG_TEXTURE_UPLOAD_PENDING.store(false, Ordering::Release);
    }

    pub fn debug_texture_import_stats() -> DebugTextureImportStats {
        let state = match debug_texture_import_state().lock() {
            Ok(lock) => lock,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.stats
    }

    pub fn take_pending_debug_texture_upload() -> Option<DebugTextureUploadData> {
        if !DEBUG_TEXTURE_UPLOAD_PENDING.load(Ordering::Acquire) {
            return None;
        }

        let mut state = match debug_texture_import_state().lock() {
            Ok(lock) => lock,
            Err(poisoned) => poisoned.into_inner(),
        };
        let pending = state.pending.take();
        if pending.is_none() {
            DEBUG_TEXTURE_UPLOAD_PENDING.store(false, Ordering::Release);
        }
        pending
    }

    pub fn recycle_debug_texture_upload(upload: DebugTextureUploadData) {
        let mut state = match debug_texture_import_state().lock() {
            Ok(lock) => lock,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.reusable = Some(upload);
    }

    pub fn set_debug_texture_from_native(
        native_texture: *const c_void,
        width: u32,
        height: u32,
    ) -> Result<DebugTextureImportStats, String> {
        if native_texture.is_null() {
            return Err("native texture handle pointer was null".to_string());
        }

        let signature = make_debug_texture_source_signature(native_texture, width, height);
        let mut upload = {
            let mut state = debug_texture_import_state()
                .lock()
                .map_err(|_| "debug texture import state lock poisoned".to_string())?;

            if state
                .source_signature
                .as_ref()
                .is_some_and(|last| *last == signature)
            {
                state.stats.import_skip_count = state.stats.import_skip_count.saturating_add(1);
                return Ok(state.stats);
            }

            state
                .pending
                .take()
                .or_else(|| state.reusable.take())
                .unwrap_or_default()
        };

        let (imported_width, imported_height) = import_native_texture_rgba_into(
            native_texture,
            signature.width,
            signature.height,
            &mut upload.rgba,
        )?;

        upload.width = imported_width;
        upload.height = imported_height;

        let mut state = debug_texture_import_state()
            .lock()
            .map_err(|_| "debug texture import state lock poisoned".to_string())?;
        let hash = hash_bytes(&upload.rgba);
        state.stats.hash = hash;
        state.stats.width = upload.width;
        state.stats.height = upload.height;
        state.source_signature = Some(signature);
        if let Some(previous) = state.pending.replace(upload) {
            state.reusable = Some(previous);
        }
        DEBUG_TEXTURE_UPLOAD_PENDING.store(true, Ordering::Release);

        Ok(state.stats)
    }

    fn acquire_native_readback_buffer(
        source_device: &wgpu::Device,
        required_size: u64,
    ) -> Result<wgpu::Buffer, String> {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "tvos", target_os = "visionos"))]
        type Api = wgpu::hal::api::Metal;
        #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "tvos", target_os = "visionos")))]
        type Api = wgpu::hal::api::Vulkan;
        // Clones have different wrapper addresses, and wgpu-core device IDs are
        // scoped to their instance. Only observe the HAL object's identity.
        let device_identity = unsafe { source_device.as_hal::<Api>() }
            .map(|device| std::ptr::from_ref(&*device) as usize);
        let mut cache = NATIVE_READBACK_CACHE
            .lock()
            .map_err(|_| "native readback cache lock poisoned".to_string())?;

        if let Some(entry) = cache.as_ref() {
            if Some(entry.device_identity) == device_identity && entry.buffer.size() >= required_size {
                return Ok(entry.buffer.clone());
            }
        }
        let buffer = source_device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("babylon-native-webgpu.native-debug-readback"),
            size: required_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        *cache = device_identity.map(|device_identity| NativeReadbackCache {
            _owner: source_device.clone(),
            device_identity,
            buffer: buffer.clone(),
        });
        Ok(buffer)
    }

    fn align_to(value: u32, alignment: u32) -> u32 {
        if alignment <= 1 {
            return value;
        }

        let remainder = value % alignment;
        if remainder == 0 {
            value
        } else {
            value.saturating_add(alignment - remainder)
        }
    }

    fn copy_texture_to_readback_buffer(
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        source_texture: &wgpu::Texture,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
    ) -> Result<(wgpu::Buffer, u32, u32), String> {
        let bytes_per_pixel = texture_format_bytes_per_pixel(format)
            .ok_or_else(|| format!("screenshot readback does not support format {format:?}"))?;
        let unpadded_bytes_per_row = width.saturating_mul(bytes_per_pixel);
        if unpadded_bytes_per_row == 0 || height == 0 {
            return Err("invalid screenshot extent".to_string());
        }

        let padded_bytes_per_row =
            align_to(unpadded_bytes_per_row, wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let buffer_size = (padded_bytes_per_row as u64).saturating_mul(height as u64);
        if buffer_size == 0 {
            return Err("invalid screenshot buffer size".to_string());
        }

        // Unlike a serialized Canvas import, these pixels can be consumed after a
        // later encoder has already submitted another screenshot.
        let staging_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("babylon-native-webgpu.screenshot-readback"),
            size: buffer_size,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: source_texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging_buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bytes_per_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );

        Ok((staging_buffer, padded_bytes_per_row, unpadded_bytes_per_row))
    }

    fn map_readback_buffer_to_rgba(
        device: &wgpu::Device,
        staging_buffer: &wgpu::Buffer,
        padded_bytes_per_row: u32,
        unpadded_bytes_per_row: u32,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
        float_rgb_is_linear: bool,
    ) -> Result<ScreenshotData, String> {
        let slice = staging_buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        slice.map_async(wgpu::MapMode::Read, move |result| {
            let _ = tx.send(result.map_err(|error| error.to_string()));
        });

        device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|error| format!("screenshot poll failed: {error}"))?;
        match rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(format!("screenshot map_async failed: {error}")),
            Err(error) => return Err(format!("screenshot map_async channel failed: {error}")),
        }

        let mapped = slice
            .get_mapped_range()
            .map_err(|error| format!("mapped range unavailable: {error}"))?;
        let expected_len = (width as usize)
            .saturating_mul(height as usize)
            .saturating_mul(4);
        let mut rgba = vec![0; expected_len];
        let source_bytes_per_pixel = texture_format_bytes_per_pixel(format)
            .ok_or_else(|| format!("screenshot readback does not support format {format:?}"))?
            as usize;
        for row in 0..(height as usize) {
            let src_start = row.saturating_mul(padded_bytes_per_row as usize);
            let dst_start = row.saturating_mul(width as usize).saturating_mul(4);
            match format {
                wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rgba8UnormSrgb => {
                    let src_end = src_start.saturating_add(unpadded_bytes_per_row as usize);
                    let dst_end = dst_start.saturating_add(width as usize * 4);
                    rgba[dst_start..dst_end].copy_from_slice(&mapped[src_start..src_end]);
                }
                wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => {
                    for x in 0..(width as usize) {
                        let src = src_start + x * source_bytes_per_pixel;
                        let dst = dst_start + x * 4;
                        rgba[dst] = mapped[src + 2];
                        rgba[dst + 1] = mapped[src + 1];
                        rgba[dst + 2] = mapped[src];
                        rgba[dst + 3] = mapped[src + 3];
                    }
                }
                wgpu::TextureFormat::Rgb10a2Unorm => {
                    for x in 0..(width as usize) {
                        let src = src_start + x * source_bytes_per_pixel;
                        let packed = u32::from_le_bytes([
                            mapped[src],
                            mapped[src + 1],
                            mapped[src + 2],
                            mapped[src + 3],
                        ]);
                        let dst = dst_start + x * 4;
                        rgba[dst] = (((packed & 0x3ff) * 255 + 511) / 1023) as u8;
                        rgba[dst + 1] = ((((packed >> 10) & 0x3ff) * 255 + 511) / 1023) as u8;
                        rgba[dst + 2] = ((((packed >> 20) & 0x3ff) * 255 + 511) / 1023) as u8;
                        rgba[dst + 3] = ((((packed >> 30) & 0x3) * 255 + 1) / 3) as u8;
                    }
                }
                wgpu::TextureFormat::Rgba16Float => {
                    for x in 0..(width as usize) {
                        let src = src_start + x * source_bytes_per_pixel;
                        let dst = dst_start + x * 4;
                        let encode_rgb = if float_rgb_is_linear { linear_to_srgb_u8 } else { linear_to_unorm_u8 };
                        rgba[dst] = encode_rgb(half_to_f32(u16::from_le_bytes([
                            mapped[src],
                            mapped[src + 1],
                        ])));
                        rgba[dst + 1] = encode_rgb(half_to_f32(u16::from_le_bytes([
                            mapped[src + 2],
                            mapped[src + 3],
                        ])));
                        rgba[dst + 2] = encode_rgb(half_to_f32(u16::from_le_bytes([
                            mapped[src + 4],
                            mapped[src + 5],
                        ])));
                        rgba[dst + 3] = linear_to_unorm_u8(half_to_f32(u16::from_le_bytes([
                            mapped[src + 6],
                            mapped[src + 7],
                        ])));
                    }
                }
                _ => {
                    return Err(format!(
                        "screenshot readback does not support format {format:?}"
                    ))
                }
            }
        }
        drop(mapped);
        staging_buffer.unmap();

        Ok(ScreenshotData {
            width,
            height,
            rgba,
        })
    }

    fn linear_to_unorm_u8(value: f32) -> u8 {
        if !value.is_finite() {
            return 0;
        }
        (value.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
    }

    fn linear_to_srgb_u8(value: f32) -> u8 {
        if !value.is_finite() {
            return 0;
        }
        let v = value.clamp(0.0, 1.0);
        let srgb = if v <= 0.003_130_8 {
            v * 12.92
        } else {
            1.055 * v.powf(1.0 / 2.4) - 0.055
        };
        (srgb.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
    }

    fn half_to_f32(bits: u16) -> f32 {
        let sign = if (bits & 0x8000) == 0 { 1.0 } else { -1.0 };
        let exponent = ((bits >> 10) & 0x1f) as i32;
        let mantissa = (bits & 0x03ff) as u32;

        match exponent {
            0 => sign * 2.0_f32.powi(-14) * (mantissa as f32 / 1024.0),
            31 => {
                if mantissa == 0 {
                    sign * f32::INFINITY
                } else {
                    f32::NAN
                }
            }
            _ => sign * 2.0_f32.powi(exponent - 15) * (1.0 + mantissa as f32 / 1024.0),
        }
    }

    fn with_mapped_native_rgba<T>(
        native_texture: *const c_void,
        requested_width: u32,
        requested_height: u32,
        consume: impl FnOnce(&[u8], u32, u32, u32) -> Result<T, String>,
    ) -> Result<T, String> {
        let _import_guard = native_readback_import_guard()
            .lock()
            .map_err(|_| "native texture import lock poisoned".to_string())?;

        if native_texture.is_null() {
            return Err("native texture handle pointer was null".to_string());
        }

        let native_handle = opaque_ptr_as_ref::<CanvasNativeTextureHandle>(native_texture)
            .ok_or_else(|| "native texture handle pointer was invalid".to_string())?;
        let source_texture = opaque_ptr_as_ref::<wgpu::Texture>(native_handle.texture)
            .ok_or_else(|| "native texture pointer was invalid".to_string())?;
        let source_device = opaque_ptr_as_ref::<wgpu::Device>(native_handle.device)
            .ok_or_else(|| "native device pointer was invalid".to_string())?;
        let source_queue = opaque_ptr_as_ref::<wgpu::Queue>(native_handle.queue)
            .ok_or_else(|| "native queue pointer was invalid".to_string())?;

        let width = if requested_width == 0 {
            native_handle.width
        } else {
            requested_width
        }
        .max(1);
        let height = if requested_height == 0 {
            native_handle.height
        } else {
            requested_height
        }
        .max(1);

        let unpadded_bytes_per_row = width.saturating_mul(4);
        if unpadded_bytes_per_row == 0 {
            return Err("invalid native texture width".to_string());
        }
        let padded_bytes_per_row =
            align_to(unpadded_bytes_per_row, wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let buffer_size = (padded_bytes_per_row as u64).saturating_mul(height as u64);
        if buffer_size == 0 {
            return Err("invalid native texture size".to_string());
        }

        let staging_buffer = acquire_native_readback_buffer(source_device, buffer_size)?;

        let mut encoder = source_device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("babylon-native-webgpu.native-debug-readback-encoder"),
        });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: source_texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging_buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bytes_per_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        source_queue.submit(Some(encoder.finish()));

        let slice = staging_buffer.slice(..buffer_size);
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        slice.map_async(wgpu::MapMode::Read, move |result| {
            let _ = tx.send(result.map_err(|error| error.to_string()));
        });

        source_device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|error| format!("native texture poll failed: {error}"))?;
        match rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(format!("native texture map_async failed: {error}")),
            Err(error) => return Err(format!("native texture map_async channel failed: {error}")),
        }

        let mapped = slice
            .get_mapped_range()
            .map_err(|error| format!("mapped range unavailable: {error}"))?;
        let result = consume(&mapped, width, height, padded_bytes_per_row);
        drop(mapped);
        staging_buffer.unmap();
        result
    }

    pub fn import_native_texture_rgba_into(
        native_texture: *const c_void,
        requested_width: u32,
        requested_height: u32,
        rgba: &mut Vec<u8>,
    ) -> Result<(u32, u32), String> {
        with_mapped_native_rgba(native_texture, requested_width, requested_height, |mapped, width, height, stride| {
            let row_bytes = width as usize * 4;
            let size = row_bytes * height as usize;
            rgba.clear();
            rgba.reserve(size);
            if row_bytes == stride as usize {
                rgba.extend_from_slice(&mapped[..size]);
            } else {
                for row in mapped.chunks_exact(stride as usize).take(height as usize) {
                    rgba.extend_from_slice(&row[..row_bytes]);
                }
            }
            Ok((width, height))
        })
    }

    #[repr(C)]
    #[derive(Clone, Copy, Pod, Zeroable)]
    struct DebugCubeVertex {
        position: [f32; 3],
        color: [f32; 3],
        uv: [f32; 2],
        face_id: u32,
    }

    const DEBUG_CUBE_SHADER_WGSL: &str = r#"
    struct Uniforms {
        mvp: mat4x4<f32>,
    };
    
    @group(0) @binding(0)
    var<uniform> uniforms: Uniforms;
    
    struct VertexIn {
        @location(0) position: vec3<f32>,
        @location(1) color: vec3<f32>,
        @location(2) uv: vec2<f32>,
        @location(3) face_id: u32,
    };
    
    struct VertexOut {
        @builtin(position) position: vec4<f32>,
        @location(0) color: vec3<f32>,
        @location(1) uv: vec2<f32>,
        @location(2) @interpolate(flat) face_id: u32,
    };
    
    @group(0) @binding(1)
    var canvas_sampler: sampler;
    
    @group(0) @binding(2)
    var canvas_texture: texture_2d<f32>;
    
    @vertex
    fn vs_main(input: VertexIn) -> VertexOut {
        var output: VertexOut;
        output.position = uniforms.mvp * vec4<f32>(input.position, 1.0);
        output.color = input.color;
        output.uv = input.uv;
        output.face_id = input.face_id;
        return output;
    }
    
    @fragment
    fn fs_main(input: VertexOut) -> @location(0) vec4<f32> {
        let sampled_uv = vec2<f32>(1.0 - input.uv.x, input.uv.y);
        let sampled = textureSample(canvas_texture, canvas_sampler, sampled_uv);
        if (input.face_id == 1u) {
            return sampled;
        }
        return mix(vec4<f32>(input.color, 1.0), sampled, 0.35);
    }
    "#;

    const DEBUG_CUBE_INDICES: [u16; 36] = [
        0, 1, 2, 2, 3, 0, 4, 5, 6, 6, 7, 4, 8, 9, 10, 10, 11, 8, 12, 13, 14, 14, 15, 12, 16, 17,
        18, 18, 19, 16, 20, 21, 22, 22, 23, 20,
    ];

    fn build_debug_cube_vertices() -> [DebugCubeVertex; 24] {
        const POSITIONS: [[f32; 3]; 8] = [
            [-1.0, -1.0, -1.0],
            [1.0, -1.0, -1.0],
            [1.0, 1.0, -1.0],
            [-1.0, 1.0, -1.0],
            [-1.0, -1.0, 1.0],
            [1.0, -1.0, 1.0],
            [1.0, 1.0, 1.0],
            [-1.0, 1.0, 1.0],
        ];
        const UVS: [[f32; 2]; 4] = [[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]];
        const FACE_LAYOUT: [([usize; 4], [f32; 3], u32); 6] = [
            ([0, 1, 2, 3], [1.0, 0.2, 0.2], 0),    // back
            ([4, 5, 6, 7], [1.0, 0.2, 1.0], 1),    // front textured
            ([0, 3, 7, 4], [0.95, 0.25, 0.25], 2), // left
            ([1, 5, 6, 2], [0.25, 0.95, 0.25], 3), // right
            ([3, 2, 6, 7], [0.25, 0.25, 0.95], 4), // top
            ([0, 4, 5, 1], [0.95, 0.95, 0.25], 5), // bottom
        ];

        let mut vertices = [DebugCubeVertex::zeroed(); 24];
        for (face_index, (corners, color, face_id)) in FACE_LAYOUT.iter().enumerate() {
            let base = face_index * 4;
            for corner_index in 0..4 {
                vertices[base + corner_index] = DebugCubeVertex {
                    position: POSITIONS[corners[corner_index]],
                    color: *color,
                    uv: UVS[corner_index],
                    face_id: *face_id,
                };
            }
        }
        vertices
    }

    pub fn create_default_debug_cube_renderer(runtime: &LocalRuntimeState) -> DebugCubeRenderer {
        let vertices = build_debug_cube_vertices();
        DebugCubeRenderer::new(
            runtime,
            DEBUG_CUBE_SHADER_WGSL,
            std::mem::size_of::<[f32; 16]>() as u64,
            bytemuck::cast_slice(&vertices),
            std::mem::size_of::<DebugCubeVertex>() as u64,
            bytemuck::cast_slice(&DEBUG_CUBE_INDICES),
            DEBUG_CUBE_INDICES.len() as u32,
        )
    }

    fn create_canvas_texture_with_view(
        device: &wgpu::Device,
        width: u32,
        height: u32,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("babylon-native-webgpu.canvas-texture"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("babylon-native-webgpu.canvas-texture-view"),
            ..Default::default()
        });
        (texture, view)
    }

    pub fn create_debug_cube_bind_group(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        uniform_buffer: &wgpu::Buffer,
        canvas_sampler: &wgpu::Sampler,
        canvas_texture_view: &wgpu::TextureView,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("babylon-native-webgpu.uniform-bind-group"),
            layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buffer.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(canvas_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(canvas_texture_view),
                },
            ],
        })
    }

    fn create_debug_cube_bind_group_layout(device: &wgpu::Device) -> wgpu::BindGroupLayout {
        device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("babylon-native-webgpu.uniform-bind-group-layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        })
    }

    fn bytes_per_pixel(format: wgpu::TextureFormat) -> u64 {
        match format {
            wgpu::TextureFormat::Rgba8Unorm
            | wgpu::TextureFormat::Rgba8UnormSrgb
            | wgpu::TextureFormat::Bgra8Unorm
            | wgpu::TextureFormat::Bgra8UnormSrgb
            | wgpu::TextureFormat::Rgb10a2Unorm
            | wgpu::TextureFormat::Depth24Plus
            | wgpu::TextureFormat::Depth24PlusStencil8
            | wgpu::TextureFormat::Depth32Float => 4,
            wgpu::TextureFormat::Rgba16Float => 8,
            _ => 4,
        }
    }

    fn estimated_texture_bytes(width: u32, height: u32, format: wgpu::TextureFormat) -> u64 {
        u64::from(width.max(1))
            .saturating_mul(u64::from(height.max(1)))
            .saturating_mul(bytes_per_pixel(format))
    }

    fn mul_matrix(a: [f32; 16], b: [f32; 16]) -> [f32; 16] {
        let mut out = [0.0f32; 16];
        for col in 0..4 {
            for row in 0..4 {
                out[col * 4 + row] = a[row] * b[col * 4]
                    + a[4 + row] * b[col * 4 + 1]
                    + a[8 + row] * b[col * 4 + 2]
                    + a[12 + row] * b[col * 4 + 3];
            }
        }

        out
    }

    fn translation_matrix(x: f32, y: f32, z: f32) -> [f32; 16] {
        [
            1.0, 0.0, 0.0, 0.0, // col 0
            0.0, 1.0, 0.0, 0.0, // col 1
            0.0, 0.0, 1.0, 0.0, // col 2
            x, y, z, 1.0, // col 3
        ]
    }

    fn rotation_x_matrix(angle: f32) -> [f32; 16] {
        let c = angle.cos();
        let s = angle.sin();

        [
            1.0, 0.0, 0.0, 0.0, // col 0
            0.0, c, s, 0.0, // col 1
            0.0, -s, c, 0.0, // col 2
            0.0, 0.0, 0.0, 1.0, // col 3
        ]
    }

    fn rotation_y_matrix(angle: f32) -> [f32; 16] {
        let c = angle.cos();
        let s = angle.sin();

        [
            c, 0.0, -s, 0.0, // col 0
            0.0, 1.0, 0.0, 0.0, // col 1
            s, 0.0, c, 0.0, // col 2
            0.0, 0.0, 0.0, 1.0, // col 3
        ]
    }

    fn perspective_rh_zo(fovy: f32, aspect: f32, near: f32, far: f32) -> [f32; 16] {
        let f = 1.0 / (fovy * 0.5).tan();

        [
            f / aspect,
            0.0,
            0.0,
            0.0, // col 0
            0.0,
            f,
            0.0,
            0.0, // col 1
            0.0,
            0.0,
            far / (near - far),
            -1.0, // col 2
            0.0,
            0.0,
            (near * far) / (near - far),
            0.0, // col 3
        ]
    }

    impl DebugCubeRenderer {
        pub fn new(
            runtime: &LocalRuntimeState,
            shader_source: &str,
            uniform_buffer_size: u64,
            vertex_data: &[u8],
            vertex_stride: u64,
            index_data: &[u8],
            index_count: u32,
        ) -> Self {
            let (offscreen_texture, offscreen_view) = if runtime.surface.is_none() {
                let (texture, view) =
                    runtime.create_offscreen_target(runtime.width, runtime.height);
                (Some(texture), Some(view))
            } else {
                (None, None)
            };

            let (depth_texture, depth_view) =
                runtime.create_depth_target(runtime.width, runtime.height);

            let shader = runtime
                .device
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("babylon-native-webgpu.cube-shader"),
                    source: wgpu::ShaderSource::Wgsl(shader_source.into()),
                });
            let uniform_buffer = runtime.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("babylon-native-webgpu.uniform-buffer"),
                size: uniform_buffer_size,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let canvas_sampler = runtime.device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("babylon-native-webgpu.canvas-sampler"),
                address_mode_u: wgpu::AddressMode::ClampToEdge,
                address_mode_v: wgpu::AddressMode::ClampToEdge,
                address_mode_w: wgpu::AddressMode::ClampToEdge,
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                mipmap_filter: wgpu::MipmapFilterMode::Linear,
                ..Default::default()
            });
            let (canvas_texture, canvas_texture_view) =
                create_canvas_texture_with_view(&runtime.device, 1, 1);
            runtime.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &canvas_texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &[255u8, 255u8, 255u8, 255u8],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
            let uniform_bind_group_layout = create_debug_cube_bind_group_layout(&runtime.device);
            let uniform_bind_group = create_debug_cube_bind_group(
                &runtime.device,
                &uniform_bind_group_layout,
                &uniform_buffer,
                &canvas_sampler,
                &canvas_texture_view,
            );
            let pipeline_layout =
                runtime
                    .device
                    .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                        label: Some("babylon-native-webgpu.pipeline-layout"),
                        bind_group_layouts: &[Some(&uniform_bind_group_layout)],
                        immediate_size: 0,
                    });
            let vertex_buffer =
                runtime
                    .device
                    .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: Some("babylon-native-webgpu.vertex-buffer"),
                        contents: vertex_data,
                        usage: wgpu::BufferUsages::VERTEX,
                    });
            let index_buffer =
                runtime
                    .device
                    .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: Some("babylon-native-webgpu.index-buffer"),
                        contents: index_data,
                        usage: wgpu::BufferUsages::INDEX,
                    });
            let vertex_attributes = [
                wgpu::VertexAttribute {
                    offset: 0,
                    shader_location: 0,
                    format: wgpu::VertexFormat::Float32x3,
                },
                wgpu::VertexAttribute {
                    offset: 12,
                    shader_location: 1,
                    format: wgpu::VertexFormat::Float32x3,
                },
                wgpu::VertexAttribute {
                    offset: 24,
                    shader_location: 2,
                    format: wgpu::VertexFormat::Float32x2,
                },
                wgpu::VertexAttribute {
                    offset: 32,
                    shader_location: 3,
                    format: wgpu::VertexFormat::Uint32,
                },
            ];
            let render_pipeline =
                runtime
                    .device
                    .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                        label: Some("babylon-native-webgpu.cube-pipeline"),
                        layout: Some(&pipeline_layout),
                        vertex: wgpu::VertexState {
                            module: &shader,
                            entry_point: Some("vs_main"),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            buffers: &[Some(wgpu::VertexBufferLayout {
                                array_stride: vertex_stride,
                                step_mode: wgpu::VertexStepMode::Vertex,
                                attributes: &vertex_attributes,
                            })],
                        },
                        primitive: wgpu::PrimitiveState {
                            topology: wgpu::PrimitiveTopology::TriangleList,
                            strip_index_format: None,
                            front_face: wgpu::FrontFace::Ccw,
                            cull_mode: None,
                            unclipped_depth: false,
                            polygon_mode: wgpu::PolygonMode::Fill,
                            conservative: false,
                        },
                        depth_stencil: Some(wgpu::DepthStencilState {
                            format: wgpu::TextureFormat::Depth32Float,
                            depth_write_enabled: Some(true),
                            depth_compare: Some(wgpu::CompareFunction::Less),
                            stencil: wgpu::StencilState::default(),
                            bias: wgpu::DepthBiasState::default(),
                        }),
                        multisample: wgpu::MultisampleState::default(),
                        fragment: Some(wgpu::FragmentState {
                            module: &shader,
                            entry_point: Some("fs_main"),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            targets: &[Some(wgpu::ColorTargetState {
                                format: runtime.render_target_format,
                                blend: Some(wgpu::BlendState::REPLACE),
                                write_mask: wgpu::ColorWrites::ALL,
                            })],
                        }),
                        multiview_mask: None,
                        cache: None,
                    });

            Self {
                offscreen_texture,
                offscreen_view,
                depth_texture,
                depth_view,
                render_pipeline,
                uniform_bind_group_layout,
                uniform_buffer,
                uniform_buffer_size,
                uniform_bind_group,
                canvas_sampler,
                canvas_texture,
                canvas_texture_view,
                canvas_texture_width: 1,
                canvas_texture_height: 1,
                vertex_buffer,
                vertex_buffer_size: vertex_data.len() as u64,
                index_buffer,
                index_buffer_size: index_data.len() as u64,
                index_count,
                width: runtime.width,
                height: runtime.height,
                frame_index: 0,
            }
        }

        pub fn estimated_gpu_memory_bytes_base(&self, runtime: &LocalRuntimeState) -> u64 {
            let mut total = self
                .uniform_buffer_size
                .saturating_add(self.vertex_buffer_size)
                .saturating_add(self.index_buffer_size);

            total = total.saturating_add(estimated_texture_bytes(
                self.canvas_texture_width,
                self.canvas_texture_height,
                wgpu::TextureFormat::Rgba8Unorm,
            ));

            total = total.saturating_add(estimated_texture_bytes(
                self.width,
                self.height,
                wgpu::TextureFormat::Depth32Float,
            ));

            if runtime.surface.is_some() {
                if let Some(config) = runtime.surface_config.as_ref() {
                    // Swapchain depth is driver-managed; estimate double-buffered color allocations only.
                    total = total.saturating_add(
                        estimated_texture_bytes(config.width, config.height, config.format)
                            .saturating_mul(2),
                    );
                }
            } else {
                total = total.saturating_add(estimated_texture_bytes(
                    self.width,
                    self.height,
                    runtime.render_target_format,
                ));
            }

            total
        }

        fn update_uniforms(&mut self, runtime: &LocalRuntimeState) {
            let aspect = (self.width as f32 / self.height.max(1) as f32).max(0.0001);
            let t = self.frame_index as f32 * 0.016;

            let projection = perspective_rh_zo(60.0_f32.to_radians(), aspect, 0.1, 100.0);
            let view = translation_matrix(0.0, 0.0, -4.5);
            // Keep the textured face visible during validation while still animating.
            let model = mul_matrix(rotation_y_matrix(0.55 + t * 0.35), rotation_x_matrix(-0.20));
            let mvp = mul_matrix(mul_matrix(projection, view), model);
            runtime
                .queue
                .write_buffer(&self.uniform_buffer, 0, bytemuck::cast_slice(&mvp));
        }

        pub fn install_debug_texture(
            &mut self,
            runtime: &LocalRuntimeState,
            upload_width: u32,
            upload_height: u32,
            rgba: &[u8],
        ) -> bool {
            if upload_width == 0 || upload_height == 0 {
                return false;
            }

            let width = runtime.clamped_dimension(upload_width);
            let height = runtime.clamped_dimension(upload_height);
            let expected_len = (width as usize)
                .saturating_mul(height as usize)
                .saturating_mul(4);
            if rgba.len() < expected_len {
                return false;
            }

            if self.canvas_texture_width != width || self.canvas_texture_height != height {
                // Recreate only on dimension changes; steady-state updates reuse the same GPU objects.
                // Eagerly destroy replaced storage to avoid long-lived allocations when
                // workloads repeatedly resize upload textures.
                self.canvas_texture.destroy();
                let (texture, view) =
                    create_canvas_texture_with_view(&runtime.device, width, height);
                self.canvas_texture = texture;
                self.canvas_texture_view = view;
                self.canvas_texture_width = width;
                self.canvas_texture_height = height;
                self.uniform_bind_group = create_debug_cube_bind_group(
                    &runtime.device,
                    &self.uniform_bind_group_layout,
                    &self.uniform_buffer,
                    &self.canvas_sampler,
                    &self.canvas_texture_view,
                );
            }

            runtime.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.canvas_texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &rgba[..expected_len],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(width.saturating_mul(4)),
                    rows_per_image: Some(height),
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
            true
        }

        pub fn resize(&mut self, runtime: &mut LocalRuntimeState, width: u32, height: u32) {
            (self.width, self.height) = runtime.clamped_extent(width, height);

            if runtime.surface.is_some() {
                runtime.reconfigure_surface(self.width, self.height);
            } else {
                let (texture, view) = runtime.create_offscreen_target(self.width, self.height);
                self.offscreen_texture = Some(texture);
                self.offscreen_view = Some(view);
            }

            let (depth_texture, depth_view) = runtime.create_depth_target(self.width, self.height);
            self.depth_texture = depth_texture;
            self.depth_view = depth_view;
        }

        pub fn render(
            &mut self,
            runtime: &mut LocalRuntimeState,
            draw_enabled: bool,
            screenshot_requested: bool,
        ) -> Result<Option<ScreenshotData>, String> {
            // The interop cube path is a temporary presentation shim while
            // BabylonJS WebGPU command coverage is incrementally replaced with
            // upstream wgpu-native C-ABI ownership. Keep rendering gated by
            // observed WebGPU JS draw traffic so native output reflects the
            // JS->C++->Rust path instead of free-running independently.
            if !draw_enabled {
                return Ok(None);
            }

            self.update_uniforms(runtime);

            let (color_view, surface_frame) = match acquire_draw_target(
                runtime,
                self.width,
                self.height,
                &mut self.offscreen_texture,
                &mut self.offscreen_view,
            )? {
                DrawTargetAcquireResult::Ready {
                    color_view,
                    surface_frame,
                } => (color_view, surface_frame),
                DrawTargetAcquireResult::Reconfigure => {
                    runtime.reconfigure_surface(self.width, self.height);
                    return Ok(None);
                }
                DrawTargetAcquireResult::SkipFrame => {
                    return Ok(None);
                }
            };

            let mut encoder =
                runtime
                    .device
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("babylon-native-webgpu.encoder"),
                    });

            {
                let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("babylon-native-webgpu.cube-pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &color_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.03,
                                g: 0.05,
                                b: 0.08,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                        view: &self.depth_view,
                        depth_ops: Some(wgpu::Operations {
                            load: wgpu::LoadOp::Clear(1.0),
                            store: wgpu::StoreOp::Store,
                        }),
                        stencil_ops: None,
                    }),
                    occlusion_query_set: None,
                    timestamp_writes: None,
                    multiview_mask: None,
                });

                render_pass.set_pipeline(&self.render_pipeline);
                render_pass.set_bind_group(0, &self.uniform_bind_group, &[]);
                render_pass.set_vertex_buffer(0, self.vertex_buffer.slice(..));
                render_pass
                    .set_index_buffer(self.index_buffer.slice(..), wgpu::IndexFormat::Uint16);
                render_pass.draw_indexed(0..self.index_count, 0, 0..1);
            }

            let capture = if screenshot_requested {
                if surface_frame.is_some()
                    && !runtime
                        .surface_config
                        .as_ref()
                        .map(|config| config.usage.contains(wgpu::TextureUsages::COPY_SRC))
                        .unwrap_or(false)
                {
                    return Err(
                        "surface texture does not support screenshot COPY_SRC usage".to_string()
                    );
                }

                let source_texture = surface_frame
                    .as_ref()
                    .map(|frame| &frame.texture)
                    .or_else(|| self.offscreen_texture.as_ref())
                    .ok_or_else(|| "screenshot source texture was unavailable".to_string())?;

                Some(copy_texture_to_readback_buffer(
                    &runtime.device,
                    &mut encoder,
                    source_texture,
                    self.width,
                    self.height,
                    runtime.render_target_format,
                )?)
            } else {
                None
            };

            let command_buffer = encoder.finish();
            if capture.is_none() {
                submit_and_present(
                    &runtime.device,
                    &runtime.queue,
                    &mut runtime.presentation_retirement,
                    command_buffer,
                    surface_frame,
                );
            } else {
                runtime.queue.submit(Some(command_buffer));
                if let Some(frame) = surface_frame {
                    runtime.queue.present(frame);
                }
            }

            self.frame_index = self.frame_index.wrapping_add(1);
            if let Some((staging_buffer, padded_bytes_per_row, unpadded_bytes_per_row)) = capture {
                map_readback_buffer_to_rgba(
                    &runtime.device,
                    &staging_buffer,
                    padded_bytes_per_row,
                    unpadded_bytes_per_row,
                    self.width,
                    self.height,
                    runtime.render_target_format,
                    true,
                )
                .map(Some)
            } else {
                Ok(None)
            }
        }
    }

    impl LocalRuntimeState {
        pub fn bootstrap(config: LocalBootstrapConfig) -> Result<Self, String> {
            let requested_width = config.width.max(1);
            let requested_height = config.height.max(1);

            let instance = create_local_instance()?;
            let surface = create_local_surface(&instance, config.surface_layer)?;

            let bootstrap =
                bootstrap_local_wgpu_runtime(&instance, surface.as_ref(), config.prefer_low_power)?;
            let max_texture_dimension_2d = bootstrap.limits.max_texture_dimension_2d.max(1);
            let (width, height) =
                clamped_extent(requested_width, requested_height, max_texture_dimension_2d);

            let mut surface_config = None;
            if let Some(surface_ref) = surface.as_ref() {
                let config = configure_local_surface(
                    surface_ref,
                    &bootstrap.adapter,
                    &bootstrap.device,
                    width,
                    height,
                    config.hdr10,
                )?;
                surface_config = Some(config);
            }

            let render_target_format = surface_config
                .as_ref()
                .map(|config| config.format)
                .unwrap_or(wgpu::TextureFormat::Rgba8Unorm);
            let resolved_adapter_info = AdapterProbeInfo {
                backend: map_local_backend_to_babylon_backend(bootstrap.adapter_info.backend),
                vendor_id: bootstrap.adapter_info.vendor,
                device_id: bootstrap.adapter_info.device,
                adapter_name: bootstrap.adapter_info.name.clone(),
                feature_info: make_feature_info(
                    &bootstrap.adapter_info,
                    bootstrap.enabled_features,
                    bootstrap.queue.get_timestamp_period(),
                ),
            };

            Ok(Self {
                device: bootstrap.device,
                queue: bootstrap.queue,
                surface,
                instance,
                adapter: bootstrap.adapter,
                surface_config,
                resolved_adapter_info,
                max_texture_dimension_2d,
                width,
                height,
                render_target_format,
                hdr10: config.hdr10,
                used_fallback_adapter: bootstrap.used_fallback_adapter,
                surface_acquire_failures: 0,
                presentation_retirement: super::presentation_retirement::PresentationRetirement::new(),
            })
        }

        pub fn reconfigure_surface(&mut self, width: u32, height: u32) {
            self.width = width.max(1);
            self.height = height.max(1);

            if let (Some(surface), Some(config)) =
                (self.surface.as_ref(), self.surface_config.as_mut())
            {
                reconfigure_local_surface(surface, &self.device, config, self.width, self.height);
            }
        }

        pub fn clamped_dimension(&self, value: u32) -> u32 {
            clamp_dimension(value, self.max_texture_dimension_2d)
        }

        pub fn clamped_extent(&self, width: u32, height: u32) -> (u32, u32) {
            clamped_extent(width, height, self.max_texture_dimension_2d)
        }

        pub fn create_offscreen_target(
            &self,
            width: u32,
            height: u32,
        ) -> (wgpu::Texture, wgpu::TextureView) {
            let (width, height) = self.clamped_extent(width, height);
            let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("babylon-native-webgpu.offscreen-color"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: self.render_target_format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
                texture_binding_view_dimension: None,
            });

            let view = texture.create_view(&wgpu::TextureViewDescriptor {
                label: Some("babylon-native-webgpu.offscreen-color-view"),
                ..Default::default()
            });
            (texture, view)
        }

        pub fn create_depth_target(
            &self,
            width: u32,
            height: u32,
        ) -> (wgpu::Texture, wgpu::TextureView) {
            let (width, height) = self.clamped_extent(width, height);
            let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("babylon-native-webgpu.depth"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Depth32Float,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
                texture_binding_view_dimension: None,
            });

            let view = texture.create_view(&wgpu::TextureViewDescriptor {
                label: Some("babylon-native-webgpu.depth-view"),
                ..Default::default()
            });
            (texture, view)
        }
    }

    fn clamp_dimension(value: u32, max_dimension: u32) -> u32 {
        value.max(1).min(max_dimension.max(1))
    }

    fn clamped_extent(width: u32, height: u32, max_dimension: u32) -> (u32, u32) {
        (
            clamp_dimension(width, max_dimension),
            clamp_dimension(height, max_dimension),
        )
    }

    pub fn create_local_surface(
        _instance: &wgpu::Instance,
        surface_layer: *mut c_void,
    ) -> Result<Option<wgpu::Surface<'static>>, String> {
        if surface_layer.is_null() {
            return Ok(None);
        }

        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        ))]
        {
            // SAFETY: The caller passes a valid CoreAnimation layer pointer that stays alive
            // for the lifetime of the created surface.
            return unsafe {
                _instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(
                    surface_layer,
                ))
            }
            .map(Some)
            .map_err(|error| format!("Failed to create CoreAnimation surface: {error}"));
        }

        #[cfg(target_os = "android")]
        {
            use raw_window_handle::{
                AndroidDisplayHandle, AndroidNdkWindowHandle, RawDisplayHandle, RawWindowHandle,
            };
            use std::ptr::NonNull;

            let native_window = NonNull::new(surface_layer)
                .ok_or_else(|| "Android surface pointer was null.".to_string())?;
            let raw_display_handle = RawDisplayHandle::Android(AndroidDisplayHandle::new());
            let raw_window_handle =
                RawWindowHandle::AndroidNdk(AndroidNdkWindowHandle::new(native_window));

            // SAFETY: The caller passes an ANativeWindow* that remains valid while the
            // surface is alive.
            return unsafe {
                _instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                    raw_display_handle: Some(raw_display_handle),
                    raw_window_handle,
                })
            }
            .map(Some)
            .map_err(|error| format!("Failed to create Android Vulkan surface: {error}"));
        }

        #[cfg(target_os = "windows")]
        {
            use raw_window_handle::{
                RawDisplayHandle, RawWindowHandle, Win32WindowHandle, WindowsDisplayHandle,
            };
            use std::num::NonZeroIsize;

            let hwnd = NonZeroIsize::new(surface_layer as isize)
                .ok_or_else(|| "Windows HWND pointer was null.".to_string())?;
            let raw_display_handle = RawDisplayHandle::Windows(WindowsDisplayHandle::new());
            let raw_window_handle = RawWindowHandle::Win32(Win32WindowHandle::new(hwnd));

            // SAFETY: The caller passes a valid HWND that remains alive while the
            // surface is alive.
            return unsafe {
                _instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                    raw_display_handle: Some(raw_display_handle),
                    raw_window_handle,
                })
            }
            .map(Some)
            .map_err(|error| format!("Failed to create Win32 DX12 surface: {error}"));
        }

        #[allow(unreachable_code)]
        {
            Ok(None)
        }
    }

    pub fn configure_local_surface(
        surface: &wgpu::Surface<'static>,
        adapter: &wgpu::Adapter,
        device: &wgpu::Device,
        width: u32,
        height: u32,
        hdr10: bool,
    ) -> Result<wgpu::SurfaceConfiguration, String> {
        let mut config = surface
            .get_default_config(adapter, width.max(1), height.max(1))
            .ok_or_else(|| "Surface returned no default configuration.".to_string())?;

        let caps = surface.get_capabilities(adapter);
        let encoded_hdr_supported = caps
            .color_spaces(wgpu::TextureFormat::Rgba16Float)
            .contains(wgpu::SurfaceColorSpaces::EXTENDED_SRGB);
        if hdr10 && !encoded_hdr_supported {
            return Err("HDR canvas presentation requires Rgba16Float with the extended sRGB transfer; this surface does not support that pair. Disable HDR for SDR presentation.".to_string());
        }
        if hdr10 {
            config.format = wgpu::TextureFormat::Rgba16Float;
            // WebGPU's default canvas color space uses the sRGB transfer even
            // for float textures. Auto selects linear scRGB on native Metal.
            config.color_space = wgpu::SurfaceColorSpace::ExtendedSrgb;
            config.view_formats = vec![];
        } else if caps.formats.contains(&wgpu::TextureFormat::Bgra8UnormSrgb) {
            config.format = wgpu::TextureFormat::Bgra8UnormSrgb;
            config.view_formats = vec![wgpu::TextureFormat::Bgra8Unorm];
        } else if caps.formats.contains(&wgpu::TextureFormat::Bgra8Unorm) {
            config.format = wgpu::TextureFormat::Bgra8Unorm;
            config.view_formats = vec![wgpu::TextureFormat::Bgra8UnormSrgb];
        }
        if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::Opaque) {
            config.alpha_mode = wgpu::CompositeAlphaMode::Opaque;
        }
        if caps.usages.contains(wgpu::TextureUsages::COPY_SRC) {
            config.usage |= wgpu::TextureUsages::COPY_SRC;
        }
        if caps.usages.contains(wgpu::TextureUsages::COPY_DST) {
            config.usage |= wgpu::TextureUsages::COPY_DST;
        }

        // Android's libvulkan MAILBOX path can allocate an extra BufferQueue slot beyond
        // wgpu's 3-image swapchain ("dequeueBuffer returned unrecognized buffer" ->
        // VK_ERROR_OUT_OF_DATE_KHR), causing full swapchain recreation every 3rd VSync.
        // Prefer Fifo on Android when supported.
        #[cfg(target_os = "android")]
        if caps.present_modes.contains(&wgpu::PresentMode::Fifo) {
            config.present_mode = wgpu::PresentMode::Fifo;
        }

        surface.configure(device, &config);
        eprintln!(
            "NativeWebGPU surface configured: size={}x{} format={:?} colorSpace={:?} hdr10={} formats={:?}",
            config.width, config.height, config.format, config.color_space, hdr10, caps.formats
        );
        Ok(config)
    }

    pub fn reconfigure_local_surface(
        surface: &wgpu::Surface<'static>,
        device: &wgpu::Device,
        surface_config: &mut wgpu::SurfaceConfiguration,
        width: u32,
        height: u32,
    ) {
        surface_config.width = width.max(1);
        surface_config.height = height.max(1);
        surface.configure(device, surface_config);
    }

    pub enum DrawTargetAcquireResult {
        Ready {
            color_view: wgpu::TextureView,
            surface_frame: Option<wgpu::SurfaceTexture>,
        },
        Reconfigure,
        SkipFrame,
    }

    pub fn acquire_draw_target(
        runtime: &mut LocalRuntimeState,
        width: u32,
        height: u32,
        offscreen_texture: &mut Option<wgpu::Texture>,
        offscreen_view: &mut Option<wgpu::TextureView>,
    ) -> Result<DrawTargetAcquireResult, String> {
        if let Some(surface) = runtime.surface.as_ref() {
            let surface_texture_result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    surface.get_current_texture()
                }));
            return match surface_texture_result {
                Err(_) => Ok(DrawTargetAcquireResult::Reconfigure),
                Ok(surface_result) => match surface_result {
                    wgpu::CurrentSurfaceTexture::Success(surface_frame)
                    | wgpu::CurrentSurfaceTexture::Suboptimal(surface_frame) => {
                        runtime.surface_acquire_failures = 0;
                        let color_view =
                            surface_frame
                                .texture
                                .create_view(&wgpu::TextureViewDescriptor {
                                    label: Some("babylon-native-webgpu.surface-view"),
                                    ..Default::default()
                                });
                        Ok(DrawTargetAcquireResult::Ready {
                            color_view,
                            surface_frame: Some(surface_frame),
                        })
                    }
                    wgpu::CurrentSurfaceTexture::Lost | wgpu::CurrentSurfaceTexture::Outdated => {
                        runtime.surface_acquire_failures = 0;
                        Ok(DrawTargetAcquireResult::Reconfigure)
                    }
                    wgpu::CurrentSurfaceTexture::Timeout
                    | wgpu::CurrentSurfaceTexture::Occluded => {
                        // Recover from transient acquire failures by forcing a
                        // reconfigure after a few consecutive skips.
                        runtime.surface_acquire_failures =
                            runtime.surface_acquire_failures.saturating_add(1);
                        if runtime.surface_acquire_failures >= 4 {
                            runtime.surface_acquire_failures = 0;
                            Ok(DrawTargetAcquireResult::Reconfigure)
                        } else {
                            Ok(DrawTargetAcquireResult::SkipFrame)
                        }
                    }
                    wgpu::CurrentSurfaceTexture::Validation => {
                        Ok(DrawTargetAcquireResult::Reconfigure)
                    }
                },
            };
        }

        if offscreen_view.is_none() {
            let (texture, view) = runtime.create_offscreen_target(width, height);
            *offscreen_texture = Some(texture);
            *offscreen_view = Some(view);
        }

        let color_view = offscreen_view
            .as_ref()
            .ok_or_else(|| {
                "offscreen render target view was not available after creation".to_string()
            })?
            .clone();

        Ok(DrawTargetAcquireResult::Ready {
            color_view,
            surface_frame: None,
        })
    }

    pub fn submit_and_present(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        retirement: &mut super::presentation_retirement::PresentationRetirement<wgpu::SubmissionIndex>,
        command_buffer: wgpu::CommandBuffer,
        surface_frame: Option<wgpu::SurfaceTexture>,
    ) {
        let Some(submission) = queue.submit(Some(command_buffer)) else {
            return;
        };
        let oldest = retirement.submit(submission);
        if let Some(frame) = surface_frame {
            trace_surface_texture(&frame.texture);
            queue.present(frame);
        }

        static BOUNDED_POLL: OnceLock<bool> = OnceLock::new();
        if *BOUNDED_POLL.get_or_init(|| {
            std::env::var("BABYLON_NATIVE_WEBGPU_PROFILE_BOUNDED_POLL").as_deref() == Ok("1")
        }) {
            // Preserve overlap and bound outstanding presentations without draining the whole queue.
            let poll = oldest.map_or(wgpu::PollType::Poll, |submission_index| wgpu::PollType::Wait {
                submission_index: Some(submission_index),
                timeout: None,
            });
            let _ = device.poll(poll);
            return;
        }

        // Keep backend housekeeping progressing so completed submissions are
        // reclaimed without waiting for explicit map/poll paths.
        //
        // iOS simulator builds are especially sensitive to delayed submission
        // retirement and can exhibit sustained RSS growth unless we block for
        // completion. Use the stronger mode only on simulator targets.
        #[cfg(all(
            any(target_os = "ios", target_os = "tvos", target_os = "visionos"),
            target_abi = "sim"
        ))]
        {
            let _ = device.poll(wgpu::PollType::wait_indefinitely());
        }

        #[cfg(all(
            any(target_os = "ios", target_os = "tvos", target_os = "visionos"),
            not(target_abi = "sim")
        ))]
        {
            static IOS_SUBMIT_POLL_TICK: std::sync::atomic::AtomicU32 =
                std::sync::atomic::AtomicU32::new(0);
            let tick = IOS_SUBMIT_POLL_TICK.fetch_add(1, Ordering::Relaxed);
            let poll_mode = if tick % 8 == 0 {
                wgpu::PollType::wait_indefinitely()
            } else {
                wgpu::PollType::Poll
            };
            let _ = device.poll(poll_mode);
        }

        #[cfg(not(any(target_os = "ios", target_os = "tvos", target_os = "visionos")))]
        {
            static NON_IOS_SUBMIT_POLL_TICK: std::sync::atomic::AtomicU32 =
                std::sync::atomic::AtomicU32::new(0);
            let tick = NON_IOS_SUBMIT_POLL_TICK.fetch_add(1, Ordering::Relaxed);
            let poll_mode = if tick % 120 == 0 {
                // Bound queue residency drift in long-running sessions while
                // keeping steady-state frame pacing non-blocking.
                wgpu::PollType::wait_indefinitely()
            } else {
                wgpu::PollType::Poll
            };
            let _ = device.poll(poll_mode);
        }
    }

    fn trace_surface_texture(texture: &wgpu::Texture) {
        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        ))]
        {
            use objc2_metal::{MTLResource, MTLTexture};
            static ENABLED: OnceLock<bool> = OnceLock::new();
            if !*ENABLED.get_or_init(|| {
                std::env::var_os("BABYLON_NATIVE_WEBGPU_PROFILE_SURFACE").is_some()
            }) {
                return;
            }
            // Only inspect a live acquired texture; never retain the drawable.
            if let Some(hal) = unsafe { texture.as_hal::<wgpu::hal::api::Metal>() } {
                let raw = hal.raw_handle();
                let entry = (
                    texture.width(),
                    texture.height(),
                    raw.width(),
                    raw.height(),
                    raw.allocatedSize(),
                );
                type SurfaceSize = (u32, u32, usize, usize, usize);
                static SEEN: OnceLock<Mutex<std::collections::HashSet<SurfaceSize>>> = OnceLock::new();
                if SEEN.get_or_init(Default::default).lock().unwrap().insert(entry) {
                    eprintln!(
                        "NativeWebGPU surface inventory: configured={}x{} actual={}x{} allocatedBytes={}",
                        entry.0, entry.1, entry.2, entry.3, entry.4
                    );
                }
            }
        }
        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        )))]
        let _ = texture;
    }

    fn map_local_backend_to_babylon_backend(backend: wgpu::Backend) -> u32 {
        match backend {
            wgpu::Backend::Vulkan => 1,
            wgpu::Backend::Metal => 2,
            wgpu::Backend::Dx12 => 3,
            wgpu::Backend::Gl => 4,
            _ => 0,
        }
    }

    pub fn preferred_wgpu_backends() -> wgpu::Backends {
        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos"
        ))]
        {
            return wgpu::Backends::METAL;
        }

        #[cfg(target_os = "windows")]
        {
            return wgpu::Backends::DX12;
        }

        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "tvos",
            target_os = "visionos",
            target_os = "windows"
        )))]
        {
            return wgpu::Backends::VULKAN;
        }
    }

    pub(super) fn device_memory_hints(info: &wgpu::AdapterInfo) -> wgpu::MemoryHints {
        // Both Vulkan devices suballocate from the same limited system memory on Adreno 5xx.
        if cfg!(target_os = "android")
            && info.backend == wgpu::Backend::Vulkan
            && info.vendor == 0x5143
            && (0x0500_0000..0x0600_0000).contains(&info.device)
        {
            wgpu::MemoryHints::MemoryUsage
        } else {
            wgpu::MemoryHints::default()
        }
    }

    pub fn create_local_instance() -> Result<wgpu::Instance, String> {
        #[allow(unused_mut)]
        let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
        descriptor.backends = preferred_wgpu_backends();
        descriptor.flags |= wgpu::InstanceFlags::AUTOMATIC_TIMESTAMP_NORMALIZATION;

        #[cfg(target_os = "android")]
        {
            descriptor.flags |= wgpu::InstanceFlags::ALLOW_UNDERLYING_NONCOMPLIANT_ADAPTER;
            let mut hal_desc = wgpu::hal::InstanceDescriptor {
                name: "BabylonNative",
                flags: descriptor.flags,
                memory_budget_thresholds: descriptor.memory_budget_thresholds,
                backend_options: descriptor.backend_options,
                telemetry: None,
                display: None,
            };
            // OpenXR 1.0 runtimes may use the KHR aliases even on Vulkan 1.1.
            let requested_debug_utils = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let instance = super::vulkan_instance_retry::create(|with_debug_utils| {
                if !with_debug_utils {
                    hal_desc.flags.remove(wgpu::InstanceFlags::DEBUG);
                    super::log_backend_error("Retrying Vulkan instance creation without VK_EXT_debug_utils");
                }
                let requested_debug_utils = requested_debug_utils.clone();
                unsafe { wgpu::hal::vulkan::Instance::init_with_callback(&hal_desc, Some(Box::new(move |args| {
                    requested_debug_utils.store(args.extensions.contains(&ash::ext::debug_utils::NAME), std::sync::atomic::Ordering::Relaxed);
                    let name = ash::khr::external_memory_capabilities::NAME;
                    if !args.extensions.contains(&name)
                        && args.entry.enumerate_instance_extension_properties(None).is_ok_and(|extensions|
                            extensions.iter().any(|ext| ext.extension_name_as_c_str().ok() == Some(name)))
                    {
                        args.extensions.push(name);
                    }
                }))) }
            }, |error| {
                requested_debug_utils.load(std::sync::atomic::Ordering::Relaxed)
                    && std::error::Error::source(error).and_then(|cause| cause.downcast_ref::<ash::vk::Result>())
                        == Some(&ash::vk::Result::ERROR_EXTENSION_NOT_PRESENT)
            }).map_err(|error| format!("failed to create Android Vulkan instance: {error}"))?;
            return Ok(unsafe { wgpu::Instance::from_hal::<wgpu::hal::api::Vulkan>(instance) });
        }

        #[cfg(not(target_os = "android"))]
        Ok(wgpu::Instance::new(descriptor))
    }

    pub fn bootstrap_local_wgpu_runtime(
        instance: &wgpu::Instance,
        compatible_surface: Option<&wgpu::Surface<'_>>,
        prefer_low_power: bool,
    ) -> Result<LocalBootstrapRuntime, String> {
        let power_preference = if prefer_low_power {
            wgpu::PowerPreference::LowPower
        } else {
            wgpu::PowerPreference::HighPerformance
        };

        fn try_adapter(
            adapter_errors: &mut Vec<String>,
            instance: &wgpu::Instance,
            power_preference: wgpu::PowerPreference,
            force_fallback_adapter: bool,
            surface: Option<&wgpu::Surface<'_>>,
            label: &'static str,
        ) -> Option<(wgpu::Adapter, bool)> {
            let options = wgpu::RequestAdapterOptions {
                power_preference,
                force_fallback_adapter,
                compatible_surface: surface,
                // Keep the adapter's real limits; the WebGPU bucket rounding is a
                // browser-facing convention that would only hide capacity here.
                apply_limit_buckets: false,
            };
            match pollster::block_on(instance.request_adapter(&options)) {
                Ok(adapter) => Some((adapter, force_fallback_adapter)),
                Err(error) => {
                    adapter_errors.push(format!("{label}={error}"));
                    None
                }
            }
        }

        let mut adapter_errors: Vec<String> = Vec::new();
        #[cfg(target_os = "android")]
        const ADAPTER_ATTEMPTS: &[(bool, bool, &str)] = &[
            // Android emulator/device behavior can vary with surface-backed
            // selection, so prefer unsurfaced probing first.
            (false, false, "without_surface"),
            (true, false, "with_surface"),
            (false, true, "without_surface_fallback"),
            (true, true, "with_surface_fallback"),
        ];
        #[cfg(not(target_os = "android"))]
        const ADAPTER_ATTEMPTS: &[(bool, bool, &str)] = &[
            (true, false, "with_surface"),
            (false, false, "without_surface"),
            (true, true, "with_surface_fallback"),
            (false, true, "without_surface_fallback"),
        ];

        let adapter_result =
            ADAPTER_ATTEMPTS
                .iter()
                .find_map(|(use_surface, force_fallback_adapter, label)| {
                    let surface = if *use_surface {
                        compatible_surface
                    } else {
                        None
                    };
                    if *use_surface && surface.is_none() {
                        return None;
                    }

                    try_adapter(
                        &mut adapter_errors,
                        instance,
                        power_preference,
                        *force_fallback_adapter,
                        surface,
                        label,
                    )
                });

        #[allow(unused_mut)]
        let (mut adapter, mut used_fallback_adapter) = adapter_result.ok_or_else(|| {
            format!(
                "Failed to acquire GPU adapter. {}",
                adapter_errors.join("; ")
            )
        })?;

        #[allow(unused_mut)]
        let mut adapter_info = adapter.get_info();
        #[allow(unused_mut)]
        let mut adapter_limits = adapter.limits();
        let make_device = |selected_adapter: &wgpu::Adapter, limits: &wgpu::Limits| {
            let supported_features = selected_adapter.features();
            let mut required_features = wgpu::Features::empty();
            required_features |= supported_features & wgpu::Features::TIMESTAMP_QUERY;
            #[cfg(target_os = "android")]
            if crate::xr_eye_timing::qualify_native_samples() {
                required_features |= supported_features & wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES;
            }
            if cfg!(feature = "vulkan-pipeline-cache") && selected_adapter.get_info().backend == wgpu::Backend::Vulkan {
                required_features |= supported_features & wgpu::Features::PIPELINE_CACHE;
            }
            if limits.max_multiview_view_count >= 2 {
                required_features |= supported_features & wgpu::Features::MULTIVIEW;
            }
            if supported_features.contains(wgpu::Features::MULTISAMPLE_ARRAY) {
                required_features |= wgpu::Features::MULTISAMPLE_ARRAY;
            }
            if supported_features.contains(wgpu::Features::EXTERNAL_TEXTURE) {
                required_features |= wgpu::Features::EXTERNAL_TEXTURE;
            }
            if supported_features.contains(wgpu::Features::BGRA8UNORM_STORAGE) {
                required_features |= wgpu::Features::BGRA8UNORM_STORAGE;
            }
            if supported_features.contains(wgpu::Features::INDIRECT_FIRST_INSTANCE) {
                required_features |= wgpu::Features::INDIRECT_FIRST_INSTANCE;
            }
            if supported_features.contains(wgpu::Features::FLOAT32_FILTERABLE) {
                required_features |= wgpu::Features::FLOAT32_FILTERABLE;
            }
            if supported_features.contains(wgpu::Features::SHADER_F16) {
                required_features |= wgpu::Features::SHADER_F16;
            }
            if supported_features.contains(wgpu::Features::SUBGROUP) {
                required_features |= wgpu::Features::SUBGROUP;
            }
            if supported_features.contains(wgpu::Features::SUBGROUP_BARRIER) {
                required_features |= wgpu::Features::SUBGROUP_BARRIER;
            }
            if supported_features.contains(wgpu::Features::TEXTURE_COMPRESSION_BC) {
                required_features |= wgpu::Features::TEXTURE_COMPRESSION_BC;
            }
            if supported_features.contains(wgpu::Features::TEXTURE_COMPRESSION_BC_SLICED_3D) {
                required_features |= wgpu::Features::TEXTURE_COMPRESSION_BC_SLICED_3D;
            }
            if supported_features.contains(wgpu::Features::TEXTURE_COMPRESSION_ETC2) {
                required_features |= wgpu::Features::TEXTURE_COMPRESSION_ETC2;
            }
            if supported_features.contains(wgpu::Features::TEXTURE_COMPRESSION_ASTC) {
                required_features |= wgpu::Features::TEXTURE_COMPRESSION_ASTC;
            }
            if supported_features.contains(wgpu::Features::TEXTURE_COMPRESSION_ASTC_SLICED_3D) {
                required_features |= wgpu::Features::TEXTURE_COMPRESSION_ASTC_SLICED_3D;
            }

            let descriptor = wgpu::DeviceDescriptor {
                label: Some("babylon-native-webgpu.device"),
                required_features,
                required_limits: limits.clone(),
                experimental_features: wgpu::ExperimentalFeatures::disabled(),
                memory_hints: device_memory_hints(&selected_adapter.get_info()),
                trace: wgpu::Trace::default(),
                default_queue: wgpu::QueueDescriptor::default(),
            };

            #[cfg(target_os = "android")]
            {
                let hal_adapter = unsafe { selected_adapter.as_hal::<wgpu::hal::api::Vulkan>() }
                    .ok_or_else(|| "selected Android adapter is not Vulkan-backed".to_string())?;
                let xr_external_memory_extension =
                    ash::android::external_memory_android_hardware_buffer::NAME;
                let xr_extensions = [xr_external_memory_extension, ash::ext::queue_family_foreign::NAME];
                for name in xr_extensions {
                    if !hal_adapter.physical_device_capabilities().supports_extension(name) {
                        return Err(format!("Android OpenXR external memory requires {}", name.to_string_lossy()));
                    }
                }

                // XR application render targets are ordinary WebGPU images, not Vulkan
                // subsampled images. Both bits must be present to use a density map.
                let density_extension = ash::ext::fragment_density_map::NAME;
                let instance = hal_adapter.shared_instance();
                let mut density = ash::vk::PhysicalDeviceFragmentDensityMapFeaturesEXT::default();
                if instance.instance_api_version() >= ash::vk::API_VERSION_1_1
                    && hal_adapter.physical_device_capabilities().supports_extension(density_extension)
                {
                    let mut features = ash::vk::PhysicalDeviceFeatures2::default().push_next(&mut density);
                    unsafe { instance.raw_instance().get_physical_device_features2(hal_adapter.raw_physical_device(), &mut features) };
                }
                let enable_density = density.fragment_density_map != 0 && density.fragment_density_map_non_subsampled_images != 0;
                density.fragment_density_map_dynamic = ash::vk::FALSE;
                let hal_device = unsafe {
                    hal_adapter.open_with_callback(
                        required_features,
                        limits,
                        &descriptor.memory_hints,
                        Some(Box::new(|args| {
                            if enable_density {
                                args.extensions.push(density_extension);
                                *args.create_info = args.create_info.push_next(&mut density);
                            }
                            for name in xr_extensions.into_iter().chain([ash::khr::external_memory::NAME, ash::khr::get_memory_requirements2::NAME]) {
                                if hal_adapter.physical_device_capabilities().supports_extension(name) && !args.extensions.contains(&name) {
                                    args.extensions.push(name);
                                }
                            }
                        })),
                    )
                }
                .map_err(|error| {
                    format!("failed to create XR-compatible Vulkan device: {error}")
                })?;
                if enable_density {
                    unsafe { hal_device.device.enable_fragment_density_pipelines(); }
                }
                unsafe {
                    selected_adapter
                        .create_device_from_hal::<wgpu::hal::api::Vulkan>(hal_device, &descriptor)
                }
                .map(|(device, queue)| (device, queue, required_features))
                .map_err(|error| format!("failed to register XR-compatible Vulkan device: {error}"))
            }

            #[cfg(not(target_os = "android"))]
            {
                pollster::block_on(selected_adapter.request_device(&descriptor))
                    .map(|(device, queue)| (device, queue, required_features))
                    .map_err(|error| error.to_string())
            }
        };
        #[allow(unused_mut)]
        let mut device_result = make_device(&adapter, &adapter_limits);

        #[cfg(target_os = "android")]
        if device_result.is_err() {
            // Keep one strict recovery path for Android emulator variability.
            if let Some((retry_adapter, retry_used_fallback)) = try_adapter(
                &mut adapter_errors,
                instance,
                wgpu::PowerPreference::LowPower,
                true,
                None,
                "retry_low_power_fallback",
            ) {
                adapter = retry_adapter;
                used_fallback_adapter = retry_used_fallback;
                adapter_info = adapter.get_info();
                adapter_limits = adapter.limits();
                device_result = make_device(&adapter, &adapter_limits);
            }
        }

        let (device, queue, enabled_features) = device_result.map_err(|error| {
            format!(
                "Failed to create GPU device: {error} (adapter=\"{}\" backend={:?})",
                adapter_info.name, adapter_info.backend
            )
        })?;

        crate::error_bridge::install(&device);
        crate::DEVICE_LOST.store(false, Ordering::Release);
        device.set_device_lost_callback(|reason, message| {
            if reason == wgpu::DeviceLostReason::Destroyed {
                return;
            }
            crate::DEVICE_LOST.store(true, Ordering::Release);
            let error = format!("NativeWebGPU device lost ({reason:?}): {message}");
            eprintln!("{error}");
            crate::set_last_error(&error);
            crate::error_bridge::record(4, error);
        });

        Ok(LocalBootstrapRuntime {
            adapter,
            adapter_info,
            limits: adapter_limits,
            enabled_features,
            device,
            queue,
            used_fallback_adapter,
        })
    }

    // The `enabled` submodule lives in compute.rs but is declared as a child of
    // `upstream_wgpu_native` so that `use super::*` inside compute.rs resolves to
    // the types and helpers defined in this module.
    #[path = "compute.rs"]
    mod enabled;

    pub use enabled::{dispatch_compute_global, version};
    pub(crate) use enabled::ComputeCache;

    #[cfg(test)]
    mod tests {
        use super::map_texture_format;

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn write_mapped_buffers_read_initial_and_previous_host_bytes() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 1, height: 1, surface_layer: std::ptr::null_mut(), prefer_low_power: false, hdr10: false,
            }).unwrap();
            // Babylon's vertex initialization does not request MAP_READ or MAP_WRITE.
            let vertex = context.create_buffer(16, 0x20, true).unwrap();
            let mut bytes = [99; 16];
            context.read_buffer(vertex, 0, &mut bytes).unwrap();
            assert_eq!(bytes, [0; 16]);
            context.unmap_buffer(vertex);

            let staging = context.create_buffer(16, 0x02 | 0x04, true).unwrap();
            let update = [1u8, 3, 5, 7];
            context.write_mapped_ranges(staging, 0, 16, &[crate::BabylonWgpuMappedRangeWrite {
                offset: 8, data: update.as_ptr(), data_len: update.len(),
            }]).unwrap();
            let (tx, rx) = std::sync::mpsc::channel::<bool>();
            extern "C" fn completed(context: usize, success: bool) {
                let tx = unsafe { Box::from_raw(context as *mut std::sync::mpsc::Sender<bool>) };
                let _ = tx.send(success);
            }
            context.begin_map(staging, 2, 8, 8, completed, Box::into_raw(Box::new(tx)) as usize).unwrap();
            assert!(rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap());
            context.finish_map(staging).unwrap();
            let mut remapped = [99; 8];
            context.read_buffer(staging, 8, &mut remapped).unwrap();
            assert_eq!(remapped, [1, 3, 5, 7, 0, 0, 0, 0]);
            context.unmap_buffer(staging);
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn empty_pipeline_slots_preserve_subsequent_bindings_without_exposing_a_binding() {
            use serde_json::json;
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 1, height: 1, surface_layer: std::ptr::null_mut(), prefer_low_power: false, hdr10: false,
            }).unwrap();
            let empty = context.create_bind_group_layout(r#"{"entries":[]}"#).unwrap();
            let storage = context.create_bind_group_layout(
                r#"{"entries":[{"binding":0,"visibility":4,"buffer":{"type":"storage"}}]}"#,
            ).unwrap();
            for first in [serde_json::Value::Null, json!({"$nativeId":empty})] {
                let layout = context.create_pipeline_layout(
                    &json!({"bindGroupLayouts":[first,{"$nativeId":storage}]}).to_string(),
                ).unwrap();
                for group in [1, 0] {
                    let shader = context.create_shader_module(&format!(
                        "@group({group}) @binding(0) var<storage, read_write> count: u32; @compute @workgroup_size(1) fn main() {{ count = 1u; }}"
                    )).unwrap();
                    let pipeline = context.create_compute_pipeline(&json!({
                        "layout":{"$nativeId":layout},"compute":{"module":{"$nativeId":shader}}
                    }).to_string());
                    assert_eq!(pipeline.is_ok(), group == 1, "{pipeline:?}");
                }
            }
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn discard_only_the_matching_completed_msaa_resolve() {
            let mut ctx = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16, height: 16, surface_layer: std::ptr::null_mut(), prefer_low_power: false, hdr10: false,
            }).unwrap();
            let mut image = |format, samples| ctx.create_texture(&serde_json::json!({
                "size":{"width":16,"height":16},"format":format,"sampleCount":samples,"usage":16
            }).to_string()).unwrap();
            let color = image("rgba8unorm", 4);
            let depth = image("depth24plus-stencil8", 4);
            let resolve = image("rgba8unorm", 1);
            let cv = ctx.create_texture_view(color, "{}").unwrap();
            let dv = ctx.create_texture_view(depth, "{}").unwrap();
            let rv = ctx.create_texture_view(resolve, "{}").unwrap();
            let enc = ctx.create_command_encoder().unwrap();
            for load in ["load","clear"] {
                let desc = serde_json::json!({"colorAttachments":[{"view":{"$nativeId":cv},"resolveTarget":{"$nativeId":rv},
                    "loadOp":load,"storeOp":"store","clearValue":[0.0,0.0,0.0,1.0]}],"depthStencilAttachment":{
                    "view":{"$nativeId":dv},"depthLoadOp":"clear","depthStoreOp":"store","depthClearValue":1.0,
                    "stencilLoadOp":"clear","stencilStoreOp":"store","stencilClearValue":0}});
                let pass = ctx.command_encoder_begin_render_pass(enc, &desc.to_string()).unwrap();
                ctx.render_pass_end(pass).unwrap();
                assert!(!ctx.discard_resolved_msaa(enc, resolve, depth, color));
                assert_eq!(ctx.discard_resolved_msaa(enc, color, depth, resolve), load == "clear");
                let Some(super::EncoderCommand::RenderPass { descriptor, .. }) = ctx.resources.command_encoders[&enc].commands.last() else { panic!() };
                let c = descriptor.color_attachments[0].as_ref().unwrap();
                let d = descriptor.depth_stencil_attachment.as_ref().unwrap();
                assert!(c.resolve_target.is_some());
                let store = if load == "clear" { wgpu::StoreOp::Discard } else { wgpu::StoreOp::Store };
                assert_eq!((c.store, d.depth_ops.unwrap().store, d.stencil_ops.unwrap().store), (store, store, store));
            }
            ctx.command_encoder_finish(enc).unwrap();
            assert!(!ctx.discard_resolved_msaa(enc, color, depth, resolve));

            // Multiview 2-layer MSAA passes resolving into a 2-layer target also discard private MSAA attachments.
            if ctx.runtime.device.features().contains(wgpu::Features::MULTIVIEW | wgpu::Features::MULTISAMPLE_ARRAY) {
                let mut array_image = |format, samples| ctx.create_texture(&serde_json::json!({
                    "size":{"width":16,"height":16,"depthOrArrayLayers":2},"format":format,"sampleCount":samples,"usage":16
                }).to_string()).unwrap();
                let mv_color = array_image("rgba8unorm", 4);
                let mv_depth = array_image("depth24plus-stencil8", 4);
                let mv_resolve = array_image("rgba8unorm", 1);
                let mv_view_desc = r#"{"dimension":"2d-array","baseArrayLayer":0,"arrayLayerCount":2}"#;
                let mv_cv = ctx.create_texture_view(mv_color, mv_view_desc).unwrap();
                let mv_dv = ctx.create_texture_view(mv_depth, mv_view_desc).unwrap();
                let mv_rv = ctx.create_texture_view(mv_resolve, mv_view_desc).unwrap();
                let mv_enc = ctx.create_command_encoder().unwrap();
                for load in ["load", "clear"] {
                    let desc = serde_json::json!({"viewCount":2,"colorAttachments":[{"view":{"$nativeId":mv_cv},"resolveTarget":{"$nativeId":mv_rv},
                        "loadOp":load,"storeOp":"store","clearValue":[0.0,0.0,0.0,1.0]}],"depthStencilAttachment":{
                        "view":{"$nativeId":mv_dv},"depthLoadOp":"clear","depthStoreOp":"store","depthClearValue":1.0,
                        "stencilLoadOp":"clear","stencilStoreOp":"store","stencilClearValue":0}});
                    let pass = ctx.command_encoder_begin_render_pass(mv_enc, &desc.to_string()).unwrap();
                    ctx.render_pass_end(pass).unwrap();
                    assert_eq!(ctx.discard_resolved_msaa(mv_enc, mv_color, mv_depth, mv_resolve), load == "clear");
                }
                ctx.command_encoder_finish(mv_enc).unwrap();
            }
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn openxr_release_preserves_distinct_eye_contents_and_accepts_shared_eye_images() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16, height: 16, surface_layer: std::ptr::null_mut(), prefer_low_power: false, hdr10: false,
            }).unwrap();
            let descriptor = r#"{"size":{"width":1,"height":1},"format":"rgba8unorm","usage":19}"#;
            let left = context.create_texture(descriptor).unwrap();
            let right = context.create_texture(descriptor).unwrap();
            assert!(context.prepare_openxr_textures_for_release(&[], false).unwrap().is_none());
            assert!(context.prepare_openxr_textures_for_release(&[left, u64::MAX], false).is_err());
            assert!(context.resources.textures[&left].xr_release == super::XrReleaseState::FirstUse);
            let index = context.prepare_openxr_textures_for_release(&[left], false).unwrap().expect("nonempty release submission");
            context.release_device().poll(wgpu::PollType::Wait { submission_index: Some(index), timeout: Some(std::time::Duration::from_secs(5)) }).unwrap();
            assert_eq!(context.read_texture_pixel_rgba(left, 0, 0).unwrap(), [0; 4]);
            for (id, pixel) in [(left, [10, 20, 30, 255]), (right, [30, 20, 10, 255])] {
                let tex = &context.resources.textures[&id].texture;
                context.runtime.queue.write_texture(tex.as_image_copy(), &pixel,
                    wgpu::TexelCopyBufferLayout::default(), tex.size());
            }
            assert!(context.prepare_openxr_textures_for_release(&[left, u64::MAX], false).is_err());
            for ids in [&[left][..], &[left, right], &[left, left]] {
                context.prepare_openxr_textures_for_release(ids, false).unwrap();
                assert_eq!(context.read_texture_pixel_rgba(left, 0, 0).unwrap(), [10, 20, 30, 255]);
                assert_eq!(context.read_texture_pixel_rgba(right, 0, 0).unwrap(), [30, 20, 10, 255]);
            }
            let view = context.create_texture_view(left, "{}").unwrap();
            let encoder = context.create_command_encoder().unwrap();
            let descriptor = serde_json::json!({"colorAttachments":[{
                "view":{"$nativeId":view},"loadOp":"load","storeOp":"discard"
            }]});
            let pass = context.command_encoder_begin_render_pass(encoder, &descriptor.to_string()).unwrap();
            context.render_pass_end(pass).unwrap();
            let buffer = context.command_encoder_finish(encoder).unwrap();
            context.prepare_openxr_textures_for_release(&[left, right], false).unwrap();
            context.queue_submit(&[buffer]).unwrap();
            context.prepare_openxr_textures_for_release(&[left, right], false).unwrap();
            assert!(context.resources.textures[&left].xr_release == super::XrReleaseState::MayDiscard);
            assert!(context.resources.textures[&right].xr_release == super::XrReleaseState::Initialized);
            assert_eq!(context.read_texture_pixel_rgba(left, 0, 0).unwrap(), [0; 4]);
            assert_eq!(context.read_texture_pixel_rgba(right, 0, 0).unwrap(), [30, 20, 10, 255]);
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn multiview_msaa_array_resolves_distinct_eyes() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16, height: 16, surface_layer: std::ptr::null_mut(), prefer_low_power: false, hdr10: false,
            }).unwrap();
            let features = context.runtime.device.features();
            assert!(
                features.contains(wgpu::Features::MULTISAMPLE_ARRAY),
                "expected MULTISAMPLE_ARRAY enabled on Metal/Vulkan adapter"
            );
            if !features.contains(wgpu::Features::MULTIVIEW) {
                return;
            }
            // Match Babylon.js WebGPUTextureManager.createMSAATexture (RenderAttachment | TextureBinding = 20)
            let msaa_color = context.create_texture(
                r#"{"size":{"width":8,"height":8,"depthOrArrayLayers":2},"format":"rgba8unorm","sampleCount":4,"usage":20}"#
            ).unwrap();
            let msaa_depth = context.create_texture(
                r#"{"size":{"width":8,"height":8,"depthOrArrayLayers":2},"format":"depth24plus-stencil8","sampleCount":4,"usage":20}"#
            ).unwrap();
            let resolve_color = context.create_texture(
                r#"{"size":{"width":8,"height":8,"depthOrArrayLayers":2},"format":"rgba8unorm","sampleCount":1,"usage":17}"#
            ).unwrap();
            let array_view_desc = r#"{"dimension":"2d-array","baseArrayLayer":0,"arrayLayerCount":2}"#;
            let msaa_color_view = context.create_texture_view(msaa_color, array_view_desc).unwrap();
            let msaa_depth_view = context.create_texture_view(msaa_depth, array_view_desc).unwrap();
            let resolve_color_view = context.create_texture_view(resolve_color, array_view_desc).unwrap();

            let shader = context.create_shader_module(r#"
                struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) @interpolate(flat) eye: u32 };
                @vertex fn vs(@builtin(vertex_index) vid: u32, @builtin(view_index) eye: u32) -> VsOut {
                    var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
                    return VsOut(vec4<f32>(p[vid], 0.5, 1.0), eye);
                }
                @fragment fn fs(in: VsOut) -> @location(0) vec4<f32> {
                    return select(vec4<f32>(1.0, 0.0, 0.0, 1.0), vec4<f32>(0.0, 0.0, 1.0, 1.0), in.eye != 0u);
                }
            "#).unwrap();
            let pipeline_desc = serde_json::json!({
                "layout": "auto",
                "vertex": { "module": { "$nativeId": shader }, "entryPoint": "vs" },
                "fragment": {
                    "module": { "$nativeId": shader },
                    "entryPoint": "fs",
                    "targets": [{ "format": "rgba8unorm" }]
                },
                "depthStencil": { "format": "depth24plus-stencil8", "depthWriteEnabled": true, "depthCompare": "always" },
                "multisample": { "count": 4 },
                "multiviewMask": 3
            });
            let pipeline = context.create_render_pipeline(&pipeline_desc.to_string()).unwrap();

            let enc = context.create_command_encoder().unwrap();
            let pass_desc = serde_json::json!({
                "colorAttachments": [{
                    "view": { "$nativeId": msaa_color_view },
                    "resolveTarget": { "$nativeId": resolve_color_view },
                    "loadOp": "clear",
                    "storeOp": "discard",
                    "clearValue": { "r": 0.0, "g": 0.0, "b": 0.0, "a": 1.0 }
                }],
                "depthStencilAttachment": {
                    "view": { "$nativeId": msaa_depth_view },
                    "depthLoadOp": "clear",
                    "depthStoreOp": "discard",
                    "depthClearValue": 1.0,
                    "stencilLoadOp": "clear",
                    "stencilStoreOp": "discard",
                    "stencilClearValue": 0
                },
                "multiviewMask": 3
            });
            let pass = context.command_encoder_begin_render_pass(enc, &pass_desc.to_string()).unwrap();
            context.render_pass_set_pipeline(pass, pipeline).unwrap();
            context.render_pass_push_command(pass, super::RenderPassCommand::Draw {
                vertices: 0..3, instances: 0..1,
            }).unwrap();
            context.render_pass_end(pass).unwrap();
            let cmd = context.command_encoder_finish(enc).unwrap();
            context.queue_submit(&[cmd]).unwrap();

            // Read back eye 0 and eye 1 from the 2-layer resolve texture
            let read_layer = |ctx: &super::InteropBackendContext, layer: u32| -> [u8; 4] {
                let buf = ctx.runtime.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("mv_msaa_readback"),
                    size: 256,
                    usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                    mapped_at_creation: false,
                });
                let mut encoder = ctx.runtime.device.create_command_encoder(&Default::default());
                encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        texture: &ctx.resources.textures[&resolve_color].texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d { x: 4, y: 4, z: layer },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer: &buf,
                        layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(256), rows_per_image: Some(1) },
                    },
                    wgpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 },
                );
                let idx = ctx.runtime.queue.submit([encoder.finish()]);
                let slice = buf.slice(..4);
                slice.map_async(wgpu::MapMode::Read, |_| {});
                ctx.runtime.device.poll(wgpu::PollType::Wait { submission_index: idx, timeout: Some(std::time::Duration::from_secs(5)) }).unwrap();
                let data = slice.get_mapped_range().unwrap();
                [data[0], data[1], data[2], data[3]]
            };
            assert_eq!(read_layer(&context, 0), [255, 0, 0, 255], "eye 0 should resolve to red");
            assert_eq!(read_layer(&context, 1), [0, 0, 255, 255], "eye 1 should resolve to blue");

            // Also verify executing a multiview GPURenderBundle (viewCount=2) inside a multiview MSAA pass
            // resolves both eyes cleanly without validation errors.
            let bundle_desc = serde_json::json!({
                "colorFormats": ["rgba8unorm"],
                "depthStencilFormat": "depth24plus-stencil8",
                "sampleCount": 4,
                "viewCount": 2
            });
            let bundle_enc = context.create_bundle_encoder(&bundle_desc.to_string()).unwrap();
            context.render_pass_set_pipeline(bundle_enc, pipeline).unwrap();
            context.render_pass_push_command(bundle_enc, super::RenderPassCommand::Draw {
                vertices: 0..3, instances: 0..1,
            }).unwrap();
            let bundle = context.finish_bundle(bundle_enc, "mv_msaa_bundle").unwrap();

            let enc2 = context.create_command_encoder().unwrap();
            let pass2 = context.command_encoder_begin_render_pass(enc2, &pass_desc.to_string()).unwrap();
            assert_eq!(context.execute_bundles(pass2, &[bundle]).unwrap(), 1);
            context.render_pass_end(pass2).unwrap();
            let cmd2 = context.command_encoder_finish(enc2).unwrap();
            context.queue_submit(&[cmd2]).unwrap();
            assert_eq!(read_layer(&context, 0), [255, 0, 0, 255], "bundle eye 0 should resolve to red");
            assert_eq!(read_layer(&context, 1), [0, 0, 255, 255], "bundle eye 1 should resolve to blue");
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn canvas_readback_reuses_buffers_by_device_identity_and_capacity() {
            let create = || super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 1, height: 1, surface_layer: std::ptr::null_mut(), prefer_low_power: false, hdr10: false,
            }).unwrap();
            let first = create();
            let second = create();
            let _guard = super::native_readback_import_guard().lock().unwrap();
            let mut canvas_device = first.runtime.device.clone();
            let small = super::acquire_native_readback_buffer(&canvas_device, 256).unwrap();
            let sibling = first.runtime.device.clone();
            assert_eq!(small, super::acquire_native_readback_buffer(&sibling, 128).unwrap());
            let large = super::acquire_native_readback_buffer(&canvas_device, small.size() + 256).unwrap();
            assert_ne!(small, large);
            canvas_device = second.runtime.device.clone();
            let replacement = super::acquire_native_readback_buffer(&canvas_device, 256).unwrap();
            assert_eq!(replacement.size(), 256);
            let mut encoder = canvas_device.create_command_encoder(&Default::default());
            encoder.clear_buffer(&replacement, 0, None);
            second.runtime.queue.submit([encoder.finish()]);
            canvas_device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn outstanding_readbacks_preserve_their_own_pixels() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 1, height: 1, surface_layer: std::ptr::null_mut(), prefer_low_power: false, hdr10: false,
            }).unwrap();
            let id = context.create_texture(r#"{"size":[1,1],"format":"rgba8unorm","usage":3}"#).unwrap();
            let texture = &context.resources.textures[&id].texture;
            let device = &context.runtime.device;
            let queue = &context.runtime.queue;
            let pending = [[255,0,0,255], [0,0,255,255]].map(|pixel| {
                queue.write_texture(texture.as_image_copy(), &pixel, Default::default(), texture.size());
                let mut encoder = device.create_command_encoder(&Default::default());
                let capture = super::copy_texture_to_readback_buffer(device, &mut encoder, texture, 1, 1, texture.format()).unwrap();
                queue.submit([encoder.finish()]);
                (pixel, capture)
            });
            for (pixel, (buffer, padded, unpadded)) in pending {
                let image = super::map_readback_buffer_to_rgba(device, &buffer, padded, unpadded, 1, 1, texture.format(), false).unwrap();
                assert_eq!(image.rgba.as_slice(), &pixel);
            }
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn timestamp_query_resolves_in_nanoseconds() {
            let instance = super::create_local_instance().unwrap();
            let runtime = super::bootstrap_local_wgpu_runtime(&instance, None, false).unwrap();
            assert!(runtime.enabled_features.contains(wgpu::Features::TIMESTAMP_QUERY));
            assert_eq!(runtime.queue.get_timestamp_period(), 1.0);
            for (features, period, expected) in [
                (wgpu::Features::TIMESTAMP_QUERY, 1.0, 1),
                (wgpu::Features::TIMESTAMP_QUERY, 52.0, 0),
                (wgpu::Features::empty(), 1.0, 0),
            ] {
                assert_eq!(super::make_feature_info(&runtime.adapter_info, features, period).timestamp_query, expected);
            }
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn shared_canvas_snapshot_flips_and_converts_alpha() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16,
                height: 16,
                surface_layer: std::ptr::null_mut(),
                prefer_low_power: false,
                hdr10: false,
            }).unwrap();
            let descriptor = r#"{"size":{"width":1,"height":2},"format":"rgba8unorm","usage":23}"#;
            let src = context.create_texture(descriptor).unwrap();
            let dst = context.create_texture(descriptor).unwrap();
            let source = context.resources.textures[&src].texture.clone();
            let device = context.runtime.device.clone();
            let queue = context.runtime.queue.clone();
            queue.write_texture(source.as_image_copy(), &[20, 10, 0, 85, 0, 1, 2, 255],
                wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(4), rows_per_image: Some(2) },
                source.size());
            let handle = super::CanvasNativeTextureHandle {
                texture: std::ptr::from_ref(&source).cast(),
                device: std::ptr::from_ref(&device).cast(),
                queue: std::ptr::from_ref(&queue).cast(),
                width: 1, height: 2, generation: 0,
            };
            for (premultiplied, expected) in [(false, [60, 30, 0, 85]), (true, [20, 10, 0, 85])] {
                let dest = serde_json::json!({"texture":{"$nativeId":dst},"premultipliedAlpha":premultiplied});
                context.queue_copy_external_image_to_texture(std::ptr::from_ref(&handle).cast(), 1, 2, [0, 0], true,
                    &dest.to_string(), r#"{"width":1,"height":2}"#).unwrap();
                assert_eq!(context.read_texture_pixel_rgba(dst, 0, 0).unwrap(), [0, 1, 2, 255]);
                assert_eq!(context.read_texture_pixel_rgba(dst, 0, 1).unwrap(), expected);
            }
            let larger = context.create_texture(r#"{"size":[3,4],"format":"rgba8unorm","usage":23}"#).unwrap();
            let wide = context.create_texture(r#"{"size":[96,4],"format":"rgba8unorm","usage":23}"#).unwrap();
            let source = context.resources.textures[&wide].texture.clone();
            queue.write_texture(
                wgpu::TexelCopyTextureInfo { origin: wgpu::Origin3d { x: 11, y: 1, z: 0 }, ..source.as_image_copy() },
                &[0, 255, 0, 255], Default::default(), wgpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 });
            let handle = super::CanvasNativeTextureHandle { texture: std::ptr::from_ref(&source).cast(), width: 96, height: 4, ..handle };
            for i in 0..12 {
                let flip = i & 1 != 0;
                let dest = serde_json::json!({"texture":{"$nativeId":larger},"origin":[1,1],"premultipliedAlpha":i & 2 == 0});
                context.queue_copy_external_image_to_texture(std::ptr::from_ref(&handle).cast(), 96, 4, [11, 1], flip,
                    &dest.to_string(), "[1,2]").unwrap();
                assert_eq!(context.read_texture_pixel_rgba(larger, 1, if flip { 2 } else { 1 }).unwrap(), [0, 255, 0, 255], "iteration {i}");
            }
        }

        #[test]
        fn external_image_upload_repeats_only_equal_cropped_rows() {
            let input = [
                9, 9, 9, 9, 60, 30, 0, 85,
                7, 7, 7, 7, 60, 30, 0, 85,
                8, 8, 8, 8, 0, 15, 30, 255,
            ];
            for (premultiplied, expected) in [
                (true, [0, 15, 30, 255, 60, 30, 0, 85, 60, 30, 0, 85]),
                (false, [0, 15, 30, 255, 180, 90, 0, 85, 180, 90, 0, 85]),
            ] {
                let (data, stride) = super::encode_external_image_upload(
                    &input, 2, 1, 0, 1, 3, true, true, premultiplied,
                    wgpu::TextureFormat::Rgba8Unorm, Some(vec![42; 48]),
                ).unwrap();
                assert_eq!(stride, 4);
                assert_eq!(data.as_ref(), expected);
            }
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn invalid_direct_pipeline_invalidates_only_its_encoder() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16,
                height: 16,
                surface_layer: std::ptr::null_mut(),
                prefer_low_power: false,
                hdr10: false,
            }).unwrap();
            let encoder = context.create_command_encoder().unwrap();
            let pass = context.command_encoder_begin_render_pass(encoder, r#"{"colorAttachments":[]}"#).unwrap();
            // Rejecting an optional packed batch must still permit ordinary replay.
            assert!(crate::decode_render_pass_command_stream(&mut context, pass, &[1, 0, 0]).is_err());
            assert!(context.resources.command_encoders[&encoder].validation_error.is_none());
            assert!(!context.render_pass_set_pipeline(pass, 0).unwrap());
            context.render_pass_end(pass).unwrap();
            assert!(context.command_encoder_finish(encoder).unwrap_err().contains("GPURenderPipeline"));
            let next = context.create_command_encoder().unwrap();
            let commands = context.command_encoder_finish(next).unwrap();
            context.queue_submit(&[commands]).unwrap();
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn canvas_presentation_damage_tracks_writes_switches_and_resize() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16,
                height: 16,
                surface_layer: std::ptr::null_mut(),
                prefer_low_power: false,
                hdr10: false,
            })
            .expect("GPU test requires a native adapter");
            assert!(!context.presentation_damage.is_pending());
            let texture = context
                .canvas_get_current_texture(1, 8, 4, "rgba8unorm", 0x10)
                .unwrap();
            assert!(context.presentation_damage.is_pending());
            context.presentation_damage.presented();
            context
                .canvas_get_current_texture(1, 8, 4, "rgba8unorm", 0x10)
                .unwrap();
            assert!(!context.presentation_damage.is_pending());
            context.queue_submit(&[]).unwrap();
            assert!(!context.presentation_damage.is_pending());
            let encoder = context.create_command_encoder().unwrap();
            let commands = context.command_encoder_finish(encoder).unwrap();
            context.queue_submit(&[commands]).unwrap();
            assert!(context.presentation_damage.is_pending());
            context.presentation_damage.presented();
            context
                .queue_write_texture(
                    &format!("{{\"texture\":{{\"$nativeId\":{texture}}}}}"),
                    &[255; 128],
                    "{\"bytesPerRow\":32,\"rowsPerImage\":4}",
                    "{\"width\":8,\"height\":4}",
                )
                .unwrap();
            assert!(context.presentation_damage.is_pending());
            context.presentation_damage.presented();
            context
                .canvas_get_current_texture(2, 8, 4, "rgba8unorm", 0x10)
                .unwrap();
            context.presentation_damage.presented();
            context
                .canvas_get_current_texture(1, 8, 4, "rgba8unorm", 0x10)
                .unwrap();
            assert!(context.presentation_damage.is_pending());
            context.presentation_damage.presented();
            context.resize(32, 32);
            assert!(context.presentation_damage.is_pending());
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn canvas_backing_size_is_independent_of_host_resize() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16,
                height: 16,
                surface_layer: std::ptr::null_mut(),
                prefer_low_power: false,
                hdr10: false,
            })
            .expect("GPU test requires a native adapter");
            let first = context
                .canvas_get_current_texture(1, 8, 4, "rgba8unorm", 0x10)
                .unwrap();
            let second = context
                .canvas_get_current_texture(2, 5, 7, "rgba8unorm", 0x10)
                .unwrap();
            assert_eq!((context.runtime.width, context.runtime.height), (16, 16));
            context.resize(32, 24);
            assert_eq!(
                context
                    .canvas_get_current_texture(1, 8, 4, "rgba8unorm", 0x10)
                    .unwrap(),
                first
            );
            assert_eq!(
                context
                    .canvas_get_current_texture(2, 5, 7, "rgba8unorm", 0x10)
                    .unwrap(),
                second
            );
            let screenshot = context.render(false, true).unwrap().unwrap();
            assert_eq!((screenshot.width, screenshot.height), (32, 24));
            assert_eq!((context.runtime.width, context.runtime.height), (32, 24));
        }

        #[test]
        #[ignore = "requires a native GPU adapter; run explicitly on device"]
        fn canvas_presentation_scales_the_entire_image_and_converts_format() {
            let mut context = super::InteropBackendContext::create(super::LocalBootstrapConfig {
                width: 16,
                height: 16,
                surface_layer: std::ptr::null_mut(),
                prefer_low_power: false,
                hdr10: false,
            })
            .expect("GPU test requires a native adapter");
            context
                .canvas_get_current_texture(1, 8, 4, "rgba8unorm", 0x10)
                .unwrap();
            let source = context.offscreen_texture.as_ref().unwrap();
            let mut pixels = Vec::new();
            for _ in 0..4 {
                for x in 0..8 {
                    pixels.extend_from_slice(if x < 4 {
                        &[255, 0, 0, 255]
                    } else {
                        &[0, 0, 255, 255]
                    });
                }
            }
            context.runtime.queue.write_texture(
                source.as_image_copy(),
                &pixels,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(32),
                    rows_per_image: Some(4),
                },
                source.size(),
            );
            let mut blitter = None;
            for (width, height, format, usage) in [
                (
                    8,
                    4,
                    wgpu::TextureFormat::Rgba8Unorm,
                    wgpu::TextureUsages::COPY_DST,
                ),
                (
                    4,
                    8,
                    wgpu::TextureFormat::Rgba8Unorm,
                    wgpu::TextureUsages::empty(),
                ),
                (
                    16,
                    2,
                    wgpu::TextureFormat::Bgra8Unorm,
                    wgpu::TextureUsages::COPY_DST,
                ),
                (
                    8,
                    4,
                    wgpu::TextureFormat::Rgba8Unorm,
                    wgpu::TextureUsages::empty(),
                ),
            ] {
                let destination = context
                    .runtime
                    .device
                    .create_texture(&wgpu::TextureDescriptor {
                        label: Some("canvas presentation regression"),
                        size: wgpu::Extent3d {
                            width,
                            height,
                            depth_or_array_layers: 1,
                        },
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgpu::TextureDimension::D2,
                        format,
                        usage: usage
                            | wgpu::TextureUsages::RENDER_ATTACHMENT
                            | wgpu::TextureUsages::COPY_SRC,
                        view_formats: &[],
                        texture_binding_view_dimension: None,
                    });
                let mut encoder = context
                    .runtime
                    .device
                    .create_command_encoder(&Default::default());
                super::encode_canvas_presentation(
                    &context.runtime.device,
                    &mut encoder,
                    source,
                    &destination,
                    &mut blitter,
                );
                let (buffer, padded, unpadded) = super::copy_texture_to_readback_buffer(
                    &context.runtime.device,
                    &mut encoder,
                    &destination,
                    width,
                    height,
                    format,
                )
                .unwrap();
                context.runtime.queue.submit(Some(encoder.finish()));
                let screenshot = super::map_readback_buffer_to_rgba(
                    &context.runtime.device,
                    &buffer,
                    padded,
                    unpadded,
                    width,
                    height,
                    format,
                    true,
                )
                .unwrap();
                for y in 0..height {
                    for x in 0..width {
                        let index = ((y * width + x) * 4) as usize;
                        let expected = if x < width / 2 {
                            [255, 0, 0, 255]
                        } else {
                            [0, 0, 255, 255]
                        };
                        assert_eq!(
                            &screenshot.rgba[index..index + 4],
                            &expected,
                            "{width}x{height} {format:?} at {x},{y}"
                        );
                    }
                }
            }
        }

        #[test]
        fn maps_standard_compressed_texture_formats_with_their_block_layouts() {
            let formats = [
                ("bc1-rgba-unorm", (4, 4), 8),
                ("bc1-rgba-unorm-srgb", (4, 4), 8),
                ("bc2-rgba-unorm", (4, 4), 16),
                ("bc2-rgba-unorm-srgb", (4, 4), 16),
                ("bc3-rgba-unorm", (4, 4), 16),
                ("bc3-rgba-unorm-srgb", (4, 4), 16),
                ("bc4-r-unorm", (4, 4), 8),
                ("bc4-r-snorm", (4, 4), 8),
                ("bc5-rg-unorm", (4, 4), 16),
                ("bc5-rg-snorm", (4, 4), 16),
                ("bc6h-rgb-ufloat", (4, 4), 16),
                ("bc6h-rgb-float", (4, 4), 16),
                ("bc7-rgba-unorm", (4, 4), 16),
                ("bc7-rgba-unorm-srgb", (4, 4), 16),
                ("etc2-rgb8unorm", (4, 4), 8),
                ("etc2-rgb8unorm-srgb", (4, 4), 8),
                ("etc2-rgb8a1unorm", (4, 4), 8),
                ("etc2-rgb8a1unorm-srgb", (4, 4), 8),
                ("etc2-rgba8unorm", (4, 4), 16),
                ("etc2-rgba8unorm-srgb", (4, 4), 16),
                ("eac-r11unorm", (4, 4), 8),
                ("eac-r11snorm", (4, 4), 8),
                ("eac-rg11unorm", (4, 4), 16),
                ("eac-rg11snorm", (4, 4), 16),
                ("astc-4x4-unorm", (4, 4), 16),
                ("astc-12x12-unorm-srgb", (12, 12), 16),
            ];

            for (name, dimensions, bytes) in formats {
                let format = map_texture_format(name)
                    .unwrap_or_else(|| panic!("missing WebGPU texture format mapping for {name}"));
                assert_eq!(format.block_dimensions(), dimensions, "{name}");
                assert_eq!(format.block_copy_size(None), Some(bytes), "{name}");
            }
        }

        #[test]
        fn openxr_adaptive_pacer_stays_pipelined_at_normal_gpu_load_and_drains_closeup() {
            let mut pacer = crate::OpenXrAdaptivePacer::default();
            assert!(!pacer.drain_current);

            // Normal ~1.8 m Quest 1 AR load (~63 ms GPU, ~15 ms host wait) stays 1-in-flight pipelined.
            for _ in 0..10 {
                assert!(!pacer.should_drain_on_pipelined_wait(63.0, 15.0));
                assert!(!pacer.drain_current);
            }

            // A CPU-bound stall (wait < 1 ms) must not falsely trigger GPU drain mode.
            assert!(!pacer.should_drain_on_pipelined_wait(95.0, 0.2));
            assert!(!pacer.drain_current);

            // A single-frame spike (e.g. ReflectionProbe face update) triggers an immediate drain
            // of the follow-up frame, but stays pipelined when the follow-up completes within budget.
            assert!(pacer.should_drain_on_pipelined_wait(87.7, 39.7));
            assert!(!pacer.record_trigger_drain(66.4));
            assert!(!pacer.drain_current);

            // Sustained close-up load keeps the follow-up frame above the exit budget -> enters drain.
            assert!(pacer.should_drain_on_pipelined_wait(84.0, 32.0));
            assert!(pacer.record_trigger_drain(92.0));
            assert!(pacer.drain_current);

            // Heavy close-up frames stay drained.
            assert!(!pacer.record_drained_wait(92.0));
            assert!(pacer.drain_current);

            // Stepping back to normal ~65 ms load requires 4 consecutive frames (hysteresis) to return to pipelined.
            assert!(!pacer.record_drained_wait(65.0));
            assert!(!pacer.record_drained_wait(64.0));
            assert!(!pacer.record_drained_wait(66.0));
            assert!(pacer.drain_current);
            // A single spike resets the exit streak.
            assert!(!pacer.record_drained_wait(78.0));
            assert!(pacer.drain_current);

            for _ in 0..3 {
                assert!(!pacer.record_drained_wait(62.0));
                assert!(pacer.drain_current);
            }
            assert!(pacer.record_drained_wait(62.0));
            assert!(!pacer.drain_current);

            // Session teardown resets drain state cleanly.
            assert!(pacer.should_drain_on_pipelined_wait(86.0, 34.0));
            assert!(pacer.record_trigger_drain(98.0));
            assert!(pacer.drain_current);
            pacer.reset();
            assert!(!pacer.drain_current);
        }
    }
}

// Consolidate Rust backend code into a single staticlib so the native binary
// carries one wgpu code instance for both GraphicsWgpu and CanvasWgpu exports.
//
// TODO: Convert CanvasWgpu into a workspace member crate once the backend code
// stabilizes. The `#[path]` include avoids a second staticlib link target during
// the current rapid-iteration phase but should be replaced with a proper crate
// dependency (e.g. `canvas_wgpu_backend = { path = "..." }`) to get independent
// compilation units and cleaner module boundaries.
#[path = "../../../../Polyfills/CanvasWgpu/Rust/src/lib.rs"]
mod canvas_wgpu_backend_exports;
