import { defineConfig } from "tsdown";
import { siteOrigin, siteOriginPatterns } from "./scripts/site_origins";

const ENTRYPOINTS = {
	background: "src/background/index.ts",
	"content_scripts/site": "src/content_scripts/site.ts",
	"content_scripts/steam_runtime": "src/steam_runtime/index.ts",
	"confirm/confirm": "src/confirm/confirm.ts",
	"offscreen/offscreen": "src/offscreen/offscreen.ts",
	"popup/popup": "src/popup/popup.ts",
} as const;

const IS_DEV = process.env.SG_COMPANION_DEV === "1";

export default defineConfig(() => {
	// SAFETY: Object.entries loses the literal key type of a const object.
	const entries = Object.entries(ENTRYPOINTS) as Array<[keyof typeof ENTRYPOINTS, string]>;

	return entries.map(([name, entryPath], index) => ({
		format: "iife",
		platform: "browser",
		dts: false,
		splitting: false,
		minify: true,
		outExtensions: () => ({ js: ".js" }),
		deps: { alwaysBundle: () => true },
		define: {
			SITE_ORIGIN_PATTERNS: JSON.stringify(siteOriginPatterns(IS_DEV)),
			SITE_ORIGIN: JSON.stringify(siteOrigin(IS_DEV)),
			// Dev-only Steam message tracing; production builds drop it (check_dist enforces).
			"globalThis.SG_COMPANION_DEV": JSON.stringify(IS_DEV),
		},
		entry: { [name]: entryPath },
		// One bundle for every browser; scripts/copy_static.ts makes the other targets from it.
		outDir: "dist/chrome",
		clean: index === 0,
	}));
});
