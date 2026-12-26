// Gzip and SHA-1 in plain code, for what Steam's connection needs of them. The browser's own
// (DecompressionStream, Response, crypto.subtle) answer with promises made in the page, and in
// Firefox another add-on in the same frame can read or change what those settle with (see
// index.ts). RFC 1951, 1952 and 3174.

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const MAX_BITS = 15;

/** Bases and extra bits of the length codes from 257 and of the distance codes. */
const LENGTH_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
	163, 195, 227, 258,
];

const LENGTH_EXTRA = [
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];

const DISTANCE_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
	3073, 4097, 6145, 8193, 12289, 16385, 24577,
];

const DISTANCE_EXTRA = [
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
	13,
];

/** A canonical Huffman code: how many codes each bit length has, and the symbols in code order. */
type Huffman = { counts: Uint16Array; symbols: Uint16Array };

function huffman(lengths: ArrayLike<number>): Huffman {
	const counts = new Uint16Array(MAX_BITS + 1);

	for (let symbol = 0; symbol < lengths.length; symbol++) counts[lengths[symbol]!]!++;
	counts[0] = 0;
	const next = new Uint16Array(MAX_BITS + 2);

	for (let bits = 1; bits <= MAX_BITS; bits++) next[bits + 1] = next[bits]! + counts[bits]!;
	const symbols = new Uint16Array(lengths.length);

	for (let symbol = 0; symbol < lengths.length; symbol++) {
		const bits = lengths[symbol]!;

		if (bits !== 0) symbols[next[bits]!++] = symbol;
	}

	return { counts, symbols };
}

const FIXED_LENGTHS = huffman(
	Array.from({ length: 288 }, (_, symbol) =>
		symbol < 144 ? 8 : symbol < 256 ? 9 : symbol < 280 ? 7 : 8,
	),
);

const FIXED_DISTANCES = huffman(Array.from({ length: 30 }, () => 5));

/** Unpacks one deflate stream from `at` into `out`, which has to come out exactly full. */
function inflateInto(out: Uint8Array, bytes: Uint8Array, at: number) {
	let written = 0;
	let held = 0;
	let heldBits = 0;

	const take = (count: number) => {
		while (heldBits < count) {
			if (at >= bytes.length) throw new RangeError("deflate stream ended early");
			held |= bytes[at++]! << heldBits;
			heldBits += 8;
		}

		const value = held & ((1 << count) - 1);
		held >>>= count;
		heldBits -= count;

		return value;
	};

	const symbolOf = ({ counts, symbols }: Huffman) => {
		let code = 0;
		let first = 0;
		let index = 0;

		for (let bits = 1; bits <= MAX_BITS; bits++) {
			code |= take(1);
			const count = counts[bits]!;

			if (code - count < first) return symbols[index + (code - first)]!;
			index += count;
			first = (first + count) << 1;
			code <<= 1;
		}

		throw new RangeError("deflate stream has an unknown code");
	};

	const dynamicCodes = () => {
		const lengthCount = take(5) + 257;
		const distanceCount = take(5) + 1;
		const codeLengths = new Uint8Array(19);

		for (let i = take(4) + 4, n = 0; n < i; n++) codeLengths[CODE_LENGTH_ORDER[n]!] = take(3);
		const codes = huffman(codeLengths);
		const lengths = new Uint8Array(lengthCount + distanceCount);

		for (let i = 0; i < lengths.length;) {
			const symbol = symbolOf(codes);

			if (symbol < 16) {
				lengths[i++] = symbol;
				continue;
			}

			const value = symbol === 16 ? lengths[i - 1] : 0;
			const repeat = symbol === 16 ? 3 + take(2) : symbol === 17 ? 3 + take(3) : 11 + take(7);

			if (value === undefined || i + repeat > lengths.length)
				throw new RangeError("deflate stream has bad code lengths");
			lengths.fill(value, i, i + repeat);
			i += repeat;
		}

		return [
			huffman(lengths.subarray(0, lengthCount)),
			huffman(lengths.subarray(lengthCount)),
		] as const;
	};

	for (let last = false; !last;) {
		last = take(1) === 1;
		const type = take(2);

		if (type === 0) {
			// A stored block starts at the next byte; the rest of the held one is padding.
			held = 0;
			heldBits = 0;
			const size = take(16);

			if (
				(take(16) ^ size) !== 0xffff ||
				at + size > bytes.length ||
				written + size > out.length
			)
				throw new RangeError("deflate stream has a bad stored block");
			out.set(bytes.subarray(at, at + size), written);
			at += size;
			written += size;
			continue;
		}

		if (type === 3) throw new RangeError("deflate stream has a bad block type");
		const [lengths, distances] = type === 1 ? [FIXED_LENGTHS, FIXED_DISTANCES] : dynamicCodes();

		for (;;) {
			const symbol = symbolOf(lengths);

			if (symbol === 256) break;

			if (symbol < 256) {
				if (written >= out.length) throw new RangeError("deflate stream is too long");
				out[written++] = symbol;
				continue;
			}

			const length = LENGTH_BASE[symbol - 257]! + take(LENGTH_EXTRA[symbol - 257]!);
			const code = symbolOf(distances);
			const distance = DISTANCE_BASE[code]! + take(DISTANCE_EXTRA[code]!);

			// Written so a NaN from a reserved code fails too.
			if (!(distance <= written && written + length <= out.length))
				throw new RangeError("deflate stream has a bad copy");

			for (const end = written + length; written < end; written++)
				out[written] = out[written - distance]!;
		}
	}

	if (written !== out.length) throw new RangeError("deflate stream is too short");
}

