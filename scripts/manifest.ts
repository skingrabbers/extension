import { siteOriginPatterns } from "./site_origins";

/** Each target gets its own `dist/<target>`; only `manifest.json` differs between them. */
export const TARGETS = ["chrome", "firefox"] as const;

export type Target = (typeof TARGETS)[number];

/**
 * The shipped manifest from `src/static/manifest.json`, which declares both browsers' keys. Each
 * target drops what the other browser alone uses, because each browser warns about it: Firefox
 * has no offscreen API (the background page hosts the Steam frame) and no service workers;
 * Chrome needs neither the Gecko settings nor an event page. The site content script's matches
 * are the patterns the content script and background re-check.
 */
type BaseManifest = Readonly<Record<string, unknown>> & {
	background: { service_worker: string; scripts: Array<string> };
	permissions: Array<string>;
	content_scripts: Array<unknown>;
};

export function buildManifest(
	base: BaseManifest,
	{ version, isDev, target }: { version: string; isDev: boolean; target: Target },
): Record<string, unknown> {
	const { browser_specific_settings: gecko, background, permissions, ...shared } = base;

	return {
		...shared,
		version,
		...(target === "firefox"
			? {
					browser_specific_settings: gecko,
					background: { scripts: background.scripts },
					permissions: permissions.filter((permission) => permission !== "offscreen"),
				}
			: { background: { service_worker: background.service_worker }, permissions }),
		content_scripts: [
			{
				matches: siteOriginPatterns(isDev),
				js: ["content_scripts/site.js"],
				run_at: "document_start",
			},
			...base.content_scripts,
		],
	};
}
