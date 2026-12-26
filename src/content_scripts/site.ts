import {
	COMPANION_SITE_PORT,
	COMPANION_WINDOW_TAG,
	CompanionWindowMessage,
} from "../../vendor/types/companion/index";
import { Option, Schema } from "effect";
import { originAllowed } from "../background/site_bridge";

// ISOLATED world of the site's top frame. Relays the page's `window.postMessage` envelopes to the
// background on one `runtime.connect` port per page connection, and the replies back. The
// background re-checks the sender and decodes every request; this script only moves envelopes.

/** Site origins, injected at build time (`scripts/site_origins.ts`). */
declare const SITE_ORIGIN_PATTERNS: ReadonlyArray<string>;

declare const SITE_ORIGIN: string;

const decode = Schema.decodeUnknownOption(CompanionWindowMessage);

const ports = new Map<string, chrome.runtime.Port>();

// The manifest matches only the site; the re-check keeps a manifest mistake from opening the
// relay elsewhere. Frames never relay, whatever their origin.
if (window === window.top && originAllowed(location.origin, SITE_ORIGIN_PATTERNS, SITE_ORIGIN)) {
	window.addEventListener("message", onMessage);
}

function toPage(port: string, kind: CompanionWindowMessage["kind"], message?: unknown) {
	const envelope: CompanionWindowMessage = {
		tag: COMPANION_WINDOW_TAG,
		to: "page",
		port,
		kind,
		...(message === undefined ? {} : { message }),
	};

	window.postMessage(envelope, location.origin);
}

function onMessage(event: MessageEvent) {
	// Only the page's own window: a framed document posting to its parent is never relayed.
	if (event.source !== window || event.origin !== location.origin) return;
	const decoded = decode(event.data);

	if (Option.isNone(decoded) || decoded.value.to !== "extension") return;
	const { port: id, kind, message } = decoded.value;
	const port = ports.get(id);

	if (kind === "connect") {
		if (port !== undefined) return;
		const opened = chrome.runtime.connect({ name: COMPANION_SITE_PORT });

		ports.set(id, opened);
		opened.onMessage.addListener((reply: unknown) => toPage(id, "message", reply));
		opened.onDisconnect.addListener(() => {
			ports.delete(id);
			toPage(id, "disconnect");
		});
		toPage(id, "connected");

		return;
	}

	if (port === undefined) {
		if (kind === "message") toPage(id, "disconnect");

		return;
	}

	if (kind === "message") port.postMessage(message);

	if (kind === "disconnect") {
		ports.delete(id);
		port.disconnect();
	}
}
