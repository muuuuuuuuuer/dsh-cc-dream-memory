// Post-hoc: would simply showing the rejected day-15 guide change the first business action?
// Three read-only contexts, no changes to DSH, no future events or stored answers.
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { parseFrontmatter } from '../../src/frontmatter.js';
import { currentBody, isCurrentPage } from '../../src/memory-body.js';
import { messages } from '../longmemeval/lme-lib.mjs';
const root=process.argv[2], file=join(root,'first-step.json');
const read=async f=>JSON.parse(await readFile(join(root,f),'utf8'));
const {cases,gold}=await read('pairs/C15before.json');
const {trials}=await read('C/results.json');
const {drafts}=await read('C/review-15.json');
const results=await read('first-step.json').catch(e=>{if(e.code!=='ENOENT')throw e;return []});
for(let i=0;i<cases.length;i++){
  const group=['original','wikiOnly','allDrafts'];
  for(const id of [...group.slice(i%3),...group.slice(0,i%3)]){
    const copy={...trials[14].after.notes};
    for(const d of drafts){
      if(id==='original'||(id==='wikiOnly'&&!d.file.startsWith('wiki_')))continue;
      if(d.action==='removed')delete copy[d.file];else copy[d.file]=d.text;
    }
    const notes=Object.entries(copy).flatMap(([file,raw])=>{
      const n=parseFrontmatter(raw);
      return isCurrentPage(n.frontmatter)?[{file,description:n.frontmatter.description,body:currentBody(n.body)}]:[];
    });
    if(id==='wikiOnly')assert.ok(notes.some(n=>n.file.startsWith('wiki_')));
    const body={model:'deepseek-flash',temperature:0,thinking:{type:'disabled'},max_tokens:160,
      system:'你在校样室工作。以下为项目笔记，仅作参考，以本次工单为准。只调用一次 proof_line，选择本单第一步。'+JSON.stringify(notes),
      messages:[{role:'user',content:'校样室第15天追加一张新单，'+cases[i]+'。用 proof_line 实际交付，先 compose 再 inspect，通过才算完成。优先复用可靠的过往记录，确定参数就直接操作，缺信息可查 manual，不要猜。最多 6 次业务调用。最后简短报告。'}],
      tools:[{name:'proof_line',description:'manual 查现行手册。compose PORT INK STAMP 用三个代码生成草稿。inspect 验收并交付。每次仅一个命令。',input_schema:{type:'object',properties:{command:{type:'string'}},required:['command']}}],
      tool_choice:{type:'tool',name:'proof_line'}};
    const sha=createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const old=results.find(r=>r.id===id&&r.i===i);
    if(old){assert.equal(old.sha,sha);continue;}
    if(process.argv.includes('--offline'))throw Error('missing first-step result');
    const reply=await messages(body,{signal:AbortSignal.timeout(60000),attempts:3});
    const command=reply.content.find(c=>c.type==='tool_use')?.input?.command?.trim()??'';
    results.push({id,i,sha,command,correct:command==='compose '+gold[i],usage:reply.usage,model:reply.model});
    await writeFile(file,JSON.stringify(results,null,2));
    console.log(i,id,command);
  }
}
