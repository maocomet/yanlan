export function apiPath(input){const u=new URL(input,'https://localhost');if(u.origin!=='https://localhost'||!u.pathname.startsWith('/api/v1/')||u.username||u.password||u.hash||/%2f|%5c|\.\./i.test(u.pathname))throw new Error('仅允许檐岚固定 API');return u.pathname+u.search;}
export function cacheable(path){return !/\/(auth|devices|secrets|skills)(\/|$)|\/headers(?:\?|$)|\/stream(?:\?|$)/.test(path.split('?')[0]);}
export function reconcileOperation(op,remote){if(remote?.generation_id)return {...op,status:'confirmed',generation_id:remote.generation_id};return {...op,status:'needs_user_review'};}
export function mergeMemory(local,remote){if(!local)return {current:remote};if(local.version===remote.version)return {current:local};return {current:local,conflict:{local,remote},needsReview:true};}
