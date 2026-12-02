use super::{
    json_bool, json_str, json_u32, map_texture_format, parse_json, xr_view_mask,
    InteropBackendContext, RenderPassCommand,
};
use serde_json::Value;

// wgpu's bundle encoder is thread-affine. Retain real resource handles while
// recording, then construct and finish the native encoder on the same thread.
pub(super) struct Recording {
    descriptor: Value,
    pub(super) commands: Vec<RenderPassCommand>,
    pub(super) error: Option<String>,
}

fn slice(
    buffer: &wgpu::Buffer,
    offset: u64,
    size: Option<u64>,
) -> Result<wgpu::BufferSlice<'_>, String> {
    let end = match size {
        Some(n) => offset
            .checked_add(n)
            .ok_or("Render bundle buffer range overflows")?,
        None => buffer.size(),
    };
    if offset >= end || end > buffer.size() {
        return Err(format!(
            "Invalid render bundle buffer range {offset}..{end} of {}",
            buffer.size()
        ));
    }
    Ok(buffer.slice(offset..end))
}

#[derive(PartialEq)]
pub(super) struct EmptyLayout {
    colors: Vec<Option<wgpu::TextureFormat>>,
    depth: Option<wgpu::TextureFormat>,
    samples: u32,
    multiview: Option<std::num::NonZeroU32>,
}

impl EmptyLayout {
    fn from_pass(pass: &super::RenderPassDescriptorCommand) -> Self {
        let depth = pass
            .depth_stencil_attachment
            .as_ref()
            .map(|a| a.view.texture());
        let attachment = pass
            .color_attachments
            .iter()
            .flatten()
            .next()
            .map(|a| a.view.texture())
            .or(depth);
        Self {
            colors: pass
                .color_attachments
                .iter()
                .map(|c| c.as_ref().map(|a| a.format))
                .collect(),
            depth: depth.map(|t| t.format()),
            samples: attachment.map_or(1, |t| t.sample_count()),
            multiview: pass.multiview_mask,
        }
    }

    fn create(&self, device: &wgpu::Device) -> wgpu::RenderBundle {
        device
            .create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
                label: Some("empty executeBundles state reset"),
                color_formats: &self.colors,
                sample_count: self.samples,
                depth_stencil: self.depth.map(|format| wgpu::RenderBundleDepthStencil {
                    format,
                    depth_read_only: true,
                    stencil_read_only: true,
                }),
                multiview: self.multiview,
            })
            .finish(&Default::default())
    }
}

impl InteropBackendContext {
    pub fn create_bundle_encoder(&mut self, json: &str) -> Result<u64, String> {
        let descriptor = parse_json(json)?;
        let id = self.resources.next();
        self.resources.bundle_encoders.insert(
            id,
            Recording {
                descriptor,
                commands: Vec::new(),
                error: None,
            },
        );
        Ok(id)
    }

