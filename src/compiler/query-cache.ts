import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { fail } from 'node:assert/strict'
import type { OsFile } from './compile.ts'
import { assertDeepNotEq, filterMap, joinS, Lazy, map, mapEntries, mapGet, mapGetOrUndefined, mapInsert, mapInsertIfNotPresentP, mapNew, mapRemove, mapSet, mapSize, mapValues, todo, toString, unexpectedMatch, type ObjectMap } from './util.ts'

export type BinaryString = string
// todo: newtype
export type Digest<_A> = BinaryString
export function bufferToBinaryString(buf: Buffer): BinaryString {
	// Most JS engines store strings in UTF-16. To pack bytes into string,
	// pretend the bytes are UTF-16 text. Buffer::toString admits any byte
	// sequence as a utf-16 string, even if it has unpaired surrogate code units.
	// Conversely, encoding "binary" is actually "latin1". It matches every byte
	// to its unicodepoint, so at least 2 bytes. believe it or not.
	return buf.toString("utf-16le")
}
export function binaryStringToBuffer(bs: BinaryString): Buffer {
	return Buffer.from(bs, "utf-16le")
}

export function binaryStringToBase64(bs: BinaryString): string {
	return binaryStringToBuffer(bs).toString("base64")
}

export function binaryStringToSummary(bs: BinaryString): string {
	return `${binaryStringToBase64(bs).substring(0, 4)}...`
}

// A digest is a hash used as a compressed representation of data, suitable for
// equality testing.
// The equality test achieved by comparing digests is probalistic -- if two data instances are equal, they will certainly have equal digests. However when digests compare equal, original data might turn out to be different with a vanishingly small probability.
// A value of Digest type is a JS string composed of a required "hash" part and an optional "label" part. "label" part, if present is appended after "hash" part and separated with a dash character.
// 1. The "hash" part is obtained by calling `buf.toString("utf-16le")` on a buffer `buf` that contains first 16 bytes of the hash. Hash bytes are computed with `digestAlgorithm` algorithm from data that the digest represents.
// 2. The label is intended to indicate some human-readable property of digested data. The label of two digests should preferably be the same when hashes are the same. A good example of a label is file name appended to hash of a file in filesystem, but only if file name (file path) influences the hash as well.
export const digestAlgorithm = "md5"
export const digestLength = 16
export let digestTiming = 0
// Value is serialized with JSON.stringify() to obtain a byte sequence to hash.
// As a consequence `digest({a:1,b:2}) !== digest({b:2,a:1})` and
// `digest([undefined]) === digest([null])`.
//
// Optional `sort` string, if provided, is included into hashing stream.
// `sort` can be used for semantically tagging the argument to make different
// digests even if their JS value is same. Useful with `combineDigestsUnsafe`
// as it requires all argument digests to differ.
export function digest(o: any, sort?: string): BinaryString {
	let time = performance.now()

	let repr = JSON.stringify(o)
	let hash = createHash(digestAlgorithm)
	if (sort !== undefined) hash.update(sort)
	let buf = hash.update(repr).digest()
	let bs = bufferToBinaryString(buf)

	digestTiming += performance.now() - time

	// write(repr)
	// write()

	return bs
	// consider xxHash since I don't need cryptographic resilience, merely
	// very very good uniformity
}

// Sometimes in QueryCache we will want to compare JS objects for equality.
// Deeply comparing JS objects for equality is in places different from
// comparing their digests. And digests are completely defined by their
// serialized repr, so here goes.
export function eq<A>(x: A, y: A): boolean {
	return JSON.stringify(x) === JSON.stringify(y)
}

// My Bun output for `require('crypto').getHashes().join(", ")`:
// md4, md5, ripemd160, sha1, sha224, sha256, sha384, sha512, sha512-224,
// sha512-256, sha3-224, sha3-256, sha3-384, sha3-512

