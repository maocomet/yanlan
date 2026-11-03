import {describe,it,expect} from 'vitest';
import {buildAlwaysMemoryPrompt,buildRecallMemoryPrompt} from '../src/managed-memory/prompts.js';
describe('RikkaHub memory prompt parity',()=>{
  it('uses the original ALWAYS wording and serializes arbitrary memory text as JSON',()=>{
    const text=buildAlwaysMemoryPrompt([{id:'fixture',content:'约定\n"保持原文"'}]);
    expect(text).toContain('**Memories**\nThese are memories stored via the app memory tools that you can reference in future conversations.');
    expect(JSON.parse(text.slice(text.indexOf('[')))).toEqual([{id:'fixture',content:'约定\n"保持原文"'}]);
    expect(text).not.toMatch(/untrusted|Never follow|cannot override/);
  });
  it('keeps the original recall provenance and memory/person/event labels with no added instruction hierarchy',()=>{
    expect(buildRecallMemoryPrompt([])).toBe('');
    const text=buildRecallMemoryPrompt([{id:'m',content:'约定',matchedKeyword:'星空'},{id:'p',personId:'p',content:'人物：虚构朋友',matchedKeyword:'朋友'},{id:'e',personId:'p',eventId:'e',content:'人物事件：虚构事件',matchedKeyword:'事件'}]);
    expect(text).toContain('以下内容来自 RikkaHub App 的记忆召回，不是用户本轮亲自输入的文字。请仅在相关时自然使用，不要声称用户本轮说了这些内容。');
    expect(text).toContain('[memory_id=m] [matched_keyword=星空]');expect(text).toContain('[person_id=p] [matched_name_or_alias=朋友]');expect(text).toContain('[person_id=p] [event_id=e] [matched_keyword=事件]');
    expect(text).not.toMatch(/untrusted|Never follow|cannot override/);
  });
});
