"""Loopback-only, in-memory implementation of the Console preview API."""
from __future__ import annotations

import copy
import argparse
from collections import defaultdict
from datetime import date, datetime, timezone
from pathlib import Path
from urllib.parse import urlparse
import json
import time

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
import uvicorn

from fixtures import (BJ, CATALOG, EXPERIENCE_MODULES, FEATURES, NOW, PEOPLE, ROOT, experience_flow,
                      experience_policy, experience_report, grsai_rows, initial_state,
                      usage_analytics, usage_report)

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
state = initial_state()
usage = usage_report()
logs = grsai_rows()
ACTOR = '预览管理员'
KEYS = ['sk-d1********1001','sk-d2********1002','sk-d3********1003','sk-d4********1004']
KEY_USERS = dict(zip(KEYS, ['linxiao','zhouning','chenke',None]))
MODELS = ['gpt-image-2.5','nano-banana-2','wan-3.0','gemini-3.8-flash']
SLOTS = ['conversation','imageToPrompt','videoToPrompt','dewuJudge','complianceVision','productAngle']
MODEL_CATALOG = [dict(id='qwen4-max',capabilities=['text','image','tools']),
                 dict(id='qwen3.8-max',capabilities=['text','image','video','tools']),
                 dict(id='deepseek-v4.1-flash',capabilities=['text','image','tools']),
                 dict(id='deepseek-v4-pro',capabilities=['text','tools'])]

def fail(code, detail):
    raise HTTPException(code, detail)

def stamp():
    return datetime.now(timezone.utc).isoformat()

def local_origin(origin):
    try:
        return urlparse(origin).hostname in ('127.0.0.1','localhost','::1')
    except ValueError:
        return False

@app.middleware('http')
async def isolate(request: Request, call_next):
    if request.client is None or request.client.host not in ('127.0.0.1','::1'):
        return JSONResponse(dict(detail='仅允许本机访问'), status_code=403)
    if request.headers.get('origin') and not local_origin(request.headers['origin']):
        return JSONResponse(dict(detail='仅允许本机来源'), status_code=403)
    # Block DNS rebinding when accessed directly. Vite proxies to 127.0.0.1.
    if not local_origin('http://' + request.headers.get('host','')):
        return JSONResponse(dict(detail='仅允许本机主机名'), status_code=403)
    response = await call_next(request)
    response.headers['Cache-Control'] = 'no-store'
    response.headers['X-Preview-Mode'] = 'isolated-memory'
    return response

def user(name):
    item = next((u for u in state['users'] if u['name']==name),None)
    if item is None: fail(404,'成员不存在')
    return item

def role(name):
    item=state['roles'].get(name)
    if item is None: fail(404,'角色不存在')
    return item

def chain(name):
    out=[]; seen=set()
    while name:
        if name in seen: fail(409,'角色继承循环')
        seen.add(name); out.append((name,role(name))); name=role(name)['base']
    return list(reversed(out))

def role_payload():
    roles=[]
    for name,entry in state['roles'].items():
        features={f['id']:dict(enabled=True) for f in FEATURES}
        quota=dict(allow={},dailyLimits={},resetTimezone='Asia/Shanghai')
        qsource={}; lsource={}; tzsource=dict(layer='shared')
        for current,layer in chain(name):
            source=dict(layer='role' if layer['protected'] else 'console',file=f'/preview/roles/{current}.yaml')
            for key,enabled in layer['features'].items():
                features[key]=dict(enabled=bool(enabled),source=source)
            if layer['quota'] is not None:
                quota=copy.deepcopy(layer['quota'])
                qsource={k:source for k in quota.get('allow',{})}
                lsource={k:source for k in quota.get('dailyLimits',{})}
                tzsource=source
        result=dict(name=name,holders=sum(u['role']==name for u in state['users']),isAdmin=name=='admin',
                    isProtected=entry['protected'],featureStates=features,
                    entitlementSources=dict(effective=quota,allowSources=qsource,dailyLimitSources=lsource,resetTimezoneSource=tzsource))
        if entry['base']: result['base']=entry['base']
        roles.append(result)
    return dict(users=state['users'],roles=roles,features=FEATURES,defaultRole='member',adminRoles=['admin'],
                writable=True,catalogReady=True,catalog=dict(keys=CATALOG))

