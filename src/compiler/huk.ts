import { any, assert, assertDefined, assertEq, assertL, Dexterity, error, every, exceptionCauses, filter, findUniqueIndex, first, flipHands, GeneratorFunction, join, map, mapInsert, mapKeys, mapNew, mapRemove, nextLast, nonExhaustiveMatch, prettyPrint, range, setProjectFromMap, unexpectedMatch, view, write, zip, type ObjectMap } from './util.ts'

import { codegen } from './codegen.ts'
import { CompileError, Compiler, getToplevelSymbol, getToplevelSymbols, ItemCtx } from './compile.ts'
import type { Digest, QueryCache } from './query-cache.ts'
import { InstrTag, mkSpan, showExpr, ToplevelTag, type Constructor, type Instr, type Span, type Toplevel, type TypeExpr } from './syntax.ts'

//! Implements typechecking using an algorithm from
//! https://arxiv.org/abs/1306.6032
//! simplified to omit higher-rank polymorphism

type Type =
	| { tag: "any" }
	| { tag: "use", name: string }
	| { tag: "euse", name: string }
	| { tag: "cons", fullName: string, args: Type[] }
	| { tag: "arrow", domain: Type[], codomain: Type }

type CtxItem =
	| { tag: "uni", name: string }
	| { tag: "var", name: string, ty: Type }
	| { tag: "evar", name: string }
	| { tag: "esolve", name: string, solution: Type }
	| { tag: "mark", id: number }

export type TyckResult = {
	success: boolean,
	methodSymbolAt: ObjectMap<string>,
	symbolicDependencies: string[],
}

export let normalizationCount: number = 0

function showType(ty: Type): string {
	if (ty===undefined||ty===null) return String(ty)
	switch (ty.tag) {
	case "any":
		return "any"
	case "use":
		return ty.name
	case "euse":
		return "?" + ty.name
	case "cons":
		return `${ty.fullName}(${ty.args.map(showType).join(" ")})`
	case "arrow":
		return `[${ty.domain.map(showType).join(" ")}]` + showType(ty.codomain)
	default:
		return prettyPrint(ty)
	}
}

const useType: Type = {tag: "cons", fullName: "Type", args: []}

function mkUse(name: string): Type {
	return {tag:"use",name}
}

function mkEUse(name: string): Type {
	return {tag:"euse",name}
}

function mkEVar(name: string): CtxItem {
	return {tag:"evar",name}
}

