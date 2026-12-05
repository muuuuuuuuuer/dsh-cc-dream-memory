/**
 * Curated technical and bilingual (EN/ZH) synonym groups for recall candidate
 * ranking and excerpt matching.
 *
 * Kept intentionally small and domain-specific so older notes phrased with
 * close technical equivalents (e.g. "artifact digest" vs "binary fingerprint")
 * still reach the model selector's manifest budget without flooding candidates.
 *
 * @module dsh-cc-dream-memory/recall-aliases
 */
import { tokenize } from './policy.js';

export const ALIAS_GROUPS = Object.freeze([
  ['artifact', 'binary', 'build', 'bundle', 'package', '产物', '构建产物', '二进制', '打包'],
  ['digest', 'fingerprint', 'checksum', 'hash', 'sha256', '摘要', '指纹', '校验和', '哈希'],
  ['staging', 'stage', 'pre-release', 'preprod', '预发布', '预生产', '預發佈', '預生產', '灰度'],
  ['production', 'prod', 'live', '生产', '线上'],
  ['testing', 'test', 'qa', 'spec', 'fixture', 'mock', '测试', '用例'],
  ['development', 'dev', 'local', '开发', '本地'],
  ['deploy', 'deployment', 'release', 'rollout', 'ship', 'publish', '发布', '部署', '上线'],
  ['rollback', 'revert', 'undo', 'downgrade', '回滚', '撤销', '降级'],
  ['route', 'routing', '路由'],
  ['retention', 'retain', '保留期限', '保留份数'],
  ['freeze', '冻结'],
  ['dataset', '数据集'],
  ['review', 'reviewer', '审阅'],
  ['approval', 'approver', '审批', '批准'],
  ['polish', 'tone', 'style', 'wording', 'prose', 'rewrite', '润色', '文风', '语气', '口语', '措辞', '改写'],
  ['region', 'zone', 'cluster', 'endpoint', 'datacenter', '区域', '可用区', '集群'],
  ['auth', 'authentication', 'authorization', 'token', 'credential', 'oauth', 'jwt', '鉴权', '认证', '令牌', '凭证'],
  ['cache', 'ttl', 'memoize', 'invalidate', '缓存', '过期'],
  ['timeout', 'latency', 'deadline', 'hang', 'stall', '超时', '延迟', '卡住'],
  ['database', 'db', 'postgres', 'sqlite', 'mysql', 'migration', 'schema', '数据库', '迁移'],
  ['docker', 'container', 'image', 'kubernetes', 'k8s', 'pod', '容器', '镜像'],
  ['config', 'configuration', 'env', 'environment', 'flag', 'setting', '配置', '环境变量', '开关'],
  ['backup', 'export', 'import', 'restore', 'snapshot', 'archive', '备份', '导出', '导入', '恢复', '快照'],
  ['verify', 'verification', 'validate', 'check', 'audit', '核实', '验证', '核对', '校验'],
  ['memory', 'note', 'wiki', 'recall', 'dream', '记忆', '笔记', '召回'],
  ['branch', 'worktree', 'merge', 'rebase', 'commit', '分支', '合并'],
  ['lint', 'format', 'typecheck', 'prettier', 'eslint', '校验', '格式化'],
  ['install', 'dependency', 'dependencies', 'lockfile', 'npm', 'pnpm', 'yarn', '安装', '依赖'],
  ['port', 'host', 'bind', 'loopback', 'localhost', 'listen', '端口', '监听'],
  ['secret', 'key', 'password', 'apikey', 'redact', '密钥', '脱敏'],
  ['log', 'logging', 'trace', 'telemetry', 'metric', '日志', '监控', '指标'],
  ['error', 'exception', 'crash', 'failure', 'bug', '报错', '异常', '故障'],
  ['retry', 'backoff', 'circuit', 'throttle', 'rate-limit', '重试', '退避', '限流'],
  ['queue', 'worker', 'job', 'cron', 'schedule', '队列', '定时', '后台'],
  ['permission', 'role', 'rbac', 'acl', 'policy', '权限', '角色', '策略'],
  ['search', 'query', 'index', 'lookup', '检索', '搜索', '查询', '索引'],
  ['quote', 'citation', 'evidence', 'source', 'anchor', '引文', '引用', '依据', '来源'],
]);

