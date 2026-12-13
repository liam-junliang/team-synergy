import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createDefectUseCases } from '@team-synergy/application';
import { DefectSeveritySchema, DefectStatusSchema, isPublicCode, type DefectReportInput } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';
import { unauthorized } from '../auth.js';
import { agentOutputBytes, defectContent } from '../remote-mcp-output.js';

interface StringEnumSchema<T extends string> {
  options: readonly T[];
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

function parseEnum<T extends string>(schema: StringEnumSchema<T>, value: unknown): T | null {
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
}

function invalidEnumResult(code: string, label: string, value: unknown, valid: readonly string[]) {
  return {
    ok: false as const,
    error: {
      code,
      message: `非法${label}：${String(value ?? '')}`,
      details: { valid },
    },
  };
}

export function registerDefectRoutes(app: FastifyInstance, db: Db): void {
  const defects = createDefectUseCases(db);

  const listOptions = z.object({
    limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1).max(50)).optional(),
    offset: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(0).max(2147483647)).optional(),
    defect_code: z.string().refine(isPublicCode).optional(),
    response_format: z.string().optional(),
    content_cursor: z.string().optional(),
  });
  app.get<{ Querystring: { status?: string; feature_code?: string; project_code?: string } }>('/defects', async (request) => {
    const statusRaw = request.query.status;
    const status = statusRaw === undefined ? undefined : parseEnum(DefectStatusSchema, statusRaw);
    if (statusRaw !== undefined && !status) {
      return invalidEnumResult('invalid_status', '缺陷状态', request.query.status, DefectStatusSchema.options);
    }
    const options = listOptions.safeParse(request.query);
    if (!options.success) return { ok: false, error: { code: 'validation_failed', message: '请核对缺陷编码、分页条数（1 至 50）和起始位置。' } };
    const { offset, limit, defect_code } = options.data;
    const size = limit ?? (offset === undefined ? undefined : 50);
    const filter = {
      status: status ?? undefined, featureCode: request.query.feature_code, projectCode: request.query.project_code,
      principalCode: request.principal ?? '', defectCode: defect_code, offset,
    };
    if (request.authKind === 'connector' && options.data.response_format === 'mcp') {
      const page = await defects.listDefectPage({ ...filter, limit: size ?? 50 }, agentOutputBytes);
      try {
        return { ok: true as const, data: defectContent(page, defect_code, options.data.content_cursor) };
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        return { ok: false as const, error: { code: error.code, message: error.message } };
      }
    }
    const rows = await defects.listDefects({ ...filter, limit: size === undefined ? undefined : size + 1 });
    if (size === undefined) return { ok: true as const, data: rows };
    const hasMore = rows.length > size;
    return { ok: true as const, data: {
      data: hasMore ? rows.slice(0, size) : rows, has_more: hasMore, next_offset: hasMore ? (offset ?? 0) + size : null,
    } };
  });

  app.get<{ Params: { defect_code: string; index: string } }>('/defects/:defect_code/evidence/:index/file', async (request, reply) => {
    if (!request.principal) return unauthorized(reply);
    const index = /^(0|[1-9]\d*)$/.test(request.params.index) ? Number(request.params.index) : NaN;
    const result = await defects.getEvidenceFile(request.params.defect_code, index, request.principal);
    if (!result.ok) return result;
    const name = encodeURIComponent(result.data.file_name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    return reply.type('application/octet-stream')
      .header('Content-Disposition', `attachment; filename="evidence"; filename*=UTF-8''${name}`)
      .header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(result.data.bytes);
  });

  app.post<{ Body: DefectReportInput }>('/defects', { bodyLimit: 10 * 1024 * 1024 }, async (request) => {
    const body = request.body ?? {};
    const severity = parseEnum(DefectSeveritySchema, body.severity);
    if (!severity) {
      return invalidEnumResult('invalid_severity', '缺陷严重度', body.severity, DefectSeveritySchema.options);
    }
    return await defects.reportDefect({
      featureCode: String(body.feature_code ?? ''),
      title: body.title,
      severity,
      description: body.description,
      actionSteps: body.action_steps,
      expectedResult: body.expected_result,
      actualResult: body.actual_result,
      evidence: body.evidence,
      foundIn: typeof body.found_in === 'string' ? body.found_in : undefined,
      relatedRequirementCode: typeof body.related_requirement_code === 'string' ? body.related_requirement_code : undefined,
      principalCode: (request.principal ?? ''),
    });
  });

  app.post<{ Params: { defect_code: string }; Body: Record<string, unknown> }>('/defects/:defect_code/transition', async (request) => {
    const body = request.body ?? {};
    const to = parseEnum(DefectStatusSchema, body.to);
    if (!to) {
      return invalidEnumResult('defect_transition_invalid', '缺陷状态', body.to, DefectStatusSchema.options);
    }
    const expectedRoundCode = body.expected_round_code;
    if (expectedRoundCode !== undefined && expectedRoundCode !== null && !isPublicCode(expectedRoundCode)) {
      return { ok: false, error: { code: 'validation_failed', message: '请提供有效的修复轮次编码，首次修复请传 null。' } };
    }
    return await defects.transitionDefect({
      defectCode: request.params.defect_code,
      to,
      principalCode: (request.principal ?? ''),
      fixTaskCode: typeof body.fix_task_code === 'string' ? body.fix_task_code : undefined,
      expectedRoundCode,
    });
  });
}
