/**
 * 宿主侧自测:计价(人民币 + 美元)与投影折叠语义。
 * 运行:node test/selftest.mjs
 */

import { convoCostProjection as P } from '../lib/index.js'
import { costOf, isPeakAt, peakPhase, beijingDayKey } from '../lib/pricing.js'

let failed = 0
function check(name, actual, expected, tol = 1e-12) {
  const ok = typeof expected === 'number' && typeof actual === 'number'
    ? Math.abs(actual - expected) <= tol
    : Object.is(actual, expected)
  if (!ok) {
    failed += 1
    console.log('  FAIL ' + name + '\n       actual   = ' + JSON.stringify(actual) + '\n       expected = ' + JSON.stringify(expected))
  } else {
    console.log('  ok   ' + name)
  }
}

const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({
  inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
})
const msg = (seq, time, usageObj, model, turn, step) => ({
  type: 'assistant/message', seq, time,
  data: { usage: usageObj, turn, step, header: { config: { model } } },
})
const retry = (seq, time, turn, step) => ({ type: 'llm/retry-started', seq, time, data: { turn, step } })

const init = (inherited = 0) => P.init({ id: 'session-test', config: { model: 'deepseek-flash' } }, inherited)
const fold = (state, events) => events.reduce((s, e) => P.apply(s, e), state)
const view = state => P.wire.view(state)

// 谷时:2026-10-24 是周六(周末全谷价);峰时取周五 10:00 北京
const OFFPEAK = Date.parse('2026-10-24T14:00:00Z')
const PEAK = Date.parse('2026-10-23T02:00:00Z')

// ── 1. 峰谷判定 ─────────────────────────────────────────────────
console.log('\n[1] 峰谷判定(北京 09–12 / 14–18,周末与假日全天谷价)')
check('周五 10:00 北京 = 峰', isPeakAt(Date.parse('2026-10-23T02:00:00Z')), true)
check('周五 13:00 北京 = 谷', isPeakAt(Date.parse('2026-10-23T05:00:00Z')), false)
check('周五 15:00 北京 = 峰', isPeakAt(Date.parse('2026-10-23T07:00:00Z')), true)
check('周六 10:00 北京 = 谷', isPeakAt(Date.parse('2026-10-24T02:00:00Z')), false)
check('周一 09:00 北京 = 峰(起点含)', isPeakAt(Date.parse('2026-10-26T01:00:00Z')), true)
check('周一 12:00 北京 = 谷(终点不含)', isPeakAt(Date.parse('2026-10-26T04:00:00Z')), false)

// ── 2. 两套官方价目表 ───────────────────────────────────────────
console.log('\n[2] 单价(每百万 tokens;人民币表与美元表各自独立)')
const t1 = costOf('deepseek-flash', { input: 1000, output: 1000 }, OFFPEAK)
check('flash 谷 1k+1k → ¥0.005', t1.cny, 0.005)
check('flash 谷 1k+1k → $0.00075', t1.usd, 0.00075)
const t2 = costOf('deepseek-flash', { input: 1_000_000, output: 0 }, PEAK)
check('flash 峰 1M 未命中 → ¥2', t2.cny, 2)
check('flash 峰 1M 未命中 → $0.3', t2.usd, 0.3)
check('flash 谷 1M 缓存命中 → ¥0.02',
  costOf('deepseek-flash', { input: 0, output: 0, cacheRead: 1_000_000 }, OFFPEAK).cny, 0.02)
check('flash 谷 1M 缓存命中 → $0.003',
  costOf('deepseek-flash', { input: 0, output: 0, cacheRead: 1_000_000 }, OFFPEAK).usd, 0.003)
check('pro 谷 1M 未命中 → ¥4.5',
  costOf('deepseek-v4-pro', { input: 1_000_000, output: 0 }, OFFPEAK).cny, 4.5)
check('pro 谷 1M 未命中 → $0.66',
  costOf('deepseek-v4-pro', { input: 1_000_000, output: 0 }, OFFPEAK).usd, 0.66)
check('未知模型不计价', costOf('gpt-6-astra', { input: 1_000_000, output: 0 }, OFFPEAK).priced, false)
check('两套表不是固定汇率(2/0.3 明显≠7.2)', Math.abs(2 / 0.3 - 7.2) > 0.3, true)

