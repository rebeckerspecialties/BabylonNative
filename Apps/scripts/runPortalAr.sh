#!/bin/sh
# Use the packaged assets so this also tests the signing/build resource list.
set -eu
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    echo "usage: sh runPortalAr.sh IOS_DEVICE|adb:ANDROID_SERIAL|print:quest1|print:ios [gt-vbao|gt-vbao-geometry|gt-vbao-temporal|ssao2|ssao2-geometry]" >&2
    exit 2
fi
device=$1
mode=${2:-}
quest1=false
case $device in
    print:quest1) quest1=true ;;
    adb:*)
        model=$(adb -s "${device#adb:}" shell getprop ro.product.device)
        if [ "$(printf '%s' "$model" | tr -d '\r')" = monterey ]; then quest1=true; fi ;;
esac
if [ -z "$mode" ]; then
    mode=gt-vbao
    if [ "$quest1" = true ]; then
        mode=gt-vbao-geometry
        case $device in adb:*) echo "Quest 1: using gt-vbao-geometry to preserve stereo scene color." >&2 ;; esac
    fi
fi
base=app:///Scripts
temporal=false
if [ "$mode" = gt-vbao-temporal ]; then
    if [ "$quest1" != true ]; then
        echo "Temporal AO requires the qualified two-eye Quest 1 geometry preset." >&2
        exit 2
    fi
    temporal=true
    mode=gt-vbao-geometry
fi
set -- "$base/native_xr_portal_manual_validation.js"
case $device in adb:*|print:quest1) ;; *) set -- "$@" "$base/native_xr_portal_handheld_prep.js" ;; esac
if [ "$quest1" = true ]; then set -- "$@" "$base/quest-touch-v2.js"; fi
# Keep timing, contact strength and sample-count policy fixed when comparing Android AO inputs.
case $device:$mode in
    adb:*:gt-vbao|adb:*:gt-vbao-geometry|print:quest1:gt-vbao|print:quest1:gt-vbao-geometry)
        set -- "$@" "$base/native_xr_portal_contact_strength.js" ;;
esac
case $mode in
    gt-vbao|gt-vbao-geometry)
        if [ "$mode" = gt-vbao ]; then set -- "$@" "$base/native_xr_portal_profile_prepass.js"; fi
        set -- "$@" "$base/native_xr_portal_gtvbao_cosine_validation.js" "$base/native_xr_portal_world_normals_validation.js" "$base/native_xr_portal_ao_r8_validation.js" ;;
    ssao2) set -- "$@" "$base/native_xr_portal_profile_prepass.js" ;;
    ssao2-geometry) ;;
    *) echo "unknown AO mode: $mode" >&2; exit 2 ;;
esac
if [ "$temporal" = true ]; then set -- "$@" "$base/native_xr_portal_temporal_ao.js"; fi
set -- "$@" "$base/native_xr_babylon_portal_demo.js"
case $device in print:quest1|adb:*) set -- --xr-only "$@" ;; esac
case $device in
    print:quest1|print:ios) printf '%s\n' "$*" ;;
    adb:*)
        args=$*
        case ${XR_PORTAL_NATIVE_MSAA2:-} in
            true|false) set -- --ez portalNative2x "$XR_PORTAL_NATIVE_MSAA2" ;;
            '') set -- ;;
            *) echo "XR_PORTAL_NATIVE_MSAA2 must be true or false" >&2; exit 2 ;;
        esac
        exec adb -s "${device#adb:}" shell am start -S -W -n com.android.babylonnative.playground/.PlaygroundActivity --es args "'$args'" "$@" ;;
    *) exec xcrun devicectl device process launch --device "$device" --terminate-existing --console \
        com.rebeckerspecialties.BabylonNative.Playground "$@" ;;
esac
