// Curated technical and bilingual (EN/ZH) synonym groups for recall candidate ranking and excerpt matching.
import { tokenize } from './policy.js';
import { CJK_STOP_BIGRAMS, CJK_STOP_PHRASES, retrievalTokens, stemWord } from './retrieval-terms.js';

export const ALIAS_GROUPS = Object.freeze([
  ['artifact', 'binary', 'build', 'bundle', 'package', '产物', '构建产物', '二进制', '打包'],
  ['digest', 'fingerprint', 'checksum', 'hash', 'sha256', '摘要', '指纹', '校验和', '哈希'],
  ['staging', 'stage', 'pre-release', 'pre release', 'preprod', 'pre-production', 'pre production', 'preproduction', '预发布', '预生产', '預發佈', '預生產', '灰度'],
  ['production', 'prod', 'live', '生产', '线上', '生產', '線上'],
  ['testing', 'test', 'qa', 'spec', 'fixture', 'mock', '测试', '用例'],
  ['development', 'dev', 'local', '开发', '本地'],
  ['deploy', 'deployment', 'release', 'rollout', 'ship', 'publish', '发布', '发版', '部署', '上线'],
  ['rollback', 'roll back', 'revert', 'undo', 'downgrade', '回滚', '撤销', '降级'],
  ['route', 'routing', '路由'],
  ['retention', 'retain', 'keep', 'kept', '保留', '保留期限', '保留份数', '留存'],
  ['freeze', '冻结'],
  ['dataset', '数据集'],
  ['review', 'reviewer', '审阅'],
  ['approval', 'approve', 'approver', '审批', '批准'],
  ['polish', 'tone', 'style', 'wording', 'prose', 'rewrite', '润色', '文风', '语气', '口语', '措辞', '改写'],
  ['region', 'zone', 'cluster', 'endpoint', 'datacenter', '区域', '可用区', '集群'],
  ['auth', 'authentication', 'authorization', 'token', 'credential', 'oauth', 'jwt', '鉴权', '认证', '令牌', '凭证'],
  // A cache is one subject, its lifetime is another. TTL belongs to
  // the expiry group below, including for "cache TTL" / "缓存过期".
  ['cache', 'memoize', 'invalidate', '缓存'],
  ['timeout', 'latency', 'deadline', 'hang', 'stall', '超时', '延迟', '卡住'],
  ['database', 'db', 'postgres', 'sqlite', 'mysql', 'schema', '数据库'],
  ['migration', 'migrate', '迁移'],
  ['docker', 'container', 'image', 'kubernetes', 'k8s', 'pod', '容器', '镜像'],
  ['config', 'configuration', 'env', 'environment', 'flag', 'setting', '配置', '环境变量', '开关'],
  ['backup', 'export', 'import', 'restore', 'snapshot', 'archive', '备份', '导出', '导入', '恢复', '快照'],
  ['verify', 'verification', 'validate', 'check', 'audit', '核实', '验证', '核对', '校验'],
  ['memory', 'note', 'wiki', 'recall', 'dream', '记忆', '笔记', '召回'],
  ['handbook', 'runbook', 'playbook', 'guide', 'manual', '手册', '指南'],
  ['branch', 'worktree', 'merge', 'rebase', 'commit', '分支', '合并', '提交'],
  ['lint', 'format', 'typecheck', 'prettier', 'eslint', '校验', '格式化'],
  ['install', 'dependency', 'dependencies', 'lockfile', 'npm', 'pnpm', 'yarn', '安装', '依赖'],
  ['port', 'host', 'bind', 'loopback', 'localhost', 'listen', '端口', '监听'],
  ['secret', 'key', 'password', 'apikey', 'redact', '密钥', '脱敏'],
  ['encrypt', 'encryption', 'kms', 'tls', 'ssl', 'cert', 'certificate', '加密', '证书'],
  ['log', 'logging', 'trace', 'telemetry', 'metric', '日志', '监控', '指标'],
  ['error', 'exception', 'crash', 'failure', 'bug', '报错', '异常', '故障'],
  ['retry', 'backoff', 'circuit', 'throttle', 'rate-limit', '重试', '退避', '限流'],
  ['queue', 'worker', 'job', 'cron', 'schedule', '队列', '定时', '后台', '调度'],
  ['permission', 'role', 'rbac', 'acl', 'policy', '权限', '角色', '策略'],
  ['search', 'query', 'index', 'lookup', '检索', '搜索', '查询', '索引'],
  ['quote', 'citation', 'evidence', 'source', 'anchor', '引文', '引用', '依据', '来源'],
  ['heartbeat', 'offline', 'disconnect', 'liveness', 'healthcheck', '心跳', '离线', '断线', '健康检查'],
  ['scale', 'scaling', 'capacity', 'shard', '扩容', '缩容', '分片'],
  ['proxy', 'gateway', 'ingress', 'upstream', '代理', '网关'],
  ['threshold', 'limit', 'quota', 'cap', '阈值', '上限', '配额', '限制', '限额'],
  ['alert', 'notify', 'notification', 'webhook', '告警', '通知'],
  // Everyday engineering words that Chinese and English notes spell differently.
  ['process', 'workflow', 'procedure', '流程', '工作流'],
  ['step', '步骤'],
  ['script', '脚本'],
  ['purge', 'flush', 'clear', 'cleanup', 'clean up', '清理', '清除', '清空'],
  ['expire', 'expiry', 'expiration', 'lifetime', 'ttl', '过期', '有效期', '失效', '到期'],
  ['incident', 'outage', 'downtime', 'postmortem', '事故', '宕机', '出问题', '出事'],
  ['setup', 'set up', 'onboarding', 'bootstrap', 'provision', '搭建', '初始化'],
  ['oom', 'out of memory', '内存溢出', '爆内存'],
  ['flaky', 'flake', 'intermittent', 'unstable', '不稳定', '偶发'],
  ['stuck', 'hung', '卡住', '卡死'],
  ['recover', 'recovery', '恢复', '修复'],
  ['dashboard', 'panel', '看板', '仪表盘', '面板'],
  ['template', '模板'],
  ['email', 'mail', '邮件', '邮箱'],
  ['login', 'log in', 'signin', 'sign in', 'sign-in', '登录', '登陆'],
  ['session', '会话'],
  ['document', 'docs', 'documentation', 'readme', '文档'],
  ['description', 'describe', '描述', '说明'],
  ['comment', '注释'],
  ['translation', 'i18n', 'localization', 'locale', '翻译', '多语言', '国际化'],
  ['payment', 'billing', 'invoice', 'checkout', '支付', '付款', '账单', '发票'],
  ['performance', 'perf', 'benchmark', 'slow', '性能', '压测', '卡顿'],
  ['frontend', '前端'],
  ['backend', '后端', '服务端'],
  ['upgrade', 'bump', '升级'],
  ['version', '版本', '版本号'],
  ['changelog', 'release notes', '更新日志', '变更日志'],
  ['delete', 'remove', '删除', '移除'],
  ['warning', 'warn', '警告'],
  ['upload', '上传'],
  ['download', '下载'],
  ['header', '请求头'],
]);

