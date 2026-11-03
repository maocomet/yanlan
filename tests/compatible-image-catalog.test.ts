import {it,expect} from 'vitest';
import {parseModelsByProvider} from '../src/provider-model/parsers.js';
it('compatible catalog preserves explicitly declared image inputs and model IDs',()=>{
 const result=parseModelsByProvider('openai-compatible',{data:[{id:'fixture/vision',architecture:{input_modalities:['text','image'],output_modalities:['text']},context_length:64000,supported_parameters:['tools']}]});
 expect(result[0]).toMatchObject({id:'fixture/vision',inputModalities:['text','image'],contextLength:64000,supportsTools:true});
});
it('compatible catalog without modality metadata stays unknown, independent of its name',()=>{
 const models=parseModelsByProvider('openai-compatible',{data:[{id:'fixture-vision-image'},{id:'deepseek-flash'}]});
 expect(models.map(m=>m.inputModalities)).toEqual([[],[]]);
});
it('compatible catalog preserves text-only and filters malformed metadata',()=>{
 const models=parseModelsByProvider('openai-compatible',{data:[{id:'text',architecture:{input_modalities:['text',false,4]}},{id:'invalid',architecture:{input_modalities:'image'}}]});
 expect(models.map(m=>m.inputModalities)).toEqual([['text'],[]]);
});
it('compatible catalog fix leaves dedicated DeepSeek policy unchanged',()=>{
 const models=parseModelsByProvider('deepseek',{data:[{id:'deepseek-chat'},{id:'deepseek-flash'}]});
 expect(models.map(m=>m.inputModalities)).toEqual([[],['text','image']]);
});
