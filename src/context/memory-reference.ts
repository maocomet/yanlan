import type {NormalizedInputMessage} from '../runtime/types.js';
/** Append once, after attachment parts, never into the persisted user message. */
export function withMemoryReference<T extends Pick<NormalizedInputMessage,'content'|'parts'>>(message:T,reference:string):T {
 if(!reference)return message;
 return message.parts?.length?{...message,parts:[...message.parts,{type:'text' as const,text:reference}]}:{...message,content:message.content+reference};
}
