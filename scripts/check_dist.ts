import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TARGETS } from "./manifest";
import { siteOriginPatterns } from "./site_origins";

// Store gate: no eval-style code; a production build carries only the production origin and no
// dev tracing.
const distDir = resolve(import.meta.dirname, "../dist");

const isDev = process.env.SG_COMPANION_DEV === "1";

// Store review flags string-to-code paths even when dead. The bare-reference rule matches eval
// used as a value (`:eval`, `=eval`, `(eval`, `||eval`, `return eval`), not the word inside a
// string or a regex alternation.
const BANNED: ReadonlyArray<[string, RegExp]> = [
	["eval call", /\beval\s*\(/g],
	["eval property", /\.eval\b/g],
	["bare eval reference", /(?:[:=(,?![{};]|&&|\|\||\breturn\s|\btypeof\s)\s*eval(?![\w$])/g],
	["Function constructor", /(?<![\w$.])(?:new\s+)?Function\s*\(/g],
	// `Function.call` as a value is Function.prototype.call; invoking it runs the constructor.
	["Function constructor via apply/call", /(?<![\w$.])Function\s*\.\s*(?:apply|call)\s*\(/g],
];

/** The Steam client shares its frame with other add-ons' scripts in Firefox; see its index.ts. */
const STEAM_CLIENT = "steam_runtime.js";

const BANNED_IN_STEAM_CLIENT: ReadonlyArray<[string, RegExp]> = [
	// The one `postMessage(0)` in there is Effect's scheduler on its own MessageChannel.
	["window message", /\bpostMessage\((?!0\))|addEventListener\([`"']message/g],
	["promise made in the page", /\.subtle\b|DecompressionStream|\bnew (?:Response|Blob)\b/g],
	["page fetch", /\bfetch\(/g],
];

/** Every web origin a production build names: the site, Steam, and the SVG namespace. */
const PRODUCTION_ORIGINS = new Set([
	"https://skingrabbers.com",
	"https://api.steampowered.com",
	"https://steamcommunity.com",
	"http://www.w3.org",
]);

const problems: Array<string> = [];

for (const entry of readdirSync(distDir, { recursive: true, withFileTypes: true })) {
	if (!entry.isFile() || !/\.(js|html|json)$/.test(entry.name)) continue;
	const path = resolve(entry.parentPath, entry.name);
	const text = readFileSync(path, "utf8");

	const banned = entry.name === STEAM_CLIENT ? [...BANNED, ...BANNED_IN_STEAM_CLIENT] : BANNED;

	for (const [label, pattern] of banned) {
		for (const match of text.matchAll(pattern)) {
			const at = match.index;
			problems.push(`${path}: ${label}: …${text.slice(Math.max(0, at - 40), at + 40)}…`);
		}
	}

	for (const [origin] of isDev ? [] : text.matchAll(/https?:\/\/[^\s"'`/\\]+/g)) {
		if (!PRODUCTION_ORIGINS.has(origin)) problems.push(`${path} names the origin ${origin}`);
	}

	// Steam message tracing (relay.ts `trace`) and the anonymous probe are dev builds only.
	if (!isDev && text.includes("trace: ")) problems.push(`${path} carries dev-only tracing`);

	if (!isDev && text.includes("sgProbe")) problems.push(`${path} carries the dev-only probe`);
}

for (const target of TARGETS) {
	const manifest = JSON.parse(readFileSync(resolve(distDir, target, "manifest.json"), "utf8"));

	if (
		JSON.stringify(manifest.content_scripts?.[0]?.matches) !==
		JSON.stringify(siteOriginPatterns(isDev))
	) {
		problems.push(`${target} manifest site content script does not match siteOriginPatterns`);
	}

	if (manifest.content_scripts?.some(({ world }: { world?: string }) => world === "MAIN"))
		problems.push(`${target} manifest runs a script in the page's own world`);
}

if (problems.length > 0) {
	console.error(problems.join("\n"));
	process.exit(1);
}

console.log(`dist checked (${isDev ? "dev" : "production"})`);
