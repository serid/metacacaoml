import { any, assertDefined, assertNonNull, flatMap, join, last, mapEntries, mapGet, mapInsert, mapNew, nonExhaustiveMatch, setContains, unexpectedMatch, unSingleton, type ObjectMap, type ObjectSet } from './util.ts'

import { CompileError, getToplevelSymbol, type SymbolToItemDigest } from './compile.ts'
import { tyck } from './huk.ts'
import type { Digest, QueryCache } from './query-cache.ts'
import { InstrTag, mkSpan, ToplevelTag, type Instr, type Toplevel } from './syntax.ts'

export function mangle(path: string): string {
	// hazard: unicode!!
	// characters found using shapecatcher.com
	path = path.replaceAll("/", "ᐅ")
	path = path.replaceAll("-", "ᜭ")
	if (["let"].includes(path)) path = `Ξ${path}`
	return path
}

export class ItemCodegen {
private item: Toplevel

private k: number = 0 // points one past the current instruction
private nextVar: number = 0
// a stack of stringbuilders. each nested lambda has its own slot in stack
// this is needed to return lambda code in bulk
private code: string[][] = [[]]

constructor(
	private qc: QueryCache,
	private globalSymbols: ObjectSet,
	private insLocationToMethodName: ObjectMap<string>,
	private itemD: Digest<Toplevel>
) {
	this.item = this.qc.casGet("item", this.itemD)
}

private arena(): Instr[] {
	return any(this.item).arena
}

private ins(): Instr {
	return this.arena()[Math.max(this.k-1, 0)]
}

private nextIns(): Instr {
	return this.arena()[this.k]
}

private stepIns(): Instr {
	return this.arena()[this.k++]
}

private alloc(): string {
	return `_${this.nextVar++}`
}

private unshiftCode(): string {
	let out = unSingleton(this.code).join("")
	this.code = [[]]
	return out
}

private pushCode(s: string): void {
	last(this.code).push(s)
}

private emitSsa(e: string): string {
	let ix = this.alloc()
	this.pushCode(`  const ${ix} = ${e}\n`)
	return ix
}

private emitYieldStar(what: string): string {
	let yieldReturnVar = this.alloc()
	this.pushCode(`  let ${yieldReturnVar}; while (!(${yieldReturnVar} = ${what}.next()).done) { yield ${yieldReturnVar}.value }` +
		` ${yieldReturnVar} = ${yieldReturnVar}.value;\n`
	)
	return yieldReturnVar
}

private _expr(): string {
	try {
	let insLocation = this.k
	let ins = this.stepIns()
	switch (ins.tag) {
	case InstrTag.strlit:
		return `"${ins.data}"`
	case InstrTag.native:
		return ins.code
	case InstrTag.int:
		return `${ins.data}`
	case InstrTag.use: {
		let name = ins.name
		return setContains(this.globalSymbols, name) ?
			`_fixtures_.${name}` : name
	}
	case InstrTag.array: {
		let ixs: string[] = []
		while (this.nextIns().tag!==InstrTag.endarray)
			ixs.push(this._expr())
		this.k++
		return this.emitSsa(`[${join(ixs)}]`)
	}
	case InstrTag.app: {
		let ixs: string[] = []
		// generate strict arguments
		while (this.nextIns().tag !== InstrTag.endapp)
			ixs.push(this._expr())
		this.k++

		// For methods, fetch full name produced by tyck, otherwise the fun is first expression
		let fun = ins.metName !== null ?
			`_fixtures_.${mapGet(this.insLocationToMethodName, insLocation)}` :
			ixs.shift()

		let genIx = this.emitSsa(`${fun}(${ixs.join(", ")});\n`)
		return this.emitYieldStar(genIx)
	}
	case InstrTag.lam: {
		// Push a new lambda level, then collect into one snippet for return
		this.code.push([`function*(${join(ins.ps)}) {\n`])
		let retIx = this._expr()
		this.pushCode(`  return ${retIx}\n  }`)
		return assertDefined(this.code.pop()).join("")
	}

	// types

	case InstrTag.any:
		return `{tag:"any"}`
	case InstrTag.arrow: {
		let domain: string[] = []
		while (this.nextIns().tag !== InstrTag.endarrow)
			domain.push(this._expr())
		this.k++
		let codomain = this._expr()
		return `{tag:"arrow", domain:[${join(domain)}], codomain:${codomain}}`
	}
	case InstrTag.endapp:
	case InstrTag.endarrow:
	case InstrTag.endarray:
		unexpectedMatch(ins)
	default:
		nonExhaustiveMatch(ins satisfies never)
	}
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(mkSpan(this.item, this.ins().span), undefined, undefined, { cause: e })
	}
}

private expr(): string {
	let x = this._expr()
	// if (x.includes("function*"))
		// write(`expr: ${x}\n`)
	return x
}

// maps symbol to code. Code is a sequence of statements that fit as generator
// function body. Put them into a function* (new GeneratorFunction(code)).
codegen(): ObjectMap<string> {
	try {
	let item = this.item
	let toplevels: ObjectMap<string> = mapNew()

	switch (item.tag) {
	case ToplevelTag.cls: {
		let elimCode = []
		let ps = join(item.conss.map(x=>x.name))
		elimCode.push(`return (function*(self, ${ps}) {\n  switch (self.tag) {\n`)
		for (let c of item.conss) {
			let ps = c.fields.map(x=>x.name)
			let bs = join(ps)
			this.pushCode(
				`return (function*(${bs}) {
	return {tag: Symbol.for("${c.name}"), ${bs}}\n})\n`)
			let as = join(ps.map(x=>`self.${x}`))
			//todo: eliminate yield*
			elimCode.push(
				`  case Symbol.for("${c.name}"): return yield* ${c.name}(${as});\n`)
			mapInsert(toplevels, `${item.name}ᐅ${c.name}`, this.unshiftCode())
		}
		elimCode.push(
			`  default: throw new Error("nonexhaustive: "` +
			` + self.tag.description)\n` +
			`}\n})\n`)
		mapInsert(toplevels, `${item.name}ᐅelim`, elimCode.join(""))
		break
	}
	case ToplevelTag._let: {
		let retIx = this.expr()
		this.pushCode(`  return ${retIx}\n`)
		mapInsert(toplevels, item.name, this.unshiftCode())
		break
	}
	case ToplevelTag.fun: {
		let bs = item.bs.map(x=>x.name)
		this.pushCode(`return (function*(${join(bs)}) {\n`)
		let retIx2 = this.expr()

		this.pushCode(`  return ${retIx2}\n})`)
		mapInsert(toplevels, getToplevelSymbol(this.qc, this.itemD), this.unshiftCode())
		break
	}
	case ToplevelTag.typeexpr: {
		let retIx = this.expr()
		this.pushCode(`  return ${retIx}\n`)
		mapInsert(toplevels, "_", this.unshiftCode())
		break
	}
	case ToplevelTag.infixdecl:
	case ToplevelTag.axiom:
		break
	default:
		nonExhaustiveMatch(item satisfies never)
	}
	return toplevels
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(this.item.span, undefined, undefined, { cause: e })
	}
}
}

