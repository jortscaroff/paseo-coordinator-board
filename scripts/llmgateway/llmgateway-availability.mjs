import {readFileSync, writeFileSync, renameSync, rmSync, mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const read = file => JSON.parse(readFileSync(file,'utf8'));
function monitoredRoutes(scope) {
  // Match Board projectRouteOverrides. A selected profile replaces the whole
  // legacy override, and inherited grades are checked once with the defaults.
  const overrides = new Map(Object.entries(scope.projectRouting ?? {}));
  for (const [project,state] of Object.entries(scope.projectConfigurations ?? {})) {
    const active = state.configurations?.find(profile => profile.id === state.activeId);
    if (active) overrides.set(project, active.routes);
  }
  return [['default',scope.routing], ...overrides];
}

export function availability(data, provider, scope) {
  const routes = new Map();
  for (const model of data) {
    if (!model.id || !Array.isArray(model.providers)) throw Error('Incomplete model catalog');
    if (!model.architecture.output_modalities.includes('text') || ['gpt-6.2-sol','gpt-6.2-astra'].includes(model.id)) continue;
    for (const p of model.providers) {
      if (!p.providerId || !p.tools || !p.streaming || p.deactivated) continue;
      if (p.providerId==='together-ai' && model.id.startsWith('deepseek')) continue;
      for (const id of [model.id,p.providerId+'/'+model.id]) {
        if (!routes.has(id)) routes.set(id,[]);
        routes.get(id).push(p);
      }
    }
  }
  if (!routes.size) throw Error('No compatible gateway models returned');
  const unavailable = [...(provider.models ?? []), ...(provider.additionalModels ?? [])].map(m=>m.id).filter(id=>!routes.has(id)).sort();
  const affected = [];
  for (const [project,grades] of monitoredRoutes(scope)) {
    for (const [grade,choices] of Object.entries(grades??{})) {
      choices.forEach(({provider,model,effort},i)=>{
        if (provider!=='llmgateway') return;
        const providers=routes.get(model);
        if (providers?.some(p=>!effort || !Array.isArray(p.reasoning_efforts) || p.reasoning_efforts.includes(effort))) return;
        affected.push({project,grade,priority:i+1,model,effort,reason:providers?'unsupported effort':'no eligible provider'});
      });
    }
  }
  return {unavailable,affected,available:[...routes.keys()].sort()};
}

export async function check(root, key, request=fetch, notify=()=>{}, force=false,sync=null) {
  const directory=join(root,'provider-homes','llmgateway');
  const file=join(directory,'availability.json');
  let last;
  try {last=read(file)} catch(error){if(error.code!=='ENOENT' && !(error instanceof SyntaxError)) throw error}
  if (!force && Date.now()-Date.parse(last?.checkedAt)<900000) return last;
  if (!key) throw Error('Missing gateway key');
  const response=await request('https://api.llmgateway.io/v1/models',{
    headers:{authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(5000)
  });
  if (!response.ok) throw Error('Gateway HTTP '+response.status);
  const {data}=await response.json();
  const result=availability(data,read(join(root,'config.json')).agents.providers.llmgateway,
    read(join(root,'plugin-data/coordinator-board/scope.json')));
  sync?.(root,data,result.available);
  result.checkedAt=new Date().toISOString();
  mkdirSync(directory,{recursive:true,mode:0o700});
  const tmp=file+'.'+process.pid+'.tmp';
  try {
    writeFileSync(tmp,JSON.stringify(result,null,2),{mode:0o600,flag:'wx'});
    renameSync(tmp,file);
  } finally {rmSync(tmp,{force:true})}
  const changes=r=>JSON.stringify([r?.unavailable??[],r?.affected??[]]);
  if (changes(result)!==changes(last)) {
    const grades=[...new Set(result.affected.filter(r=>r.priority===1).map(r=>r.grade))].sort();
    const missing=result.unavailable.filter(id=>!id.includes('/'));
    notify([grades.length?'Unavailable primary grades: '+grades.join(', '):'No blocked primary grades',
      missing.length?'Unavailable models: '+missing.join(', '):'',
      result.unavailable.length+' unavailable choices, '+result.affected.length+' affected routes'].filter(Boolean).join('. '));
  }
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const root = process.env.PASEO_HOME || join(homedir(), '.paseo');
  const result = await check(root, process.env.LLMGATEWAY_API_KEY, fetch, undefined, process.argv.includes('--force'));
  console.log(JSON.stringify({
    checkedAt: result.checkedAt,
    unavailable: result.unavailable.length,
    affected: result.affected.length,
    primaryGrades: [...new Set(result.affected.filter(route => route.priority === 1).map(route => route.grade))],
  }));
}
