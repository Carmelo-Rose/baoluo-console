export const base = '/api/announcements';
export const mediaUrl = (hash: string | null) => hash ? base + '/media/' + hash : '';
export type Slot = 'video' | 'poster' | 'sample';
export type Verdict = 'approve' | 'rework' | 'skip';
export interface Asset { hash: string; name: string; ext: string; size: number; actor: string; at: string }
export interface Feature {
  id: string; title: string; summary: string; titleEn: string; summaryEn: string;
  selected: boolean; mode: 'draft' | 'live' | 'reuse'; reason: string; access: string;
  steps: string[]; estimate: string; source: string; entry: string; recipe: string;
  action: 'none' | 'open' | 'template' | 'example'; templateId: string; parameters: Record<string,string>;
  video: string | null; poster: string | null; sample: string | null;
  digest?: string; decision?: {actor:string;at:string;verdict:Verdict;comment:string;digest:string;origin?:string;reviewedOn?:string} | null;
}
export interface Edition {
  date:string; candidate:string; base:string; revision:number; layout:'card'|'dialog';
  items:Feature[]; updated?:string; actor?:string; archived?:boolean;
}
export interface Change { revision:number;actor:string;at:string;feature:string;action:string;comment:string }
export const modes = { draft:'操作录制', reuse:'复用真实结果', live:'实录 · 消耗模型额度' };
export const labels = { approve:'已采用', rework:'待返工', skip:'已跳过' };
export const actions = { none:'隐藏按钮', open:'打开商品套图', template:'选中套图模板', example:'新建独立示例会话' };
export function blank(): Feature {
  return { id:'', title:'', summary:'', titleEn:'', summaryEn:'', selected:false, mode:'draft', reason:'', access:'',
    steps:[], estimate:'', source:'', entry:'', recipe:'manual', action:'none', templateId:'', parameters:{},
    video:null,poster:null,sample:null };
}
export function payload(doc: Edition) {
  return { revision:doc.revision, candidate:doc.candidate, base:doc.base, layout:doc.layout,
    items:doc.items.map(({digest,decision,...row})=>row) };
}
export function stateOf(item:Feature) {
  if (!item.selected) return '未选中';
  return item.decision ? labels[item.decision.verdict] : item.video && item.poster ? '待审核' : '待制作';
}
export const approved = (doc:Edition) => doc.items.filter(i=>i.selected && i.decision?.verdict==='approve').length;
export const selected = (doc:Edition) => doc.items.filter(i=>i.selected).length;
export function presentation(doc:Edition,library:Asset[]=[]) {
  const pages = doc.items.filter(i=>i.selected && i.video && i.poster && i.decision?.verdict!=='skip').map(i=>({
    id:i.id, title:{zh:i.title,en:i.titleEn||i.title}, summary:{zh:i.summary,en:i.summaryEn||i.summary},
    video:mediaUrl(i.video)+(library.some(a=>a.hash===i.video&&a.ext==='gif')?'?type=.gif':''), poster:mediaUrl(i.poster),
    action:i.action==='none'?undefined:{kind:i.action,templateId:i.templateId,parameters:i.parameters,imageUrl:mediaUrl(i.sample)},
  }));
  return {date:isStudio(doc)?new Date().toLocaleDateString('sv-SE'):doc.date,layout:doc.layout,pages};
}
export const isStudio=(doc:Edition)=>doc.date.startsWith('studio-');
export interface Receipt {date:string;digests:Record<string,string>}
export function readyClips(docs:Edition[],receipts:Receipt[]) {
  const seen=new Set<string>();
  return docs.flatMap(doc=>doc.items.flatMap(item=>{
    const digest=item.digest;
    if(!digest||!item.selected||item.decision?.verdict!=='approve'||item.decision.origin||
      item.decision.digest!==digest||seen.has(digest))return [];
    seen.add(digest);
    const dates=receipts.filter(r=>r.digests[item.id]===digest).map(r=>r.date);
    return [{doc,item,digest,dates}];
  }));
}
