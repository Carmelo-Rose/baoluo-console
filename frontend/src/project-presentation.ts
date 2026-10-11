import type { Project } from './types';
import { prioritizeProjects } from './project-order';
// Presentation only. Unrecognized IDs remain in Other.
export const serviceGroups = [
  { id:'dsh', title:'常用 · DSH', icon:'gateway' },
  { id:'workbench', title:'工作台', icon:'desktop' },
  { id:'media', title:'图像与视频', icon:'image' },
  { id:'business', title:'业务与集成', icon:'link' },
  { id:'model', title:'模型服务', icon:'robot' },
  { id:'storage', title:'存储与数据库', icon:'storage' },
  { id:'other', title:'其他', icon:'apps' },
] as const;
type GroupId = typeof serviceGroups[number]['id'];
const services: Record<string,{group:GroupId;purpose:string;icon?:string}> = {
  'dsh-gateway':{group:'dsh',purpose:'DSH 网关服务',icon:'gateway'},
  'dsh-web':{group:'dsh',purpose:'DSH 浏览器界面',icon:'desktop'},
  workbench:{group:'workbench',purpose:'工作台应用'},
  'workbench-mono-worker':{group:'workbench',purpose:'工作台后台任务'},
  'comfyui-neo':{group:'media',purpose:'图像生成'},
  'baidu-ocr':{group:'media',purpose:'文字识别'},
  'smart-erase':{group:'media',purpose:'智能擦除工具'},
  'video-toolbox-gateway':{group:'media',purpose:'视频工具入口'},
  'network-sms':{group:'business',purpose:'短信 Webhook 接入'},
  'hr-assistant':{group:'business',purpose:'HR 业务助手'},
  'luopan-api':{group:'business',purpose:'罗盘 API 服务'},
  'mono-server':{group:'model',purpose:'Mono 模型服务'},
  'llama-server-qwen3':{group:'model',purpose:'Qwen3 模型推理'},
  'qwen36-llama-swap':{group:'model',purpose:'按需切换模型'},
  minio:{group:'storage',purpose:'对象存储'},
  postgres:{group:'storage',purpose:'数据库服务'},
};
export function servicePresentation(project:Pick<Project,'id'>) {
  return Object.hasOwn(services,project.id) ? services[project.id] : {group:'other' as const,purpose:'未分类服务'};
}
export function groupProjects(projects:readonly Project[]) {
  const ordered=prioritizeProjects(projects);
  return serviceGroups.map(group=>({...group,projects:ordered.filter(p=>servicePresentation(p).group===group.id)})).filter(group=>group.projects.length);
}
