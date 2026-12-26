import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildManifest, TARGETS } from "../scripts/manifest";
import { siteOriginPatterns } from "../scripts/site_origins";

const base = JSON.parse(
	readFileSync(resolve(import.meta.dirname, "../src/static/manifest.json"), "utf8"),
);

const build = (target: (typeof TARGETS)[number], isDev = false) =>
	buildManifest(base, { version: "9.9.9", isDev, target });

test("each target keeps only its own browser's keys", () => {
	const chrome = build("chrome");
	const firefox = build("firefox");

	expect(chrome.background).toEqual({ service_worker: "background.js" });
	expect(chrome.browser_specific_settings).toBeUndefined();
	expect(firefox.background).toEqual({ scripts: ["background.js"] });
	expect(firefox.browser_specific_settings).toEqual(base.browser_specific_settings);
	expect(base.browser_specific_settings.gecko.id).toBe("companion@skingrabbers.com");
});

test("permissions match except offscreen, which Firefox lacks", () => {
	expect(build("chrome").permissions).toEqual(base.permissions);
	expect(build("firefox").permissions).toEqual(
		base.permissions.filter((permission: string) => permission !== "offscreen"),
	);
	expect(base.permissions).toContain("offscreen");
});

test("everything else is identical across targets", () => {
	const strip = ({
		background: _background,
		browser_specific_settings: _gecko,
		permissions: _permissions,
		...rest
	}: Record<string, unknown>) => rest;

	for (const isDev of [false, true]) {
		expect(strip(build("firefox", isDev))).toEqual(strip(build("chrome", isDev)));
	}
});

test("the site content script matches exactly the site origins, top frame only", () => {
	for (const isDev of [false, true]) {
		for (const target of TARGETS) {
			const manifest = build(target, isDev);

			expect(manifest.version).toBe("9.9.9");
			expect(manifest.externally_connectable).toBeUndefined();
			expect(manifest.content_scripts).toEqual([
				{
					matches: siteOriginPatterns(isDev),
					js: ["content_scripts/site.js"],
					run_at: "document_start",
				},
				...base.content_scripts,
			]);
		}
	}
});