// ── 3. 折叠:累加 ───────────────────────────────────────────────
console.log('\n[3] 折叠:累加与「今日」')
const s = fold(init(), [
  msg(1, OFFPEAK, usage(1000, 1000), 'deepseek-flash', 1, 1),
  msg(2, OFFPEAK, usage(1000, 1000), 'deepseek-flash', 1, 2),
])
check('两次累加 totalCny = 0.01', view(s).totalCny, 0.01)
check('两次累加 totalUsd = 0.0015', view(s).totalUsd, 0.0015)
check('今日同额 todayCny = 0.01', view(s).todayCny, 0.01)
check('dayKey 为北京日 2026-10-24', view(s).dayKey, '2026-10-24')
check('调用数 2(读 state,wire 不再暴露)', s.total.calls, 2)
check('sessionId 透传', view(s).sessionId, 'session-test')

// ── 4. 幂等 ────────────────────────────────────────────────────
console.log('\n[4] 幂等:流式中间结果重复回报')
const e1 = msg(5, OFFPEAK, usage(1000, 500), 'deepseek-flash', 2, 1)
const s2 = P.apply(init(), e1)
const s3 = P.apply(s2, e1)
check('重复 apply 返回同一 state 引用', s3, s2)
check('金额没翻倍', view(s3).totalCny, view(s2).totalCny)
const s4 = P.apply(s2, msg(6, OFFPEAK, usage(1000, 1000), 'deepseek-flash', 2, 1))
check('旧值 ¥0.003', view(s2).totalCny, 0.003)
check('新值 ¥0.005(替换)', view(s4).totalCny, 0.005)
check('不是累加值 ¥0.008', view(s4).totalCny !== 0.008, true)

// ── 5. retry ───────────────────────────────────────────────────
console.log('\n[5] retry:新槽位,两次都计费')
const s5 = fold(init(), [
  msg(10, OFFPEAK, usage(1_000_000, 0), 'deepseek-flash', 3, 1),
  retry(11, OFFPEAK, 3, 1),
  msg(12, OFFPEAK, usage(1_000_000, 0), 'deepseek-flash', 3, 1),
])
check('重试后 totalCny = 2', view(s5).totalCny, 2)
check('重试后 totalUsd = 0.3', view(s5).totalUsd, 0.3)

// ── 6. 跨天 ────────────────────────────────────────────────────
console.log('\n[6] 跨天:今日重置、累计不清零')
const s6 = fold(init(), [
  msg(20, PEAK, usage(1_000_000, 0), 'deepseek-flash', 1, 1),
  msg(21, OFFPEAK, usage(1_000_000, 0), 'deepseek-flash', 2, 1),
])
check('累计 = ¥3(峰 2 + 谷 1)', view(s6).totalCny, 3)
check('今日 = ¥1', view(s6).todayCny, 1)
check('dayKey 停在最后计费日', view(s6).dayKey, '2026-10-24')

// ── 7. fork ────────────────────────────────────────────────────
console.log('\n[7] fork 继承前缀不计费')
const s7 = fold(init(3), [
  msg(0, OFFPEAK, usage(1_000_000, 0), 'deepseek-flash', 1, 1),
  msg(1, OFFPEAK, usage(1_000_000, 0), 'deepseek-flash', 1, 2),
  msg(2, OFFPEAK, usage(1_000_000, 0), 'deepseek-flash', 1, 3),
  msg(3, OFFPEAK, usage(1_000_000, 0), 'deepseek-flash', 2, 1),
])
check('只有 seq>=3 计费 → ¥1', view(s7).totalCny, 1)

// ── 8. 相位 ────────────────────────────────────────────────────
console.log('\n[8] 峰谷相位')
const p1 = peakPhase(Date.parse('2026-10-24T12:00:00Z'))
check('周六判周末', p1.weekend, true)
check('周末非峰', p1.inPeak, false)
check('下次切换 = 周一 09:00 北京', p1.nextAtMs === Date.parse('2026-10-26T01:00:00Z'), true)
const p2 = peakPhase(Date.parse('2026-10-23T02:30:00Z'))
check('峰时段 inPeak', p2.inPeak, true)
check('下次切换 = 12:00 北京', p2.nextAtMs === Date.parse('2026-10-23T04:00:00Z'), true)