function codegen0(qc: QueryCache, globalSymbols: ObjectSet,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): ObjectMap<string> {
	let tyckResult = assertNonNull(tyck(qc, symbolToItemDigestD, itemD))
	return new ItemCodegen(qc, globalSymbols, tyckResult.methodSymbolAt, itemD).codegen()
}

// todo: review if these parameters need to be replaced with something more
// concise
export function codegen(qc: QueryCache, globalSymbols: ObjectSet,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): ObjectMap<string> {
	// Nobody ever codegens an item twice, don't cache it
	return codegen0(qc, globalSymbols, symbolToItemDigestD, itemD)
	// return qc.getOrCompute("codegen", [globalSymbols, insLocationToMethodName, item], codegen0)
}

export function rootCodegen(cgss: ObjectMap<string>[]): string {
	let code: string[] = [
		`"use strict";
function _nextLast_(g) {
	let r = g.next()
	if (!r.done) throw new Error("expected generator with 1 element")
	return r.value
}
const _fixtures_ = Object.create(null)\n`
	]

	let toplevels = flatMap(cgss, cgs => mapEntries(cgs)).flatMap(
		([symbol, code]) => ["_fixtures_.", symbol, " = _nextLast_(function*() {\n",
			code, "}())\n"])
	code.push(...toplevels)
	code.push(`_nextLast_(_fixtures_.main())`)
	return code.join("")
}