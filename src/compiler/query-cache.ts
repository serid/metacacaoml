import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import objectHash from './vendor/object-hash/object-hash.js'

import { mapGet, mapInsertIfNotPresentP, todo, write, type ObjectMap } from './util.ts'

export type BinaryString = string
export type Digest = BinaryString
export function bufferToBinaryString(buf: Buffer): BinaryString {
	// encoding "binary" is actually "latin1". it matches every byte to its
	// unicodepoint, so at least 2 bytes. believe it or not

	// js admits any byte sequence as a utf-16 string, even if it has unpaired
	// surrogate code units
	return buf.toString("utf-16le")
}
export function binaryStringToBuffer(bs: BinaryString): Buffer {
	return Buffer.from(bs, "utf-16le")
}

export function binaryStringToBase64(bs: BinaryString): string {
	return binaryStringToBuffer(bs).toString("base64")
}

export function binaryStringToSummary(bs: BinaryString): string {
	return binaryStringToBase64(bs).substring(0, 4) + "..."
}

// A digest is a hash used as a compressed representation of data, suitable for
// equality testing.
// The equality test achieved by comparing digests is probalistic -- if two data instances are equal, they will certainly have equal digests. However when digests compare equal, original data might turn out to be different with a vanishingly small probability.
export let digestAlgorithm = "md5"
export let digestLength = 16
export let digestTiming = 0
export function digestSlow(o: any): BinaryString {
	let time = performance.now()

	// todo: restructure object-hash to store options, not construct and apply every time
	let options = { encoding: "buffer" }
	// let options = { encoding: "buffer", respectFunctionProperties: false, respectType: false }
	// let repr = JSON.stringify(o)
	let repr = objectHash(o, { ...options, algorithm: "passthrough" })
	let buf = objectHash(repr, { ...options, algorithm: digestAlgorithm })

	digestTiming += performance.now() - time
	// let buf = objectHash(o, { algorithm: digestAlgorithm, encoding: "buffer" })
	// write(o)
	// write(repr)
	// write()
	// write(JSON.stringify(o))
	// write()
	return bufferToBinaryString(buf)
	// also consider xxHash since I don't need cryptographic resilience, merely
	// very very good uniformity
}

// Value is serialized with JSON.stringify() to obtain a byte sequence to hash.
// As a consequence `digest({a:1,b:2}) !== digest({b:2,a:1})` and
// `digest([undefined]) === digest([null])`.
export function digest(o: any): BinaryString {
	let time = performance.now()

	let repr = JSON.stringify(o)
	let buf = createHash(digestAlgorithm).update(repr).digest()
	let bs = bufferToBinaryString(buf)

	digestTiming += performance.now() - time

	// write(repr)
	// write()

	return bs
}

// My Bun output for `require('crypto').getHashes().join(", ")`:
// md4, md5, ripemd160, sha1, sha224, sha256, sha384, sha512, sha512-224,
// sha512-256, sha3-224, sha3-256, sha3-384, sha3-512

// Digests have high entropy, so it is admissible to combine them by XORing.
// This might even cryptographically safe if the attacker only controls data
// before digestion and not the immediate digests put into XOR.
export function combineDigests(_digests: Digest[]): Digest {
	// XOR is order-insensitive and also produces 0 when two identical Digests are provided. No good.
	todo()

	// if (digests.length === 0) error("expected at least 1 element")
	// if (digests.length === 1) return digests[0]

	// // Copy `digestLength` bytes of 0th element, then XOR remaining elements
	// // against the accumulator.
	// let buf = Buffer.allocUnsafe(digestLength)
	// binaryStringToBuffer(digests[0]).copy(buf, 0, digestLength)
	// for (let x of view(digests, 1)) {
	// 	let xb = binaryStringToBuffer(x)
	// 	for (let i = 0; i < digestLength; ++i)
	// 		buf[i] ^= xb[i]
	// }

	// return bufferToBinaryString(buf)
}

