import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'

function lines(name) {
  return readFileSync(new URL('../data/'+name,import.meta.url),'utf8').trimEnd().split(/\r?\n/u)
}
export function csv(name) {
  // The two released tables have only unquoted identifiers, enums and integers.
  const [head,...body] = lines(name+'.csv')
  const keys = head.split(',')
  return body.map(line=>{
    const fields = line.split(',')
    assert.equal(fields.length, keys.length)
    return Object.fromEntries(keys.map((k,i)=>[k,fields[i]]))
  })
}
export const jsonl = name => lines(name+'.jsonl').map(line=>JSON.parse(line))
export const key = r => [r.phase,r.stage,r.id].join('/')
export function index(list, id) {
  const out = new Map(list.map(r=>[id(r),r]))
  assert.equal(out.size,list.length,'duplicate ID')
  return out
}
export const trials = index(csv('trials'),key)
export const tasks = index(jsonl('tasks'),t=>t.id)
export const answers = index(jsonl('answers'),r=>r.stage+'/'+r.id)
export const trialFor = r => trials.get('2/'+r.stage+'/'+r.id)
export function parse(text) {
  const clean = text.trim().replace(/^\x60{3}(?:javascript|js|json)?\s*\n/iu,'').replace(/\n\x60{3}$/u,'').trim()
  try { return JSON.parse(clean) } catch { return undefined }
}
