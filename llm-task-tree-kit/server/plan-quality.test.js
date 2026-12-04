import test from 'node:test';
import assert from 'node:assert/strict';
import {auditPlanQuality, describePlanProblems} from './plan-quality.js';

const job = (overrides = {}) => ({
  taskId: 'a', title: '实现', instruction: '实现登录接口并写入 src/auth.js',
  acceptanceCriteria: ['调用 POST /login 返回 200 且写入 src/auth.js'],
  deliverables: [{path: 'src/auth.js', mode: 'update'}], ...overrides
});

test('a concrete job with a path and a testable criterion passes', () => {
  assert.equal(auditPlanQuality([job()]).ok, true);
});

test('a topic-only instruction with no deliverable is rejected', () => {
  const problems = auditPlanQuality([job({instruction: '研究一下现有的鉴权方案', acceptanceCriteria: [], deliverables: []})]).problems;
  assert.equal(problems.length, 1);
  assert.equal(problems[0].code, 'PLAN_TOPIC_NOT_DELIVERABLE');
});

test('a topic-only instruction with a concrete deliverable is allowed', () => {
  const problems = auditPlanQuality([job({instruction: '调研现有鉴权方案并整理成 src/auth-notes.md'})]).problems;
  assert.deepEqual(problems, []);
});

test('restating the objective verbatim is rejected when the plan claims to split', () => {
  const problems = auditPlanQuality([
    job({taskId: 'a', instruction: '让用户能登录'}),
    job({taskId: 'b', deliverables: [{path: 'src/register.js', mode: 'update'}], acceptanceCriteria: ['写入 src/register.js'], instruction: '实现注册接口并写入 src/register.js'})
  ], {objective: '让用户能登录'}).problems;
  assert.ok(problems.some(item => item.code === 'PLAN_RESTATES_OBJECTIVE'));
});

test('a single-job plan may legitimately restate the objective', () => {
  const problems = auditPlanQuality([job({instruction: '让用户能登录', acceptanceCriteria: ['登录后返回 200'], deliverables: [{path: 'src/auth.js', mode: 'update'}]})], {objective: '让用户能登录'}).problems;
  assert.equal(problems.filter(item => item.code === 'PLAN_RESTATES_OBJECTIVE').length, 0);
});

test('a vague deliverable name is rejected even when a criterion exists', () => {
  const problems = auditPlanQuality([job({deliverables: [{path: '报告', mode: 'update'}], acceptanceCriteria: ['完成']})]).problems;
  assert.ok(problems.some(item => item.code === 'PLAN_UNVERIFIABLE_DELIVERABLE'));
});

test('two branches updating the same file are reported but do not block the plan', () => {
  const result = auditPlanQuality([
    job({taskId: 'a'}),
    job({taskId: 'b', instruction: '实现注册接口并写入 src/auth.js'})
  ]);
  const shared = result.problems.filter(item => item.code === 'PLAN_SHARED_DELIVERABLE');
  assert.equal(shared.length, 1);
  assert.equal(shared[0].taskId, 'b');
  assert.equal(shared[0].severity, 'advisory');
  // This project merges branches; overlapping writes are normal, not fatal.
  assert.equal(result.ok, true);
});

test('a declared dependency makes the shared file legitimate', () => {
  const problems = auditPlanQuality([
    job({taskId: 'a'}),
    job({taskId: 'b', instruction: '在 a 的成果上继续写 src/auth.js', dependsOn: ['a']})
  ]).problems;
  assert.equal(problems.filter(item => item.code === 'PLAN_SHARED_DELIVERABLE').length, 0);
});

test('different files in two branches are independent', () => {
  const problems = auditPlanQuality([
    job({taskId: 'a'}),
    job({taskId: 'b', deliverables: [{path: 'src/register.js', mode: 'update'}], acceptanceCriteria: ['写入 src/register.js']})
  ]).problems;
  assert.deepEqual(problems, []);
});

test('present-mode deliverables do not collide with an update', () => {
  const problems = auditPlanQuality([
    job({taskId: 'a'}),
    job({taskId: 'b', deliverables: [{path: 'src/auth.js', mode: 'present'}], acceptanceCriteria: ['src/auth.js 存在']})
  ]).problems;
  assert.equal(problems.filter(item => item.code === 'PLAN_SHARED_DELIVERABLE').length, 0);
});

test('the repair note names only the affected tasks', () => {
  const note = describePlanProblems([{taskId: 'b', code: 'PLAN_TOPIC_NOT_DELIVERABLE', reason: '只是主题'}]);
  assert.match(note, /b/);
  assert.match(note, /只修正下列任务/);
  assert.doesNotMatch(note, /- a（/);
});

test('an empty problem list produces no note', () => {
  assert.equal(describePlanProblems([]), '');
});

// A refusal spends a whole planner turn. One correction is enough: after the
// planner has been told what was wrong, the plan runs with the note attached.
test('a tolerated plan runs with the blocking reason downgraded', () => {
  const jobs = [{taskId: 'a', instruction: '研究一下这个方向', acceptanceCriteria: [], deliverables: []}];
  const strict = auditPlanQuality(jobs, {objective: '目标'});
  assert.equal(strict.ok, false);
  const tolerated = auditPlanQuality(jobs, {objective: '目标', tolerate: true});
  assert.equal(tolerated.ok, true);
  assert.ok(tolerated.problems.every(item => item.severity !== 'blocking'));
  assert.ok(tolerated.problems.some(item => item.tolerated));
  // The reason survives, so the executor and the panel still see it.
  assert.match(describePlanProblems(tolerated.problems), /^$/);
  assert.ok(tolerated.problems.some(item => item.code === 'PLAN_TOPIC_NOT_DELIVERABLE'));
});
