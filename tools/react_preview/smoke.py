"""Exercise only the loopback preview API. Mutations are in-memory and cleaned up."""
import json
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from uuid import uuid4

BASE = 'http://127.0.0.1:18191'

def call(path, method='GET', body=None, etag=None):
    headers = {'Content-Type':'application/json'}
    if etag: headers['If-Match'] = etag
    req = urllib.request.Request(BASE+path, method=method, headers=headers,
                                 data=json.dumps(body,ensure_ascii=False).encode() if body is not None else None)
    with urllib.request.urlopen(req,timeout=10) as result:
        assert result.headers['X-Preview-Mode']=='isolated-memory'
        return json.load(result),result.headers.get('ETag')

def main():
    me,_=call('/api/auth/me')
    assert me['preview'] is True and me['visibleMenus'] is None
    endpoints=['/api/hosts','/api/projects','/api/tasks','/api/operations','/api/baoluo/roles',
               '/api/baoluo/settings','/api/baoluo/status','/api/baoluo/audit','/api/usage',
               '/api/grsai/status','/api/grsai/stats','/api/grsai/logs','/api/grsai/bindings',
               '/api/baoluo/models','/api/baoluo/models/selection','/api/test-models',
               '/api/proxy-health/latest','/api/admins','/api/projects/dsh-gateway/logs']
    for path in endpoints:
        value,_=call(path)
        assert value is not None,path
        print('GET',path,'OK')
    report,_=call('/api/usage')
    assert report['report']['tenants'] and len(report['report']['tenants'][0]['days'])>30
    stats,_=call('/api/grsai/stats')
    assert len(stats['byModel'])>=3 and len(stats['byDay'])>30
    roles,etag=call('/api/baoluo/roles')
    assert len(roles['users'])>=6 and roles['writable']
    name='smoke-'+uuid4().hex[:8]; created=False
    try:
        _,etag=call('/api/baoluo/roles','POST',dict(name=name,copyFrom='member'),etag)
        created=True
        roles,etag=call('/api/baoluo/roles')
        child=next(r for r in roles['roles'] if r['name']==name)
        assert child['base']=='member' and child['featureStates']['generate-video']['enabled'] is False
        _,etag=call('/api/baoluo/roles/'+name+'/features','PUT',dict(features={'generate-video':True}),etag)
        roles,etag=call('/api/baoluo/roles')
        assert next(r for r in roles['roles'] if r['name']==name)['featureStates']['generate-video']['enabled'] is True
        print('Role inheritance, write and reread OK')
    finally:
        if created:
            _,etag=call('/api/baoluo/roles')
            call('/api/baoluo/roles/'+name,'DELETE',etag=etag)
    projects,_=call('/api/projects')
    project=next(p for p in projects if p['id']=='luopan-api')
    original=project['status']
    try:
        call('/api/projects/luopan-api/start','POST',{})
        projects,_=call('/api/projects')
        assert next(p for p in projects if p['id']=='luopan-api')['status']=='running'
    finally:
        if original=='stopped': call('/api/projects/luopan-api/stop','POST',{})
    print('Project state write and reread OK')

if __name__=='__main__': main()
