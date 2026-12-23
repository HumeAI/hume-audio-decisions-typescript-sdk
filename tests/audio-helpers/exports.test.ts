// Maintained by hand and listed in .fernignore, so SDK regeneration leaves it in place.

import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..");

it("keeps FLAC in the generated upload and chunking docs", () => {
    const client = join(root, "src/api/resources/decisions/client");
    expect(readFileSync(join(client, "requests/DecisionsUpload.ts"), "utf8")).toContain("FLAC");
    expect(readFileSync(join(client, "Client.ts"), "utf8")).toMatch(/iterAudioChunks.*FLAC/);
});

describe("package exports", () => {
    // package.json is generated, so this fails if a regeneration drops the hand-made subpath.
    it("exports the audio helpers from the audio-helpers subpath", () => {
        const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

        expect(manifest.exports["./audio-helpers"]).toEqual({
            import: {
                types: "./dist/esm/audio-helpers/index.d.mts",
                default: "./dist/esm/audio-helpers/index.mjs",
            },
            require: {
                types: "./dist/cjs/audio-helpers/index.d.ts",
                default: "./dist/cjs/audio-helpers/index.js",
            },
            default: "./dist/cjs/audio-helpers/index.js",
        });
    });

    it("lists each subpath once and publishes the build", () => {
        const text = readFileSync(join(root, "package.json"), "utf8");

        // JSON.parse keeps the last of two equal keys, so a duplicate shows only in the text.
        expect(text.split('"./audio-helpers":')).toHaveLength(2);
        expect(JSON.parse(text).files).toContain("dist");
    });
});

describe("publish job", () => {
    it("publishes only from a version tag that matches the package", () => {
        const workflow = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
        const publish = workflow.split("\n  publish:\n")[1];

        expect(publish).toContain("startsWith(github.ref, 'refs/tags/v')");
        expect(publish).toContain('"${GITHUB_REF_NAME}" != "v${PKG_VERSION}"');
        expect(publish).toContain("name: npm\n");
        expect(publish).toContain("https://www.npmjs.com/package/@humeai/audio-decisions\n");
        expect(publish).toContain("id-token: write");
    });
});
