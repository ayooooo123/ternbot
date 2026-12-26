import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const label = 'grok-bot-release';
const changelog = 'https://grok.com/product/bot/changelog';
const news = 'https://grok.com/news';

async function page(url, fetchPage) {
  const response = await fetchPage(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.text()).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

export async function signals(fetchPage = fetch) {
  const [history, articles] = await Promise.all([page(changelog, fetchPage), page(news, fetchPage)]);
  const text = history.replace(/<[^>]*>|&nbsp;/gi, ' ').replace(/\s+/g, ' ');
  const marker = /Updated ([A-Z][a-z]{2,8} \d{1,2}, \d{4})\s*(?:·|&middot;|&#183;)\s*(\d+) updates?\b/.exec(text);
  if (!marker || !Number.isFinite(Date.parse(marker[1]))) throw new Error('Missing Updated marker');
  const links = articles.matchAll(/\bhref\s*=\s*["'](?:https:\/\/grok\.com)?\/news\/([a-z0-9-]+)(?=[/?#"'])/gi);
  const slugs = [...new Set(Array.from(links, m => m[1]).filter(s => s.includes('grok-bot')))].sort();
  if (!slugs.length) throw new Error('No Grok Bot news links');
  return { date: marker[1], count: Number(marker[2]), slugs };
}

export function issue(state, previous) {
  const json = JSON.stringify(state);
  if (previous) {
    const saved = /^<!-- watcher: (.+) -->$/m.exec(previous.body ?? '');
    if (!saved) throw new Error('Missing previous watcher state');
    if (JSON.stringify(JSON.parse(saved[1])) === json) return null;
  }
  return {
    title: `Grok Bot release: ${state.date}`,
    labels: [label],
    body: [previous ? `Changed since #${previous.number}` : 'Baseline',
      `[Changelog](${changelog}): ${state.date} · ${state.count} updates`,
      ...state.slugs.map(slug => `- ${news}/${slug}`), '', `<!-- watcher: ${json} -->`].join('\n'),
  };
}

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 30000 });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const state = await signals();
  const repo = process.env.GITHUB_REPOSITORY;
  const path = `repos/${repo}/issues`;
  const pages = JSON.parse(gh('api', '--paginate', '--slurp', `${path}?state=all&labels=${label}&creator=github-actions%5Bbot%5D&sort=created&direction=desc&per_page=100`));
  const previous = pages.flat().find(i => !i.pull_request && i.user.login === 'github-actions[bot]');
  const draft = issue(state, previous);
  if (draft) {
    if (!previous) gh('label', 'create', label, '--repo', repo, '--force', '--color', '405ebb');
    const result = execFileSync('gh', ['api', path, '--method', 'POST', '--input', '-'], {
      input: JSON.stringify(draft), encoding: 'utf8', timeout: 30000,
    });
    console.log(JSON.parse(result).html_url);
  } else console.log('No change');
}
