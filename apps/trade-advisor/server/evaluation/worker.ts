import {parentPort,workerData} from 'node:worker_threads';
import {prepareHistoricalData} from './coverage.js';
import {calculateHistoricalPortfolio} from './historical.js';
try{parentPort!.postMessage({ok:true,result:workerData.kind==='coverage'?prepareHistoricalData(workerData.input.request,workerData.input.datasets):calculateHistoricalPortfolio(workerData.input)});}catch(e){parentPort!.postMessage({ok:false,error:e instanceof Error?e.message:'历史核算失败'});}
