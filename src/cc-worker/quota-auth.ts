import {open,lstat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute,dirname,join} from 'node:path';

/** Separate, operator-provisioned CLI OAuth credential. Never changes the chat credential or refreshes it implicitly. */
export async function readQuotaAuthorization(path:string,now=new Date(),expectedAccountId?:string):Promise<string|undefined>{
 try {
  if(!isAbsolute(path))return undefined;
  const parent=await lstat(dirname(path));
  if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o077)!==0||parent.uid!==(process.getuid?.()??parent.uid))return undefined;
  // An operator pins the already verified account, so later independent login/renewal
  // cannot silently substitute another account's quota. This is not proof of chat identity.
  if(expectedAccountId!==undefined){
   const profile=await open(join(dirname(path),'.claude.json'),constants.O_RDONLY|constants.O_NOFOLLOW);
   try{
    const stat=await profile.stat();
    if(!stat.isFile()||stat.size>1024*1024||(stat.mode&0o077)!==0||stat.uid!==parent.uid)return undefined;
    const data=JSON.parse(await profile.readFile('utf8')) as {oauthAccount?:{accountUuid?:unknown}};
    if(!expectedAccountId||data.oauthAccount?.accountUuid!==expectedAccountId)return undefined;
   }finally{await profile.close();}
  }
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
   const stat=await file.stat();
   if(!stat.isFile()||stat.size>32768||(stat.mode&0o077)!==0||stat.uid!==(process.getuid?.()??stat.uid))return undefined;
   const data=JSON.parse(await file.readFile('utf8')) as {claudeAiOauth?:{accessToken?:unknown;expiresAt?:unknown;scopes?:unknown}};
   const auth=data.claudeAiOauth;
   if(!auth||typeof auth.accessToken!=='string'||!/^[-A-Za-z0-9._~]+$/.test(auth.accessToken)||auth.accessToken.length>8192||typeof auth.expiresAt!=='number'||auth.expiresAt<=now.getTime()+30_000||!Array.isArray(auth.scopes)||!auth.scopes.includes('user:profile'))return undefined;
   return auth.accessToken;
  }finally{await file.close();}
 }catch{return undefined;}
}
