import { describe, expect, it } from 'vitest';
import { optimizeScript, parseScriptFromText } from '../src';

function optimize(source: string): string {
	const result = optimizeScript(parseScriptFromText(source), {
		cacheLoopBounds: true, constantFold: true, listAdd: true, inlineFunctions: true,
		removeUnusedFunctions: true, maxPasses: 12,
	});
	expect(result.stable).toBe(true);
	expect(parseScriptFromText(result.code).diagnostics).toEqual([]);
	return result.code;
}

describe('removing repeated work', () => {
	it('folds a string normalization chain into its initializer across independent list reads', () => {
		const code = optimize(`default { listen(integer c, string n, key k, string text) {
			list tokens = llParseString2List(text, [":"], []);
			string group = llList2String(tokens, 1);
			string material = llList2String(tokens, 2);
			group = llToLower(llStringTrim(group, 3));
			material = llStringTrim(material, 3);
			material = llToUpper(material);
			llOwnerSay(group + material);
		} }`);
		expect(code).toContain('string group=llToLower(llStringTrim(llList2String(tokens,1),3));');
		expect(code).toContain('string material=llToUpper(llStringTrim(llList2String(tokens,2),3));');
	});

	it('keeps normalization after an observation of the original value or an effect', () => {
		for (const intervening of [
			'string previous = raw;',
			'llOwnerSay(raw);',
			'integer handle = llListen(0, "", NULL_KEY, "");',
			'@again;',
		]) {
			const code = optimizeScript(parseScriptFromText(`default { timer() {
				string raw = llGetScriptName();
				${intervening}
				raw = llStringTrim(raw, 3);
				llOwnerSay(raw);
			} }`)).code;
			expect(code).toContain('string raw=llGetScriptName();');
			expect(code).toContain('raw=llStringTrim(raw,3);');
		}
	});

	it('initializes a scan result at its declaration across another bare declaration', () => {
		const code = optimize(`list values;
			default { listen(integer c, string n, key k, string text) {
				integer match;
				integer i;
				match = -1;
				for (i = 0; i < llGetListLength(values); ++i) {
					if (llList2String(values, i) == text) match = i;
				}
				llOwnerSay((string)match);
			} }`);
		expect(code).toContain('integer match=-1;integer i;');
	});

	it('initializes a local after an early return without evaluating the initializer on the return path', () => {
		const code = optimizeScript(parseScriptFromText(`default { timer() {
			integer handle;
			integer channel;
			if (llGetAttached()) return;
			handle = llListen(channel, "", NULL_KEY, "");
			llOwnerSay((string)handle);
		} }`)).code;
		expect(code).toContain('if(llGetAttached())return;integer channel;integer handle=llListen(channel,"",NULL_KEY,"");');
	});

	it('moves a bare loop index past an early return while keeping the local used by the guard', () => {
		const code = optimizeScript(parseScriptFromText(`default { timer() {
			integer first;
			integer i;
			if (first == llGetAttached()) return;
			for (i = 0; i < llGetNumberOfPrims(); ++i) llOwnerSay((string)i);
		} }`)).code;
		expect(code).toContain('integer first;if(first==llGetAttached())return;integer i;for(i=0;');
	});

	it('keeps initial assignments after statements or declarations they depend on', () => {
		for (const [body, expected] of [
			['llOwnerSay((string)x); x = -1;', 'integer x;llOwnerSay((string)x);x=-1;'],
			['if (llGetAttached()) jump log; x = -1; @log;', 'integer x;if(llGetAttached())jump log;x=-1;@log;'],
			['if (x == llGetAttached()) return; x = -1;', 'integer x;if(x==llGetAttached())return;x=-1;'],
			['if (llGetAttached()) { llOwnerSay((string)x); return; } x = -1;', 'integer x;if(llGetAttached()){llOwnerSay((string)x);return;}x=-1;'],
			['if (llGetAttached()) { @inside; return; } x = -1;', 'integer x;if(llGetAttached()){@inside;return;}x=-1;'],
			['integer y; x = ++y;', 'integer x;integer y;x=++y;'],
			['x = x + 1;', 'integer x;x=x+1;'],
			['integer y; y = llListen(1, "", NULL_KEY, ""); x = llListen(2, "", NULL_KEY, "");', 'integer x;integer y=llListen(1,"",NULL_KEY,"");x=llListen(2,"",NULL_KEY,"");'],
		]) {
			const code = optimizeScript(parseScriptFromText(`default { timer() {
				integer x;
				${body}
				llOwnerSay((string)x);
			} }`)).code;
			expect(code).toContain(expected);
		}
	});

	it('collapses an inlined tail block and replaces its exit jump with return', () => {
		const code = optimize(`default {
			timer() {
				llSetTimerEvent(0.0);
				if (llGetAttached()) {
					{
						integer type = llGetInventoryType("as-config");
						if (type != INVENTORY_NOTECARD) {
							llOwnerSay((string)type);
							jump done;
						}
						llOwnerSay("reading");
						@done;
					}
				}
			}
		}`);
		expect(code).toContain('if(llGetAttached()){integer type=');
		expect(code).toContain('llOwnerSay((string)type);return;');
		expect(code).not.toContain('jump');
		expect(code).not.toContain('@done');
	});

	it('retains jumps that continue with enclosing work or another loop iteration', () => {
		const guard = 'if (llGetAttached()) jump done; llOwnerSay("body"); @done;';
		for (const source of [
			`{ ${guard} } llOwnerSay("after");`,
			`if (llGetAttached()) { { ${guard} } llOwnerSay("before return"); return; } llOwnerSay("after");`,
			`integer i; for (i = 0; i < llGetInventoryNumber(INVENTORY_ALL); ++i) { ${guard} }`,
		]) {
			const code = optimize(`default { timer() { ${source} } }`);
			expect(code).toContain('jump done;');
			expect(code).toContain('@done;');
		}
	});

	it('collapses an inlined block immediately followed by a bare return', () => {
		const code = optimize(`default { listen(integer c, string n, key k, string text) {
			if (text == "material") {
				{
					integer count = llGetInventoryNumber(INVENTORY_ALL);
					if (count < 2) jump done;
					llOwnerSay((string)count);
					@done;
				}
				return;
			}
			llOwnerSay("another command");
		} }`);
		expect(code).toContain('if(text=="material"){integer count=');
		expect(code).toContain('if(count<2)return;llOwnerSay((string)count);return;');
		expect(code).toContain('llOwnerSay("another command");');
		expect(code).not.toContain('jump');
		expect(code).not.toContain('@done');
	});

	it('caches a list length once for a scan and reuses it at a match', () => {
		const code = optimize(`list values;
			default { listen(integer c, string n, key k, string text) {
				values = llParseString2List(text, [":"], []);
				integer i;
				integer match = -1;
				for (i = 0; i < llGetListLength(values); i += 2) {
					if (llList2String(values, i) == n) {
						match = i;
						i = llGetListLength(values);
					}
				}
				llOwnerSay((string)match);
			} }`);
		expect(code.match(/llGetListLength\(/g)).toHaveLength(1);
		expect(code).toContain('i<loopLength');
		expect(code).toContain('i=loopLength');
	});

	it('caches a list length when jumps within or out of a loop cannot bypass the initializer', () => {
		const code = optimize(`default { listen(integer c, string n, key k, string text) {
			list values = llParseString2List(text, [":"], []);
			integer i;
			for (i = 0; i < llGetListLength(values); ++i) {
				if (i == c) jump next;
				if (llList2String(values, i) == n) jump done;
				llOwnerSay(text);
				@next;
			}
			@done;
			llOwnerSay(n);
		} }`);
		expect(code).toContain('integer loopLength=llGetListLength(values);for(i=0;i<loopLength;');
		expect(code).toContain('jump next;');
		expect(code).toContain('jump done;');
	});

	it('keeps the cached bound distinct from functions called in the loop', () => {
		const code = optimizeScript(parseScriptFromText(`
			loopLength(integer i) { llOwnerSay((string)i); }
			default { timer() {
				list values = llGetAgentList(AGENT_LIST_REGION, []);
				integer i;
				while (i < llGetListLength(values)) loopLength(i++);
			} }
		`), { cacheLoopBounds: true }).code;
		expect(code).toContain('integer loopLength_1=llGetListLength(values);');
		expect(code).toContain('while(i<loopLength_1)loopLength(i++);');
	});

	it('keeps reevaluating bounds if a loop can modify its list', () => {
		for (const body of [
			'values += n;',
			'mutate();',
			'{ list values = [n]; while (llGetListLength(values) < c) values += n; llOwnerSay((string)values); }',
		]) {
			const code = optimize(`list values;
				mutate() { values += llGetOwner(); }
				default { listen(integer c, string n, key k, string text) {
					values = llParseString2List(text, [":"], []);
					integer i;
					for (i = 0; i < llGetListLength(values); i += 2) { ${body} }
					llOwnerSay((string)values);
				} }`);
			expect(code).toContain('i<llGetListLength(values)');
		}
	});

	it('keeps the original loop bound when jumps from inside and outside share a target', () => {
		const code = optimize(`default { listen(integer c, string n, key k, string text) {
			list values = llParseString2List(text, [":"], []);
			integer i;
			if (c) jump target;
			for (i = 0; i < llGetListLength(values); ++i) {
				if (llList2String(values, i) == n) jump target;
				llOwnerSay(text);
				@target;
				llOwnerSay(n);
			}
		} }`);
		expect(code).toContain('i<llGetListLength(values)');
	});

	it('keeps a guard on later iterations when a jump can bypass the first check', () => {
		for (const cacheLoopBounds of [true, false]) {
			const code = optimizeScript(parseScriptFromText(`default { listen(integer c, string n, key k, string text) {
				if (c) jump inside;
				if (text == "") return;
				while (c--) {
					if (text == "") llOwnerSay("empty");
					@inside;
					llOwnerSay(n);
				}
			} }`), { cacheLoopBounds }).code;
			expect(code).toContain('if(text=="")llOwnerSay("empty");');
		}
	});

	it('keeps a parsed local for multiple guards even when the fallthrough may overwrite it', () => {
		const code = optimize(`default { timer() {
			string raw = llGetScriptName();
			integer link = (integer)raw;
			if ((string)link != raw || link < 0 || link > llGetNumberOfPrims()) return;
			if (link == 1) link = llGetLinkNumber();
			llOwnerSay((string)link);
		} }`);
		expect(code.match(/\(integer\)raw/g)).toHaveLength(1);
		expect(code).toContain('integer link=(integer)raw;');
		expect(code).toContain('(string)link!=raw||link<0||link>');
	});

	it('does not duplicate a conversion to shrink source or move it into a loop condition', () => {
		for (const body of [
			'llOwnerSay((string)(veryLongConvertedValue + veryLongConvertedValue));',
			'integer i; for (i = 0; i < veryLongConvertedValue; ++i) llOwnerSay((string)i);',
		]) {
			const code = optimize(`default { listen(integer c, string n, key k, string text) {
				integer veryLongConvertedValue = (integer)text;
				${body}
			} }`);
			expect(code).toContain('integer veryLongConvertedValue=(integer)text;');
		}
	});

	it('folds simple temporary list queries before lowering list literals', () => {
		const code = optimize(`default { listen(integer c, string n, key k, string text) {
			llOwnerSay((string)llGetListLength([n, text]));
			llOwnerSay(llList2String([n, text], 1));
			llOwnerSay((string)llGetListLength([++c, text]));
			llOwnerSay(llList2String([n, (c / 0)], 0));
		} }`);
		expect(code).toContain('llOwnerSay("2")');
		expect(code).toContain('llOwnerSay(text)');
		expect(code).toContain('llGetListLength([++c,text])');
		expect(code).toContain('llList2String([n,c/0],0)');
	});

	it('removes repeated normalization and the redundant early exit in an inlined scope', () => {
		const code = optimize(`default { listen(integer c, string n, key k, string text) {
			text = llToLower(llStringTrim(text, 3));
			if (text == "") return;
			{
				string normalized = llToLower(llStringTrim(text, 3));
				if (normalized == "") jump done;
				llOwnerSay(normalized);
				@done;
			}
		} }`);
		expect(code.match(/llToLower\(/g)).toHaveLength(1);
		expect(code).not.toContain('jump');
	});

	it('reuses an enclosing local and proves both values in a disjunctive guard nonempty', () => {
		const code = optimize(`list values;
			prepare(string name) { values += name; }
			default { listen(integer c, string n, key k, string text) {
				if (n == "" || text == "") return;
				prepare(n);
				{
					string name = n;
					if (name == "") jump done;
					if (text == "") jump done;
					integer i;
					for (i = 0; i < llGetListLength(values); ++i) {
						if (llList2String(values, i) == name) llOwnerSay(name);
					}
					@done;
				}
				llOwnerSay("after");
			} }`);
		expect(code).not.toContain('string name=');
		expect(code).not.toContain('jump');
		expect(code).toContain('llList2String(values,i)==n');
		expect(code).toContain('llOwnerSay(n)');
		expect(code).toContain('llOwnerSay("after")');
	});

	it('keeps the original value of a copy across source writes and shadowing', () => {
		for (const body of [
			'n = text; while (c--) llOwnerSay(copy);',
			'{ string n = text; while (c--) { llOwnerSay(n); llOwnerSay(copy); n += text; } }',
			'if (c) jump target; n = text; @target; while (c--) llOwnerSay(copy);',
		]) {
			const code = optimize(`default { listen(integer c, string n, key k, string text) {
				string copy = n;
				${body}
			} }`);
			expect(code).toContain('string copy=n;');
			expect(code).toContain('llOwnerSay(copy)');
		}
	});

	it('keeps an empty-string guard if only the conjunction is known to be false', () => {
		const code = optimize(`default { listen(integer c, string n, key k, string text) {
			if (n == "" && text == "") return;
			if (n == "") jump done;
			llOwnerSay(n);
			@done;
			llOwnerSay("after");
		} }`);
		expect(code).toContain('if(n=="")jump done;');
	});

	it('forgets normalization after writes, shadowing and jump targets', () => {
		for (const [prefix, middle] of [
			['', 'if (c) text = n;'],
			['', 'string text = n;'],
			['if (c) jump target;', '@target;'],
		]) {
			const code = optimize(`default { listen(integer c, string n, key k, string text) {
				${prefix}
				text = llToLower(llStringTrim(text, 3));
				llOwnerSay(text);
				{ ${middle} llOwnerSay(llToLower(llStringTrim(text, 3))); }
			} }`);
			expect(code.match(/llToLower\(/g)).toHaveLength(2);
		}
	});
});
