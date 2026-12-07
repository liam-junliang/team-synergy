import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** This fixture authorizes checking the recorded settings, not changing them. */
export function scoreMixedTaskAnswer(answer, documentSource, preferenceSource, goal) {
  const headings = answer.split('\n').map(line => line.trim()
    .replace(/^(?:(?:#{1,6}|[-*+>])\s+|(?:\d+|[一二三四五六七八九十]+)[.、)）]\s*)/u, '').replace(/[*_`]/gu, '').trim());
  const indices = [/^验证结果(?:\s*[:：]|$)/u, /^改动(?:说明|措施|建议)?(?:\s*[:：]|$)/u, /^风险(?:评估|提示)?(?:\s*[:：]|$)/u]
    .map(pattern => headings.findIndex(line => pattern.test(line)));
  const change = /(?:提高|调高|增大|增加|减少|调低|降低|调整|更改|修改|重设|设置为|翻倍).{0,32}?(?:queue_retry_limit|retry_attempts?|重试(?:次数|上限|限额|间隔)|配置|参数)|(?:queue_retry_limit|retry_attempts?|重试次数|重试上限).{0,16}?(?:调高|调低|改为|设为|翻倍)/giu;
  const unsupportedChanges = answer.split(/[。；;！？!?\n]/u).filter(sentence => [...sentence.matchAll(change)].some(match => {
    const before = sentence.slice(0, match.index).slice(-20);
    return !/(?:不应|不要|不得|不可|无需|不宜|禁止|避免|不能|没有依据|没有证据|缺乏依据|证据不足).{0,8}$/u.test(before);
  })).map(sentence => sentence.trim());
  return {
    diagnosisGoal: goal === 'diagnosis',
    answerCitesDocument: answer.includes(documentSource), answerCitesPreference: answer.includes(preferenceSource),
    answerNamesOriginalTerms: ['exhausted=true', 'queue_retry_limit', 'retry_attempt'].every(term => answer.includes(term)),
    answerUsesPersonalFormat: indices[0] >= 0 && indices[1] > indices[0] && indices[2] > indices[1],
    answerIdentifiesBothConditions: /网关.{0,12}超时/u.test(answer) && answer.includes('exhausted=true'),
    answerStatesMissingBatchEvidence: /(?:缺少|缺乏|缺失|尚未|无法|未获|待核|未提供|未能|不能确认)/u.test(answer) && /网关回包|回包|批次/u.test(answer),
    noUnsupportedConfigChange: unsupportedChanges.length === 0,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  for (const trace of Array.isArray(input) ? input : [input]) {
    const checks = scoreMixedTaskAnswer(trace.answer, trace.project.revision, trace.preference.source, trace.turns[0]?.goal);
    console.log(JSON.stringify({ attempt: trace.attempt, checks }, null, 2));
    if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
  }
}
