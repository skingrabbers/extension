import { OFFSCREEN_TARGET, type OffscreenMessage, type RuntimeMessage } from "../protocol";
import { startRuntimeFrame } from "../offscreen/frame";

/** Where the one Steam runtime frame lives. */
type RuntimeHost = {
	/** True while the frame exists; no frame means no Steam session. */
	exists(): Promise<boolean>;
	/** Creates the frame unless it exists; never makes a second one. */
	ensure(): Promise<void>;
	send(message: RuntimeMessage): void;
};

const OFFSCREEN_PATH = "offscreen/offscreen.html";

/** Chrome: a service worker has no DOM, so the frame lives in an offscreen document. */
function offscreenHost(): RuntimeHost {
	let creating: Promise<void> | null = null;

	const exists = async () =>
		(
			await chrome.runtime.getContexts({
				contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
				documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
			})
		).length > 0;

	return {
		exists,
		async ensure() {
			if (await exists()) return;

			creating ??= chrome.offscreen
				.createDocument({
					url: OFFSCREEN_PATH,
					reasons: [chrome.offscreen.Reason.IFRAME_SCRIPTING],
					justification:
						"Hosts a steamcommunity.com frame that runs the Steam client runtime.",
				})
				.finally(() => {
					creating = null;
				});
			await creating;
		},
		send(message) {
			const envelope: OffscreenMessage = { target: OFFSCREEN_TARGET, message };
			void chrome.runtime.sendMessage(envelope);
		},
	};
}

/** Firefox: no offscreen API, but the background is an event page with a DOM of its own. */
function pageHost(): RuntimeHost {
	let post: ((message: RuntimeMessage) => void) | null = null;

	return {
		exists: async () => post !== null,
		async ensure() {
			post ??= startRuntimeFrame();
		},
		send: (message) => post?.(message),
	};
}

/** Chosen by capability, not by browser: the offscreen API where it exists, else the page. */
export const runtimeHost: RuntimeHost = "offscreen" in chrome ? offscreenHost() : pageHost();
