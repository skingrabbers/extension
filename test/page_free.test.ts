import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { constants, gzipSync } from "node:zlib";
import { gunzip, sha1Hex } from "../src/steam_runtime/page_free";

/** Repeatable bytes; a small `spread` compresses well, 256 does not. */
function noise(length: number, spread: number) {
	let state = 1;

	return Uint8Array.from({ length }, () => {
		state = (state * 48_271) % 2_147_483_647;

		return state % spread;
	});
}

const { Z_DEFAULT_STRATEGY, Z_FIXED, Z_HUFFMAN_ONLY, Z_RLE } = constants;

test("unpacks what zlib packs, whichever block types it chose", () => {
	for (const bytes of [
		new Uint8Array(),
		Uint8Array.of(7),
		new Uint8Array(200_000).fill(7),
		noise(70_000, 256),
		noise(300_000, 5),
		new TextEncoder().encode("Skin Grabbers ".repeat(5_000)),
	]) {
		for (const strategy of [Z_DEFAULT_STRATEGY, Z_FIXED, Z_HUFFMAN_ONLY, Z_RLE]) {
			for (const level of [0, 1, 9]) {
				const packed = gzipSync(bytes, { level, strategy });
				expect(Buffer.from(gunzip(packed)).equals(bytes)).toBe(true);
			}
		}
	}
});

test("skips the optional header fields", () => {
	const plain = gzipSync("hello");
	const optional = [3, 0, 1, 2, 3, ...Buffer.from("name\0note\0"), 9, 9];
	const flags = 2 | 4 | 8 | 16;
	const packed = [...plain.subarray(0, 3), flags, ...plain.subarray(4, 10), ...optional];

	expect(
		new TextDecoder().decode(gunzip(Uint8Array.from([...packed, ...plain.subarray(10)]))),
	).toBe("hello");
});

test("refuses damaged data instead of returning part of it", () => {
	const packed = gzipSync(noise(5_000, 5));
	const wrongSize = Uint8Array.from(packed);
	wrongSize[packed.length - 4]!++;
	const huge = Uint8Array.from(packed);
	huge.fill(255, packed.length - 4);

	for (const bytes of [
		packed.subarray(0, 200),
		Uint8Array.from([...packed.subarray(0, 200), ...packed.subarray(-8)]),
		wrongSize,
		huge,
		Uint8Array.from([1, ...packed.subarray(1)]),
		new Uint8Array(),
	])
		expect(() => gunzip(bytes)).toThrow(RangeError);
});

test("SHA-1 matches across its block boundaries", () => {
	for (let length = 0; length < 130; length++) {
		const text = "é1".repeat(length).slice(0, length);
		expect(sha1Hex(text)).toBe(createHash("sha1").update(text).digest("hex"));
	}
});
