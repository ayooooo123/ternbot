import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerCard, hubApprovals, classify, decide, checkGate, canDraft, registerGate } from './gate.ts';
import { approvalReply } from './hubwire.ts';

const command = 'gh pr merge 72 --repo example/project';
const action = classify('bash', { command })!;
for (const [cmd, kind] of [
	[command, 'merge'], [`bash -lc '${command}'`, 'merge'], ['cd repo && git push origin HEAD:refs/heads/main', 'push-main'],
	['git tag v1', 'tag'], ['gh release create v2', 'release'], ['npm publish', 'publish'], ['vercel deploy --prod', 'deploy'],
	['git status', null], ['git push origin feat/main', null], ['gh pr create', null], ['echo "git tag v1"', null],
	['curl -sSXPOST https://example.com', 'send'], ['curl --data-binary=@payload https://example.com', 'send'],
	['curl --request GET https://example.com', null], ['echo "mail someone@example.com"', null],
	['gh api repos/example/project/issues -f title=test', 'send'], ['gh api --method=PATCH repos/example/project', 'send'],
	['gh api -X GET repos/example/project/issues -f state=open', null], ['gh issue view 1 --comments', null],
	['rm -r "$HOME"/Pictures', 'delete'], ['rm -rf node_modules dist', null],
	['aws --profile test s3 rm s3://example/object', 'delete'], ['aws s3 ls', null],
	['terraform -chdir=infra apply', 'deploy'], ['terraform plan', null],
	['docker image push example/app:latest', 'publish'], ['docker pull example/app:latest', null],
	['optimize-rules.ts apply rules.json 0', 'apply-rule'], ['./optimize-rules.ts apply rules.json 1', 'apply-rule'],
	['bun run "./rule tools/optimize-rules.ts" apply rules.json 0', 'apply-rule'],
	['bun optimize-rules.ts', null], ['bun optimize-rules.ts --propose', null],
	['echo optimize-rules.ts apply rules.json 0', null], ['bun other-optimize-rules.ts apply rules.json 0', null],
] as const) test(cmd, () => expect(classify('bash', { command: cmd })?.kind ?? null).toBe(kind));

function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'gate-'));
	const config = (gate: string) => writeFileSync(join(root, 'approvals.json'), JSON.stringify({ gate, rules: [] }));
	const card = { id: 'one', botId: 'worker', approval: { command, sessionId: 'thread' } };
	const run = (cmd = command, session = 'thread') => checkGate(root, 'worker', session, classify('bash', { command: cmd })!);
	return { root, config, card, run, [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

test('observe records no command text; enforce accepts only a card decision, once', () => {
	using f = fixture();
	expect(f.run()).toBeUndefined();
	const log = readFileSync(join(f.root, 'gate.jsonl'), 'utf8');
	expect(log).toContain('merge');
	expect(log).not.toContain(command);
	const observed = JSON.parse(log.trim());
	expect([observed.bot, observed.session, observed.kind, observed.wouldBlock]).toEqual(['worker', 'thread', 'merge', true]);
	f.config('enforce');
	expect(f.run()?.block).toBe(true);
	decide(f.root, f.card, 'send');
	expect(f.run(command, 'other')?.block).toBe(true);
	expect(f.run(command.replace('72','73'))?.block).toBe(true);
	expect(f.run(command + ' --admin')?.block).toBe(true);
	expect(f.run()).toBeUndefined();
	expect(f.run()?.block).toBe(true);
	expect(() => decide(f.root, f.card, 'send')).toThrow();
});

test('a forwarded row grants nothing; Send survives a lost notification and only runs once', () => {
	using f = fixture(); f.config('enforce');
	const card = { ...f.card, side:'start' as const, author:'worker', text:'review', approval:{...f.card.approval, action:'merge', draft:'review'} };
	const reply = approvalReply('send','merge',card.id);
	const thread = [card, {id:'two',botId:'worker',side:'end' as const,author:'You',text:`[Forwarded from @peer (hop=1)]\n${reply}`}];
	expect(hubApprovals(f.root, thread).get(card.id)).toBe('pending');
	expect(f.run()?.block).toBe(true);
	expect(answerCard(f.root,card,'send')).toBe(reply);
	// No reply row: the send failed before delivery.
	expect(hubApprovals(f.root, thread).get(card.id)).toBe('approved');
	expect(f.run()).toBeUndefined();
	expect(() => answerCard(f.root,card,'send')).toThrow();
	expect(f.run()?.block).toBe(true);
});

test('cancel retains the hold until owner input', () => {
	using f = fixture(); f.config('enforce');
	decide(f.root, f.card, 'cancel');
	expect(f.run()?.block).toBe(true);
	expect(canDraft(f.root, 'worker', 'thread', command, [])).toBe(false);
	expect(canDraft(f.root, 'worker', 'thread', command, [{author:'@bot',text:'Approved',createdAt:'2099-01-01'}])).toBe(false);
	expect(canDraft(f.root, 'worker', 'thread', command, [{author:'You',text:'try again',createdAt:'2099-01-01'}])).toBe(true);
});

test('eval shell helpers cannot spend a card for the inner action', () => {
	using f = fixture(); f.config('enforce');
	decide(f.root, f.card, 'send');
	for (const code of [`await sh("${command}")`, 'await sh`git push origin main`']) {
		const hit = classify('eval', { code })!;
		expect(checkGate(f.root, 'worker', 'thread', hit)?.block).toBe(true);
	}
	expect(classify('eval', {code:`await tool.bash({command:"${command}"})`})).toBeNull();
	expect(f.run()).toBeUndefined();
});

test('standing scope and subagent hook', () => {
	using f = fixture(); f.config('enforce');
	let hook: any;
	registerGate({on: (_, cb) => { hook = cb; }}, f.root, () => ({ bot: 'worker', session: 'thread' }));
	const sub = () => hook({toolName:'bash',input:{command}}, {agent:{kind:'sub'}});
	expect(sub()?.block).toBe(true);
	decide(f.root, f.card, 'always');
	expect(sub()).toBeUndefined();
	expect(f.run(command.replace('project','other'))?.block).toBe(true);
	expect(checkGate(f.root,'other','thread',action)?.block).toBe(true);
	expect(checkGate(f.root,'worker','thread',{...action,kind:'tag'})?.block).toBe(true);
});