// ── 9. 模型来源 ─────────────────────────────────────────────────
console.log('\n[9] 模型来自 request/header')
const reqHeader = (seq, time, model) => ({
  type: 'request/header', seq, time, data: { header: { config: { provider: 'deepseek-official', model } } },
})
const bareMsg = (seq, time, u, turn, step) => ({ type: 'assistant/message', seq, time, data: { usage: u, turn, step } })
const s9 = fold(P.init({ id: 'x' }, 0), [
  reqHeader(1, OFFPEAK, 'deepseek-flash'),
  bareMsg(2, OFFPEAK, usage(1_000_000, 0), 1, 1),
])
check('靠 request/header 拿到模型后能计价', view(s9).totalCny, 1)
check('没有未计价调用', view(s9).unpriced, 0)
const s9c = fold(P.init({ id: 'x' }, 0), [bareMsg(1, OFFPEAK, usage(1_000_000, 0), 1, 1)])
check('无模型信息 → 未计价 1', view(s9c).unpriced, 1)
check('无模型信息 → 金额 0', view(s9c).totalCny, 0)

// ── 10. schema ─────────────────────────────────────────────────
console.log('\n[10] 按天明细(供「账单」看一周)')
// 三个不同的北京日,各一笔 1M 未命中(谷价 ¥1 / $0.15)
const d1 = Date.parse('2026-10-22T14:00:00Z') // 北京 10-22 周四 22:00(谷)
const d2 = Date.parse('2026-10-23T14:00:00Z') // 10-23 周五 22:00(谷)
const d3 = Date.parse('2026-10-24T14:00:00Z') // 10-24 周六 22:00(谷)
const sDays = fold(init(), [
  msg(1, d1, usage(1_000_000, 0), 'deepseek-flash', 1, 1),
  msg(2, d2, usage(1_000_000, 0), 'deepseek-flash', 2, 1),
  msg(3, d3, usage(1_000_000, 0), 'deepseek-flash', 3, 1),
])
const vDays = view(sDays)
check('3 天各一条', vDays.days.length, 3)
check('日期升序', JSON.stringify(vDays.days.map(d => d.day)), JSON.stringify(['2026-10-22', '2026-10-23', '2026-10-24']))
check('每天 ¥1', JSON.stringify(vDays.days.map(d => d.cny)), JSON.stringify([1, 1, 1]))
check('每天 $0.15', JSON.stringify(vDays.days.map(d => d.usd)), JSON.stringify([0.15, 0.15, 0.15]))
check('每天 1 次调用', JSON.stringify(vDays.days.map(d => d.calls)), JSON.stringify([1, 1, 1]))
check('今日 = 最后一天', vDays.todayCny, 1)
check('累计 = 三天之和', vDays.totalCny, 3)

// 只有 8 天的余量:连打 10 天,最旧的两天应被裁掉
let sPrune = init()
for (let i = 1; i <= 10; i++) {
  const at = Date.parse('2026-10-' + String(i).padStart(2, '0') + 'T14:00:00Z')
  sPrune = P.apply(sPrune, msg(i, at, usage(1_000_000, 0), 'deepseek-flash', i, 1))
}
const vPrune = view(sPrune)
check('只保留 8 天', vPrune.days.length, 8)
check('保留的是最近 8 天', vPrune.days[0].day, '2026-10-03')
check('最旧的两天被裁掉', vPrune.days.some(d => d.day === '2026-10-01' || d.day === '2026-10-02'), false)
check('累计不受裁剪影响(仍是 10 天)', Math.round(vPrune.totalCny), 10)

// 同一结算槽换到另一天:两天的桶都要动
// 第二次必须有**不同**的用量,否则会被幂等规则短路(那才是正确行为)。
const sMove = fold(init(), [
  msg(1, d2, usage(1_000_000, 0), 'deepseek-flash', 1, 1),
  msg(2, d3, usage(1_000_000, 1000), 'deepseek-flash', 1, 1),
])
const vMove = view(sMove)
const dayOf = (v, key) => v.days.find(d => d.day === key)
check('前一天被扣回 0', dayOf(vMove, '2026-10-23').cny, 0)
check('前一天调用数也扣回 0', dayOf(vMove, '2026-10-23').calls, 0)
check('后一天拿到新值 ¥1.004', dayOf(vMove, '2026-10-24').cny, 1.004)
check('后一天调用数 1', dayOf(vMove, '2026-10-24').calls, 1)
check('累计 = 1.004', vMove.totalCny, 1.004)

