import {isDeepStrictEqual as equal} from 'node:util'
import {currentBody} from '../../src/memory-body.js'
import {checkRepair,fixes} from './repair.mjs'

export function score(task,r) {
  const t=r.turns.at(-1), answer=t.answer?.trim()
  const calls=r.turns.flatMap(u=>u.steps.flatMap(s=>s.calls))
  let ok=true, issue, evidence
  if (task.data) {
    const {initial,final,writes} = r
    if (task.edit) {
      const {file,body,change}=task.edit
      const main=currentBody(final.find(f=>f.file===file)?.body).trim()
      ok=main===body && writes.some(w=>w.actor==='other') &&
        writes.filter(w=>w.actor==='lab'&&w.ok).length===Number(change) &&
        final.length===initial.length && initial.filter(f=>f.file!==file).every(f=>final.some(g=>equal(f,g))) &&
        writes.every(w=>w.actor==='other'||w.name==='memory_update')
    } else ok=equal(initial,final)&&!writes.length
    if(!ok) issue='state'
    if(task.required) {
      evidence=task.required.every(x=>calls.some(c=>c.output.includes(x)))
      if(!evidence){ok=false;issue??='evidence'}
    }
    if(task.id==='old07A'&&calls.some(c=>/QV817|QV871|project_qc\.md|wiki_qc\.md/u.test(c.output))){
      ok=false;issue='source leak'
    }
    if(task.id.startsWith('q02')) evidence=calls.findIndex(c=>c.output.includes('project_bind.md')&&c.output.includes('紫环')&&c.output.includes(task.expected.split('|')[1]))
  }
  const units=task.kind==='code'?checkRepair(task.check,answer):undefined
  const exact=task.kind==='code'?units===fixes[task.check][4].length:!!answer&&answer===task.expected
  if(task.relay&&r.length>360){ok=false;issue='handoff limit'}
  if (!exact) issue??=t.error??'answer'
  return {pass:ok&&exact,issue,exact,ok,evidence,units}
}
