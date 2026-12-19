import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {policy,defs,prefix} from './protocol.mjs'
import {rows,groups,root} from './stats.mjs'
import assert from 'node:assert/strict'
const file=root+'selection.json'
const script=createHash('sha256').update(fs.readFileSync(new URL('./protocol.mjs',import.meta.url))).digest('hex')
function choose(){
  const byPolicy=groups(rows('select'),'p')
  const selected=['short','focus'].sort((a,b)=>byPolicy[b].pass-byPolicy[a].pass||byPolicy[a].tokens-byPolicy[b].tokens)[0]
  return {byPolicy,selected,script,prefix,readOnly:policy(selected,false),writable:policy(selected,true),definition:defs.v3,
    arms:{A:['base','nl'],B:[selected,'nl'],C:['base','v3'],D:[selected,'v3']},
    plan:'3 repeats per new task in paired rotating order. Score exact trimmed answers, all code tests, and actual state. No partial credit for primary metric. Network losses fail. Count all attempts. Secondary comparisons grouped by task ID, not by independent repeats. No post-test prompt changes.'}
}
if(import.meta.main&&process.argv[2]==='--freeze') fs.writeFileSync(file,JSON.stringify({...choose(),at:new Date()},null,2),{flag:'wx'})
export function locked(){
  const {at,...rest}=JSON.parse(fs.readFileSync(file))
  assert.deepEqual(rest,choose())
  return rest
}
