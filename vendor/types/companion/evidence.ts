/** The switches item actions are signed off under; each covers the commands gated by it. */
export const COMPANION_EVIDENCE_SWITCHES = [
	"item.rename",
	"sticker.apply",
	"sticker.scrape",
	"keychain.apply",
	"keychain.remove",
	"craft.tradeup",
	"store.purchase",
] as const;

export type CompanionEvidenceSwitch = (typeof COMPANION_EVIDENCE_SWITCHES)[number];

export type CompanionEvidence = {
	/** `ClientVersion` in the `steam.inf` of the game the captures were taken from. */
	capturedOn: number;
	/** Digest of those captures and of what this extension sends and reads for the action. */
	fingerprint: string;
};

/**
 * What each switch rests on. A test recomputes every fingerprint from the captures and the running
 * code, so a change to either fails until the value here changes too, and a new value voids every
 * sign-off made against the old one.
 */
export const COMPANION_EVIDENCE: Readonly<Record<CompanionEvidenceSwitch, CompanionEvidence>> = {
	"item.rename": { capturedOn: 2000955, fingerprint: "ac2c961c1a3d8c59" },
	"sticker.apply": { capturedOn: 2000955, fingerprint: "2ceb5d5b25d94bf4" },
	"sticker.scrape": { capturedOn: 2000955, fingerprint: "56400c12c9f7d495" },
	"keychain.apply": { capturedOn: 2000955, fingerprint: "80984485464f3c8c" },
	"keychain.remove": { capturedOn: 2000955, fingerprint: "d18317428c1d6d7a" },
	"craft.tradeup": { capturedOn: 2000955, fingerprint: "040ec26864a5a4d6" },
	"store.purchase": { capturedOn: 2000955, fingerprint: "706cb94c78973173" },
};

/** Every fingerprint in switch order: how an extension tells the site which code it runs. */
export const companionEvidenceText = () =>
	COMPANION_EVIDENCE_SWITCHES.map((key) => COMPANION_EVIDENCE[key].fingerprint).join(".");
