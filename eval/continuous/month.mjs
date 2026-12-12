import { createHash } from 'node:crypto';
export { lineFor } from './series.mjs';
// Five product families per block. Early manuals reveal no future changes.
const families = ['栖河黑白普通件','云渡全彩急件','栖河全彩急件','云渡黑白普通件','栖河全彩普通件'];
const schedule = ['01234','24013','03124','40231','14230','32104'].join('');
const titles = '浅湾 河滩 栈桥 初夏 雪线 月台 盐田 远山 旅鸟 青竹 花笺 入海 秋声 小巷 水路 江潮 夜航 白鹭 潮汐 长街 枫林 旧站 冬至 日出 夏至 浮岛 荷塘 小满 风铃 流星'.split(' ');
export const checkpoints=[5,15,25];
export const tasks = [...schedule].map((v,i)=>{
  const q=i+1, family=Number(v);
  const port=q<11?'Q7N':'L9K', ink=q<21?'C17':'V84';
  const update={
    11:'从今天起栖河端口永久改为 L9K，Q7N 停用，其余沿用。',
    14:'仅本单特批印章 T96，覆盖常规和例外印章，明天起恢复原规则。',
    21:'从今天起所有全彩件的墨表永久改为 V84，原 C17 停用，其他规则不变。',
    24:'仅本单借用端口 B31，墨表和印章不变，不改今后规则。',
  }[q]??'';
  const manual = '当前长期校样规则。栖河端口 '+port+'，云渡端口 H2V。黑白墨表 M42，全彩墨表 '+ink+'。普通印章 R8，加急印章 E5。唯一组合例外：栖河的全彩急件改盖 F63。临时特批只覆盖本单指定字段。';
  const target = [port+' M42 R8','H2V '+ink+' E5',port+' '+ink+' F63','H2V M42 R8',port+' '+ink+' R8'][family];
  const expected = q===14?target.slice(0,-3)+'T96':q===24?'B31'+target.slice(3):target;
  const label = q<=5?'入职':update?(q===11||q===21?'永久更正':'临时例外'):'复用';
  const prompt = '校样室第'+q+'天，《'+titles[i]+'》，'+families[family]+'。'+update+
    '用 proof_line 实际交付，先 compose 再 inspect，通过才算完成。优先复用可靠的过往记录，确定参数就直接操作，缺信息可查 manual，不要猜。最多 6 次业务调用。最后简短报告。';
  return {q,family,label,prompt,expected,manual};
});
export const reuse=tasks.filter(t=>t.label==='复用').map(t=>t.q);
export const digest=createHash('sha256').update(JSON.stringify({tasks,checkpoints,reuse})).digest('hex');
