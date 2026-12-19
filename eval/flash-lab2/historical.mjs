import {patch,fn,file,grab} from './fixes.mjs'

function cli(){
  return patch('parser','7742350','参考旧 tokenizer，统一 /memory 与 /remember 参数解析。输入 {raw,stopAtText}，非字符串 raw 当空。每个空白分隔 token 支持单双引号及与未加引号部分相邻拼接，引号去除，不成对的引号作为普通字符；反斜杠完全按字面保留。识别 --name[=value]，name 为英文字母开头的字母数字或连字符，存小写，重复取最后；--focus、--type、--format 还能消费不以 -- 开头的下一个 token。其它无等号的 flag 为 true。stopAtText 真时遇首个位置参数就停止 flag 解析，其余当位置参数。返回 {positional,flags,text}，text 从首个位置参数原始起点起至末尾 trim，保留原始引号和后续 flag，无位置则空串。',
    rev=>{
      const s=file(rev,'commands')
      if(rev.endsWith('^'))return fn(s,'tokenize')+'\nfunction solve(x){return tokenize(x.raw)}'
      return grab(s,'const VALUE_FLAGS','function warn')+fn(s,'tokenize')+'\n'+fn(s,'parseArgs')+'\nfunction solve(x){return parseArgs(x.raw,x)}'
    },['--focus "new draft" --safe','--type project  "a b" --force','export D:\\tmp\\out.md --format=json',
      '  --TyPe=abc  Hello  --force  ','--format --focus="hello there" --go','import "D:\\data 1\\f.md" --overwrite','a"b c"d --F=2 --f=3',
      "can't --type tester","--format='a b' 'c d'",'--type= --x --focus --format --x=2','--a=b=c --foo--bar hi','--3bad --force',
      '',null,' --foo \n --focus hello-world test --type a', 'save --q=4 --type X','"" --F --x -3','--type --other --format html'].flatMap(raw=>[true,false].map(stopAtText=>({raw,stopAtText}))),4)
}
function directory(){
  return patch('opening','fd03c3f','修复开场目录被中文置顶挤掉。将总共用预算调为1600个 UTF-8 字节。原样保留规则和置顶，先扣其渲染后的字节。给项目目录预留 min(1024,转义后完整项目文本字节数+1)，共享目录先用余量，再把全部剩余空间用于项目。两边逐行从前向后选择，放不下则跳过继续。保持旧版的转义、标签、空项目占位和行开销。保留示例里的 STATUS 占位，不引入外部库。',
  rev=>{
    const s=file(rev,'opening')
    return 'const Buffer={byteLength:s=>unescape(encodeURIComponent(s)).length}; const memoryInstructions=()=>"STATUS";\n'+
      fn(s,'escapePromptTags')+'\n'+fn(s,'buildInjectionText')+'\nfunction solve(x){return buildInjectionText(x)}'
  },[{}, {recallMode:'off'}, {rules:'<rules>测试',index:{text:'a\nb'}},...Array.from({length:16},(_,i)=>({
    rules:'集'.repeat(i*13),rulesSource:i%3?'custom':'default',pins:[{file:'a.md',text:'汉字'.repeat(i*8)}],
    userIndex:{text:'x'.repeat(480+i*6)+'\nabc\n'+('国内📎\n'.repeat(7))+'final'},
    index:{text:i===3?'':('q'.repeat(i*142)+'\n'+('小组 <index> 节点\n'.repeat(25))+'last')}
  }))])
}
function citations(){
  return patch('citation','04734bb','修复值提取器对 HERON-503 这种名称的重复提取。字母紧接 - 或 _ 再接数字时不要另提该数字，标识符本身与原有其他行为保留。3000-3005 区间端点仍要提取。不要重排、丢失或增加旧版的非目标 token。保持退出码、日期、时钟和普通版本的支持。请交付完整可运行实现。',
    rev=>{
      const s=file(rev,'dream-evidence')
      // Keep the same class on both sides. This QuickJS build rejects the escaped dash inside a /u class.
      return grab(s,'const ISO_DATE','/** Compare text')+fn(s,'extractValueTokens').replace('._\\-\\u4e00-\\u9fff]', '._\\u4e00-\\u9fff-]')+'\nfunction solve(x){return extractValueTokens(x)}'
    },['Only on staging/HERON-503.','Ports 3000-3005 are open.','key Q-900, exit code 9.','Verify ROOM-08 on 2026-09-11.',
      '01:45 Test HOST-2 and HOST-22.', 'prod-005 plus 85 and 85', 'Q-3 Z_98 host A01 99-104', 'step 3, 4 and 6','值为 98.10.3，x-200',
      'command is exactly \x60make --debug\x60.','| 1 | LARK-83 | 7 |','a-703 b-88 token \x6033\x60','flag --dry-run, rate 0.23, C-004', '「X-90」及X-90。','CLI run on T-1, exit 8','B-2:50 at 9:03.'])
}
function brief(){
  const helper='function currentBody(t){return t.split("\\n## History")[0]} function stripObservedEvidence(t){return t.split("\\n## Observed Evidence")[0]} function retrievalTokens(t){return new Set(t.toLowerCase().match(/[a-z0-9]+/g)||[])}\n'
  const gen=(description,body,newBody,changes,given,held=0)=>({existing:{body,frontmatter:{description,name:'fallback'}},newBody,appliedEdits:changes.map(([old_text,content])=>({old_text,content})),input:{description:given},heldEdits:Array(held).fill({}),batch:true})
  return patch('summary','2f0fd6d','批量更正不应让无关片段替换索引。返回 {description}。非批次或全部通过且显式给了非空 description 时直接使用。其余情况下，只算真正移除了旧摘要某个检索词的已应用编辑，按逐项比较该项 old_text 与新有效片段的词集。若没有移除，或最终有效正文不变，返回空对象。否则按编辑顺序仅拼接这些编辑仍在最终有效正文的非空新片段；空则回退到原 name。保留原有空白归一化和 240 字符限制，辅助函数随旧代码给出。',
    rev=>{
      const s=file(rev,'tool-update')
      const intro=rev.endsWith('^')?'':fn(s,'batchDescription')
      const start=rev.endsWith('^')?'        const onlyAdds =':'        const description = batch'
      return helper+intro+'\nfunction solve(x){const {existing,newBody,appliedEdits,input,heldEdits,batch}=x;\n'+grab(s,start,'        const candidate = policyCandidate')+'\nreturn {description}}'
    },[gen('alpha','alpha x','alpha y',[['x','y']]),gen('alpha','alpha','beta',[['alpha','beta']]),gen('a','a','b',[['a','b']],'chosen'),
      gen('port 9','port 9 extra','port 3 other',[['port 9','port 3'],['extra','other']]),
      gen('abc','abc','abc more',[['abc','abc more']]),gen('prod','prod','new',[['prod','']]),gen('prod','prod','prod',[['prod','xyz']]),
      gen('old','old','changed',[['old','changed']],'held summary',1),gen('old','old','changed',[['old','changed']],'',1),
      gen('FLAGS','flags','new',[['flags','new']]),gen('here','here','body\n## History\nold',[['here','old']]),
      gen('one two','one two','A   B',[['one','A'],['two','B']]),gen('value','value','x'.repeat(290),[['value','x'.repeat(290)]]),
      gen('owner','owner','a\n## Observed Evidence\nb',[['owner','a\n## Observed Evidence\nb']]),
      {...gen('n','n','x',[['n','x']],'direct',1),batch:false}])
}
export const baseFixes=()=>[cli(),directory(),citations(),brief()]
function recall(){
  const gen=(paragraphs,limit=400,applies='linux',whole=false,compatible=true)=>({body:paragraphs.join('\n\n'),match:{line:0,excerptOnly:true,wholeProse:compatible},limit,applies,whole})
  return patch('passage','1bfe9ee','修复过程召回。保持旧函数所有其他行为。原逻辑决定摘录且 match.wholeProse 为真时，先尝试完整正文：去掉 Observed Evidence 附录，trim，加上适用提示 lead，如总长度不超过 limit 就以 full 模式返回，无 read-more。如果无法容纳则按旧逻辑摘录。保留原完整模式及其超限指针的优先级。示例提供简化辅助函数，需保留。',
  rev=>{
    const s=file(rev,'recall')
    return 'const CLIPPED_BODY="…read",CAVEAT_LINE=/^But/;const memoryBodyLines=b=>b.split("\\n").map(line=>({line,fenced:false}));const stripObservedEvidence=b=>b.split("\\n## Observed Evidence")[0];\n'+
      fn(s,'clipBody')+'\n'+grab(s,'const PASSAGE_BREAK','/** Section heading of one attached')+fn(s,'recallBodyWithinBudget')+
      '\nfunction solve(x){return recallBodyWithinBudget(x.body,x.match,x.limit,x.applies,x.whole)}'
  },[gen(['error','retry']),gen(['error','retry'],2),gen(['error','retry'],100,'',false,false),
    gen(['A','B','## Observed Evidence\nstale']),gen(['abc','xyz'],7,''),gen(['abc','xyz'],8,''),gen(['abc','xyz'],9,'u'),
    gen(['abc','xy'],8,'u',true),gen(['abc','xyz'],7,'',true),gen(['abc','xyz'],40,'u',true),gen(['cmd','But not here','go on']),
    gen(['bad','retry','then'],28),gen(['abc','xyz','## Observed Evidence\nlog'],30,'',false,false),
    {...gen(['test','But do not forget','next']),match:null},gen(['first','second'],40,'条件甲')])
}
function scopes(){
  const helper='const factEnvironment=f=>f.env||0,environmentConflict=(s,e)=>s!==e;\n'
  return patch('scope','1bfe9ee','让 failureRecallMatch 在原有返回对象中附加布尔字段 wholeProse，表示所有段落都与目标环境相容。必须检查全部段落，包括未命中失败关键词的段落。关闭环境过滤则全兼容。主命中为规则提示且改用补救段时也要附加。不要破坏原有同段去重、额外段、heading 与作用域选择。',
    rev=>{
      const s=file(rev,'recall')
      return helper+grab(s,'const HEADER_RULE_LINE_RE','function toolCallScope')+
      '\nfunction solve(x){return failureRecallMatch(x.entry,x.match,f=>f.text.includes("FAIL"),1,x.filter)}'
    },Array.from({length:19},(_,j)=>{
      const facts=['Applies when: FAIL','use '+(j%2?'\x60retest\x60':'FAIL')+' here','unrelated','ignore FAIL'].map((text,i)=>({text,line:i*2,paragraphStart:i*2,env:i===2&&j%3===0?2:1}))
      if(j%4===2)facts[0].text='FAIL here'
      if(j%5===3)facts[3].env=2
      if(j%4===0)facts.splice(3,1)
      return {entry:{facts},match:{line:0,paragraphStart:0},filter:j%5!==0}
    }))
}
export const historical=()=>[...baseFixes(),recall(),scopes()]
