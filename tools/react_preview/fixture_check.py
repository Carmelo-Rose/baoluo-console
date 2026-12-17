"""Check the reused demo and generated fallback report shapes."""
from pathlib import Path
from fixtures import usage_report

def check(report, label):
    assert 'image2ModelImagesMissing' in report['categories']
    models=set(); multi_image_jobs=0; jobs=0; images=0
    for tenant in report['tenants']:
        for day in tenant['days']:
            by_model={}
            for category,model,count,_ in day['features']:
                if category not in ('image2Model','image2ModelImages'): continue
                models.add(model); row=by_model.setdefault(model,[0,0])
                row[category=='image2ModelImages']+=count
            for job_count,image_count in by_model.values():
                jobs+=job_count; images+=image_count
                multi_image_jobs+=int(job_count==1 and image_count>1)
    assert len(models)>=2 and jobs>0 and images>0 and multi_image_jobs>0
    print(f'{label}: {len(models)} models, {jobs} jobs, {images} images, {multi_image_jobs} one-job multi-image rows')

if __name__=='__main__':
    check(usage_report(),'demo or fallback')
    check(usage_report(Path(__file__).with_name('missing-fixture.json')),'generated fallback')