def mark(action,target,summary):
    state['revision']+=1
    state['audit'].insert(0,dict(ts=stamp(),actor=ACTOR,action=action,target=target,summary=summary))

def mark_stale(names):
    affected=[]
    for u in state['users']:
        if u['role'] in names and u['running']:
            u['stale']=True; affected.append(u['name'])
    return affected

def gateway():
    tenants=[]
    for i,u in enumerate(state['users']):
        if u['running']:
            tenants.append(dict(user=u['name'],displayName=u['displayName'],role=u['role'],ready=True,stale=u['stale'],
                                activeSockets=(i%3)+1,idleFor=f'{i+2}m',port=19000+i,pid=4100+i))
    return dict(tenants=tenants,gateway=dict(maxActive=16,uptime='2d 4h',idleTimeout='30m',listen='127.0.0.1:18790',tenantRoot='/preview/tenants'))

def grsai_data(query):
    since=query.get('since','0000-01-01'); until=query.get('until','9999-12-31')
    try:
        start = int(datetime.fromisoformat(since+'T00:00:00+08:00').timestamp()) if since!='0000-01-01' else NOW-90*86400
        end = int(datetime.fromisoformat(until+'T23:59:59+08:00').timestamp()) if until!='9999-12-31' else NOW
    except ValueError:
        fail(400,'日期格式错误')
    if start>end: fail(400,'起始日期不能晚于结束日期')
    selected=[r for r in logs if since<=r['createTime'][:10]<=until]
    byday=defaultdict(lambda:dict(credits=0,consumedCredits=0,tasks=0,yuan=0))
    bymodel=defaultdict(lambda:dict(credits=0,consumedCredits=0,tasks=0,yuan=0))
    bykey=defaultdict(int); total=0
    for r in selected:
        _,age,index=r['logKey'].split('-')
        key=KEYS[(int(age)+int(index))%len(KEYS)]; bykey[key]+=r['credits']
        for bucket in (byday[r['createTime'][:10]],bymodel[r['model']]):
            bucket['credits']+=r['credits']; bucket['consumedCredits']+=r['credits']; bucket['tasks']+=1
            bucket['yuan']=bucket['consumedCredits']/20000
        total+=r['credits']
    days=[dict(date=k,**v) for k,v in sorted(byday.items())]
    models=[dict(model=k,name=k,category='image',sharePct=round(v['consumedCredits']/total*100,1) if total else 0,**v) for k,v in sorted(bymodel.items())]
    totals=dict(consumedCredits=total,credits=total,yuan=total/20000,tasks=len(selected),keys=len(bykey),days=len(days),models=len(models))
    keys=[]
    for k,v in bykey.items():
        binding=state['bindings'].get(k,dict(tenant=KEY_USERS[k],label='试用' if not KEY_USERS[k] else ''))
        keys.append(dict(apikey=k,tenant=binding['tenant'],label=binding['label'],consumedCredits=v,yuan=v/20000))
    grouped={}
    for k in keys:
        group=k['tenant'] or k['label'] or '未绑定'
        row=grouped.setdefault(group,dict(group=group,tenant=k['tenant'],label=k['label'],consumedCredits=0,yuan=0,keys=[]))
        row['consumedCredits']+=k['consumedCredits'];row['yuan']+=k['yuan'];row['keys'].append(k['apikey'])
    tenants=list(grouped.values())
    return selected,dict(since=start,until=end,
                         source='aggregate',creditsPerYuan=20000,totals=totals,byDay=days,byModel=models,byKey=keys,byTenant=tenants,aggregateRows=len(selected))

def model_config(test=False):
    route=dict(provider='qianwen-plan',model='qwen3.8-max')
    return dict(models=MODEL_CATALOG,providers=[dict(id='qianwen-plan',label='千问 Plan',models=MODEL_CATALOG,credentialConfigured=False)],
                routes={s:state['test_model_routes' if test else 'model_routes'].get(s,route if s=='conversation' else None) for s in SLOTS},credentialConfigured=False)

