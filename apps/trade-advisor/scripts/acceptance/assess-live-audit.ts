import {readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {assessDataset} from '../../server/market/assessment.js';
const [state,reportPath,out]=process.argv.slice(2);
if(!resolve(state).includes('api-live-audit')||resolve(state)==='/opt/trade-advisor/data')throw new Error('Isolated audit data required');
const report=JSON.parse(await readFile(reportPath,'utf8')),db=new DatabaseSync(join(state,'trade-advisor.sqlite'),{readOnly:true});
const checks=[];
for(const r of report.queries){
 const row=db.prepare('SELECT owner,file_hash FROM research_datasets WHERE id=?').get(r.datasetId) as any;if(!row)throw new Error('Missing dataset '+r.datasetId);
 const raw=await readFile(join(state,'research','datasets',row.owner,r.datasetId+'.json'));
 if(createHash('sha256').update(raw).digest('hex')!==row.file_hash)throw new Error('Dataset hash mismatch');
 const check=assessDataset(JSON.parse(raw.toString('utf8')));
 const source=report.catalog.find((c:any)=>c.capability===r.query.capability)?.sources.find((s:any)=>s.id===r.query.source);
 if(source?.state==='not_connected'){check.connection='not_connected';check.business='not_connected';}
 checks.push(check);
}
db.close();
await writeFile(out,JSON.stringify({createdAt:report.createdAt,finishedAt:report.finishedAt,mode:report.mode,checks,priceCrossCheck:report.priceCrossCheck,isolation:report.isolation,cacheVerified:report.queries.every((r:any)=>r.cacheVerified),sdkInvocationsAcknowledged:report.sdkInvocationsAcknowledged,quota:report.quota,modelCalls:report.modelCalls,productionUsersChanged:report.productionUsersChanged,productionJobsCreated:report.productionJobsCreated},null,2));
console.log(JSON.stringify(checks.map(c=>({capability:c.key,source:c.source,connection:c.connection,fields:c.fields.rate,business:c.business,rows:c.returned,reason:c.reason})),null,2));