const GROUP_INDEX = new Map();
const BY_STEM = new Map();
for (const group of ALIAS_GROUPS) {
  const tokenSet = new Set();
  for (const term of group) {
    // A phrase is recognized in queries as a whole. Its single words
    // ("memory" in "out of memory") would match unrelated notes.
    if (term.includes(' ')) continue;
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
    const stem = stemWord(lower);
    if (stem) {
      const words = BY_STEM.get(stem) ?? new Set();
      words.add(lower);
      BY_STEM.set(stem, words);
    }
  }
}

// Chinese/Japanese/Korean queries have no word spaces, so match known CJK
// aliases as substrings inside continuous CJK runs (longest first).
const CJK_ALIAS_TERMS = Object.freeze(
  [...GROUP_INDEX.keys()]
    .filter((term) => /[\u4e00-\u9fff]/u.test(term))
    .sort((a, b) => b.length - a.length || a.localeCompare(b)),
);

// Multi-word English aliases, matched as whole phrases before single words.
const PHRASE_TERMS = Object.freeze([...GROUP_INDEX.keys()].filter((term) => term.includes(' ')));

// Words the query segmenter knows: alias terms, high-frequency function bigrams,
// and the copula 是, which joins two words (时间是多久) rather than forming one.
const KNOWN_CJK_WORDS = Object.freeze([...new Set([...CJK_ALIAS_TERMS, ...CJK_STOP_BIGRAMS, ...CJK_STOP_PHRASES, '是'])]
  .sort((a, b) => b.length - a.length || a.localeCompare(b)));

export function boundaryBigrams(text) {
  const junk = new Set();
  const inside = new Set();
  for (const [run] of String(text ?? '').toLowerCase().matchAll(/[\u4e00-\u9fff]{3,}/gu)) {
    const owner = Array.from(run, () => -1);
    let id = 0;
    // Longest first, so 预生产 claims its characters before 生产 can.
    for (const word of KNOWN_CJK_WORDS) {
      for (let at = run.indexOf(word); at >= 0; at = run.indexOf(word, at + 1)) {
        if (owner.slice(at, at + word.length).some((value) => value >= 0)) continue;
        owner.fill(id, at, at + word.length);
        id += 1;
      }
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      const [left, right] = [owner[index], owner[index + 1]];
      ((left !== right && (left >= 0 || right >= 0)) ? junk : inside).add('c:' + run.slice(index, index + 2));
    }
  }
  for (const key of inside) junk.delete(key);
  return junk;
}