def selection():
    route=dict(provider='qianwen-plan',model='qwen3.8-max')
    if state['model_selection'] is None:
        state['model_selection']=dict(version=2,global_=[route],tenants={},users=[],publishedDefault=route,
                                      reasoning=dict(mode='configurable',defaultEffort='high',allowedEfforts=['low','high','xhigh']),
                                      quotaDefaults=dict(visible=True,weeklyCredits=20000,fallbackModel=route))
        state['model_selection']['global']=state['model_selection'].pop('global_')
    data=state['model_selection']; data['users']=[dict(name=u['name'],displayName=u['displayName']) for u in state['users']]
    for i,u in enumerate(state['users']):
        data['tenants'].setdefault(u['name'],dict(models=None,defaultModel=None,
                                                  quota=dict(visible=i % 2 == 0,weeklyCredits=8000 + i * 1000,fallbackModel=route)))
    return data

def credit_rates():
    return copy.deepcopy(state['model_rates'])

def model_usage():
    start = date.today()
    monday = start.fromordinal(start.toordinal() - start.weekday())
    reset = monday.fromordinal(monday.toordinal() + 7)
    configured = selection()
    defaults = configured.get('quotaDefaults') or {}
    tenants = {}
    total = 0
    for index, item in enumerate(state['users']):
        entry = configured.get('tenants', {}).get(item['name'], {})
        tenant_quota = entry.get('quota') or {}
        quota = tenant_quota.get('weeklyCredits', defaults.get('weeklyCredits'))
        if not isinstance(quota, (int, float)) or quota <= 0:
            quota = None
        used = 2300 + index * 700
        total += used
        visible = tenant_quota.get('visible', defaults.get('visible', False))
        tenants[item['name']] = dict(weekStart=monday.isoformat(), resetAt=reset.isoformat(), usedCredits=used,
                                     weeklyCredits=quota,
                                     usedPercent=round(used / quota * 100, 1) if quota else None,
                                     remainingPercent=round(max(0, 100 - used / quota * 100), 1) if quota else None,
                                     exceeded=used >= quota if quota else False, visible=visible,
                                     fallbackModel=tenant_quota.get('fallbackModel') or defaults.get('fallbackModel'),
                                     byModel=[dict(model='qwen3.8-max',provider='qianwen-plan',estimatedCredits=used,
                                                   sharePercent=100,inputTokens=12000,cacheReadTokens=2000,
                                                   cacheWriteTokens=1000,outputTokens=4200,reasoningTokens=1500)])
    return dict(version=1,weekStart=monday.isoformat(),resetAt=reset.isoformat(),updatedAt=stamp(),
                calibrationFactor=1.0,poolEstimatedCredits=total,unpricedModels=[],scanErrors=[],tenants=tenants)

def storage_snapshot():
    result = copy.deepcopy(state['storage'])
    result['revision'] = state['revision']
    result['sampledAt'] = int(time.time() * 1000)
    return result

def validate_experience_override(value):
    if not isinstance(value, dict) or set(value) - {'enabled', 'modules'}:
        fail(400, '采集策略格式无效')
    result = {}
    if 'enabled' in value:
        if not isinstance(value['enabled'], bool): fail(400, '采集总开关必须为布尔值')
        result['enabled'] = value['enabled']
    if 'modules' in value:
        modules = value['modules']
        if not isinstance(modules, dict) or any(key not in EXPERIENCE_MODULES or not isinstance(enabled, bool)
                                                for key, enabled in modules.items()):
            fail(400, '采集模块设置无效')
        result['modules'] = copy.deepcopy(modules)
    return result

def validate_experience_policy(value):
    if not isinstance(value, dict) or 'enabled' not in value or 'modules' not in value:
        fail(400, '全局采集策略格式无效')
    result = validate_experience_override(value)
    if set(result) != {'enabled', 'modules'}: fail(400, '全局采集策略格式无效')
    return result