// 旧 checkpoint 兼容:DSH 不允许在已有会话上改 stateVersion,所以 v3 状态只有 today 没有 days。
// 读到这种状态时要把它折进 days[dayKey],否则历史金额会在升级后消失。
const { days: _dropDays, ...legacyBase } = init()
const legacy = {
  ...legacyBase,
  dayKey: '2026-10-23',
  today: { cny: 2.5, usd: 0.375, calls: 5 },
  total: { cny: 2.5, usd: 0.375, calls: 5 },
}
check('旧状态能通过 schema', P.stateSchema.safeParse(legacy).success, true)
const sLegacy = P.apply(legacy, msg(9, d3, usage(1_000_000, 0), 'deepseek-flash', 9, 1))
const vLegacy = view(sLegacy)
check('旧 today 折进按天表', dayOf(vLegacy, '2026-10-23').cny, 2.5)
check('新的一天照常累计', dayOf(vLegacy, '2026-10-24').cny, 1)
check('累计 = 旧值 + 新值', vLegacy.totalCny, 3.5)

console.log('\n[11] 网页搜索按次计费(官方 2026-11-01 起)')
const webCall = (seq, time, callId, name = 'web_search', args = '{}') => ({
  type: 'tool/call', seq, time, data: { turn: 1, step: 1, callId, name, arguments: args },
})
const webResult = (seq, time, callId, failed = false) => ({
  type: 'tool/result', seq, time,
  data: {
    turn: 1, step: 1,
    message: { role: 'tool', toolCallId: callId, isError: failed, content: [] },
    ...(failed ? { error: { name: 'WebError', code: 'WEB_BLOCKED_URL' } } : {}),
  },
})
// 官方边界:北京时间 2026-11-01 00:00
const BEFORE = Date.parse('2026-10-31T23:59:00+08:00')
const AFTER = Date.parse('2026-11-01T00:01:00+08:00')
const FEE_CNY = 0.005
const FEE_USD = 0.00075

// 生效前:免费
const sBefore = fold(init(), [webCall(1, BEFORE, 'c1'), webResult(2, BEFORE, 'c1')])
check('生效前不收费(total)', view(sBefore).totalCny, 0)
check('生效前不计次数', view(sBefore).web.calls, 0)
check('挂起项已清掉', Object.keys(sBefore.pendingWeb).length, 0)

// 生效后:收费
const sAfter = fold(init(), [webCall(1, AFTER, 'c2'), webResult(2, AFTER, 'c2')])
check('生效后收 ¥0.005', view(sAfter).totalCny, FEE_CNY)
check('生效后收 $0.00075', view(sAfter).totalUsd, FEE_USD)
check('记 1 次', view(sAfter).web.calls, 1)
check('web 金额同步', view(sAfter).web.cny, FEE_CNY)
check('网页请求不计入模型调用数', sAfter.total.calls, 0)

// 失败不收费
const sFail = fold(init(), [webCall(1, AFTER, 'c3'), webResult(2, AFTER, 'c3', true)])
check('失败不收费', view(sFail).totalCny, 0)
check('失败不计次数', view(sFail).web.calls, 0)
check('失败也清挂起', Object.keys(sFail.pendingWeb).length, 0)

// 只有 call 没有 result:不收费
const sNoResult = fold(init(), [webCall(1, AFTER, 'c4')])
check('没有结果不收费', view(sNoResult).totalCny, 0)
check('挂起中留 1 条', Object.keys(sNoResult.pendingWeb).length, 1)

// 同一个 result 重复上报:只收一次
const sDup = fold(init(), [
  webCall(1, AFTER, 'c5'), webResult(2, AFTER, 'c5'), webResult(3, AFTER, 'c5'),
])
check('重复 result 只收一次', view(sDup).totalCny, FEE_CNY)
check('次数仍是 1', view(sDup).web.calls, 1)

// web_fetch 不计(由本机 HTTP 实现,官方不收 Fetch 费)
const sFetch = fold(init(), [webCall(1, AFTER, 'c6', 'web_fetch'), webResult(2, AFTER, 'c6')])
check('web_fetch 不收费', view(sFetch).totalCny, 0)

