/**
 * True only in a frame whose sole ancestor is an extension page: the robots.txt frame of the
 * runtime host (Chrome's offscreen document, Firefox's background page). The same URL opened in a tab, or framed by a website, gets nothing.
 */
export function insideExtensionPage(ancestors: ArrayLike<string>, extensionOrigin: string) {
	return ancestors.length === 1 && ancestors[0] === extensionOrigin;
}
