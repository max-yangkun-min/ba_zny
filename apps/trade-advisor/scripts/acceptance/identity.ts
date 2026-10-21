import {randomUUID} from 'node:crypto';
import type {Store} from '../../server/store.js';
/** Explicit identities for isolated audits; never authorize or modify production users. */
export function auditIdentities(store:Store,primary:string,secondary?:string){
 if((store.db.prepare('SELECT count(*) n FROM users').get() as {n:number}).n!==0)throw new Error('Requires a fresh isolated audit database');
 const admin=store.provisionUser({id:randomUUID(),username:primary},'admin',20);
 const login=store.createLogin(admin.id);
 const other=secondary?store.createLogin(store.provisionUser({id:randomUUID(),username:secondary},'user',20).id):undefined;
 return {login,other};
}
