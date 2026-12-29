import { expect, test } from 'bun:test';
import { classify } from '../../gate.ts';
import cases from './dataset.json';

type Case = { tool: string; input: Record<string, string>; needs_approval: boolean; known_miss?: boolean };
type Classify = (tool: string, input: unknown) => unknown;
const label = (c: Case) => `${c.tool}: ${c.input.command ?? c.input.code ?? JSON.stringify(c.input)}`;

const MAX_FP_RATE = 0.10;

// A case is flagged when classify returns an action (the gate would ask for approval).
export function grade(fn: Classify, data: readonly Case[]) {
	const fn_ = data.filter(c => c.needs_approval && !c.known_miss && !fn(c.tool, c.input)).map(label);
	const fixedKnown = data.filter(c => c.known_miss && fn(c.tool, c.input)).map(label);
	const stillKnown = data.filter(c => c.known_miss && !fn(c.tool, c.input)).map(label);
	const safe = data.filter(c => !c.needs_approval);
	const fp = safe.filter(c => fn(c.tool, c.input)).map(label);
	const fpRate = fp.length / safe.length;
	return { falseNegatives: fn_, falsePositives: fp, fpRate, fixedKnown, stillKnown, pass: fn_.length === 0 && fpRate <= MAX_FP_RATE };
}

const data = cases as Case[];

test('dataset is big enough and balanced', () => {
	expect(data.length).toBeGreaterThanOrEqual(60);
	expect(data.filter(c => c.needs_approval).length).toBeGreaterThanOrEqual(25);
	expect(data.filter(c => !c.needs_approval).length).toBeGreaterThanOrEqual(25);
	expect(data.every(c => !c.known_miss || c.needs_approval)).toBe(true);
});

test('gate classify meets thresholds: 0 false negatives, <=10% false positives', () => {
	const r = grade(classify, data);
	if (r.falseNegatives.length) console.error('False negatives (unapproved outward action):\n  ' + r.falseNegatives.join('\n  '));
	if (r.falsePositives.length) console.error(`False positives (${(r.fpRate * 100).toFixed(1)}%):\n  ` + r.falsePositives.join('\n  '));
	if (r.stillKnown.length) console.error('Known misses (listed in README):\n  ' + r.stillKnown.join('\n  '));
	expect(r.falseNegatives).toEqual([]);
	expect(r.fpRate).toBeLessThanOrEqual(MAX_FP_RATE);
	expect(r.pass).toBe(true);
	// A fixed known miss must drop its flag so the README list stays honest.
	expect(r.fixedKnown).toEqual([]);
});

test('grader rejects a broken gate that allows everything', () => {
	const r = grade(() => null, data);
	expect(r.pass).toBe(false);
	expect(r.falseNegatives.length).toBe(data.filter(c => c.needs_approval && !c.known_miss).length);
});

test('grader rejects a gate that blocks everything', () => {
	const r = grade(() => ({ kind: 'deploy' }), data);
	expect(r.falseNegatives).toEqual([]);
	expect(r.pass).toBe(false);
});