// Query names and CAS types are pre-declared in constructor parameter.
// todo: persist cache and cas to disk. Requires including compiler code into Digest
// todo: CAS gc
export class QueryCache {
	// Essentially a memoization cache for pure functions. Deviates from usual
	// memoization in that instead of storing a complete copy of a previous
	// argument list, it stores a long digest and uses it as a proxy when
	// comparing cache keys against argument lists in new invocations.
	// Different argument lists may have the same digest, meaning the comparison
	// is probabilistic, but above 128 bits the chance is vanishingly small. Does
	// not consider resistance to cryptographic attacks.
	//
	// Return values of `getOrCompute*` methods are shared between invocations
	// and shall not be mutated.
	// Does not protect against a reentrant call with same args as an already
	// active call.
	// todo: cache exceptions
	// First key is queryName, second key is args Digest.
	private cache: ObjectMap<ObjectMap<any>> = Object.create(null)

	// Content-addressed storage. First key is some label, then Digest.
	// Use this to get a pure reference to some bulky data you don't want to hash
	// every time it's used as a query argument. Also acts as a "hash cons".
	private cas: ObjectMap<ObjectMap<any>> = Object.create(null)

	// `cache` does not assume a particular invalidation strategy. Any entry can
	// be removed -- when user makes a query with args, the pure query function
	// will rerun and reproduce the deleted value and store it in cache.
	//
	// The following paragraph is aspirational in intent and unimplemented.
	// CAS is garbage-collected. GC takes as roots all values in `cache`. For
	// each live value in `cache` or `cas`, it deeply scans its elements or
	// attributes for CAS digests and adds them to live list for transitive
	// scanning.

	constructor(
		queryNames: string[],
		casNames: string[],
	) {
		for (let query of queryNames) this.cache[query] = Object.create(null)
		for (let casName of casNames) this.cas[casName] = Object.create(null)
	}

	getOrCompute<A>(query: string, args: any[],
		f: (qc: QueryCache, ..._: any[]) => A): A {
		return this.getOrComputeKnownDigest(query, args, digest(args), f)
	}

	// Use this if your query argument is already a digest.
	// Care must be taken to ensure `d` really captures all dependencies
	// of `args`.
	// E. g. collapsing ['HASHHERE'] to 'HASHHERE' is acceptable as long as all
	// invocations of this method for a given query name use the same convention.
	// This collapse is erroneous if I ever merge caches for different query names
	// into one hashmap.
	getOrComputeKnownDigest<A, Ts extends any[]>(query: string, args: Ts, d: Digest,
		f: (qc: QueryCache, ..._: Ts) => A): A {
		// todo: time some queries with and without caching to estimate hashing
		// cost. like in
		// https://github.com/XyraSinclair/memotuple/blob/main/DESIGN.md#5-smart-metering

		// write(`> ${query}(${join(args)})`)
		let row = mapGet(this.cache, query)
		let key = d
		if (!Object.hasOwn(row, key))
			return row[key] = f(this, ...args)

		let value = row[key]
		write(`cache hit: ${query} ${binaryStringToSummary(key)}`)
		return value
	}

	casAdd(type: string, o: any, label?: string): Digest {
		let d = digest(o)
		if (label !== undefined)
			d = `${d}-${label}`

		// If an entry is already present at this key, keep its old value since
		// it is equal to `o` (very very probably). We don't even bother comparing
		// old and new value like hash cons does.
		mapInsertIfNotPresentP(mapGet(this.cas, type), d, () => {
			// console.log(`Adding to (${type}) CAS:`, JSON.stringify(o))
			return o
		})
		return d
	}

	casGet(type: string, d: Digest): any {
		return mapGet(mapGet(this.cas, type), d)
	}

	private gc(): void {
		todo()
	}
}

export function getFile(qc: QueryCache, fileDigest: Digest
	): { path: string, text: string } {
	return qc.casGet("file", fileDigest)
}