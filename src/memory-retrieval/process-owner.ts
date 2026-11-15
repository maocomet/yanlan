import {hostname} from 'node:os';
import {readFileSync} from 'node:fs';
function start(pid:number){try{return readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1]!.split(' ')[19];}catch{return null;}}
export const retrievalOwner=[hostname(),process.pid,start(process.pid)??'unknown'].join('|');
/** Heartbeat age is never proof of death. On another host or permission failure,
 * preserve the claim for inspection rather than risking duplicate paid requests. */
export function retrievalOwnerIsDead(value:string|null){
 if(!value)return false;
 const [host,pid,stamp]=value.split('|');if(host!==hostname()||!/^\d+$/.test(pid??''))return false;
 const current=start(Number(pid));if(current&&stamp!=='unknown')return current!==stamp;
 try{process.kill(Number(pid),0);return false;}catch(e){return(e as NodeJS.ErrnoException).code==='ESRCH';}
}
