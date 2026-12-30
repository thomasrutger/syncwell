// Runs from `npm version`: copies the new package.json version into
// manifest.json and records it in versions.json with the current minAppVersion.
import { readFileSync, writeFileSync } from "node:fs";

const version = process.env.npm_package_version;
if (!version) {
	throw new Error("Run this through `npm version <version>`.");
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, data) =>
	writeFileSync(file, `${JSON.stringify(data, null, "\t")}\n`);

const manifest = readJson("manifest.json");
manifest.version = version;
writeJson("manifest.json", manifest);

const versions = readJson("versions.json");
versions[version] = manifest.minAppVersion;
writeJson("versions.json", versions);
