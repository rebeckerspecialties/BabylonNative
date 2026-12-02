//! Adreno 540, driver feb9270: a render pass that loads a directly presented eye slice and
//! clears a separate single-layer D32 attachment loses tiles of the scene. Clearing the depth
//! in a pass of its own, storing it, and loading it in the draw pass does not.
//!
//! Cost on a tiler: one extra depth-only pass per eye pass that clears, that is a full-resolution
//! D32 store followed by a D32 load, where the unsplit pass needs neither. It was qualified on
//! the device but has not been re-measured since, so nothing outside the driver gate below may
//! pay for it. Exit condition: a driver build other than `feb9270` (retest the direct-eye
//! depth diagnostic there before widening the gate), or the eye going back through a resolve.

/// Qualcomm Adreno 540 with the one driver build on which the loss was reproduced.
pub(super) fn affected_driver(vendor: u32, device: u32, driver_info: &str) -> bool {
    vendor == 0x5143 && device == 0x0504_0001 && driver_info.contains("feb9270")
}

pub(super) struct Color {
    pub(super) loads: bool,
    pub(super) resolves: bool,
}

pub(super) struct Depth {
    pub(super) clears: bool,
    pub(super) format: wgpu::TextureFormat,
    pub(super) layers: u32,
    pub(super) samples: u32,
    pub(super) usage: wgpu::TextureUsages,
}

/// What the pass's color attachment is presented as.
pub(super) enum Output {
    /// An application texture, an XR data attachment (motion, depth), or an unknown id.
    NotAnEye,
    /// An eye that reaches the swapchain through a resolve pass: `xr_depth_clear` covers it.
    ResolvedEye,
    /// The swapchain image itself.
    DirectEye { layers: u32, samples: u32 },
}

/// A layered depth clear needs the existing clear triangle on resolved eyes and on
/// the two-slice D24S8 direct eye used by the WebXR projection layer. This is
/// independent of the single-layer D32 store/load workaround below.
pub(super) fn layered_eye(format: wgpu::TextureFormat, output: Output) -> bool {
    match output {
        Output::ResolvedEye => true,
        Output::DirectEye { layers: 2, samples: 1 } => format == wgpu::TextureFormat::Depth24PlusStencil8,
        _ => false,
    }
}

pub(super) struct Pass {
    /// Color attachment slots, empty ones included.
    pub(super) color_slots: usize,
    /// The first slot, when it holds an attachment.
    pub(super) color: Option<Color>,
    pub(super) depth: Option<Depth>,
    pub(super) multiview: bool,
}

/// Whether the depth clear of this pass moves into a pass of its own. `output` is only asked
/// for once everything about the pass itself matches.
pub(super) fn applies(pass: &Pass, output: impl FnOnce() -> Output) -> bool {
    let (1, Some(color), Some(depth)) = (pass.color_slots, &pass.color, &pass.depth) else {
        return false;
    };
    depth.clears
        && !pass.multiview
        && !color.resolves
        && color.loads
        && depth.format == wgpu::TextureFormat::Depth32Float
        && depth.layers == 1
        && depth.samples == 1
        && !depth.usage.contains(wgpu::TextureUsages::TRANSIENT_ATTACHMENT)
        && matches!(output(), Output::DirectEye { layers: 2, samples: 1 })
}

