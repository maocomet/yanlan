import { it, expect } from 'vitest';
import fixtures from './fixtures/artifact-css-v11.json';
import { validatePdfSource } from '../src/artifacts/pdf.js';
import { ARTIFACT_TOOLS } from '../src/artifacts/tools.js';
import { expandArtifactCandidates, toolboxPlan, frozenCatalog, compactToolboxWire, toolboxHistory } from '../src/toolbox/core.js';
it.each(fixtures.allowed)('safe CSS parses without a regex-only escape ban (%#)',html=>expect(()=>validatePdfSource(html)).not.toThrow());
it.each(fixtures.denied)('dangerous CSS/HTML rejected (%#)',html=>expect(()=>validatePdfSource(html)).toThrow());
it('authorized file group defaults to the searchable box only with a configured search capability; explicit choices win',()=>{
 expect(frozenCatalog(toolboxPlan(ARTIFACT_TOOLS,{},true)).map(t=>t.name)).toEqual(ARTIFACT_TOOLS.map(t=>t.name));
 expect(frozenCatalog(toolboxPlan(ARTIFACT_TOOLS,{},false))).toHaveLength(0);
 expect(toolboxPlan(ARTIFACT_TOOLS,{artifact_begin:false},true).some(t=>t.name==='artifact_begin')).toBe(true);
 expect(frozenCatalog(toolboxPlan([],{},true))).toHaveLength(0);
 const group=expandArtifactCandidates(['artifact_begin'],ARTIFACT_TOOLS);expect(group).toEqual(ARTIFACT_TOOLS.map(t=>t.name));
 expect(expandArtifactCandidates(['artifact_begin','another'],[...ARTIFACT_TOOLS,{name:'another'}])).toHaveLength(5);
 expect(expandArtifactCandidates(['artifact_begin'],ARTIFACT_TOOLS.slice(0,2))).toEqual(['artifact_begin','artifact_append']);
});
it('descriptions put actual bilingual search intent before technical limits',()=>{
 expect(ARTIFACT_TOOLS[0]!.description!.slice(0,180)).toContain('Create/design');
 expect(ARTIFACT_TOOLS[1]!.description!.slice(0,180)).toContain('<style>');
 expect(ARTIFACT_TOOLS[2]!.description!.slice(0,180)).toContain('Finalize/publish');
});

it('source diagnostics preserve a static stage/category without carrying the source',()=>{try{validatePdfSource('<style>p{background:url(file:///PRIVATE)}</style>');throw Error('must reject');}catch(e){expect(e).toMatchObject({technicalDetails:{stage:'source_validation',reason:'pdf_invalid_css'}});expect(JSON.stringify(e)).not.toContain('PRIVATE');}});

it('current workflow retains exact handles after begin is described; next-turn history still removes discovery payloads',()=>{
 const candidates=ARTIFACT_TOOLS.map((t,index)=>({tool_id:t.name,version:String(index).repeat(64),description:'temporary long description'}));
 const wire=[{role:'assistant',tool_calls:[{id:'search',function:{name:'toolbox_search',arguments:'{}'}}]},{role:'tool',tool_call_id:'search',content:JSON.stringify({status:'found',candidates})},{role:'assistant',tool_calls:[{id:'describe',function:{name:'toolbox_tool',arguments:JSON.stringify({action:'describe',tool_id:'artifact_begin',version:candidates[0]!.version})}}]},{role:'tool',tool_call_id:'describe',content:JSON.stringify({tool_id:'artifact_begin',version:candidates[0]!.version,parameters:{type:'object'}})}];
 const receipt=JSON.parse(compactToolboxWire(wire)[1]!.content as string);expect(receipt.candidates).toHaveLength(4);expect(receipt.candidates[2]).toEqual({tool_id:'artifact_finalize',version:candidates[2]!.version});expect(JSON.stringify(receipt)).not.toContain('temporary long description');expect(toolboxHistory('toolbox_search',{},receipt)).not.toHaveProperty('candidates');
});
