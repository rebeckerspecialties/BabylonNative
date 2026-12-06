import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function stageWebXRInputProfiles(source, root, profileIds) {
    if (!profileIds.length) {
        throw new Error("Select at least one WebXR input profile to package");
    }
    const repository = join(source, "dist/profiles");
    const published = JSON.parse(await readFile(join(repository, "profilesList.json"), "utf8"));
    const profiles = new Set(profileIds);
    const index = Object.create(null);
    for (const id of profiles) {
        if (!/^[a-z\d-]+$/.test(id)) {
            throw new Error(`Invalid WebXR input profile ID: ${id}`);
        }
        const path = `${id}/profile.json`;
        if (published[id]?.path !== path) {
            throw new Error(`Missing published WebXR input profile: ${id}`);
        }
        const profile = JSON.parse(await readFile(join(repository, path), "utf8"));
        const layouts = Object.values(profile.layouts ?? {});
        if (profile.profileId !== id || !layouts.length) {
            throw new Error(`Invalid published WebXR input profile: ${id}`);
        }
        for (const fallback of profile.fallbackProfileIds ?? []) {
            profiles.add(fallback);
        }
        const destination = join(root, "profiles", id);
        await mkdir(destination, { recursive: true });
        for (const asset of new Set(layouts.map(({ assetPath }) => assetPath))) {
            if (typeof asset !== "string" || !/^[\w.-]+\.glb$/.test(asset)) {
                throw new Error(`Invalid WebXR model in ${id}: ${asset}`);
            }
            await copyFile(join(repository, id, asset), join(destination, asset));
        }
        await copyFile(join(repository, path), join(destination, "profile.json"));
        index[id] = published[id];
    }
    await copyFile(join(source, "LICENSE.md"), join(root, "LICENSE.md"));
    await writeFile(join(root, "profiles/profilesList.json"), JSON.stringify(index) + "\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    const [, , source, destination, ...profiles] = process.argv;
    if (!source || !destination) {
        throw new Error("Usage: node stageWebXRInputProfiles.mjs <installed package> <asset root> <profile>...");
    }
    await stageWebXRInputProfiles(source, destination, profiles);
}
