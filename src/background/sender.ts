import { RUNTIME_FRAME_URL, type WorkerRequest } from "../protocol";

export const POPUP_PATH = "popup/popup.html";

export const CONFIRM_PATH = "confirm/confirm.html";

type Sender = Pick<chrome.runtime.MessageSender, "id" | "url" | "origin"> & {
	tab?: unknown;
};

/** Chrome's service worker script, the one sender the offscreen document listens to. */
const BACKGROUND_PATH = "background.js";

/**
 * Our content script in the robots.txt frame inside the runtime host (offscreen document or
 * background page). Neither browser gives that frame a tab, so `tab` is the tell.
 */
export const isRuntimeFrame = (sender: Sender | undefined, extensionId: string) =>
	sender?.id === extensionId &&
	sender.tab === undefined &&
	sender.origin === "https://steamcommunity.com" &&
	sender.url?.startsWith(RUNTIME_FRAME_URL) === true;

export const isBackground = (sender: Sender, extensionId: string, extensionUrl: string) =>
	sender.id === extensionId &&
	sender.tab === undefined &&
	sender.url === extensionUrl + BACKGROUND_PATH;

/**
 * Who may send each internal message. Popup and confirmation kinds come only from those pages;
 * every other kind (tokens included) only from the runtime frame. A steamcommunity.com tab or
 * another extension gets nothing.
 */
export function senderAllowed(
	kind: WorkerRequest["kind"],
	sender: Sender,
	extensionId: string,
	extensionUrl: string,
) {
	if (sender.id !== extensionId) return false;

	if (kind.startsWith("popup:"))
		return sender.url?.startsWith(extensionUrl + POPUP_PATH) === true;

	if (kind.startsWith("confirm:")) {
		return sender.url?.startsWith(extensionUrl + CONFIRM_PATH) === true;
	}

	return isRuntimeFrame(sender, extensionId);
}
