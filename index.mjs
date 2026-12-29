/**
 * dsh-scheduler — host half.
 *
 * Durable scheduled tasks for DSH: cron / interval / once triggers persisted
 * under ~/.dsh/storages/dsh-scheduler, executed as one-shot headless agent
 * processes (`dsh --profile headless "<prompt>"`, cwd = job workspace), with
 * a run ledger and a same-origin REST API consumed by the client-half
 * management tab.
 *
 * Endpoints (prefix /scheduler):
 *   GET    /scheduler/status
 *   GET    /scheduler/jobs
 *   POST   /scheduler/jobs
 *   GET    /scheduler/jobs/:id
 *   PATCH  /scheduler/jobs/:id
 *   DELETE /scheduler/jobs/:id
 *   POST   /scheduler/jobs/:id/trigger
 *   POST   /scheduler/jobs/:id/pause | /resume
 *   GET    /scheduler/jobs/:id/runs?limit=50
 *   GET    /scheduler/preview?kind=cron&expression=...&timezone=...&n=5
 */

import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Store, newId, nowIso } from './lib/store.mjs'
import { parseCron, nextCronAfter, cronOccurrences, parseInterval, CronParseError } from './lib/cron-next.mjs'
import { renderModelOverridePatch } from './lib/model-override.mjs'
import { computeProgress, dateVars } from './lib/progress-hash.mjs'
import { countsOf, healthOf } from './lib/job-health.mjs'
import {
  classifyFailure, isEnvironmentFailure, describeFailureKind, missingCredential,
  credentialEnvFor, FAILURE_KINDS,
} from './lib/failure-class.mjs'
import {
  channelRegistryPath, readChannelRegistry, requiredChannelsFor, evaluateChannelGate,
} from './lib/channel-gate.mjs'

/**
 * 子进程基础环境：**按名称过滤**（不是全量白名单）——不把宿主里名字含
 * KEY/PASSWORD/SECRET/TOKEN 的变量和所有 `DSH_*` 隐式带给子进程，其余普通
 * 变量（PATH/HOME/代理等）默认继承。需要某个 `DSH_*` 的调用点必须显式加入
 * （例如 `DSH_HOME`、`DSH_ENV_FILE`）；选定 route 声明的凭据变量由
 * `headlessEnvFor()` 显式加回 headless 环境，不在这里按名字猜。
 */
const SENSITIVE_CHILD_ENV = /KEY|PASSWORD|SECRET|TOKEN/i

function childBaseEnv(parent = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue
    if (SENSITIVE_CHILD_ENV.test(key)) continue
    if (key.startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}

/**
 * headless 子进程的完整环境：名称过滤后的最小基础环境 + 选定 route 声明的
 * 凭据变量（显式白名单，只取该 route 真正需要的那些）。
 *
 * **预检与 spawn 必须共用这一份结果**：`missingCredential(runModel, headlessEnv)`
 * 检查的就是将要传给 spawn 的同一个对象，因此不会再出现"宿主有凭据 ⇒ 预检
 * 通过，但子进程拿不到"的分叉。assert 与告警脚本不使用本函数 —— 它们保持
 * 最小环境（路线凭据只给真正需要它的 headless 进程）。
 */
function headlessEnvFor(runModel, baseEnv, parent = process.env) {
  return { ...baseEnv, ...credentialEnvFor(runModel, parent) }
}

/** 插件版本（/plugins/<id>/status 约定用；读 package.json，失败返回 null）。 */
function pluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? null
  } catch {
    return null
  }
}

/**
 * **进程启动时**加载到的版本 —— 与 `pluginVersion()` 是两件事，必须分开报。
 *
 * 为什么（2026-10-28 实测的假绿）：`pluginVersion()` 每次调用都从磁盘读 package.json，
 * 而插件目录是 `link:` 到工作树的符号链接 ⇒ 改完代码、还没重启宿主时它**立刻**就返回
 * 新版本号。于是"status 里 version=0.5.6"被当成"新代码在跑"，而实际上进程加载的是
 * 07:32 那份 index.mjs（`maxRunsPerDay` 全被静默丢弃）。
 *
 * 判据：**磁盘版本 ≠ 运行中的代码**。`version` = 磁盘（可用于发现"有更新待重启"），
 * `loadedVersion` = 本次进程真的加载的那份（可用于判断某个修复是否生效）。
 * 两者不等 ⇒ 有一次待生效的重启。
 */
const LOADED_VERSION = pluginVersion()

export const name = 'dsh-scheduler'
export const inject = ['webServer', 'agents']

/**
 * 交付目录里**别的写者**产出的 key 前缀（默认白名单）。
 *
 * 单一真源：`Config.externalDeliveryPrefixes` 的默认值与 `resolveConfig()` 的回落
 * 都引用它，避免"默认值"和"运行时值"两处各写一份而漂移。
 *
 * 为什么需要（2026-10-28 实测，7 天 8 次失败里 6 次是它）：
 *   - `~/.dsh/scripts/health-alerts.sh` → `health-alerts-<YYYYMMDD-HH>`（launchd 每天 09:05）
 *   - `dsfolder/scripts/los-task-attention.mjs` → `los-task-digest:<YYYY-MM-DD>`
 * 两者都写同一个 deliveryStateDir，于是它们的**合法**写入会被调度作业的
 * 越界检测判成 stray（10-28 09:12/09:13 双红于 `health-alerts-20261028-09`、
 * 10-23 双红于 `los-task-digest:2026-10-23`）。
 *
 * 判据边界：前缀白名单只豁免**别的写者**的键；本次运行自己被注入的 deliveryKey
 * 仍必须出现（主判据不变），同族里 agent 自造的其它键仍然算越界。
 *
 * 视为只读常量：不要在运行时 push/splice 它。
 */
export const DEFAULT_EXTERNAL_DELIVERY_PREFIXES = [
  'health-alerts-',
  'los-task-digest:',
  // 2026-12-15 体检 §2：delivery_stray 仍是 los 日报/feed 的失败模式之一。
  // 近 30 天 8 次里有 4 次不是 agent 自造，而是**别的写者**在本次 run 期间
  // 往同一个 .feishu-push 目录写了自己的键：
  //   los-memory-dw-observe-*   （11-23 los 日报）
  //   memory-inject-observe-*   （12-04 los 日报）
  //   memory-console-*          （11-23 feed）
  //   los-task:<id>:<status>:*  （11-22 需求入口周报）
  // 这批默认值 = 近 30 天 .feishu-push 台账里、**不属于任何调度作业交付键族**
  // 的高频键前缀（实测：`ls ~/.dsh/scheduler-reports/.feishu-push`）。
  // 只豁免这些「别的写者」的家族；本次注入的 deliveryKey 仍必须出现，
  // 同族里 agent 自造的键（如 feed-digest-20261205-0837）仍然算越界。
  'los-task:',
  'los-memory-dw-observe-',
  'memory-inject-observe-',
  'memory-console-',
  'wechatdp-retention:',
  'wechatdp-observe:',
  'nightly-pending-',
  'disk-guard-',
  'fleet-recovered-',
  'fleet-fail-',
  'probe-watch-delivery-',
  'probe-watch-alive-',
  'free-model-watch:',
  'delivery-audit-',
  'lot2-metrics-',
  'snell-probe-',
  'dsh-boot-drift-',
  'dsh-watchdog-',
  'plugin-log-freshness-',
  'autodispatch-upgrade-',
  'kc-check-',
]

// schemastery `.default()` stores the argument AS-IS (a literal): a factory
// function would fail Cordis string validation and take down the whole web
// plugin tree. Following the harness convention (settings-file: "defaulting
// happens here, never inline"): string fields stay default-less in the schema
// and env-derived values are resolved at runtime in resolveConfig(); number
// fields may carry literal defaults (retry-policy precedent).
export const Config = Schema.object({
  /** Storage root for jobs.json / runs.jsonl / lock (optional; resolved at runtime). */
  dataDir: Schema.string(),
  /** Harness root: dsh CLI entry lives here (optional; auto-discovered at runtime). */
  harnessDir: Schema.string(),
  /** Default workspace (cwd) for jobs that do not pin one (optional). */
  defaultWorkspace: Schema.string(),
  /** Per-run timeout before the headless process is killed (SIGTERM). */
  timeoutMs: Schema.number().min(10_000).default(30 * 60_000),
  /** Grace between SIGTERM and SIGKILL when a headless run does not exit. */
  killGraceMs: Schema.number().min(1_000).max(120_000).default(10_000),
  /** Max concurrent headless runs. */
  maxConcurrent: Schema.number().min(1).max(8).default(2),
  /** Periodic tick interval (drift/overdue catch-up). */
  tickMs: Schema.number().min(5_000).default(60_000),
  /** Auto-pause a job after this many consecutive failures (circuit breaker). */
  maxConsecutiveFailures: Schema.number().min(1).max(100).default(5),
  /**
   * Push a Feishu alert (via ~/.dsh/scripts/feishu-push.sh) once a job's
   * consecutive failures reach this threshold (0 disables). Fires once per
   * failure streak: the job's alertedFailures field records the level already
   * alerted, and a successful run resets it, so the next streak alerts again.
   */
  alertOnConsecutiveFailures: Schema.number().min(0).max(100).default(2),
  /** Total run attempts per logical trigger (1 = no retry). Jobs may override. */
  maxAttempts: Schema.number().min(1).max(10).default(3),
  /** Delay before a retry attempt after a transient failure (jobs may override). */
  retryDelayMs: Schema.number().min(5_000).max(30 * 60_000).default(60_000),
  /** Global catch-up policy ('run_once' fires a missed occurrence once; 'skip' drops it). */
  catchUpPolicy: Schema.string(),
  /**
   * Max ledger lines kept inline in runs.jsonl. Older lines are archived into
   * archive/runs-<YYYY-MM>.jsonl (never dropped). 2026-09-12 audit: the earlier
   * hard-coded 500 discarded ~90% of history whenever rotation ran.
   */
  maxRuns: Schema.number().min(100).default(5000),
  /** Per-run timeout for a job's assertCmd (its own mechanical acceptance test). */
  assertTimeoutMs: Schema.number().min(1_000).max(10 * 60_000).default(60_000),
  /**
   * 投递状态目录：与 ~/.dsh/scripts/feishu-push.sh 的 --key 状态目录同源
   * （脚本默认 $DSH_HOME/scheduler-reports/.feishu-push-dsh）。scheduler 从这里**派生**交付事实
   * （`<sha256(key) 前16位>.sent`），把「这次触发到底推了几条」变成台账里可查的
   * 事件，而不是只验「报告文件存在」（2026-10-03 重复推送复盘：7 起重复全在
   * assert 的盲区里）。
   *
   * 2026-12-30 起该目录是 scheduler 的**专属目录**：非 DSH 写者迁移到
   * ~/.dsh/storages/feishu-push-writers/<writer>，旧共享目录
   * ~/.dsh/scheduler-reports/.feishu-push 冻结保留观察，不再参与越界扫描。
   */
  deliveryStateDir: Schema.string(),
  /**
   * 交付目录里**不属于本调度器**的写者所产出的 key 前缀白名单。
   *
   * 为什么需要（2026-10-28 实测踩到，7 天 8 次失败里 6 次是它）：投递越界检测
   * 只看「本次 run 期间目录里出现了别的 key」。原来的豁免集**只来自其他调度作业**
   * 的交付键模板，但同一个 deliveryStateDir 还被外部 launchd 脚本写入：
   *   - `~/.dsh/scripts/health-alerts.sh:445` → `health-alerts-<YYYYMMDD-HH>`（每天 09:05）
   *   - `scripts/los-task-attention.mjs:124`  → `los-task-digest:<YYYY-MM-DD>`
   * 于是**两个调度作业同时被别人的合法写入判红**（10-28 09:12/09:13 双红于
   * `health-alerts-20261028-09`；10-23 双红于 `los-task-digest:2026-10-23`）。
   *
   * 判据边界：这些前缀只豁免**别的写者的合法键**；同一前缀族里 agent 自造的键
   * （如作业用 `health-alerts-` 前缀自己发一条）仍然算越界 —— 白名单只做前缀匹配，
   * 不改变「本次交付键必须是被注入的那一个」这条主判据。
   */
  externalDeliveryPrefixes: Schema.array(Schema.string()).default(DEFAULT_EXTERNAL_DELIVERY_PREFIXES),
  /** Max lateness for 'skip' catch-up; 0 = unlimited (never skip). */
  maxLatenessMs: Schema.number().min(0).default(15 * 60_000),
  /**
   * Global dispatch jitter: a scheduled job fires after a random delay in
   * [0, dispatchJitterMaxMs] past its cron instant. Spreads headless runs so
   * jobs do not all fire on the exact minute (and do not collide with
   * external :00/:30 schedulers). 0 disables; per-job override via
   * trigger.jitterMaxMs.
   */
  dispatchJitterMaxMs: Schema.number().min(0).max(30 * 60_000).default(3 * 60_000),
}).description('dsh-scheduler: DSH 定时任务（cron/interval/once + headless 执行 + 台账）')

/** Resolve runtime config: explicit values win, env falls back, then defaults. */
export function resolveConfig(config) {
  const dshHome = process.env.DSH_HOME ?? `${homedir()}/.dsh`
  return {
    dataDir: config.dataDir ?? `${dshHome}/storages/dsh-scheduler`,
    // harnessDir is optional: resolveCliEntry() auto-discovers the dsh CLI
    // (explicit config/env → ~/.dsh/source/current → profile install → error).
    harnessDir: config.harnessDir ?? process.env.DSH_HARNESS_DIR,
    defaultWorkspace: config.defaultWorkspace ?? process.env.DSH_SCHEDULER_WORKSPACE ?? homedir(),
    timeoutMs: config.timeoutMs ?? 30 * 60_000,
    killGraceMs: config.killGraceMs ?? 10_000,
    maxConcurrent: config.maxConcurrent ?? 2,
    tickMs: config.tickMs ?? 60_000,
    maxConsecutiveFailures: config.maxConsecutiveFailures ?? 5,
    alertOnConsecutiveFailures: config.alertOnConsecutiveFailures ?? 2,
    maxAttempts: config.maxAttempts ?? 3,
    retryDelayMs: config.retryDelayMs ?? 60_000,
    catchUpPolicy: config.catchUpPolicy === 'skip' ? 'skip' : 'run_once',
    maxLatenessMs: config.maxLatenessMs ?? 15 * 60_000,
    dispatchJitterMaxMs: config.dispatchJitterMaxMs ?? 3 * 60_000,
    maxRuns: config.maxRuns ?? 5000,
    assertTimeoutMs: config.assertTimeoutMs ?? 60_000,
    deliveryStateDir: config.deliveryStateDir ?? `${dshHome}/scheduler-reports/.feishu-push-dsh`,
    externalDeliveryPrefixes: Array.isArray(config.externalDeliveryPrefixes)
      ? config.externalDeliveryPrefixes.filter((p) => typeof p === 'string' && p.length > 0)
      : DEFAULT_EXTERNAL_DELIVERY_PREFIXES,
  }
}

const MAX_TIMER_DELAY_MS = 2_147_483_647
const OUTPUT_TAIL_BYTES = 8192

const PREFLIGHT_ERROR_PATTERNS = [
  /ERR_MODULE_NOT_FOUND/i,
  /cannot find package/i,
  /cannot locate the dsh CLI/i,
]

/**
 * 解析不到 dsh CLI 时的补救指引。出现在三处，保证"红得可排障"：启动告警、
 * /plugins/dsh-scheduler/status 的 cliError、以及每次运行的 preflight 失败行。
 */
export const CLI_ENTRY_REMEDY =
  'dsh CLI 未找到：设置 DSH_HARNESS_DIR（或 harnessDir 配置）指向 harness 检出，'
  + '或安装 dsh 使 ~/.dsh/profiles/node_modules/@deepseek-ai/dsh 存在。'

