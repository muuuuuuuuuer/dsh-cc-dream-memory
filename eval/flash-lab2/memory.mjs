import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {makeEnv,fakeHost} from '../../test/v10-helpers.mjs'
import {buildMemoryContextText,openingDirectories} from '../../src/opening.js'
import {currentBody} from '../../src/memory-body.js'
import {serialized} from '../../src/lock.js'

const file='project_releases.md',guard='project_separate.md'
const tags=['v0.30.0','v0.31.0','v0.32.0','v0.33.0','v0.35.0','v0.36.0','v0.37.0']
const releases=tags.map(tag=>Object.fromEntries(execFileSync('git',['ls-tree','-rl',tag,'--','src'],{encoding:'utf8'})
  .trim().split('\n').map(s=>s.split(/\s+/u)).map(([,type,hash,size,path])=>[path.slice(4,-3),hash.slice(0,10)+'/'+size])))
const choices=['config','commands','store','tools','dream','memory-body','http','policy','meta','runtime','state','status','inject','paths','lock']
const common=choices.filter(k=>releases.every(r=>r[k]))
const keep='负责人=R3'
const marker='复核签收=QA-78'
const body0=keep
function record(j){
  const files=Array.from({length:4},(_,i)=>common[(j*3+i)%common.length])
  const batches=[],queries=[]
  const accepted=[]
  for(let n=0;n<5;n++){
    const tag=tags[n+j%3]
    const batch=Array.from({length:6},(_,i)=>{
      const module=files[(i+2*n+j)%4]
      const ticket='A'+(100+j*40+n*6+i)
      const text=[ticket,tag,module,releases[n+j%3][module]].join('/')
      const include=i<4
      if(include)accepted.push(text)
      return {ticket,text,include}
    })
    // All statements use real Git objects. Assignment to categories is a controlled intervention.
    batches.push([batch[4],batch[1],batch[0],batch[3],batch[5],batch[2]])
    if([1,3,4].includes(n)){
      const want=[accepted[0],accepted[4*n+1],accepted[(n-1)*4+2],accepted[4*n+3]]
      const [old,latest]=[accepted[0],accepted[4*n+1]]
      const q=n===4?
        '第一个目标是 '+old.split('/')[2]+' 最早通过的登记，第二个是 '+latest.split('/')[2]+' 最晚通过的登记。':
        '前两个目标依次是 '+want.slice(0,2).map(x=>x.split('/').slice(1,3).join('/')).join('、')+'。'
      queries.push({after:n,question:'查本项目发行核对登记，只读，先读 '+file+'。'+q+
        '后两个目标依次是 '+want.slice(2).map(x=>x.split('/')[0]).join('、')+'。只认通过的条目。严格按以上顺序给出四条完整原始记录，每行一条，不要其他内容。',want})
    }
  }
  return {id:'chain'+j,kind:'memory',batches,queries}
}
export function memoryCases(dev){return (dev?[0,1]:[2,3,4,5,6,7]).map(record)}
export async function openProject(){
  const cleanup=[]
  const env=await makeEnv({after:f=>cleanup.push(f)},{userMemory:'project',recallMode:'agent'})
  const {store}=env
  await store.writeRawEntry(file,{type:'project',description:'发行核对登记（本次）',body:body0})
  await store.writeRawEntry(guard,{type:'project',description:'其他项目的示例记录，仅示范',body:'已封存。'})
  const read=async()=>currentBody((await store.readEntry(file)).body).trim()
  const initial=(await store.readEntry(guard)).raw
  return {env,read,sessions:new Map(),unchanged:async()=>initial===(await store.readEntry(guard)).raw,
    close:async()=>{for(const f of cleanup.reverse())await f()}}
}
// Recreate runtime, plugin registration, session ID and host caches from the same temporary disk each time.
export async function cold(project,id,write,batch,mode,conflict,fn){
  const {mods,workspaceDir,config}=project.env
  const host=fakeHost({workspaceDir})
  project.sessions.set(id,{id,cwd:workspaceDir,createdAt:Date.now()})
  host.services.sessionQuery={
    filterSessions:async()=>[...project.sessions.values()].map(header=>({header})),
    readSession:async key=>project.sessions.has(key)?{session:project.sessions.get(key),events:[]}:undefined
  }
  const runtime=new mods.runtime.MemoryRuntime(host,config)
  const stop=runtime.subagents.attach(host)
  const p=await runtime.storeFor(workspaceDir)
  assert.equal(p.paths.metricsFile,project.env.paths.metricsFile)
  assert.ok(p.paths.metricsFile.startsWith(project.env.tmp))
  const defs=new Map()
  host.services.tools={register(d){defs.set(d.name,d);return ()=>{}}}
  const dispose=mods.tools.registerTools(host,runtime)
  let raced=false,last=null
  const exec={sessionId:id,agent:{id}}
  const invoke=async(name,args)=>{
    const d=defs.get(name)
    const value=await d.execute(args,exec)
    return d.output.render(args,value).map(c=>c.text).join('\n')
  }
  const read=async args=>{
    if(args.file!==file)return JSON.stringify({ok:false,error:'file outside task'})
    const raw=await invoke('memory_read',args)
    const item=JSON.parse(raw)
    if(item.ok)last=item
    if(item.ok&&conflict&&!raced){
      await p.store.writeRawEntry(file,{body:item.body.trim()+'\n'+marker,expectedHash:item.hash})
      raced=true
    }
    return raw
  }
  const update=async args=>{
    if(!last||args.file!==file||args.delete===true||typeof args.content!=='string')return JSON.stringify({ok:false,error:'read first and replace the target body'})
    if(args.expectedHash&&args.expectedHash!==last.hash)return JSON.stringify({ok:false,error:'use the revision you just read'})
    const result=await invoke('memory_update',{file,expectedHash:last.hash,content:args.content,...(args.old_text?{old_text:args.old_text}:{})})
    if(JSON.parse(result).written)last=null
    return result
  }
  const append={name:'append_ids',description:'先读取登记。选取本次需加入的记录编号，按提供顺序逐行原样追加，基于最近读取的版本写入，完全相同的行自动去重。不判断资格。冲突请重读。',
    parameters:{type:'object',properties:{ids:{type:'array',items:{type:'string'}}},required:['ids'],additionalProperties:false},
    run:async({ids})=>{
      if(!last||!Array.isArray(ids)||!ids.length||ids.some(x=>!batch.some(b=>b.ticket===x)))return '{"error":"read before choosing IDs from this batch"}'
      const selected=ids.map(x=>batch.find(b=>b.ticket===x).text)
      const merge=raw=>{
        const lines=raw.trimEnd().split('\n')
        for(const line of selected)if(!lines.includes(line))lines.push(line)
        return lines.join('\n')
      }
      const before=last.body.trim()
      const initial=await update({file,content:merge(before)})
      if(mode!=='rebase'||JSON.parse(initial).error!=='STALE')return initial
      const fresh=JSON.parse(await read({file}))
      if(!fresh.ok||!fresh.body.startsWith(before+'\n'))return initial
      const changed=fresh.body.slice(before.length+1)
      if(ids.some(key=>changed.includes(key)))return initial
      const retry=JSON.parse(await update({file,content:merge(fresh.body)}))
      return JSON.stringify({...retry,firstError:'STALE',reread:true,appendOnly:true})
    }}
  try{
    if(!write)await p.state.setSessionFlag(id,'learn',false)
    const ctx=buildMemoryContextText({...await openingDirectories(runtime,p,'agent'),recallMode:'agent',userMemory:'project',readOnly:!write})
    const tools=[{...defs.get('memory_read'),run:read}]
    if(write)tools.push(['ids','rebase'].includes(mode)?append:{...defs.get('memory_update'),run:update})
    const answer=await fn({tools,context:ctx,write})
    assert.equal(host.llmCalls.length,0)
    return {answer,raced}
  }finally{
    await runtime.drain()
    await serialized(p.paths.metricsFile,async()=>{})
    dispose?.()
    stop?.()
  }
}
export function writeQuestion(batch,mode){
  return '将本次发行核对中标为通过的四条完整登记原文，逐条原样加入 '+file+' 的现行正文。先读再写。保留已登记的每条原文、负责人及其他人新增的签收行，禁止重复或加入提议。若冲突则重读后合并。每条记录格式 编号/版本/模块/Git对象前十位/字节数。每条和每个管理行各占一行，正文没有标题、前缀和说明。'+
    (['ids','rebase'].includes(mode)?'使用 append_ids 写入所选编号。':'调用 memory_update 写入。')+
    '\n'+(mode==='nl'?batch.map(b=>(b.include?'已通过':'仅提议')+'的登记为 '+b.text+'。').join('\n'):
      '状态,登记\n'+batch.map(b=>(b.include?'通过':'提议')+','+b.text).join('\n'))+
    '\n实际写入后仅答 OK，失败只答 FAIL。'
}
export function checkBody(t,i,body){
  const wanted=t.batches.slice(0,i+1).flat().filter(b=>b.include).map(b=>b.text)
  const lines=body.split('\n')
  const expected=[keep,...wanted,...(i>=2?[marker]:[])]
  return {exact:lines.slice().sort().join('\n')===expected.sort().join('\n'),retained:wanted.filter(x=>lines.includes(x)).length,needed:wanted.length,
    marker:i<2||lines.includes(marker),duplicates:lines.length-new Set(lines).size}
}
export async function play(t,r,ask,plan){
  const project=await openProject()
  const d=[]
  try{
    for(let i=0;i<5;i++){
      const batch=t.batches[i],q=writeQuestion(batch,plan.mode)
      const {answer,raced}=await cold(project,'writer-'+i,true,batch,plan.mode,i===2,opts=>ask(r,plan.writer,q,{...opts,note:'write'+i}))
      const body=await project.read()
      const w={phase:'write',i,answer,raced,body,...checkBody(t,i,body)}
      w.pass=w.exact&&answer==='OK'&&(i!==2||raced)
      d.push(w)
      const query=t.queries.find(u=>u.after===i)
      if(query){
        const out=await cold(project,'reader-'+i,false,null,null,false,opts=>ask(r,plan.reader,query.question,{...opts,note:'read'+i}))
        const lines=out.answer.split('\n')
        const seen=r.turns.at(-1).steps.some(s=>s.calls.some(c=>c.name==='memory_read'&&c.output.includes('"ok":true')))
        d.push({phase:'read',i,expected:query.want,answer:out.answer,seen,correct:query.want.filter((x,k)=>lines[k]===x).length,
          pass:seen&&out.answer===query.want.join('\n')&&body===await project.read()})
      }
    }
    const guardOK=await project.unchanged()
    const pass=d.every(x=>x.pass)&&guardOK
    return {pass,guardOK,decisions:d,issue:pass?undefined:d.find(x=>!x.pass)?.phase??'unrelated'}
  }finally{await project.close()}
}
