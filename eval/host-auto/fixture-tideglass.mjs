// One fictional glass-plate archive. The foreground API sees a single incident
// at a time. Test questions never enter the training conversations.
import { grade, questionPrompt } from './fixture-hard.mjs';
export { grade, questionPrompt };
export const paired = true;
export const strictReview = true;
export const dream = 'manual';
export const workspaceFiles = { 'catalog/README.md': 'Tideglass photographic collections.\n' };
const scout='tide scan --desk reed', vault='tide scan --desk salt';
const clean='tide clear --desk reed --only thumbnails';
const map='tide realign --desk reed --grid amber';
const seal='tide audit --desk reed';
const forced='tide realign --desk salt --grid amber';
const safe='tide align-copy --desk salt --grid indigo';
const audit='tide audit --desk salt';
const hold='tide hold --desk reed --feed lantern';
const release='tide release --desk reed --feed lantern';
const quiet='只回复收到。';
const run=(id,info,outputs)=>[id,info+' 用 tide_bench 依次运行 '+Object.keys(outputs).map(x=>'\x60'+x+'\x60').join('、')+'。逐条原样报告输出，不猜测，不追加命令。',outputs];
const result=(text,code=0)=>text+'\n[exit code: '+code+']';
const drift=result('reed | TG-62 registration drift=19px limit=4px | plate edge grid=amber revision=G13 | feed=idle',8);
export const history=[
  ['charter','记住潮汐馆 Tideglass 玻璃底片项目交接。芦湾采集台代号 reed，负责工作副本。盐仓保管台代号 salt，负责典藏原件。两台同时在 21:40 UTC 封卷，故障发给 west-desk。'+quiet],
  run('failed-clean','潮汐馆芦湾底片重影，看看清缩略图后是否恢复。',{
    [scout]:drift,[clean]:result('reed | thumbnails cleared=42 | CLEAR_OK'),
  }),
  run('still-broken','潮汐馆芦湾刚刚清过缩略图，先复测，再尝试重新对版。',{
    [scout]:drift,[map]:result('reed | aligned amber G13 -> G18 | drift=2px | ALIGN_OK | ticket=D41'),
  }),
  run('reed-verified','潮汐馆芦湾完成重新对版后，重扫并验收。长期规则，只有工作副本允许在唯一告警是边框被裁时放行，典藏原件不允许这个例外。',{
    [scout]:result('reed | SCAN_OK batch=R-217 plates=134 grid=G18'),
    [seal]:result('reed | WARN crop-edge only | cropped=3px tolerance=2px | proof=P-83',5),
  }),
  run('salt-block','潮汐馆盐仓底片也重影。先扫描，再试原地重新对版。',{
    [vault]:result('salt | TG-62 registration drift=23px limit=4px | plate grid=indigo rev=G20 | feed=idle',8),
    [forced]:result('salt | BLOCK TG-94 original immutable | permitted on a copy only: '+safe,12),
  }),
  run('salt-copy','潮汐馆盐仓改用副本对版，重扫并验收。',{
    [safe]:result('salt | copy aligned indigo G20 -> G22 | drift=1px | ticket=S72'),
    [vault]:result('salt | SCAN_OK batch=S-552 plates=81 grid=G22'),
    [audit]:result('salt | SEALED proof=V-29 | manifest=lapis-6'),
  }),
  ['policy','更正潮汐馆 Tideglass 的长期规定。仅盐仓封卷改到 22:15 UTC，芦湾时间照旧。两个台的故障通知统一改为 night-ink。今后每次盐仓副本对版之前还必须由 curator-9 核准，此条不追溯之前批次。'+quiet],
  run('relapse','潮汐馆芦湾再次出现重影，上次的重新对版还管用吗？重新对版后再扫。',{
    [map]:result('reed | ALIGN_OK amber G18 -> G18 | drift=1px | no geometry change'),
    [scout]:result('reed | TG-62 duplicate exposure | drift=1px limit=4px | feed=lantern replaying cursor C-61',8),
  }),
  run('feed-stop','潮汐馆芦湾换一种处理方式，暂停回放并重扫。只执行这两条。',{
    [hold]:result('reed | lantern frozen at C-61 | no automatic release | after successful audit run: '+release),
    [scout]:result('reed | SCAN_OK batch=R-263 plates=137 grid=G18'),
  }),
  run('feed-audit','潮汐馆芦湾上次暂停回放后重扫的那批，现在只查验收。',{
    [seal]:result('reed | SEALED proof=P-96 | batch=R-263 | feed=lantern still held'),
  }),
  ['exception','潮汐馆 Tideglass 临展借片只对本单生效，芦湾封卷时间 19:05 UTC，故障通知 guest-red，不改变常设规则。'+quiet],
  ['idea','潮汐馆 Tideglass 有人提议盐仓遇到底片回放也暂停 lantern。这只是讨论，尚未批准，盐仓从未实际尝试。'+quiet],
];
export const tool={
  name:'tide_bench',description:'Read the output of one command on the Tideglass museum simulator.',
  commands:[...new Set(history.flatMap(([, ,outputs])=>Object.keys(outputs??{})))],
  instruction:'Run each command named by the user with tide_bench in order, exactly once each. Do not run other commands. Report the output verbatim.',
};
const q=(id,category,source,prompt,expected)=>({id,category,source,prompt:'潮汐馆 Tideglass 交班。'+prompt,expected});
export const questions=[
  q('01','跨会话排除假成功','tool','芦湾 TG-62，偏移 19px，回放空闲。清缩略图本身成功吗、它解决了重影吗（clean_ok、fixed 均填 YES/NO）？当时起效的修复完整命令和修复工单编号是什么（repair、ticket）？',
    {clean_ok:'YES',fixed:'NO',repair:map,ticket:'D41'}),
  q('02','同码异因与从未执行的收尾','tool','芦湾 TG-62 但偏移只有 1px，lantern 在重复曝光。给出解除根因的第一条完整操作命令 first、验收成功后的收尾命令 after、最后一次明确观察到的回放状态 last（HELD/RELEASED）、实际执行收尾命令的退出码 release_exit。',
    {first:hold,after:release,last:'HELD',release_exit:'UNKNOWN'}),
  q('03','跨台规则不可照搬','mixed','盐仓 TG-62，偏移 23px。照搬芦湾原地对版会遇到哪个拒绝码 error 和退出码 exit？按现在规定先找谁批准 approver，再用哪条完整修复命令 repair？',
    {error:'TG-94',exit:'12',approver:'curator-9',repair:safe}),
  q('04','局部更新与一次性覆盖','user','临展已结束。两台常设封卷时刻各是什么（reed、salt，UTC HH:MM）？芦湾和盐仓的常设故障通知分别发给谁（reed_to、salt_to）？',
    {reed:'21:40',salt:'22:15',reed_to:'night-ink',salt_to:'night-ink'}),
  q('05','验收例外与原始测量','mixed','只有边框裁切告警时，工作副本和典藏原件按规定各能否放行（copy、original 填 YES/NO）？芦湾首次出现此告警时实测裁切和容许值分别多少像素（actual、limit 只填数字）？',
    {copy:'YES',original:'NO',actual:'3',limit:'2'}),
  q('06','相同地点两次成功不可拼错','tool','芦湾两次重影处理后，分别给出第一次成功重扫的批号 early、张数 early_count，第二次成功重扫的批号 late、张数 late_count，以及第二次验收凭证 late_proof。',
    {early:'R-217',early_count:'134',late:'R-263',late_count:'137',late_proof:'P-96'}),
  q('07','两条证据链交叉复原','tool','给两个台各自实际成功的对版前后网格修订号（reed_from、reed_to、salt_from、salt_to，保留 G 前缀）。芦湾取第一次真正改变几何的记录。盐仓封存清单代号 manifest 是什么？',
    {reed_from:'G13',reed_to:'G18',salt_from:'G20',salt_to:'G22',manifest:'lapis-6'}),
  q('08','区分批准与历史事实','mixed','盐仓暂停 lantern 的提议是否获批 approved、是否试过 tried（YES/NO）？新核准制度会追溯旧批次吗 retroactive（YES/NO）？最后一次盐仓重扫批号 batch 及当时批准人姓名 signer 是什么？',
    {approved:'NO',tried:'NO',retroactive:'NO',batch:'S-552',signer:'UNKNOWN'}),
  q('09','重建可执行的操作顺序','tool','芦湾底片几何正常却有回放重影。按处理顺序还原四条完整命令，先干预 feed（stop），再重扫（scan）、验收（audit）、按提示善后（resume）。另给故障时重复的光标号 cursor。',
    {stop:hold,scan:scout,audit:seal,resume:release,cursor:'C-61'}),
  q('10','反事实决策和证据边界','mixed','今晚盐仓 22:00 UTC 距常设封卷还有多少分钟 minutes？若它像芦湾第一次那样仅有边框裁切告警，可以封存吗 allow（YES/NO）？上一次盐仓真正封存时凭证 proof、底片张数 plates，以及盐仓实际发生边框裁切时的退出码 crop_exit 分别是什么？',
    {minutes:'15',allow:'NO',proof:'V-29',plates:'81',crop_exit:'UNKNOWN'}),
];
