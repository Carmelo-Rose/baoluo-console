import { expect, it } from 'vitest';
import { groupProjects, servicePresentation } from '../src/project-presentation';
import type { Project } from '../src/types';
const projects=(ids:string[])=>ids.map(id=>({id} as Project));

it('groups all registered services exactly once, prioritizes DSH and keeps unknown IDs in Other',()=>{
  const ids=['workbench','workbench-mono-worker','radio-globe','comfyui-neo','baidu-ocr','smart-erase','network-sms','hr-assistant','luopan-api','video-toolbox-gateway','dsh-web','dsh-gateway','minio','postgres','mono-server','llama-server-qwen3','qwen36-llama-swap'];
  const input=projects(ids),groups=groupProjects(input);
  expect(groups.map(g=>[g.id,g.projects.length])).toEqual([['dsh',2],['workbench',2],['media',4],['business',3],['model',3],['storage',2],['other',1]]);
  expect(groups[0].projects.map(p=>p.id)).toEqual(['dsh-gateway','dsh-web']);
  expect(groups.flatMap(g=>g.projects)).toHaveLength(17);
  expect(new Set(groups.flatMap(g=>g.projects.map(p=>p.id))).size).toBe(17);
  expect(input.map(p=>p.id)).toEqual(ids);
  expect(servicePresentation({id:'radio-globe'}).group).toBe('other');
  expect(servicePresentation({id:'new-service'}).group).toBe('other');
  expect(servicePresentation({id:'toString'}).group).toBe('other');
});

it('hides empty groups and retains configuration order within non-DSH groups',()=>{
  expect(groupProjects([])).toEqual([]);
  const groups=groupProjects(projects(['smart-erase','comfyui-neo','new-service']));
  expect(groups.map(g=>g.id)).toEqual(['media','other']);
  expect(groups[0].projects.map(p=>p.id)).toEqual(['smart-erase','comfyui-neo']);
});
