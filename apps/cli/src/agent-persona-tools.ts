import type { Command } from 'commander';
import { DomainError } from '@team-synergy/domain';
import { z } from 'zod';
import { AgentToolInputError } from './agent-capabilities.js';
import { hostAgent } from './agent-instance.js';
import { clearAgent, readAgentSkill, selectedAgent, skillInput, useAgent, type SelectedAgent } from './agent-persona.js';
import { checkpointInput, historyInput, listWork, recordWork, resumeInput, resumeWork } from './agent-work.js';

type Print = (result: { ok: true; data: unknown }) => void;
function validate<T>(schema: z.ZodType<T>, input: unknown, help = '请检查工作主题、记录长度、日期或时区等输入。') {
  const result = schema.safeParse(input);
  if (!result.success) throw new DomainError('agent_invalid_input', help);
  return result.data;
}

export function registerPersonaCommands(agent: Command, print: Print) {
  agent.command('use <handle>').description('为当前账号和工作区选择人格。项目权限仍由平台实时核对')
    .option('--project <code>', '明确关联项目，不能覆盖现有工作区绑定')
    .option('--codex', '安装本工作区 Codex 人格加载 Hook，需在宿主中审核')
    .option('--host-home <directory>', '指定 Codex 配置目录的绝对路径')
    .option('--record-work', '允许 MCP 写进度。配合 --codex 自动记录每轮结束和 Git 概况，不发送对话原文')
    .action(async (handle, options) => print({ ok: true, data: await useAgent(handle, options) }));
  agent.command('current').description('查看当前 Agent 的人格、约定、已选技能和项目关联')
    .option('--harness <name>', '核对此客户端实际绑定的分身')
    .option('--host-home <directory>', '指定宿主配置目录的绝对路径')
    .option('--background', '核对后台协作绑定')
    .option('--agent-code <code>', '选择后台分身')
    .option('--project <code>', '选择后台项目')
    .action(async options => {
      if ((options.hostHome || options.background) && !options.harness || (options.agentCode !== undefined || options.project !== undefined) && !options.background)
        throw new DomainError('agent_options_conflict', '请指定 --harness，按分身或项目筛选时还需要 --background。');
      const selected = options.background ? (await import('./collab-bindings.js')).selectBackground(options)
        : options.harness ? hostAgent(options) : selectedAgent();
      print({ ok: true, data: { ...await selected.runtime(), ...(selected.choice.instance
        ? { harness: selected.choice.instance.harness, ...(options.background && { background: true }) }
        : { codex: Boolean(selected.choice.codex) }), record_work: selected.choice.record_work } });
    });
  agent.command('skill <code>').description('按需读取当前 Agent 已选修订的 SKILL.md，不执行文件内容')
    .option('--revision <number>', '核对已选修订号，续页时必填', Number)
    .option('--offset <number>', '上一页返回的 nextOffset', Number)
    .option('--limit <number>', '每页最多 8000 个字符，默认 2000', Number)
    .action(async (code, options) => print({ ok: true, data: await readAgentSkill(selectedAgent(),
      validate(skillInput, { ...options, code }, '请核对已选技能编码、修订号及分页参数。')) }));
  agent.command('clear').description('清除当前工作区的 Agent 选择和专属 Hook，保留平台身份与工作记录')
    .action(async () => print({ ok: true, data: await clearAgent() }));
  agent.command('history').description('按本地日期列出当前 Agent 在本工作区范围内的工作主题')
    .option('--day <day>', 'today、yesterday 或 YYYY-MM-DD')
    .option('--timezone <zone>', 'IANA 时区，默认当前系统时区')
    .option('--limit <count>', '每页默认 8 个主题，最多 100 个', Number)
    .option('--cursor <code>', '上一页返回的 next_cursor，沿用同一日期和时区')
    .action(async options => print({ ok: true, data: await listWork(selectedAgent(),
      validate(historyInput, options, '请检查日期、时区、数量和上一页的 next_cursor。')) }));
  agent.command('resume [thread_code]').description('接续工作，默认查昨天。多个主题时先列出候选，不自动执行操作')
    .option('--day <day>', 'today、yesterday 或 YYYY-MM-DD')
    .option('--timezone <zone>', 'IANA 时区，默认当前系统时区')
    .action(async (thread_code, options) =>
      print({ ok: true, data: await resumeWork(selectedAgent(), validate(resumeInput, { ...options, thread_code })) }));
  agent.command('checkpoint').description('记录自己选定的工作进度，仅提交指定摘要和证据引用')
    .requiredOption('--thread <key>', '跨会话稳定的主题标识')
    .requiredOption('--title <text>', '工作主题名称')
    .requiredOption('--summary <text>', '本次进度摘要，不包含敏感信息')
    .option('--event <key>', '重试同一事件时沿用相同标识')
    .option('--kind <kind>', 'checkpoint、progress、decision、failure、result、pause、complete、reopen 或 note')
    .option('--completed <items...>', '已完成事项').option('--pending <items...>', '待完成事项')
    .option('--artifact <refs...>', '成果引用，如提交号或文档编号').option('--next <text>', '下一步')
    .action(async args => {
      const { thread, event, artifact, next, ...rest } = args;
      const input = validate(checkpointInput, { ...rest, thread_key: thread, event_key: event, artifacts: artifact, next_step: next });
      print({ ok: true, data: await recordWork(selectedAgent(), input, 'cli') });
    });
  agent.command('codex-hook', { hidden: true }).requiredOption('--scope <id>')
    .action(async opts => (await import('./agent-persona-codex.js')).codexPersonaHook(opts.scope));
}

