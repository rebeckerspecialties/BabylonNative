package com.android.babylonnative.playground;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;

import com.babylonjs.embedding.BabylonNative;
import com.library.babylonnative.BabylonView;

import java.io.IOException;
import java.io.InputStream;

public class PlaygroundActivity extends Activity {
    // Bridges to Apps/Playground/Shared/{CommandLine,PlaygroundScripts}.cpp,
    // which hold the command-line parser and bootstrap script list shared
    // with the other Playground hosts. Implemented in PlaygroundJNI.cpp.

    /**
     * Parses desktop-style arguments. Must be called before the Runtime is created.
     *
     * @return -1 to continue, otherwise the exit code to finish with (0 for --help, 2 for errors).
     */
    private static native int parseCommandLine(String[] args);

    private static native boolean enableDebugger();

    private static native boolean enableDebugTrace();

    private static native boolean xrOnly();

    /**
     * Queues the parsed options and bootstrap scripts.
     *
     * @return the positional script URLs from the command line.
     */
    private static native String[] loadBootstrapScripts(long runtimeHandle);

    private long mRuntimeHandle = 0;
    private BabylonView mView;
    private OpenXrFrameView mFrameThreadView;

    @Override
    protected void onCreate(Bundle icicle) {
        super.onCreate(icicle);

        // Register Context/Activity with AndroidExtensions::Globals (used
        // by NativeCamera, NativeXr). Process-wide, not per-view. The JNI
        // layer guards against double-initialization.
        BabylonNative.setContext(getApplication());
        BabylonNative.setCurrentActivity(this);

        // Optional desktop-style command line, e.g.
        //   adb shell am start -n com.android.babylonnative.playground/.PlaygroundActivity \
        //     --es args "'app:///Scripts/validation_native.js --test \"Directional light\"'"
        // Parsed before the Runtime is created so options such as --headless and
        // --debug-trace apply to it, as on the desktop hosts.
        String arguments = getIntent().hasExtra("args") ? getIntent().getStringExtra("args") : BuildConfig.DEFAULT_PLAYGROUND_ARGS;
        String[] scriptArgs = splitArguments(arguments);
        boolean portalContact = java.util.Arrays.asList(scriptArgs).contains("app:///Scripts/native_xr_portal_contact_strength.js");
        boolean questPortal = "monterey".equals(android.os.Build.DEVICE) && portalContact;
        boolean portalNative2x = portalContact && getIntent().getBooleanExtra("portalNative2x", questPortal);
        try {
            if (questPortal) android.system.Os.setenv("BABYLON_QUEST_PORTAL", "1", true);
            else android.system.Os.unsetenv("BABYLON_QUEST_PORTAL");
            if (portalNative2x) android.system.Os.setenv("BABYLON_PORTAL_NATIVE_MSAA2", "1", true);
            else android.system.Os.unsetenv("BABYLON_PORTAL_NATIVE_MSAA2");
        } catch (android.system.ErrnoException error) {
            throw new IllegalStateException("Unable to configure the Quest portal renderer", error);
        }
        if (parseCommandLine(scriptArgs) >= 0) {
            finish();
            return;
        }

        // Activity owns the Runtime lifetime; the View only borrows it.
        BabylonNative.RuntimeOptions runtimeOptions = new BabylonNative.RuntimeOptions();
        runtimeOptions.enableDebugger = enableDebugger() || getIntent().getBooleanExtra("enableDebugger", false);
        runtimeOptions.enableDebugTrace = enableDebugTrace();
        mRuntimeHandle = BabylonNative.runtimeCreate(runtimeOptions);
        if (portalNative2x) BabylonNative.runtimeEval(mRuntimeHandle, "globalThis.__questPortalNative2x=true", "portal-msaa-config.js");
        if (hasAsset("Scripts/xr-input-profiles/profiles/profilesList.json")) {
            BabylonNative.runtimeEval(mRuntimeHandle,
                    "globalThis.__babylonNativeControllerProfileRoot='app:///Scripts/xr-input-profiles';",
                    "packaged-input-profiles.js");
        }

        // A staged Factotum bundle is self-contained and opts into the
        // lightweight DOM/WebGPU host. Without it, retain the normal
        // Babylon.js smoke-scene behavior.
        if (!getIntent().hasExtra("args") && BuildConfig.DEFAULT_PLAYGROUND_ARGS.isEmpty() && hasAsset("Scripts/factotum_native_bootstrap.js")) {
            BabylonNative.runtimeLoadScript(
                    mRuntimeHandle, "app:///Scripts/babylon_lite_bootstrap.js");
            BabylonNative.runtimeLoadScript(
                    mRuntimeHandle, "app:///Scripts/factotum_native_bootstrap.js");
            BabylonNative.runtimeLoadScript(mRuntimeHandle, "app:///Scripts/runtime.js");
            BabylonNative.runtimeLoadScript(mRuntimeHandle, "app:///Scripts/styles.js");
            BabylonNative.runtimeLoadScript(mRuntimeHandle, "app:///Scripts/main.js");
        } else {
            // Queue bootstrap and experience scripts after engine initialization.
            String[] scripts = loadBootstrapScripts(mRuntimeHandle);
            if (scripts.length == 0) {
                BabylonNative.runtimeLoadScript(mRuntimeHandle, "app:///Scripts/webgpu_smoke.js");
            } else {
                for (String script : scripts) {
                    BabylonNative.runtimeLoadScript(mRuntimeHandle, script);
                }
            }
            BabylonNative.runtimeLoadScript(mRuntimeHandle, "app:///Scripts/playground_runner.js");
        }

        // Default to the dedicated OpenXR frame-owner thread on OpenXR builds so xrWaitFrame
        // paces XR frames directly without 60 Hz UI Choreographer quantization.
        if (getIntent().getBooleanExtra("xrFrameThread", com.android.library.babylonnative.BuildConfig.BABYLON_NATIVE_XR_OPENXR)) {
            mFrameThreadView = new OpenXrFrameView(this, mRuntimeHandle, xrOnly());
        } else {
            mView = new BabylonView(getApplication(), mRuntimeHandle,
                    xrOnly() ? BabylonView.Presentation.OFFSCREEN : BabylonView.Presentation.WINDOW);
        }

        // Optional fixed render size in CSS pixels (e.g. --ei width 600
        // --ei height 400 for validation tests), applied before the surface
        // is created so the first frame already has the requested size.
        int width = getIntent().getIntExtra("width", 0);
        int height = getIntent().getIntExtra("height", 0);
        if (width > 0 && height > 0) {
            applySurfaceSize(width, height);
        }

        setContentView(mFrameThreadView != null ? mFrameThreadView : mView);
    }

