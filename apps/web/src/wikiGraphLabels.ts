import { t, translate } from './i18n';
import type { PersonalExperienceProjectRef, PersonalWikiNode, ProjectWikiNode } from './wikiGraphApi';

// Match only text generated for the corresponding node kind. Never translate a name, quote or source body.
function generated(value: string, template: string, fields?: Record<string, string>) {
  return value === translate('zh-CN', template, fields) ? t(template, fields) : value;
}

const clusters = {
  decisions: ['议题讨论与已确认方案', '项目协作记忆中当前有效的讨论记录与已确认方案'],
  experiences: ['项目排障经验', '按独立实测证据分级的项目共享排障与操作经验'],
  digests: ['项目演进摘要', '强制 [source: CODE] 引用守恒的项目阶段性演进摘要'],
} as const;

function experienceSummary(value: string) {
  // A later observation marker may be part of the user's recommendation.
  return value.startsWith('建议：') ? t('建议：{text}', { text: value.slice('建议：'.length) }) : value;
}

function decisionTitle(title: string, state?: string) {
  for (const [kind, label] of [['confirmed', '已确认方案'], ['discussed', '讨论记录']]) {
    const prefix = label + ' · ';
    if ((!state || kind === state) && title.startsWith(prefix)) return t(label) + ' · ' + title.slice(prefix.length);
  }
  return title;
}

export function projectGraphNode(node: ProjectWikiNode): ProjectWikiNode {
  const { kind, key, code, title, summary } = node;
  if (kind === 'project_root' && key === `root:project:${code}`) {
    return { ...node, summary: generated(summary, '项目 {name}（{code}）知识图谱根节点', { name: title, code }) };
  }
  if (kind === 'folder' && key === `folder:${code}`) {
    const template = summary.startsWith('系统目录') ? '系统目录 · {name}' : '文档文件夹 · {name}';
    return { ...node, summary: generated(summary, template, { name: title }) };
  }
  if (kind === 'memory_cluster' && key === `cluster:${code}` && Object.hasOwn(clusters, code)) {
    const [name, description] = clusters[code as keyof typeof clusters];
    return { ...node, title: generated(title, name), summary: generated(summary, description) };
  }
  if (kind === 'topic_decision' && key === `decision:${code}`) {
    return { ...node, title: decisionTitle(title, node.state) };
  }
  if (kind === 'project_digest' && key === `digest:${code}`) {
    const period = /^演进摘要 \((\d{4}-\d{2}-\d{2} ~ \d{4}-\d{2}-\d{2})\)$/u.exec(title)?.[1];
    if (period) return { ...node, title: t('演进摘要 ({period})', { period }) };
  }
  if (kind === 'project_experience' && key === `experience:${code}`) return { ...node, summary: experienceSummary(summary) };
  // A module description, including one that looks like the fallback, can be authored by the user.
  return node;
}

export function personalGraphNode(node: PersonalWikiNode): PersonalWikiNode {
  const { kind, key, code, title, summary } = node;
  if (kind === 'account_root' && key === `root:account:${code}`) {
    const suffix = ' 的个人记忆';
    return {
      ...node,
      title: title.endsWith(suffix) ? t('{name} 的个人记忆', { name: title.slice(0, -suffix.length) }) : title,
      summary: generated(summary, '账号私有记忆树（与项目共享知识图谱物理隔离，仅本人可见）'),
    };
  }
  if (kind === 'personal_group_global' && key === 'personal-group:global') {
    return { ...node, title: generated(title, '跨项目全局偏好'), summary: generated(summary, '适用于账号所有项目的个人工作习惯与风格偏好') };
  }
  if (kind === 'personal_group_project' && !node.historicalProject && key === `personal-group:project:${code}`) {
    return { ...node, summary: generated(summary, '项目「{name}」下的个人偏好与个人排障经验', { name: title }) };
  }
  if (kind === 'personal_experience' && key === `personal_experience:${code}`) return { ...node, summary: experienceSummary(summary) };
  return node;
}

export function personalReferenceTitle(ref: PersonalExperienceProjectRef) {
  if (!ref.readable) return t('项目资料');
  return ref.title && ref.kind === 'memory' && ref.nodeKey === `decision:${ref.source}`
    ? decisionTitle(ref.title) : ref.title || ref.source;
}
