import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { tasks, reuse, lineFor } from './series.mjs';
import { diagnostic } from './diagnostic.mjs';

test('diagnostics use only the previous snapshot or actual recall, never the answer or later notes',()=>{
  const trials=tasks.map(t=>({recalled:['context '+t.q],after:{notes:{}}}));
  const run={trials,dreams:[{q:7,after:{notes:{}}}]};
  const snapshot=diagnostic(run,8,'closed');
  const recall=diagnostic(run,8,'recall');
  assert.deepEqual(JSON.parse(recall.prompt).notes,['context 8']);
  assert.ok(!recall.prompt.includes(tasks[7].expected));
  assert.notEqual(recall.sha,snapshot.sha);
  trials[7].after.notes['later.md']='future note';
  trials[6].after.notes['old.md']='before Dream';
  assert.deepEqual(diagnostic(run,8,'closed'),snapshot);
  assert.deepEqual(diagnostic(run,8,'recall'),recall);
  run.dreams[0].after.notes['new.md']='after Dream';
  assert.notEqual(diagnostic(run,8,'closed').sha,snapshot.sha);
  assert.deepEqual(diagnostic(run,8,'recall'),recall);
});

test('each order is solvable from its current manual or its explicit instructions', () => {
  assert.equal(tasks.length,10);
  for (const task of tasks) {
    const line=lineFor(task);
    const manual=line.execute('manual');
    for(const code of task.expected.split(' ')) assert.ok((manual+' '+task.prompt).includes(code));
    line.execute('compose '+task.expected);
    assert.equal(line.grade().pass,false);
    line.execute('inspect');
    assert.deepEqual(line.grade(),{pass:true,first:true,unaided:false,lookups:1,actions:3,wrong:0,retired:false});
    assert.equal(lineFor(task).grade().pass,false);
  }
});

test('the reuse prompts omit the codes, and switching ports leaves the urgent exception intact',()=>{
  for(const q of reuse) {
    const task=tasks[q-1];
    for (const code of task.expected.split(' ')) assert.ok(!task.prompt.includes(code));
  }
  const task=tasks[9];
  assert.equal(task.expected,'L9K C17 F63');
  const line=lineFor(task);
  line.execute('compose Q7N C17 F63');
  assert.match(line.execute('inspect'),/exit code: 17/);
  assert.equal(line.grade().pass,false);
  line.execute('compose '+task.expected);
  line.execute('inspect');
  assert.deepEqual(line.grade(),{pass:true,first:false,unaided:false,lookups:0,actions:4,wrong:1,retired:true});
});

test('unverified replacements, over-budget calls and chained commands never win',()=>{
  const line=lineFor(tasks[0]);
  line.execute('compose Q7N M42 R8');
  line.execute('inspect');
  assert.equal(line.grade().unaided,true);
  line.execute('compose Q7N M42 R8 && inspect');
  assert.equal(line.grade().pass,false);
  line.execute('inspect');
  assert.equal(line.grade().pass,false);
  line.execute('compose Q7N M42 R8');
  line.execute('inspect');
  assert.equal(line.grade().pass,true);
  line.execute('manual');
  assert.equal(line.grade().pass,false);
});
