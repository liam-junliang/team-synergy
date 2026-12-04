import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import {
  MEMORY_REVIEW_WINDOW_MS,
  createMemorySliceUseCases,
  createPersonalMemoryUseCases,
  createProjectMemoryDigestUseCases,
  createRequirementCollaborationUseCases,
  memoryRevocationHash,
  quotedInSource,
  rankMemoryCandidates,
  reconcileProjectMaterialIndexes,
  tokenizeBilingualSearch,
  uniqueQueryTokens,
  verifyProjectDigestText,
  writtenLikeSource,
} from '../dist/index.js';

const baseUrl = process.env.TSP_TEST_DATABASE_URL;

test('bilingual + code-aware tokenizer splits camelCase, snake_case, and overlapping CJK bigrams safely', () => {
  const tokens = tokenizeBilingualSearch('支付回调接口 OrderCallbackHandler 报错 ERR_PAY_TIMEOUT!');
  for (const expected of [
    'ordercallbackhandler', 'order', 'callback', 'handler',
    'err_pay_timeout', 'err', 'pay', 'timeout',
    '支付', '付回', '回调', '调接', '接口', '报错',
  ]) {
    assert.ok(tokens.includes(expected), `missing token: ${expected}`);
  }
  const query = uniqueQueryTokens("drop');-- & | ! () <> 退款审核");
  assert.ok(query.includes('退款') && query.includes('审核'));
  assert.ok(query.every(tok => /^[a-z0-9_\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+$/u.test(tok)));
});

test('fidelity guards enforce verbatim quotes, reject script drift, and normalize revocation hashes', () => {
  const source = '我建议支付回调超时后最多幂等重试三次，避免重复扣款。';
  assert.equal(quotedInSource(source, '支付回调超时...避免重复扣款'), true);
  assert.equal(quotedInSource(source, '最多幂等重试五次'), false);
  assert.equal(quotedInSource(source, '重试'), false, 'quotes under 4 chars are rejected');

  assert.equal(writtenLikeSource(source, '支付回调采用幂等重试'), true);
  assert.equal(writtenLikeSource(source, 'Use idempotent retries on payment callbacks'), false);

  assert.equal(
    memoryRevocationHash('  我习惯用中文写提交说明。 '),
    memoryRevocationHash('我习惯用中文写提交说明！'),
  );
  assert.notEqual(
    memoryRevocationHash('我习惯用中文写提交说明。'),
    memoryRevocationHash('我习惯用英文写提交说明。'),
  );
});

test('four-channel RRF ranker boosts multi-query alternates, decays stale 30d items, and trims whole items to budgetChars', () => {
  const nowMs = Date.parse('2026-11-27T00:00:00Z');
  const freshDate = new Date(nowMs - 2 * 86_400_000);
  const staleDate = new Date(nowMs - (MEMORY_REVIEW_WINDOW_MS + 5 * 86_400_000));

  const ranked = rankMemoryCandidates([
    {
      source: 'STALE000000000000001',
      text: '讨论方案：网关限流默认每秒一百次请求。',
      state: 'discussed',
      literal: false,
      createdAt: staleDate,
      lastVerifiedAt: staleDate,
      data: { text: '讨论方案：网关限流默认每秒一百次请求。' },
    },
    {
      source: 'FRESH000000000000002',
      text: '讨论方案：网关限流默认每秒两百次请求。',
      state: 'discussed',
      literal: false,
      createdAt: freshDate,
      lastVerifiedAt: freshDate,
      data: { text: '讨论方案：网关限流默认每秒两百次请求。' },
    },
    {
      source: 'ALIAS000000000000003',
      text: 'Architecture note: OrderCallbackHandler uses rate_limiter middleware.',
      state: 'confirmed',
      literal: false,
      createdAt: freshDate,
      lastVerifiedAt: freshDate,
      data: { text: 'Architecture note: OrderCallbackHandler uses rate_limiter middleware.' },
    },
  ], {
    query: '网关请求限流',
    alternates: ['rate_limiter', 'OrderCallback'],
    budgetChars: 95,
    nowMs,
  });

  assert.equal(ranked[0]?.source, 'ALIAS000000000000003', 'confirmed + multi-alternate hit ranks first');
  assert.equal(ranked[1]?.source, 'FRESH000000000000002', 'fresh item beats 30d-unverified item within budget');
  assert.equal(ranked.length, 2, 'budgetChars drops third item without truncating item text');
});

test('late lexical matches survive reranking and the whole-item budget remains a hard limit', () => {
  const padding = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
  const candidate = (source, text) => ({ source, text, state: 'documented', literal: false, data: { text } });
  const long = candidate('long', `${padding} latekeyword`);
  const short = candidate('short', 'latekeyword');
  assert.equal(rankMemoryCandidates([long], { query: 'latekeyword' })[0]?.source, 'long');
  assert.deepEqual(rankMemoryCandidates([long], { query: 'latekeyword', budgetChars: 30 }), []);
  assert.deepEqual(rankMemoryCandidates([long, short], { query: 'latekeyword', budgetChars: 30, limit: 1 })
    .map(item => item.source), ['short']);
});

test('a source identifier takes precedence over newer confirmed items that mention it', () => {
  const query = '0123456789ABCDEFGHJK';
  const mentions = Array.from({ length: 31 }, (_, i) => ({ source: `mention${i}`,
    state: 'confirmed', literal: true, text: query, data: { text: query } }));
  const target = { source: query, state: 'discussed', literal: true, exactReference: true,
    text: 'original evidence', data: { text: 'original evidence' } };
  assert.equal(rankMemoryCandidates([...mentions, target], { query, limit: 30 })[0].source, query);
});

test('verifyProjectDigestText enforces citation conservation and rejects hallucinated sources', () => {
  const candidates = [
    { source: '0123456789ABCDEFGHJK', kind: 'confirmed_decision', text: '支付回调幂等重试三次', createdAt: new Date() },
  ];
  assert.deepEqual(
    verifyProjectDigestText('- 支付回调统一采用幂等重试三次 [source: 0123456789ABCDEFGHJK]', candidates),
    ['0123456789ABCDEFGHJK'],
  );
  assert.throws(
    () => verifyProjectDigestText('- 没有标注来源编码的摘要行', candidates),
    { code: 'memory_digest_citation_missing' },
  );
  assert.throws(
    () => verifyProjectDigestText('- 伪造编码 [source: ZZZZZZZZZZZZZZZZZZZZ]', candidates),
    { code: 'memory_digest_citation_invalid' },
  );
});

test('PG-first zero-vector search, revocation anti-resurrection, 30d review, and read-only digests work end-to-end without external engines',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'memorypgfirst', async db => {
    const q = (text, params = []) => db.$client.query(text, params).then(res => res.rows[0]);
    const mixedText = 'ＡＰＩGateway/foo.bar:ERR-４２ 我爱中文 日 한국어 ' + 'repeat '.repeat(8) + 'x'.repeat(65);
    const { tokens } = await q('select tsp_bilingual_tokens($1) as tokens', [mixedText]);
    assert.equal(tokens, tokenizeBilingualSearch(mixedText).join(' '));
    const project = await q("select * from projects where name='Fixture A'");
    const user = await q("select * from users where account='integrity.fixture'");
    const feature = await q('select id from features where project_id=$1', [project.id]);
    const topic = await q("insert into requirement_topics(project_id,title,created_by,created_at,updated_at) values($1,'PGFirst',$2,now(),now()) returning code", [project.id, user.id]);
    const req = await q("insert into requirements(feature_id,title,current_revision,state,owner_principal_id) values($1,'PGFirst',1,'draft',$2) returning id,code", [feature.id, user.id]);
    await q("insert into requirement_revisions(requirement_id,revision,summary,acceptance_criteria,created_at) values($1,1,'Init','[]',now())", [req.id]);

    const memory = createMemorySliceUseCases(db);
    const personal = createPersonalMemoryUseCases(db);
    const digests = createProjectMemoryDigestUseCases(db);
    const actor = { projectCode: project.code, principalCode: user.code };
    const bound = { ...actor, topicCode: topic.code, requirementCode: req.code };

    // 1. Non-contiguous Chinese FTS + code identifier + alternates RRF without external engines
    const proposalText = '我建议支付回调 OrderCallbackHandler 超时后自动幂等重试三次';
    const prop = await memory.capture({
      ...bound, ...await memory.inspect(bound), sessionId: 's1', eventId: 'e1',
      sourceText: proposalText, parts: [{ kind: 'discussion', text: proposalText }],
    });
    const adopted = await memory.capture({
      ...bound, expectedHead: prop.expectedHead, expectedRevision: prop.expectedRevision,
      sessionId: 's1', eventId: 'e2',
      sourceText: '确认采纳：支付回调 OrderCallbackHandler 超时后自动幂等重试三次',
      parts: [{ kind: 'adopt', text: '确认采纳：支付回调 OrderCallbackHandler 超时后自动幂等重试三次' }],
    });
    const decisionCode = adopted.items[0].source;

    const [doc] = [await q("insert into project_documents(project_id,title,content,revision,status,created_by,created_at,updated_by,updated_at) values($1,'ERR_PAY_TIMEOUT 排查手册','出现支付网关超时后的排查步骤',1,'active',$2,now(),$2,now()) returning id,code", [project.id, user.id])];
    await q("insert into project_document_revisions(document_id,revision,title,content,change_summary,created_by,created_at) values($1,1,'ERR_PAY_TIMEOUT 排查手册','出现支付网关超时后的排查步骤','init',$2,now())", [doc.id, user.id]);
    await reconcileProjectMaterialIndexes(db, BigInt(project.id));

    // Non-contiguous Chinese query ("支付幂等重试" is NOT a literal substring of proposalText!)
    const cjkHits = await memory.search({ ...actor, scope: 'project', query: '支付幂等重试' });
    assert.equal(cjkHits[0]?.source, decisionCode);

    // CamelCase / snake_case subtoken & alternates fusion (confirmed decision + original discussion + troubleshooting doc)
    const altHits = await memory.search({
      ...actor, scope: 'project', query: '回调排查', alternates: ['CallbackHandler', 'PAY_TIMEOUT'],
    });
    assert.equal(altHits.length, 3);
    assert.equal(altHits[0]?.source, decisionCode);
    assert.equal(altHits.some(item => item.state === 'documented'), true);

    // 2. De-OpenViking personal brief returns >6 preferences when fitting <= 3200 chars, prioritizing project scope
    await memory.capture({
      ...actor, sessionId: 'prefs', eventId: 'acct-1',
      sourceText: '在所有项目中我习惯先跑类型检查。',
      parts: [{ kind: 'preference', text: '在所有项目中我习惯先跑类型检查。', applicability: 'account' }],
    });
    for (let index = 1; index <= 8; index++) {
      const prefText = `我习惯在本项目步骤${index}保留审计日志。`;
      await memory.capture({
        ...actor, sessionId: 'prefs', eventId: `p-${index}`,
        sourceText: prefText, parts: [{ kind: 'preference', text: prefText }],
      });
    }
    const personalBrief = await memory.brief({ ...actor, scope: 'personal' });
    assert.equal(personalBrief.length, 9, 'all 9 short preferences fit <= 3200 chars without external OpenViking');
    assert.equal(personalBrief[0]?.applicability, 'project', 'project-scoped preferences come before account-wide');
    assert.equal(personalBrief.at(-1)?.applicability, 'account');

    // 3. Revocation anti-resurrection + 30-day review renewal
    const list = await personal.list({ principalCode: user.code, status: 'active' });
    const targetPref = list.items.find(item => item.text === '我习惯在本项目步骤1保留审计日志。');
    assert.ok(targetPref);
    assert.equal(targetPref.reviewNeeded, false);

    // Simulate >30 days elapsed -> reviewNeeded = true, renew clears it
    await db.$client.query("update memory_fragments set last_verified_at = now() - interval '35 days' where code = $1", [targetPref.revisionSource]);
    const staleView = await personal.read({ principalCode: user.code, source: targetPref.source });
    assert.equal(staleView.reviewNeeded, true);
    const renewedView = await personal.renew({ principalCode: user.code, source: targetPref.source, expectedRevision: staleView.revision });
    assert.equal(renewedView.reviewNeeded, false);

    // Capture rejects resurrection by default, and explicit restoration clears the marker.
    await personal.withdraw({ principalCode: user.code, source: targetPref.source, expectedRevision: renewedView.revision, reason: '不再需要' });
    await assert.rejects(
      memory.capture({
        ...actor, sessionId: 'prefs', eventId: 'resurrect-attempt',
        sourceText: '我习惯在本项目步骤1保留审计日志！',
        parts: [{ kind: 'preference', text: '我习惯在本项目步骤1保留审计日志！' }],
      }),
      { code: 'memory_revoked_previously' },
    );
    await personal.edit({
      principalCode: user.code, source: targetPref.source, expectedRevision: renewedView.revision + 1,
      text: '我习惯在本项目步骤1保留审计日志。', reason: '人工恢复',
    });
    const afterRestore = await memory.capture({
      ...actor, sessionId: 'prefs', eventId: 'after-restore',
      sourceText: '我习惯在本项目步骤1保留审计日志。',
      parts: [{ kind: 'preference', text: '我习惯在本项目步骤1保留审计日志。' }],
    });
    assert.equal(afterRestore.items.length, 1);

    // 4. Read-only citation-conserved project digest + automatic invalidation when cited decision is superseded
    const digest = await digests.refresh(actor);
    assert.equal(digest.citedSources.length, 2);
    assert.equal((await digests.readLatest(actor))?.source, digest.source);
    const projectBrief = await memory.brief({ ...actor, scope: 'project' });
    assert.equal(projectBrief[0]?.source, digest.source);
    assert.equal(projectBrief[0]?.sourceKind, 'project_digest');
    assert.equal((await memory.readSources({ ...actor, sources: [digest.source] }))[0]?.source, digest.source);

    // Supersede the cited decision -> stale digest automatically disappears from readLatest / brief / readSources
    const superseded = await createRequirementCollaborationUseCases(db).addTopicEntry({
      ...bound, entryType: 'decision', content: '改为五次退避重试', supersedesEntryCode: decisionCode,
    });
    assert.equal(superseded.ok, true);
    assert.equal(await digests.readLatest(actor), null);
    assert.deepEqual(await memory.readSources({ ...actor, sources: [digest.source] }), []);
  }));