const GROUP_INDEX = new Map();
for (const group of ALIAS_GROUPS) {
  const tokenSet = new Set();
  for (const term of group) {
    for (const token of tokenize(term)) {
      // Exclude single-CJK unigrams from alias expansion so they do not exhaust
      // maxExpanded or trigger noisy single-character metadata matches.
      if (!token.startsWith('u:')) tokenSet.add(token);
    }
  }
  for (const term of group) {
    const lower = term.toLowerCase();
    const existing = GROUP_INDEX.get(lower) ?? [];
    existing.push({ group, tokens: tokenSet });
    GROUP_INDEX.set(lower, existing);
  }
}

// Chinese/Japanese/Korean queries have no word spaces, so match known CJK
// aliases as substrings inside continuous CJK runs (longest first).
const CJK_ALIAS_TERMS = Object.freeze(
  [...GROUP_INDEX.keys()]
    .filter((term) => /[\u4e00-\u9fff]/u.test(term))
    .sort((a, b) => b.length - a.length || a.localeCompare(b)),
);

function queryCandidates(query) {
  const text = String(query ?? '').toLowerCase();
  const found = new Set();
  for (const m of text.matchAll(/[a-z0-9][a-z0-9_-]{1,}|[\u4e00-\u9fff]{2,}/gu)) {
    const word = m[0];
    if (/[\u4e00-\u9fff]/u.test(word)) {
      if (word.length <= 8 && GROUP_INDEX.has(word)) found.add(word);
      let remaining = word;
      for (const alias of CJK_ALIAS_TERMS) {
        if (remaining.includes(alias)) {
          found.add(alias);
          // Mask matched spans longest-first so "预生产" does not also match "生产".
          remaining = remaining.split(alias).join('\u0000');
        }
      }
      continue;
    }
    found.add(word);
    if (/^[a-z]+$/u.test(word) && word.length >= 5) {
      if (word.endsWith('ies')) found.add(word.slice(0, -3) + 'y');
      if (word.endsWith('es')) found.add(word.slice(0, -2));
      if (word.endsWith('s')) found.add(word.slice(0, -1));
      if (word.endsWith('ing')) found.add(word.slice(0, -3));
      if (word.endsWith('ed')) found.add(word.slice(0, -2));
    }
  }
  return found;
}

/**
 * Expand query tokens with curated technical and bilingual synonyms.
 * Returns exact tokens separately from expanded alias tokens so exact hits
 * always outrank alias matches.
 *
 * @param {string} query
 * @param {{maxExpanded?:number}} [options]
 * @returns {{exact:string[], expanded:string[], matchedAliases:string[]}}
 */
export function expandQueryTerms(query, { maxExpanded = 40 } = {}) {
  const exact = [...tokenize(query)];
  const exactSet = new Set(exact);
  const expanded = [];
  const expandedSet = new Set();
  const matchedAliases = [];
  const words = queryCandidates(query);

  for (const word of words) {
    const entries = GROUP_INDEX.get(word);
    if (!entries) continue;
    for (const { group, tokens } of entries) {
      for (const alias of group) {
        if (alias.toLowerCase() !== word && !matchedAliases.includes(alias)) matchedAliases.push(alias);
      }
      for (const token of tokens) {
        if (exactSet.has(token) || expandedSet.has(token)) continue;
        expandedSet.add(token);
        expanded.push(token);
        if (expanded.length >= maxExpanded) {
          return { exact, expanded, matchedAliases };
        }
      }
    }
  }
  return { exact, expanded, matchedAliases };
}
