import { describe, expect, it } from "vitest";
import manifest from "../manifest.json";
import pkg from "../package.json";
import versions from "../versions.json";

describe("plugin metadata", () => {
	it("identifies the plugin and supports mobile", () => {
		expect(manifest.id).toBe("syncwell");
		expect(manifest.name).toBe("Syncwell");
		expect(manifest.isDesktopOnly).toBe(false);
	});

	it("keeps manifest, package and versions in sync", () => {
		expect(pkg.version).toBe(manifest.version);
		expect(versions).toHaveProperty(manifest.version, manifest.minAppVersion);
	});
});