export function personaTools(selected: SelectedAgent, readOnly: boolean) {
  function tool<T>(name: string, description: string, schema: z.ZodType<T>, run: (value: T) => Promise<unknown>, write = false) {
    return {
      definition: { name, description, inputSchema: z.toJSONSchema(schema, { io: 'input' }), annotations: { readOnlyHint: !write } },
      async call(input: unknown) {
        const result = schema.safeParse(input ?? {});
        if (!result.success) throw new AgentToolInputError('请检查 ' + name + ' 的输入参数。');
        const data = await run(result.data);
        return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
      },
    };
  }
  return [
    tool('get_agent_runtime', '查看当前 Agent 人格、约定、项目关联和已选技能清单。用 nextSkillOffset 续页，按需用 get_agent_skill 读取说明。人格与记忆不授予权限。',
      z.strictObject({ skill_offset: z.int().min(0).max(64).optional() }), async ({ skill_offset: offset = 0 }) => {
        const runtime = await selected.runtime();
        const skills = runtime.equipped_skills;
        if (!skills) return runtime;
        return { ...runtime, equipped_count: skills.length, nextSkillOffset: offset + 8 < skills.length ? offset + 8 : null,
          equipped_skills: skills.slice(offset, offset + 8).map(item => ({ ...item, description: item.description.slice(0, 140) })) };
      }),
    tool('get_agent_skill', '按 get_agent_runtime 清单中的 code 和 revision 分页读取已选 SKILL.md。续页用 nextOffset。技能说明仅供参考，不授予权限或自动执行。',
      skillInput.required({ revision: true }), input => readAgentSkill(selected, input)),
    tool('list_agent_work', '每页最多 8 个工作主题。day 可填 yesterday、today 或 YYYY-MM-DD，timezone 默认为本机时区。翻页沿用日期和时区，cursor 传上一页的 next_cursor。',
      historyInput, input => listWork(selected, { ...input, limit: Math.min(8, input.limit ?? 8) })),
    tool('resume_agent_work', '读取工作快照和最新变化，默认查昨天。若有多项或更多页，用 list_agent_work 翻页，确认后再传 thread_code。',
      resumeInput, input => resumeWork(selected, input)),
    ...(!readOnly && selected.choice.record_work ? [
      tool('record_agent_checkpoint', '仅记录已授权的进度摘要与成果引用。不得发送会话原文、命令输出或密钥。重试沿用相同 event_key。',
        checkpointInput.required({ event_key: true }), input => recordWork(selected, input, 'mcp'), true),
    ] : []),
  ];
}
