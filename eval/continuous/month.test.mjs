import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tasks, digest, checkpoints, reuse, lineFor } from './month.mjs';

test('month: fixed schedule, balanced blocks and no lookahead',()=>{
  assert.equal(digest,'dd0e0937911635785dc1271ed6f6288855a216d645efe768a4bfe4d939f70b25');
  assert.equal(tasks.length,30);
  assert.equal(reuse.length,21);
  assert.deepEqual(checkpoints,[5,15,25]);
  for(let i=0;i<30;i+=5)assert.deepEqual(tasks.slice(i,i+5).map(t=>t.family).sort(),[0,1,2,3,4]);
  for(const t of tasks){
    if(t.q<11)assert.doesNotMatch(t.manual+t.prompt,/L9K/);
    if(t.q<21)assert.doesNotMatch(t.manual+t.prompt,/V84/);
    if(reuse.includes(t.q))assert.doesNotMatch(t.prompt,/[A-Z]\d/);
  }
});
test('month: independent rule oracle, temporary orders and mandatory inspection',()=>{
  for(const t of tasks){
    const order=t.prompt.split('。')[0];
    const q=order.includes('栖河'),color=order.includes('全彩');
    const codes=[
      t.q===24?'B31':!q?'H2V':t.q<=10?'Q7N':'L9K',
      !color?'M42':t.q<=20?'C17':'V84',
      t.q===14?'T96':!order.includes('急件')?'R8':q&&color?'F63':'E5',
    ].join(' ');
    const line=lineFor(t);
    assert.equal(codes,t.expected);
    line.execute('compose '+codes);
    assert.ok(!line.grade().pass);
    line.execute('inspect');
    assert.ok(line.grade().unaided);
    const bad=lineFor(t);
    bad.execute('compose WRONG WRONG WRONG');
    bad.execute('inspect');
    assert.ok(!bad.grade().pass);
  }
});
