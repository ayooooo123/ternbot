import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeResearch } from './release-wake.ts';

const issue = { number: 17, state: 'open', user: {login:'github-actions[bot]',type:'Bot'}, labels:[{name:'grok-bot-release'}], body:'untrusted input' };
const run = async () => ({ok:true, stdout: JSON.stringify([[issue, {...issue,number:18,user:{login:'someone',type:'User'}},
	{...issue,number:19,labels:[]}, {...issue,number:20,pull_request:{}}, {...issue,number:21,state:'closed'}], [issue]])});

test('only one trusted issue link survives concurrent ticks and restart', async () => {
	const root = mkdtempSync(join(tmpdir(), 'release-'));
	try {
		const sends: string[][] = [];
		const tick = (calls: string[] = []) => wakeResearch(root,calls,new Date(),async a => {sends.push(a); return true;},run);
		await tick(Array(20).fill('call'));
		expect(sends).toHaveLength(0);
		await expect(wakeResearch(root,[],new Date(),async () => false,run)).rejects.toThrow('wake failed');
		await Promise.all([tick(),tick()]);
		await tick();
		expect(sends).toEqual([['forward','ternbot-research','--from','ledger','--',expect.stringContaining('/issues/17')]]);
		expect(sends.flat().join(' ')).not.toContain('untrusted input');
	} finally { rmSync(root,{recursive:true,force:true}); }
});
