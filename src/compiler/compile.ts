import { basename, join } from 'node:path'

import { any, type ArrayMap, assert, assertDefined, chain, error, GeneratorFunction, map, mapGet, mapInsert, mapKeys, mapNew, mapSet, nextLast, nonExhaustiveMatch, type ObjectMap, type ObjectSet, prettyPrint, range, setContains, setProjectFromMap, setSet, toString, unexpectedMatch, unSingleton, write } from './util.ts'

import { toposort } from './algorithms.ts'
import { codegen, rootCodegen } from './codegen.ts'
import { Network } from './flow.ts'
import { Huk, normalizationCount, RootTyck, type TyckResult } from './huk.ts'
import { foldDirectory } from './node-util.ts'
import { type Digest, digestAlgorithm, digestTiming, getFile, QueryCache } from './query-cache.ts'
import { InstrTag, parse, type Span, type Toplevel, ToplevelTag } from './syntax.ts'

export class CompileError extends Error {
	constructor(public span: Span, public log: string = "", message?: string,
		options?: ErrorOptions) {
		super(message, options)
	}
}

export type OsFile = { path: string, text: string }

export type PackageSource = { name: string, rootMod: Module }
export type Module = { path: string, entries: ObjectMap<ModuleEntry> }
export type ModuleEntry =
	| { tag: "file", path: string, text: string }
	| { tag: "module", path: string, mod: Module }

export async function readPackageSourceFromFs(rootPath: string): Promise<PackageSource> {
	let name = basename(rootPath)
	let rootMod = await foldDirectory<Module>(rootPath, (dirPath, files, directories) => {
		let files1: Iterable<[string, ModuleEntry]> = map(files, ([path, name, text]) => [name, {
			tag: "file",
			path,
			text
		}])
		let directories1: Iterable<[string, ModuleEntry]> = map(directories, ([path, name, mod]) => [name, {
			tag: "module",
			path,
			mod
		}])
		return { path: dirPath, entries: Object.fromEntries(chain(files1, directories1)) }
	})
	return { name, rootMod }
}

export function resolveModPath(
		packageNameToPath: ObjectMap<string>, pkgName: string, subPath: string
): string {
	return join(mapGet(packageNameToPath, pkgName), subPath)
}

export class ItemCtx {
	// reference to item itself is additionally stored in each component
	// because pointer jumping
	tyck: Huk

	constructor(
		private compiler: Compiler,
		private rootTyck: RootTyck,
		public network: Network,
		private item: Toplevel,
		public d: Digest<Toplevel>) {
		this.tyck = new Huk(compiler.qc, compiler, this, rootTyck, item, d)
	}

	// jit compile and close the code with a _fixtures_ object
	private jitCompile(code: string): any {
		try {
		code = `"use strict";\n` + code
		return nextLast(new GeneratorFunction("_fixtures_", code)(this.rootTyck.fixtures))
		} catch (e) {
			let log = `Env: ${prettyPrint(this.rootTyck.fixtures)}\n` +
				`Obj: ${code}`
			throw new CompileError(this.item.span, log, undefined, { cause: e })
		}
	}

	// only used for fixture dependencies
	ensureFixtureDependencies(): TyckResult {
		let tyckResult = this.tyck.tyck()
		for (let symbol of tyckResult.symbolicDependencies)
			this.compiler.itemCtxOfSymbol(symbol).addFixtures()
		return tyckResult
	}

	addFixtures_(resolve: (_: null) => void): null {
		// Resolve early to allow recursive functions
		// note: if it were to resolve with undefined,
		// the network would recompute indefinetely, so we use a null singleton
		resolve(null)
		let tyckResult = this.ensureFixtureDependencies()

		let cgs = codegen(this.compiler.qc,
			setProjectFromMap(this.rootTyck.globals), tyckResult.methodSymbolAt,
			this.d)
		for (let cgSymbol in cgs)
			mapSet(this.rootTyck.fixtures, cgSymbol, this.jitCompile(cgs[cgSymbol]))
		return null
	}

	addFixtures(): void {
		this.network.memoizeWithResolver(
			"add-fixtures", [], this.addFixtures_.bind(this))
	}
}