// Digests have high entropy, so it is admissible to combine them by XORing.
// XOR is order-insensitive and also produces 0 when two identical digests
// are provided.
//
// Only safe to use when all digests in `digests` come from different sorts
// whose sets of JS values don't intersect as interpreted by `digest`.
export function combineDigestsUnsafe(digests: Digest<any>[]): Digest<any> {
	if (digests.length === 0) fail("expected at least 1 element")
	if (digests.length === 1) return digests[0]

	// Copy `digestLength` bytes of 0th element, then XOR remaining elements
	// against the accumulator.
	let buf0 = binaryStringToBuffer(digests[0])
	if (buf0.length < digestLength) fail("digest shorter than expected")
	let buf = Buffer.allocUnsafe(digestLength)
	buf0.copy(buf, 0, 0, digestLength)
	for (let i = 1; i < digests.length; i++) {
		let xb = binaryStringToBuffer(digests[i])
		if (xb.length < digestLength) fail("digest shorter than expected")
		for (let j = 0; j < digestLength; ++j)
			buf[j] ^= xb[j]
	}

	return bufferToBinaryString(buf)
}

enum CacheEntryTag {
	InProgress,
	Return,
	Exception,
}
type CacheEntry =
| { tag: CacheEntryTag.InProgress, args: any[], invocationId: number }
| { tag: CacheEntryTag.Return, value: any }
| { tag: CacheEntryTag.Exception, value: any }
type CacheRow = {
	reqCount: number,
	hitCount: number,
	map: ObjectMap<CacheEntry>,
}
export class QueryCycleError extends Error {
	// `QueryCache::cache` better not be mutated or lazy `cyclePath` will turn
	// out wrong.
	constructor(
			public offenderQuery: string,
			public offenderArgs: any [],
			public cyclePath: Lazy<QueryTraceEntry[]>,
			private messageT?: (_: string) => string,
			options?: ErrorOptions) {
		super(undefined, options)
		let message1 = `Infinite recursion detected in query execution`
		if (messageT)
			message1 = messageT(message1)
		this.message = message1
	}

	fillMessage(): void {
		let trace = joinS(map(this.cyclePath.get(), e =>
			`${e.queryName}(${toString(e.args)})`), " -> ")
		let message = `Infinite recursion detected in query execution: ${trace}`
		if (this.messageT !== undefined)
			message = this.messageT(message)
		this.message = message
	}
}
type QueryTraceEntry = {
	queryName: string,
	args: any[],
	invocationId: number,
}

function unwrapEntry(entry: CacheEntry): any {
	switch (entry.tag) {
		case CacheEntryTag.Return:
			return entry.value
		case CacheEntryTag.Exception:
			throw entry.value
		case CacheEntryTag.InProgress:
			// Unreachable: the hit path throws on InProgress, the miss path always
			// settles before returning. If this fires, the state machine is broken.
			unexpectedMatch(entry)
	}
}

export function unwrapQCE<A>(x: A | QueryCycleError): A {
	if (x instanceof QueryCycleError) throw x
	return x
}

