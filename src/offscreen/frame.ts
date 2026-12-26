import { isRuntimeFrame } from "../background/sender";
import { RUNTIME_FRAME_URL, RUNTIME_PORT, type RuntimeMessage } from "../protocol";

/** A message still waiting for the runtime after this long is dropped: its sender gave up. */
const WAIT_LIMIT_MS = 60_000;

/**
 * Puts the Steam runtime's robots.txt frame into this page and returns the way to talk to it: the
 * port our content script opens from inside. Never `postMessage` into the frame. In Firefox other
 * add-ons' scripts run there too, and a window message is theirs to read and to send.
 */
export function startRuntimeFrame(): (message: RuntimeMessage) => void {
	let port: chrome.runtime.Port | null = null;
	let waiting: Array<{ at: number; message: RuntimeMessage }> = [];

	// Listening before the frame exists, so its script cannot connect too early.
	chrome.runtime.onConnect.addListener((opened) => {
		if (opened.name !== RUNTIME_PORT) return;

		if (!isRuntimeFrame(opened.sender, chrome.runtime.id)) return opened.disconnect();

		port = opened;
		opened.onDisconnect.addListener(() => {
			if (port === opened) port = null;
		});

		for (const { at, message } of waiting) {
			if (at > Date.now() - WAIT_LIMIT_MS) opened.postMessage(message);
		}

		waiting = [];
	});

	const frame = document.createElement("iframe");

	frame.src = RUNTIME_FRAME_URL;
	document.body.append(frame);

	return (message) => {
		if (port === null) waiting.push({ at: Date.now(), message });
		else port.postMessage(message);
	};
}
