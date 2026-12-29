import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalReply, approvalStates } from './hubwire.ts';
import type { TernBotFeedItem } from './types.ts';

type Kind = 'merge' | 'push-main' | 'tag' | 'release' | 'publish' | 'deploy' | 'send' | 'delete' | 'apply-rule';
type Action = { kind: Kind; target: string; command: string };
type Rule = Pick<Action, 'kind' | 'target'> & { bot: string };
type Decision = { id: string; key: string; at: number; state: 'approved' | 'cancelled' | 'used' };
type Policy = { gate: 'observe' | 'enforce'; rules: Rule[]; cards?: Decision[] };

// Both clients infer POST from data. An explicit GET moves gh fields into the query.
function sendsRequest(args: string[], curl: boolean): boolean {
	let body = false, readMethod = false;
	for (let i = 1; i < args.length; i++) {
		const arg = args[i]!;
		const request = /^(?:-[sSfLkiIvq]*X|--(?:method|request)=?)(.*)$/.exec(arg);
		if (request) {
			const method = request[1] || args[i + 1];
			if (!/^(?:GET|HEAD|OPTIONS)$/i.test(method ?? '')) return true;
			readMethod = true;
		}
		if (curl && /^(?:-[sSfLkiIvq]*[dFT]|--(?:data(?:-ascii|-binary|-raw|-urlencode)?|json|form(?:-string)?|upload-file)(?:=|$))/.test(arg)) return true;
		if (!curl && /^(?:-[fF]|--(?:raw-field|field|input)(?:=|$))/.test(arg)) body = true;
	}
	return body && !readMethod;
}