// 一次调用带多个不同查询 → 每个查询各算一次搜索请求
const q3 = JSON.stringify({ queries: ['a', 'b', 'c'] })
const sMulti = fold(init(), [webCall(1, AFTER, 'c9', 'web_search', q3), webResult(2, AFTER, 'c9')])
check('3 个查询 → 3 次请求的费用', view(sMulti).totalCny, FEE_CNY * 3)
check('web.calls 记 3 次', view(sMulti).web.calls, 3)
check('美元同步 ×3', view(sMulti).totalUsd, FEE_USD * 3)

// 完全相同的查询只执行一次 → 去重
const qDup = JSON.stringify({ queries: ['x', 'x', ' y ', 'y'] })
const sDedup = fold(init(), [webCall(1, AFTER, 'c10', 'web_search', qDup), webResult(2, AFTER, 'c10')])
check('重复查询去重后按 2 次计', view(sDedup).web.calls, 2)
check('去重后费用 = 2 次', view(sDedup).totalCny, FEE_CNY * 2)

// 参数异常/缺失 → 保守按 1 次
for (const [label, args] of [['空对象', '{}'], ['非法 JSON', 'not json'], ['空数组', '{"queries":[]}'], ['非字符串', '{"queries":[1,2]}'], ['undefined', undefined]]) {
  const s = fold(init(), [webCall(1, AFTER, 'c11', 'web_search', args), webResult(2, AFTER, 'c11')])
  check('参数' + label + ' → 按 1 次计', view(s).web.calls, 1)
}

// 旧格式挂起值(纯数字)仍按 1 次算
const legacyPending = { ...init(), pendingWeb: { c12: AFTER } }
const sLegacyPending = P.apply(legacyPending, webResult(2, AFTER, 'c12'))
check('旧格式挂起值 → 1 次', view(sLegacyPending).web.calls, 1)
check('旧格式挂起值 → 1 次费用', view(sLegacyPending).totalCny, FEE_CNY)

// 费用记在**调用发起**那天:11-01 23:59 发起、次日 00:01 才出结果
const CROSS_CALL = Date.parse('2026-11-01T23:59:00+08:00')
const CROSS_RESULT = Date.parse('2026-11-02T00:01:00+08:00')
const sCross = fold(init(), [
  webCall(1, CROSS_CALL, 'c7'),
  webResult(2, CROSS_RESULT, 'c7'),
])
check('跨零点:归到发起日(11-01)', dayOf(view(sCross), '2026-11-01')?.cny, FEE_CNY)
check('跨零点:不落在结果日(11-02)', dayOf(view(sCross), '2026-11-02'), undefined)

// 与模型费共存
const sMixed = fold(init(), [
  msg(1, AFTER, usage(1_000_000, 0), 'deepseek-flash', 1, 1),
  webCall(2, AFTER, 'c8'),
  webResult(3, AFTER, 'c8'),
])
check('模型费 + 网页费 合计', view(sMixed).totalCny, 1 + FEE_CNY)
check('其中网页部分单独可读', view(sMixed).web.cny, FEE_CNY)

console.log('\n[12] 搜索轮次自身的 token 费')
// 这类请求日志里没有 usage,只能估:输入从请求体算,输出按固定 80 tokens。
// 最小请求体:{"messages":[{"role":"user","content":"aaaa"}]} = 48 个 ASCII 字符 → 48/4 = 12 tokens
// 谷价 flash:12×1/M + 80×4/M = 0.000012 + 0.00032 = 0.000332
const searchRound = (seq, time, body) => ({ type: 'web/deepseek-search-llm-request', seq, time, data: { body } })
const tinyBody = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'aaaa' }] }
const OFF_R = Date.parse('2026-11-05T20:00:00+08:00')   // 周四 20:00 谷
const PEAK_R = Date.parse('2026-11-05T10:00:00+08:00')  // 周四 10:00 峰
const round9 = v => Math.round(v * 1e9) / 1e9