export class Compiler {
private logs: string[] = []
private tyck: RootTyck = new RootTyck()
public qc: QueryCache
private pathToFileDigest: ObjectMap<Digest<OsFile>> = mapNew()
private pathToModuleFileDs: ObjectMap<Digest<OsFile>[]> = mapNew()
private packageNameToPath: ObjectMap<string> = mapNew()

// key is itemid
itemCtxOfItemId: ArrayMap<ItemCtx> = []
// symbol is a global name after mangling
symbolToItemId: ObjectMap<number> = mapNew()

constructor(
	private src: PackageSource,
	private logging: boolean) {
		function go(m: Module,
			pathToFileDigest: ObjectMap<Digest<OsFile>>,
			pathToModuleFileDs: ObjectMap<Digest<OsFile>[]>,
			insertFile: (entry: OsFile) => Digest<OsFile>,
): void {
			let moduleFileDs: Digest<OsFile>[] = []
			for (let entry of Object.values(m.entries)) {
				if (entry.tag === "module")
					go(entry.mod, pathToFileDigest, pathToModuleFileDs, insertFile)
				if (entry.tag !== "file") unexpectedMatch(entry.tag)

				// File digest depends on path as file analysis is dependent on its path
				// since it defines what names are available and is used in error messages
				let fileD = insertFile({ path: entry.path, text: entry.text })
				mapInsert(pathToFileDigest, entry.path, fileD)
				moduleFileDs.push(fileD)
			}
			mapInsert(pathToModuleFileDs, m.path, moduleFileDs)
		}

		this.qc = new QueryCache([
				"preparse",
				"resolve-imports",
				"parse-from",
				"parse",
				"assert-infix-import-acyclicity",
				"get-toplevel-symbols",
				"get-module-exported-symbols",
				// "codegen",
			],
			[
				"file",
				"item"
			],
		)

		let insertFile = (entry: OsFile) =>
			this.qc.casAdd("file", entry, entry.path)
		go(src.rootMod, this.pathToFileDigest, this.pathToModuleFileDs, insertFile)

		mapInsert(this.packageNameToPath, src.name, src.rootMod.path)
	}

static makeItemNetwork(): Network {
	return new Network([
		"tyck-item",
		"add-fixtures",
	])
}

itemCtxOfSymbol(symbol: string): ItemCtx {
	let id = mapGet(this.symbolToItemId, symbol)
	return this.itemCtxOfItemId[id]
}

log(...xs: any[]): void {
	if (!this.logging) return
	write(...xs)
	for (let x of xs) this.logs.push(toString(x), " ")
	this.logs.push("\n\n")
}

private reportError(e: CompileError): void {
	if (this.logging) write(e.log)

	let { path, text } = getFile(this.qc, e.span.fileD)
	let offset = e.span.offset

	let tabsize = 2
	let tab = ' '.repeat(tabsize)

	let lineNumber = 1
	for (let i of range(offset)) if (text[i] === "\n") lineNumber++
	let lineNumberString = lineNumber + " | "

	// line begins after either line feed or -1
	let lineStart = text.lastIndexOf("\n", offset) + 1
	let lineEnd = text.indexOf("\n", offset)
	if (lineEnd === -1) lineEnd = text.length

	let unformattedLine = text.substring(lineStart, lineEnd)
	let formattedLine = unformattedLine.replaceAll('\t', tab)
	formattedLine = `\n${lineNumberString}${formattedLine}`

	// Count characters in line prefix. Tabs count for `tabsize` characters
	let charOffset = offset - lineStart
	let cellOffset = 0
	for (let x of unformattedLine.substring(0, charOffset))
		cellOffset += x === '\t' ? tabsize : 1
	let underLinePrefix = ' '.repeat(lineNumberString.length + cellOffset)
	let fileCrumb = path
	let underline = `${underLinePrefix}^ (in '${fileCrumb}')`

	write(`${formattedLine}
${underline}
CompileError: ${e.message}
Caused by:\n`)
}

compile(): string {
	try {
		let items: Toplevel[] = []

		// todo: make typechecking and codegen pure and independent of processing
		// order. In final target code concatenation order matters for let
		// definitions because they execute top down.
		let fileDs = Object.entries(this.pathToFileDigest)
		fileDs.sort((x, y) => x[0] < y[0] ? -1 : 1)
		// todo: nested modules
		for (let [_path, file] of fileDs) {
			let [toplevels, _hereInfixExports] =
				parse(this.qc, file, this.packageNameToPath, this.pathToFileDigest)
			items.push(...toplevels.map(x=>this.qc.casGet<Toplevel>("item", x)))
		}

		for (let item of items) {
			let itemD = this.qc.casAdd("item", item)
			let itemCtx = new ItemCtx(
				this, this.tyck, Compiler.makeItemNetwork(), item, itemD)
			for (let symbol of getToplevelSymbols(this.qc, itemD))
				mapInsert(this.symbolToItemId, symbol, this.itemCtxOfItemId.length)
			this.itemCtxOfItemId.push(itemCtx)
		}

		// todo: use return value
		// todo: nested modules
		getModuleExportedSymbols(this.qc, this.src.rootMod.path, fileDs.map(x=>x[1]), this.packageNameToPath, this.pathToFileDigest)

		// Typecheck all
		// Map keyed with identity is fine here, this code will be gone when
		// `ItemCtx` class is eradicated
		let tyckResults = new Map<ItemCtx, TyckResult>()
		for (let itemCtx of this.itemCtxOfItemId) {
			tyckResults.set(itemCtx, itemCtx.tyck.tyck())
		}

		// Generate code for all
		let cgss: ObjectMap<string>[] = []
		let ctxEdges = (ctx: ItemCtx) =>
			assertDefined(tyckResults.get(ctx)).symbolicDependencies
				.map(symbol=>mapGet(this.symbolToItemId, symbol))
		for (let itemCtx of toposort(this.itemCtxOfItemId, ctxEdges)) {
			let tyckResult = assertDefined(tyckResults.get(itemCtx))
			if (!tyckResult.success) continue

			let cgs = codegen(this.qc,
				setProjectFromMap(this.tyck.globals), tyckResult.methodSymbolAt,
				itemCtx.d)
			cgss.push(cgs)
		}

		this.log(`normalizations count: ` + normalizationCount)
		this.log(`${digestAlgorithm} hashing time:`, digestTiming, `ms`)
		return rootCodegen(cgss)
	} catch (e) {
		if (!(e instanceof CompileError)) throw e
		this.reportError(e)
		if (e.cause !== undefined) throw e.cause
		else throw e
	}
}
}