const FLAG_HEADER_CRC = 2;

const FLAG_EXTRA = 4;

const FLAG_NAME = 8;

const FLAG_COMMENT = 16;

/** Deflate packs at most 1032 bytes into one. */
const MAX_RATIO = 1032;

/**
 * One gzip member.
 * ponytail: the CRC is not checked; TLS already covers the bytes and the size must match.
 */
export function gunzip(bytes: Uint8Array) {
	if (bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8)
		throw new RangeError("not a gzip member");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const flags = bytes[3]!;
	let at = 10;

	if (flags & FLAG_EXTRA) at += 2 + view.getUint16(at, true);

	// Zero-terminated texts.
	for (const flag of [FLAG_NAME, FLAG_COMMENT]) {
		if (flags & flag) while (at < bytes.length && bytes[at++] !== 0);
	}

	if (flags & FLAG_HEADER_CRC) at += 2;
	const size = view.getUint32(bytes.length - 4, true);

	if (size > bytes.length * MAX_RATIO) throw new RangeError("gzip member has a bad size");
	const out = new Uint8Array(size);

	inflateInto(out, bytes, at);

	return out;
}

const rotate = (value: number, bits: number) => (value << bits) | (value >>> (32 - bits));

/** SHA-1 as hex. Only for Steam's machine id, which is not a secret; never for security. */
export function sha1Hex(text: string) {
	const input = new TextEncoder().encode(text);
	const padded = new Uint8Array(((input.length + 8) >> 6) * 64 + 64);
	padded.set(input);
	padded[input.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 4, input.length * 8);

	const state = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0);
	const words = new Int32Array(80);

	for (let at = 0; at < padded.length; at += 64) {
		for (let i = 0; i < 80; i++) {
			words[i] =
				i < 16
					? view.getInt32(at + i * 4)
					: rotate(words[i - 3]! ^ words[i - 8]! ^ words[i - 14]! ^ words[i - 16]!, 1);
		}

		let [a = 0, b = 0, c = 0, d = 0, e = 0] = state;

		for (let i = 0; i < 80; i++) {
			const [mix, constant] =
				i < 20
					? [(b & c) | (~b & d), 0x5a827999]
					: i < 40
						? [b ^ c ^ d, 0x6ed9eba1]
						: i < 60
							? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
							: [b ^ c ^ d, 0xca62c1d6];

			const next = (rotate(a, 5) + mix + e + constant + words[i]!) | 0;

			[e, d, c, b, a] = [d, c, rotate(b, 30), a, next];
		}

		[a, b, c, d, e].forEach((value, i) => (state[i] = state[i]! + value));
	}

	return Array.from(state, (value) => (value >>> 0).toString(16).padStart(8, "0")).join("");
}
