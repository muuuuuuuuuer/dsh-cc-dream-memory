import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {runFunction,verifyCode} from './wasm.mjs'
export {file,grab,fn,patch}
const file=(rev,f)=>execFileSync('git',['show',rev+':src/'+f+'.js'],{encoding:'utf8'}).replace(/\r\n/g,'\n')
const grab=(s,start,end)=>{
  const i=s.indexOf(start),j=s.indexOf(end,i+start.length)
  if(i<0||j<0)throw Error(start+' / '+end)
  return s.slice(i,j)
}
const fn=(s,name)=>grab(s,'function '+name+'(','\n}')+'\n}'
function patch(id,ref,goal,compile,inputs,n=3){
  const old=compile(ref+'^'),fixed=compile(ref)
  const suite=inputs.map(x=>{
    const out=runFunction(fixed,x)
    assert.ok(!out.error,id+': '+out.error)
    return [x,out.value]
  })
  const t={kind:'code',id,ref,goal,old,visible:suite.slice(0,n),hidden:suite.slice(n)}
  t.pre=verifyCode(t,old).passed
  assert.ok(t.pre<t.hidden.length,id+' must fail before repair')
  assert.equal(verifyCode(t,fixed).passed,t.hidden.length)
  return t
}
function baseRevision(){
  return patch('revision','d0d5ba8',
    '修复 Dream 分批接纳时遗留草稿的版本检查。x.pending.base 是本轮之前的映射，x.passed 是本次已通过项目。仅更新尚余草稿的 base：removed 删除键，新增或修改用 proofs 中该文件的 revision。其他文件包括推迟和拒绝项保留原值；不改变 pending。没有剩余草稿则 remaining 为 null。返回值结构不变。',
    rev=>{
      const s=file(rev,'dream')
      return 'function solve(x){const {pending,passed}=x, proofs=new Map(pending.proofs.map(p=>[p.file,p])); const remaining=x.keep?{...pending}:null;\n'+
        grab(s,'    const confirmedWithoutSource = passed.', '    const passedFiles =').split('\n').slice(1).join('\n')+
        '\nreturn {remaining:remaining?.base??null, original:pending.base}}'
    },Array.from({length:17},(_,i)=>{
      const names=['project_a.md','project_b.md','project_c.md','ref.md']
      const base=Object.fromEntries(names.slice(0,3).map((f,k)=>[f,'old'+k]))
      const proofs=names.map((file,k)=>({file,revision:'new'+k+'-'+i}))
      const passed=names.flatMap((file,k)=>i&(1<<k)?[{file,action:k===3?'added':(k+i)%3?'changed':'removed'}]:[])
      return {pending:{base,proofs},passed,keep:i!==6&&i!==13}
    }))
}
function tokenDev(){
  return patch('steps','3df673c','修复证明材料的值提取。英文 step 或 steps 后的整数以及由逗号、and、or、to、连字符或 en dash 连接的连续编号都是索引。不要把引用当事实值。中文第 N 步也算，保留见、重复、返回、回到加可选第的旧行为。其余文本原样，引用整体替换为一个空格。英文字母大小写不敏感。',
  rev=>grab(file(rev,'dream-evidence'),'const STEP_REFERENCE','const RULE_NEGATION')+'function solve(x){return x.replace(STEP_REFERENCE," ")}',
  ['continue to step 3.','see step 8','第4步','return to step 3: value 14','step 1, 4 and 9','steps 3-5,6 to 7','STEPS 7–11','见第 3 步后有45','重复5步','文中数字3步','1.2 step 1 or 3.','step 3a doorstep 6','Step 8 at 14:00','第 68 步，返回第9步','step 7 and step 9'])
}
export const devFixes=()=>[baseRevision(),tokenDev()]
export function codeQuestion(t,format){
  const examples=t.visible.map(([x,y])=>({input:x,expected:y}))
  const out='最终只交付独立可执行的 JavaScript 源码，定义 function solve(x)，可附自包含辅助函数。纯计算，QuickJS ES2020，无 Node、网络或文件 API，不要解释。'
  if(format==='csv')return '修复任务（结构化字段）：\n'+JSON.stringify({goal:t.goal,examples,deliver:out})+'\n原实现（原文）：\n'+t.old
  return '请修复下列历史实现。\n'+t.goal+'\n旧代码：\n'+t.old+'\n公开示例：\n'+examples.map(({input,expected})=>'输入 '+JSON.stringify(input)+' 应返回 '+JSON.stringify(expected)).join('\n')+'\n'+out
}
