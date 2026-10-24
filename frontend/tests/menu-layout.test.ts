import { expect, it } from 'vitest';
import { applyMenuLayout, moveTo, parseMenuLayout, toMenuLayout, type MenuGroupDef } from '../src/menu-layout';

const defaults: MenuGroupDef[] = [
  { id: 'top', pinned: true, items: [{ key: '/overview' }] },
  { id: 'a', title: 'A', items: [{ key: '/a1' }, { key: '/a2' }, { key: '/a3' }] },
  { id: 'b', title: 'B', items: [{ key: '/b1' }, { key: '/b2' }] },
];
const ids = (groups: MenuGroupDef[]) => groups.map(g => g.id);
const keys = (group: MenuGroupDef) => group.items.map(i => i.key);

it('returns the default order without a saved layout and does not share arrays with the defaults', () => {
  const result = applyMenuLayout(defaults, null);
  expect(ids(result)).toEqual(['top', 'a', 'b']);
  result[1].items.pop();
  expect(defaults[1].items).toHaveLength(3);
});

it('applies saved group and item order, keeping the pinned group first', () => {
  const result = applyMenuLayout(defaults, { groups: ['b', 'top', 'a'], items: { a: ['/a3', '/a1', '/a2'] } });
  expect(ids(result)).toEqual(['top', 'b', 'a']);
  expect(keys(result[2])).toEqual(['/a3', '/a1', '/a2']);
  expect(keys(result[1])).toEqual(['/b1', '/b2']);
});

it('ignores stale saved keys and keeps new pages in their default slot after the known ones', () => {
  const result = applyMenuLayout(defaults, { groups: ['gone', 'b'], items: { a: ['/a3', '/removed'] } });
  expect(ids(result)).toEqual(['top', 'b', 'a']);
  expect(keys(result[2])).toEqual(['/a3', '/a1', '/a2']);
});

it('round-trips through toMenuLayout and rejects malformed storage', () => {
  const arranged = applyMenuLayout(defaults, { groups: ['b', 'a'], items: { b: ['/b2', '/b1'] } });
  const saved = toMenuLayout(arranged);
  expect(saved.groups).toEqual(['b', 'a']);
  expect(ids(applyMenuLayout(defaults, parseMenuLayout(JSON.stringify(saved))))).toEqual(['top', 'b', 'a']);
  expect(parseMenuLayout(null)).toBeNull();
  expect(parseMenuLayout('{oops')).toBeNull();
  expect(parseMenuLayout('{"groups":1,"items":{}}')).toBeNull();
  expect(parseMenuLayout('{"groups":["a",2],"items":{"a":"x"}}')).toEqual({ groups: ['a'], items: { a: [] } });
});

it('moveTo puts the dragged entry into the drop target slot in either direction', () => {
  expect(moveTo(['x', 'y', 'z'], 0, 2)).toEqual(['y', 'z', 'x']);
  expect(moveTo(['x', 'y', 'z'], 2, 0)).toEqual(['z', 'x', 'y']);
  expect(moveTo(['x', 'y'], 1, 1)).toEqual(['x', 'y']);
  expect(moveTo(['x', 'y'], 5, 0)).toEqual(['x', 'y']);
});
