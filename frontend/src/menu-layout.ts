// Per-browser sidebar order. Only the order is stored: group membership, titles and
// visibility stay in code, so the breadcrumb (route.meta.group) never disagrees with the menu.
export interface MenuLayout { groups: string[]; items: Record<string, string[]> }
export interface MenuGroupDef<I extends { key: string } = { key: string }> { id: string; title?: string; pinned?: boolean; items: I[] }

export const menuLayoutStorageKey = 'baoluo-menu-layout';

export function parseMenuLayout(raw: string | null): MenuLayout | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || !Array.isArray(value.groups) || typeof value.items !== 'object' || !value.items) return null;
    const strings = (list: unknown) => Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string') : [];
    const items: Record<string, string[]> = {};
    for (const [id, keys] of Object.entries(value.items)) items[id] = strings(keys);
    return { groups: strings(value.groups), items };
  } catch { return null; }
}

function orderBy<T>(list: readonly T[], id: (v: T) => string, saved: readonly string[] | undefined): T[] {
  if (!saved?.length) return [...list];
  const rank = new Map(saved.map((key, index) => [key, index]));
  // Entries the saved layout has never seen (newly shipped pages) keep their default slot after the known ones.
  return list.map((v, index) => ({ v, index })).sort((a, b) => {
    const ra = rank.get(id(a.v)), rb = rank.get(id(b.v));
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.index - b.index;
  }).map(e => e.v);
}

export function applyMenuLayout<I extends { key: string }>(defaults: readonly MenuGroupDef<I>[], saved: MenuLayout | null): MenuGroupDef<I>[] {
  if (!saved) return defaults.map(g => ({ ...g, items: [...g.items] }));
  const pinned = defaults.filter(g => g.pinned);
  const movable = orderBy(defaults.filter(g => !g.pinned), g => g.id, saved.groups);
  return [...pinned, ...movable].map(g => ({ ...g, items: orderBy(g.items, i => i.key, saved.items[g.id]) }));
}

export function toMenuLayout(groups: readonly MenuGroupDef[]): MenuLayout {
  return { groups: groups.filter(g => !g.pinned).map(g => g.id), items: Object.fromEntries(groups.map(g => [g.id, g.items.map(i => i.key)])) };
}

// The dragged entry takes the slot of the one it is dropped on.
export function moveTo<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  if (from === to || from < 0 || to < 0 || from >= next.length || to >= next.length) return next;
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
}
