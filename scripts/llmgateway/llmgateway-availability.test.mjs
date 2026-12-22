import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {availability,check} from './llmgateway-availability.mjs';
const model={id:'deepseek-test',architecture:{output_modalities:['text']},providers:[{tools:true,streaming:true,providerId:'one',reasoning_efforts:['high']}]};
const provider={models:[{id:model.id}],additionalModels:[{id:'one/'+model.id}]};
const scope={routing:{C:[{model:model.id,provider:'llmgateway',effort:'max'}]}};
test('route effort, provider exclusions and recovery',()=>{
 const a=availability([model],provider,scope);
 assert.equal(a.affected[0].reason,'unsupported effort');
 const b=availability([model,{...model,id:'deepseek-other'}],provider,scope);
 assert.deepEqual(b.unavailable,[]);
 const c=availability([{...model,id:'other'},{...model,providers:[{...model.providers[0],providerId:'together-ai'}]}],provider,scope);
 assert.equal(c.unavailable.length,2);
 assert.equal(c.affected[0].reason,'no eligible provider');
});
test('an active profile replaces all legacy overrides, while inherited grades and M are checked once',()=>{
 const missing=id=>({provider:'llmgateway',model:id,effort:null});
 const settings={
  routing:{M:[missing('coordinator')],B:[missing('global-b')]},
  projectRouting:{app:{A:[missing('legacy-a')],B:[missing('legacy-b')]}},
  projectConfigurations:{
   app:{activeId:'new',configurations:[
    {id:'old',routes:{C:[missing('inactive-c')]}},
    {id:'new',routes:{A:[missing('active-a')],D:[{provider:'codex',model:'other',effort:null},...scope.routing.C]}},
   ]},
   docs:{activeId:'only',configurations:[{id:'only',routes:{C:[missing('docs-c')]}}]},
  },
 };
 const before=structuredClone(settings);
 const {affected}=availability([model],provider,settings);
 assert.deepEqual(affected.map(r=>[r.project,r.grade,r.priority,r.model]),[
  ['default','M',1,'coordinator'],['default','B',1,'global-b'],
  ['app','A',1,'active-a'],['app','D',2,model.id],['docs','C',1,'docs-c'],
 ]);
 assert.equal(affected.find(r=>r.grade==='D').reason,'unsupported effort');
 assert.deepEqual(settings,before);
});
test('legacy overrides apply when a profile is absent, unselected or missing, but not when empty and active',()=>{
 const configurations=[{id:'saved',routes:{}}];
 const {affected}=availability([model],provider,{
  projectRouting:{legacy:scope.routing,off:scope.routing,stale:scope.routing,empty:scope.routing},
  projectConfigurations:{
   off:{activeId:null,configurations},stale:{activeId:'deleted',configurations},empty:{activeId:'saved',configurations},
  },
 });
 assert.deepEqual(affected.map(r=>r.project),['legacy','off','stale']);
});
test('authenticated check caches, alerts only on changes, and keeps good data after outages',async t=>{
 const root=mkdtempSync(join(tmpdir(),'paseo-availability-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const path of ['provider-homes/llmgateway','plugin-data/coordinator-board'])mkdirSync(join(root,path),{recursive:true});
 writeFileSync(join(root,'config.json'),JSON.stringify({agents:{providers:{llmgateway:provider}}}));
 writeFileSync(join(root,'plugin-data/coordinator-board/scope.json'),JSON.stringify(scope));
 let data=[{...model,id:'other'}],calls=0;
 const alerts=[];
 const run=(force=true)=>check(root,'test',async(url,init)=>{
  calls++;
  assert.equal(init.headers.authorization,'Bearer test');
  assert.equal(init.redirect,'error');
  return Response.json({data});
 },msg=>alerts.push(msg),force);
 await run(); await run(false); assert.equal(calls,1);
 await run(); assert.equal(alerts.length,1);
 data=[{...model,providers:[{...model.providers[0],reasoning_efforts:['max']}]}];
 const ok=await run();assert.equal(alerts.length,2);assert.deepEqual(ok.affected,[]);
 data=[];await assert.rejects(run());
 await assert.rejects(check(root,'test',async()=>new Response('',{status:503}),undefined,true));
 assert.deepEqual(JSON.parse(readFileSync(join(root,'provider-homes/llmgateway/availability.json'))),ok);
});

test("example routes separate coordinator and worker grades and support provider-qualified lookup", () => {
  for (const name of ["balanced", "fast-coding"]) {
    const file = new URL("./presets/" + name + ".json", import.meta.url);
    const routing = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(routing).sort(), ["A", "B", "C", "D", "M"]);
    const data = [];
    for (const choices of Object.values(routing)) {
      assert.equal(choices[0].provider, "llmgateway");
      for (const choice of choices) {
        if (choice.provider !== "llmgateway") continue;
        const [providerId, id] = choice.model.split("/");
        assert.ok(id && providerId);
        data.push({ id, architecture: { output_modalities: ["text"] },
          providers: [{ providerId, streaming: true, tools: true, reasoning_efforts: [choice.effort] }] });
      }
    }
    assert.deepEqual(availability(data, { models: [] }, { routing }).affected, []);
  }
});