// The item typechecker, named after Yenisei
export class Huk {
private k: number = 0
private ctx: CtxItem[] = []

// log of typing judgements applied
private depth: number = 0
private log: string[] = []

// Codegen will be querying the methodname
private methodSymbolAt: ObjectMap<string> = mapNew()

// This item depends on these meml symbols to run
private symbolicDependencies: string[] = []

constructor(
	private qc: QueryCache,
	private compiler: Compiler,
	private itemCtx: ItemCtx,
	private root: RootTyck, // toplevel tycker
	private item: Toplevel,
	private	itemD: Digest<Toplevel>
) {}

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

private mkSpan(): Span {
	return mkSpan(this.item, this.ins().span)
}

// invent a name like hint but not present in "taken"
private static invent(hint: string, taken: string[]): string {
	while (taken.includes(hint)) {
		let [_, alpha, num] =
			hint.match(/(\D*)(\d*)/)!
		let numstr = num===""?"0":parseInt(num,10)+1
		hint = alpha + numstr
	}
	return hint
}

private showCtx(): string {
	let s = map(this.ctx, x => {
		switch (x.tag) {
		case "uni": return x.name
		case "var": return `${x.name}: ${showType(x.ty)}`
		case "evar": return `?${x.name}`
		case "esolve": return `?${x.name} = ${showType(x.solution)}`
		case "mark": return `m${x.id}`
		default: return prettyPrint(x)
		}
	})
	return join(s)
}

private pushTyping(s: string): void {
	this.log.push("  ".repeat(this.depth) + s)
}

private pushCtx(): void {
	this.pushTyping("\x1b[33m" + this.showCtx() + "\x1b[0m")
}

private enterTyping(s: string): void {
	this.pushTyping(s)
	this.depth++
}

private exitTyping(s: string): void {
	this.depth--
	this.pushTyping(s)
	this.pushCtx()
}

private addTyping(s: string): void {
	this.pushTyping(s)
	this.pushCtx()
}

// normalization by jit compilation
private normalize(tyExpr: TypeExpr): any {
	try {
	assertEq(tyExpr.tag, ToplevelTag.typeexpr)

	normalizationCount++

	// prepare environment (it will be passed in params)
	let env = mapNew()
	env._fixtures_ = this.root.fixtures
	for (let x of this.ctx) {
		if (x.tag === "uni")
			env[x.name] = mkUse(x.name)
	}
	let envv = Object.entries(env)
	let paramNames = envv.map(x=>x[0])
	let args = envv.map(x=>x[1])

	let tyExprD = this.qc.casAdd("item", tyExpr)
	let nakedCtx = new ItemCtx(
		this.compiler, this.root, Compiler.makeItemNetwork(), tyExpr, tyExprD)

	//kinda hacky idk
	nakedCtx.tyck.ctx = [...this.ctx]

	let tyckResult = nakedCtx.ensureFixtureDependencies()
	let cgs = codegen(this.qc, setProjectFromMap(this.root.globals),
		tyckResult.methodSymbolAt, tyExprD)
	assertEq(mapKeys(cgs), ["_"])
	let obj = `  "use strict";\n` + cgs._
	// write(`Normalization №${normalizationCount} Obj:\n${cgs._}\n`)

	try {
		let g = new GeneratorFunction(...paramNames, obj)(...args)
		let normalized = nextLast(g)
		return normalized
	} catch (e) {
		let log = `Env: ${prettyPrint(env)}\n` +
			`Obj: function*(${join(paramNames)}) {\n${obj}\n}`
		throw new CompileError(tyExpr.span, log, undefined, { cause: e })
	}
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(tyExpr.span, undefined, undefined, { cause: e })
	}
}

private getTakenEVarNames(): string[] {
	return [...map(filter(this.ctx, x=>
		x.tag === "evar" || x.tag === "esolve"),
		x=>any(x).name)]
}

private inventEVars(hint: string, howMany: number): string[] {
	let taken = this.getTakenEVarNames()
	let inventions = []
	for (let _ of range(howMany)) {
		let name = Huk.invent(hint, taken)
		taken.push(name)
		inventions.push(name)
	}
	return inventions
}

private inventEVarsFromHints(hints: string[]): string[] {
	let taken = this.getTakenEVarNames()
	let inventions = []
	for (let hint of hints) {
		let name = Huk.invent(hint, taken)
		taken.push(name)
		inventions.push(name)
	}
	return inventions
}

private allocEVar(hint: string): string {
	let name = Huk.invent(hint, this.getTakenEVarNames())
	this.ctx.push(mkEVar(name))
	return name
}

// Replace universal variables with existentials
private instantiate(vars: string[], ty: Type): Type {
	this.enterTyping(`|- inst(${prettyPrint(vars)}, ${showType(ty)})`)

	// generate fresh evar names
	let mapp = mapNew<string>()
	let inventions = this.inventEVarsFromHints(vars)
	for (let [uniName, evar] of zip(vars, inventions))
		mapp[uniName] = evar
	this.ctx.push(...inventions.map(mkEVar)/*.reverse()*/)

	let ty1 = Huk.instantiate0(mapp, ty)
	this.exitTyping(`-| inst(${prettyPrint(vars)}, ${showType(ty)}) -> ${showType(ty1)}`)
	return ty1
}

private static instantiate0(varMap: ObjectMap<string>, ty: Type): Type {
	switch (ty.tag) {
	case "cons":
		return {tag: "cons",
			fullName: ty.fullName,
			args: ty.args.map(this.instantiate0.bind(this, varMap))
		}
	case "arrow":
		return {tag: "arrow",
			domain: ty.domain.map(this.instantiate0.bind(this, varMap)),
			codomain: this.instantiate0(varMap, ty.codomain)
		}
	case "use": {
		let name = varMap[ty.name]
		if (name === undefined) return ty
		return mkEUse(name)
	}
	case "any":
	case "euse":
		return ty
	default:
		nonExhaustiveMatch(ty satisfies never)
	}
}

// bidir.pdf: [Г]A
private substitute(ty: Type): Type {
	//this.addTyping(`[${this.showCtx()}]${showType(ty)}`)
	switch (ty.tag) {
	case "any":
	case "use":
		return ty
	case "euse": {
		let ix = findUniqueIndex(this.ctx, x=>
			x.tag === "esolve" && x.name === ty.name)
		if (ix !== -1)
			return this.substitute(any(this.ctx[ix]).solution)

		// evar not solved, but is it even declared?
		ix = findUniqueIndex(this.ctx, x => x.tag === "evar" && x.name === ty.name)
		assert(ix !== -1, "evar not found") // invariant
		return ty
	}
	case "cons":
		return {tag: "cons",
			fullName: ty.fullName,
			args: ty.args.map(this.substitute.bind(this))
		}
	case "arrow":
		return {tag: "arrow",
			domain: ty.domain.map(this.substitute.bind(this)),
			codomain: this.substitute(ty.codomain)
		}
	default:
		nonExhaustiveMatch(ty satisfies never)
	}
}

// Known as "InstantiateL/InstantiateR" in paper
// Left, alpha <:= other
// or
// Right, other <=: alpha
//
// EVar solving is very sensitive to order in which evars occur in context.
// I still don't know what structure this order obeys and how Jana and Neel
// arrived at it, but it seems that making an arrow of evars allocates the evars
// in reverse order in context, see InstLArr
private instantiateEvar(direction: Dexterity, alpha: string, other: Type): void {
	switch (direction) {
	case Dexterity.Left:
		this.addTyping(`|- ?${alpha} <:= ${showType(other)}`); break
	case Dexterity.Right:
		this.addTyping(`|- ${showType(other)} <=: ?${alpha}`); break
	}
	assert(!this.ctx.some(
		x => x.tag === "esolve" && x.name === alpha),
		"evar already solved") // invariant

	let ix = findUniqueIndex(this.ctx,
		x => x.tag === "evar" && x.name === alpha)
	assert(ix !== -1, `evar ?${alpha} not found`) // invariant

	switch (other.tag) {
	case "euse": {
		// If other is also an evar use, then we're doing either
		// InstLSolve or InstLReach (or the R versions).
		// What these rules effectively do is find whichever evar is
		// further in context and solve it to firster evar.
		let ix2 = findUniqueIndex(this.ctx,
			x => x.tag === "evar" && x.name === other.name)
		assert(ix2 !== -1, `evar ?${other.name} not found`) // invariant

		if (ix < ix2)
			// Inst(L|R)Reach
			this.ctx[ix2] = {tag: "esolve", name: any(this.ctx[ix2]).name,
				solution: mkEUse(alpha)}
		else
			// Inst(L|R)Solve
			this.ctx[ix] = {tag: "esolve", name: alpha, solution: other}
		break
	}
	case "arrow": {
		// why is codomain first?
		// should domain elements be reversed too?
		let inventions = this.inventEVars("Y", other.domain.length + 1)

		let domainNames = [...inventions]
		let codomainName = assertDefined(domainNames.pop())

		let ctxSnippet = inventions.map(mkEVar)
		ctxSnippet.reverse()
		ctxSnippet.push({tag: "esolve", name: alpha, solution: {
			tag: "arrow",
			domain: domainNames.map(mkEUse),
			codomain: mkEUse(codomainName)
		}})
		this.ctx.splice(ix, 1, ...ctxSnippet)

		for (let [evar, param] of zip(domainNames, other.domain)) {
			// new information may have been generated by previous steps
			param = this.substitute(param)
			// note the contravariant twist for arrow domain
			this.instantiateEvar(flipHands(direction), evar, param)
		}
		let codomain = this.substitute(other.codomain)
		this.instantiateEvar(direction, codomainName, codomain)
		break
	}
	case "cons": {
		// designed based on the arrow case
		let argNames = this.inventEVars("K", other.args.length)

		let ctxSnippet = argNames.map(mkEVar)
		ctxSnippet.reverse()
		ctxSnippet.push({tag: "esolve", name: alpha, solution: {
			tag: "cons",
			fullName: other.fullName,
			args: argNames.map(mkEUse)
		}})
		this.ctx.splice(ix, 1, ...ctxSnippet)

		for (let [evar, arg] of zip(argNames, other.args)) {
			// new information may have been generated by previous steps
			arg = this.substitute(arg)
			this.instantiateEvar(direction, evar, arg)
		}
		break
	}
	default:
		this.ctx[ix] = {tag: "esolve", name: alpha, solution: other}
	}
}

private subtype_(ty1: Type, ty2: Type): void {
	if (ty1.tag === "euse" &&
		ty2.tag === "euse" &&
		ty1.name === ty2.name)
		return
	if (ty1.tag === "euse") {
		//todo: occurs check
		this.instantiateEvar(Dexterity.Left, ty1.name, ty2)
		return
	}
	if (ty2.tag === "euse") {
		//todo: occurs check
		this.instantiateEvar(Dexterity.Right, ty2.name, ty1)
		return
	}
	if (ty1.tag === "any" || ty2.tag === "any")
		return

	switch (ty1.tag) {
	case "use":
		assert(ty2.tag === "use" && ty1.name === ty2.name)
		break
	case "cons":
		if (ty2.tag !== "cons") error()
		assertEq(ty1.fullName, ty2.fullName)
		for (let [x, y] of zip(ty1.args, ty2.args)) {
			// new information may have been generated by previous steps
			x = this.substitute(x)
			y = this.substitute(y)
			this.subtype(x, y)
		}
		break
	case "arrow": {
		if (ty2.tag !== "arrow") error()
		assert(ty1.domain.length === ty2.domain.length)
		for (let [x, y] of zip(ty1.domain, ty2.domain)) {
			// new information may have been generated by previous steps
			x = this.substitute(x)
			y = this.substitute(y)
			this.subtype(y, x) // note the contravariant twist for arrow domain
		}
		let cd1 = this.substitute(ty1.codomain)
		let cd2 = this.substitute(ty2.codomain)
		this.subtype(cd1, cd2)
		break
	}
	default:
		nonExhaustiveMatch(ty1 satisfies never)
	}
}

private subtype(ty1: Type, ty2: Type): void {
	this.enterTyping(`|- ${showType(ty1)} <: ${showType(ty2)}`)
	this.subtype_(ty1, ty2)
	this.exitTyping(`-| ${showType(ty1)} <: ${showType(ty2)}`)
}

private subtypeUi(ty1: Type, ty2: Type): void {
	try {
		this.subtype(ty1, ty2)
	} catch (e) {
		assert(!(e instanceof CompileError))
		throw new CompileError(this.mkSpan(), this.log.join("\n"),
			`error: \`${showType(ty1)}' is not a subtype of \`${showType(ty2)}'`,
			{ cause: e })
	}
}

private ensureGlobalTyckedAndInstantiate(symbol: string, msg: string): Type {
	this.symbolicDependencies.push(symbol)

	let gb = this.root.globals[symbol]
	ensure: {
		// short circuit
		if (gb !== undefined) break ensure

		// try looking in global symbols, if present, request it to be compiled
		let itemCtx = this.compiler.itemCtxOfSymbol(symbol)
		assert(itemCtx !== undefined, msg)
		itemCtx.tyck.tyck()

		gb = this.root.globals[symbol]
		assert(gb !== undefined)
	}
	return this.instantiate(gb.gs, gb.ty)
}

// Shared algorithm body for lambda checking and synthesis
private lambdaCheckOrInfer(ty: Type, ps: string[]): void {
	if (ty.tag !== "arrow") error()
	assertEq(ty.domain.length, ps.length)

	// Introduce a marker to stack to clean up everything after it when
	// body tyck concludes.
	// ID is index of first instruction in lambda, though it could be anything as
	// long as each lambda gets a unique one within a function tyck.
	let id = this.k
	this.ctx.push({
		tag: "mark",
		id
	})

	for (let [p, pTy] of zip(ps, ty.domain)) {
		this.ctx.push({
			tag: "var",
			name: p,
			ty: pTy
		})
	}
	this.check(ty.codomain)

	// Remove from context the prepared marker and everything after it
	// including vars and body tyck remnants
	// Evars introduced for arrow remain
	let ix = this.ctx.findLastIndex(x =>
		x.tag === "mark" &&
		x.id === id)
	assert(ix >= 0) // invariant
	this.ctx.splice(ix, this.ctx.length - ix)
}

private infer_(): Type {
	let insLocation = this.k
	let ins = this.stepIns()
	switch (ins.tag) {
	case InstrTag.strlit:
		return {tag:"cons", fullName:"String", args:[]}
	case InstrTag.native:
		return {tag: "any"}
	case InstrTag.int:
		return {tag:"cons", fullName:"Int", args:[]}
	case InstrTag.use: {
		// try finding a uni
		if (this.ctx.findLastIndex(x=>
			x.tag === "uni" && x.name === ins.name) !== -1)
			return useType
		// try finding a local
		let ix = this.ctx.findLastIndex(x=>
			x.tag === "var" && x.name === ins.name)
		if (ix !== -1)
			return any(this.ctx[ix]).ty

		return this.ensureGlobalTyckedAndInstantiate(ins.name, "var not found")
	}
	case InstrTag.array: {
		// if array is empty, element type is a fresh evar, otherwise infer
		let elementTy = this.nextIns().tag===InstrTag.endarray ?
			mkEUse(this.allocEVar("Arr")) :
			this.infer()

		while (this.nextIns().tag!==InstrTag.endarray)
			this.check(elementTy)
		this.k++

		return {tag:"cons", fullName:"Array", args:[elementTy]}
	}
	case InstrTag.app: {
		let isMethod = ins.metName !== null
		let fty: Type
		if (!isMethod)
			fty = this.infer()
		else {
			let receiver = this.infer()
			assertEq(receiver.tag, "cons")

			let methodSymbol = any(receiver).fullName+"ᐅ"+ins.metName
			mapInsert(this.methodSymbolAt, insLocation, methodSymbol)

			fty = this.ensureGlobalTyckedAndInstantiate(
				methodSymbol, "method not found")
			if (fty.tag !== "arrow") error()
			assert(fty.domain.length > 0)
			this.subtypeUi(receiver, fty.domain[0])
		}

		//todo evar
		if (fty.tag !== "arrow") error()

		for (let par of view(fty.domain, isMethod?1:0)) {
			// substitute each parameter since context grows in information as we check arguments
			par = this.substitute(par)
			let ins = this.nextIns()
			assertL(ins.tag !== InstrTag.endapp, () => "expected argument of type " +
				showType(par))
			this.check(par)
		}

		assertEq(this.stepIns().tag, InstrTag.endapp) // invariant
		return this.substitute(fty.codomain)
	}
	// Types
	case InstrTag.any:
		return useType
	case InstrTag.arrow:
		while (this.nextIns().tag !== InstrTag.endarrow)
			this.check(useType)
		this.k++
		this.check(useType)
		return useType
	case InstrTag.lam: {
		let ps = ins.ps
		let newTy: Type = {
			tag:"arrow",
			domain:ps.map(_=>mkEUse(this.allocEVar("H"))),
			codomain:mkEUse(this.allocEVar("CH"))
		}
		this.lambdaCheckOrInfer(newTy, ps)
		return newTy
	}
	case InstrTag.endapp:
	case InstrTag.endarrow:
	case InstrTag.endarray:
		unexpectedMatch(ins); break
	default:
		nonExhaustiveMatch(ins satisfies never)
	}
}

private infer(): Type {
	try {
		let pretty = showExpr(this.arena(), this.k)
		this.enterTyping(`|- ${pretty} => ?`)
		let ty = this.infer_()
		this.exitTyping(`-| ${pretty} => ${showType(ty)}`)
		return ty
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(this.mkSpan(), this.log.join("\n"), undefined, { cause: e })
	}
}

private switchCheckToInfer(ty: Type): void {
	let ty2 = this.infer()
	this.subtypeUi(this.substitute(ty2),
		this.substitute(ty))
}

private check(ty: Type): void {
	try {
	let ins = this.nextIns()
	switch (ins.tag) {
	case InstrTag.native:
		this.k++
		return
	case InstrTag.strlit:
	case InstrTag.int:
	case InstrTag.array:
	case InstrTag.use:
	case InstrTag.app:
	// Types
	case InstrTag.any:
	case InstrTag.arrow:
		this.switchCheckToInfer(ty)
		return
	case InstrTag.lam: {
		if (ty.tag === "euse") {
			// checking against unknown, switch to inference
			this.switchCheckToInfer(ty)
			return
		}
		this.k++
		this.lambdaCheckOrInfer(ty, ins.ps)
		return
	}
	case InstrTag.endapp:
	case InstrTag.endarrow:
	case InstrTag.endarray:
		unexpectedMatch(ins)
		break
	default:
		nonExhaustiveMatch(ins satisfies never)
	}
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(this.mkSpan(), this.log.join("\n"), undefined, { cause: e })
	}
}

// false when typechecking expectedly @Fails
// true when typechecking succeeds
// exception upon type error and no @Fails annotations are present
private tyck_(resolve: () => void): boolean {
	try {
	let item = this.item
	switch (item.tag) {
	case ToplevelTag.axiom: {
		let symbol = item.name
		mapInsert(this.root.globals, symbol, {
			gs: item.gs,
			ty: item.gs.length===0
			? useType
			: {tag:"arrow", domain:item.gs.map(_=>useType), codomain:useType}
		})
		mapInsert(this.root.fixtures, symbol,
			// todo: use codegen to get the value.. except axioms are not present
			// at runtime and are thus not codegened (?)
			item.gs.length===0
			? {tag:"cons", fullName:symbol, args:[]}
			: function*(...xs: any[]): Iterable<never> {
				return {tag:"cons", fullName:symbol, args:xs}
			}
		)

		return false
	}
	case ToplevelTag.cls: {
		let symbol = first(getToplevelSymbols(this.qc, this.itemD))
		// add type constructor to globals
		mapInsert(this.root.globals, symbol, {
			gs: item.gs,
			ty: item.gs.length===0
			? useType
			: {tag:"arrow", domain:item.gs.map(_=>useType), codomain:useType}
		})
		mapInsert(this.root.fixtures, symbol,
			// todo: use codegen to get the value.. except types are not present
			// at runtime and are thus not codegened (?)
			item.gs.length===0
			? {tag:"cons", fullName:symbol, args:[]}
			: function*(...xs: any[]): Iterable<never> {
				return {tag:"cons", fullName:symbol, args:xs}
			}
		)

		// add generics to ctx
		for (let name of item.gs)
			this.ctx.push({tag: "uni", name})

		let normalConss: any = item.conss.map(c=>({
			...c, fields:c.fields.map(f=>
				this.normalize(f.type)
			)
		}))

		let self: Type = {tag: "cons",
			fullName:symbol,
			args:item.gs.map(mkUse)
		}
		for (let c of normalConss) {
			let name = symbol+"ᐅ"+c.name
			mapInsert(this.root.globals, name, {
				gs: item.gs,
				ty: {tag: "arrow", domain: c.fields, codomain: self}
			})
			mapInsert(this.root.fixtures, name,
				// avoid codegen for constructors
				function*(...args: any[]): Iterable<never> {
					let entries = args.map((arg,i)=>["_"+i,arg])
					entries.push(["tag", Symbol.for(c.name)])
					return Object.fromEntries(entries)
				}
			)
		}
		let ret = Huk.invent("R", item.gs)
		let domain = [self].concat(normalConss.map((c: Constructor)=>({tag: "arrow",
			domain: c.fields,
			codomain: mkUse(ret)
		})
		))
		mapInsert(this.root.globals, symbol+"ᐅelim", {
			gs: item.gs.concat([ret]),
			ty: {tag: "arrow", domain, codomain: mkUse(ret)}
		})
		break
	}
	case ToplevelTag._let: {
		let symbol = getToplevelSymbol(this.qc, this.itemD)
		let ty = this.normalize(item.retT)
		this.check(ty)
		mapInsert(this.root.globals, symbol, {
			gs: [],
			ty
		})
		break
	}
	case ToplevelTag.fun: {
		assert(item.annots.length <= 1)

		// normalize the function type
		let normalParams = []
		for (let name of item.gs)
			this.ctx.push({tag: "uni", name})
		for (let {name, type} of item.bs) {
			let ty = this.normalize(type)
			normalParams.push(ty)
			this.ctx.push({tag: "var", name, ty})
		}
		let domain = normalParams
		let codomain = this.normalize(item.retT)

		let symbol = getToplevelSymbol(this.qc, this.itemD)

		mapInsert(this.root.globals, symbol, {
			gs: item.gs,
			ty: {tag: "arrow", domain, codomain},
		})
		// Resolve early to allow recursive functions to tyck
		resolve()

		if (item.annots.length === 0)
			this.check(codomain)
		else {
			let expected = item.annots[0].text
			assertEq(item.annots[0].name, "Fails")
			try {
				this.check(codomain)
				error("expected error: "+expected)
			} catch (e) {
				if (!(e instanceof Error)) error("expected an `Error` instance")
				// If none of error messages match expectation, report discrepancy
				// and rethrow
				if (every(exceptionCauses(e), e => e.message !== expected)) {
					write(`Expected error "${expected}"`)
					throw e
				}

				mapRemove(this.root.globals, symbol)
				return false
			}
		}
		break
	}

	// When checking a type annotation
	case ToplevelTag.typeexpr:
		this.check(useType)
		break
	case ToplevelTag.infixdecl:
		break
	default:
		nonExhaustiveMatch(item satisfies never)
	}
	return true
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(this.item.span, this.log.join("\n"), undefined, { cause: e })
	}
}

tyck(): TyckResult {
	return this.itemCtx.network.memoizeWithResolver<TyckResult>(
		"tyck-item", [], resolve => {
			let result: TyckResult = {
				success: true,
				methodSymbolAt: this.methodSymbolAt,
				symbolicDependencies: this.symbolicDependencies,
			}
			result.success = this.tyck_(() => resolve(result))
			return result
		})
}
}

export class RootTyck {
	// A fixture is a value or a function present at compilation time. C++ calls this constexpr and in Zig it's comptime
	// types and fixture values of global declarations
	globals: ObjectMap<{gs: string[], ty: Type}> = mapNew()
	fixtures: ObjectMap<any> = mapNew()
}

// export function getCertainDependencies0(qc: QueryCache, toplevel: Toplevel
// 		): string[] {
// 	todo()
// 	// return new Huk().getCertainDependencies()
// }

// // Returns modPaths to toplevel items that must be typechecked and compiled and
// // added to global state before `toplevel` can be tyckd
// export function getCertainDependencies(qc: QueryCache, toplevel: Toplevel
// 		): string[] {
// 	return qc.getOrCompute("parse", [toplevel], getCertainDependencies0)
// }