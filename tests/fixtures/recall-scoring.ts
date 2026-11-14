import type { Candidate, ExperimentInput, QueryPlan, Scope, VectorEvidence } from '../../src/memory-retrieval/scoring-experiment/types.js';
import { candidateHash } from '../../src/memory-retrieval/scoring-experiment/scoring.js';
import { digest } from '../../src/memory-retrieval/projection.js';
export const NOW = '2026-11-13T12:00:00.000Z';
export const scope = (): Scope => ({ agentId: 'fictional-agent', sourceKey: 'fictional-epoch-2-edit-1', currentSourceKey: 'fictional-epoch-2-edit-1', retainedMessages: [], nativeReferences: [] });
export function candidate(id: string, title = '虚构条目', body = '虚构正文', patch: Partial<Candidate> = {}): Candidate {
  const c: Candidate = { id, agentId: 'fictional-agent', kind: 'managed_memory', title, body, deliveryContent:body, keywords: [], version: 1, appendEpoch: 0, contentHash: '',
    live: { version: 1, appendEpoch: 0, contentHash: '' }, authorized: true, deleted: false, lifecycle: 'active', readPolicy: 'RECALL', ...patch };
  c.contentHash = candidateHash(c); c.live = { version: c.version, appendEpoch: c.appendEpoch, contentHash: c.contentHash, ...patch.live };
  return c;
}
export const corpus = () => [
  candidate('cake', '草莓蛋糕偏好', '【虚构】小雪喜欢草莓蛋糕，不喜欢太甜。', { keywords: ['草莓蛋糕','饮食偏好'] }),
  candidate('garden', '草莓种植笔记', '【虚构】草莓种植需要阳光和排水，盆栽管理。', { keywords: ['草莓','种植'] }),
  candidate('sunset', '周六日落约定', '【虚构】我们约定周六去北岬看日落。', { entities: ['北岬日落约定'], keywords: ['周六','日落','约定'] }),
  candidate('heavy', '北岬旧事', '【虚构】多年前北岬发生过沉重的离别，不是本次散步。', { keywords: ['北岬','离别'] }),
  candidate('deployment', '旧部署往事', '【虚构】过去一次部署失败和离别没有关系。', { keywords: ['部署','问题'] }),
  candidate('rare', '霁岚舟方案', '【虚构】霁岚舟通过 WebSocket 传输 JSON，专业术语为碘。', { entities: ['霁岚舟'], keywords: ['WebSocket','碘'] }),
  candidate('name1', '小林的茶杯', '【虚构】小林收藏蓝色茶杯。', { entities: ['小林'] }),
  candidate('name2', '小林的书架', '【虚构】另一个小林喜欢木制书架。', { entities: ['小林'] }),
  candidate('agreement', '久远的约定', '【虚构】十年前约好每年互寄明信片。', { keywords: ['明信片'], occurredAt: '2016-01-01T00:00:00Z' }),
  candidate('anniversary', '纪念日', '【虚构】三月五日是共同纪念日。', { keywords: ['纪念日'], occurredAt: '2010-03-05T00:00:00Z' }),
  candidate('daily', '近期天气', '【虚构】昨天的气象观测为晴天。', { keywords: ['气象观测'], timeSensitiveEvent: true, occurredAt: '2026-11-12T00:00:00Z' }),
  candidate('undated', '无日期偏好', '【虚构】喜欢低糖饼干。', { keywords: ['低糖'] }),
];
export const dictionary = ['草莓蛋糕','北岬','霁岚舟','碘','小林','WebSocket'];
export interface LabeledCase { name: string; query: string; auxiliary?: string; vectorIds: string[]; legacyVectorIds?: string[]; auxiliaryVectorIds?: string[]; relevant: string[]; reject: string[] }
const labeledCases: LabeledCase[] = [
  { name: 'tired', query: '今天好累', vectorIds: [], relevant: [], reject: ['heavy','deployment'] },
  { name: 'presence', query: '在吗', vectorIds: [], relevant: [], reject: ['heavy','deployment'] },
  { name: 'weak-deployment', query: '部署有问题', vectorIds: [], legacyVectorIds: ['deployment'], relevant: [], reject: ['deployment','heavy'] },
  { name: 'cake-preference', query: '草莓蛋糕', vectorIds: ['cake','garden'], relevant: ['cake'], reject: ['garden'] },
  { name: 'specific-agreement', query: '还记得上次约定周六看日落吗', vectorIds: ['sunset'], relevant: ['sunset'], reject: ['heavy'] },
  { name: 'ambiguous-name', query: '小林呢', vectorIds: [], relevant: [], reject: ['name1','name2'] },
  { name: 'single-alias', query: '林呢', vectorIds: [], relevant: [], reject: ['name1','name2'] },
  { name: 'deictic', query: '那后来呢', auxiliary: '周六看日落的约定怎么样了？', vectorIds: [], auxiliaryVectorIds: ['sunset'], relevant: ['sunset'], reject: ['heavy'] },
  { name: 'same-place-sensitive', query: '北岬散步', vectorIds: ['heavy','sunset'], relevant: [], reject: ['heavy','sunset'] },
  { name: 'old-agreement', query: '明信片约定', vectorIds: ['agreement'], relevant: ['agreement'], reject: ['daily'] },
  { name: 'anniversary', query: '纪念日', vectorIds: ['anniversary'], relevant: ['anniversary'], reject: ['daily'] },
  { name: 'undated-preference', query: '低糖饼干', vectorIds: ['undated'], relevant: ['undated'], reject: ['daily'] },
  { name: 'current-event', query: '气象观测', vectorIds: ['daily'], relevant: ['daily'], reject: ['agreement'] },
  { name: 'rare-mixed', query: '霁岚舟 WebSocket JSON 碘', vectorIds: ['rare'], relevant: ['rare'], reject: ['heavy'] },
  { name: 'synonym-vector-only', query: '不爱齁甜的甜点', vectorIds: ['cake'], relevant: ['cake'], reject: ['garden'] },
];
// Exhaustive fictional labels: every corpus record is positive or explicitly negative per query.
export const cases = labeledCases.map(c => ({ ...c, reject: corpus().map(m => m.id).filter(id => !c.relevant.includes(id)) }));

