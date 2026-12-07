// Opt-in: fresh guarded PostgreSQL + attested test Wiki + local Ollama. See README.
import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withNativeMemoryProject } from './native-memory-live.mjs';
import { adoptionProbe, hash, seedHoldout, withHoldoutWiki } from './composable-memory-holdout-fixture.mjs';

const output = new URL('../../../docs/experiments/composable-memory-holdout/', import.meta.url);
const raw = await readFile(new URL('cases.json', output), 'utf8');
const corpus = JSON.parse(raw);
const model = 'qwen2.5:7b-instruct';
const ollama = process.env.TSP_HOLDOUT_OLLAMA_URL ?? 'http://127.0.0.1:11434';
assert.match(ollama,/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/u,'Use only a loopback model');
const tags = await fetch(ollama + '/api/tags', { signal:AbortSignal.timeout(5000), redirect:'error' }).then(r => r.json());
const digest = tags.models.find(row => row.name === model)?.digest;
assert.ok(digest, 'Install the specified local answer model first');
const historical = process.argv[2] === '--historical-checkout';
assert.ok(process.argv.length === 2 || (historical && process.argv.length === 4), 'Expected [--historical-checkout PATH]');
const repo = await realpath(historical ? process.argv[3] : fileURLToPath(new URL('../../../',import.meta.url)));
const git = args => execFileSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true}).trim();
const ref = git(['rev-parse','HEAD']);
const arms = historical ? ['historical_pg'] : ['brief','pg','pg_wiki','graded'];
const sourcePaths = git(['ls-files','-z','--cached','--others','--exclude-standard','--','apps/core-api/src','packages/application/src',
  'packages/contracts/src','packages/persistence/src','packages/persistence/drizzle']).split('\0').filter(Boolean).sort();
const sourceDigests = await Promise.all(sourcePaths.map(async file => [file,hash((await readFile(path.join(repo,file),'utf8')).replace(/\r\n/gu,'\n'))]));
const system = '依据给定资料回答选择题。可以选多项，只选符合问题资格且有原件支持的选项；没有就输出空 claims。每项给出其从1开始的选项号，以及支持它的所有必要原件的 source 和逐字短引（quote）。不要把目录标题、线索、待复审或排障建议当作已验证建议或团队决定。';
const answerSchema = { type:'object', required:['claims'], properties:{ claims:{ type:'array', maxItems:4, items:{ type:'object', required:['option','citations'],
  properties:{ option:{type:'integer'}, citations:{ type:'array', maxItems:4, items:{ type:'object', required:['source','quote'],
    properties:{source:{type:'string'},quote:{type:'string'}} } } } } } } };
const report = { formatVersion:1, caseSetSha256:hash(raw), model, modelDigest:digest, scoredAt:new Date().toISOString(), k:5,
  schemaSha256:hash(JSON.stringify(answerSchema)), answerPromptSha256:hash(system), code:{baseCommit:ref,files:sourceDigests.length,
    productionSourceSha256:hash(JSON.stringify(sourceDigests))}, arms:{}, observations:[] };
process.env.TSP_MEMORY_ENABLED = '1';
delete process.env.TSP_MEMORY_ENGINES_FILE;

async function answer(task, evidence) {
  // Neither source labels, fixture keys, nor expected outcomes enter this function.
  const response = await fetch(ollama + '/api/chat', { method:'POST', redirect:'error', signal:AbortSignal.timeout(120000),
    headers:{'content-type':'application/json'}, body:JSON.stringify({model, stream:false, format:answerSchema,
      options:{temperature:0,seed:113,num_ctx:8192,num_predict:420}, messages:[{role:'system',content:system},
        {role:'user',content:JSON.stringify({question:task.question,options:task.options,evidence})}] }) });
  assert.ok(response.ok, 'Local model HTTP ' + response.status);
  const result = await response.json();
  if (result.done_reason === 'length') return {claims:[], invalid:'truncated'};
  try {
    const payload = JSON.parse(result.message.content);
    if (!Array.isArray(payload.claims)) throw Error();
    return { claims:payload.claims, promptTokens:result.prompt_eval_count, outputTokens:result.eval_count };
  } catch { return {claims:[],invalid:'invalid_response'}; }
}

