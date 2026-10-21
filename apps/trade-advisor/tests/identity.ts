import type {Store} from '../server/store.js';
/** Domain tests seed trusted identities directly; HTTP login has its own regression tests. */
export function seedUser(store:Store,username:string,role:'admin'|'user'='user',daily_limit=20){
 return store.provisionUser({id:'test-'+username,username},role,daily_limit);
}
export function seedAdmin(store:Store){return seedUser(store,'admin','admin');}
export function login(store:Store,username:string){return store.createLogin('test-'+username);}
