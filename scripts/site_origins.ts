// Site content script patterns, shared by the manifest and the content script's and background's
// re-checks.
// Production builds carry exactly the production origin; dev builds add the local test site and
// `SG_COMPANION_SITE_ORIGIN`.
export function siteOriginPatterns(isDev: boolean): Array<string> {
	if (!isDev) return ["https://skingrabbers.com/*"];
	const { protocol, hostname } = new URL(siteOrigin(isDev));

	// No port: Firefox rejects port patterns. The browser then injects on every port of the host;
	// `originAllowed` decides which ones may talk to the extension.
	return [
		...new Set([
			"https://skingrabbers.com/*",
			"http://localhost/*",
			`${protocol}//${hostname}/*`,
		]),
	];
}

/**
 * The build's own site: the service worker asks it for item action approvals, and it may talk to
 * the extension on exactly this port. Dev builds default to the local site;
 * `SG_COMPANION_SITE_ORIGIN` (`https://example.test:9443`) points them elsewhere.
 */
export function siteOrigin(isDev: boolean): string {
	return isDev
		? new URL(process.env.SG_COMPANION_SITE_ORIGIN ?? "http://localhost:5173").origin
		: "https://skingrabbers.com";
}
