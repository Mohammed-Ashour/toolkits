import { fuzzyFilter, Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Ticket } from './client.ts';

export type State = { board: boolean; scope: 'mine' | 'all' | 'sprint'; query: string; filter: string; selected?: string; detail?: Ticket };
type Source = {
  load(scope: State['scope'], query: string, force: boolean): Promise<{list: Ticket[]; stale?: boolean}>;
  details(key: string): Promise<Ticket>;
  thread(key: string): Promise<string[]>;
};
const tabs = {mine:'My tickets', all:'All Jira', sprint:'Sprint'};
export function filtered(tickets: Ticket[], state: State) {
  if (state.filter.startsWith('#')) {
    return fuzzyFilter(tickets.filter(i => i.labels?.length), state.filter.slice(1), i => i.labels.join(' '));
  }
  return fuzzyFilter(tickets, state.filter, i => [i.key,i.title,i.status,i.assignee,...(i.labels ?? [])].join(' '));
}
const pad = (text: string, width: number) => {
  const clipped = truncateToWidth(text, Math.max(1, width));
  return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)));
};
export function dashboard(ctx: ExtensionContext, tickets: Ticket[], state: State, pinned: string, stale: boolean, source: Source) {
  let detail = state.detail, thread: string[] | undefined, previousDetail: Ticket | undefined;
  const queries = new Map<State['scope'], string>([[state.scope, state.query]]);
  const failedRefreshes = new Set<State['scope']>();
  const lookup = new Input({prompt: 'Jira › ', placeholder: 'Key, #label or summary prefixes (blank: recent)'});
  let busy = '', error = '', disposed = false;
  const input = new Input({prompt: '/ ', placeholder: 'Key, title, status, assignee or #label'});
  let searching = false, previous = state.filter, previousIndex = 0;
  let items: Ticket[], groups: Ticket[][], ordered: Ticket[];
  function rank() {
    items = filtered(tickets,state);
    const byStatus = new Map<string, Ticket[]>();
    for (const item of items) {
      if (!byStatus.has(item.status)) byStatus.set(item.status, []);
      byStatus.get(item.status)!.push(item);
    }
    groups = [...byStatus.values()].sort((a,b) => Number(b[0].active) - Number(a[0].active));
    ordered = state.filter ? items : groups.flat();
  }
  rank();
  let index = Math.max(0, ordered!.findIndex(i => i.key === state.selected));
  let scroll = 0, limit = 0;
  return ctx.ui.custom<string>((tui, theme, _, done) => {
    const dim = (s: string) => theme.fg('dim', s);
    const accent = (s: string) => theme.fg('accent', s);
    const heading = (g: Ticket[]) => theme.fg(/block/i.test(g[0].status) ? 'error' : g[0].active ? 'accent' : 'muted', `${g[0].active ? '●' : '○'} ${g[0].status}  ${g.length}`);
    let split = false, previewFocus = false, offset = 0, maxOffset = 0;
    let previewKey = '', preview: Ticket | undefined, previewError = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const details = new Map<string, Promise<Ticket>>();
    function read(key: string) {
      const cached = details.get(key);
      if (cached) return cached;
      const request = source.details(key);
      details.set(key,request);
      request.catch(() => { if (details.get(key) === request) details.delete(key); });
      return request;
    }
    function selectPreview(key: string) {
      if (previewKey === key) return;
      clearTimeout(timer);
      previewKey = key;
      preview = undefined;
      previewError = '';
      offset = maxOffset = 0;
      if (!key) return;
      timer = setTimeout(async () => {
        const request = read(key);
        try {
          const result = await request;
          if (disposed || key !== previewKey || details.get(key) !== request) return;
          preview = result;
        } catch {
          if (disposed || key !== previewKey || details.has(key)) return;
          previewError = 'Preview unavailable. Press Enter to retry.';
        }
        tui.requestRender();
      }, details.has(key) ? 0 : 250);
    }
    async function wait<T>(label: string, work: () => Promise<T>, apply: (value: T) => void, fail?: () => void) {
      busy = label;
      tui.requestRender();
      try {
        const value = await work();
        if (!disposed) apply(value);
      } catch (e) {
        if (!disposed) { error = String(e); fail?.(); }
      } finally {
        busy = '';
        if (!disposed) tui.requestRender();
      }
    }
    function change(scope: State['scope'], query = queries.get(scope) ?? '', mode: 'switch' | 'refresh' | 'lookup' = 'switch') {
      const refresh = mode === 'refresh';
      void wait((refresh ? 'Refreshing ' : 'Loading ') + tabs[scope] + '…',
        () => source.load(scope,query,mode !== 'switch'), result => {
          if (mode !== 'switch') {
            details.clear();
            selectPreview('');
          }
          previewFocus = false;
          tickets = result.list;
          if (mode !== 'switch') failedRefreshes.delete(scope);
          stale = !!result.stale || failedRefreshes.has(scope);
          state.scope = scope;
          state.query = query;
          queries.set(scope, query);
          if (!refresh) state.filter = '';
          rank();
          index = Math.max(0,ordered.findIndex(i=>i.key === (refresh ? state.selected : pinned)));
          state.selected = ordered[index]?.key;
        }, () => {
          if (refresh) { stale = true; failedRefreshes.add(scope); }
        });
    }
    return {
      invalidate() {},
      dispose() { disposed = true; clearTimeout(timer); details.clear(); },
      handleInput(data: string) {
        if (busy) {
          if (matchesKey(data,'escape') || data === 'q') { disposed = true; done('back'); }
          return;
        }
        error = '';
        if (lookup.focused) {
          if (matchesKey(data,'escape')) lookup.focused = false;
          else if (matchesKey(data,'enter')) {
            lookup.focused = false;
            change('all',lookup.getValue().trim(),'lookup');
          } else lookup.handleInput(data);
          tui.requestRender();
          return;
        }
        if (searching) {
          if (matchesKey(data,'escape') || matchesKey(data,'enter')) {
            if (matchesKey(data,'escape')) {
              state.filter = previous;
              rank();
              index = previousIndex;
            }
            searching = input.focused = false;
          } else if (matchesKey(data,'down') || matchesKey(data,'up')) {
            index = Math.max(0, Math.min(ordered.length-1,index + (matchesKey(data,'down') ? 1 : -1)));
          } else {
            input.handleInput(data);
            const query = input.getValue().trim();
            if (state.filter !== query) {
              state.filter = query;
              rank();
              index = 0;
            }
          }
          state.selected = ordered[index]?.key;
          tui.requestRender();
          return;
        }
        if (split && !detail && matchesKey(data,'tab')) {
          previewFocus = !previewFocus;
          tui.requestRender();
          return;
        }
        if (previewFocus && !detail) {
          const delta = matchesKey(data,'up') || data === 'k' ? -1 : matchesKey(data,'down') || data === 'j' ? 1 : 0;
          if (delta || matchesKey(data,'escape')) {
            offset = Math.max(0,Math.min(maxOffset,offset + delta));
            if (!delta) previewFocus = false;
            tui.requestRender();
            return;
          }
          previewFocus = false;
        }
        if (!detail && data === '/') {
          previous = state.filter;
          previousIndex = index;
          input.setValue(previous);
          searching = input.focused = true;
          tui.requestRender();
          return;
        }
        if (matchesKey(data, 'escape') || data === 'q') {
          if (thread) { thread = undefined; detail = previousDetail; }
          else if (detail) detail = state.detail = undefined;
          else return done('back');
          scroll = 0;
          tui.requestRender();
          return;
        }
        const step = matchesKey(data,'up') || data === 'k' ? -1 : matchesKey(data,'down') || data === 'j' ? 1 : 0;
        if (thread && !step) return;
        if (detail) scroll = Math.max(0, Math.min(limit, scroll + step));
        else {
          index = Math.max(0, Math.min(ordered.length - 1, index + step));
          const dx = matchesKey(data,'left') ? -1 : matchesKey(data,'right') ? 1 : 0;
          if (dx && !state.filter && ordered.length) {
            const next = groups[groups.findIndex(g => g.includes(ordered[index])) + dx];
            if (next) index = ordered.indexOf(next[0]);
          }
          state.selected = ordered[index]?.key;
          if (data === 'v') state.board = !state.board;
          if (data === 'g') {
            lookup.setValue(state.query);
            lookup.focused = true;
          }
          if (data === 'a' || data === 's') {
            const target = data === 'a' ? 'all' : 'sprint';
            return change(state.scope === target ? 'mine' : target);
          }
          if (data === 'r') return change(state.scope,state.query,'refresh');
          if (ordered.length && matchesKey(data,'enter')) {
            const key = ordered[index].key;
            return void wait('Loading ' + key + '…', () => read(key), item => {
              detail = state.detail = item;
              scroll = 0;
            });
          }
        }
        const item = detail ?? ordered[index];
        if (!thread && item && data === 'c') {
          return void wait('Loading comments…', () => source.thread(item.key), lines => {
            previousDetail = detail;
            detail = item;
            thread = lines;
            scroll = 0;
          });
        }
        if (item && ['o','p','t','w'].includes(data)) return done(data);
        tui.requestRender();
      },
      render(width: number) {
        const w = Math.max(1, width - 4), height = Math.max(2, Math.min(30, tui.terminal.rows - 13));
        const current = detail ?? ordered[index];
        split = !state.board && !detail && !!current && w >= 100 && height >= 10;
        if (!split) previewFocus = false;
        selectPreview(split && !busy && !lookup.focused ? current.key : '');
        const leftWidth = split ? Math.floor(w * 0.45) : w;
        const label = state.scope === 'all' ? 'All Jira · ' + (state.query || 'recent') + ' (max 100)' : state.scope === 'sprint' ? 'Current sprint' : 'Assigned to me';
        const title = detail ? [detail.key,detail.status,detail.assignee,detail.priority].join(' · ') : label + '  ' + items.length + (state.filter && !searching ? '   / ' + state.filter : '');
        const rows = [theme.bold(accent('◆ Jira   ') + title) + (stale ? theme.fg('warning', '   stale') : ''), dim('─'.repeat(w))];
        const bar = (Object.keys(tabs) as State['scope'][]).map(s => s === state.scope ? accent('● ' + tabs[s]) : dim(tabs[s])).join('   ');
        rows.splice(1,0,bar);
        if (busy) rows[2] = accent('◌ ' + busy);
        if (error) rows[2] = theme.fg('error',error);
        if (lookup.focused) rows.push(...lookup.render(w));
        if (searching) rows.push(...input.render(w));
        const bodyStart = rows.length;
        const marker = (i: Ticket) => i === current ? accent('▸ ') : '  ';
        const key = (i: Ticket) => (i.key === pinned ? '★ ' : '') + i.key;
        const tags = (i: Ticket) => (i.labels ?? []).map(label => '#' + label).join(' ');
        const ticketRow = (i: Ticket, line: string) => {
          const labels = tags(i);
          const room = labels && !split ? Math.min(visibleWidth(labels), Math.floor(w / 3)) : 0;
          const left = room ? pad(line, w - room - 4) : line;
          return marker(i) + (i === current ? theme.bold(accent(left)) : left)
            + (room ? '  ' + theme.fg('success', truncateToWidth(labels,room)) : '');
        };
        if (detail) {
          const body = thread
            ? [theme.bold('Recent comments · newest first (up to 20)'), '',
                ...(thread.length ? thread.flatMap(line => [...wrapTextWithAnsi(line,w), '']) : ['No comments.'])]
            : [...wrapTextWithAnsi(theme.bold(detail.title),w),
                ...wrapTextWithAnsi(tags(detail) ? theme.fg('success',tags(detail)) : dim('No labels'),w), '', ...wrapTextWithAnsi(detail.description || 'No description.', w)];
          limit = Math.max(0,body.length-height);
          scroll = Math.min(scroll,limit);
          rows.push(...body.slice(scroll,scroll+height));
        } else if (!items.length) rows.push(searching ? 'No local matches.' : 'No matches. / fuzzy search · g search Jira');
        else if (state.filter) {
          const start = Math.max(0, Math.min(items.length-height,index-Math.floor(height/2)));
          for (const i of items.slice(start,start+height)) {
            const line = key(i) + '  ' + i.title;
            rows.push(ticketRow(i,line));
          }
        } else if (state.board && w >= 54) {
          const count = Math.min(groups.length, Math.floor(w/27));
          const start = Math.max(0, groups.findIndex(g => g.includes(current)) - count + 1);
          const size = Math.floor(w/count), capacity = Math.floor((height-1)/3) || 1;
          const columns = groups.slice(start,start+count).map(g => {
            const offset = Math.max(0,g.indexOf(current)-capacity+1);
            return [heading(g), ...g.slice(offset,offset+capacity).flatMap(i => [
              marker(i) + theme.bold(key(i)) + dim(' · ' + i.priority),
              '  ' + (i === current ? accent(i.title) : i.title),
              '  ' + theme.fg('success',tags(i))
            ])];
          });
          for (let n=0;n<Math.min(height,Math.max(...columns.map(c=>c.length)));n++) rows.push(columns.map(c=>pad(c[n] ?? '',size-1)+' ').join(''));
        } else {
          const lines: string[] = [];
          let pos = 0;
          for (const g of groups) {
            lines.push(heading(g));
            for (const i of g) {
              if (i === current) pos = lines.length;
              const line = pad(key(i),Math.min(15,Math.floor(w/3))) + ' ' + i.title;
              lines.push(ticketRow(i,line));
            }
          }
          const start = Math.max(0,Math.min(lines.length-height,pos-Math.floor(height/2)));
          rows.push(...lines.slice(start,start+height));
        }
        if (split) {
          const left = rows.splice(bodyStart);
          const rightWidth = w - leftWidth - 3;
          const wrap = (s: string) => wrapTextWithAnsi(s,rightWidth);
          const info = [
            ...wrap(theme.bold(current.title)), '',
            ...wrap([current.status,current.priority].filter(Boolean).join(' · ')),
            ...wrap('Assignee   ' + current.assignee),
            ...(tags(current) ? wrap(theme.fg('success',tags(current))) : []),
            '', dim('Description'),
            ...wrap(preview ? preview.description || 'No description.' :
              previewError ? theme.fg('warning',previewError) : dim('Loading preview…'))
          ];
          maxOffset = Math.max(0,info.length - height + 1);
          offset = Math.min(offset,maxOffset);
          const position = maxOffset ? '  ' + (offset+1) + '/' + (maxOffset+1) : '';
          const right = [theme.bold((previewFocus ? accent : dim)('Preview · ' + current.key + position)),
            ...info.slice(offset,offset+height-1)];
          const divider = (previewFocus ? accent : dim)(' │ ');
          for (let n=0;n<height;n++) rows.push(pad(left[n] ?? '',leftWidth) + divider + pad(right[n] ?? '',rightWidth));
        }
        rows.push(dim('─'.repeat(w)));
        if (!detail && !split) rows.push(current ? `${current.status} · ${current.assignee} · ${current.priority} · ${current.title}` : '');
        const hints = busy ? 'Esc close' : lookup.focused ? 'Enter search Jira   Esc cancel' : searching ? '↑↓ select   Enter apply   Esc cancel' : thread ? '↑↓ scroll   Esc back' : detail
          ? 'c comments   w Pi drafts   t move   p pin   o open   ↑↓ scroll   Esc back'
          : (split ? (previewFocus ? 'Tab list   ↑↓ scroll   ' : 'Tab preview   ↑↓ select   ') : '') + `/ fuzzy   g search Jira   a ${state.scope === 'all' ? 'my tickets' : 'all Jira'}   s sprint   ↵ details   c comments   w drafts   t move   p pin   o open   v view   r refresh   Esc close`;
        rows.push(...wrapTextWithAnsi(dim(hints),w));
        return rows.map(row => '  ' + pad(row,w) + '  ');
      }
    };
  }, { overlay: true, overlayOptions: { width: '94%', maxHeight: '98%' }, blocked: { kind: 'question', message: 'Jira dashboard' } });
}