/// Timestamp indices `(beginning, end)` of the clear pass and of the draw pass that follows it.
/// The pair still brackets the same work: the beginning stamp moves to the clear pass and the
/// end stamp stays on the draw pass, so the eye timer keeps one pair per eye pass.
pub(super) type Stamps = (Option<u32>, Option<u32>);
pub(super) fn split_timestamps((beginning, end): Stamps) -> (Stamps, Stamps) {
    ((beginning, None), (None, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wgpu::{TextureFormat as Format, TextureUsages as Usage};

    fn qualified() -> Pass {
        Pass {
            color_slots: 1,
            color: Some(Color { loads: true, resolves: false }),
            depth: Some(Depth {
                clears: true,
                format: Format::Depth32Float,
                layers: 1,
                samples: 1,
                usage: Usage::RENDER_ATTACHMENT,
            }),
            multiview: false,
        }
    }
    fn direct() -> Output {
        Output::DirectEye { layers: 2, samples: 1 }
    }
    fn with(change: impl FnOnce(&mut Pass)) -> Pass {
        let mut pass = qualified();
        change(&mut pass);
        pass
    }
    fn depth(pass: &mut Pass) -> &mut Depth {
        pass.depth.as_mut().unwrap()
    }
    fn color(pass: &mut Pass) -> &mut Color {
        pass.color.as_mut().unwrap()
    }

    #[test]
    fn a_direct_layered_d24s8_eye_needs_the_same_clear_triangle_as_a_resolved_eye() {
        assert!(layered_eye(Format::Depth24PlusStencil8, direct()));
        assert!(layered_eye(Format::Depth32Float, Output::ResolvedEye));
        assert!(!layered_eye(Format::Depth32Float, direct()));
        assert!(!layered_eye(Format::Depth24PlusStencil8, Output::NotAnEye));
        assert!(!layered_eye(Format::Depth24PlusStencil8, Output::DirectEye { layers: 1, samples: 1 }));
        assert!(!layered_eye(Format::Depth24PlusStencil8, Output::DirectEye { layers: 2, samples: 4 }));
    }

    #[test]
    fn only_the_qualified_driver_build_is_affected() {
        assert!(affected_driver(0x5143, 0x0504_0001, "Driver Build: feb9270, I0a2a4a3d17"));
        for (vendor, device, driver) in [
            (0x5143, 0x0504_0001, "Driver Build: 0905e9f, Ica8f2f1d2c"),
            (0x5143, 0x0504_0001, ""),
            (0x5143, 0x0605_0002, "Driver Build: feb9270"),
            (0x13B5, 0x0504_0001, "feb9270"),
        ] {
            assert!(!affected_driver(vendor, device, driver));
        }
    }

    #[test]
    fn a_direct_eye_slice_that_loads_color_and_clears_d32_is_split() {
        assert!(applies(&qualified(), direct));
        // Sampling the depth afterwards does not change the attachment the driver sees.
        let sampled = with(|p| depth(p).usage |= Usage::TEXTURE_BINDING);
        assert!(applies(&sampled, direct));
    }

    #[test]
    fn every_other_pass_is_left_as_the_application_wrote_it() {
        let unchanged: [(&str, Pass); 13] = [
            ("multiview", with(|p| p.multiview = true)),
            ("color resolve target", with(|p| color(p).resolves = true)),
            ("color clear", with(|p| color(p).loads = false)),
            ("depth load", with(|p| depth(p).clears = false)),
            ("depth24plus", with(|p| depth(p).format = Format::Depth24Plus)),
            ("depth24plus-stencil8", with(|p| depth(p).format = Format::Depth24PlusStencil8)),
            ("depth32float-stencil8", with(|p| depth(p).format = Format::Depth32FloatStencil8)),
            ("depth16unorm", with(|p| depth(p).format = Format::Depth16Unorm)),
            ("multisampled depth", with(|p| depth(p).samples = 4)),
            ("layered depth", with(|p| depth(p).layers = 2)),
            ("transient depth", with(|p| depth(p).usage |= Usage::TRANSIENT_ATTACHMENT)),
            ("no depth attachment", with(|p| p.depth = None)),
            ("empty first color slot", with(|p| p.color = None)),
        ];
        for (name, pass) in &unchanged {
            assert!(!applies(pass, direct), "{name}");
        }
        for slots in [0, 2, 4] {
            assert!(!applies(&with(|p| p.color_slots = slots), direct), "{slots} color slots");
        }
    }

    #[test]
    fn only_a_two_slice_single_sampled_direct_eye_qualifies() {
        let outputs: [(&str, fn() -> Output); 6] = [
            ("application texture or data attachment", || Output::NotAnEye),
            ("resolved eye", || Output::ResolvedEye),
            ("mono direct image", || Output::DirectEye { layers: 1, samples: 1 }),
            ("stereo cube", || Output::DirectEye { layers: 12, samples: 1 }),
            ("quad-view array", || Output::DirectEye { layers: 4, samples: 1 }),
            ("multisampled eye", || Output::DirectEye { layers: 2, samples: 4 }),
        ];
        for (name, output) in outputs {
            assert!(!applies(&qualified(), output), "{name}");
        }
    }

    #[test]
    fn the_output_is_not_looked_up_for_a_pass_that_cannot_qualify() {
        let lookups = std::cell::Cell::new(0);
        let output = || {
            lookups.set(lookups.get() + 1);
            direct()
        };
        for pass in [
            with(|p| p.multiview = true),
            with(|p| color(p).loads = false),
            with(|p| depth(p).clears = false),
            with(|p| depth(p).format = Format::Depth24PlusStencil8),
            with(|p| p.depth = None),
        ] {
            assert!(!applies(&pass, output));
        }
        assert_eq!(lookups.get(), 0);
        assert!(applies(&qualified(), output));
        assert_eq!(lookups.get(), 1);
    }

    #[test]
    fn the_split_keeps_one_timestamp_pair_around_the_eye_work() {
        // The eye timer's allotment for its nth pass.
        for n in 0..16 {
            let (clear, draw) = split_timestamps((Some(2 * n), Some(2 * n + 1)));
            assert_eq!(clear, (Some(2 * n), None));
            assert_eq!(draw, (None, Some(2 * n + 1)));
        }
        // An application's own partial requests stay on the pass that begins or ends the work.
        assert_eq!(split_timestamps((Some(4), None)), ((Some(4), None), (None, None)));
        assert_eq!(split_timestamps((None, Some(5))), ((None, None), (None, Some(5))));
        assert_eq!(split_timestamps((None, None)), ((None, None), (None, None)));
    }

    #[test]
    fn a_split_eye_pass_still_measures_as_one_pass() {
        use crate::xr_eye_sample::{self as sample, Target::Slice};
        // Two eye passes, each split: the clear pass writes word 2n, the draw pass word 2n + 1.
        let passes = [(Slice(8, 0), false), (Slice(8, 1), false)];
        let mut words = [0u64; 4];
        for (n, (start, end)) in [(100u64, 400u64), (500, 900)].into_iter().enumerate() {
            let (clear, draw) = split_timestamps((Some(2 * n as u32), Some(2 * n as u32 + 1)));
            words[clear.0.unwrap() as usize] = start;
            words[draw.1.unwrap() as usize] = end;
        }
        let bytes: Vec<u8> = words.iter().flat_map(|word| word.to_ne_bytes()).collect();
        assert!(sample::direct(&passes, &[Slice(8, 0), Slice(8, 1)]));
        assert_eq!(sample::milliseconds(&passes, &bytes, 1.), Some([700., 0.]));
    }
}
