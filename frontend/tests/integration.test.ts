import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import { createRouter, createMemoryHistory } from 'vue-router';
import ArcoVue, { Dropdown, Modal, Select } from '@arco-design/web-vue';
import { useConsole } from '../src/store';
import { clearRevision, onUnauthorized } from '../src/api';
import { canProjectAction, parseRoster } from '../src/domain';
import Overview from '../src/views/Overview.vue';
import Projects from '../src/views/Projects.vue';
import Members from '../src/views/Members.vue';
import Roles from '../src/views/Roles.vue';
import Luopan from '../src/views/Luopan.vue';
import LogDrawer from '../src/components/LogDrawer.vue';
import type { Project, RolesData } from '../src/types';

const project: Project = { id:'gateway',name:'Baoluo Gateway',host:'ailab',cwd:'D:/test',tags:[],host_online:true,status:'running',external:false,manage:'own',port:9090 };
const data: RolesData = { users:[{name:'member',displayName:'测试成员',role:'member',running:false,stale:false}], roles:[{name:'member',holders:1,isProtected:true,isAdmin:false,featureStates:{search:{enabled:true}},entitlementSources:{effective:{allow:{},dailyLimits:{}},allowSources:{},dailyLimitSources:{}}}], features:[{id:'search',name:'搜索工具',description:'允许成员搜索',kind:'tool'}],defaultRole:'member',adminRoles:[],writable:true,catalogReady:true,catalog:{keys:[{key:'image.size',module:'image',moduleNameZh:'出图',axisNameZh:'尺寸',values:['2K','4K']}]} };
beforeEach(() => { setActivePinia(createPinia()); clearRevision(); onUnauthorized(() => {}); });
afterEach(() => { useConsole().reset(); vi.restoreAllMocks(); });
it('keeps project operations available when every Gateway API is unavailable', async () => {
  vi.spyOn(globalThis,'fetch').mockImplementation(async input => {
    const path=String(input);
    if(path.startsWith('/api/baoluo/'))return new Response('{"detail":"网关不可用"}',{status:503});
    return new Response(JSON.stringify(path==='/api/projects' ? [project] : path==='/api/hosts' ? [{id:'ailab',name:'服务机',online:true}] : []));
  });
  const store=useConsole();await store.refresh();
  expect(store.projects[0].name).toBe('Baoluo Gateway');
  expect(store.roles).toBeNull();
  expect(store.errors.gateway).toBe('网关不可用');
  expect(canProjectAction(store.projects[0],'restart')).toBe(true);
});
it('ignores a delayed response after logout, so prior account data cannot reappear', async () => {
  let resolve!: (response:Response)=>void;
  vi.spyOn(globalThis,'fetch').mockImplementation(input=>String(input)==='/api/projects' ? new Promise(done=>{resolve=done;}) : Promise.resolve(new Response('[]')));
  const store=useConsole();const request=store.refreshConsole();store.reset();
  resolve(new Response(JSON.stringify([project])));await request;
  expect(store.projects).toEqual([]);
});
it('updates stale host and task state when the agent disconnects and prevents observe-mode writes', () => {
  const store=useConsole();store.hosts=[{id:'ailab',name:'服务机',online:true}];store.projects=[project];
  store.tasks=[{Name:'task',Path:'/',host:'ailab',host_online:true,State:'Ready'}];
  store.applyMessage({type:'host_status',host_id:'ailab',online:false});
  expect(canProjectAction(store.projects[0],'start')).toBe(false);
  expect(store.tasks[0].host_online).toBe(false);
  expect(canProjectAction({...project,host_online:true,manage:'observe'},'restart')).toBe(false);
});
it('parses Excel-style member imports without losing non-ASCII display names', () => {
  expect(parseRoster('# 注释\nAlice\t张三\tmember\nbob，李四\n\n')).toEqual([{name:'alice',displayName:'张三',role:'member'},{name:'bob',displayName:'李四'}]);
});
async function render(component:any) {
  const pinia=createPinia();setActivePinia(pinia);
  const store=useConsole();store.username='operator';store.projects=[{...project}];store.hosts=[{id:'ailab',name:'服务机',online:true}];store.roles=structuredClone(data);store.gateway={tenants:[],gateway:{maxActive:5,uptime:'1 小时',idleTimeout:'30 分钟',listen:':9090',tenantRoot:'D:/test'}};
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',component}]});
  await router.push('/');await router.isReady();
  const wrapper=mount(component,{global:{plugins:[pinia,router,ArcoVue]}});
  await flushPromises();return {wrapper,store};
}
it('requests a default password reset for a member with a password', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
  const { wrapper, store } = await render(Members);
  vi.spyOn(store, 'refreshBaoluo').mockResolvedValue();
  store.roles!.users[0]!.hasPassword = true;
  await flushPromises();
  wrapper.findComponent(Dropdown).vm.$emit('select', 'password');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/users/member' && init?.method === 'PUT');
  expect(request).toBeDefined();
  expect(JSON.parse(String(request![1]!.body))).toEqual({ resetDefaultPassword: true });
  wrapper.unmount();
});
it('renders real Arco table columns and actual service rows in the overview', async () => {
  const {wrapper}=await render(Overview);
  expect(wrapper.findAll('th').map(node=>node.text())).toContain('服务');
  expect(wrapper.findAll('td').map(node=>node.text()).join(' ')).toContain('Baoluo Gateway');
  expect(wrapper.text()).not.toContain('示意数据');
  wrapper.unmount();
});
it('shows preferred services first in the grouped project list through search and status updates', async () => {
  const {wrapper,store}=await render(Projects);
  const services=['workbench','dsh-web','comfyui-neo','dsh-gateway'];
  store.projects=services.map(id=>({...project,id,name:id}));
  await flushPromises();
  const names=()=>wrapper.findAll('.table-name').map(node=>node.text());
  expect(names()).toEqual(['dsh-gateway','dsh-web','workbench','comfyui-neo']);
  expect(store.projects.map(p=>p.id)).toEqual(services);
  await wrapper.find('input[aria-label="搜索项目"]').setValue('dsh');
  await flushPromises();
  expect(names()).toEqual(['dsh-gateway','dsh-web']);
  expect(wrapper.findAll('.service-group-heading')).toHaveLength(1);
  store.applyMessage({type:'project_state',project_id:'dsh-gateway',state:{status:'stopped'}});
  await flushPromises();
  expect(names()).toEqual(['dsh-gateway','dsh-web']);
  await wrapper.find('input[aria-label="搜索项目"]').setValue('');
  await flushPromises();
  expect(names()).toEqual(['dsh-gateway','dsh-web','workbench','comfyui-neo']);
  wrapper.unmount();
});
it('searches purpose across groups, hides empty groups and never offers observe-mode lifecycle actions', async () => {
  const {wrapper,store}=await render(Projects);
  store.projects=[{...project,id:'baidu-ocr',name:'OCR'}, {...project,id:'postgres',name:'Database',manage:'observe'}, {...project,id:'new-service',name:'New'}];
  await flushPromises();
  const observe=wrapper.find('[data-service-id="postgres"]');
  expect(observe.text()).toContain('仅观察');
  expect(observe.findAll('button').map(b=>b.text())).toEqual(['日志','详情']);
  await wrapper.find('input[aria-label="搜索项目"]').setValue('文字识别');
  await flushPromises();
  expect(wrapper.findAll('.service-name').map(n=>n.text())).toEqual(['OCR']);
  expect(wrapper.findAll('.service-group-heading')).toHaveLength(1);
  await wrapper.find('input[aria-label="搜索项目"]').setValue('no-match');
  await flushPromises();
  expect(wrapper.findAll('.service-group')).toHaveLength(0);
  expect(wrapper.text()).toContain('没有匹配的服务');
  wrapper.unmount();
});
it('shows ports directly on service rows, handles missing ports and reflects live changes', async () => {
  const {wrapper,store}=await render(Projects);
  store.projects=[{...project,id:'dsh-gateway',port:8090}, {...project,id:'workbench',port:undefined}, {...project,id:'worker',port:0}, {...project,id:'other',port:65535}];
  await flushPromises();
  const port=(id:string)=>wrapper.find('[data-service-id="'+id+'"] .service-port').text();
  expect(port('dsh-gateway')).toBe('端口 :8090');
  expect(port('workbench')).toBe('端口 —');
  expect(port('worker')).toBe('端口 —');
  expect(port('other')).toBe('端口 :65535');
  expect(wrapper.text()).not.toContain('undefined');
  expect(wrapper.text()).not.toContain('D:/test');
  store.applyMessage({type:'project_state',project_id:'dsh-gateway',state:{port:8091}});
  await flushPromises();
  expect(port('dsh-gateway')).toBe('端口 :8091');
  wrapper.unmount();
});
it('shows technical details only in the dialog and applies live status changes to open details', async () => {
  const {wrapper,store}=await render(Projects);
  store.projects=[{...project,id:'dsh-gateway',name:'Technical Gateway',name_zh:'网关',cwd:'preview/path',pid:1234}];
  await flushPromises();
  expect(wrapper.text()).not.toContain('preview/path');
  expect(wrapper.text()).not.toContain('Technical Gateway');
  const details=wrapper.find('button[aria-label="网关 · 详情"]');
  await details.trigger('click');await flushPromises();
  expect(document.body.textContent).toContain('preview/path');
  expect(document.body.textContent).toContain('1234');
  store.applyMessage({type:'project_state',project_id:'dsh-gateway',state:{status:'stopped'}});
  await flushPromises();
  expect(document.body.textContent).toContain('已停止');
  const close=[...document.body.querySelectorAll('button')].find(b=>b.textContent==='关闭详情')!;
  close.click();await flushPromises();
  expect((wrapper.findComponent(Projects).vm as any).detailsVisible).toBe(false);
  await details.trigger('click');await flushPromises();
  expect(document.body.textContent).toContain('Technical Gateway');
  wrapper.unmount();
});
it('filters grouped services by host and status and reacts when a service changes state',async()=>{
  const {wrapper,store}=await render(Projects);
  store.hosts.push({id:'local',name:'本机',online:true});
  store.projects=[{...project,id:'dsh-gateway'}, {...project,id:'workbench',host:'local',status:'stopped'}, {...project,id:'minio',manage:'observe'}];
  await flushPromises();
  const [hosts,status]=wrapper.findAllComponents(Select);
  hosts.vm.$emit('update:modelValue','local');await flushPromises();
  expect(wrapper.findAll('.service-row').map(n=>n.attributes('data-service-id'))).toEqual(['workbench']);
  hosts.vm.$emit('update:modelValue','');status.vm.$emit('update:modelValue','running');await flushPromises();
  expect(wrapper.findAll('.service-row')).toHaveLength(2);
  store.applyMessage({type:'project_state',project_id:'dsh-gateway',state:{status:'stopped'}});await flushPromises();
  expect(wrapper.findAll('.service-row').map(n=>n.attributes('data-service-id'))).toEqual(['minio']);
  status.vm.$emit('update:modelValue','');await flushPromises();
  store.applyMessage({type:'host_status',host_id:'local',online:false});await flushPromises();
  expect(wrapper.find('[data-service-id="workbench"] button[aria-label$="启动"]').attributes('disabled')).toBeDefined();
  wrapper.unmount();
});
it('keeps stop and restart behind confirmation and preserves busy-state action protection',async()=>{
  const {wrapper,store}=await render(Projects);
  store.projects=[{...project,id:'dsh-gateway',name:'网关',host_online:true,status:'running'}];await flushPromises();
  const confirm=vi.spyOn(Modal,'confirm').mockReturnValue({close:vi.fn(),update:vi.fn()} as any);
  const fetcher=vi.spyOn(globalThis,'fetch');
  await wrapper.find('button[aria-label="网关 · 停止"]').trigger('click');
  expect(confirm.mock.calls[0][0].title).toBe('停止 网关');
  expect(fetcher).not.toHaveBeenCalled();
  await wrapper.find('button[aria-label="网关 · 重启"]').trigger('click');
  expect(confirm.mock.calls[1][0].title).toBe('重启 网关');
  expect(fetcher).not.toHaveBeenCalled();
  store.applyMessage({type:'project_state',project_id:'dsh-gateway',state:{status:'starting'}});await flushPromises();
  expect(wrapper.find('button[aria-label="网关 · 启动"]').attributes('disabled')).toBeDefined();
  wrapper.unmount();
});
it('filters members by login name and preserves the library table and action controls', async () => {
  const {wrapper}=await render(Members);
  expect(wrapper.findAll('td').map(node=>node.text()).join(' ')).toContain('测试成员');
  await wrapper.find('input[aria-label="搜索成员"]').setValue('does-not-exist');
  await flushPromises();
  expect(wrapper.findAll('td').map(node=>node.text()).join(' ')).not.toContain('测试成员');
  wrapper.unmount();
});
it('shows initial credentials after generating a member link and refreshes password status', async () => {
  const {wrapper,store}=await render(Members);
  const refresh=vi.spyOn(store,'refreshBaoluo').mockResolvedValue();
  vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({links:[{
    name:'member',displayName:'测试成员',url:'http://lan.example:9090/__gw/link?t=token',expiresAt:1_800_000_000_000,initialPassword:'11111111',
  }]})));
  try {
    await wrapper.findAll('button').find(button=>button.text()==='登录链接')!.trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('账户名：member');
    expect(document.body.textContent).toContain('初始密码：11111111');
    expect(refresh).toHaveBeenCalledOnce();
  } finally { wrapper.unmount(); }
});
it('stages permission edits until explicit save, then sends the full role feature map with If-Match', async () => {
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async (input,opts)=>{
    const path=String(input);
    if(opts?.method==='PUT')return new Response('{}',{headers:{etag:'"after"'}});
    if(path.endsWith('/capability-review'))return new Response('{"roles":[]}',{headers:{etag:'"before"'}});
    return new Response(JSON.stringify(path.endsWith('/roles') ? data : path.endsWith('/settings') ? {template:{path:''},luopan:{enabled:false,lanes:[]},users:[],runtime:{}} : path.endsWith('/status') ? {tenants:[],gateway:{}} : []),{headers:{etag:'"before"'}});
  });
  const {wrapper,store}=await render(Roles);
  await import('../src/api').then(({api})=>api('/api/baoluo/roles'));
  await wrapper.find('[role="switch"]').trigger('click');
  expect(wrapper.text()).toContain('未保存');
  expect(fetcher.mock.calls.filter(([,opts])=>opts?.method==='PUT')).toHaveLength(0);
  const save=wrapper.findAll('button').find(button=>button.text()==='保存权限')!;
  await save.trigger('click');await flushPromises();
  const write=fetcher.mock.calls.find(([,opts])=>opts?.method==='PUT')!;
  expect(write[0]).toBe('/api/baoluo/roles/member/features');
  expect(JSON.parse(String(write[1]?.body))).toEqual({features:{search:false}});
  expect(new Headers(write[1]?.headers).get('if-match')).toBe('"before"');
  store.reset();wrapper.unmount();
});
it('shows one role, keeps the matrix behind 高级, and opens members with that role selected', async () => {
  vi.spyOn(globalThis,'fetch').mockImplementation(async ()=>new Response('{"roles":[]}',{headers:{etag:'"r"'}}));
  const pinia=createPinia();setActivePinia(pinia);
  const store=useConsole();
  store.roles=structuredClone(data);
  store.roles.users=[{name:'member',displayName:'测试成员',role:'member',running:true,stale:true},{name:'ada',displayName:'艾达',role:'admin',running:false,stale:false}];
  store.roles.roles=[{...data.roles[0]!,featureStates:{search:{enabled:true,partial:true}}},{name:'admin',holders:1,isProtected:true,isAdmin:true,featureStates:{search:{enabled:true}},entitlementSources:data.roles[0]!.entitlementSources}];
  store.roles.defaultRole='member';store.roles.adminRoles=['admin'];
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/baoluo/roles',component:Roles},{path:'/baoluo/users',component:Members},{path:'/baoluo/status',component:{template:'<div />'}}]});
  await router.push('/baoluo/roles');await router.isReady();
  const wrapper=mount(Roles,{global:{plugins:[pinia,router,ArcoVue]}});
  await flushPromises();
  expect(wrapper.text()).toContain('业务管理员');
  expect(wrapper.text()).toContain('harness.defaultRole');
  expect(wrapper.text()).toContain('admin.roles');
  expect(wrapper.text()).toContain('gateway.config.yaml');
  expect(wrapper.text()).toContain('DSH_GATEWAY_DATA');
  expect(wrapper.text()).toContain('1 位成员的配置待生效');
  expect(wrapper.text()).toContain('测试成员');
  expect(wrapper.text()).not.toContain('艾达');
  expect(wrapper.text()).toContain('部分');
  await wrapper.findAll('button.role-pick-item').find(button=>button.text().includes('admin'))!.trigger('click');
  expect(wrapper.text()).toContain('艾达');
  expect(wrapper.text()).not.toContain('测试成员');
  await wrapper.findAll('a,button').find(node=>node.text()==='在成员页查看')!.trigger('click');
  await flushPromises();
  expect(router.currentRoute.value.path).toBe('/baoluo/users');
  expect(router.currentRoute.value.query.role).toBe('admin');
  await wrapper.findAll('button').find(button=>button.text()==='高级')!.trigger('click');
  expect(wrapper.text()).toContain('保存时提交该角色的全部功能开关');
  expect(wrapper.text()).toContain('member');
  await wrapper.findAll('button').find(button=>button.text()==='查看租户状态')!.trigger('click');
  await flushPromises();
  expect(router.currentRoute.value.path).toBe('/baoluo/status');
  wrapper.unmount();
});
it('preselects the member role filter from the page query', async () => {
  const pinia=createPinia();setActivePinia(pinia);
  const store=useConsole();
  store.roles=structuredClone(data);
  store.roles.users=[{name:'member',displayName:'测试成员',role:'member',running:false,stale:false},{name:'ada',displayName:'艾达',role:'admin',running:false,stale:false}];
  store.roles.roles=[data.roles[0]!,{name:'admin',holders:1,isProtected:true,isAdmin:true,featureStates:{},entitlementSources:data.roles[0]!.entitlementSources}];
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/baoluo/users',component:Members}]});
  await router.push({path:'/baoluo/users',query:{role:'member'}});await router.isReady();
  const wrapper=mount(Members,{global:{plugins:[pinia,router,ArcoVue]}});
  await flushPromises();
  const text=wrapper.findAll('td').map(node=>node.text()).join(' ');
  expect(text).toContain('测试成员');
  expect(text).not.toContain('艾达');
  wrapper.unmount();
});
it('posts a capability review and hides the entry once nothing is left', async () => {
  let reviewsFetched=0;
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async (input,opts)=>{
    const path=String(input);
    if(opts?.method==='POST')return new Response('{"ok":true}',{headers:{etag:'"after"'}});
    if(path.endsWith('/capability-review')){
      reviewsFetched+=1;
      const body=reviewsFetched>=3?{roles:[]}:{roles:[{name:'member',isAdmin:false,changes:[{kind:'feature-added',key:'search',label:'搜索工具',defaultOn:false}]}]};
      return new Response(JSON.stringify(body),{headers:{etag:'"before"'}});
    }
    return new Response('[]',{headers:{etag:'"before"'}});
  });
  const {wrapper}=await render(Roles);
  expect(wrapper.text()).toContain('未审阅的新版本变更');
  await wrapper.findAll('button').find(button=>button.text()==='按角色确认')!.trigger('click');
  await flushPromises();
  expect(document.body.textContent).toContain('搜索工具：新功能，默认关闭');
  const confirm=[...document.body.querySelectorAll('button')].find(button=>button.textContent==='确认已审阅');
  expect(confirm).toBeTruthy();
  confirm!.dispatchEvent(new MouseEvent('click',{bubbles:true}));
  await flushPromises();
  const post=fetcher.mock.calls.find(([,opts])=>opts?.method==='POST')!;
  expect(post[0]).toBe('/api/baoluo/roles/member/capability-review');
  expect(new Headers(post[1]?.headers).get('if-match')).toBe('"before"');
  expect(wrapper.text()).not.toContain('未审阅的新版本变更');
  wrapper.unmount();
});
it('preserves the Gateway default-workspace semantics when saving a Luopan recipient', async () => {
  const {wrapper,store}=await render(Luopan);
  const settings={template:{path:'',source:'config',configPath:''},luopan:{enabled:true,lanes:[{name:'main',scopePrefixes:['reports'],recipients:[{user:'member',workspaceName:'Reports'}]}]},users:data.users,runtime:{}};
  store.settings=structuredClone(settings);
  await flushPromises();
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,options)=>{
    if(options?.method==='PUT')return new Response('{"restart":[]}');
    const path=String(input);
    return new Response(JSON.stringify(path.endsWith('/roles') ? data : path.endsWith('/settings') ? settings : path.endsWith('/status') ? {tenants:[],gateway:{}} : []));
  });
  await wrapper.find('input[aria-label="main 工作区 1"]').setValue('');
  await wrapper.findAll('button').find(button=>button.text()==='保存收件人')!.trigger('click');
  await flushPromises();
  const write=fetcher.mock.calls.find(([,options])=>options?.method==='PUT')!;
  expect(write[0]).toBe('/api/baoluo/settings/luopan/main');
  expect(JSON.parse(String(write[1]?.body))).toEqual({recipients:[{user:'member',workspaceName:''}]});
  wrapper.unmount();
});
it('allows picks recipients but does not offer report backfill for picks', async () => {
  const {wrapper,store}=await render(Luopan);
  store.settings={template:{path:'',source:'config',configPath:''},luopan:{enabled:true,lanes:[{name:'picks',scopePrefixes:[],recipients:[{user:'member',workspaceName:'Reports'}]},{name:'main',scopePrefixes:['reports'],recipients:[{user:'member',workspaceName:'Reports'}]}]},users:data.users,runtime:{}};
  await flushPromises();
  expect(wrapper.find('input[aria-label="picks 工作区 1"]').exists()).toBe(true);
  expect(wrapper.find('[aria-label="picks 历史报告补发"]').exists()).toBe(false);
  expect(wrapper.find('[aria-label="main 历史报告补发"]').exists()).toBe(true);
  wrapper.unmount();
});
it('backfills only a saved, registered recipient and displays per-batch results', async () => {
  const {wrapper,store}=await render(Luopan);
  store.settings={template:{path:'',source:'config',configPath:''},luopan:{enabled:true,lanes:[{name:'main',scopePrefixes:['reports'],recipients:[{user:'member',workspaceName:'Reports'},{user:'ghost',workspaceName:'Reports'}]}]},users:data.users,runtime:{}};
  const job={id:'job-1',lane:'main',user:'member',startDate:'2026-11-01',endDate:'2026-11-02',status:'completed',counts:{delivered:1,duplicate:1,failed:1},results:[{batchId:'batch-a',beijingTime:'2026-11-01 10:00',status:'delivered'},{batchId:'batch-b',beijingTime:'2026-11-01 11:00',status:'duplicate'},{batchId:'batch-c',beijingTime:'2026-11-02 12:00',status:'failed',error:'unavailable'}]};
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async (input)=>new Response(JSON.stringify(String(input).includes('backfill-preview') ? {ok:true,user:'member',lane:'main',startDate:job.startDate,endDate:job.endDate,total:3,fingerprint:'fingerprint-1'} : {ok:true,job})));
  await flushPromises();
  const select=wrapper.findAllComponents(Select).find(item=>item.props('placeholder')==='选择收件人')!;
  expect(select.exists()).toBe(true);
  select.vm.$emit('update:modelValue','ghost');await flushPromises();
  expect(wrapper.findAll('button').find(button=>button.text()==='查询近两天报告')!.attributes('disabled')).toBeDefined();
  select.vm.$emit('update:modelValue','member');await flushPromises();
  await wrapper.findAll('button').find(button=>button.text()==='查询近两天报告')!.trigger('click');await flushPromises();
  expect(wrapper.text()).toContain('找到 3 个批次');
  await wrapper.findAll('button').find(button=>button.text()==='确认补发')!.trigger('click');await flushPromises();
  expect(fetcher.mock.calls[1][0]).toBe('/api/baoluo/settings/luopan/main/backfill');
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({user:'member',fingerprint:'fingerprint-1'});
  expect(wrapper.text()).toContain('补发 1 条，已有 1 条，失败 1 条');
  expect(wrapper.text()).toContain('batch-c：失败（unavailable）');
  wrapper.unmount();
});
it('keeps a running backfill locked when polling fails and lets the operator recheck', async () => {
  const {wrapper,store}=await render(Luopan);
  store.settings={template:{path:'',source:'config',configPath:''},luopan:{enabled:true,lanes:[{name:'main',scopePrefixes:['reports'],recipients:[{user:'member',workspaceName:'Reports'}]}]},users:data.users,runtime:{}};
  const job={id:'job-1',lane:'main',user:'member',startDate:'2026-11-01',endDate:'2026-11-02',status:'running',counts:{delivered:0,duplicate:0,failed:0},results:[]};
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async (input,options)=>{
    if (String(input).includes('backfill-preview')) return new Response(JSON.stringify({user:'member',lane:'main',startDate:job.startDate,endDate:job.endDate,total:1,fingerprint:'fingerprint-1'}));
    if (options?.method==='POST') return new Response(JSON.stringify({job}));
    if (fetcher.mock.calls.length===3) return new Response('{"detail":"网关重启"}',{status:503});
    return new Response('{"detail":"任务不存在"}',{status:404});
  });
  await flushPromises();
  wrapper.findAllComponents(Select).find(item=>item.props('placeholder')==='选择收件人')!.vm.$emit('update:modelValue','member');await flushPromises();
  await wrapper.findAll('button').find(button=>button.text()==='查询近两天报告')!.trigger('click');await flushPromises();
  await wrapper.findAll('button').find(button=>button.text()==='确认补发')!.trigger('click');await flushPromises();
  await vi.waitFor(()=>expect(wrapper.text()).toContain('无法查询补发进度'),{timeout:4000,interval:50});
  expect(wrapper.findAll('button').find(button=>button.text()==='查询近两天报告')!.attributes('disabled')).toBeDefined();
  await wrapper.findAll('button').find(button=>button.text()==='重新查询')!.trigger('click');await flushPromises();
  expect(fetcher.mock.calls[3][0]).toBe('/api/baoluo/settings/luopan/backfill/job-1');
  expect(wrapper.text()).toContain('任务已失效');
  expect(wrapper.findAll('button').find(button=>button.text()==='查询近两天报告')!.attributes('disabled')).toBeUndefined();
  wrapper.unmount();
});
it('asks the operator to recheck when the preview expires before submitting', async () => {
  const {wrapper,store}=await render(Luopan);
  store.settings={template:{path:'',source:'config',configPath:''},luopan:{enabled:true,lanes:[{name:'main',scopePrefixes:['reports'],recipients:[{user:'member',workspaceName:'Reports'}]}]},users:data.users,runtime:{}};
  vi.spyOn(globalThis,'fetch').mockImplementation(async (_input,options)=>options?.method==='POST'
    ? new Response('{"detail":"预览已失效，请重新预览后再补发"}',{status:400})
    : new Response(JSON.stringify({user:'member',lane:'main',startDate:'2026-11-01',endDate:'2026-11-02',total:1,fingerprint:'old'})));
  await flushPromises();
  wrapper.findAllComponents(Select).find(item=>item.props('placeholder')==='选择收件人')!.vm.$emit('update:modelValue','member');await flushPromises();
  await wrapper.findAll('button').find(button=>button.text()==='查询近两天报告')!.trigger('click');await flushPromises();
  await wrapper.findAll('button').find(button=>button.text()==='确认补发')!.trigger('click');await flushPromises();
  expect(wrapper.text()).toContain('预览已失效，请重新预览后再补发');
  expect(wrapper.findAll('button').some(button=>button.text()==='确认补发')).toBe(false);
  wrapper.unmount();
});
it('closes SSE log streams on drawer close and ignores stale errors after switching tenants', async () => {
  const original=globalThis.EventSource;
  const streams:any[]=[];
  class Source {
    onmessage:any=null; onerror:any=null; close=vi.fn();
    constructor(public url:string){streams.push(this);}
  }
  vi.stubGlobal('EventSource',Source);
  const {wrapper,store}=await render(LogDrawer);
  store.log={kind:'tenant',id:'first',title:'first'};
  await flushPromises();
  const oldError=streams[0].onerror;
  store.log={kind:'tenant',id:'second',title:'second'};
  await flushPromises();
  expect(streams[0].close).toHaveBeenCalledOnce();
  oldError();
  expect(streams[1].close).not.toHaveBeenCalled();
  store.log=null;await flushPromises();
  expect(streams[1].close).toHaveBeenCalledOnce();
  wrapper.unmount();vi.stubGlobal('EventSource',original);
});
