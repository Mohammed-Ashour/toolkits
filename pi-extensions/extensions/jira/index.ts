import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { assigned, browse, clean, comments, keyPattern, move, site, view, type Ticket } from './client.ts';
import { draft } from './draft.ts';
import { dashboard, filtered, type State } from './dashboard.ts';

export default function jira(pi: ExtensionAPI) {
  let host = '', pin: string | undefined, branch = '', stale = true;
  let tickets: Ticket[] = [], timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined, generation = 0, failures = 0;
  const state: State = { board: false, scope: 'mine', query: '', filter: '' };
  const focus = () => pin ?? branch;
  function paint(ctx: ExtensionContext) {
    const active = tickets.filter(t => t.active).length;
    ctx.ui.setStatus('jira', `◆ Jira  ○ ${tickets.length-active} to do  ● ${active} active${stale ? ' · stale' : ''}`);
    const item = tickets.find(t => t.key === focus());
    ctx.ui.setWidget('jira', item ? [ctx.ui.theme.fg('accent', `◆ ${item.key} · ${item.status}  `) + item.title] : undefined);
  }
  async function checkSite() {
    const current = await site();
    if (host && host !== current) throw Error('Jira site changed. Reload Pi before continuing.');
    host = current;
  }
  async function detect(ctx: ExtensionContext) {
    const result = await pi.exec('git',['branch','--show-current'],{cwd:ctx.cwd,timeout:2500}).catch(()=>undefined);
    branch = result?.stdout.toUpperCase().match(/[A-Z][A-Z0-9_]*-\d+/)?.[0] ?? '';
  }
  function refresh(ctx: ExtensionContext) {
    if (pending) return pending;
    const token = generation;
    clearTimeout(timer);
    pending = (async () => {
      try {
        await checkSite();
        const next = await assigned();
        await detect(ctx);
        if (token !== generation) return;
        tickets = next;
        failures = 0;
        stale = false;
      } catch (e) {
        failures++;
        stale = true;
        throw e;
      } finally {
        if (token === generation) {
          pending = undefined;
          paint(ctx);
          timer = setTimeout(() => { void refresh(ctx).catch(()=>{}); }, 300000 * 2 ** Math.min(3,failures));
          timer.unref();
        }
      }
    })();
    return pending;
  }
  pi.on('session_start', (_,ctx) => {
    if (ctx.mode === 'tui') void refresh(ctx).catch(()=>{});
  });
  pi.on('session_shutdown', () => { generation++; clearTimeout(timer); pending = undefined; });
  pi.on('agent_end', async (_,ctx) => {
    if (!host || ctx.mode !== 'tui' || pin !== undefined) return;
    const token = generation;
    try { await detect(ctx); if (token === generation) paint(ctx); } catch { /* the session moved on */ }
  });
  async function run(raw: string, ctx: ExtensionContext) {
    if (ctx.mode !== 'tui') return;
    const arg = raw.trim().toUpperCase();
    if (arg === 'UNPIN') { pin = ''; paint(ctx); return; }
    if (arg === 'REFRESH' || stale || pending) {
      try { await refresh(ctx); }
      catch (e) { if (!tickets.length || arg === 'REFRESH') throw e; ctx.ui.notify(String(e),'warning'); }
    }
    if (arg === 'REFRESH') return ctx.ui.notify('Jira refreshed','info');
    if (arg.startsWith('PIN ')) {
      const key = arg.slice(4).trim();
      if (!tickets.some(i=>i.key===key)) throw Error('Choose an open ticket assigned to you.');
      pin = key; paint(ctx); return;
    }
    if (arg && arg !== 'SPRINT' && arg !== 'ALL' && !keyPattern.test(arg)) throw Error('Usage: /jira [all | sprint | KEY-123 | pin KEY-123 | unpin | refresh]');
    state.filter = '';
    state.selected = keyPattern.test(arg) ? arg : focus() || state.selected;
    const cache = new Map<State['scope'], { query: string; list: Ticket[]; stale?: boolean }>();
    const source = {
      async load(scope: State['scope'], query: string, force: boolean) {
        if (scope === 'mine') {
          if (force) await refresh(ctx);
          return {list: tickets, stale};
        }
        const cached = cache.get(scope);
        if (!force && cached?.query === query) return cached;
        await checkSite();
        const list = scope === 'all' ? await browse(query) : await assigned(true);
        const entry = {query, list, stale: false};
        cache.set(scope,entry);
        return entry;
      },
      // Previews are reads of a list already fetched from the checked site: no second acli call each time.
      async details(key: string) { return view(key); },
      async thread(key: string) { await checkSite(); return comments(key); },
    };
    state.scope = arg === 'ALL' ? 'all' : arg === 'SPRINT' ? 'sprint' : 'mine';
    state.query = '';
    if (state.scope !== 'mine') state.selected = undefined;
    state.detail = keyPattern.test(arg) ? await source.details(arg) : undefined;
    let snapshot = await source.load(state.scope,'',false);
    while (true) {
      const action = await dashboard(ctx,snapshot.list,state,focus(),!!snapshot.stale,source);
      if (!action || action === 'back') return;
      try {
        snapshot = await source.load(state.scope,state.query,false);
        const item = state.detail ?? snapshot.list.find(i=>i.key===state.selected);
        if (!item) continue;
        if (action === 'p') {
          if (!tickets.some(i=>i.key===item.key)) throw Error('Only open assigned tickets can be pinned.');
          pin = focus() === item.key ? '' : item.key; paint(ctx); continue;
        }
        await checkSite();
        if (action === 'w') {
          if (await draft(ctx,item,filtered(snapshot.list,state))) return;
          continue;
        }
        if (action === 'o') {
          const result = await pi.exec('open',[`https://${host}/browse/${item.key}`]);
          if (result.code) throw Error('Could not launch browser.');
        }
        if (action === 't') {
          const before = await view(item.key);
          const target = clean(await ctx.ui.input(`${before.key} · ${before.status} → destination status (exact name)`) ?? '');
          if (!target || target.toLowerCase() === before.status.toLowerCase()) continue;
          if (!await ctx.ui.confirm(`${host} · ${before.key} · ${before.title}`, `${before.status} → ${target}?`)) continue;
          try {
            const saved = await move(host,before,target);
            ctx.ui.notify(`${saved.key} → ${saved.status}`,'info');
          } finally {
            state.detail = undefined;
            cache.clear();
            await pending?.catch(()=>{});
            await refresh(ctx).catch(()=>ctx.ui.notify('List stale. Press r to refresh.','warning'));
            try { snapshot = await source.load(state.scope,state.query,false); }
            catch {
              state.scope = 'mine';
              state.query = state.filter = '';
              snapshot = {list:tickets, stale};
              ctx.ui.notify('View unavailable. Showing your assigned issues.', 'warning');
            }
          }
        }
      } catch (e) { ctx.ui.notify(String(e),'error'); }
    }
  }
  const open = (args: string, ctx: ExtensionContext) => run(args,ctx).catch(e=>ctx.ui.notify(String(e),'error'));
  pi.registerCommand('jira',{description:'Jira issues · all | sprint | KEY-123 | pin KEY-123 | unpin | refresh',handler:open});
  pi.registerShortcut('ctrl+shift+j',{description:'Open Jira dashboard',handler:ctx=>open('',ctx)});
}