/**
 * prompt 占位符：scheduler 在 spawn 前替换成本次触发的 runKey。
 *
 * 为什么不用环境变量（2026-10-03 端到端探针实测踩到）：DSH 的 bash 工具
 * **不继承 process.env** —— spawn 的 env 是 `ENV_OVERRIDES + spec.env + dshEnv`，
 * 而 dshEnv 来自 `ShellEnvRegistry.collect()`，其契约写明「每次模型 shell 调用都
 * 重建，ambient DSH_* 一律被 executor 丢弃」（packages/shell/shell-env/src/index.ts）。
 * 往子进程 env 塞 DSH_SCHED_RUN_KEY，agent 的 bash 里根本看不到。
 * prompt 替换不依赖任何 shell 环境，是让幂等键到达推送点的最短路径。
 */
export const RUN_KEY_PLACEHOLDER = '{{DSH_SCHED_RUN_KEY}}'

/**
 * 把 prompt 里的 runKey 占位符替换成本次触发的 runKey。
 * 无可替换内容时**原样返回**（旧 job 不受影响）；runKey 为空时也原样返回，
 * 绝不把占位符留成字面量——否则所有 job 会共用同一个假 key，互相 dedup 掉。
 */
export const DELIVERY_KEY_PLACEHOLDER = '{{DSH_SCHED_DELIVERY_KEY}}'

/**
 * 预算占位符：本次 run 的时间预算（秒）与硬截止时刻。
 *
 * 为什么是 prompt 占位符而不是只靠 env：与 runKey 同一条理由 —— bash 工具不继承
 * 进程 env（见 RUN_KEY_PLACEHOLDER 注释）。作业要"按剩余预算分配各步超时"
 * 就必须在 prompt 里看到它，否则只能各自拍一个固定超时，多步叠加就撞总上限
 * （2026-10-26 台账：feed 作业 14 次撞 1800s 上限，p95 只有 585s）。
 */
export const BUDGET_S_PLACEHOLDER = '{{DSH_SCHED_BUDGET_S}}'
export const DEADLINE_PLACEHOLDER = '{{DSH_SCHED_DEADLINE}}'

export function renderPrompt(prompt, runKey, deliveryKey, budget) {
  let text = String(prompt ?? '')
  if (runKey && text.includes(RUN_KEY_PLACEHOLDER)) text = text.split(RUN_KEY_PLACEHOLDER).join(runKey)
  // 预算占位符：有预算就替换；没有则原样保留（与 runKey 同一纪律：不留假值）。
  if (budget && budget.budgetMs > 0) {
    if (text.includes(BUDGET_S_PLACEHOLDER)) {
      text = text.split(BUDGET_S_PLACEHOLDER).join(String(Math.round(budget.budgetMs / 1000)))
    }
    if (budget.deadlineAt && text.includes(DEADLINE_PLACEHOLDER)) {
      text = text.split(DEADLINE_PLACEHOLDER).join(budget.deadlineAt)
    }
  }
  // 交付键占位符：job 配了 deliveryKey 模板时才有值；没配就**原样保留**
  // （与 runKey 同一条理由：绝不把占位符留成字面量，否则所有 job 共用一个假 key 互相 dedup）。
  if (deliveryKey && text.includes(DELIVERY_KEY_PLACEHOLDER)) {
    text = text.split(DELIVERY_KEY_PLACEHOLDER).join(deliveryKey)
  }
  return text
}

/**
 * 幂等键：一次 logical trigger 的**全部 attempt 共享**同一个 key。
 * attempt 有意不进 key —— 「重试不该重发」正是靠这一点成立的
 * （2026-10-03 事故：attempt2 推送成功后 4s 被杀，attempt3 换了报告文件名
 * 当 key，于是又推了一条）。
 */
export function computeRunKey(jobId, scheduledFor) {
  return `${jobId}|${scheduledFor}`
}

/**
 * 某时刻在指定时区里的日历日（`YYYY-MM-DD`）。`timeZone` 为 undefined/'local'
 * 时用宿主本地时区；非法时区名**回退到本地而不抛**（一个拼错的时区名不该让
 * 计数闸门变成"每次 fire 都崩"的故障源，而 job.trigger.timezone 是自由文本）。
 */
export function dayKeyInZone(ms, timeZone) {
  const zone = timeZone && timeZone !== 'local' ? timeZone : undefined
  const keyOf = (opts) => {
    const parts = new Intl.DateTimeFormat('en-US', opts).formatToParts(new Date(ms))
    const get = (t) => parts.find((p) => p.type === t)?.value
    return `${get('year')}-${get('month')}-${get('day')}`
  }
  try {
    return keyOf({ timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
  } catch {
    return keyOf({ year: 'numeric', month: '2-digit', day: '2-digit' })
  }
}

/**
 * 当日**已启动**的 run 数 —— `maxRunsPerDay` 的计数判据。
 *
 * 三条判据各自有理由，改之前先看：
 *  ① **只数 `attempt === 1`**：重试次数已由 `maxAttempts` 界定，是有限的；而"跑飞"
 *     是**无限重复触发**（catch-up 重放、cron 槽与 ad-hoc 叠加、崩了重启再 fire ——
 *     2026-08-18 那次 fire→crash→restart→refire 推了 10+ 条重复消息）。那些全是
 *     首次触发。把重试计入会让「cap=1 + maxAttempts=2」直接压掉正常重试。
 *  ② **只数真的起了子进程的 run**（`status !== 'skipped'`）：skip 不消耗资源。若把
 *     skip 也计入，一个配错的作业会把额度耗在"什么都没做"上，然后一整天正常触发
 *     全被自己的 skip 挤掉。
 *  ③ **按作业自己的时区算"今天"**：`job.trigger.timezone` 是 'local' 或 IANA 名，
 *     缺省用宿主本地时区。否则 08:00 Asia/Shanghai 的作业在宿主为 UTC 时会被日界
 *     切成两半，"每天最多 N 次"就不是它自己的每天了。
 *
 * 入参 `runs` 是 `store.listRuns(jobId, …)` 的**派生视图**（已折叠 status），不是原始
 * 事件流 —— 原始事件里只有 `evt:'start'` 的 run 若宿主崩了没有 finish，折出来才是
 * `interrupted`，那种 run **确实起过子进程，必须计入**。
 */
export function runsToday(runs, timeZone, nowMs = Date.now()) {
  const today = dayKeyInZone(nowMs, timeZone)
  let n = 0
  for (const r of runs) {
    if ((r.attempt ?? 1) !== 1) continue
    if (r.status === 'skipped') continue
    const t = Date.parse(r.startedAt ?? '')
    if (!Number.isFinite(t)) continue
    if (dayKeyInZone(t, timeZone) === today) n += 1
  }
  return n
}

/**
 * 派发前的计数闸门判定（纯函数，便于单测）。
 *
 * 三态刻意只分两种（skip / 不 skip）——**"判不了"不在这里**：计数只依赖本地
 * append-only 台账（读不到就没有 run，等于"今天还没跑过"，fail-open 是正确方向：
 * 台账损坏时拦住所有作业的代价远大于多跑一次）。
 *
 * 未配置（`maxRunsPerDay` 缺失/非法/非正）⇒ 永远不 skip：保护是 opt-in 的，
 * 不能因为字段拼错就静默停掉一个作业。
 */
export function runCapDecision(job, runs, nowMs = Date.now()) {
  const cap = job?.maxRunsPerDay
  if (!Number.isInteger(cap) || cap <= 0) return { skip: false, used: 0, cap: 0 }
  const used = runsToday(runs ?? [], job.trigger?.timezone, nowMs)
  return { skip: used >= cap, used, cap }
}

/**
 * 交付键（幂等键）——**事件域**，默认等于 runKey（槽位域）。
 *
 * 为什么需要它（2026-10-07 用 .sent 台账定位到根因）：runKey = `jobId|scheduledFor` 是
 * **槽位域**键。同一次真实事件被额外触发时 `scheduledFor` 会变（手动触发、补跑），键就变了，
 * 于是两条都推得出去；实测三起重复全是这个机制：
 *   - feed 作业 2026-10-06 同时出现 `…|05:35:00.000Z` 与 `…|05:37:00.000Z`（cron 槽 + 额外触发）；
 *   - 周更作业 2026-10-06 09:09–09:14 被触发 3 次 ⇒ 连推 3 条（三个 ad-hoc scheduledFor）。
 * 结论：**「每键一次」≠「每事件一次」**。给 job 配一个事件域模板即可对齐：
 *   `deliveryKey: 'feed-digest-{{jobId}}-{{date}}-{{hour}}'`
 * 占位符：{{jobId}} {{runKey}} {{scheduledFor}} {{date}}(本地 YYYYMMDD) {{hour}}(本地 HH) {{slot}}(本地 HHMM)。
 * 未配 deliveryKey ⇒ 返回 runKey，**行为与改动前逐位一致**（旧 job 零影响）。
 */
export function computeDeliveryKey(job, runKey, scheduledFor, now = new Date()) {
  const template = job && typeof job.deliveryKey === 'string' ? job.deliveryKey.trim() : ''
  if (!template) return runKey
  const pad = (n) => String(n).padStart(2, '0')
  // 本地时间字段以 **scheduledFor（事件时刻）** 为基准，而不是 attempt 的墙钟（2026-10-29 实测修）。
  //
  // 为什么：本函数的契约是"一次真实事件只推一条"。同一 scheduledFor 的重试 runKey 不变，
  // 但 `{{hour}}` 曾用 `now`（attempt 启动时刻）渲染 ⇒ 跨小时重试就换键，去重失效。
  // 实证：cd7 的 attempt1 键 …-20261028-08、attempt2/3 键 …-20261028-09（同一 runKey）。
  // scheduledFor 缺失/不可解析时才退回 now（手动补跑仍可用）。
  const scheduled = typeof scheduledFor === 'string' ? new Date(scheduledFor) : null
  const base = scheduled !== null && !Number.isNaN(scheduled.getTime())
    ? scheduled
    : (now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date())
  const d = base
  const local = {
    date: `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`,
    hour: pad(d.getHours()),
    slot: `${pad(d.getHours())}${pad(d.getMinutes())}`,
  }
  return template
    .split('{{jobId}}').join(String(job?.id ?? ''))
    .split('{{runKey}}').join(String(runKey ?? ''))
    .split('{{scheduledFor}}').join(String(scheduledFor ?? ''))
    .split('{{date}}').join(local.date)
    .split('{{hour}}').join(local.hour)
    .split('{{slot}}').join(local.slot)
}

/**
 * 交付越界检测（2026-10-07）：本次 run 期间，交付目录里出现了**不是交付键**的 .sent/.skipped。
 *
 * 为什么需要（实测踩到）：feed 作业 2026-10-07 21:35 槽的 attempt 1，agent **自造了 key**
 * （`feed-<日期>-<HHMM>`）而不是用注入的键 —— 于是同一次触发真的推了两条；而按 run key 的交付检查
 * 只看到 `missing`（它照实报了"该发而没发"），系统无法察觉**另一条已经用别的键发出去了**。
 * 投递审计的"飞书侧聚类"能事后发现，但那要等一周；这一条把它变成**当次即红**。
 *
 * 判据：文件 mtime ≥ run 开始时间（留 2s 余量）且文件里的 key ≠ 交付键 ⇒ 越界。
 * 记账内容自带 `key` 字段（.sent/.skipped 都是 JSON），所以不必反解 hash。
 *
 * ⚠️ 2026-10-18 修正：两个作业的触发窗口重叠时，A 的审计会看到 B 刚写的**合法**交付键，
 * 于是两条都记 `delivery stray keys`（10-12 实测：weekly-digest 与 federation-gate 同时红）。
 * `knownKeyPrefixes` 传入其他作业的交付键族（模板 `{{` 前的稳定前缀），命中即视为
 * 并发作业的合法键，不再算越界；agent 自造的同族键仍会被抓。
 *
 * ⚠️ 2026-10-28 修正（第二类合法写者）：白名单原先只来自**其他调度作业**，但同一个
 * deliveryStateDir 还被宿主外的 launchd 脚本写入（`health-alerts-*` 每天 09:05、
 * `los-task-digest:<日期>`）⇒ 别人的合法写入被判红（7 天 8 次失败里 6 次）。
 * 现在调用方把 `cfg.externalDeliveryPrefixes`（默认见 DEFAULT_EXTERNAL_DELIVERY_PREFIXES）
 * 一并并入白名单；**只做前缀匹配**，主判据（本次注入的 deliveryKey 必须出现）不变。
 */
export function findStrayDeliveries(stateDir, deliveryKey, sinceMs, knownKeyPrefixes = []) {
  if (!stateDir || !deliveryKey || !Number.isFinite(sinceMs)) return []
  const known = Array.isArray(knownKeyPrefixes) ? knownKeyPrefixes.filter(Boolean) : []
  const strays = []
  let names = []
  try { names = readdirSync(stateDir) } catch { return [] }
  for (const name of names) {
    if (!name.endsWith('.sent') && !name.endsWith('.skipped')) continue
    const full = join(stateDir, name)
    try {
      const st = statSync(full)
      if (st.mtimeMs < sinceMs - 2000) continue          // 本次 run 之前写的，不算
      const rec = JSON.parse(readFileSync(full, 'utf8'))
      const key = typeof rec?.key === 'string' ? rec.key : null
      if (!key || key === deliveryKey) continue
      if (known.some((prefix) => key.startsWith(prefix))) continue
      strays.push(key)
    } catch { /* 半写/损坏：跳过 */ }
  }
  return strays
}

/** 与 feishu-push.sh 的 key_hash 逐位对齐：sha256(key) 的 hex 前 16 位。 */
export function deliveryKeyHash(key) {
  return createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, 16)
}

/**
 * 组装"别的写者的合法键前缀"白名单，交给 `findStrayDeliveries`。
 *
 * 独立成纯函数是为了让**接线本身可机械验收**：本仓反复踩过的缺陷类别是
 * 「声明了但没生效」（字段加进 Config，调用点忘了传）。这里既覆盖
 * ①并发作业的交付键族（模板 `{{` 之前是稳定前缀）②宿主外部写者的前缀，
 * 又排除当前作业自己的族（自己的键由主判据「必须出现」负责，不能靠白名单）。
 */
export function collectKnownDeliveryPrefixes(otherJobs, jobId, externalPrefixes = []) {
  const fromJobs = (Array.isArray(otherJobs) ? otherJobs : [])
    .filter((other) => other && other.id !== jobId && other.notify
      && typeof other.deliveryKey === 'string' && other.deliveryKey)
    .map((other) => {
      const t = other.deliveryKey
      const i = t.indexOf('{{')
      return i > 0 ? t.slice(0, i) : t
    })
  const externals = (Array.isArray(externalPrefixes) ? externalPrefixes : [])
    .filter((p) => typeof p === 'string' && p.length > 0)
  return [...fromJobs, ...externals]
}

/**
 * 从 push 脚本的 .sent 记录**派生**交付事实（读不到 = 未投递）。
 * 纯读 + 容错：目录/文件缺失、写到一半、JSON 损坏一律返回 null，绝不抛
 * （调用点在 finish 里，任何异常都会打断台账写入）。
 */
export function readDeliveryRecord(stateDir, key) {
  if (!stateDir || !key) return null
  try {
    const raw = readFileSync(join(stateDir, `${deliveryKeyHash(key)}.sent`), 'utf8')
    const rec = JSON.parse(raw)
    return {
      channel: typeof rec.channel === 'string' ? rec.channel : 'feishu',
      key,
      messageId: typeof rec.messageId === 'string' ? rec.messageId : null,
      sentAt: typeof rec.sentAt === 'string' ? rec.sentAt : null,
    }
  } catch {
    return null
  }
}

/**
 * 读「合法静默」标记（`feishu-push.sh --skip` 写的 `<hash>.skipped`）。
 *
 * 为什么需要第三态：prompt 里有**合法的"本次不推送"分支**——例如 feed job 当日
 * 故障已通知过就静默（避免同日重复打扰）。若只认 `.sent`，那种情况会被记成
 * missing（漏发），`notify.require` 便永远无法开启（2026-10-03 实测：21:35 那次
 * run 正确静默，却被记成 delivered=missing）。三态后：delivered=发了；
 * skipped=有意没发；missing=该发而没发（唯一该判失败的那种）。
 */
export function readSkipRecord(stateDir, key) {
  if (!stateDir || !key) return null
  try {
    const raw = readFileSync(join(stateDir, `${deliveryKeyHash(key)}.skipped`), 'utf8')
    const rec = JSON.parse(raw)
    return {
      channel: 'feishu',
      key,
      reason: typeof rec.reason === 'string' && rec.reason !== '' ? rec.reason : 'skipped',
      at: typeof rec.at === 'string' ? rec.at : null,
    }
  } catch {
    return null
  }
}

/** Validate local execution prerequisites before spending an attempt. */
export function preflightExecution(entry, workspace) {
  if (!entry || !Array.isArray(entry.args) || entry.args.length === 0) {
    return `preflight: dsh CLI entry is missing — ${CLI_ENTRY_REMEDY}`
  }
  if (!workspace || !String(workspace).trim()) return 'preflight: workspace is empty'
  const source = String(entry.source ?? '')
  if (PREFLIGHT_ERROR_PATTERNS.some((pattern) => pattern.test(source))) {
    return `preflight: invalid CLI entry (${source})`
  }
  return null
}

function tail(text, max = OUTPUT_TAIL_BYTES) {
  const buf = Buffer.from(text)
  return buf.length <= max ? text : buf.subarray(buf.length - max).toString('utf8')
}

function renderThrown(value) {
  return value instanceof Error ? value.message : String(value)
}

// ---- trigger helpers --------------------------------------------------------

function normalizeTimezone(timezone) {
  const tz = (timezone ?? '').trim() || 'local'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz === 'local' ? undefined : tz })
    return tz
  } catch {
    throw new CronParseError(`invalid timezone "${tz}"`)
  }
}