function queryCandidates(query) {
  let text = String(query ?? '').toLowerCase();
  const found = new Map();
  for (const phrase of PHRASE_TERMS) {
    const pattern = new RegExp(`(?<![a-z0-9])${phrase}(?![a-z0-9])`, 'gu');
    if (!pattern.test(text)) continue;
    found.set(phrase, phrase);
    text = text.replace(pattern, ' ');
  }
  for (const m of text.matchAll(/[a-z0-9][a-z0-9_-]{1,}|[\u4e00-\u9fff]{2,}/gu)) {
    const word = m[0];
    if (/[\u4e00-\u9fff]/u.test(word)) {
      if (word.length <= 8 && GROUP_INDEX.has(word)) found.set(word, word);
      let remaining = word;
      for (const alias of CJK_ALIAS_TERMS) {
        if (remaining.includes(alias)) {
          found.set(alias, alias);
          // Mask matched spans longest-first so "预生产" does not also match "生产".
          remaining = remaining.split(alias).join('\u0000');
        }
      }
      continue;
    }
    found.set(word, word);
    if (!GROUP_INDEX.has(word)) {
      for (const alias of BY_STEM.get(stemWord(word)) ?? []) found.set(alias, word);
    }
  }
  return found;
}

// Expand query tokens with curated technical and bilingual synonyms.
export function expandQueryTerms(query, { maxExpanded = 40, maxGroups = 12 } = {}) {
  const junk = boundaryBigrams(query);
  const exact = [...retrievalTokens(query)].filter((token) => !junk.has(token));
  const exactSet = new Set(exact);
  // An alias that is only an inflection of a query word (stage for staging) is that word again.
  const queryStems = new Set(exact.filter((token) => token.startsWith('m:')).map((token) => token.slice(2)));
  const restates = (token) => token.startsWith('w:') && queryStems.has(stemWord(token.slice(2)));
  const expanded = [];
  const expandedSet = new Set();
  const matchedAliases = [];
  const seenGroups = new Set();
  const groups = [];
  const words = queryCandidates(query);
  const units = new Map();

  for (const [word, source] of words) {
    const entries = GROUP_INDEX.get(word);
    if (!entries) continue;
    const unit = units.get(entries[0].group) ?? new Set();
    for (const token of retrievalTokens(source)) if (exactSet.has(token)) unit.add(token);
    for (const { tokens } of entries) for (const token of tokens) unit.add(token);
    units.set(entries[0].group, unit);
    for (const { group, tokens } of entries) {
      if (!seenGroups.has(group) && groups.length < maxGroups) {
        seenGroups.add(group);
        const groupTokens = [...tokens].filter((token) => !exactSet.has(token) && !restates(token));
        if (groupTokens.length > 0) groups.push(groupTokens);
      }
      for (const alias of group) {
        if (alias.toLowerCase() !== word && !matchedAliases.includes(alias)) matchedAliases.push(alias);
      }
      if (expanded.length < maxExpanded) {
        for (const token of tokens) {
          if (exactSet.has(token) || expandedSet.has(token)) continue;
          expandedSet.add(token);
          expanded.push(token);
          if (expanded.length >= maxExpanded) break;
        }
      }
    }
  }
  return { exact, expanded, groups, matchedAliases, units: [...units.values()] };
}

export function isTechnicalAlias(word) {
  return GROUP_INDEX.has(word) || BY_STEM.has(stemWord(word));
}

// Concept-grouped alias strings for explicit search.
export function aliasGroupsForQuery(query) {
  const words = queryCandidates(query);
  const stems = new Set([...words.values()].map(stemWord).filter(Boolean));
  const groups = new Map();
  for (const word of words.keys()) {
    const chinese = /\p{Script=Han}/u.test(word);
    for (const { group } of GROUP_INDEX.get(word) ?? []) {
      if (!groups.has(group)) groups.set(group, { aliases: new Set(), cross: new Set(), sources: new Set() });
      groups.get(group).sources.add(words.get(word));
      for (const alias of group) {
        const lower = alias.toLowerCase();
        if (words.has(lower) || stems.has(stemWord(lower))) continue;
        groups.get(group).aliases.add(alias);
        if (/\p{Script=Han}/u.test(alias) !== chinese) groups.get(group).cross.add(alias);
      }
    }
  }
  return [...groups.values()].filter(({ aliases }) => aliases.size > 0);
}