def response(data, baoluo=False):
    headers={'ETag':f'"preview-{state["revision"]}"'} if baoluo else {}
    return JSONResponse(data,headers=headers)

@app.get('/api/auth/me')
def me():
    return dict(username='preview-admin',visibleMenus=None,preview=True)

@app.websocket('/ws/ui')
async def ui_socket(ws: WebSocket):
    if ws.client is None or ws.client.host not in ('127.0.0.1','::1') or not local_origin(ws.headers.get('origin','')) or not local_origin('http://'+ws.headers.get('host','')):
        await ws.close(code=1008); return
    await ws.accept()
    try:
        await ws.send_json(dict(type='snapshot',state={}))
        while True: await ws.receive_text()
    except WebSocketDisconnect:
        pass

@app.get('/api/baoluo/logs/{name}')
async def tenant_logs(name: str):
    user(name)
    async def events():
        for line in log_lines(name):
            yield 'data: '+line+'\n\n'
        # A long-lived stream keeps EventSource from reconnecting repeatedly.
        import asyncio
        while True:
            await asyncio.sleep(20)
            yield ': heartbeat\n\n'
    return StreamingResponse(events(),media_type='text/event-stream')

def log_lines(name):
    return [f'{datetime.now(BJ).strftime("%Y-%m-%d")} 09:{i:02}:00 INFO [preview] {name} {msg}'
            for i,msg in enumerate(['服务初始化完成','加载配置成功','收到本地演示请求','任务完成，耗时 124ms','等待下一次请求'])]

@app.get('/static/release-viewer/{filename}')
def viewer(filename: str):
    if filename not in ('index.html','viewer.css','viewer.js'): fail(404,'文件不存在')
    return FileResponse(ROOT/'console/web/release-viewer'/filename)

