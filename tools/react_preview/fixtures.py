"""Synthetic data for the isolated React preview. No service connections."""
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
import random
import time

ROOT = Path(__file__).resolve().parents[2]
BJ = timezone(timedelta(hours=8))
NOW = int(time.time())
TODAY = datetime.now(BJ).date()
PEOPLE = [('linxiao','林晓','admin'),('zhouning','周宁','designer'),('chenke','陈可','designer'),
          ('wuqian','吴倩','member'),('sunhao','孙浩','member'),('zhaolei','赵磊','finance'),
          ('chenyu','陈雨','member'),('liwen','李文','admin')]
FEATURES = [
    ('image2','Image2 出图','对话框出图和图片生成工具','chip'),
    ('image-to-prompt','图片反推','根据图片生成提示词','chip'),
    ('video-to-prompt','视频反推','拆解视频分镜和提示词','chip'),
    ('product-pipeline','商品套图','生成主图、SKU 图和详情页','chip'),
    ('product-compliance','商品违禁检测','检查商品图文并保存检测报告','chip'),
    ('dewu-sourcing','得物筛款','对比商品与得物同款','chip'),
    ('generate-video','视频生成','生成视频并展示结果','tool'),
    ('luopan','罗盘榜单','查询采集器保存的榜单','tool'),
    ('luopan-report','罗盘报告推送','向成员工作区推送报告','service'),
    ('luopan-picks','AI 选品','接收推荐选品和待测清单','service'),
    ('script-cut','口播去停顿','剪掉口播视频中的空白','chip'),
    ('invoice-tracking','发票台账','查询授权的发票记录','tool'),
]
FEATURES = [dict(id=i,name=n,description=d,kind=k) for i,n,d,k in FEATURES]
CATALOG = [dict(key='image2.model',module='image2',moduleNameZh='Image2',axisNameZh='模型',
                values=['gpt-image-2.5','nano-banana-2','nano-banana-3']),
           dict(key='product-pipeline.detail',module='product-pipeline',moduleNameZh='商品套图',
                axisNameZh='详情页',values=['标准','高级'])]

