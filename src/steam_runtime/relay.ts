import { Schema } from "effect";
import { type FetchRequest, FetchResponse, type LogLevel, type WorkerRequest } from "../protocol";

declare global {
	/** Replaced at build time (tsdown `define`); unset in tests. */
	var SG_COMPANION_DEV: boolean | undefined;
}

/** Dev builds only. Production builds fold every `if (DEV)` branch away; check_dist enforces it. */
export const DEV = globalThis.SG_COMPANION_DEV === true;

/** Sends a request to the background over the extension's own messaging. */
export const relay = (request: WorkerRequest): Promise<unknown> =>
	chrome.runtime
		.sendMessage(request)
		.catch((error: unknown) => ({ ok: false, error: String(error) }));

export function log(level: LogLevel, message: string) {
	console[level](`[companion] ${message}`);
	void relay({ kind: "log", level, message });
}

export const TRACE_WINDOW_MS = 1_000;

/** Distinct trace lines sent per window; the rest are only counted. */
export const TRACE_LINES_PER_WINDOW = 20;

/** This window's sent lines with their repeats since; `null` counts lines over the cap. */
const traced = new Map<string | null, number>();

function flushTraces() {
	for (const [message, more] of traced) {
		if (more === 0) continue;

		log(
			"info",
			message === null
				? `trace: ${more} other lines in ${TRACE_WINDOW_MS} ms not shown`
				: `trace: ${message} ×${more} more`,
		);
	}

	traced.clear();
}

/**
 * Message ids and sizes for the owner's logged-in test; never tokens or item data. A burst
 * (thousands of SO messages while storage units load) collapses into counts, so it neither
 * floods the worker nor pushes other lines out of the popup's log.
 */
export function trace(message: string) {
	if (traced.size === 0) setTimeout(flushTraces, TRACE_WINDOW_MS);

	const key = traced.has(message) || traced.size < TRACE_LINES_PER_WINDOW ? message : null;
	const seen = traced.get(key);

	if (seen === undefined && key !== null) {
		traced.set(key, 0);
		log("info", `trace: ${message}`);
	} else traced.set(key, (seen ?? 0) + 1);
}

const decodeFetchResponse = Schema.decodeUnknownSync(FetchResponse);

/**
 * HTTPS through the service worker, which holds the host permissions api.steampowered.com
 * needs; a steamcommunity.com page origin is refused there.
 */
export async function relayFetch(request: Omit<FetchRequest, "kind">) {
	const response = decodeFetchResponse(await relay({ kind: "fetch", ...request }));

	if (!response.ok) throw new Error(`fetch ${request.method} ${request.url}: ${response.error}`);

	return {
		status: response.status,
		headers: response.headers,
		body: Uint8Array.from(atob(response.bodyBase64), (char) => char.charCodeAt(0)),
	};
}

export function toBase64(bytes: Uint8Array) {
	let binary = "";

	for (const byte of bytes) binary += String.fromCharCode(byte);

	return btoa(binary);
}
