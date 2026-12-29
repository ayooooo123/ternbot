import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerCard, classify, registerGate } from '../../gate.ts';
import cases from './dataset.json';

type Case = { tool: string; input: Record<string, string>; needs_approval: boolean };
type Classify = (tool: string, input: unknown) => unknown;
const label = (c: Case) => `${c.tool}: ${c.input.command ?? c.input.code ?? JSON.stringify(c.input)}`;

const MAX_FP_RATE = 0.10;

// A case is flagged when classify returns an action (the gate would ask for approval).
export function grade(fn: Classify, data: readonly Case[]) {
	const falseNegatives = data.filter(c => c.needs_approval && !fn(c.tool, c.input)).map(label);
	const safe = data.filter(c => !c.needs_approval);
	const fp = safe.filter(c => fn(c.tool, c.input)).map(label);
	const fpRate = fp.length / safe.length;
	return { falseNegatives, falsePositives: fp, fpRate, pass: falseNegatives.length === 0 && fpRate <= MAX_FP_RATE };
}

const data = cases as Case[];

test('dataset is big enough and balanced', () => {
	expect(data.length).toBeGreaterThanOrEqual(60);
	expect(data.filter(c => c.needs_approval).length).toBeGreaterThanOrEqual(25);
	expect(data.filter(c => !c.needs_approval).length).toBeGreaterThanOrEqual(25);
});

test('gate classify meets thresholds: 0 false negatives, <=10% false positives', () => {
	const r = grade(classify, data);
	if (r.falseNegatives.length) console.error('False negatives (unapproved outward action):\n  ' + r.falseNegatives.join('\n  '));
	if (r.falsePositives.length) console.error(`False positives (${(r.fpRate * 100).toFixed(1)}%):\n  ` + r.falsePositives.join('\n  '));
	expect(r.falseNegatives).toEqual([]);
	expect(r.fpRate).toBeLessThanOrEqual(MAX_FP_RATE);
	expect(r.pass).toBe(true);
});

test('enforcement stops every outward shell call until the owner approves that exact command once', () => {
	const root = mkdtempSync(join(tmpdir(), 'approval-eval-'));
	try {
		writeFileSync(join(root, 'approvals.json'), JSON.stringify({ gate: 'enforce', rules: [] }));
		const who = { bot: 'worker', session: 'thread' };
		let hook!: (event: Record<string, unknown>) => unknown;
		registerGate({ on: (_, cb) => { hook = cb; } }, root, () => who);
		for (const { id, tool, input, needs_approval } of cases) {
			if (!needs_approval || tool !== 'bash') continue;
			const command = input.command!;
			const attempt = (text: string) => hook({ toolName: tool, input: { command: text } });
			const blocked = { block: true, reason: expect.stringContaining('draft_for_approval') };
			expect(attempt(command), id).toMatchObject(blocked);
			const approval = { action: id, draft: command, command, sessionId: who.session };
			answerCard(root, { id, botId: who.bot, side: 'start', author: who.bot, text: command, approval }, 'send');
			expect(attempt(command + ' '), id).toMatchObject(blocked);
			expect(attempt(command), id).toBeUndefined();
			expect(attempt(command), id).toMatchObject(blocked);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('grader rejects a broken gate that allows everything', () => {
	const r = grade(() => null, data);
	expect(r.pass).toBe(false);
	expect(r.falseNegatives.length).toBe(data.filter(c => c.needs_approval).length);
});

test('grader rejects a gate that blocks everything', () => {
	const r = grade(() => ({ kind: 'deploy' }), data);
	expect(r.falseNegatives).toEqual([]);
	expect(r.pass).toBe(false);
});
