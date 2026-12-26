import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { COMPANION_CONTROL_CHARACTERS } from "../vendor/types/companion/index";
import { Schema } from "effect";

// Writes src/background/item_names.json, the names the confirmation window shows: weapons, gloves
// and tools by def index, finishes by paint index, stickers and charms by kit id. Run it before a
// version bump; an item newer than the list shows its number instead.
//
//   bun run names --commit=<full hash of a ByMykel/CSGO-API commit you looked at>
//     [--rename=<list>/<id> ...]
//
// Nothing is written when an id already in the list changes its name (allow one with --rename),
// when an id disappears (delete it from the JSON first if that is right), or when a name is
// longer than MAX_NAME_LENGTH or holds a control or text direction character.
const { values: args } = parseArgs({
	options: { commit: { type: "string" }, rename: { type: "string", multiple: true } },
});

if (!/^[0-9a-f]{40}$/.test(args.commit ?? "")) {
	console.error("--commit=<hash> must be the full 40 character hash of an upstream commit");
	process.exit(2);
}

const SOURCE = `https://raw.githubusercontent.com/ByMykel/CSGO-API/${args.commit}/public/api/en`;

/** The longest name in December 2026 has 47 characters. */
const MAX_NAME_LENGTH = 100;

const Skins = Schema.Array(
	Schema.Struct({
		weapon: Schema.Struct({ weapon_id: Schema.Int, name: Schema.String }),
		category: Schema.Struct({ name: Schema.String }),
		pattern: Schema.NullOr(Schema.Struct({ name: Schema.String })),
		paint_index: Schema.NullOr(Schema.String),
		phase: Schema.optional(Schema.String),
	}),
);

const Items = Schema.Array(Schema.Struct({ def_index: Schema.String, name: Schema.String }));

async function read<S extends Schema.Decoder<unknown>>(file: string, schema: S) {
	const response = await fetch(`${SOURCE}/${file}.json`);

	if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);

	return Schema.decodeUnknownSync(schema)(await response.json());
}

const clean = (name: string) => name.replace(/\s+/g, " ").trim();

const byDefIndex = (items: typeof Items.Type, prefix = "") =>
	Object.fromEntries(
		items.map((item) => [item.def_index, clean(item.name.replace(prefix, ""))] as const),
	);

const skins = await read("skins", Skins);

const weapons = (gloves: boolean) =>
	Object.fromEntries(
		skins
			.filter((skin) => (skin.category.name === "Gloves") === gloves)
			.map(({ weapon }) => [String(weapon.weapon_id), weapon.name] as const),
	);

const finishes = Object.fromEntries(
	skins.flatMap(({ paint_index, pattern, phase }) =>
		paint_index === null || pattern === null
			? []
			: [[paint_index, phase === undefined ? pattern.name : `${pattern.name} - ${phase}`]],
	),
);

const names: Record<string, Record<string, string>> = {
	weapons: weapons(false),
	gloves: weapons(true),
	tools: byDefIndex(await read("tools", Items)),
	finishes,
	stickers: byDefIndex(await read("stickers", Items), "Sticker | "),
	charms: byDefIndex(await read("keychains", Items), "Charm | "),
};

const out = resolve(import.meta.dirname, "../src/background/item_names.json");

const committed = Schema.decodeUnknownSync(
	Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
)(JSON.parse(readFileSync(out, "utf8")));

const renames = new Set(args.rename);

const problems = [
	...Object.entries(names).flatMap(([kind, list]) =>
		Object.entries(list).flatMap(([id, name]) => {
			if (COMPANION_CONTROL_CHARACTERS.test(name))
				return [`${kind}/${id}: control or direction character in ${JSON.stringify(name)}`];

			return name.length > MAX_NAME_LENGTH
				? [`${kind}/${id}: ${name.length} characters, more than ${MAX_NAME_LENGTH}`]
				: [];
		}),
	),
	...Object.entries(committed).flatMap(([kind, list]) =>
		Object.entries(list).flatMap(([id, before]) => {
			const after = names[kind]?.[id];

			if (after === undefined) return [`${kind}/${id}: "${before}" disappeared`];

			return after === before || renames.has(`${kind}/${id}`)
				? []
				: [`${kind}/${id}: "${before}" is now ${JSON.stringify(after)}`];
		}),
	),
];

if (problems.length > 0) {
	console.error(`Nothing written:\n${problems.join("\n")}`);
	process.exit(1);
}

writeFileSync(out, `${JSON.stringify(names, null, "\t")}\n`);

for (const [kind, list] of Object.entries(names)) console.log(kind, Object.keys(list).length);
