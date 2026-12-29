#!/usr/bin/env node
// Fake dsh CLI for dsh-scheduler execution-path tests.
//
// The scheduler spawns `node <cli> --profile headless "<prompt>"`. This stub
// lets tests exercise runJob/finish end-to-end without booting a real agent:
//   - default             → exit 0 (succeeded)
//   - prompt has __FAIL__ → stderr + exit 3 (failed)
//   - prompt has __HANG__ → sleep FAKE_HANG_MS (default 3000) then exit 0
//   - prompt has __PUSH__ → simulate `feishu-push.sh --key "$DSH_SCHED_RUN_KEY"`:
//                           write <DSH_SCHED_DELIVERY_STATE_DIR>/<sha256(key)[0:16]>.sent
//                           (the exact contract the real script implements), exit 0
//   - prompt has __NOENV__→ exit 9 unless the run-context env is present, so the
//                           env-injection contract is asserted, not assumed
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const prompt = process.argv[process.argv.length - 1] ?? ''

function fail(msg) {
  process.stderr.write(`${msg}\n`)
  process.exit(3)
}

if (prompt.includes('__ECHO_PROMPT__')) {
  process.stdout.write(`PROMPT=${prompt}\n`)
  process.exit(0)
}

// 预算契约（2026-10-26）：作业要能"按剩余预算分配各步超时"，就必须真的拿到
// 预算（env 给脚本、prompt 占位符给 agent）。这里断言两者都在，而不是假设。
if (prompt.includes('__BUDGET_ENV__')) {
  const missing = ['DSH_SCHED_BUDGET_MS', 'DSH_SCHED_DEADLINE_MS', 'DSH_SCHED_DEADLINE']
    .filter((k) => !process.env[k])
  if (missing.length) {
    process.stderr.write(`missing budget env: ${missing.join(',')}\n`)
    process.exit(9)
  }
  process.exit(0)
}

// 缺凭据失败形态：与真实 harness 的 `MISSING_CREDENTIAL: …`（行首大写码）逐字同构，
// 让"失败归因"和"环境类不重试"能在执行路径上被断言。
if (prompt.includes('__CREDMISS__')) {
  process.stderr.write('MISSING_CREDENTIAL: no API key for provider route "los"\n')
  process.exit(1)
}

if (prompt.includes('__NOENV__')) {
  const missing = ['DSH_SCHED_RUN_KEY', 'DSH_SCHED_JOB_ID', 'DSH_SCHED_DELIVERY_STATE_DIR']
    .filter((k) => !process.env[k])
  if (missing.length) {
    process.stderr.write(`missing run-context env: ${missing.join(',')}\n`)
    process.exit(9)
  }
  process.exit(0)
}

// 子进程环境：宿主凭据形状变量不得隐式透传；普通变量照常继承。
if (prompt.includes('__ENVCHECK__')) {
  if (process.env.CANARY_API_TOKEN) {
    process.stderr.write('host credential leaked into child env: CANARY_API_TOKEN\n')
    process.exit(9)
  }
  if (process.env.FAKE_ALLOWED !== 'ok') {
    process.stderr.write('ordinary env variable was not inherited: FAKE_ALLOWED\n')
    process.exit(9)
  }
  process.exit(0)
}

// 路由凭据环境：该 route 声明的凭据必须显式带回，无关凭据（即使宿主里有）
// 仍不得透传；普通变量与必需的 run-context 也必须在场。
if (prompt.includes('__CREDENV__')) {
  const list = (name) => {
    const m = new RegExp(`__CREDENV_${name}__:([A-Za-z0-9_,]+)`).exec(prompt)
    return m ? m[1].split(',').filter(Boolean) : []
  }
  const expected = list('EXPECT')
  const forbidden = list('FORBID')
  const missing = expected.filter((k) => !process.env[k])
  const leaked = forbidden.filter((k) => process.env[k] !== undefined)
  if (missing.length) {
    process.stderr.write(`route credential env missing: ${missing.join(',')}\n`)
    process.exit(9)
  }
  if (leaked.length) {
    process.stderr.write(`unrelated credential env leaked: ${leaked.join(',')}\n`)
    process.exit(9)
  }
  if (process.env.FAKE_ALLOWED !== 'ok') {
    process.stderr.write('ordinary env variable was not inherited: FAKE_ALLOWED\n')
    process.exit(9)
  }
  if (!process.env.DSH_SCHED_RUN_KEY || !process.env.DSH_SCHED_JOB_ID) {
    process.stderr.write('required DSH_SCHED_* run-context env missing\n')
    process.exit(9)
  }
  process.exit(0)
}

// 回显收到的 prompt：用于断言「spawn 传给 agent 的是替换后的 prompt」。
// 注意这只证明参数到位；真机上 prompt 是 agent 的唯一指令通道（bash 工具不继承
// 进程 env），所以这正是幂等键到达推送点的端到端判据。
if (prompt.includes('__ECHO_PROMPT__')) {
  process.stdout.write(`PROMPT=${prompt}\n`)
  process.exit(0)
}

// 从 prompt 里解析 agent 实际会用的 --key（真机上 bash 工具不继承进程 env，
// prompt 占位符替换是唯一通道 —— fixture 按同语义取值，不用 env 作弊）。
function keyFromPrompt(p) {
  const m = /--key\s+"?([^"\s]+)"?/.exec(p)
  return m?.[1] ?? null
}

if (prompt.includes('__HANG__')) {
  const ms = Number(process.env.FAKE_HANG_MS ?? 3000)
  setTimeout(() => process.exit(0), ms)
} else if (prompt.includes('__FAIL__')) {
  fail('fake failure for test')
} else if (prompt.includes('__PUSH__') || prompt.includes('__SKIP__')) {
  const key = keyFromPrompt(prompt)
  const stateDir = process.env.DSH_SCHED_DELIVERY_STATE_DIR
  if (!key || !stateDir) fail('__PUSH__/__SKIP__ requires a --key in the prompt + DSH_SCHED_DELIVERY_STATE_DIR')
  const hash = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16)
  mkdirSync(stateDir, { recursive: true })
  if (prompt.includes('__SKIP__')) {
    // 模拟 feishu-push.sh --skip：只写"合法静默"标记，不发送。
    writeFileSync(
      join(stateDir, `${hash}.skipped`),
      JSON.stringify({ key, reason: 'fake skip', at: new Date().toISOString() }),
      'utf8',
    )
  } else {
    writeFileSync(
      join(stateDir, `${hash}.sent`),
      JSON.stringify({ key, messageId: 'om_fake_test', sentAt: new Date().toISOString() }),
      'utf8',
    )
  }
  process.exit(0)
} else {
  process.exit(0)
}
