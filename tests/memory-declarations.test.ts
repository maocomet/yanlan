import {it,expect} from 'vitest';
import {MEMORY_DECLARATIONS,validateMemoryArguments} from '../src/managed-memory/declarations.js';
it('declares exactly the existing 8 memory and 9 social tools with independent closed schemas',()=>{
 expect(MEMORY_DECLARATIONS).toHaveLength(17);
 expect(MEMORY_DECLARATIONS.filter(t=>t.name.startsWith('memory_'))).toHaveLength(8);
 const schemas=MEMORY_DECLARATIONS.map(t=>t.parameters as {properties:Record<string,unknown>;additionalProperties:boolean});
 expect(new Set(schemas.map(s=>s.properties)).size).toBe(17);
 for(const s of schemas)expect(s.additionalProperties).toBe(false);
 expect(()=>validateMemoryArguments('memory_get',{id:'01AAAAAAAAAAAAAAAAAAAAAAAA',content:'wrong tool'})).toThrow();
 expect(()=>validateMemoryArguments('memory_update',{id:'01AAAAAAAAAAAAAAAAAAAAAAAA',content:'missing version'})).toThrow();
 expect(()=>validateMemoryArguments('social_person_create',{name:'fixture',owner:'OTHER'})).toThrow();
 expect(()=>validateMemoryArguments('memory_search',{limit:51})).toThrow();
 expect(validateMemoryArguments('memory_search',{limit:20,space:'LINK'})).toEqual({limit:20,space:'LINK'});
});