    pub fn finish_bundle(&mut self, id: u64, label: &str) -> Result<u64, String> {
        let recording = self
            .resources
            .bundle_encoders
            .remove(&id)
            .ok_or("Render bundle encoder is closed")?;
        if let Some(error) = recording.error {
            return Err(error);
        }
        let desc = &recording.descriptor;
        let colors = desc["colorFormats"]
            .as_array()
            .ok_or("Expected render bundle colorFormats")?
            .iter()
            .map(|v| {
                if v.is_null() {
                    Ok(None)
                } else {
                    v.as_str()
                        .and_then(map_texture_format)
                        .map(Some)
                        .ok_or("Unknown render bundle color format")
                }
            })
            .collect::<Result<Vec<_>, _>>()?;
        let depth_stencil = json_str(desc, "depthStencilFormat")
            .map(|name| {
                let format =
                    map_texture_format(name).ok_or("Unknown render bundle depth/stencil format")?;
                Ok::<_, &str>(wgpu::RenderBundleDepthStencil {
                    format,
                    depth_read_only: json_bool(desc, "depthReadOnly", false),
                    stencil_read_only: json_bool(desc, "stencilReadOnly", false),
                })
            })
            .transpose()?;
        let device = &self.runtime.device;
        let mut encoder =
            device.create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
                label: json_str(desc, "label"),
                color_formats: &colors,
                depth_stencil,
                sample_count: json_u32(desc, "sampleCount", 1),
                multiview: xr_view_mask(desc, device)?,
            });
        let mut slots = None;
        let mut draws = 0u64;
        use RenderPassCommand as C;
        for command in &recording.commands {
            match command {
                C::SetPipeline {
                    pipeline,
                    vertex_buffer_slot_map,
                    ..
                } => {
                    encoder.set_pipeline(pipeline);
                    slots = vertex_buffer_slot_map.as_deref();
                }
                C::SetBindGroup {
                    index,
                    bind_group,
                    dynamic_offsets,
                    ..
                } => encoder.set_bind_group(*index, bind_group.as_ref(), dynamic_offsets),
                C::SetIndexBuffer {
                    buffer,
                    offset,
                    size,
                    format,
                } => encoder.set_index_buffer(slice(buffer, *offset, *size)?, *format),
                C::SetVertexBuffer {
                    slot,
                    buffer,
                    offset,
                    size,
                    ..
                } => {
                    let mapped = match slots {
                        Some(map) => map
                            .iter()
                            .find_map(|(src, dst)| (src == slot).then_some(*dst)),
                        None => Some(*slot),
                    };
                    if let Some(slot) = mapped {
                        encoder.set_vertex_buffer(slot, slice(buffer, *offset, *size)?);
                    }
                }
                C::Draw {
                    vertices,
                    instances,
                } => {
                    encoder.draw(vertices.clone(), instances.clone());
                    draws += 1;
                }
                C::DrawIndexed {
                    indices,
                    base_vertex,
                    instances,
                } => {
                    encoder.draw_indexed(indices.clone(), *base_vertex, instances.clone());
                    draws += 1;
                }
                C::DrawIndirect { buffer, offset } => {
                    encoder.draw_indirect(buffer, *offset);
                    draws += 1;
                }
                C::DrawIndexedIndirect { buffer, offset } => {
                    encoder.draw_indexed_indirect(buffer, *offset);
                    draws += 1;
                }
                _ => return Err("Unsupported command in render bundle".into()),
            }
        }
        let bundle = encoder.finish(&wgpu::RenderBundleDescriptor { label: Some(label) });
        let id = self.resources.next();
        self.resources.render_bundles.insert(id, (bundle, draws));
        Ok(id)
    }

    pub fn execute_bundles(&mut self, pass_id: u64, ids: &[u64]) -> Result<u64, String> {
        let pass = self
            .resources
            .render_passes
            .get_mut(&pass_id)
            .ok_or("Render pass is closed")?;
        let mut bundles = Vec::with_capacity(ids.len());
        let mut draws = 0u64;
        if ids.is_empty() {
            // wgpu 30 resets its deduplication cache for [], but enqueues no
            // state reset for its validation/playback stage. A real empty bundle
            // clears pipeline and resource bindings without touching attachments.
            // Remove when the runtime includes gfx-rs/wgpu#11199.
            let layout = EmptyLayout::from_pass(&pass.descriptor);
            let cache = &mut self.resources.empty_bundle;
            if cache.as_ref().is_none_or(|(key, _)| *key != layout) {
                let empty = layout.create(&self.runtime.device);
                *cache = Some((layout, empty));
            }
            bundles.push(cache.as_ref().unwrap().1.clone());
        }
        for id in ids {
            let Some((bundle, draw_count)) = self.resources.render_bundles.get(id) else {
                if let Some(encoder) = self.resources.command_encoders.get_mut(&pass.encoder_id) {
                    encoder
                        .validation_error
                        .get_or_insert_with(|| "Invalid render bundle in executeBundles".into());
                }
                return Ok(0);
            };
            bundles.push(bundle.clone());
            draws += *draw_count;
        }
        pass.commands.push(RenderPassCommand::ExecuteBundles {
            bundles,
            draws: draws != 0,
        });
        Ok(draws)
    }
}