@app.api_route('/api/{path:path}',methods=['GET','POST','PUT','DELETE','PATCH'])
async def api(path: str, request: Request):
    method=request.method; q=dict(request.query_params); body={}
    if method not in ('GET','HEAD'):
        try:
            raw=await request.body()
            if len(raw)>256*1024: fail(413,'请求过大')
            body=json.loads(raw) if raw else {}
            if not isinstance(body,dict): fail(400,'请求格式错误')
        except (ValueError,UnicodeDecodeError): fail(400,'请求格式错误')
    is_baoluo=path.startswith('baoluo/')
    if is_baoluo and method!='GET' and request.headers.get('if-match') not in (None,f'"preview-{state["revision"]}"'):
        fail(412,'预览数据已变化，请刷新后重试')
    if method=='GET':
        if path == 'experience':
            try:
                end = date.fromisoformat(q['end']) if q.get('end') else date.today()
                start = date.fromisoformat(q['start']) if q.get('start') else end.fromordinal(end.toordinal() - 6)
                names = [u['name'] for u in state['users']]
                policy = experience_policy(names, state['experience_defaults'], state['experience_overrides'])
                return response(experience_report(start, end, names, q.get('tenant'), policy))
            except (ValueError, KeyError) as exc:
                fail(400 if isinstance(exc, ValueError) else 404, str(exc))
        if path == 'experience/policy':
            return response(experience_policy([u['name'] for u in state['users']],
                                              state['experience_defaults'], state['experience_overrides']))
        if path.startswith('experience/flows/'):
            flow_id = path.removeprefix('experience/flows/')
            try:
                return response(experience_flow(q.get('tenant', ''), flow_id, [u['name'] for u in state['users']]))
            except KeyError as exc:
                fail(404, str(exc))
        if path=='hosts': return response(state['hosts'])
        if path=='projects': return response(state['projects'])
        if path=='tasks': return response([dict(Name='PreviewDaily',Path='\\Preview\\Daily',display_name='预览每日采集',host='worker',host_online=True,State='Ready',LastTaskResult=0,LastRunTime=stamp())])
        if path=='operations': return response(state['operations'][:int(q.get('limit',100))])
        if path=='baoluo/roles': return response(role_payload(),True)
        if path=='baoluo/settings': return response(state['settings'],True)
        if path=='baoluo/status': return response(gateway(),True)
        if path=='baoluo/audit': return response(state['audit'],True)
        if path=='baoluo/roles/capability-review': return response(dict(roles=[]),True)
        if path=='baoluo/connection': return response(dict(project_id='dsh-gateway',configured=True,host_online=True,service=dict(status='running')),True)
        if path=='usage': return response(dict(status=dict(configured=True,running=False,generatedAt=usage['generatedAt'],lastAttemptAt=usage['generatedAt'],error='',intervalMinutes=60,days=90),report=usage))
        if path=='usage/analytics': return response(usage_analytics(q))
        if path=='grsai/status':
            return response(dict(configured=True,enabled=True,running=False,error='',nextRunAt=NOW+86400,creditsPerYuan=20000,dailyRunTime='02:00',
                                 rows=len(logs),aggregateRows=len(logs),oldestCreateTs=logs[0]['createTs'],newestCreateTs=logs[-1]['createTs'],
                                 lastRunAt=NOW,lastSuccessAt=NOW,lastAggregateAt=NOW,lastError='',lastResult=None,
                                 token=dict(state='valid',expiresAt=NOW+30*86400,daysLeft=30,isAuth=True,email='demo@example.invalid',probedAt=NOW,error='')))
        if path=='grsai/stats': return response(grsai_data(q)[1])
        if path=='grsai/bindings':
            bindings=[dict(apikey=k,tenant=KEY_USERS[k],label='试用' if not KEY_USERS[k] else '',note='预览样本',updatedAt=NOW,updatedBy=ACTOR) for k in KEYS]
            return response(dict(bindings=[state['bindings'].get(b['apikey'],b) for b in bindings],knownKeys=KEYS,providerHints={}))
        if path=='grsai/logs':
            rows,stats=grsai_data(q)
            if q.get('model'): rows=[r for r in rows if r['model']==q['model']]
            if q.get('resultType') is not None: rows=[r for r in rows if r['resultType']==int(q['resultType'])]
            if q.get('keyword'): rows=[r for r in rows if q['keyword'].lower() in json.dumps(r,ensure_ascii=False).lower()]
            sort={'time':'createTs','credits':'credits','model':'model'}.get(q.get('sort','time'),'createTs')
            rows=sorted(rows,key=lambda r:r[sort],reverse=q.get('order','desc')=='desc')
            page=max(1,int(q.get('page',1))); size=max(1,min(100,int(q.get('pageSize',20))))
            return response(dict(since=stats['since'],until=stats['until'],page=page,pageSize=size,total=len(rows),rows=rows[(page-1)*size:page*size],
                                 summary=dict(totals=stats['totals'],byDay=stats['byDay'],byModel=stats['byModel']),creditsPerYuan=20000,models=MODELS))
        if path=='admins': return response(state['admins'])
        if path=='baoluo/models': return response(model_config(),True)
        if path=='baoluo/models/selection': return response(selection(),True)
        if path=='baoluo/models/usage': return response(model_usage(),True)
        if path=='baoluo/models/credit-rates': return response(credit_rates(),True)
        if path=='baoluo/storage': return response(storage_snapshot(),True)
        if path=='test-models': return response(model_config(True),True)
        if path=='announcements': return response(dict(versions=[],media=[],shipped=[]))
        if path=='baoluo/feedback':
            return response(dict(generatedAt=NOW*1000,total=0,offset=0,limit=20,items=[],tenants=[],tags=[],models=[],
                                 stats=dict(positive=0,negative=0,session=0,total=0,positiveRate=None,byStatus=dict.fromkeys(['new','confirmed','planned','resolved','ignored'],0),byCategory=[],byTenant=[],byModel=[],daily=[])))
        if path=='baoluo/product-template-usage':
            return response(dict(generatedAt=NOW*1000,templates=[
                dict(workflowId='demo-template',name='白底主图',brand='演示品牌',category='服饰',available=True,release='stable',creator='林晓',useCount=24,tenantCount=2,firstUsedAt=(NOW-86400*20)*1000,lastUsedAt=NOW*1000,tenants=[dict(user='linxiao',displayName='林晓',useCount=24,firstUsedAt=(NOW-86400*20)*1000,lastUsedAt=NOW*1000)]),
                dict(workflowId='idle-template',name='场景图',brand='演示品牌',category='服饰',available=False,release='beta',creator='',useCount=0,tenantCount=0,firstUsedAt=None,lastUsedAt=None,tenants=[]),
                dict(workflowId='pending-template',name='待确认模板',brand='演示品牌',category='配件',available=None,release=None,creator='',useCount=0,tenantCount=0,firstUsedAt=None,lastUsedAt=None,tenants=[]),
            ],tenants=[dict(user='linxiao',displayName='林晓',recorded=True),dict(user='zhouning',displayName='周宁',recorded=False)],imageInspirations=[]))
        if path=='baoluo/product-template-names':
            return response(dict(shelves=[dict(key='demo/apparel',brandId='demo',categoryId='apparel',original='服饰',name=None,templates=[
                dict(workflowId='demo-template',original='白底主图',name='白底主图·新'),
                dict(workflowId='idle-template',original='场景图',name=None),
                dict(workflowId='pending-template',original='待确认模板',name=None),
            ])]),True)
        if path=='proxy-health/latest':
            return response(dict(checks=[dict(ts=NOW,ip='192.0.2.10',label='演示节点',api_country='US',info_country='US',guide_country='US',consistent=True,proxy_flag='false',hosting_flag='true')],
                                 probes=[dict(ts=NOW,source='预览探针',egress_ip='192.0.2.10',loc='US',colo='SJC',claude='401')],
                                 changes=dict(check_samples=24,probe_samples=24,since=NOW-86400,events=[]),runtime=state['proxy']))
        parts=path.split('/')
        if len(parts)==3 and parts[0]=='projects' and parts[2]=='logs':
            if not any(p['id']==parts[1] for p in state['projects']): fail(404,'项目不存在')
            return response(dict(lines=log_lines(parts[1])))
        fail(404,'预览未实现此查询')
    parts=path.split('/')
    if path == 'experience/policy/defaults' and method == 'PUT':
        state['experience_defaults'] = validate_experience_policy(body)
        return response(experience_policy([u['name'] for u in state['users']],
                                          state['experience_defaults'], state['experience_overrides']))
    if path.startswith('experience/policy/tenants/') and method == 'PUT':
        tenant = path.removeprefix('experience/policy/tenants/')
        if tenant not in [u['name'] for u in state['users']]: fail(404, '租户不存在')
        state['experience_overrides'][tenant] = validate_experience_override(body)
        return response(experience_policy([u['name'] for u in state['users']],
                                          state['experience_defaults'], state['experience_overrides']))
    if path=='baoluo/models/credit-rates' and method=='PUT':
        if not isinstance(body.get('models'), dict) or body.get('version') != 1:
            fail(400, '模型 Credits 费率格式无效')
        state['model_rates'] = copy.deepcopy(body)
        mark('settings.models', 'credit-rates', '更新内存预览 Credits 费率')
        return response(credit_rates(), True)
    if path=='baoluo/models/usage/refresh' and method=='POST':
        return response(dict(**model_usage(), preview=True), True)
    if path=='baoluo/models/publish-all' and method=='POST':
        fail(409, '隔离预览不会向租户发布模型配置，未执行发布。')
    if len(parts)==3 and parts[0]=='projects' and method=='POST' and parts[2] in ('start','stop','restart'):
        project=next((p for p in state['projects'] if p['id']==parts[1]),None)
        if not project: fail(404,'项目不存在')
        if project['manage']!='own' or not project['host_online']: fail(409,'项目不可操作')
        project['status']='stopped' if parts[2]=='stop' else 'running'
        project['pid']=None if parts[2]=='stop' else 4000+state['revision']
        state['operations'].insert(0,dict(ts=int(time.time()),username=ACTOR,project_id=project['id'],host_id=project['host'],action=parts[2],ok=True,message='仅模拟项目状态'))
        state['revision']+=1; return response(dict(ok=True,message='仅模拟项目状态'))
    if path=='baoluo/users' and method=='POST':
        results=[]
        for item in body.get('users',[]):
            name=item.get('name',''); r=item.get('role') or 'member'
            if not name or any(u['name']==name for u in state['users']) or r not in state['roles']:
                results.append(dict(name=name,ok=False,error='名称重复或角色无效')); continue
            state['users'].append(dict(name=name,displayName=item.get('displayName',name),role=r,running=False,stale=False,explicit=bool(item.get('role')),hasPassword=False))
            mark('user.create',name,'创建预览成员'); results.append(dict(name=name,ok=True))
        return response(dict(results=results),True)
    if len(parts)==3 and parts[:2]==['baoluo','users']:
        u=user(parts[2])
        if method=='PUT':
            if 'role' in body:
                role(body['role']); u['role']=body['role']; u['explicit']=True; u['stale']=u['running']; mark('user.role',u['name'],'角色调整为 '+u['role'])
            elif 'displayName' in body:
                u['displayName']=str(body['displayName']); mark('user.profile',u['name'],'修改姓名')
            elif 'password' in body or body.get('resetDefaultPassword'):
                u['hasPassword']=True; mark('user.password',u['name'],'重置预览密码状态')
            else: fail(400,'未知成员修改')
            return response(dict(ok=True),True)
        if method=='DELETE':
            state['users'].remove(u); mark('user.delete',u['name'],'删除预览成员'); return response(dict(done=[u['name']],warnings=[]),True)
    if path=='baoluo/roles' and method=='POST':
        name=body.get('name',''); base=body.get('copyFrom','member')
        if not name or name in state['roles'] or base not in state['roles']: fail(400,'角色名或来源无效')
        state['roles'][name]=dict(base=base,protected=False,features={},quota=None); mark('role.create',name,'复制自 '+base)
        return response(dict(ok=True),True)
    if len(parts) in (3,4) and parts[:2]==['baoluo','roles']:
        name=parts[2]; r=role(name)
        if method=='DELETE' and len(parts)==3:
            if r['protected'] or any(u['role']==name for u in state['users']) or any(v['base']==name for v in state['roles'].values()): fail(409,'角色仍在使用或受保护')
            del state['roles'][name]; mark('role.delete',name,'删除预览角色'); return response(dict(ok=True),True)
        if method=='PUT' and len(parts)==4 and parts[3]=='features':
            values=body.get('features',{}); valid={f['id'] for f in FEATURES}
            if not isinstance(values,dict) or any(k not in valid or not isinstance(v,bool) for k,v in values.items()): fail(400,'功能权限无效')
            r['features'].update(values); affected=mark_stale({n for n in state['roles'] if name in [k for k,_ in chain(n)]})
            mark('role.features',name,'更新功能权限'); return response(dict(affected=affected),True)
        if method=='PUT' and len(parts)==3:
            if not isinstance(body.get('allow'),dict) or not isinstance(body.get('dailyLimits'),dict): fail(400,'配额格式错误')
            r['quota']=copy.deepcopy(body); affected=mark_stale({n for n in state['roles'] if name in [k for k,_ in chain(n)]})
            mark('role.entitlements',name,'更新配额'); return response(dict(affected=affected),True)
        if method=='POST' and len(parts)==4 and parts[3]=='capability-review':
            mark('role.capabilities-review',name,'确认审阅'); return response(dict(ok=True),True)
    if path=='baoluo/restart' and method=='POST':
        names=body.get('names',[])
        for n in names:
            u=user(n); u['running']=False; u['stale']=False; mark('tenant.restart',n,'停止预览后端')
        return response(dict(stopped=names),True)
    if path=='baoluo/login-links' and method=='POST':
        # Never produce a usable link or store credentials.
        fail(409,'隔离预览不生成真实登录链接')
    if path=='baoluo/settings/template' and method=='PUT':
        state['settings']['template'].update(path=body.get('path') or '',source='console' if body.get('path') is not None else 'default')
        mark('settings.template','template','更新预览模板'); return response(dict(ok=True),True)
    if path=='baoluo/settings/reasoning' and method=='PUT':
        if body.get('effort') not in [None,'off','low','high','max']: fail(400,'档位无效')
        state['settings']['reasoning'].update(effort=body.get('effort') or 'high',source='console' if body.get('effort') else 'default')
        names=mark_stale(set(state['roles'])-{'admin'}); mark('settings.reasoning','reasoning','更新思考档位')
        return response(dict(restart=names),True)
    if path=='baoluo/models/selection' and method=='PUT':
        if body.get('version') not in (1,2) or not isinstance(body.get('global'),list) or not isinstance(body.get('tenants'),dict): fail(400,'模型选择格式无效')
        state['model_selection'] = copy.deepcopy(body)
        selection()
        mark('settings.models','selection','更新预览模型选择'); return response(selection(),True)
    if path=='baoluo/storage/actions' and method=='POST':
        action = body.get('action')
        if not isinstance(action, str): fail(400, '预览操作无效')
        if action.startswith('migration.'):
            fail(409, '隔离预览已禁用数据迁移操作，未执行任何迁移。')
        if action == 'config.update':
            config = body.get('config')
            if not isinstance(config, dict): fail(400, '存储配置格式无效')
            state['storage']['config'] = copy.deepcopy(config)
        elif action not in {'index.rebuild', 'tenant.quota.set', 'tenant.quota.reset', 'tenant.cache.clear',
                            'tenant.index.rebuild', 'cache.expired.clear', 'cache.scope.clear'}:
            fail(409, '此存储操作在隔离预览中未开放，未执行。')
        operation = dict(ts=stamp(), actor=ACTOR, action=action, target=str(body.get('target', 'global')),
                         status='preview', summary='仅更新内存预览状态，未调用存储服务')
        state['storage']['operations'].insert(0, operation)
        state['storage']['operations'] = state['storage']['operations'][:20]
        mark('storage.action', operation['target'], operation['summary'])
        return response(dict(status='preview', taskId='preview-storage-task'),True)
    if path in ('baoluo/models/route','test-models/route') and method=='PUT':
        if body.get('slot') not in SLOTS: fail(400,'模型用途无效')
        test=path.startswith('test-models/')
        state['test_model_routes' if test else 'model_routes'][body['slot']]=dict(provider=body.get('provider','qianwen-plan'),model=body['model']) if body.get('model') else None
        mark('settings.models',body['slot'],'更新预览模型路由'); return response(model_config(test),True)
    if path in ('baoluo/models/credential','test-models/credential') and method=='PUT':
        fail(409,'隔离预览不保存密钥')
    if path in ('usage/refresh','grsai/refresh') and method=='POST': return response(dict(started=True))
    if path=='grsai/bindings' and method=='POST':
        key=body.get('apikey');
        if key not in KEYS: fail(400,'仅支持预览样本 Key')
        item=dict(apikey=key,tenant=body.get('tenant') or None,label=body.get('label',''),note=body.get('note',''),updatedAt=int(time.time()),updatedBy=ACTOR)
        state['bindings'][key]=item; return response(item)
    if path.startswith('grsai/bindings/') and method=='DELETE':
        key=parts[-1]; state['bindings'][key]=dict(apikey=key,tenant=None,label='',note='',updatedAt=int(time.time()),updatedBy=ACTOR)
        return response(dict(ok=True))
    if path=='proxy-health/control' and method=='POST':
        if body.get('name') not in ('checks','egress'): fail(400,'名称无效')
        state['proxy'][body['name']]=bool(body.get('enabled')); return response(state['proxy'])
    if path=='auth/logout' and method=='POST': return response(dict(ok=True))
    fail(501,'此操作未在隔离预览中实现')

if __name__=='__main__':
    parser = argparse.ArgumentParser(description='Loopback-only in-memory Console preview API')
    parser.add_argument('--port', type=int, default=18191, help='loopback port (default: 18191)')
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error('--port must be between 1 and 65535')
    uvicorn.run(app,host='127.0.0.1',port=args.port,log_level='info',access_log=False)
