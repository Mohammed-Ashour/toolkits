import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';

const exec = promisify(execFile);
const BIDI = '\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069';
export const clean = (s: string) => stripVTControlCharacters(s).replace(new RegExp(`[\\p{Cc}${BIDI}]`, 'gu'), ' ').trim();
/** Like clean, but keeps line breaks: for descriptions and comment bodies. */
export const cleanBlock = (s: string) => stripVTControlCharacters(s)
  .replace(new RegExp(`[^\\S\\n]*\\n[^\\S\\n]*`, 'g'), '\n')
  .replace(new RegExp(`[^\\P{Cc}\\n]|[${BIDI}]`, 'gu'), ' ')
  .replace(/\n{3,}/g, '\n\n').trim();
export const keyPattern = /^[A-Z][A-Z0-9_]*-\d+$/;
export type Ticket = { key: string; id: string; title: string; status: string; active: boolean; priority: string; assignee: string; labels: string[]; description: string };

function prose(node: any): string {
  if (typeof node === 'string') return node;
  if (node?.type === 'hardBreak') return '\n';
  const inline = node?.type === 'paragraph' || node?.type === 'heading';
  return node?.text ?? node?.attrs?.text ?? (node?.content ?? []).map(prose).join(inline ? '' : '\n');
}
export function formatComments(page: any): string[] {
  const entries = Array.isArray(page) ? page : page?.comments;
  if (!Array.isArray(entries)) throw Error('Unexpected Jira comments response.');
  return entries.map((c: any) => {
    const name = typeof c.author === 'string' ? c.author : c.author?.displayName;
    return clean(name || 'Unknown author') + ' · ' + cleanBlock(prose(c.body));
  });
}
export async function comments(key: string) {
  if (!keyPattern.test(key)) throw Error('Invalid Jira key');
  const result = await cli('workitem','comment','list','--key',key,'--order','-created','--limit','20','--json');
  return formatComments(JSON.parse(result));
}
function ticket(item: any): Ticket {
  if (!keyPattern.test(item.key)) throw Error('Unexpected issue key');
  const f = item.fields ?? {};
  return { key: item.key, id: item.id, title: clean(f.summary ?? ''), status: clean(f.status?.name ?? '—'),
    labels: Array.isArray(f.labels) ? f.labels.map(clean).filter(Boolean) : [],
    assignee: clean(f.assignee?.displayName || 'Unassigned'),
    active: f.status?.statusCategory?.key === 'indeterminate', priority: clean(f.priority?.name ?? '—'),
    description: cleanBlock(prose(f.description)) };
}
/** List results: one malformed issue is skipped instead of failing the whole list. */
function tickets(items: any): Ticket[] {
  if (!Array.isArray(items)) throw Error('Unexpected Jira search response.');
  return items.flatMap((item) => { try { return [ticket(item)]; } catch { return []; } });
}
async function cli(...args: string[]) {
  try {
    return (await exec('acli', ['jira', ...args], { timeout: 25000, maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (err: any) {
    throw Error(clean(err.stderr || 'Jira unavailable. Check acli jira auth status.').slice(0, 180));
  }
}
export async function site() {
  const host = (await cli('auth', 'status')).match(/Site:\s*(?:https:\/\/)?([\w.-]+\.atlassian\.net)\b/i)?.[1];
  if (!host) throw Error('Check acli jira auth status: no Jira Cloud site found.');
  return host;
}
const fields = 'key,summary,status,priority,assignee,labels';
export function lookupJql(query: string) {
  const term = query.trim();
  if (!term) return 'created >= "1970-01-01" ORDER BY updated DESC';
  if (term.startsWith('#')) {
    const label = term.slice(1);
    if (!label || label.length > 255 || /[\s"\\\p{Cc}]/u.test(label)) throw Error('Enter a single Jira label after #.');
    return 'labels = "' + label + '" ORDER BY updated DESC';
  }
  if (keyPattern.test(term.toUpperCase())) return 'key = ' + term.toUpperCase();
  const words = term.match(/[\p{L}\p{N}]+/gu);
  if (!words || words.length > 10 || term.length > 160) throw Error('Enter a ticket key or up to ten summary words.');
  return words.map(word => 'summary ~ "' + word + '*"').join(' AND ') + ' ORDER BY updated DESC';
}
export async function browse(query: string): Promise<Ticket[]> {
  const json = await cli('workitem','search','--jql',lookupJql(query),'--fields',fields,'--limit','100','--json');
  return tickets(JSON.parse(json));
}
export async function assigned(sprint = false): Promise<Ticket[]> {
  const jql = 'assignee = currentUser() AND statusCategory != Done' + (sprint ? ' AND sprint IN openSprints()' : '') + ' ORDER BY priority DESC, updated DESC';
  return tickets(JSON.parse(await cli('workitem', 'search', '--jql', jql, '--fields', fields, '--paginate', '--json')));
}
export async function view(key: string) {
  if (!keyPattern.test(key)) throw Error('Invalid Jira key');
  return ticket(JSON.parse(await cli('workitem', 'view', key, '--fields', fields + ',description', '--json')));
}
export async function move(host: string, before: Ticket, target: string, api = { site, view, cli }) {
  const current = await api.view(before.key);
  if (await api.site() !== host || current.key !== before.key || current.id !== before.id || current.status !== before.status || current.title !== before.title)
    throw Error('Site or ticket changed. Refresh and confirm again.');
  let failure = '';
  try {
    await api.cli('workitem', 'transition', '--key', before.key, '--status', target, '--yes');
  } catch (err: any) { failure = err.message; }
  let after: Ticket;
  try {
    if (await api.site() !== host) throw Error();
    after = await api.view(before.key);
    if (after.id !== before.id) throw Error();
  } catch { throw Error('Result unknown. Check Jira before retrying.'); }
  if (after.status.toLowerCase() !== target.toLowerCase()) throw Error(`${before.key} now reads ${after.status}. ${failure || 'Check Jira before retrying.'}`);
  return after;
}
