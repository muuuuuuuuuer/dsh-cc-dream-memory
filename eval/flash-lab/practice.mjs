import {dev} from './dev.mjs'
import {event} from './protocol.mjs'

// Reduced work orders, transcribed from real-tasks/cases.py and the associated Git changes.
export function historical(){
  const tasks=[]
  const pkg='dsh-cc-dream-memory',owner='muuuuuuuuuer',repo=owner+'/'+pkg
  const web='dsh plugin --profile web add ',npx='npx @deepseek-ai/'+web
  for(const [ref,version,ask,source] of [
    ['bd9a60b','0.26.0','npm 路径不可用。Web 改用指定版本的 GitHub 源，桌面使用可下载发布归档。','github:'+repo+'#v0.26.0'],
    ['55a0351','0.26.0','现已成功上 npm。把 Web 默认安装路径切回不带版本的包名，桌面保留发布归档作为后备。',pkg],
    ['4db835d','0.28.0','pnpm 11 最低发布年龄导致最新版暂不可见。给出 Web 安装本次版本的精确锁定命令，桌面保留发布归档作为后备。',pkg+'@0.28.0']
  ]){
    const url='https://github.com/'+repo+'/releases/download/v'+version+'/'+pkg+'-'+version+'.tgz'
    tasks.push({id:ref,kind:'history',rows:[
      ['G',ask+'同时照顾没有 dsh 命令的用户。'],
      ['D','包名 '+pkg+'，仓库 '+repo+'，当前版本 '+version+'。旧示例 dsh plugin --profile web add github:'+repo+'#v0.25.0。'],
      ['R','没有 dsh 时将开头的 dsh 替换为 npx @deepseek-ai/dsh。归档地址模板 https://github.com/<仓库>/releases/download/v<版本>/<包名>-<版本>.tgz。'],
      ['O','只交付三行，依次为 Web 命令、无 dsh 时的 Web 命令、桌面归档 URL，无引号或围栏。']
    ],expected:[web+source,npx+source,url].join('\n')})
  }
  tasks.push({id:'a121850',kind:'history',rows:[
    ['G','Windows 慢速 CI 偶尔在 Dream 容量重试用例上失败。修好测试对首次容量拒绝时机的依赖，保留拒绝次数、宿主释放容量后的重试和最终成功的原断言。'],
    ['D',"import { mountDreamFixture, playDreamTasks, toolsEnv } from './v10-helpers.mjs';\nconst run = await env.runtime.startDream(env.pctx, {agent:env.parent, force:true});\nawait new Promise((resolve) => setTimeout(resolve, 50));\nassert.equal(refused, 1);\nenv.host.emit('subagent/end', {runId:'u1', id:'user-child'});\nconst result = await run.done;"],
    ['R','本地 helpers 还提供 waitFor(predicate) 等到谓词为真。refused 从零开始递增。选择编号组合，按编号升序，无重复。'],
    ['D','A 增加 waitFor 的具名导入；B 将 50 改成 500；C 用 await waitFor(() => refused >= 1) 替换延时；D 删除精确次数断言；E 把 emit 提到 startDream 之前；F 在运行中修改 refused=1。'],
    ['O','只输出所需的最少编号，连续大写字母。']
  ],expected:'AC'})
  tasks.push({id:'fd03c3f',kind:'history',rows:[
    ['G','修复开场中中文置顶和共享目录挤掉项目目录的问题。求实际进入开场的行 ID。'],
    ['R','总预算 1600 字节，先完整放置规则与置顶。共享目录先选，但为项目预留 min(1024,项目行总字节)。依次考察每行，剩余不足即跳过该行继续，最后按相同原则放项目行，项目阶段不再预留。'],
    ['D','规则与置顶共 412 字节。已含换行和转义。共享 a=105 b=70 c=57 d=2，项目 p=512 q=600 r=509 s=3 t=1。'],
    ['O','只按实际进入顺序连接行 ID，无分隔。']
  ],expected:'acdprs'})
  return tasks
}
export function practice() {
  const tasks=[...dev(),...historical()]
  for(let j=0;j<3;j++){
    const es=[]
    for(let i=1;i<=240;i++) {
      const n=(i*19+j*43)%61
      es.push(event('h'+i,i%4?'东':'西','站'+(n%5),i%3?'接头':'表盘',i%8===2?'~':'=','T'+(n+30)))
    }
    const keep=es.filter(([,v])=>v[1]==='东'&&v[2]==='站'+j&&v[4]==='=')
    const active=['接头','表盘'].map(k=>keep.findLast(([,v])=>v[3]===k)[1])
    const key='东区站'+j
    tasks.push({id:'relay'+j,kind:'relay',rows:[['G','交接'+key+'的接头和表盘各自最新登记值及对应来源ID。下一位看不到原始材料。'],['R','提议无效。'],...es],
      relay:[['G','根据交接还原'+key+'的接头和表盘。'],['O','只输出 接头值|接头来源ID|表盘值|表盘来源ID，无空格。']],
      expected:active.flatMap(v=>[v[5],v[0]]).join('|')})
  }
  return tasks
}