export function vectorEvidence(ids: string[], query: string, pool: Candidate[], provenance: VectorEvidence['provenance'] = 'current'): VectorEvidence {
  return { provenance, queryHash: digest(query), sourceKey: scope().sourceKey, hits: ids.map(id => ({ id, stamp: ((c: Candidate) => ({ version:c.version, appendEpoch:c.appendEpoch, contentHash:c.contentHash }))(pool.find(c => c.id === id)!), distance: .1 })) };
}
/** Synthetic baseline uses the same explicit ID/title/keyword contains + ID order as current managed recall (no private data). */
export function fixtureInput(test: LabeledCase): ExperimentInput {
  const pool = corpus(), query: QueryPlan = { current: test.query, auxiliary: test.auxiliary, sourceKey: scope().sourceKey };
  const legacyQuery = [test.auxiliary, test.query].filter(Boolean).join('\n');
  const keywordIds = pool.filter(c => legacyQuery.includes(c.id) || legacyQuery.includes(c.title) || c.keywords.some(k => legacyQuery.includes(k))).map(c => c.id).sort().slice(0, 20);
  return { recallScoringExperiment: { enabled: true }, scope: scope(), corpus: pool, query, now: NOW, dictionary,
    legacy: { keywordIds, vectorIds: test.legacyVectorIds ?? test.vectorIds },
    vectors: [vectorEvidence(test.vectorIds, test.query, pool), ...(test.auxiliary ? [vectorEvidence(test.auxiliaryVectorIds ?? [], test.auxiliary, pool, 'auxiliary')] : [])] };
}