    private boolean hasAsset(String path) {
        try (InputStream ignored = getAssets().open(path)) {
            return true;
        } catch (IOException exception) {
            return false;
        }
    }

    /** Called from native TestUtils.updateSize (any thread); sizes are in CSS pixels. */
    public void setSurfaceSize(final int width, final int height) {
        runOnUiThread(() -> applySurfaceSize(width, height));
    }

    private void applySurfaceSize(int width, int height) {
        // Same device pixel ratio as the native Device (densityDpi / 160).
        float dpr = getResources().getConfiguration().densityDpi / 160.0f;
        if (mFrameThreadView != null) mFrameThreadView.getHolder().setFixedSize(Math.round(width * dpr), Math.round(height * dpr));
        else mView.setSurfaceSize(Math.round(width * dpr), Math.round(height * dpr));
    }

    /**
     * Splits a command line into arguments like a POSIX shell: whitespace separates
     * arguments, single quotes preserve everything literally, and double quotes and
     * backslashes allow embedded spaces and quotes.
     */
    static String[] splitArguments(String commandLine) {
        java.util.ArrayList<String> args = new java.util.ArrayList<>();
        if (commandLine == null) {
            return new String[0];
        }
        StringBuilder current = new StringBuilder();
        boolean inArgument = false;
        char quote = 0;
        for (int i = 0; i < commandLine.length(); ++i) {
            char c = commandLine.charAt(i);
            if (quote == '\'') {
                if (c == '\'') {
                    quote = 0;
                } else {
                    current.append(c);
                }
            } else if (c == '\\' && i + 1 < commandLine.length()
                    && (quote == 0 || "\"\\".indexOf(commandLine.charAt(i + 1)) >= 0)) {
                current.append(commandLine.charAt(++i));
                inArgument = true;
            } else if (quote == '"') {
                if (c == '"') {
                    quote = 0;
                } else {
                    current.append(c);
                }
            } else if (c == '\'' || c == '"') {
                quote = c;
                inArgument = true;
            } else if (Character.isWhitespace(c)) {
                if (inArgument) {
                    args.add(current.toString());
                    current.setLength(0);
                    inArgument = false;
                }
            } else {
                current.append(c);
                inArgument = true;
            }
        }
        if (inArgument) {
            args.add(current.toString());
        }
        return args.toArray(new String[0]);
    }

    @Override
    protected void onPause() {
        // Hide the view to stop its draw loop; onWindowFocusChanged
        // restores visibility on return.
        if (mView != null) {
            mView.setVisibility(View.GONE);
        }

        // Process-wide: every Runtime auto-suspends (each subscribed in
        // runtimeCreate); cross-cutting subsystems (NativeCamera,
        // NativeXr) also hook this via AndroidExtensions::Globals.
        if (mFrameThreadView != null) mFrameThreadView.pauseRuntime();
        else BabylonNative.pause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (mFrameThreadView != null) mFrameThreadView.resumeRuntime();
        else BabylonNative.resume();
    }

    @Override
    protected void onDestroy() {
        // Surface lifecycle (view detach) has already fired; just
        // release the Runtime.
        if (mRuntimeHandle != 0) {
            if (mFrameThreadView != null) mFrameThreadView.destroyRuntime();
            else BabylonNative.runtimeDestroy(mRuntimeHandle);
            mRuntimeHandle = 0;
        }
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        BabylonNative.requestPermissionsResult(requestCode, permissions, results);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && mView != null && mView.getVisibility() == View.GONE) {
            mView.setVisibility(View.VISIBLE);
        }
    }
}