def initial_state():
    users = [dict(name=n,displayName=d,role=r,running=i in (0,1,2,3,7),stale=i==2,
                  explicit=i!=4,hasPassword=True) for i,(n,d,r) in enumerate(PEOPLE)]
    # Base role inheritance is resolved at read time.
    roles = {
      'member':dict(base=None,protected=True,features={'luopan-picks':False,'invoice-tracking':False,'generate-video':False},
                    quota=dict(allow={'image2.model':['nano-banana-2','nano-banana-3']},dailyLimits={'image2.model':{'nano-banana-2':40}},resetTimezone='Asia/Shanghai')),
      'admin':dict(base=None,protected=True,features={},quota=dict(allow={},dailyLimits={},resetTimezone='Asia/Shanghai')),
      'designer':dict(base='member',protected=False,features={'generate-video':True,'luopan-picks':True},
                      quota=dict(allow={'image2.model':['gpt-image-2.5','nano-banana-2','nano-banana-3']},dailyLimits={'image2.model':{'gpt-image-2.5':60}},resetTimezone='Asia/Shanghai')),
      'finance':dict(base='member',protected=False,features={'invoice-tracking':True,'product-pipeline':False},quota=None),
    }
    hosts = [dict(id='local',name='预览主机',online=True),dict(id='worker',name='预览服务机',online=True),
             dict(id='offline',name='预览离线主机',online=False)]
    spec = [('dsh-gateway','Baoluo Gateway','宝箩网关','local',18790,'running','own'),
            ('dsh-web','Baoluo Console','宝箩管理台','local',8080,'running','observe'),
            ('workbench-mono-worker','Usage Worker','工作台后台任务','worker',18110,'running','own'),
            ('luopan-api','Luopan API','罗盘采集','worker',18111,'conflict','own'),
            ('minio','Object Storage','素材服务','worker',18112,'running','own'),
            ('postgres','Postgres','数据库归档','offline',18113,'unknown','observe')]
    projects = [dict(id=i,name=n,name_zh=z,host=h,cwd='/preview/'+i,port=p,tags=['baoluo'],
                     host_online=h!='offline',status=s,external=m=='observe',manage=m,pid=4000+k if s=='running' else None)
                for k,(i,n,z,h,p,s,m) in enumerate(spec)]
    audit = [dict(ts=datetime.fromtimestamp(NOW-i*3400,timezone.utc).isoformat(),actor='预览管理员',action=a,target=t,summary=s)
             for i,(a,t,s) in enumerate([('user.role','chenke','角色调整为 designer'),('role.features','finance','更新发票台账权限'),
             ('settings.template','template','更新模板目录'),('tenant.restart','linxiao','重启后端')])]
    operations = [dict(ts=NOW-i*2700,username='预览管理员',project_id=p,host_id='worker',action=a,ok=ok,message='预览操作记录')
                  for i,(p,a,ok) in enumerate([('luopan-api','stop',True),('workbench-mono-worker','restart',True),('minio','start',True),('luopan-api','start',False)])]
    settings = dict(template=dict(path='/preview/template',source='console',configPath='/preview/gateway.config.yaml',
                                  summary=dict(exists=True,copied=['workspace','skills'],skipped=['sessions'],dropsRecords=True)),
                    luopan=dict(enabled=True,lanes=[dict(name='运营报告',scopePrefixes=['运营'],recipients=[dict(user='linxiao',workspaceName='运营工作区')])]),
                    users=users,modelProviders=[dict(id='demo',name='演示供应商',api='openai-completions',baseURL='https://example.invalid/v1',models=['demo-text'],hasKey=True)],
                    runtime=dict(listen='127.0.0.1',maxActive=16,idleTimeout='30m',defaultRole='member',adminRoles=['admin'],tenantRoot='/preview/tenants'),
                    reasoning=dict(effort='high',source='default',choices=['off','low','high','max']))
    model_route = dict(provider='qianwen-plan', model='qwen3.8-max')
    storage_config = dict(redisHost='127.0.0.1', redisPort=6379, redisMaxBytes=2147483648,
                          quotaBytes=1073741824, diskQuotaBytes=4294967296, publicQuotaBytes=536870912,
                          ttlSeconds=86400, cleanupSeconds=300, watch=True, reconcileSeconds=60,
                          concurrency=2, migrationBatchSize=100, retrySeconds=30)
    return dict(users=users,roles=roles,hosts=hosts,projects=projects,audit=audit,operations=operations,settings=settings,
                bindings={},admins=[dict(username='preview-admin',enabled=True,visibleMenus=None)],
                proxy=dict(checks=True,checks_configured=True,egress=True,checks_interval=3600,egress_interval=3600,egress_error=''),
                model_selection=None,model_routes={},test_model_routes={},
                experience_defaults=dict(enabled=True, modules={key: True for key in EXPERIENCE_MODULES}),
                experience_overrides={},
                storage=dict(revision=1, sampledAt=NOW * 1000,
                             overview=dict(status='healthy',redis='connected',sqliteBytes=98765432,freeBytes=21474836480,
                                           hitRate=0.82,queryMs=4,degraded=False,errors=[]),
                             publicIndexes=[dict(id='products',count=1240,updatedAt=NOW*1000,status='ready',progress=100,error=None,taskId=None)],
                             previews=[dict(id='cover',status='running',visited=132,generated=84,reused=41,failed=2,skipped=5,
                                            maxBytes=1073741824,startedAt=NOW*1000-900000,finishedAt=None),
                                       dict(id='gallery',status='ready',visited=850,generated=530,reused=284,failed=3,skipped=33,
                                            maxBytes=4294967296,startedAt=NOW*1000-3600000,finishedAt=NOW*1000-120000)],
                             previewCache=dict(publicHits=418,tenantHits=176,misses=54),
                             tenants=[dict(id='linxiao',mediaCount=420,jobCount=37,sqliteBytes=30000000,cacheBytes=412000000,
                                           diskCacheBytes=812000000,quotaBytes=1073741824,diskQuotaBytes=4294967296),
                                      dict(id='zhouning',mediaCount=126,jobCount=12,sqliteBytes=9000000,cacheBytes=93000000,
                                           diskCacheBytes=215000000,quotaBytes=536870912,diskQuotaBytes=2147483648)],
                             cache=[dict(id='public',bytes=256000000,hits=418,misses=54,evictions=8,status='online'),
                                    dict(id='tenant',bytes=505000000,hits=176,misses=21,evictions=3,status='online')],
                             migrations=[],config=storage_config,operations=[]),
                model_rates=dict(version=1,calibrationFactor=1.0,models={
                    'qwen4-max':dict(inputPerM=1000,cacheReadPerM=200,cacheWritePerM=1250,outputPerM=3000,reasoningIncludedInOutput=True),
                    'qwen3.8-max':dict(inputPerM=400,cacheReadPerM=80,cacheWritePerM=500,outputPerM=1200,reasoningIncludedInOutput=True),
                    'deepseek-v4.1-flash':dict(inputPerM=100,cacheReadPerM=20,cacheWritePerM=125,outputPerM=200,reasoningIncludedInOutput=True)}),
                revision=1)

