import { isBackground } from "../background/sender";
import { OFFSCREEN_TARGET, type OffscreenMessage } from "../protocol";
import { startRuntimeFrame } from "./frame";

// Chrome's runtime host: holds the steamcommunity.com/robots.txt frame that carries the Steam
// runtime content script, and passes on what the service worker sends it, from nobody else.
const send = startRuntimeFrame();

chrome.runtime.onMessage.addListener((message: OffscreenMessage, sender) => {
	if (message?.target !== OFFSCREEN_TARGET) return;

	if (isBackground(sender, chrome.runtime.id, chrome.runtime.getURL(""))) send(message.message);
});