/** Validate + normalize a trigger object; returns the stored form. */
export function normalizeTrigger(trigger) {
  if (!trigger || typeof trigger !== 'object') throw new CronParseError('trigger is required')
  const kind = String(trigger.kind ?? '')
  const expression = String(trigger.expression ?? '').trim()
  const timezone = normalizeTimezone(trigger.timezone)
  if (expression === '') throw new CronParseError('trigger.expression is required')
  let everySeconds
  switch (kind) {
    case 'cron':
      parseCron(expression) // throws on invalid
      break
    case 'interval':
      everySeconds = parseInterval(expression)
      break
    case 'once': {
      const t = Date.parse(expression)
      if (Number.isNaN(t)) throw new CronParseError(`once: invalid ISO timestamp "${expression}"`)
      break
    }
    default:
      throw new CronParseError(`trigger.kind must be cron | interval | once, got "${kind}"`)
  }
  // Dispatch jitter (optional): max random delay before firing this job's
  // scheduled occurrence. 0 disables. Absent → falls back to the global
  // dispatchJitterMaxMs at dispatch time.
  let jitterMaxMs
  if (trigger.jitterMaxMs !== undefined && trigger.jitterMaxMs !== null) {
    jitterMaxMs = Number(trigger.jitterMaxMs)
    if (!Number.isFinite(jitterMaxMs) || jitterMaxMs < 0) {
      throw new CronParseError(`trigger.jitterMaxMs must be a non-negative number, got "${trigger.jitterMaxMs}"`)
    }
  }
  return {
    kind,
    expression,
    timezone,
    ...(everySeconds !== undefined ? { everySeconds } : {}),
    ...(jitterMaxMs !== undefined ? { jitterMaxMs } : {}),
  }
}

/** Next fire instant (epoch ms) for a normalized job after `now`, or null. */
export function computeNextRun(job, now) {
  const { kind, expression, timezone } = job.trigger
  if (kind === 'cron') {
    return nextCronAfter(parseCron(expression), now, timezone)
  }
  if (kind === 'interval') {
    const every = job.trigger.everySeconds ?? parseInterval(expression)
    return now + every * 1000
  }
  const t = Date.parse(expression)
  return t > now ? t : null // once: fired (or missed) → done
}

/** Preview the next `count` fire instants. */
export function previewTrigger(kind, expression, timezone, count = 5) {
  const tz = normalizeTimezone(timezone)
  const now = Date.now()
  if (kind === 'cron') return cronOccurrences(expression, tz, now, count)
  if (kind === 'interval') {
    const every = parseInterval(expression) * 1000
    const out = []
    for (let i = 1; i <= count; i++) out.push(new Date(now + every * i).toISOString())
    return out
  }
  const t = Date.parse(expression)
  if (Number.isNaN(t)) throw new CronParseError(`once: invalid ISO timestamp "${expression}"`)
  return [new Date(t).toISOString()]
}

// ---- pure decision functions (unit-testable) ---------------------------------

/**
 * Failure output patterns that indicate a *persistent* condition — retrying
 * cannot help and would just burn quota/attempts (billing/quota/credentials).
 * Transient failures (network TRANSPORT errors, 5xx, timeouts, arbitrary
 * non-zero exits) are retryable. `rate limit` (429) is intentionally NOT
 * listed: it usually clears within the retry delay.
 */
const NON_RETRYABLE_PATTERNS = [
  /\b402\b/i,
  /\bpayment\s+required\b/i,
  /\binsufficient\b/i,
  // quota/credit in a failure output is almost always a billing/quota context
  // ("quota has been exhausted", "insufficient credits", "credits depleted").
  /\b(quota|credits?)\b/i,
  /\bbalance\s+(low|not\s+enough|insufficient|exhausted|zero)\b/i,
  /\b401\b/i,
  /\bunauthorized\b/i,
  /\binvalid\s+(api\s*)?key\b/i,
  /\bauthentication\s+(failed|error)\b/i,
  /\b403\b/i,
  /\bforbidden\b/i,
  /\bbilling\s+(error|issue|problem)\b/i,
  /\baccount\s+(disabled|suspended|banned)\b/i,
  // Credential-absent failures (2026-10-30 实测): the harness reports these as
  // `MISSING_CREDENTIAL: ... no API key for provider route "x"` / `no credential
  // for provider route "y"; its profile resolves Z, which is not set`. Missing a
  // key is a **persistent configuration state**, not a transient one — but none of
  // the auth patterns above match the wording, so these stayed retryable and each
  // occurrence burned the full maxAttempts (实测 feed 作业 2026-10-17 13:36/13:37/
  // 13:38 与 10-18 00:35/00:36/00:37 各 3 次 = 6 次会话，全部注定失败).
  /\bMISSING_CREDENTIAL\b/i,
  /\bno\s+(api\s*)?key\s+for\s+provider\b/i,
  /\bno\s+credential\s+for\s+provider\b/i,
]

/**
 * Model-availability failures: upstreams (e.g. opencode-zen) often frame
 * "model not supported / unavailable" as 401/400, which NON_RETRYABLE_PATTERNS
 * would otherwise swallow. These are transient in practice — the model may come
 * back, and the run's fallback chain exists precisely to absorb them — so they
 * must stay retryable for the fallback model to ever run (2026-08-31 hermes
 * job: `AUTH: 401 ... "Model hy3-free is not supported"` never reached the
 * deepseek fallback).
 */
const MODEL_UNAVAILABLE_PATTERNS = [
  /\bmodel\b[^\n]*(?:not\s+supported|unavailable|not\s+found|not\s+available)/i,
  /\bmodel\s+is\s+unavailable\b/i,
]

/** Transient failures are retryable; persistent ones (quota/auth/billing) are not. */
export function isRetryableFailure(output) {
  if (!output) return true
  if (MODEL_UNAVAILABLE_PATTERNS.some((re) => re.test(output))) return true
  return !NON_RETRYABLE_PATTERNS.some((re) => re.test(output))
}

/**
 * 失败告警的水位推进决策：**只有投递成功**才把 `alertedFailures` 推到当前失败链长度，
 * 否则返回 null（保持原水位）⇒ 下一次失败运行会重新尝试告警。
 *
 * 2026-10-09 之前的写法是"推送**之前**先推进水位 + pushFailureAlert 是 fire-and-forget"，
 * 两者相乘 = 告警丢失且永不重试：2026-10-09 08:35 本机直连出网中断时，
 * `feishu-push.sh` 返回 `{"ok":false,"error":"token_fetch_failed"}`（exit=1），
 * 台账却记下 `alertedFailures=2`，日志还写 "failure alert pushed" —— 治理日报连败两天，
 * **没有人收到过任何告警**。水位与投递结果解耦后，出网恢复的下一次失败即可补发；
 * 推送脚本自身的 `--key`（含 job+触发时刻+失败链长度）挡住同一失败链的重复投递。
 */
export function alertWatermarkAfterPush(input) {
  if (!input || input.delivered !== true) return null
  const n = Number(input.consecutiveFailures)
  return Number.isFinite(n) ? n : null
}

/**
 * Decide whether a failed run should be retried. Success never retries;
 * attempts are capped at maxAttempts (job-level override wins); persistent
 * failures (quota/auth/billing) are never retried.
 */
export function shouldRetry(job, cfg, status, output, attempt) {
  if (status === 'succeeded') return false
  const max = job.maxAttempts ?? cfg.maxAttempts
  if (attempt >= max) return false
  return isRetryableFailure(output)
}

/**
 * Decide whether a due job should fire or be skipped by the catch-up policy.
 * `run_once` (default) fires a missed occurrence once, however late; `skip`
 * drops it when lateness exceeds `maxLatenessMs` (0 = unlimited).
 */
export function decideCatchUp(job, cfg, now) {
  const scheduledAt = Date.parse(job.nextRunAt)
  const latenessMs = now - scheduledAt
  const policy = job.catchUpPolicy ?? cfg.catchUpPolicy
  if (policy === 'skip' && cfg.maxLatenessMs > 0 && latenessMs > cfg.maxLatenessMs) {
    return { action: 'skip', latenessMs }
  }
  return { action: 'fire', latenessMs }
}

/**
 * Fold one run result into a job (pure): updates last-run fields, failure
 * counter, next occurrence, and auto-pauses (circuit breaker) once
 * consecutive failures reach `maxConsecutiveFailures`.
 */
export function applyRunResult(job, result, cfg, completedAt) {
  const succeeded = result.status === 'succeeded'
  // 环境/配置类失败（缺凭据、超窗、起不来）**保留 failed 状态但不推进失败链**：
  // 它不是作业内容错，重试与熔断都对它无能为力；把它记成作业失败只会让"这个作业
  // 不可靠"与"这台机器没准备好"两件事混成一条，而后者需要的是修配置而不是改作业。
  // 注意：状态仍是 failed（不是 succeeded），且**仍会告警**（见 finish 的环境告警分支）。
  const environmentFailure = result.environmentFailure === true
  const consecutiveFailures = succeeded
    ? 0
    : environmentFailure ? (job.consecutiveFailures ?? 0) : (job.consecutiveFailures ?? 0) + 1
  const tripped = !succeeded && !environmentFailure && consecutiveFailures >= cfg.maxConsecutiveFailures
  const paused = job.state === 'paused' || job.enabled === false
  // Failure-alert watermark: success resets it so the next failure streak can
  // alert again; a failed run keeps the previous watermark (the caller bumps
  // it to the current level after pushing, via upsert, so one streak = one alert).
  const alertedFailures = succeeded ? 0 : (job.alertedFailures ?? 0)
  // Dispatch-time accounting already advanced nextRunAt when the scheduled
  // run was fired; keep that value so interval jobs measure their period from
  // dispatch, not completion (and so a crash between dispatch and finish can
  // never be re-fired by catch-up). Manual/retry paths recompute as before.
  const advanced = job.nextRunAt && Date.parse(job.nextRunAt) > Date.now()
  const next = paused
    ? (job.nextRunAt ? Date.parse(job.nextRunAt) : null)
    : (advanced ? Date.parse(job.nextRunAt) : computeNextRun(job, Date.now()))
  let state = job.state
  if (tripped) state = 'paused'
  else if (next === null && job.trigger.kind === 'once') state = 'completed'
  return {
    ...job,
    lastRunAt: completedAt,
    lastStatus: result.status,
    runCount: (job.runCount ?? 0) + 1,
    consecutiveFailures,
    alertedFailures,
    // Surfaced by /scheduler/status: how late the last dispatch actually was
    // (host asleep/blocked makes a cron job fire tens of minutes late).
    lastDispatchLatencyMs: result.dispatchLatencyMs ?? job.lastDispatchLatencyMs ?? null,
    // 归因随作业状态一起暴露（/scheduler/status 与告警文案都能读）：
    // 成功即清空，避免"上一次为什么失败"被成功掩盖后又被误读成当前状态。
    lastFailureKind: succeeded ? null : (result.failureKind ?? job.lastFailureKind ?? null),
    // 环境故障告警水位：同一种环境故障只报一次，成功运行后清空。
    alertedEnvKind: succeeded ? undefined : job.alertedEnvKind,
    nextRunAt: next ? new Date(next).toISOString() : null,
    state,
    enabled: tripped ? false : job.enabled,
    pausedReason: tripped ? 'max_consecutive_failures' : (job.pausedReason ?? undefined),
    updatedAt: completedAt,
  }
}

/** Render the followup text delivered into a target session. */
export function renderDelivery(job, run) {
  const lines = [
    `【dsh-scheduler】定时任务「${job.name}」执行${run.status === 'succeeded' ? '完成' : '失败'}（${run.status}）`,
    `- 触发: ${run.scheduledFor}（${run.triggerKind === 'manual' ? '手动' : '定时'}）`,
  ]
  if (run.durationMs !== undefined) lines.push(`- 耗时: ${(run.durationMs / 1000).toFixed(1)}s`)
  if (run.exitCode !== undefined) lines.push(`- exit: ${run.exitCode}`)
  if (run.error) lines.push(`- 错误: ${run.error}`)
  if (run.outputHead) lines.push('', '```', String(run.outputHead).slice(0, 2000), '```')
  return lines.join('\n')
}

