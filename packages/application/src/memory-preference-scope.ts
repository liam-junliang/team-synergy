const qualification = /但是|不过|然而|除外|例外|除非|除了|并非|实际上|其实|相反|视情况|仅限|仅在|只在|仅适用于|这次|本次|不是所有项目|不适用于|不要跨项目|取决于/u;

export function isSourceSentence(source: string, text: string) {
  return source.split(/(?<=[。！？!?；;])|\n/u).some(sentence => sentence.trim() === text.trim());
}

function accountDeclaration(text: string): boolean {
  const declaration = /^(?:在所有项目中[，,\s]*我(?:都)?(?:习惯|偏好|喜欢)|(?:无论哪个项目|跨项目)[，,\s]*我都(?:习惯|偏好|喜欢)?)(.+?)[。！.!]?$/u.exec(text.trim());
  if (!declaration?.[1]) return false;
  const body = declaration[1];
  return !qualification.test(body) && !/[不没非无未仅只但却除若当如！？?!，,；;。\n]/u.test(body)
    && !/时候|才|遇到|对于|针对|这个|当前|项目|分支|仓库|条件|场景|个别|部分|特定|前提|错误|取消|撤销|否认|按需|origin\/|https?:\/\/|[A-Z]:\\/iu.test(body);
}

export function preferenceApplicability(part: { kind: string; applicability?: 'account' | 'project'; text: string }, source: string): 'account' | 'project' {
  if (part.kind !== 'preference' || part.applicability === 'project') return 'project';
  // Split evidence can omit a later qualification in the same turn. The model cannot widen its scope.
  return accountDeclaration(part.text) && isSourceSentence(source, part.text) && !qualification.test(source) ? 'account' : 'project';
}

type Origin = { originProject: bigint; declaration: string | null };

// The stored tag alone is insufficient for records captured before explicit account declarations.
export function effectiveApplicability(row: Origin, projectId?: bigint) {
  if (row.declaration && accountDeclaration(row.declaration)) return 'account';
  return row.originProject === projectId ? 'project' : undefined;
}

/** Refill only when legacy records failed the immutable first-declaration check.
 * Use the same filtering order for brief, search, direct reads and Agent pages. */
export async function applicableRows<T extends Origin>(projectId: bigint | undefined, limit: number,
  load: (offset: number, count: number) => Promise<T[]>) {
  const result: { row: T; applicability: 'account' | 'project' }[] = [];
  let offset = 0;
  while (result.length < limit) {
    const count = offset ? 100 : limit;
    const batch = await load(offset, count);
    for (const row of batch) {
      const applicability = effectiveApplicability(row, projectId);
      if (applicability) result.push({ row, applicability });
      if (result.length === limit) break;
    }
    if (batch.length < count) break;
    offset += count;
  }
  return result;
}