def usage_report(path=None):
    """Generate only synthetic in-memory usage. Never inspect local data files."""
    counters = ['sessions','forks','subagentSessions','userMessages','turns','toolCalls','toolErrors',
                'image2Jobs','image2Images','image2Failed','productOk','productFailed','productOther','scriptCutTasks']
    tenants = []
    for index, (name, _, _) in enumerate(PEOPLE):
        days = []
        totals = dict.fromkeys(counters, 0)
        aggregate = {}
        for age in range(89, -1, -1):
            day = TODAY - timedelta(days=age)
            messages = max(3, (day.toordinal() * 7 + index * 11) % 19 + 2 - index)
            images = max(0, messages // 3)
            jobs = (images + 1) // 2
            row = dict.fromkeys(counters, 0)
            row.update(sessions=1 + messages // 10, userMessages=messages, turns=messages + 2,
                       toolCalls=messages // 2 + jobs, toolErrors=int(index == 3 and messages % 4 == 0),
                       image2Jobs=jobs, image2Images=images, productOk=int(messages % 3 == 0),
                       productFailed=int(index == 3 and messages % 7 == 0))
            model = ['gpt-image-2.5','nano-banana-2','nano-banana-3'][(index + age) % 3]
            features = [['image2Model',model,jobs,0],['image2ModelImages',model,images,0],
                        ['model','deepseek/deepseek-flash',messages+2,0],
                        ['tool','product_set',row['productOk']+row['productFailed'],row['productFailed']],
                        ['ui','image2/open',messages,0]]
            for category, feature, count, errors in features:
                slot = aggregate.setdefault((category, feature), [0, 0])
                slot[0] += count
                slot[1] += errors
            for key in counters:
                totals[key] += row[key]
            days.append(dict(date=day.isoformat(), active=True, features=features, **row,
                             completions=[['product-pipeline/run',row['productOk'],row['productOk']+row['productFailed']]],
                             views=[['image2',messages*9000,messages]]))
        def stamp(day):
            return int(datetime.fromisoformat(day + 'T12:00:00+08:00').timestamp() * 1000)
        tenants.append(dict(user=name, totals=dict(**totals, activeDays=len(days), firstActive=stamp(days[0]['date']),
                                                   lastActive=stamp(days[-1]['date'])),
                            features=[[*key,*value] for key,value in aggregate.items()], days=days,
                            completions=[['product-pipeline/run', totals['productOk'], totals['productOk']+totals['productFailed']]],
                            views=[['image2', sum(day['views'][0][1] for day in days),
                                    sum(day['views'][0][2] for day in days)]], sessionLogVersions={}))
    return dict(version=1, generatedAt=NOW*1000, durationMs=100, timeZone='Asia/Shanghai', scanned='demo',
                since=int(datetime.combine(TODAY-timedelta(days=89), datetime.min.time(), BJ).timestamp()*1000),
                until=NOW*1000,
                categories=dict(tool='工具', skill='技能', model='模型', image2Model='Image2模型',
                                image2ModelImages='Image2模型出图', image2ModelImagesMissing='Image2模型出图数缺失'),
                tenants=tenants, warningCount=1, warnings=['本机隔离模拟数据。'])
    counters = ['sessions','forks','subagentSessions','userMessages','turns','toolCalls','toolErrors','image2Jobs','image2Images','image2Failed','productOk','productFailed','productOther','scriptCutTasks']
    tenants=[]
    for i,(name,_,_) in enumerate(PEOPLE):
        days=[]; totals=dict.fromkeys(counters,0); features={}
        for age in range(89,-1,-1):
            if i==5 and age<14: continue
            day=TODAY-timedelta(days=age); n=max(1,(day.toordinal()*7+i*11)%19+2-i)
            images=max(0,n//3); jobs=(images+1)//2
            row=dict.fromkeys(counters,0)
            row.update(sessions=1+n//10,userMessages=n,turns=n+2,toolCalls=n//2+jobs,toolErrors=int(i==3 and n%4==0),
                       image2Jobs=jobs,image2Images=images,productOk=int(n%3==0),productFailed=int(i==3 and n%7==0))
            model=['gpt-image-2.5','nano-banana-2','nano-banana-3'][(i+age)%3]
            f=[['image2Model',model,jobs,0],['image2ModelImages',model,images,0],['model','deepseek/deepseek-flash',n+2,0],['tool','product_set',row['productOk']+row['productFailed'],row['productFailed']],['ui','image2.open',n,0]]
            for c,k,count,err in f:
                slot=features.setdefault((c,k),[0,0]);slot[0]+=count;slot[1]+=err
            for key in counters: totals[key]+=row[key]
            days.append(dict(date=day.isoformat(),active=True,features=f,**row))
        def stamp(d): return int(datetime.fromisoformat(d['date']+'T12:00:00+08:00').timestamp()*1000)
        tenants.append(dict(user=name,totals=dict(**totals,activeDays=len(days),firstActive=stamp(days[0]),lastActive=stamp(days[-1])),
                            features=[[*k,*v] for k,v in features.items()],days=days,sessionLogVersions={}))
    return dict(version=1,generatedAt=NOW*1000,durationMs=100,timeZone='Asia/Shanghai',scanned='demo',
                since=int(datetime.combine(TODAY-timedelta(days=89),datetime.min.time(),BJ).timestamp()*1000),until=NOW*1000,
                categories=dict(tool='工具',skill='技能',model='模型',image2Model='Image2模型',image2ModelImages='Image2模型出图',image2ModelImagesMissing='Image2模型出图数缺失'),
                tenants=tenants,warningCount=1,warnings=['本机隔离模拟数据。'])


EXPERIENCE_MODULES = ('general', 'image', 'library', 'video', 'tools', 'files', 'pipeline',
                      'cut', 'compliance', 'remake', 'sourcing', 'luopan', 'finance', 'feedback')


def experience_policy(names, defaults=None, overrides=None):
    defaults = defaults or {'enabled': True, 'modules': {key: True for key in EXPERIENCE_MODULES}}
    overrides = overrides or {}
    tenants = []
    for name in names:
        value = overrides.get(name, {})
        modules = {key: value.get('modules', {}).get(key, defaults['modules'].get(key, True))
                   for key in EXPERIENCE_MODULES}
        tenants.append(dict(tenant=name, policy=dict(enabled=defaults['enabled'] and value.get('enabled', True), modules=modules),
                            overrides=value))
    return dict(defaults=defaults, tenants=tenants)


def experience_report(start, end, names, tenant, policy):
    if (end - start).days < 0 or (end - start).days >= 366:
        raise ValueError('日期范围须为 1–366 天')
    if tenant is not None and tenant not in names:
        raise KeyError('租户不存在')
    selected = [tenant] if tenant else list(names)
    policy_rows = {row['tenant']: row for row in policy['tenants']}
    days = []
    daily_modules = {}
    for offset in range((end - start).days + 1):
        day = start + timedelta(days=offset)
        count = 5 + (day.toordinal() % 7)
        days.append(dict(day=day.isoformat(), events=count, users=len(selected), jobs=max(1, count // 2),
                         failed=1 if offset % 4 == 0 else 0, actions={'open': 3, 'submit': count - 3},
                         statuses={'succeeded': count - 1, 'failed': 1}, taskStatuses={'completed': max(1, count // 2)},
                         durationSumMs=count * 420, durationCount=max(1, count - 1)))
    for module, events in (('image', 24), ('pipeline', 8), ('tools', 6), ('library', 4)):
        daily_modules[module] = dict(module=module, events=events, users=len(selected), jobs=max(1, events // 2),
                                     failed=1 if module == 'pipeline' else 0, actions={'submit': events},
                                     statuses={'succeeded': events - 1, 'failed': 1} if module == 'pipeline' else {'succeeded': events},
                                     taskStatuses={'completed': max(1, events // 2)}, durationSumMs=events * 360,
                                     durationCount=events)
    summary = dict(events=sum(row['events'] for row in days), users=len(selected), jobs=sum(row['jobs'] for row in days),
                   failed=sum(row['failed'] for row in days), actions={'open': 3 * len(days), 'submit': max(0, sum(r['events'] for r in days) - 3 * len(days))},
                   statuses={'succeeded': max(0, sum(r['events'] for r in days) - 1), 'failed': 1},
                   taskStatuses={'completed': max(1, sum(r['jobs'] for r in days))}, durationSumMs=sum(r['durationSumMs'] for r in days),
                   durationCount=sum(r['durationCount'] for r in days))
    flow_id = 'preview-flow-001'
    has_data = True
    tenants = [{**policy_rows[name], 'hasData': has_data} for name in selected]
    ui_paths = [dict(tenant=name, module='image', location='workspace.tsx', entry='image2/open', kind='button',
                     at=NOW * 1000 - 60000, flowId=flow_id, action='submit', durationMs=420) for name in selected[:1]]
    failures = [dict(tenant=selected[0], day=end.isoformat(), module='pipeline', action='completed',
                     errorCode='PREVIEW_SAMPLE', flowId=flow_id, durationMs=420)] if selected else []
    return dict(coverage=dict(hasDetailWindow=start >= date.today() - timedelta(days=89),
                              detailStart=(date.today() - timedelta(days=89)).isoformat()),
                totals=dict(uiPaths=len(ui_paths), tasks=summary['jobs'], failures=len(failures), health=1, assets=0),
                omitted=dict(uiPaths=0, tasks=0, failures=0, health=0, assets=0),
                range=dict(start=start.isoformat(), end=end.isoformat(), timeZone='Asia/Shanghai'),
                versions={'preview-2': dict(events=summary['events'], failures=summary['failed'], submissions=summary['jobs'])},
                reuse=dict(uses=2, tasks=1, produced=1, direct=1, imported=1, personal=1, shared=1),
                sources=dict(lastEventAt=NOW * 1000, dropped=0), tenants=tenants, summary=summary, daily=days,
                modules=list(daily_modules.values()), uiPaths=ui_paths,
                tasks=[dict(tenant=selected[0], day=end.isoformat(), module='pipeline', jobId='preview-job-001',
                            action='completed', status='succeeded')] if selected else [],
                failures=failures, health=[dict(tenant=selected[0], at=NOW * 1000, module='image', kind='enabled', count=1)] if selected else [],
                assets=[])


def experience_flow(tenant, flow_id, names):
    if tenant not in names:
        raise KeyError('租户不存在')
    if flow_id != 'preview-flow-001':
        return {'steps': []}
    return {'steps': [dict(location='workspace.tsx', entry='image2/open', kind='button', at=NOW * 1000 - 60000,
                           module='image', action='submit', status='succeeded', errorCode=None, durationMs=420)]}

def usage_analytics(query=None):
    query = query or {}
    end = date.fromisoformat(query['end']) if query.get('end') else TODAY
    if query.get('start'):
        start = date.fromisoformat(query['start'])
    else:
        span = int(query.get('days') or 30)
        start = end - timedelta(days=max(1, span) - 1)
    days = (end - start).days + 1
    labels = dict(new='新活跃', continuing='持续活跃', returning='回流', silent='沉默')
    statuses = ['continuing', 'new', 'returning', 'continuing', 'silent', 'silent', 'returning', 'new']
    members = []
    for index, (login, _display, _role) in enumerate(PEOPLE):
        status = statuses[index % len(statuses)]
        submitted = 4 + index
        completed = 3
        used = 2
        members.append(dict(
            user=login, hasAnalyticsData=True, retentionStatus=status,
            retentionStatusLabel=labels[status], firstActiveDay=start.isoformat(),
            lastActiveDay=end.isoformat(), activeDays=0 if status == 'silent' else max(1, days // 3),
            adoption=[
                dict(feature='image_gen', label='Image2 生图', registered=True, funnel=True,
                     users=1, events=6 + index, actions=[
                         dict(action='submit', label='提交生成', users=1, events=3 + index),
                         dict(action='completed', label='生成完成', users=1, events=2),
                         dict(action='result_action', label='结果被使用', users=1, events=1),
                     ]),
                dict(feature='luopan_board', label='luopan_board', registered=False, funnel=False,
                     users=1, events=2, actions=[dict(action='open', label='open', users=1, events=2)]),
            ] if status != 'silent' else [],
            funnel=dict(
                steps=[
                    dict(id='submit', event='image_gen.submit', label='提交', jobs=submitted, events=submitted, users=1),
                    dict(id='completed', event='image_gen.completed', label='完成', jobs=completed, events=completed, users=1),
                    dict(id='resultUsed', event='image_gen.result_action', label='结果被使用', jobs=used, events=used, users=1),
                ],
                conversion=dict(
                    submitToCompleted=round(completed / submitted, 4),
                    completedToResultUsed=round(used / completed, 4),
                    submitToResultUsed=round(used / submitted, 4),
                ),
                entryActions=[dict(action='template_card', count=3, users=1), dict(action='history', count=1, users=1)],
                resultActions=[dict(action='download', count=2, users=1)],
                jobLinked=dict(submitted=submitted, completed=completed, resultUsed=used),
            ),
        ))
    counts = {key: sum(1 for item in members if item['retentionStatus'] == key) for key in labels}
    week = start - timedelta(days=start.weekday())
    by_day = []
    cursor = start
    image_total = round(0.18 * days, 2)
    grsai_total = round(1.2 * days, 2)
    while cursor <= end:
        by_day.append(dict(date=cursor.isoformat(), imageEstimateYuan=0.18, grsaiReferenceYuan=1.2))
        cursor += timedelta(days=1)
    model_shares = [('gpt-image-2.5', 0.4), ('nano-banana-2', 0.35), ('nano-banana-3', 0.25)]
    return dict(
        range=dict(start=start.isoformat(), end=end.isoformat(), days=days, timeZone='Asia/Shanghai'),
        sources=dict(hasAnalyticsData=True, lastSyncedAt=NOW * 1000, coveredTenants=len(PEOPLE),
                     tenantsWithAnalytics=len(PEOPLE), tenantsMissingAnalytics=0, configured=True, error='',
                     analytics=dict(id='analytics', label='产品埋点', caption='预览合成埋点'),
                     usageEstimate=dict(id='usageEstimate', label='生图费用估算', caption='按出图单价估算'),
                     grsai=dict(id='grsai', label='grsai 平台参考金额', caption='来自现有平台消费日汇总')),
        retention=dict(
            window=dict(start=start.isoformat(), end=end.isoformat(),
                        previousStart=(start - timedelta(days=days)).isoformat(),
                        previousEnd=(start - timedelta(days=1)).isoformat()),
            summary=dict(**counts, labels=labels),
            cohorts=[dict(cohortWeek=week.isoformat(), size=6, periods=[
                dict(weekIndex=0, weekStart=week.isoformat(), retained=6, rate=1.0),
                dict(weekIndex=1, weekStart=(week + timedelta(days=7)).isoformat(), retained=4, rate=0.6667),
            ])],
            members=[dict(user=item['user'], status=item['retentionStatus'], statusLabel=item['retentionStatusLabel'],
                          firstActiveDay=item['firstActiveDay'], lastActiveDay=item['lastActiveDay'],
                          activeDays=item['activeDays']) for item in members],
        ),
        adoption=dict(
            registry=[dict(feature='image_gen', label='Image2 生图',
                           actions=['entry_action', 'submit', 'completed', 'result_action'], funnel=True)],
            features=[
                dict(feature='image_gen', label='Image2 生图', registered=True, funnel=True, users=6, events=48, actions=[]),
                dict(feature='luopan_board', label='luopan_board', registered=False, funnel=False, users=3, events=9, actions=[]),
            ],
        ),
        funnel=dict(imageGen=dict(
            steps=[
                dict(id='submit', event='image_gen.submit', label='提交', jobs=18, events=20, users=6),
                dict(id='completed', event='image_gen.completed', label='完成', jobs=12, events=12, users=5),
                dict(id='resultUsed', event='image_gen.result_action', label='结果被使用', jobs=7, events=9, users=4),
            ],
            conversion=dict(submitToCompleted=0.6667, completedToResultUsed=0.5833, submitToResultUsed=0.3889),
            entryActions=[dict(action='template_card', count=11, users=5), dict(action='manage_templates', count=4, users=2),
                          dict(action='history', count=6, users=3)],
            resultActions=[dict(action='download', count=7, users=4), dict(action='reedit', count=2, users=2)],
            jobLinked=dict(submitted=18, completed=12, resultUsed=7),
        )),
        costs=dict(
            note='生图费用估算与 grsai 平台参考金额口径不同，两个字段独立返回，绝不相加。',
            imageEstimate=dict(label='生图费用估算', caption='按出图单价估算，与平台消费参考金额口径不同',
                               available=True, totalYuan=image_total, unpricedModels=0),
            grsaiReference=dict(label='grsai 平台参考金额', caption='来自现有平台消费日汇总，按积分折算人民币',
                                available=True, totalYuan=grsai_total, creditsPerYuan=20000),
            byDay=by_day,
            byModel=[
                dict(model=model, imageEstimateYuan=round(image_total * share, 2),
                     grsaiReferenceYuan=round(grsai_total * share, 2))
                for model, share in model_shares
            ],
            totals=dict(imageEstimateYuan=image_total, grsaiReferenceYuan=grsai_total),
        ),
        members=members,
    )

def grsai_rows():
    rng=random.Random(53); rows=[]
    models=['gpt-image-2.5','nano-banana-2','nano-banana-3','gemini-3.8-flash']
    for age in range(89,-1,-1):
        day=TODAY-timedelta(days=age)
        for j in range(4+rng.randrange(6)):
            model=models[(j+age)%4]; ts=int(datetime(day.year,day.month,day.day,9+j,15,tzinfo=BJ).timestamp())
            rows.append(dict(logKey=f'demo-{age}-{j}',taskId=f'demo-task-{age:03}-{j}',createTime=datetime.fromtimestamp(ts,BJ).strftime('%Y-%m-%d %H:%M:%S'),
                             createTs=ts,service='image',model=model,credits=rng.choice([800,1200,1800,2400]),useSecond=rng.randrange(3,31),
                             resultType=1 if (age+j)%29==0 else 0,remark='预览失败样本' if (age+j)%29==0 else ''))
    return rows