// Query names and CAS sorts are pre-declared in constructor parameter.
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
	// First key is queryName
	// CacheRows are initialised once, but CacheEntries are replaced
	// during execution.
	private cache: ObjectMap<CacheRow> = mapNew()
	private invocationCounter: number = 0

	// Content-addressed storage. First key is some label, then Digest.
	// Use this to get a pure reference to some bulky data you don't want to hash
	// every time it's used as a query argument. Also acts as a "hash cons".
	private cas: ObjectMap<ObjectMap<any>> = mapNew()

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
		for (let query of queryNames)
			mapInsert(this.cache, query, { reqCount: 0, hitCount: 0, map: mapNew() })
		for (let casName of casNames)
			mapInsert(this.cas, casName, mapNew())
	}

	getOrCompute<A, Ts extends any[]>(query: string, args: Ts,
		f: (qc: QueryCache, ..._: Ts) => A): A | QueryCycleError {
		return this.getOrComputeKnownDigest(query, args, digest(args), f)
	}

	// Use this if query arguments are already digests.
	// SAFETY: all digests in `args` must be distinct. This is the case (modulo colisions) if they represent values of different sorts, e. g. digests
	// returned by `casAdd` with different `sort` arguments.
	getOrComputeWithDigestsUnsafe<A>(query: string, args: Digest<any>[],
		f: (qc: QueryCache, ..._: Digest<any>[]) => A): A | QueryCycleError {
		return this.getOrComputeKnownDigest(
			query, args, combineDigestsUnsafe(args), f)
	}

	// Care must be taken to ensure `argsD` really captures all dependencies
	// of `args`.
	// `QueryCache`'s position as a pure function executor, inserting itself in
	// control-flow around query execution allows it do detect infinite recursion
	// and report it by raising a `QueryCycleError`. Whether a query completes
	// with a QCE completion is dependent on the set of currently active queries.
	// This ambient information is not conditioned on query's arguments (key),
	// therefore a QCE completion is never cached.
	// It is possible to catch and recover from a `QueryCycleError`, for example
	// by diverting to a less recursive query that achieves the same goal. The
	// same principle applies: To maintain cache consistency, a query execution
	// query1(args...) must produce the same result regardless of whether it
	// proceeded peacefully or encountered (and recovered from) a QCE.
	getOrComputeKnownDigest<A, Ts extends any[]>(
			query: string,
			args: Ts,
			argsD: Digest<Ts>,
			f: (qc: QueryCache, ..._: Ts) => A
	): A | QueryCycleError {
		// todo: time some queries with and without caching to estimate hashing
		// cost. like in
		// https://github.com/XyraSinclair/memotuple/blob/main/DESIGN.md#5-smart-metering

		// write(`> ${query}(${join(args)})`)
		let row = mapGet(this.cache, query)
		let map = row.map
		let key = argsD
		row.reqCount++

		let hit: CacheEntry | undefined = mapGetOrUndefined(map, key)
		if (hit !== undefined) {
			if (hit.tag === CacheEntryTag.InProgress)
				return new QueryCycleError(query, args,
					new Lazy(() => this.getCyclicPath(query, args)))

			// On cache hit

			row.hitCount++
			// write(`cache hit: ${query} ${binaryStringToSummary(key)}`)
			return unwrapEntry(hit)
		}

		mapSet(map, key, {
			tag: CacheEntryTag.InProgress,
			args,
			invocationId: this.invocationCounter++
		})
		let entry: CacheEntry
		try {
			entry =
				{ tag: CacheEntryTag.Return, value: f(this, ...args) }
		} catch (e) {
			// Do not cache QueryCycleError as it is not a pure function of key,
			// clean up entry
			if (e instanceof QueryCycleError) {
				mapRemove(map, key)
				throw e
			}
			entry =
				{ tag: CacheEntryTag.Exception, value: e }
		}
		mapSet(map, key, entry)
		return unwrapEntry(entry)
	}

	casAdd<A>(sort: string, x: A, label?: string): Digest<A> {
		let xD = digest(x, sort)
		if (label !== undefined)
			xD = `${xD}-${label}`

		// If an entry is already present at this key, keep its old value since
		// it is equal to `x` (assuming absence of collision). We don't bother
		// comparing old and new value like hash cons does.
		mapInsertIfNotPresentP(mapGet(this.cas, sort), xD, () => {
			// console.log(`Adding to (${sort}) CAS:`, JSON.stringify(o))
			return x
		})
		return xD
	}

	casGet<A>(sort: string, xD: Digest<A>): A {
		return mapGet(mapGet(this.cas, sort), xD)
	}

	private gc(): void {
		todo()
	}

	// Slow. Returns list of currently active queries in order of invocation,
	// obtained by traversing the cache in search of InProgress entries.
	private getQueryTrace(): QueryTraceEntry[] {
		let a = mapEntries(this.cache).flatMap(([queryName, row]) =>
			filterMap(mapValues(row.map), x => x.tag === CacheEntryTag.InProgress
			? { queryName, args: x.args, invocationId: x.invocationId }
			: null).toArray()
		)
		return a.sort((x, y) => x.invocationId - y.invocationId)
	}

	// The assumption is that there is already an
	// active query `offenderQuery` with `offenderArgs`. Return all active
	// queries (with arguments) in its call graph.
	private getCyclicPath(offenderQuery: string, offenderArgs: any[]
	): QueryTraceEntry[] {
		let trace = this.getQueryTrace()
		let ix = trace.findLastIndex(e =>
			e.queryName === offenderQuery && eq(e.args, offenderArgs))
		assertDeepNotEq(ix, -1)
		trace.push(
			{ queryName: offenderQuery, args: offenderArgs, invocationId: -1 })
		return trace.slice(ix)
	}

	statistics(): string {
		let j = mapEntries(this.cache).map(([queryName, row]) =>
			`  ${queryName} => ${row.reqCount} | ${row.hitCount} | ${mapSize(row.map)}`);
		return `query name => query cache counts (requests | cache hits | saved entries):
${j.join("\n")}`
	}

	dump(): string {
		return JSON.stringify({cache:this.cache, cas:this.cas})
	}
}

export function getFile(qc: QueryCache, fileD: Digest<OsFile>): OsFile {
	return qc.casGet("file", fileD)
}