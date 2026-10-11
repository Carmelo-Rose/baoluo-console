import { expect, it } from 'vitest';
import { prioritizeProjects } from '../src/project-order';

it('prioritizes DSH services without changing the source order or row identities', () => {
  const projects = ['workbench', 'comfyui-neo', 'dsh-web', 'minio', 'dsh-gateway', 'postgres'].map(id => ({ id }));
  const original = [...projects];
  const rows = prioritizeProjects(projects);
  expect(rows.map(p => p.id)).toEqual(['dsh-gateway', 'dsh-web', 'workbench', 'comfyui-neo', 'minio', 'postgres']);
  expect(projects).toEqual(original);
  expect(rows[0]).toBe(projects[4]);
});

it('keeps unknown services stable and supports an empty or customized preference list', () => {
  const projects = [{ id: 'new-service' }, { id: 'workbench' }, { id: 'dsh-web' }];
  expect(prioritizeProjects(projects).map(p => p.id)).toEqual(['dsh-web', 'new-service', 'workbench']);
  expect(prioritizeProjects(projects, [])).toEqual(projects);
  expect(prioritizeProjects(projects, ['missing', 'workbench']).map(p => p.id)).toEqual(['workbench', 'new-service', 'dsh-web']);
});
