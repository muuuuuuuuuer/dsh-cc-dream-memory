// Count definition tokens with server usage on paired, neutral controls, not a local proxy tokenizer.
import fs from 'node:fs'
import {makeDriver,protocol} from '../adversarial-037/model.mjs'
import {defs,policy} from './protocol.mjs'
import {root,cost} from './stats.mjs'
if(process.argv[2]!=='--live')throw Error('--live required')
const dir=root+'meter'
fs.mkdirSync(dir)
fs.writeFileSync(dir+'/attempts.ndjson','',{flag:'wx'})
const jobs=[]
for(const p of ['base','focus']) for(const w of [true,false]) for(const lang of ['none','v1','v2','v3']){
  jobs.push([p,w,lang])
}
const driver=makeDriver(dir,jobs.length,0,{...protocol,maxCalls:1,perCall:1})
const records=[]
for(let i=0;i<jobs.length;i+=8)await Promise.all(jobs.slice(i,i+8).map(async([p,w,lang])=>{
  const id=[p,w,lang].join('-')
  const question=(lang==='none'?'':defs[lang]+'\n')+(w?'R 只回答OK。':'G 只回答OK。')
  const t={}
  try{await driver.model(t,id,question,{system:policy(p,w)},[])}
  catch(e){if(e.message!=='output limit')throw e}
  finally {fs.writeFileSync(dir+'/'+id+'.json',JSON.stringify(t),{flag:'wx'})}
  records.push({id,p,w,lang,...cost(t.steps)})
}))
for(const r of records)r.delta=r.input-records.find(a=>a.lang==='none'&&a.p===r.p&&a.w===r.w).input
fs.writeFileSync(dir+'/totals.json',JSON.stringify({records,tally:driver.tally},null,2),{flag:'wx'})
console.log(records.map(a=>[a.id,a.input,a.delta]))