// Symbols introduced by an item
function getToplevelSymbols0(qc: QueryCache, itemD: Digest<Toplevel>
): string[] {
	let item: Toplevel = qc.casGet("item", itemD)
	switch (item.tag) {
	case ToplevelTag.axiom:
		return [item.name]
	case ToplevelTag.cls: {
		let symbol = item.name
		let symbols = [symbol, symbol+"ᐅelim"]
		for (let cons of item.conss)
			symbols.push(symbol+"ᐅ"+cons.name)
		return symbols
	}
	case ToplevelTag._let:
		return [item.name]
	case ToplevelTag.fun: {
		if (!item.isMethod)
			return [item.name]
		assert(item.bs.length >= 1, "methods shall have at least one parameter")

		let annotation = item.bs[0].type.arena
		let className: string
		switch (annotation[0].tag) {
			case InstrTag.use:
				className = annotation[0].name
				break
			case InstrTag.app:
				assert(annotation[1].tag===InstrTag.use,
					"1st parameter of a method shall be a class")
				className = any(annotation[1]).name
				break
			default:
				error("1st parameter of a method shall be a class")
		}
		return [className + "ᐅ" + item.name]
	}
	case ToplevelTag.typeexpr:
		error("type expression cannot have toplevel symbols")
		break // to please the linter
	case ToplevelTag.infixdecl:
		return []
	default:
		nonExhaustiveMatch(item satisfies never)
	}
}

export function getToplevelSymbols(qc: QueryCache, itemD: Digest<Toplevel>
): string[] {
	// Digest already available. Collapse ['hash'] to 'hash' and skip secondary rehashing.
	return qc.getOrComputeKnownDigest("get-toplevel-symbols", [itemD], itemD, getToplevelSymbols0)
}

export function getToplevelSymbol(qc: QueryCache, itemD: Digest<Toplevel>
): string {
	return unSingleton(getToplevelSymbols(qc, itemD))
}

function getModuleExportedSymbols0(
	qc: QueryCache, modulePath: string, moduleFileDs: Digest<File>[],
	packageNameToPath: ObjectMap<string>,
	pathToFileDigest: ObjectMap<Digest<File>>
): string[] {
	let symbols: ObjectSet = mapNew()

	for (let mfD of moduleFileDs) {
		let [ts, _infixExports] =
			parse(qc, mfD, packageNameToPath, pathToFileDigest)
		for (let t of ts)
			for (let s of getToplevelSymbols(qc, t))
				// We index into the set twice: once to check presence and another to add key if not present. Even JS set cannot fuse these into one.
				if (setContains(symbols, s))
					error(`Symbol "${s}" already declared in "${modulePath}`)
				else
					setSet(symbols, s)
	}

	return mapKeys(symbols)
}

export function getModuleExportedSymbols(
	qc: QueryCache, modulePath: string, moduleFileDs: Digest<File>[],
	packageNameToPath: ObjectMap<string>,
	pathToFileDigest: ObjectMap<Digest<File>>
): string[] {
	return qc.getOrCompute("get-module-exported-symbols", [modulePath,moduleFileDs, packageNameToPath, pathToFileDigest], getModuleExportedSymbols0)
}