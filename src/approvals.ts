import type { CompanionRequest } from "../vendor/types/companion/index";

// Approvals for destructive commands. The background mints one when the user approves the command
// in the extension's own window and sends it ahead over the extension's own channel; the Steam
// client runs a destructive command only against one, whatever let the command get that far.

export type Approval = {
	token: string;
	/** `approvalSubject` of the one command it is for: the command itself, not a hash of it. */
	command: string;
	/** Unix ms. */
	expiresAt: number;
};

/** From the click: covers the recheck of the site's answer and a short wait for a storage move. */
export const APPROVAL_TTL_MS = 120_000;

/** Canonical JSON: the same command gives the same text whatever order its keys arrived in. */
const approvalSubject = (request: CompanionRequest) =>
	JSON.stringify(request, (_key, value: unknown) =>
		value instanceof Object && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
			: value,
	);

export const mintApproval = (request: CompanionRequest, now: number): Approval => ({
	token: crypto.randomUUID(),
	command: approvalSubject(request),
	expiresAt: now + APPROVAL_TTL_MS,
});

/** The Steam client's side: the approvals it holds, each good for one use. */
export class ApprovalBook {
	readonly #held = new Map<string, Approval>();

	add(approval: Approval, now: number) {
		for (const [token, { expiresAt }] of this.#held) {
			if (expiresAt <= now) this.#held.delete(token);
		}

		this.#held.set(approval.token, approval);
	}

	/** Uses up the approval `token` names; null when it covers this command, else why not. */
	use(request: CompanionRequest, token: string | undefined, now: number): string | null {
		const approval = token === undefined ? undefined : this.#held.get(token);

		if (approval === undefined) return "no unused approval";
		this.#held.delete(approval.token);

		if (approval.expiresAt <= now) return "the approval expired";

		return approval.command === approvalSubject(request)
			? null
			: "the approval is for another command";
	}
}
