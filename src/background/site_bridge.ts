import {
	COMPANION_COMMANDS,
	COMPANION_PROTOCOL_VERSION,
	CompanionCommand,
	CompanionErrorCode,
	CompanionItemAction,
	CompanionRequest,
	type CompanionResponse,
} from "../../vendor/types/companion/index";
import { Option, Result, Schema } from "effect";

/**
 * True for the build's own site, port included, and for the site content script's other manifest
 * patterns (`scheme://host/*`). Browsers match those on any port; here an https pattern, the only
 * kind a production build has, means the origin without one. The dev builds' `http://localhost/*`
 * keeps any port.
 */
export function originAllowed(
	origin: string | undefined,
	patterns: ReadonlyArray<string>,
	siteOrigin: string,
) {
	if (origin === undefined) return false;

	if (origin === siteOrigin) return true;

	return patterns.some((pattern) => {
		const base = pattern.replace(/\/\*$/, "");

		// The site's own pattern, which cannot carry its port: only the exact match above counts.
		if (base.startsWith("https:")) return origin === base && !siteOrigin.startsWith(`${base}:`);

		return (
			origin === base ||
			(origin.startsWith(`${base}:`) && /^\d+$/.test(origin.slice(base.length + 1)))
		);
	});
}

type SiteSender = Pick<chrome.runtime.MessageSender, "id" | "origin" | "frameId"> & {
	tab?: unknown;
};

/**
 * Who may open a site port: our own site content script, in the top frame of a tab whose origin
 * is on the allowlist. Another extension, a frame, or a page on any other origin gets nothing.
 */
export function sitePortAllowed(
	sender: SiteSender | undefined,
	extensionId: string,
	patterns: ReadonlyArray<string>,
	siteOrigin: string,
) {
	return (
		sender?.id === extensionId &&
		sender.tab !== undefined &&
		sender.frameId === 0 &&
		originAllowed(sender.origin, patterns, siteOrigin)
	);
}

function failure(id: string, code: CompanionErrorCode, message: string): CompanionResponse {
	return {
		v: COMPANION_PROTOCOL_VERSION,
		id,
		ok: false,
		error: { code, message, uncertain: false },
	};
}

const decodeRequest = Schema.decodeUnknownResult(CompanionRequest);

const isItemAction = Schema.is(CompanionItemAction);

const RUNTIME_MUTATIONS: ReadonlySet<CompanionCommand> = new Set([
	CompanionCommand.CASKET_MOVE,
	CompanionCommand.CASKET_RENAME,
]);

/** Recovers the id from a request that failed full decoding, so the site can correlate the error. */
const decodeId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

/** Decodes a site message: either a request for the runtime or an immediate reply. */
export function prepareCommand(
	message: unknown,
): { forward: CompanionRequest } | { reply: CompanionResponse } {
	const decoded = decodeRequest(message);

	if (Result.isFailure(decoded)) {
		const id = Option.match(decodeId(message), { onNone: () => "", onSome: ({ id }) => id });

		return { reply: failure(id, CompanionErrorCode.INVALID_ARGS, String(decoded.failure)) };
	}

	const request = decoded.success;

	// The worker's mutation gate covers every `mutates` command and refuses item actions the item
	// action gate has not approved; these others have no runtime yet.
	if (
		COMPANION_COMMANDS[request.cmd].mutates &&
		!RUNTIME_MUTATIONS.has(request.cmd) &&
		!isItemAction(request.cmd)
	) {
		return {
			reply: failure(
				request.id,
				CompanionErrorCode.INTERNAL,
				`${request.cmd} is not implemented`,
			),
		};
	}

	return { forward: request };
}
