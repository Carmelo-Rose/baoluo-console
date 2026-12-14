import { expect, it } from 'vitest';
import { approved, blank, payload, presentation, selected, stateOf, type Edition, readyClips } from '../src/announcements';

function version():Edition {
  const ready={...blank(),title:'商品套图',video:'clip',poster:'cover',selected:true,digest:'hash'};
  const decision={actor:'editor',at:'2026-12-14',digest:'hash',comment:'',verdict:'approve' as const};
  return {date:'2026-12-14',candidate:'candidate',base:'live',revision:3,layout:'card',items:[
    {...ready,id:'first',decision}, {...ready,id:'second',decision:{...decision,verdict:'skip'}},
    {...ready,id:'third',selected:false}, {...ready,id:'fourth',poster:null},
    {...ready,id:'fifth',action:'open'},
  ]};
}

it('keeps studio previews undated and tracks shipped clips by digest',()=>{
  const studio={...version(),date:'studio-winter'};
  expect(presentation(studio).date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(readyClips([studio,version()],[])).toHaveLength(1);
  expect(readyClips([studio],[{date:'2026-12-15',digests:{first:'hash'}}])[0].dates).toEqual(['2026-12-15']);
  expect(readyClips([studio],[{date:'2026-12-15',digests:{first:'other'}}])[0].dates).toEqual([]);
});

it('sends only editable data when sorting or editing',()=>{
  const doc=version();
  doc.items.reverse();
  const body=payload(doc);
  expect(body.revision).toBe(3);
  expect(body.items[0].id).toBe('fifth');
  for(const row of body.items){
    expect(row).not.toHaveProperty('digest');
    expect(row).not.toHaveProperty('decision');
  }
});

it('limits the presentation to selected complete demos in order and hides inactive actions',()=>{
  const doc=version();
  expect(selected(doc)).toBe(4);
  expect(approved(doc)).toBe(1);
  expect(doc.items.map(stateOf)).toEqual(['已采用','已跳过','未选中','待制作','待审核']);
  const {pages}=presentation(doc);
  expect(pages.map(page=>page.id)).toEqual(['first','fifth']);
  expect(pages[0].action).toBeUndefined();
  expect(pages[1].action?.kind).toBe('open');
  expect(pages[1].video).toBe('/api/announcements/media/clip');
});