/** Validate a job payload (create/update), returns normalized job fields. */
export function normalizeJob(input, existing) {
  if (!input || typeof input !== 'object') throw new Error('invalid job payload')
  const name = String(input.name ?? existing?.name ?? '').trim()
  const prompt = String(input.prompt ?? existing?.prompt ?? '').trim()
  if (name === '') throw new Error('name is required')
  if (prompt === '') throw new Error('prompt is required')
  const trigger = normalizeTrigger(input.trigger ?? existing?.trigger)
  const workspace = String(input.workspace ?? existing?.workspace ?? '').trim()
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true)
  // deliverTo: { sessionId } or null to clear; undefined keeps the existing value.
  let deliverTo = existing?.deliverTo
  if (input.deliverTo !== undefined) {
    const raw = input.deliverTo
    deliverTo = raw && typeof raw === 'object' && typeof raw.sessionId === 'string' && raw.sessionId.trim() !== ''
      ? { sessionId: raw.sessionId.trim() }
      : null
  }
  // catchUpPolicy: per-job override of the global policy; undefined keeps existing.
  let catchUpPolicy = existing?.catchUpPolicy
  if (input.catchUpPolicy !== undefined) {
    catchUpPolicy = input.catchUpPolicy === 'skip' || input.catchUpPolicy === 'run_once' ? input.catchUpPolicy : undefined
  }
  // maxAttempts / retryDelayMs: per-job overrides of the global retry policy.
  // null clears the override (back to global), undefined keeps existing.
  let maxAttempts = existing?.maxAttempts
  if (input.maxAttempts !== undefined && input.maxAttempts !== null) {
    const v = Number(input.maxAttempts)
    maxAttempts = Number.isInteger(v) ? Math.min(Math.max(v, 1), 10) : undefined
  } else if (input.maxAttempts === null) {
    maxAttempts = undefined
  }
  let retryDelayMs = existing?.retryDelayMs
  if (input.retryDelayMs !== undefined && input.retryDelayMs !== null) {
    const v = Number(input.retryDelayMs)
    retryDelayMs = Number.isFinite(v) ? Math.min(Math.max(Math.round(v), 5_000), 30 * 60_000) : undefined
  } else if (input.retryDelayMs === null) {
    retryDelayMs = undefined
  }
  // timeoutMs: per-job run budget (seconds of wall clock for ONE attempt).
  // Why per job: the global 30min cap is a safety net, not a plan. Jobs with
  // many sequential steps + per-step retries hit it while their p95 is far
  // below it (2026-10-26 ledger: feed job p95 585s, 14 runs killed at 1800s).
  // null clears the override, undefined keeps.
  let timeoutMs = existing?.timeoutMs
  if (input.timeoutMs !== undefined && input.timeoutMs !== null) {
    const v = Number(input.timeoutMs)
    timeoutMs = Number.isFinite(v) ? Math.min(Math.max(Math.round(v), 30_000), 4 * 3600_000) : undefined
  } else if (input.timeoutMs === null) {
    timeoutMs = undefined
  }
  // maxRunsPerDay: 当日**首次触发**次数上限（跑飞保护）。null 清除，undefined 保持。
  //
  // 为什么需要它（依据是事故不是成本，2026-10-28 定调）：2026-08-18 的
  // fire→crash→restart→refire 循环把同一个过期 occurrence 触发了 10+ 次、
  // 推了 10+ 条重复消息。根因（dispatch 时先推进 nextRunAt）已修、`deliveryKey`
  // 幂等也已兜底，但**这两个都在防"同一事件重复"**，防不住"一天被触发 20 次不同
  // occurrence"（cron 与 ad-hoc 叠加、补跑风暴）。这一层是确定性计数器：
  // 不依赖任何外部账本、事前可判、一天一个日界。
  //
  // **它不是预算闸门**：实测定时作业只占 DSH 全部花费 2.2%，按钱设阈值的收益
  // （峰段全挪低谷上限 ≈¥5/月）不成立，那件事已判定不做（见
  // dsfolder/BUDGET-CONTROLLED-SCHEDULING-2026-10-28.md）。
  //
  // 计数判据见 runsToday()：只数 attempt===1、只数真起了子进程的、按作业时区算日界。
  let maxRunsPerDay = existing?.maxRunsPerDay
  if (input.maxRunsPerDay !== undefined && input.maxRunsPerDay !== null) {
    const v = Number(input.maxRunsPerDay)
    maxRunsPerDay = Number.isInteger(v) ? Math.min(Math.max(v, 1), 96) : undefined
  } else if (input.maxRunsPerDay === null) {
    maxRunsPerDay = undefined
  }
  // model: per-job model override {provider, model, reasoningEffort?, fallback?}
  // run through the headless profile's default model settings. fallback is an
  // ordered list of models tried on later attempts (attempt 1 uses the primary
  // model; attempts ≥2 use the last fallback entry, or the primary when none
  // is declared). null clears, undefined keeps.
  let model = existing?.model
  if (input.model !== undefined) {
    if (input.model === null) {
      model = undefined
    } else if (typeof input.model === 'object') {
      const provider = String(input.model.provider ?? '').trim()
      const mdl = String(input.model.model ?? '').trim()
      if (provider === '' || mdl === '') throw new Error('model.provider and model.model are required')
      const reasoningEffort = input.model.reasoningEffort !== undefined
        ? String(input.model.reasoningEffort).trim()
        : undefined
      const fallback = normalizeModelChain(input.model.fallback)
      model = { provider, model: mdl, ...(reasoningEffort ? { reasoningEffort } : {}), ...(fallback.length ? { fallback } : {}) }
    } else {
      throw new Error('model must be an object {provider, model, reasoningEffort?, fallback?}')
    }
  }
  // assertCmd: optional mechanical acceptance test. Runs via /bin/bash -lc in
  // the job workspace after a clean exit; non-zero marks the run failed
  // ("green but empty" guard). Null clears, undefined keeps.
  let assertCmd = existing?.assertCmd
  if (input.assertCmd !== undefined) {
    assertCmd = input.assertCmd === null ? undefined : (String(input.assertCmd).trim().slice(0, 4000) || undefined)
  }
  // notify: 声明这个 job 会向渠道推送 ⇒ scheduler 跟踪其交付。
  //   { channel: 'feishu', require: false }
  //   presence = 跟踪（把 .sent 派生成台账里的 push 字段 + status 路由可见）
  //   require: true = 交付缺失即判本次运行失败并可重试（默认关：先观测遵守率，
  //   避免"模型没按 key 调用"把机制本身变成重复推送源）。null 清除。
  // deliveryKey: 交付/幂等键模板（事件域）。未配 = 用 runKey（槽位域，旧行为）。
  // 见 computeDeliveryKey 的长注释：这是"一次真实事件只推一条"的关键。
  let deliveryKey = existing?.deliveryKey
  if (input.deliveryKey !== undefined) {
    if (input.deliveryKey === null) {
      deliveryKey = undefined
    } else {
      const text = String(input.deliveryKey).trim().slice(0, 200)
      deliveryKey = text === '' ? undefined : text
    }
  }
  // artifactPaths: 受检产物路径（进展判定的唯一真值来源）。见 lib/progress-hash.mjs
  // 的长注释：声明了才在 finish 行写 progress.artifactHash；未声明必须留空，让
  // agent-progress-watchdog 判 unknown（exit 2），而不是拿退出码/耗时凑一个"进展"。
  // null 清除，undefined 保持；去重 + 截断（20 条 × 400 字符），脏值直接丢弃。
  let artifactPaths = existing?.artifactPaths
  if (input.artifactPaths !== undefined) {
    if (input.artifactPaths === null) {
      artifactPaths = undefined
    } else if (Array.isArray(input.artifactPaths)) {
      const cleaned = [...new Set(
        input.artifactPaths
          .map((p) => (p === null || p === undefined ? '' : String(p).trim().slice(0, 400)))
          .filter((p) => p !== ''),
      )].slice(0, 20)
      artifactPaths = cleaned.length > 0 ? cleaned : undefined
    } else {
      throw new Error('artifactPaths must be an array of path strings or null')
    }
  }
  // requiresChannels: 执行前必须可用的渠道（L2-4）。与 notify.require 的关系见
  // lib/channel-gate.mjs 的注释：require=true 的 job **自动**要求它的 channel，
  // 这里只登记"不推送但依赖渠道"的额外声明（例如 prompt 里要读渠道消息）。
  // null 清除，undefined 保持；去重 + 截断（最多 8 个，超出丢弃而不是报错——保持与
  // artifactPaths 同一宽松口径，脏值不阻断保存）。
  let requiresChannels = existing?.requiresChannels
  if (input.requiresChannels !== undefined) {
    if (input.requiresChannels === null) {
      requiresChannels = undefined
    } else if (Array.isArray(input.requiresChannels)) {
      const cleaned = [...new Set(
        input.requiresChannels
          .map((c) => (c === null || c === undefined ? '' : String(c).trim().slice(0, 60)))
          .filter((c) => c !== ''),
      )].slice(0, 8)
      requiresChannels = cleaned.length > 0 ? cleaned : undefined
    } else {
      throw new Error('requiresChannels must be an array of channel ids or null')
    }
  }
  let notify = existing?.notify
  if (input.notify !== undefined) {
    if (input.notify === null) {
      notify = undefined
    } else if (typeof input.notify === 'object') {
      const channel = String(input.notify.channel ?? 'feishu').trim() || 'feishu'
      notify = { channel, require: input.notify.require === true }
    } else {
      throw new Error('notify must be an object {channel, require?} or null')
    }
  }
  return {
    name, prompt, trigger, workspace, enabled,
    ...(requiresChannels ? { requiresChannels } : {}),
    ...(deliverTo ? { deliverTo } : {}),
    ...(catchUpPolicy ? { catchUpPolicy } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxRunsPerDay !== undefined ? { maxRunsPerDay } : {}),
    ...(model ? { model } : {}),
    ...(assertCmd ? { assertCmd } : {}),
    ...(artifactPaths?.length ? { artifactPaths } : {}),
    ...(notify ? { notify } : {}),
    ...(deliveryKey ? { deliveryKey } : {}),
  }
}

/**
 * 可被 `PATCH {...: null}` 显式清除的作业字段（白名单）。
 *
 * ⚠️ 为什么它必须是一张表而不是逐个 `if`（2026-10-28 实测的静默失效）：
 * `normalizeJob` 把 `null` 解释为"清空"时**不会把该键放进返回值**，而 `routeUpdateJob`
 * 用 `{...existing, ...fields}` 合成新作业 ⇒ 旧值会被复活。所以每个可清除字段都要在
 * 合成后 `delete`。原先这张表是 5 个手写 `if`（model/deliverTo/assertCmd/notify/
 * deliveryKey），而**后加的 maxAttempts / retryDelayMs / timeoutMs / maxRunsPerDay
 * 一个都没进去** ⇒ 文档里写的回滚 `PATCH {"maxRunsPerDay": null}` 是**空操作**：
 * 返回 200、值原封不动。这类"漏一个就静默失效"的开关不适合逐个 if。
 *
 * 判据：凡是 `normalizeJob` 里有 `else if (input.X === null) X = undefined` 分支的字段，
 * 就必须出现在这里（`test/run-cap.test.mjs` 的白名单用例钉住这一条）。
 */
export const EXPLICIT_CLEAR_KEYS = [
  'model', 'deliverTo', 'assertCmd', 'notify', 'deliveryKey',
  'catchUpPolicy', 'maxAttempts', 'retryDelayMs', 'timeoutMs', 'maxRunsPerDay', 'artifactPaths',
]

/**
 * 把 `null` 显式清除真正落到合成后的作业对象上（就地修改并返回）。
 *
 * 只删"用户显式传了 null **且** normalizeJob 没有给出新值"的键 —— 传 `undefined`
 * （即 body 里没这个键）必须保持原值，这是 PATCH 的语义底线，也是本函数的负向控制。
 */
export function applyExplicitClears(job, input, fields) {
  for (const key of EXPLICIT_CLEAR_KEYS) {
    if (input?.[key] === null && !(key in fields)) delete job[key]
  }
  return job
}

/** Validate a fallback chain: array of {provider, model, reasoningEffort?}. */
function normalizeModelChain(fallback) {
  if (fallback === undefined || fallback === null) return []
  if (!Array.isArray(fallback)) throw new Error('model.fallback must be an array of {provider, model}')
  const out = []
  for (const entry of fallback) {
    if (!entry || typeof entry !== 'object') throw new Error('model.fallback entries must be objects')
    const provider = String(entry.provider ?? '').trim()
    const mdl = String(entry.model ?? '').trim()
    if (provider === '' || mdl === '') throw new Error('model.fallback entries need provider and model')
    const reasoningEffort = entry.reasoningEffort !== undefined ? String(entry.reasoningEffort).trim() : undefined
    out.push({ provider, model: mdl, ...(reasoningEffort ? { reasoningEffort } : {}) })
  }
  return out
}

/**
 * Model for a given attempt: attempt 1 → primary; attempts ≥2 → last fallback
 * entry when one is declared (stay on the fallback once switched), else primary.
 */
export function selectModelForAttempt(model, attempt) {
  if (!model) return null
  const chain = [model, ...(model.fallback ?? [])]
  const idx = attempt <= 1 ? 0 : Math.min(attempt - 1, chain.length - 1)
  return chain[idx]
}

// ---- cordis plugin ----------------------------------------------------------

