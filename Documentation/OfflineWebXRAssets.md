# Packaged WebXR assets

Package the controller profiles an app supports at build time. The packager
reads a locked installation of `@webxr-input-profiles/assets`, follows the
declared fallbacks, includes the license and models, and writes a smaller
registry. It does not fetch at runtime.

```sh
node Apps/scripts/stageWebXRInputProfiles.mjs \
  /path/to/node_modules/@webxr-input-profiles/assets \
  /path/to/assets/Scripts/xr-input-profiles \
  pico-4u pico-4 oculus-touch-v2 meta-quest-touch-plus
```

For an Android Playground build, pass
`-PplaygroundInputProfilesDir=/path/to/assets`. The portal uses Babylon.js's
`customControllersRepositoryURL` option when the registry is installed.
An app with its own JavaScript bundle can point that same option at the
packaged `app:///Scripts/xr-input-profiles` directory. Without a packaged
registry, the application retains its existing controller lookup behavior.

Keep other offline assets explicit as well: decoder WASM and its matching
JavaScript module, media fixtures, fonts, and required scene assets. Include
version and digest receipts and test fresh installs with network disabled.
Do not intercept all requests to a CDN or cache API responses that carry
user data. Packaged assets do not change the headset's OS sign-in requirements.