// Recognize common shell invocations, not arbitrary scripts. Never grant standing
// permission for compound commands or infer the repository from the current folder.
export function classify(tool: string, input: unknown): Action | null {
	// OMP reports tool.bash separately, but not the eval shell helper. An
	// outer cell is not an exact command; never spend a card on that cell.
	if (tool === 'eval') {
		const code = (input as { code?: unknown })?.code;
		if (typeof code !== 'string') return null;
		for (const match of code.matchAll(/\bsh\s*(?:\(\s*)?(["'`])([\s\S]*?)\1/g)) {
			const inner = classify('bash', { command: match[2] });
			if (inner) return { ...inner, command: code, target: 'eval' };
		}
		return null;
	}
	const command = (input as { command?: unknown })?.command;
	if (tool !== 'bash' || typeof command !== 'string') return null;
	const parts = command.match(/(?:[^\s;&|"']+|"[^"]*"|'[^']*')+|[;&|\n]+/g) ?? [];
	let words: string[] = [];
	for (const word of [...parts, ';']) {
		if (!/^[;&|\n]/.test(word)) { words.push(word.replace(/^(['"])(.*)\1$/s, '$2')); continue; }
		const args = words;
		words = [];
		while (args.length && /^(?:[A-Za-z_]\w*=|(?:env|sudo|command)$)/.test(args[0]!)) args.shift();
		const [bin, sub, op] = args;
		if (!bin) continue;
		const program = bin.split('/').pop();
		if (program && /^(?:bash|sh|zsh)$/.test(program) && /^-\w*c$/.test(sub ?? '') && op) {
			const inner = classify('bash', { command: op });
			if (inner) return { ...inner, command, target: 'unspecified' };
		}
		let kind: Kind | undefined;
		if (program === 'curl' && sendsRequest(args, true)) kind = 'send';
		if (program === 'mail' || program === 'sendmail') kind = 'send';
		if (program === 'gh' && (sub === 'issue' || sub === 'pr') && op === 'comment') kind = 'send';
		if (program === 'gh' && sub === 'api' && sendsRequest(args, false)) kind = 'send';
		if (program === 'rm' && args.some(a => /^(?:~|\$HOME|\$\{HOME\}|\/(?:Users|home|root))(?:\/|$)/.test(a.replaceAll('"', '')))) kind = 'delete';
		if (program === 'aws' && args.some((a, i) => a === 's3' && args[i + 1] === 'rm')) kind = 'delete';
		if (program === 'terraform' && (sub?.startsWith('-chdir=') ? op : sub) === 'apply') kind = 'deploy';
		if (program === 'docker' && (sub === 'image' ? op : sub) === 'push') kind = 'publish';
		// The optimizer drafts `bun <absolute script> apply <file> <index>`.
		// Match the script position only, not a preview or a quoted example.
		const script = program === 'bun' ? args.findIndex((a, i) => i > 0 && a !== 'run' && !a.startsWith('-')) : 0;
		if (script >= 0 && args[script + 1] === 'apply' && /(?:^|\/)optimize-rules\.ts$/.test(args[script]!)) kind = 'apply-rule';
		if (program === 'gh' && sub === 'pr' && op === 'merge') kind = 'merge';
		if (program === 'gh' && sub === 'release' && ['create','edit','delete','upload'].includes(op!)) kind = 'release';
		if (program === 'git' && sub === 'tag' && op && !['-l','--list','-v','--verify'].includes(op)) kind = 'tag';
		if (program === 'git' && sub === 'push') {
			if (args.some(a => /^(?:--all|--mirror)$/.test(a) || /^(?:\+)?(?:[^:]*:)?(?:refs\/heads\/)?main$/.test(a))) kind = 'push-main';
			else if (args.some(a => /^(?:--tags|--follow-tags|tag)$|refs\/tags\//.test(a))) kind = 'tag';
		}
		if (['npm','pnpm','yarn','bun','cargo'].includes(program!) && sub === 'publish') kind = 'publish';
		if (program === 'deploy' || sub === 'deploy' || (sub === 'run' && op === 'deploy')) kind = 'deploy';
		if (!kind) continue;
		const repo = /^gh pr merge \d+ (?:-R|--repo) ([\w.-]+\/[\w.-]+)$/.exec(command)?.[1];
		return { kind, target: repo ?? 'unspecified', command };
	}
	return null;
}

export function warning(kind?: Kind): string {
	if (kind === 'deploy') return 'This goes live';
	return kind === 'release' || kind === 'publish' || kind === 'tag' || kind === 'delete' ? "This can't be undone" : '';
}

const fingerprint = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
function policy(root: string): Policy {
	const file = join(root, 'approvals.json');
	if (!existsSync(file)) return { gate: 'observe', rules: [] };
	const data = JSON.parse(readFileSync(file, 'utf8'));
	if (!['observe','enforce'].includes(data.gate) || !Array.isArray(data.rules) || (data.cards && !Array.isArray(data.cards))) throw new Error('Invalid approval policy');
	return data;
}

// Serialize Hub decisions and concurrent bot/subagent claims. A busy or stale
// lock must never turn an unreadable policy into permission to run.
function change(root: string, apply: (p: Policy) => void) {
	const file = join(root, 'approvals.json');
	const lock = file + '.lock';
	writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
	try {
		const p = policy(root);
		apply(p);
		const tmp = file + '.' + randomUUID();
		writeFileSync(tmp, JSON.stringify(p, null, 2) + '\n', {mode: 0o600});
		renameSync(tmp, file);
	} finally { unlinkSync(lock); }
}

type Card = { id: string; botId: string; approval?: { command?: string; sessionId?: string } };
export function decide(root: string, card: Card, choice: 'send' | 'always' | 'cancel') {
	const { command, sessionId } = card.approval ?? {};
	if (!command || !sessionId) throw new Error('Missing command or thread');
	const action = classify('bash', { command });
	change(root, p => {
		const cards = p.cards ??= [];
		const id = fingerprint(card.botId, sessionId, card.id);
		if (cards.some(c => c.id === id)) throw new Error('Already answered');
		if (choice === 'always') {
			if (!action || action.target === 'unspecified') throw new Error('No single target');
			p.rules.push({ bot: card.botId, kind: action.kind, target: action.target });
		}
		const key = fingerprint(card.botId, sessionId, command);
		for (const c of cards) if (c.key === key && c.state === 'approved') c.state = 'used';
		cards.push({id, key, at: Date.now(), state: choice === 'cancel' ? 'cancelled' : choice === 'always' ? 'used' : 'approved'});
	});
}

type Row = Pick<TernBotFeedItem, 'id' | 'botId' | 'side' | 'author' | 'text' | 'approval'>;

// A failed notification can be retried through the outbox. A second tap must
// never grant the same command again, even after restarting the Hub.
export function hubApprovals(root: string, rows: readonly Row[]) {
	const states = approvalStates(rows);
	if (!rows.some(row => row.approval?.command)) return states;
	const decisions = new Map(policy(root).cards?.map(c => [c.id, c.state]));
	for (const row of rows) {
		if (!row.approval?.command || !row.approval.sessionId) continue;
		const state = decisions.get(fingerprint(row.botId, row.approval.sessionId, row.id));
		if (state) states.set(row.id, state === 'cancelled' ? 'cancelled' : 'approved');
		else if (states.get(row.id) !== 'edited') states.set(row.id, 'pending');
	}
	return states;
}

export function answerCard(root: string, item: Row, choice: 'send' | 'always' | 'cancel') {
	if (!item.approval) throw new Error('Missing card');
	if (item.approval.command) decide(root, item, choice);
	return approvalReply(choice === 'cancel' ? 'cancel' : 'send', item.approval.action, item.id);
}

export function canDraft(root: string, bot: string, session: string, command: string, messages: {author:string; text:string; createdAt:string}[]) {
	const key = fingerprint(bot, session, command);
	const last = policy(root).cards?.findLast(c => c.key === key);
	return last?.state !== 'cancelled' || messages.some(m => /^You\b/.test(m.author) && !/^(?:Cancelled:|Approved:|\[from @|\[Forwarded from @)/i.test(m.text.trim()) && Date.parse(m.createdAt) > last.at);
}

export function checkGate(root: string, bot: string, session: string, action: Action) {
	const { kind, target, command } = action;
	const reason = `Needs approval: ${kind} ${target}. Call draft_for_approval with this exact command, then end your turn.`;
	let observe = false;
	try {
		const p = policy(root);
		observe = p.gate === 'observe';
		if (target === 'eval' && !observe) return {block:true, reason:'Run this action separately with bash so the exact command can be approved.'};
		if (target !== 'unspecified' && target !== 'eval' && p.rules.some(r => r.bot === bot && r.kind === kind && r.target === target)) return;
		const key = fingerprint(bot, session, command);
		const match = p.cards?.findLast(c => c.key === key);
		if (target !== 'eval' && match?.state === 'approved') {
			change(root, fresh => {
				const card = fresh.cards?.findLast(c => c.key === key);
				if (!card || card.id !== match.id || card.state !== 'approved') throw new Error('Approval changed');
				card.state = 'used';
			});
			return;
		}
		if (observe) {
			appendFileSync(join(root,'gate.jsonl'), JSON.stringify({ at:new Date().toISOString(), bot, session, kind, target, wouldBlock:true })+'\n', {mode:0o600});
			return;
		}
	} catch {
		if (observe) return;
		return {block:true, reason:'Approval state unavailable. Stop and ask the owner to check approvals.json.'};
	}
	return { block: true, reason };
}

export function registerGate(pi: {on(name:string, cb:(event:Record<string,unknown>)=>unknown):void}, root:string, identity:()=>{bot:string;session:string}|undefined) {
	pi.on('tool_call', event => {
		const action = classify(String(event.toolName), event.input);
		if (!action) return;
		const who = identity();
		if (who) return checkGate(root, who.bot, who.session, action);
	});
}