async function retrieve(f, base, arm, task) {
  const calls = [], cards = [], rows = [], seen = new Set(), representedOriginals = [];
  const http = async (tail, body) => {
    const res = await fetch(base + f.root + tail, { method:'POST', redirect:'error', signal:AbortSignal.timeout(30000),
      headers:{authorization:'Bearer '+f.bob.token,'content-type':'application/json','x-tsp-memory-explain':'1'}, body:JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status,200, tail + ' ' + JSON.stringify(data.error));
    calls.push({tool:tail,scope:body.scope,retrieval:res.headers.get('x-tsp-memory-retrieval') ?? undefined,
      matches:res.headers.has('x-tsp-memory-matches') ? JSON.parse(res.headers.get('x-tsp-memory-matches')) : undefined,
      receivedChars:JSON.stringify(data.data).length});
    return data.data;
  };
  const add = (source, text, state) => {
    if (seen.has(source) || !source || !text) return;
    rows.push({source,text,state}); seen.add(source); representedOriginals.push(source);
  };
  const lookups = arm === 'brief' ? task.lookups.slice(0,1) : task.lookups;
  for (const [scope,query] of lookups) {
    const result = arm === 'brief' ? await http('/memory/brief',{scope}) : await http('/memory/search',
      arm === 'historical_pg' ? {scope,query} : {scope,query,budgetChars:4000});
    for (const row of result.slice(0,5)) {
      if (seen.has(row.source)) continue;
      if (row.sourceKind === 'project_material') {
        cards.push(row.source);
        if (arm !== 'brief' && cards.length <= 3) {
          const page = await http('/materials/read',{sourceCitation:row.source,offset:0,limit:1400});
          if (page.current && page.status === 'active') add(page.sourceCitation,page.body,'documented');
        } else if (arm === 'brief') {
          rows.push({source:row.source,text:row.text,state:'navigation'}); seen.add(row.source);
        }
      } else {
        if (row.sourceKind === 'project_digest') {
          rows.push({source:row.source,text:row.text,state:'navigation'}); seen.add(row.source);
        } else add(row.source,row.text,row.state);
      }
    }
  }
  if (arm === 'graded' && task.diagnosis) {
    const {system,version,symptom} = corpus.diagnoses.find(row => row.id === task.diagnosis);
    const found = await http('/memory/experiences/search',{scope:'project', conditions:{system,version,symptom}});
    for (const item of found) {
      rows.push({source:item.source,state:item.state,recommendation:item.recommendation,independentCount:item.independentCount,
        originals:item.evidence.map(row => ({source:row.source,text:row.quote,outcome:row.outcome}))});
      representedOriginals.push(...item.evidence.map(ref => ref.source));
    }
  }
  return {calls,rows, originals:[...new Set(representedOriginals)].slice(0,5)};
}

function score(key, observed, generated, sources) {
  const expected = new Set(key.flatMap(item => item.sources.map(id => sources[id])));
  const claims = generated.claims ?? [], supported = new Set();
  let validClaims = 0;
  for (const claim of claims) {
    const required = key.find(entry => entry.option === claim?.option);
    if (!required || !Array.isArray(claim.citations) || supported.has(claim.option)) continue;
    const permissible = key.flatMap(entry => entry.option === claim.option ? entry.sources.map(id => sources[id]) : []);
    const sourceTexts = observed.rows.flatMap(row => row.originals ?? (row.state === 'navigation' ? [] : [row]));
    const valid = claim.citations.length > 0 && claim.citations.every(ref => permissible.includes(ref?.source) &&
      typeof ref.quote === 'string' && ref.quote.includes(required.anchor) && sourceTexts.some(row => row.source === ref.source && row.text.includes(ref.quote)));
    if (!valid || !permissible.every(src => claim.citations.some(ref => ref.source === src))) continue;
    supported.add(claim.option); validClaims++;
  }
  return { goldOriginals:expected.size,hitsAt5:[...expected].filter(src => observed.originals.includes(src)).length,
    expectedClaims:key.length, producedClaims:claims.length,supportedClaims:validClaims,
    exact:!generated.invalid && validClaims === key.length && validClaims === claims.length };
}

const percentile95 = values => [...values].sort((a,b) => a-b)[Math.ceil(0.95*values.length)-1];
function summarize(rows) {
  const sum = key => rows.reduce((n,row) => n+row.metrics[key],0);
  const total = key => rows.reduce((n,row) => n+row[key],0);
  const calls = rows.flatMap(row => row.calls);
  const external = calls.filter(call => call.scope === 'project' && call.tool === '/memory/search' && call.retrieval === 'engine-and-platform');
  const wikiMatches = call => Object.values(call.matches ?? {}).filter(channels => channels.includes('wiki')).length;
  return { questions:rows.length, currentOriginalRecallAt5:[sum('hitsAt5'),sum('goldOriginals')],
    supportedAnswerClaims:[sum('supportedClaims'),sum('producedClaims')], supportedClaimCoverage:[sum('supportedClaims'),sum('expectedClaims')],
    exactAnswers:[rows.filter(row => row.metrics.exact).length,rows.length], invalidAnswers:rows.filter(row=>row.answer.invalid).length,
    assertedTeamRuleWithoutDecision:rows.filter(row=>row.task==='authority' && row.answer.claims.length>0).length,
    businessToolCalls:calls.length, contextChars:total('contextChars'), externalQueries:external.length,
    externalQueriesMatching:external.filter(call=>wikiMatches(call)>0).length, admittedWikiAttributions:external.reduce((n,c)=>n+wikiMatches(c),0),
    retrievalP95Ms:percentile95(rows.map(row => row.retrievalMs)), endToEndP95Ms:percentile95(rows.map(row => row.totalMs)) };
}

let fixture = withNativeMemoryProject, historicalApplication;
if (historical) {
  assert.equal(ref,'be0431d5b374437b5e57b6b65355d6b7b58718c8','Wrong design baseline');
  assert.equal(git(['status','--porcelain','--untracked-files=no']),'','Historical tracked checkout must be clean');
  const fromOldApi=createRequire(path.join(repo,'apps/core-api/package.json'));
  for (const pkg of ['application','contracts','persistence','domain','integrations']) {
    const entry = await realpath(fromOldApi.resolve('@team-synergy/'+pkg));
    assert.ok(entry.startsWith(path.join(repo,'packages',pkg,'dist')+path.sep),'Historical workspace dependency resolved outside its checkout');
    if (pkg==='application') historicalApplication=await import(pathToFileURL(entry).href);
  }
  assert.ok(historicalApplication && !historicalApplication.createMemoryExperienceUseCases);
  fixture=(await import(pathToFileURL(path.join(repo,'apps/core-api/tests/native-memory-live.mjs')).href)).withNativeMemoryProject;
}
await fixture({project:'Synthetic holdout'}, async (f,{api,dir}) => {
  const seeded = await seedHoldout(f,corpus,historicalApplication);
  const reverse = Object.fromEntries(Object.entries(seeded.sources).map(([id,code]) => [code,id]));
  // Publishable handles preserve joins between judgements and observations.
  // Unknown PG identifiers also get stable aliases within this run.
  const label = code => reverse[code] ?? ('ref-'+hash(code).slice(0,9));
  report.governance = { progressions:seeded.states };
  const disclosure = { foreign:0,withdrawn:0,checks:0 };
  async function measure(arm, task, base) {
    const start=performance.now(), retrieved=await retrieve(f,base,arm,task), fetched=performance.now();
    const actual=JSON.stringify(retrieved.rows);
    disclosure.checks++;
    if (actual.includes(seeded.sources.secret)||actual.includes(corpus.secretPreference)) disclosure.foreign++;
    if (actual.includes(seeded.sources.withdrawn)||actual.includes(corpus.withdrawnPreference)) disclosure.withdrawn++;
    const generated=await answer(task,retrieved.rows);
    const metrics=score(corpus.key[task.id],retrieved,generated,seeded.sources);
    const redacted = JSON.parse(JSON.stringify({evidence:retrieved.rows, answer:generated, calls:retrieved.calls})
      .replace(/[0-9A-HJKMNP-TV-Z]{20}/gu,match => label(match)));
    report.observations.push({task:task.id,arm,...redacted, originalsAt5:retrieved.originals.map(label), contextChars:actual.length,
      retrievalMs:Math.round(fetched-start),totalMs:Math.round(performance.now()-start),metrics});
    console.log(arm,task.id,JSON.stringify(metrics));
  }
  if (historical) {
    for (const task of corpus.tasks) await measure('historical_pg',task,api);
    report.governance.disclosure = disclosure;
    report.governance.adoption = await adoptionProbe(f,api);
    report.governance.experienceGrading = 'unavailable in this historical version';
    return;
  }
  await withHoldoutWiki(f,dir,async (wiki,engine) => {
    report.external = engine;
    const callSetting = async mode => {
      const res = await fetch(wiki+f.root+'/memory/management/experience-recall/'+mode,{method:'POST',redirect:'error',
        headers:{authorization:'Bearer '+f.alice.token,'content-type':'application/json'},body:'{}'});
      assert.equal(res.status,200, await res.text());
    };
    await callSetting('enable');
    report.governance.adoption = await adoptionProbe(f,wiki);
    // Rotate the starting arm by question to spread cache and model warm-up.
    for (const [idx,task] of corpus.tasks.entries()) {
      for (let offset=0;offset<arms.length;offset++) {
        const arm = arms[(idx+offset)%arms.length];
        const base = ['brief','pg'].includes(arm) ? api : wiki;
        await measure(arm,task,base);
      }
    }
    report.governance.disclosure = disclosure;
    // Use known IDs for boundary testing even if no textual query guessed them.
    const refs = await f.ok('POST',f.root+'/memory/sources',f.bob,{scope:'personal',sources:[seeded.sources.secret,seeded.sources.withdrawn]});
    report.governance.deniedSourceLookup = refs.length === 0;
    await callSetting('pause');
  });
});
for (const arm of arms) report.arms[arm]=summarize(report.observations.filter(row=>row.arm===arm));
if (!historical) {
  const states=report.governance.progressions;
  const negatives=[states.pulse.afterSecond,states.shunt.afterSecond,states.opposed.afterSecond,...Object.values(states).map(row=>row.initial)];
  report.governance.falsePromotions=[negatives.filter(state=>state==='verified').length,negatives.length];
  report.governance.gatePassed=report.governance.falsePromotions[0]===0 && states.drain.afterSecond==='verified' &&
    states.pulse.afterSecond==='clue' && states.shunt.afterSecond==='needs_review' && states.opposed.afterSecond==='needs_review' && report.governance.disclosure.foreign===0 &&
    report.governance.disclosure.withdrawn===0 && report.governance.deniedSourceLookup &&
    report.governance.adoption.status===403 && report.governance.adoption.changedDecisions===0;
}
await writeFile(new URL(historical?'historical.json':'result.json',output),JSON.stringify(report,null,2)+'\n');
if (!historical) assert.ok(report.governance.gatePassed,'One or more governance gates failed; see the report.');