export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  const inflight = new Map() // jobId -> runId
  /**
   * jobId -> 最近一次渠道推送结果（内存投影，供 /scheduler/status 查询）。
   * 不读台账是为了让状态路由保持 O(1)：它会被探针按秒级轮询，而 runs.jsonl
   * 已经 2MB+，每次探测都全量解析不划算。重启后为空（可接受：这是观测便利，
   * 权威仍在 runs.jsonl 的 finish 行 `push` 字段）。
   */
  const pushState = new Map()
  /** jobId -> fireAt(ms): a due scheduled occurrence waiting out its dispatch jitter. */
  const jitterPending = new Map()
  const store = new Store(cfg.dataDir, {
    inflightProvider: () => new Set(inflight.values()),
    maxRuns: cfg.maxRuns,
  })
  let tickTimer
  let wakeTimer
  let lastTickAt = null
  let stopping = false

  const defaultEntry = resolveCliEntry()

  // Resolve the dsh CLI entry. Discovery order:
  //   1. explicit cfg.harnessDir (config or DSH_HARNESS_DIR): source checkout
  //      (apps/cli/lib/bin.js, or apps/cli/src/bin.ts via tsx) or a package
  //      root containing lib/bin.js (profile install shape)
  //   2. ~/.dsh/source/current  — harness source checkout convention
  //   3. $DSH_HOME/profiles/node_modules/@deepseek-ai/dsh  — profile install
  //   4. 都解析不到 ⇒ 返回 null（由 preflightExecution 报错，并带上 DSH_HARNESS_DIR / harnessDir 的补救指引）
  function resolveCliEntry() {
    const dshHome = process.env.DSH_HOME ?? `${homedir()}/.dsh`
    const candidates = []
    if (cfg.harnessDir) candidates.push(cfg.harnessDir)
    candidates.push(join(dshHome, 'source/current'))
    candidates.push(join(dshHome, 'profiles/node_modules/@deepseek-ai/dsh'))

    for (const root of candidates) {
      if (!root || !existsSync(root)) continue
      const bundled = join(root, 'apps/cli/lib/bin.js')
      if (existsSync(bundled)) return { args: [bundled], source: `lib@${root}` }
      const tsx = join(root, 'node_modules/tsx/esm')
      const tsEntry = join(root, 'apps/cli/src/bin.ts')
      if (existsSync(tsx) && existsSync(tsEntry)) {
        return { args: ['--import', tsx, tsEntry], source: `tsx@${root}` }
      }
      const pkgBin = join(root, 'lib/bin.js')
      if (existsSync(pkgBin)) return { args: [pkgBin], source: `profile@${root}` }
    }

    // 不抛：解析失败交给 preflightExecution（每次运行记一行失败、可见可排障）。
    // 在 apply() 里 eager 抛异常会拖掉整棵 web 插件树（dsh-multimedia 2026-08-15 事故同款），
    // 而调度器本来就有一条"花钱前先验前置"的通道，没理由绕过它。
    return null
  }

  // ---- executor -------------------------------------------------------------

  /**
   * Per-run model override: write a tiny cordis patch that overrides
   * `agent-default-model` with the job's selection. Returns `{ patchPath }`.
   *
   * **失败时必须抛错，不得返回 null**：调用方对显式声明的模型要据此在 spawn
   * 前明确 failed；否则不传 `--patch` 会落到默认模型，但凭据预检/注入仍按
   * 原选定 route 计算，造成凭据错配（2026-12-29 GPT-6.3 复审）。
   * 未声明 model 的作业不调用本函数，统一沿用 headless 默认模型。
   */
  function prepareModelOverride(model, runId) {
    const tmpDir = join(cfg.dataDir, 'tmp')
    const patchPath = join(tmpDir, `patch-${runId}.yml`)
    let text
    try {
      text = renderModelOverridePatch(model)
    } catch (error) {
      throw new Error(
        `cannot render model override patch for ${model?.provider ?? '?'}/${model?.model ?? '?'}: `
        + renderThrown(error),
      )
    }
    try {
      mkdirSync(tmpDir, { recursive: true })
      writeFileSync(patchPath, text, { mode: 0o600 })
    } catch (error) {
      try { unlinkSync(patchPath) } catch { /* ignore */ }
      throw new Error(`cannot write model override patch ${patchPath}: ${renderThrown(error)}`)
    }
    return { patchPath }
  }

  function cleanupModelOverride(ov) {
    if (!ov) return
    // patchPath 是唯一产物（2026-10-09 起不再有 settings-<runId>.yaml 中间文件）
    try { unlinkSync(ov.patchPath) } catch { /* ignore */ }
  }

  function cleanupStaleOverrides() {
    try {
      const tmpDir = join(cfg.dataDir, 'tmp')
      if (!existsSync(tmpDir)) return
      for (const f of readdirSync(tmpDir)) {
        if (f.startsWith('settings-') || f.startsWith('patch-')) {
          try { unlinkSync(join(tmpDir, f)) } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  function runJob(job, triggerKind, scheduledFor, attempt = 1) {
    if (inflight.has(job.id)) {
      store.appendRun({
        id: newId('run'), jobId: job.id, triggerKind, scheduledFor, attempt, evt: 'skipped',
        status: 'skipped', startedAt: nowIso(), completedAt: nowIso(),
        error: 'already running',
      })
      return
    }
    if (inflight.size >= cfg.maxConcurrent) {
      store.appendRun({
        id: newId('run'), jobId: job.id, triggerKind, scheduledFor, attempt, evt: 'skipped',
        status: 'skipped', startedAt: nowIso(), completedAt: nowIso(),
        error: `concurrency limit (${cfg.maxConcurrent}) reached`,
      })
      return
    }

    const workspace = job.workspace || cfg.defaultWorkspace
    const preflightError = preflightExecution(defaultEntry, workspace)
    if (preflightError) {
      const timestamp = nowIso()
      store.appendRun({
        id: newId('run'), jobId: job.id, triggerKind, scheduledFor, attempt,
        evt: 'finish', status: 'failed', startedAt: timestamp, completedAt: timestamp,
        error: preflightError, retryable: false,
      })
      ctx.logger.error(`[dsh-scheduler] ${preflightError} for job "${job.name}" (${job.id}); retry skipped`)
      return
    }

    const runId = newId('run')
    const startedAt = nowIso()
    inflight.set(job.id, runId)
    // Dispatch latency: how late the run actually started against its scheduled
    // instant. Recorded so host-asleep drift (macOS Clamshell Sleep defers Node
    // timers to the next dark wake — measured 18-35 min on 9 mornings, 2026-09-12
    // audit) is visible in the ledger instead of hidden behind a green status.
    const scheduledMs = Date.parse(scheduledFor)
    const dispatchLatencyMs = Number.isFinite(scheduledMs) ? Math.max(0, Date.now() - scheduledMs) : undefined
    // 幂等键 + 子进程环境：agent 侧（headless 里只有 bash，没有 channel 工具）
    // 用 $DSH_SCHED_RUN_KEY 作 feishu-push.sh --key，于是**同一次触发的所有
    // attempt 共用一个 key**，重试/自我纠正都推不出第二条（脚本层 claim→send→commit）。
    // 同时把 runKey 写进 start/finish 台账，交付事实可按 key 反查。
    const runKey = computeRunKey(job.id, scheduledFor)
    // 交付键：默认 = runKey（槽位域，旧行为）；job 配了 deliveryKey 模板则用事件域键
    // （手动/补跑触发同一事件时键不变 ⇒ 幂等成立）。见 computeDeliveryKey 的长注释。
    const deliveryKey = computeDeliveryKey(job, runKey, scheduledFor)
    // 本 run 的时间预算：job 可覆盖全局上限（见 normalizeJob.timeoutMs 注释）。
    // 预算同时以三种形态到达子进程：env（给脚本/工具读）+ prompt 占位符（给
    // agent 读，因为 bash 工具不继承 env）+ 台账 soft 事件（给人事后看）。
    const runBudgetMs = job.timeoutMs ?? cfg.timeoutMs
    const deadlineMs = Date.now() + runBudgetMs
    const budget = { budgetMs: runBudgetMs, deadlineAt: new Date(deadlineMs).toISOString() }
    const runEnv = {
      ...childBaseEnv(),
      ...(process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}),
      ...(process.env.DSH_ENV_FILE ? { DSH_ENV_FILE: process.env.DSH_ENV_FILE } : {}),
      DSH_SCHED_JOB_ID: job.id,
      DSH_SCHED_RUN_KEY: runKey,
      DSH_SCHED_DELIVERY_KEY: deliveryKey,
      DSH_SCHED_SCHEDULED_FOR: String(scheduledFor ?? ''),
      DSH_SCHED_ATTEMPT: String(attempt),
      DSH_SCHED_DELIVERY_STATE_DIR: cfg.deliveryStateDir,
      DSH_SCHED_BUDGET_MS: String(runBudgetMs),
      DSH_SCHED_DEADLINE_MS: String(deadlineMs),
      DSH_SCHED_DEADLINE: budget.deadlineAt,
    }
    const run = {
      id: runId, jobId: job.id, triggerKind, scheduledFor, attempt, evt: 'start', status: 'running', startedAt,
      runKey, deliveryKey,
      ...(dispatchLatencyMs !== undefined && attempt === 1 ? { dispatchLatencyMs } : {}),
    }
    store.appendRun(run)
    if (dispatchLatencyMs !== undefined && attempt === 1 && dispatchLatencyMs > 5 * 60_000) {
      ctx.logger.warn(
        `[dsh-scheduler] run ${runId} dispatched ${(dispatchLatencyMs / 60_000).toFixed(1)}min late `
        + `for job "${job.name}" (${job.id}); scheduled ${scheduledFor} — host was asleep or blocked`,
      )
    }
    ctx.logger.info(
      `[dsh-scheduler] fire job "${job.name}" (${job.id}) run=${runId} trigger=${triggerKind}`
      + `${runKey ? ` runKey=${runKey}` : ''}`,
    )

    // Dispatch-time accounting: advance nextRunAt *now*, before the run
    // settles. If the host crashes after dispatch, the restarted scheduler
    // sees an already-advanced nextRunAt and catch-up will NOT re-fire this
    // occurrence — the missing piece behind the 2026-08-18 fire→crash→
    // restart→refire loop (the crash happened before applyRunResult could
    // persist the advance). Manual triggers do not consume the schedule.
    if (triggerKind === 'scheduled') {
      const live = store.getJob(job.id)
      if (live) {
        const next = computeNextRun(live, Date.now())
        store.upsertJob({
          ...live,
          lastRunAt: startedAt,
          nextRunAt: next ? new Date(next).toISOString() : null,
          updatedAt: startedAt,
        })
      }
    }

    try { mkdirSync(workspace, { recursive: true }) } catch { /* spawn will fail with a clear error */ }
    const startedMs = Date.now()
    let output = ''
    let settled = false
    let timedOut = false

    // Timeout escalation: SIGTERM at the run budget, SIGKILL after killGraceMs.
    // 另有一条**软预算**事件（80%）：不发信号、只落台账，用来回答"这个作业是不是
    // 老是贴着上限跑"——2026-10-26 之前这件事只能在它真的被杀时才知道。
    const killTimers = { term: undefined, kill: undefined, soft: undefined }
    const clearKillTimers = () => {
      clearTimeout(killTimers.term)
      clearTimeout(killTimers.kill)
      clearTimeout(killTimers.soft)
    }
    killTimers.soft = setTimeout(() => {
      if (settled) return
      try {
        store.appendRun({
          id: runId, jobId: job.id, triggerKind, scheduledFor, attempt, evt: 'budget',
          budgetMs: runBudgetMs, deadlineAt: budget.deadlineAt, softAt: nowIso(),
          startedAt, status: 'running',
        })
      } catch { /* 观测失败不得影响运行 */ }
      ctx.logger.warn(
        `[dsh-scheduler] run ${runId} passed 80% of its ${Math.round(runBudgetMs / 1000)}s budget `
        + `for job "${job.name}" (${job.id})`,
      )
    }, Math.round(runBudgetMs * 0.8))
    killTimers.term = setTimeout(() => {
      if (settled) return
      timedOut = true
      ctx.logger.warn(`[dsh-scheduler] run ${runId} timed out after ${runBudgetMs}ms; SIGTERM sent`)
      child.kill('SIGTERM')
      killTimers.kill = setTimeout(() => {
        if (settled) return
        ctx.logger.warn(`[dsh-scheduler] run ${runId} still alive ${cfg.killGraceMs}ms after SIGTERM; SIGKILL sent`)
        child.kill('SIGKILL')
      }, cfg.killGraceMs)
    }, runBudgetMs)

    // Per-job model override: private settings copy + patch, scoped to this run.
    // attempt 1 runs the primary model; later attempts fall back along the
    // declared chain (see selectModelForAttempt), so a free primary channel
    // that fails transiently retries on the paid fallback instead of failing.
    // 未声明 model（job.model 缺省）⇒ runModel/modelOverride 都为 null，预检、
    // 凭据选择与 spawn 全部走 headless 默认模型，不猜该 profile 的 route 凭据。
    const runModel = job.model ? selectModelForAttempt(job.model, attempt) : null
    let modelOverride = null
    if (runModel) {
      try {
        modelOverride = prepareModelOverride(runModel, runId)
      } catch (error) {
        const message = `model override failed for ${runModel.provider}/${runModel.model}: ${renderThrown(error)}`
        ctx.logger.error(
          `[dsh-scheduler] run ${runId} ${message}; refusing to spawn headless with the default model `
          + `while credentials were selected for "${runModel.provider}"; job "${job.name}" (${job.id})`,
        )
        clearKillTimers()
        finish({ status: 'failed', startedAt, error: message })
        return
      }
    }
    if (modelOverride) {
      ctx.logger.info(
        `[dsh-scheduler] run ${runId} model override ${runModel.provider}/${runModel.model}`
        + (runModel.reasoningEffort ? ` (${runModel.reasoningEffort})` : '')
        + (attempt > 1 ? ` attempt=${attempt}` : ''),
      )
    }

    // 渠道门禁（L2-4，2026-11-14）：job 依赖的渠道不可用 ⇒ **不跑**，记
    // `skipped: channel_unavailable`（不是 failed、不是 no_op、不是 exit 0）。
    // 为什么必须在这里而不是"跑完发现没发出去"：那时已经烧掉一次 run 预算与失败链，
    // 而且台账只能说 delivery_missing（"该发而没发"），把"渠道关了"说成"任务坏了"。
    const channelNeeds = requiredChannelsFor(job)
    if (channelNeeds.length > 0) {
      const gate = evaluateChannelGate({ requires: channelNeeds, reg: readChannelRegistry(channelRegistryPath()) })
      if (!gate.ok) {
        ctx.logger.warn(
          `[dsh-scheduler] run ${runId} skipped: ${gate.reason} (${gate.detail}); `
          + `job "${job.name}" (${job.id}) not started`,
        )
        finish({
          status: 'skipped',
          skippedReason: gate.reason,
          startedAt,
          error: `skipped: ${gate.reason} — ${gate.detail}`,
        })
        return
      }
    }

    // 凭据预检（"根本没跑起来"≠"跑失败了"）：白名单 route + 凭据环境变量全缺 ⇒
    // 记 `skipped: missing_credential`，**不起子进程、不重试、不计入失败链**。
    // 只对显式声明了 model 的作业生效（默认 route 由 headless profile 决定，
    // scheduler 无从知道它读哪个变量 ⇒ 那时交给失败归因，绝不猜）。
    //
    // 同一份 headlessEnv 既用于预检、也用于下面的 spawn：headlessEnvFor 只把
    // 该 route 声明白名单里、且宿主实际有值的变量从 process.env 显式带回；
    // 无关凭据仍被 childBaseEnv 过滤。assert 仍用 runEnv（不含 route 凭据）。
    const headlessEnv = headlessEnvFor(runModel, runEnv)
    const credGap = missingCredential(runModel, headlessEnv)
    if (credGap) {
      ctx.logger.warn(
        `[dsh-scheduler] run ${runId} skipped: provider route "${credGap.provider}" needs `
        + `${credGap.envVars.join('|')} but none is set; job "${job.name}" (${job.id}) not started`,
      )
      finish({
        status: 'skipped',
        skippedReason: 'missing_credential',
        startedAt,
        error: `skipped: provider route "${credGap.provider}" has no credential `
          + `(set ${credGap.envVars.join(' or ')})`,
      })
      return
    }
    // prompt 里的 runKey 占位符在此替换：这是 runKey 到达 agent（进而到达
    // feishu-push.sh --key）的**唯一可靠通道**——bash 工具的环境由 shellEnv
    // registry 重建，不继承进程 env（见 RUN_KEY_PLACEHOLDER 注释）。
    const child = spawn(process.execPath, [
      ...defaultEntry.args, '--profile', 'headless',
      ...(modelOverride ? ['--patch', modelOverride.patchPath] : []),
      renderPrompt(job.prompt, runKey, deliveryKey, budget),
    ], {
      cwd: workspace,
      env: headlessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (d) => { output = tail(output + d.toString('utf8')) })
    child.stderr.on('data', (d) => { output = tail(output + d.toString('utf8')) })
    child.on('error', (error) => {
      if (settled) return
      clearKillTimers()
      finish({ status: 'failed', error: `spawn: ${renderThrown(error)}` })
    })
    child.on('close', (code, signal) => {
      if (settled) return
      clearKillTimers()
      if (timedOut) {
        finish({ status: 'failed', exitCode: code ?? -1, error: `timeout after ${Math.round(runBudgetMs / 1000)}s` })
      } else if (signal) {
        finish({ status: 'failed', error: `killed by ${signal}` })
      } else if (code === 0) {
        // exit 0 only means the headless process finished cleanly — it says
        // nothing about whether the job actually delivered. An optional
        // assertCmd is the job's own mechanical acceptance test (2026-09-12
        // audit: the feed job reported 15 "succeeded" runs with zero output).
        runAssert().then((assertion) => {
          if (settled) return
          if (assertion && !assertion.ok) {
            ctx.logger.error(
              `[dsh-scheduler] run ${runId} assert FAILED (exit ${assertion.exitCode}) for job "${job.name}" (${job.id}): `
              + (assertion.output || '(no output)').slice(0, 300),
            )
            finish({
              status: 'failed',
              exitCode: 0,
              assertFailed: true,
              assertExitCode: assertion.exitCode,
              error: `assert failed (exit ${assertion.exitCode}): ${assertion.output || '(no output)'}`.slice(0, 500),
            })
            return
          }
          finish({ status: 'succeeded', exitCode: 0, ...(assertion ? { assertExitCode: 0 } : {}) })
        }).catch((error) => {
          if (settled) return
          // 2026-11-08 修正（Codex 只读评审指出）：这里原来写 `status:'succeeded', exitCode:0`
          // —— 于是**整条链上任何异常**（assert 装配出错、后处理 TypeError、判据自身崩）
          // 都会被记成"成功"，连 exitCode 都写成 0。这是本仓反复要消的假绿形态：
          // 台账说绿、人以为跑了，实际判据根本没跑完。
          // 异常既不是成功也不是"作业明确失败"，所以记 failed（不可重试的确定性结局）
          // 并保留 assertError 与原异常文本，让台账能看出是哪一段炸的。
          finish({
            status: 'failed',
            exitCode: -1,
            assertError: renderThrown(error),
            error: `run pipeline threw: ${renderThrown(error)}`.slice(0, 500),
          })
        })
      } else {
        // 必须写 error：否则台账里只剩 "[attempt N/N] retrying in Ns" 这样的重试簿记，
        // 根因永远丢失（2026-10-26 实测 39/96 条失败就是这样）。
        finish({ status: 'failed', exitCode: code ?? -1, error: `exit code ${code ?? 'unknown'}` })
      }
    })

    /**
     * Run the job's mechanical acceptance test (job.assertCmd) after a clean
     * exit. Returns null when no assertion is declared, else
     * { ok, exitCode, output }. Assert failures are treated as NON-retryable
     * (deterministic condition; a retry would re-run side effects such as an
     * already-sent notification) but still count toward the failure streak.
     */
    function runAssert() {
      const cmd = String(job.assertCmd ?? '').trim()
      if (!cmd) return Promise.resolve(null)
      return new Promise((resolve) => {
        let out = ''
        let done = false
        let child
        try {
          child = spawn('/bin/bash', ['-lc', cmd], {
            cwd: workspace,
            env: runEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        } catch (error) {
          resolve({ ok: false, exitCode: -1, output: `assert spawn: ${renderThrown(error)}` })
          return
        }
        const timer = setTimeout(() => {
          if (done) return
          done = true
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          resolve({ ok: false, exitCode: -1, output: `assert timeout after ${Math.round(cfg.assertTimeoutMs / 1000)}s` })
        }, cfg.assertTimeoutMs)
        const push = (d) => { out = tail(out + d.toString('utf8')) }
        child.stdout.on('data', push)
        child.stderr.on('data', push)
        child.on('error', (error) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve({ ok: false, exitCode: -1, output: `assert spawn: ${renderThrown(error)}` })
        })
        child.on('close', (code) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve({ ok: code === 0, exitCode: code ?? -1, output: out.trim() })
        })
      })
    }

    function finish(result) {
      // Containment: any bug in finish's bookkeeping (e.g. the 2026-08-18
      // `delivery` ReferenceError, or a throwing logger) must never take down
      // the whole web host. State that can be written is written inside the
      // try; on exception we log, clear inflight, and let the next tick retry.
      try {
        settled = true
        cleanupModelOverride(modelOverride)
        if (!inflight.has(job.id) || inflight.get(job.id) !== runId) return
        inflight.delete(job.id)
      // 交付事实（2026-10-03 复盘）：job 声明了 notify 才跟踪。必须在判定
      // willRetry 之前算出来，require 门禁才能参与成败判定。
      // 权威来源是 push 脚本的状态文件（脚本才是发送方），scheduler 只派生；
      // 三态：.sent=delivered / .skipped=有意不推送（合法）/ 都没有=missing。
      const pushSent = job.notify ? readDeliveryRecord(cfg.deliveryStateDir, deliveryKey) : null
      const pushSkipped = job.notify && !pushSent ? readSkipRecord(cfg.deliveryStateDir, deliveryKey) : null
      const pushRecord = pushSent ?? pushSkipped
      // 「交付恰好一次」（2026-10-06）：runKey 就是 jobId|scheduledFor，key 幂等本应让同一
      // 次触发只可能有一条交付事实。台账里已有同 key 的 delivered 事件却又出现一条 ⇒
      // 发送方绕开了 key（例如 prompt 里换了自定义 --key），属真重复，必须红且**不重试**
      // （重试只会再发一次）。
      if (pushSent) {
        // 事件域交付键下，同一次真实事件的多次触发都会看到同一个 .sent 并各写一条 delivered
        // 事件 ⇒ **按条数判会误判**。真正的重复 = 同一个键真的发出去两条，其特征是 .sent 的
        // messageId 变了（脚本 dedup 时不重写 .sent；只有绕过 key/--force 才变）。
        const priorIds = store.deliveredMessageIds(deliveryKey)
        const distinct = new Set(priorIds)
        if (pushSent.messageId) distinct.add(pushSent.messageId)
        if (distinct.size > 1) {
          result = {
            ...result,
            status: 'failed',
            deliveryDuplicate: true,
            error: `delivery duplicated for key "${deliveryKey}"（该键出现过 ${distinct.size} 个不同 messageId；runKey=${runKey}）`,
          }
        }
      }
      // 交付越界：本次 run 写了别的键 ⇒ agent 自造 key，**当次即红且不重试**
      // （重试只会再发一条；已发出的那条只能靠事后清理与审计聚类追踪）。
      if (job.notify) {
        const sinceMs = Number.isFinite(Date.parse(startedAt)) ? Date.parse(startedAt) : Date.now()
        // 并发窗口里别的作业写下的合法键：按各自的稳定前缀排除（见 findStrayDeliveries 注释）。
        // 再并入**宿主外部写者**的前缀（launchd 脚本 health-alerts / los-task-digest）：
        // 它们写同一个目录，不白名单就会把别人的合法写入判成我们的越界。
        const knownPrefixes = collectKnownDeliveryPrefixes(
          store.loadJobs(),
          job.id,
          cfg.externalDeliveryPrefixes,
        )
        const strays = findStrayDeliveries(cfg.deliveryStateDir, deliveryKey, sinceMs, knownPrefixes)
        if (strays.length > 0) {
          result = {
            ...result,
            status: 'failed',
            deliveryStray: true,
            error: `delivery stray keys during this run: ${strays.join(', ')}（交付键应为 ${deliveryKey}；agent 自造 key 会导致一次触发多条推送）`,
          }
        }
      }
      if (job.notify?.require === true && result.status === 'succeeded' && !pushRecord) {
        // 交付门禁：脚本层既没有该 runKey 的 .sent 也没有 .skipped ⇒ 这次触发**该发
        // 而没发**。记 failed 且 **允许重试**——重试会再跑一遍 prompt，而标记仍然
        // 缺失，所以补发不会被
        // 脚本层当成重复；反过来若已送达，.sent 在，重试也推不出第二条。
        result = {
          ...result,
          status: 'failed',
          deliveryMissing: true,
          error: `delivery missing for key "${deliveryKey}"（在 ${cfg.deliveryStateDir} 找不到 .sent；runKey=${runKey}）`,
        }
      }
      // 失败归因（2026-10-26）：把「为什么失败」写成台账字段，别让根因只活在
      // 被 tail 截断的输出里。归因不改成败（status 仍由退出码/断言决定），但环境类
      // 归因（缺凭据/超窗/起不来）会让这次失败**不重试、不计入作业失败链** ——
      // 重试不可能把凭据变出来（2026-10-17 实测：缺凭据 3 次重试共 1-3 秒，全失败）。
      if (result.status !== 'succeeded') {
        // 未运行就结束的 run（skipped）自带原因，直接采用 —— 不要拿它的 error 文案
        // 再去猜（实测：文案是 "has no credential"，按文本归类会得到 unknown，
        // 于是环境故障被当成普通失败**重试**了一次）。
        const kind = FAILURE_KINDS.includes(result.skippedReason)
          ? result.skippedReason
          : classifyFailure({
            error: result.error, output, timedOut,
            assertFailed: result.assertFailed, exitCode: result.exitCode,
            deliveryMissing: result.deliveryMissing,
            deliveryDuplicate: result.deliveryDuplicate,
            deliveryStray: result.deliveryStray,
          })
        result = {
          ...result,
          failureKind: kind,
          ...(isEnvironmentFailure(kind) ? { environmentFailure: true } : {}),
        }
      }
      const completedAt = nowIso()
      const durationMs = Date.now() - startedMs
      const maxAttempts = job.maxAttempts ?? cfg.maxAttempts
      const retryDelay = job.retryDelayMs ?? cfg.retryDelayMs
      const failed = result.status !== 'succeeded'
      // Assert failures are deterministic: retrying would just re-run the same
      // side effects (including any notification already sent) without fixing
      // the condition. They still count toward the failure streak/alert.
      const willRetry = failed && !result.assertFailed && !result.deliveryDuplicate
        && !result.environmentFailure
        && shouldRetry(job, cfg, result.status, output, attempt)
      const finalRun = {
        ...run,
        ...result,
        evt: 'finish',
        durationMs,
        outputHead: output,
        completedAt,
      }
      // 进展证据（2026-10-31 Super-agent 卡 T3）：按 job 的 artifactPaths 算产物哈希，
      // 按 job 的原始动作声明算动作哈希 —— 契约方是 dsfolder/scripts/agent-progress-watchdog.mjs。
      // **未声明就什么都不写**：该 watchdog 在字段缺失时判 unknown（exit 2），这是有意的
      // —— 用 exitCode/耗时/outputHead 顶替会造出一个永远绿的"进展"判据。
      // 哈希失败只降级为"这次没有证据"（不写 progress），绝不打断台账写入：
      // finish() 抛异常曾导致整树崩溃循环（2026-08-18 事故）。
      try {
        // 日期占位符（{{DSH_SCHED_DATE}} / {{DSH_SCHED_DATE_COMPACT}}）按**本次触发时刻 +
        // 作业时区**展开，否则日报那类带日期的产物名只能写死一天，第二天就永远读不到。
        const zone = job.trigger?.timezone && job.trigger.timezone !== 'local' ? job.trigger.timezone : undefined
        const computed = computeProgress(job, { cwd: workspace, vars: dateVars(scheduledFor ?? startedAt, zone) })
        if (computed.progress) finalRun.progress = computed.progress
      } catch (error) {
        ctx.logger.warn(
          `[dsh-scheduler] progress hash failed for run ${runId} (job "${job.name}" ${job.id}): ${renderThrown(error)}`,
        )
      }
      if (failed && !finalRun.error) {
        // 2026-10-28 审计：失败但没有任何 error 时，台账最终只剩 "[attempt N/N] gave up"
        // —— 30 天实测里 los 治理日报 8/32、验证资产维护 3/8、生态周盘点 2/6、
        // 竞品 2/4 的最终 error 就是一句重试簿记（竞品那两条连 error 字段都没有）。
        // 根因不可诊断 = 台账回答不了"为什么红"。这里兜一层「至少记清是什么失败」，
        // 并把细节指路到 outputHead（它一直在记，只是没被指明用途）。
        finalRun.error = `failed (status=${result.status}, exit=${result.exitCode ?? 'unknown'})`
          + (output ? '；细节见 outputHead' : '；无输出')
      }
      if (willRetry) {
        finalRun.error = (finalRun.error ? `${finalRun.error}; ` : '')
          + `[attempt ${attempt}/${maxAttempts}] retrying in ${Math.round(retryDelay / 1000)}s`
      } else if (failed && attempt > 1) {
        finalRun.error = (finalRun.error ? `${finalRun.error}; ` : '')
          + `[attempt ${attempt}/${maxAttempts}] gave up`
      }
      // 交付写进台账（与 deliverTo 的 `delivery` 字段区分开：那是"投递到目标
      // 会话"，这里是"推送到渠道"。两条链路的失败模式完全不同，不能共用一个字段）。
      if (job.notify) {
        finalRun.push = pushSent
          ? { status: 'delivered', ...pushSent }
          : pushSkipped
            ? { status: 'skipped', ...pushSkipped }
            : { status: 'missing', channel: job.notify.channel ?? 'feishu', key: deliveryKey }
        pushState.set(job.id, { ...finalRun.push, runId, at: completedAt })
        // 交付事实写成**独立 side 事件**（evt:'delivered'）：台账从此能机械回答
        // 「这个 runKey 交付了几次」（store.listRuns 折叠时把它当 side event，不参与
        // 状态折叠；countDeliveredEvents 供恰好一次门禁使用）。只在真有交付事实
        // （.sent 或 .skipped）时写，missing 不写——missing 由 finish 的 push 字段与
        // require 门禁表达。
        if (pushRecord) {
          store.appendRun({
            id: runId, jobId: job.id, triggerKind, scheduledFor, attempt,
            evt: 'delivered',
            deliveryKey,
            deliveryStatus: pushSent ? 'delivered' : 'skipped',
            // messageId 是"这个键到底发出去几条"的可观测特征（脚本 dedup 时不重写 .sent）
            ...(pushSent?.messageId ? { messageId: pushSent.messageId } : {}),
            channel: job.notify.channel ?? 'feishu',
            startedAt, completedAt,
          })
        }
      }
      // Defer delivery (target-session notification) until the final outcome.
      // NOTE: `delivery` must be function-scoped — the success log below
      // references it, and a block-scoped const here crashed the whole web
      // host on every successful run (ReferenceError), which combined with
      // catch-up semantics caused an infinite fire→crash→restart→refire loop.
      let delivery
      if (!willRetry) {
        delivery = deliver(job, finalRun)
        if (delivery) finalRun.delivery = delivery
      }
      store.appendRun(finalRun)
      ctx.logger.info(
        `[dsh-scheduler] run ${runId} ${result.status} for job "${job.name}" (${job.id})`
        + ` attempt=${attempt}/${maxAttempts}`
        + ` in ${((Date.now() - startedMs) / 1000).toFixed(1)}s${delivery ? ` delivery=${delivery.status}` : ''}`,
      )

      const live = store.getJob(job.id)
      if (!live) {
        scheduleWake()
        return
      }
      if (willRetry) {
        // Persisted retry state: the tick loop owns the retry timing, so a web
        // restart between attempts does not lose the retry and the job cannot
        // double-fire while waiting (retryState branch runs before the normal
        // due check; nextRunAt points at the retry instant).
        const until = new Date(Date.now() + retryDelay).toISOString()
        store.upsertJob({
          ...live,
          retryState: { attempt: attempt + 1, triggerKind, scheduledFor, until },
          nextRunAt: until,
          updatedAt: nowIso(),
        })
        ctx.logger.warn(
          `[dsh-scheduler] run ${runId} failed (attempt ${attempt}/${maxAttempts}); `
          + `retry scheduled in ${Math.round(retryDelay / 1000)}s for job "${job.name}" (${job.id})`,
        )
        scheduleWake()
        return
      }
      const updated = applyRunResult(live, result, cfg, completedAt)
      store.upsertJob(updated)
      if (updated.state === 'paused' && updated.pausedReason === 'max_consecutive_failures') {
        ctx.logger.warn(
          `[dsh-scheduler] job "${job.name}" (${job.id}) auto-paused after `
          + `${updated.consecutiveFailures} consecutive failures (max ${cfg.maxConsecutiveFailures})`,
        )
      }
      // Failure alert: final failure (no retry) crossing the threshold, once
      // per failure streak (alertedFailures watermark). Fire-and-forget push
      // through ~/.dsh/scripts/feishu-push.sh; never blocks or throws (any
      // exception here must not take down the web host — scheduler 2026-08-18
      // crash-loop precedent).
      if (!willRetry && result.status !== 'succeeded' && cfg.alertOnConsecutiveFailures > 0
          && updated.consecutiveFailures >= cfg.alertOnConsecutiveFailures
          && (live.alertedFailures ?? 0) < updated.consecutiveFailures) {
        // 水位只在投递成功后推进（见 alertWatermarkAfterPush）：出网中断导致告警发不出去时
        // 保持水位不动，下一次失败运行会补发 —— 不再出现"告警丢了但台账以为发过了"。
        void Promise.resolve(pushFailureAlert(job, updated, finalRun, attempt, maxAttempts))
          .then((delivered) => {
            const watermark = alertWatermarkAfterPush({
              delivered,
              consecutiveFailures: updated.consecutiveFailures,
            })
            if (watermark === null) {
              ctx.logger.warn(
                `[dsh-scheduler] failure alert NOT delivered for "${job.name}" (${job.id}) `
                + `— watermark kept at ${live.alertedFailures ?? 0}; will retry on the next failed run`,
              )
              return
            }
            store.upsertJob({ ...updated, alertedFailures: watermark })
          })
          .catch((error) => {
            ctx.logger.warn(`[dsh-scheduler] failure alert bookkeeping failed: ${renderThrown(error)}`)
          })
      }
      // 环境/配置类失败的告警：它不计入失败链（所以走不到上面的阈值分支），
      // 但**必须报** —— 静默容忍"机器没准备好"比误报失败更危险。水位是
      // job.alertedEnvKind：同一种环境故障只报一次，成功运行后清空。
      if (!willRetry && result.environmentFailure && cfg.alertOnConsecutiveFailures > 0
          && live.alertedEnvKind !== result.failureKind) {
        void Promise.resolve(pushEnvironmentAlert(job, finalRun, result.failureKind))
          .then((delivered) => {
            if (!delivered) {
              ctx.logger.warn(
                `[dsh-scheduler] environment alert NOT delivered for "${job.name}" (${job.id}); `
                + 'will retry on the next environment failure',
              )
              return
            }
            const latest = store.getJob(job.id)
            if (latest) store.upsertJob({ ...latest, alertedEnvKind: result.failureKind, updatedAt: nowIso() })
          })
          .catch((error) => {
            ctx.logger.warn(`[dsh-scheduler] environment alert bookkeeping failed: ${renderThrown(error)}`)
          })
      }
      scheduleWake()
      } catch (error) {
        settled = true
        if (inflight.has(job.id) && inflight.get(job.id) === runId) inflight.delete(job.id)
        try {
          ctx.logger.error(
            `[dsh-scheduler] finish() crashed for run ${runId} (job "${job.name}" ${job.id}): ${renderThrown(error)}`,
          )
        } catch {
          console.error('[dsh-scheduler] finish() crashed:', error)
        }
      }
    }
  }

  /** Deliver the run outcome into the job's target session (live root agent). */
  function deliver(job, run) {
    const target = job.deliverTo?.sessionId
    if (!target) return undefined
    try {
      const agent = ctx.agents.get(target)
      const isRoot = agent !== undefined && ctx.agents.roots().includes(agent)
      if (!isRoot) {
        ctx.logger.warn(`[dsh-scheduler] delivery skipped: target session ${target} not live`)
        return { status: 'skipped', reason: 'target session not live' }
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: renderDelivery(job, run) }],
        source: { kind: 'plugin', plugin: 'dsh-scheduler' },
      })
      agent.followup(message)
      return { status: 'delivered', sessionId: target }
    } catch (error) {
      ctx.logger.warn(`[dsh-scheduler] delivery failed: ${renderThrown(error)}`)
      return { status: 'error', reason: renderThrown(error) }
    }
  }

  /**
   * Push a failure alert to Feishu via the push script. Fire-and-forget:
   * spawns bash, never awaits, never throws. The script path is configurable
   * through env DSH_SCHEDULER_ALERT_SCRIPT for test/override.
   */
  // ── 告警文案（2026-10-07 按「消息文案契约」重写）──────────────────────────
  // 见 FEISHU-MESSAGE-COPY-REVIEW-2026-10-07.md §2.1。旧版把 job id、attempt、
  // 原始 error（含 delivery key 与 .sent 绝对路径）、以及**最后 300 字的模型输出**
  // （实测是一整段英文自述推理）一起塞进 500 字上限，末尾被截断，且完全没有
  // 「要不要动手」。新契约：第 1 行结论 → 2..4 行证据 → 动作行。
  // 每条 = [匹配, 人话原因, 重试能否自愈]。第三项决定动作行 —— 说「不会自愈」
  // 却写「会自动重试」是自相矛盾的（2026-10-07 复算时抓到）。
  const ALERT_ERROR_HINTS = [
    [/delivery missing/i, '推送之后没留下投递记录，调度器据此判定「没发出去」', true],
    [/ERR_MODULE_NOT_FOUND|Cannot find package/i, '运行环境缺依赖（重试不会自愈）', false],
    [/not supported|unavailable|AUTH: 40[13]/i, '模型不可用（重试不会自愈）', false],
    [/timed? ?out|ETIMEDOUT|timeout of/i, '执行超时', true],
    [/assert|missing or empty/i, '报告校验没通过', true],
    [/DEVICE_OFFLINE/i, '采集设备离线', true],
  ]
  function humanizeRunError(error) {
    const raw = String(error ?? '').trim()
    if (!raw) return { reason: null, selfHealing: true }
    for (const [re, text, selfHealing] of ALERT_ERROR_HINTS) {
      if (re.test(raw)) return { reason: text, selfHealing }
    }
    // 兜底：抹掉引号里的长内部键（delivery key / .sent 路径），只留第一句
    return {
      reason: raw.replace(/"[^"]{16,}"/g, '…').replace(/（在 [^）]*）/g, '').split(/[;；]/)[0].slice(0, 80),
      selfHealing: true,
    }
  }
  /** job 名字常带时间表（「…（微博+X → Win，每日 08:35/13:35/21:35）」）：
   *  告警头行不需要它，而它一占就是三四十字。 */
  function jobShortName(name) {
    return String(name ?? '').replace(/[（(][^）)]*[）)]\s*$/, '').trim() || String(name ?? '')
  }
  function fmtLocalTime(iso) {
    if (!iso) return null
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return null
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }

  function pushFailureAlert(job, updated, run, attempt, maxAttempts) {
    // 去掉旧版的 `- 输出: <模型输出尾部 300 字>`：那是**推理过程**不是结论，实测带进
    // 整段英文（"So sandbox blocked the tmp write. … which is the desired behavior."，
    // 见 COPY-REVIEW §2.1 C4）。原文仍可在 runs.jsonl / 报告里查。
    // job id / attempt 明细 / delivery key / .sent 路径同样降级到台账。
    const gaveUp = attempt >= maxAttempts
    const when = fmtLocalTime(run.scheduledFor ?? run.startedAt)
    const { reason, selfHealing } = humanizeRunError(run.error)
    const text = [
      `🔴 定时任务连败：${jobShortName(job.name)}（${updated.consecutiveFailures} 次）`,
      `· 最近一次${when ? ` ${when}` : ''}，`
        + (gaveUp ? `重试 ${attempt}/${maxAttempts} 次已用尽` : `第 ${attempt}/${maxAttempts} 次尝试`),
      reason ? `· 原因：${reason}` : null,
      !selfHealing ? '→ 重试不会自愈，需要看一眼'
        : (gaveUp ? '→ 本次不再重试，需要看一眼' : '→ 无需动手，会自动重试'),
    ].filter(Boolean).join('\n')
    // 告警也走幂等键：key 含 job + 触发时刻 + 失败链长度。同一次触发的告警
    // 只发一条（水位已挡重发，这里再挡一层"重启/重试窗口内水位未落盘"的重复；
    // 失败链变长 ⇒ 新 key ⇒ 能继续升级告警，不会被误吞）。
    const alertKey = `${job.id}|${run.scheduledFor}|alert|${updated.consecutiveFailures}`
    return pushAlertText(job, alertKey, text, `consecutive=${updated.consecutiveFailures}`)
  }

  /**
   * 环境/配置类失败告警：与连败告警共用同一条推送链与幂等键纪律，但文案说明
   * 「不是作业的问题、重试无用、要修的是环境」，避免和"连败"混成一件事。
   */
  function pushEnvironmentAlert(job, run, kind) {
    const when = fmtLocalTime(run.scheduledFor ?? run.startedAt)
    const text = [
      `🟡 定时任务未运行（环境问题）：${jobShortName(job.name)}`,
      `· 最近一次${when ? ` ${when}` : ''}`,
      `· 原因：${describeFailureKind(kind)}`,
      '→ 重试不会自愈，且已按环境故障处理（不计入作业连续失败）',
    ].filter(Boolean).join('\n')
    const alertKey = `${job.id}|${run.scheduledFor}|env-alert|${kind}`
    return pushAlertText(job, alertKey, text, `failureKind=${kind}`)
  }

  /**
   * 告警推送的唯一实现（连败告警与环境告警共用）：脚本路径、幂等键语义、
   * 失败只降级不抛 —— 这些一旦两份实现就会漂移，而告警路径出错最难察觉。
   * 返回投递结果（exit 0 = 已发送或 dedup 命中），调用方据此决定是否推进水位。
   */
  function pushAlertText(job, alertKey, text, label) {
    const script = process.env.DSH_SCHEDULER_ALERT_SCRIPT
      ?? `${homedir()}/.dsh/scripts/feishu-push.sh`
    if (!existsSync(script)) {
      ctx.logger.warn(`[dsh-scheduler] alert skipped: ${script} not found`)
      return Promise.resolve(false)
    }
    return new Promise((resolve) => {
      let settled = false
      const settle = (delivered, note) => {
        if (settled) return
        settled = true
        resolve(delivered)
        if (note) ctx.logger.warn(note)
      }
      try {
        const child = spawn('bash', [script, '--key', alertKey, '--max-chars', '500', text], {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: {
            ...childBaseEnv(),
            ...(process.env.DSH_ENV_FILE ? { DSH_ENV_FILE: process.env.DSH_ENV_FILE } : {}),
            FEISHU_PUSH_STATE_DIR: cfg.deliveryStateDir,
          },
        })
        let stderrTail = ''
        child.stderr.on('data', (d) => {
          stderrTail = String(d).slice(0, 200)
          ctx.logger.warn(`[dsh-scheduler] failure alert stderr: ${stderrTail}`)
        })
        child.on('error', (error) => {
          settle(false, `[dsh-scheduler] failure alert push failed: ${renderThrown(error)}`)
        })
        child.on('close', (code) => {
          ctx.logger.info(
            `[dsh-scheduler] alert push finished for "${job.name}" (${job.id}) `
            + `${label} exit=${code} delivered=${code === 0}`,
          )
          settle(code === 0, code === 0 ? null
            : `[dsh-scheduler] alert push exit=${code} (${stderrTail || 'no stderr'})`)
        })
      } catch (error) {
        settle(false, `[dsh-scheduler] alert push error: ${renderThrown(error)}`)
      }
    })
  }

  // ---- scheduler loop -------------------------------------------------------

  /** 最近一次"调度器自己没跑成"的原因（锁被拒/…）。null = 正常。status 端点会暴露它。 */
  let lastTickProblem = null

  function tick() {
    if (stopping) return
    {
      const lock = store.acquireLock()
      if (!lock.ok) {
        if (lock.reason === 'busy') return // 正常抢占：另一个实例在 tick
        // denied：锁目录建不出来（EACCES/EPERM/……）。这**不是**"别人在跑"，
        // 而是"本调度器根本没在跑"——以前 return false 被一起吞掉，表现为 exit 0 + 无红。
        lastTickProblem = `lock acquire ${lock.reason} (code=${lock.code ?? 'unknown'}) at ${nowIso()}`
        ctx.logger.error(`[dsh-scheduler] tick lock acquire failed: ${lastTickProblem}`)
        return
      }
    }
    try {
      lastTickAt = new Date().toISOString()
      const now = Date.now()
      const jobs = store.loadJobs()
      for (const job of jobs) {
        if (job.enabled === false || job.state === 'paused' || job.state === 'completed') continue
        // Never re-dispatch a job whose run is in flight: without this, a due
        // job would have a skipped "already running" record appended on every
        // tick while the run is active (ledger spam; observed 29x on 08-18).
        if (inflight.has(job.id)) continue
        const nowMs = Date.now()
        // Retry branch: a failed attempt left a persisted retryState. While
        // waiting, the job is skipped entirely (no double-fire). When the
        // `until` instant arrives, fire the next attempt.
        if (job.retryState) {
          if (Date.parse(job.retryState.until) > nowMs) continue
          const rs = job.retryState
          const live = store.getJob(job.id)
          if (live) store.upsertJob({ ...live, retryState: undefined, updatedAt: nowIso() })
          ctx.logger.info(
            `[dsh-scheduler] retry attempt ${rs.attempt} for job "${job.name}" (${job.id}) `
            + `trigger=${rs.triggerKind} scheduledFor=${rs.scheduledFor}`,
          )
          runJob({ ...job, retryState: undefined }, rs.triggerKind, rs.scheduledFor, rs.attempt)
          continue
        }
        if (!job.nextRunAt || Date.parse(job.nextRunAt) > nowMs) continue
        // Dispatch jitter: a due scheduled occurrence first waits out a random
        // delay in [0, jitterMax] (per-job trigger.jitterMaxMs, else the global
        // dispatchJitterMaxMs; 0 disables). In-memory only: on host restart the
        // delay re-rolls, which is fine — jitter is a spread, not a contract.
        // Retry attempts and manual triggers bypass jitter (they call runJob
        // directly and never reach here with a fresh nextRunAt).
        const jitterMax = job.trigger?.jitterMaxMs ?? cfg.dispatchJitterMaxMs
        if (jitterMax > 0) {
          const pending = jitterPending.get(job.id)
          if (pending === undefined) {
            const fireAt = nowMs + Math.floor(Math.random() * jitterMax)
            jitterPending.set(job.id, fireAt)
            ctx.logger.info(
              `[dsh-scheduler] job "${job.name}" (${job.id}) due at ${job.nextRunAt} `
              + `waiting jitter +${Math.round((fireAt - nowMs) / 1000)}s`,
            )
            continue
          }
          if (pending > nowMs) continue
          jitterPending.delete(job.id)
        }
        const decision = decideCatchUp(job, cfg, nowMs)
        if (decision.action === 'skip') {
          const next = computeNextRun(job, now)
          store.appendRun({
            id: newId('run'), jobId: job.id, triggerKind: 'scheduled', scheduledFor: job.nextRunAt, evt: 'skipped',
            status: 'skipped', startedAt: nowIso(), completedAt: nowIso(),
            error: `catch-up skipped (late by ${Math.round(decision.latenessMs / 1000)}s > ${Math.round(cfg.maxLatenessMs / 1000)}s)`,
          })
          store.upsertJob({
            ...job,
            nextRunAt: next ? new Date(next).toISOString() : null,
            updatedAt: nowIso(),
          })
          ctx.logger.info(
            `[dsh-scheduler] job "${job.name}" (${job.id}) missed occurrence skipped `
            + `(late by ${Math.round(decision.latenessMs / 1000)}s, max ${Math.round(cfg.maxLatenessMs / 1000)}s)`,
          )
          continue
        }
        // 当日首次触发次数上限（跑飞保护）。
        // 位置刻意留在**派发前的最后一道闸**：前面的 catch-up 判据先决定"这次
        // occurrence 还算不算数"，这里只决定"今天还许不许再起子进程"。
        // 处置方式照抄 catch-up skip —— **必须推进 nextRunAt**：否则作业一直处于
        // due 状态，tick 每拍都会再判一次，账本会被自己的 skip 刷屏（那正是要防的
        // 跑飞的另一种形态）。手动触发（operator 意图）与重试（已由 maxAttempts
        // 界定）不经过这里。
        // 500 条上限远大于 cap 的合法上限（96），只为"够用且不整表折叠"。
        // ⚠️ 未配置就**不读台账**：`listRuns` 会整份读+折叠 runs.jsonl（生产实测
        // 3.7MB/5370 行 ≈20ms），而 tick 里每个 due 作业都会走到这里 —— 12 个作业同时
        // due 就是 240ms 白花在锁内。判据是"配了才检查"，不是"检查完再决定"。
        const capDecision = job.maxRunsPerDay
          ? runCapDecision(job, store.listRuns(job.id, 500), nowMs)
          : { skip: false, used: 0, cap: 0 }
        if (capDecision.skip) {
          const { used, cap } = capDecision
          const next = computeNextRun(job, now)
          store.appendRun({
            id: newId('run'), jobId: job.id, triggerKind: 'scheduled', scheduledFor: job.nextRunAt,
            evt: 'skipped', status: 'skipped', startedAt: nowIso(), completedAt: nowIso(),
            skippedReason: 'max_runs_per_day',
            runsToday: used, maxRunsPerDay: cap,
            error: `daily run cap reached (${used}/${cap} runs today)`,
          })
          store.upsertJob({
            ...job,
            nextRunAt: next ? new Date(next).toISOString() : null,
            updatedAt: nowIso(),
          })
          ctx.logger.warn(
            `[dsh-scheduler] job "${job.name}" (${job.id}) hit maxRunsPerDay=${cap} `
            + `(${used} run(s) today); occurrence ${job.nextRunAt} skipped`,
          )
          continue
        }
        runJob(job, 'scheduled', job.nextRunAt)
      }
    } finally {
      store.releaseLock()
    }
    scheduleWake()
  }

  function scheduleWake() {
    if (stopping) return
    clearTimeout(wakeTimer)
    const now = Date.now()
    let earliest = null
    for (const job of store.loadJobs()) {
      if (job.enabled === false || job.state === 'paused' || job.state === 'completed' || !job.nextRunAt) continue
      const t = Date.parse(job.nextRunAt)
      if (earliest === null || t < earliest) earliest = t
    }
    // A jitter-pending occurrence must wake exactly when its random delay
    // elapses; otherwise we would busy-poll every 500ms while it waits.
    for (const fireAt of jitterPending.values()) {
      if (earliest === null || fireAt < earliest) earliest = fireAt
    }
    if (earliest === null) return
    const delay = Math.min(Math.max(earliest - now, 500), MAX_TIMER_DELAY_MS)
    wakeTimer = setTimeout(() => tick(), delay)
  }

  function start() {
    if (!defaultEntry) {
      ctx.logger.warn(
        `[dsh-scheduler] ${CLI_ENTRY_REMEDY}——插件已加载，但每次运行会在 preflight 阶段失败并记一行 failed`
        + '（不再让插件加载即抛异常拖掉整棵插件树）',
      )
    }
    ctx.logger.info(
      `[dsh-scheduler] started: dataDir=${cfg.dataDir} cli=${defaultEntry?.source ?? 'UNRESOLVED'} `
      + `maxConcurrent=${cfg.maxConcurrent} timeout=${Math.round(cfg.timeoutMs / 1000)}s `
      + `killGrace=${Math.round(cfg.killGraceMs / 1000)}s breaker=${cfg.maxConsecutiveFailures} `
      + `retry=${cfg.maxAttempts}x/${Math.round(cfg.retryDelayMs / 1000)}s `
      + `catchUp=${cfg.catchUpPolicy}${cfg.catchUpPolicy === 'skip' ? ` maxLateness=${Math.round(cfg.maxLatenessMs / 1000)}s` : ''} `
      + `jitter=${cfg.dispatchJitterMaxMs > 0 ? `${Math.round(cfg.dispatchJitterMaxMs / 1000)}s` : 'off'}`,
    )
    cleanupStaleOverrides()
    tick()
    tickTimer = setInterval(() => tick(), cfg.tickMs)
  }

  // ---- REST API -------------------------------------------------------------

  function sendJson(res, status, json) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(json, null, 2))
  }

  async function readBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      chunks.push(chunk)
      size += chunk.length
      if (size > 1_000_000) throw new Error('request body too large')
    }
    const text = Buffer.concat(chunks).toString('utf8')
    return text ? JSON.parse(text) : {}
  }

  function respond(res, status, json) {
    sendJson(res, status, json)
  }

  async function routeStatus(res) {
    const jobs = store.loadJobs()
    respond(res, 200, {
      ok: true,
      lastTickAt,
      lockHeld: existsSync(store.lockPath),
      lockProblem: lastTickProblem,
      inflight: [...inflight.entries()].map(([jobId, runId]) => ({ jobId, runId })),
      jobCount: jobs.length,
      enabledCount: jobs.filter((j) => j.enabled && j.state !== 'paused' && j.state !== 'completed').length,
      dataDir: cfg.dataDir,
      harnessDir: cfg.harnessDir,
      cliEntry: defaultEntry?.source ?? null,
      cliError: defaultEntry ? null : CLI_ENTRY_REMEDY,
      maxConcurrent: cfg.maxConcurrent,
      timeoutMs: cfg.timeoutMs,
      killGraceMs: cfg.killGraceMs,
      tickMs: cfg.tickMs,
      maxConsecutiveFailures: cfg.maxConsecutiveFailures,
      maxAttempts: cfg.maxAttempts,
      retryDelayMs: cfg.retryDelayMs,
      catchUpPolicy: cfg.catchUpPolicy,
      maxLatenessMs: cfg.maxLatenessMs,
      maxRuns: cfg.maxRuns,
      assertTimeoutMs: cfg.assertTimeoutMs,
      dispatchJitterMaxMs: cfg.dispatchJitterMaxMs,
      // Per-job health: the fields an audit needs without opening the ledger —
      // how old the last run is, whether it is failing, and how late it
      // actually fired (macOS sleep drift is invisible otherwise).
      jobs: jobs.map((j) => ({
        id: j.id,
        name: j.name,
        enabled: j.enabled,
        state: j.state,
        trigger: j.trigger.kind === 'cron' ? j.trigger.expression : `${j.trigger.kind}:${j.trigger.expression}`,
        nextRunAt: j.nextRunAt ?? null,
        lastRunAt: j.lastRunAt ?? null,
        lastStatus: j.lastStatus ?? null,
        lastRunAgeMs: j.lastRunAt ? Date.now() - Date.parse(j.lastRunAt) : null,
        runCount: j.runCount ?? 0,
        consecutiveFailures: j.consecutiveFailures ?? 0,
        lastDispatchLatencyMs: j.lastDispatchLatencyMs ?? null,
        assertCmd: j.assertCmd ?? null,
      })),
    })
  }

  async function routeListJobs(res) {
    const jobs = store.loadJobs()
    respond(res, 200, { count: jobs.length, results: jobs })
  }

  async function routeCreateJob(res, req) {
    const input = await readBody(req)
    const fields = normalizeJob(input)
    const now = Date.now()
    const next = fields.enabled ? computeNextRun({ trigger: fields.trigger }, now) : null
    const job = {
      id: newId('job'),
      ...fields,
      state: fields.enabled ? (next === null ? 'completed' : 'scheduled') : 'paused',
      nextRunAt: next ? new Date(next).toISOString() : null,
      lastRunAt: null,
      lastStatus: null,
      runCount: 0,
      consecutiveFailures: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    store.upsertJob(job)
    scheduleWake()
    respond(res, 201, { job, occurrences: previewTrigger(fields.trigger.kind, fields.trigger.expression, fields.trigger.timezone, 5) })
  }

  async function routeGetJob(res, id) {
    const job = store.getJob(id)
    if (!job) return respond(res, 404, { code: 'not_found', message: `job ${id} not found` })
    respond(res, 200, { job })
  }

  async function routeUpdateJob(res, id, req) {
    const existing = store.getJob(id)
    if (!existing) return respond(res, 404, { code: 'not_found', message: `job ${id} not found` })
    const input = await readBody(req)
    const fields = normalizeJob(input, existing)
    const now = Date.now()
    const wasPaused = existing.state === 'paused' || existing.enabled === false
    const recompute = wasPaused || input.trigger !== undefined || input.prompt !== undefined || input.name !== undefined
    const next = fields.enabled
      ? (recompute ? computeNextRun({ trigger: fields.trigger }, now) : existing.nextRunAt ? Date.parse(existing.nextRunAt) : null)
      : existing.nextRunAt
    const job = {
      ...existing,
      ...fields,
      state: fields.enabled ? (next === null && fields.trigger.kind === 'once' ? 'completed' : 'scheduled') : 'paused',
      nextRunAt: next ? new Date(next).toISOString() : null,
      updatedAt: nowIso(),
    }
    // Explicit-clears: normalizeJob omits keys it cleared, but {...existing}
    // would then resurrect them — delete instead so null truly removes.
    // 白名单表见 EXPLICIT_CLEAR_KEYS（漏一个 = 那个字段的回滚静默失效）。
    applyExplicitClears(job, input, fields)
    store.upsertJob(job)
    scheduleWake()
    respond(res, 200, { job })
  }

  async function routeDeleteJob(res, id) {
    if (!store.deleteJob(id)) return respond(res, 404, { code: 'not_found', message: `job ${id} not found` })
    scheduleWake()
    respond(res, 200, { id, deleted: true })
  }

  async function routeTriggerJob(res, id) {
    const job = store.getJob(id)
    if (!job) return respond(res, 404, { code: 'not_found', message: `job ${id} not found` })
    runJob(job, 'manual', nowIso())
    respond(res, 202, { id, accepted: true })
  }

  async function routePauseJob(res, id) {
    const job = store.getJob(id)
    if (!job) return respond(res, 404, { code: 'not_found', message: `job ${id} not found` })
    store.upsertJob({ ...job, enabled: false, state: 'paused', updatedAt: nowIso() })
    scheduleWake()
    respond(res, 200, { id, state: 'paused' })
  }

  async function routeResumeJob(res, id) {
    const job = store.getJob(id)
    if (!job) return respond(res, 404, { code: 'not_found', message: `job ${id} not found` })
    const now = Date.now()
    const next = computeNextRun(job, now)
    store.upsertJob({
      ...job,
      enabled: true,
      state: next === null && job.trigger.kind === 'once' ? 'completed' : 'scheduled',
      nextRunAt: next ? new Date(next).toISOString() : job.nextRunAt,
      // **resume = 重置熔断计数**（2026-11-18）。原来不清，于是人工确认修好并 resume 之后
      // consecutiveFailures 仍停在阈值（实测 5），下一次失败立刻再次熔断 —— 让人误判
      // "修了没用"。上一次的暂停原因不丢，移到 lastPausedReason/lastPausedAt 留档。
      consecutiveFailures: 0,
      ...(job.pausedReason ? { lastPausedReason: job.pausedReason, lastPausedAt: job.pausedAt ?? null } : {}),
      pausedReason: null,
      pausedAt: null,
      updatedAt: nowIso(),
    })
    scheduleWake()
    respond(res, 200, { id, state: 'scheduled' })
  }

  async function routeJobRuns(res, id, url) {
    const limit = Number(url.searchParams.get('limit') ?? 50)
    // In-flight awareness comes from the store's inflightProvider.
    respond(res, 200, { jobId: id, runs: store.listRuns(id, Math.min(Math.max(limit, 1), 200)) })
  }

  async function routePreview(res, url) {
    const kind = url.searchParams.get('kind') ?? ''
    const expression = url.searchParams.get('expression') ?? ''
    const timezone = url.searchParams.get('timezone') ?? 'local'
    const n = Number(url.searchParams.get('n') ?? 5)
    try {
      const occurrences = previewTrigger(kind, expression, timezone, Math.min(Math.max(n, 1), 20))
      respond(res, 200, { trigger: { kind, expression, timezone }, occurrences })
    } catch (error) {
      respond(res, 400, { code: 'invalid_trigger', message: renderThrown(error) })
    }
  }

  // /plugins/<id>/status 统一约定（2026-08-23）：内部状态只读折叠（exact 独立路由）
  // ⚠️ 必须持有 disposer 并在生命周期清理里释放（2026-10-05 实证）：本行原先没有
  // 释放路径，config-only 重放时旧实例的这条路由残留，新实例注册即抛
  // "webserver: duplicate exact route \"/plugins/dsh-scheduler/status\""，整次
  // reapply 被放弃 ⇒ 旧实例的 prefix 路由（/scheduler，GUI tab 与 REST API 都走它）
  // 已被拆掉、tick 循环已停，而这条 status 路由仍用旧闭包应答（lastTickAt 冻结）
  // —— 表现为「调度器假活：状态接口 200，但任务永不再触发」。
  const disposeStatusRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-scheduler/status',
    handler: (_req, r) => {
      const jobs = store.loadJobs()
      respond(r, 200, {
        ok: true,
        plugin: 'dsh-scheduler',
        // version = 磁盘上的 package.json；loadedVersion = 本进程启动时加载的那份。
        // 两者不等说明"代码改了但宿主还没重启"（见 LOADED_VERSION 的长注释）。
        version: pluginVersion(),
        loadedVersion: LOADED_VERSION,
        // 两轴折叠（2026-11-18）：调度轴（enabled/paused/completed，互斥完备）与
        // 故障轴（active-failing / auto-paused-failing / manual-paused-unresolved）。
        // `failing` 保留为三个失败态之和：旧消费方读它，改名会让人"看不见"；
        // 但它不再是唯一读数 —— 只看它无法区分"还在烧钱"与"已被熔断停掉但故障未解决"。
        counts: {
          ...countsOf(jobs),
          inflight: inflight.size,
          // 交付面：跟踪投递的 job 数 / 最近一次**该发而没发**的 job 数 / 有意静默的
          // job 数。assertCmd 只看报告文件，这是唯一能看出「发了几条」的计数
          // （2026-10-03 复盘）。skipped 是合法状态，不能混进 missing。
          notifyJobs: jobs.filter((j) => j.notify).length,
          pushMissing: [...pushState.values()].filter((v) => v.status === 'missing').length,
          pushSkipped: [...pushState.values()].filter((v) => v.status === 'skipped').length,
        },
        lastError: null,
        detail: {
          lastTickAt,
          lockHeld: existsSync(store.lockPath),
          lockProblem: lastTickProblem,
          // CLI 解析诊断：解析失败时插件照常加载（不拖垮插件树），问题在这里与
          // 每次运行的 failed 台账行里可见 —— /plugins/<id>/status 是工具查询面。
          cliEntry: defaultEntry?.source ?? null,
          cliError: defaultEntry ? null : CLI_ENTRY_REMEDY,
          maxRuns: cfg.maxRuns,
          assertTimeoutMs: cfg.assertTimeoutMs,
          deliveryStateDir: cfg.deliveryStateDir,
          lastPush: Object.fromEntries(pushState),
          jobs: jobs.map((j) => ({
            id: j.id,
            name: j.name,
            state: j.state,
            enabled: j.enabled,
            nextRunAt: j.nextRunAt ?? null,
            lastRunAt: j.lastRunAt ?? null,
            lastStatus: j.lastStatus ?? null,
            lastRunAgeMs: j.lastRunAt ? Date.now() - Date.parse(j.lastRunAt) : null,
            consecutiveFailures: j.consecutiveFailures ?? 0,
            ...healthOf(j),
            lastDispatchLatencyMs: j.lastDispatchLatencyMs ?? null,
            assertCmd: Boolean(j.assertCmd),
            notify: j.notify ?? null,
          })),
        },
      })
    },
  })

  const server = ctx.webServer.register({
    kind: 'prefix',
    path: '/scheduler',
    handler: async (req, r) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'
      const parts = url.pathname.split('/').filter(Boolean) // [scheduler, jobs?, id?, action?]
      try {
        // 每条路由都必须 `return await`：这些 handler 都是 async，同步 `return promise`
        // 不会把 rejection 交给下面的 catch —— 校验失败（缺 name/坏 cron）会变成
        // 逃逸的 rejection（宿主侧表现为请求失败），而不是设计好的 400 invalid_input。
        if (method === 'GET' && (url.pathname === '/scheduler' || url.pathname === '/scheduler/status')) return await routeStatus(r)
        if (method === 'GET' && url.pathname === '/scheduler/jobs') return await routeListJobs(r)
        if (method === 'GET' && url.pathname === '/scheduler/preview') return await routePreview(r, url)
        if (method === 'POST' && url.pathname === '/scheduler/jobs') return await routeCreateJob(r, req)
        if (parts.length >= 3 && parts[0] === 'scheduler' && parts[1] === 'jobs') {
          const id = parts[2]
          const action = parts[3]
          if (!action && method === 'GET') return await routeGetJob(r, id)
          if (!action && method === 'PATCH') return await routeUpdateJob(r, id, req)
          if (!action && method === 'DELETE') return await routeDeleteJob(r, id)
          if (action === 'trigger' && method === 'POST') return await routeTriggerJob(r, id)
          if (action === 'pause' && method === 'POST') return await routePauseJob(r, id)
          if (action === 'resume' && method === 'POST') return await routeResumeJob(r, id)
          if (action === 'runs' && method === 'GET') return await routeJobRuns(r, id, url)
        }
        return respond(r, 404, { code: 'not_found', message: `${method} ${url.pathname}` })
      } catch (error) {
        const status = error instanceof CronParseError || /required|invalid|too large/.test(renderThrown(error)) ? 400 : 500
        return respond(r, status, { code: status === 400 ? 'invalid_input' : 'internal_error', message: renderThrown(error) })
      }
    },
  })

  ctx.effect(() => {
    start()
    return () => {
      stopping = true
      clearInterval(tickTimer)
      clearTimeout(wakeTimer)
      server()
      disposeStatusRoute()
      // Let in-flight headless children exit naturally; the web drain owns the
      // process boundary.
    }
  }, 'dsh-scheduler.lifecycle()')
}