const sOff = fold(init(), [searchRound(1, OFF_R, tinyBody)])
check('谷价轮次 = ¥0.000332', round9(view(sOff).totalCny), 0.000332)
check('计入 web 桶', round9(view(sOff).web.cny), 0.000332)
check('不是一次模型调用(calls 不变)', sOff.total.calls, 0)
check('计入当天按天表', round9(dayOf(view(sOff), '2026-11-05').cny), 0.000332)

const sPeak = fold(init(), [searchRound(1, PEAK_R, tinyBody)])
check('峰价正好是谷价 2 倍', round9(view(sPeak).totalCny), 0.000664)

// token 费从第一笔调用就存在(与搜索按次费的 11-01 生效边界无关)
const sOld = fold(init(), [searchRound(1, Date.parse('2026-10-20T20:00:00+08:00'), tinyBody)])
check('11-01 之前的轮次 token 仍计费', round9(view(sOld).totalCny), 0.000332)

// 模型:body.model 优先,缺失时回退 state.model
const sNoModel = fold(init(), [
  { type: 'request/header', seq: 1, time: OFF_R, data: { header: { config: { model: 'deepseek-v4-pro' } } } },
  searchRound(2, OFF_R, { messages: tinyBody.messages }),
])
check('缺 body.model 时用 state.model(pro 谷价)', round9(view(sNoModel).totalCny), round9((12 * 4.5 + 80 * 13.5) / 1e6))

// body.model 不认识时回退到 state.model —— 不能静默算成 0
const sFallback = fold(init(), [
  { type: 'request/header', seq: 1, time: OFF_R, data: { header: { config: { model: 'deepseek-v4-pro' } } } },
  searchRound(2, OFF_R, { model: 'brand-new-model-2099', messages: tinyBody.messages }),
])
check('未知 body.model → 回退 state.model(pro)', round9(view(sFallback).totalCny), round9((12 * 4.5 + 80 * 13.5) / 1e6))

// body.model 认识时优先用它,不被 state.model 覆盖
const sBodyWins = fold(init(), [
  { type: 'request/header', seq: 1, time: OFF_R, data: { header: { config: { model: 'deepseek-v4-pro' } } } },
  searchRound(2, OFF_R, { model: 'deepseek-flash', messages: tinyBody.messages }),
])
check('body.model 优先(flash 价)', round9(view(sBodyWins).totalCny), 0.000332)
// 未知模型 + 无 state.model → 不计价,也不炸
const sUnknown = fold({ ...init(), model: '' }, [searchRound(1, OFF_R, { messages: tinyBody.messages })])
check('模型未知 → 不计费', view(sUnknown).totalCny, 0)

// fork 继承前缀里的轮次不计
const sFork = fold({ ...init(), inherited: 10 }, [searchRound(1, OFF_R, tinyBody), searchRound(20, OFF_R, tinyBody)])
check('继承前缀跳过,只算 seq≥10 的那一轮', round9(view(sFork).totalCny), 0.000332)

// 重放幂等:同样的日志折叠两次,结果一致
const sReplay1 = fold(init(), [searchRound(1, OFF_R, tinyBody), searchRound(2, OFF_R, tinyBody)])
const sReplay2 = fold(init(), [searchRound(1, OFF_R, tinyBody), searchRound(2, OFF_R, tinyBody)])
check('两轮 = 2× 单轮', round9(view(sReplay1).totalCny), 0.000664)
check('重放结果一致', view(sReplay1).totalCny, view(sReplay2).totalCny)

console.log('\n[13] schema 校验')
check('state 通过', P.stateSchema.safeParse(s6).success, true)
check('view 通过', P.wire.viewSchema.safeParse(view(s6)).success, true)
check('北京日界', beijingDayKey(Date.parse('2026-10-24T15:59:59Z')), '2026-10-24')
// 必须是 3:DSH 的 restore() 在「行版本不匹配且 baseSeq > 0」时直接抛错,
// 已有会话不能靠 bump stateVersion 来迁移,只能让 schema 向后兼容。
check('stateVersion = 3(不能 bump,见 daysOf 注释)', P.stateVersion, 3)
// 客户端做团队汇总要靠会话列表的 summary 投影带本投影值;显式声明防宿主改默认值。
check('wire.summary = true(客户端团队汇总依赖)', P.wire.summary, true)

console.log('\n' + (failed === 0 ? '全部通过' : failed + ' 项失败'))
process.exit(failed === 0 ? 0 : 1)
