/**
 * dsh-onebot-channel
 *
 * 把 QQ 私聊 / 群聊里「叫到机器人」的消息转成 DSH 会话里的用户消息，唤醒会话跑一个回合；
 * 并提供 qq_send 工具把回复发回 QQ。
 *
 * 私聊：所有在监听集合里的好友（peerUin ∪ routes.private 的键）的消息都会投递。
 * 群聊：只投递【@ 到自己】的消息（groupOnlyWhenAt），其余只更新游标、不打扰。
 *
 * 身份规则：ownerUin 是用户本人的 QQ。群消息一律标「用户本人」或「群友「昵称」（不是用户本人）」，
 * 上下文里的历史发言也逐条打标 —— agent 分不清谁是谁，就会把群友的话当成用户的指令。
 *
 * 模块划分（lib/）：
 *   env.js      数据目录、日志（带轮转）、宿主服务取用
 *   config.js   配置 + 旧单路由字段的一次性迁移
 *   state.js    轮询游标持久化（按 QQ 号/群分游标）
 *   onebot.js   OneBot HTTP 调用 + 消息段解析
 *   split.js    回复分条（纯函数，可单测）
 *   images.js   QQ 图片 -> 附件库 + 人看的副本
 *   title.js    从落盘会话日志抠标题（zstd 多帧）
 *   sessions.js 会话列表 + 冷启动（AgentRegistry.resume）
 *   deliver.js  路由查询 + 投递（agent.followup）
 *   outbound.js 回复转发回 QQ（每会话一个待转发队列）
 *   poll.js     私聊 / 群聊轮询循环（自调度防重入）+ 消息处理（WS 与轮询共用）
 *   ws.js       OneBot 正向 WebSocket 事件推送（入站实时化，断线自动重连）
 *   health.js   OneBot 探活门控 + 错误分级（分清「门没开」和「门开着但出错」）
 *   snowluma.js 从 SnowLuma 本地配置里自动发现 WS 接入点（省得手抄 token）
 *   api.js      设置页 API（/api/qq-bridge/*）
 *   tool.js     qq_send 工具注册
 *   sendapi.js  AI 主动发消息的本地 HTTP 接口
 *
 * 设计约束（都是踩过的坑）：
 * 1. 游标以时间戳为主 —— 私聊/群聊都曾踩过 message_seq 不可信（私聊两套编号混用；
 *    群聊 NapCat seq 会被历史消息推大、非单调），现在用时间戳 + message_id 去重：
 *      私聊的 message_seq 是两套编号混着的（自己发的 71xx 连续、对方发的 50xxx/20xxx 跳号
 *      且不单调），拿它判新旧会误杀新消息（详见 lib/poll.js 的 isSeen 注释）；
 *      message_id 只用来做「相等」判断去重，绝不拿来比大小（可能是负数）。
 * 2. 宿主包一律动态 import 并带兜底，静态 import 失败会让整个插件加载不了；
 * 3. 必须声明 cordis inject（agents / tools / webServer / llm / sessions）：
 *    没声明的服务，ctx.get 会抛 "without inject"，表现就是设置页 0 个可选会话；
 * 4. 每一步都写 qq-bridge-load.log，出问题先看日志；
 * 5. 工具先注册、入站后启动：工具是出站能力，跟 QQ 登录无关，早点给 agent；
 *    入站（轮询 + WS）要等 OneBot 端点真的能应答了再起，否则满屏 timeout 噪音。
 */
import { note, serviceOf } from './env.js'
import { getConfig, loadConfig, saveConfig } from './config.js'
import { getState, loadState, saveState } from './state.js'
import { registerApi } from './api.js'
import { startGroupLoop, startPrivateLoop, handleWsEvent, drainMerge, startAmbient } from './poll.js'
import { flushOutbound } from './outbound.js'
import { startWs } from './ws.js'
import { waitForOneBotReady } from './health.js'
import { registerSendTool, registerSaveImageTool, registerEmojiSearchTool, registerHistoryTool, registerQzoneTool, registerCollectTool, registerFacePreviewTool, registerWaitTool, registerPassTool, registerCloseTool, registerRememberTool, registerBacklogTools, registerScheduleTool, registerForwardReadTool, registerPokeTool, registerSendForwardTool } from './tool.js'
import { takeForStep, peekForTarget, commitBacklogEntries, backlogBatchLimits } from './backlog.js'
import { reviewForDisplay } from './message-review.js'
import { startSendApi } from './sendapi.js'
import { startProactive, flushPersist as flushProactivePersist } from './proactive.js'
import { flushPersist as flushMemoryPersist } from './memory.js'
import { acquireInstanceLock, releaseInstanceLock } from './instance.js'
import { runBackfill } from './backfill.js'
import { startAcceptanceScheduler } from './schedule.js'
import { makeUserMessage } from './deliver.js'
import { ensureAgent } from './sessions.js'
import { isArchived } from './archive.js'

// 插件名 = 裸包名，必须和 package.json 的 name、cordis.patch.yml 里的 name、
// 以及**插件目录名**三者一致。
// DSH 按目录名去 node_modules 里找包（nearestPackage），并且会校验
// package.json 的 name 等于目录名 —— 对不上就跳过这个包，
// 浏览器侧拿不到 client bundle，设置页的「QQ 桥接」入口直接消失。
export const name = 'dsh-onebot-channel'
// 必须声明 inject：cordis 里没 inject 的服务，读 ctx.agents / ctx.tools 会直接抛
// "cannot get property X without inject"（上一版就是这么坏的）。
// sessions 是核心服务（dsh-session 提供），不声明的话 ctx.get('sessions') 会抛，
// 表现就是设置页「0 个可选会话」。
//
// 2026-11-02 补 agentPresets：
//   sessions.js 的 composeSetup 要它来把会话记录的 preset 重新挂到冷启动的 agent 上。
//   之前没声明 → serviceOf 取不到 → composeSetup 静默返回空 setup →
//   resume 出来的 agent **没有 preset**，工具只剩「全局插件」那一层
//   （qq_* / soul_* / screen_* / session_* 都在，但 read/write/glob/grep/pwsh 全没了）。
//   症状像插件坏了，其实只是冷启动时少挂了一个 preset，日志里还一个字都没有。
export const inject = ['agents', 'tools', 'webServer', 'connection', 'llm', 'sessions', 'attachments', 'agentPresets']

note('module', `loaded pid=${process.pid} node=${process.version}`)

/** 自动/恢复注入前对整批 backlog 做准入审查；返回模型可见文本。 */
async function reviewBacklogText(ctx, sessionId, batch, target) {
  if (getConfig().messageReviewEnabled !== true) return { text: batch.text, blocked: 0 }
  // 恢复批次有明确 target；pre-step 批次可能混合来源，只有同源时才带上
  // kind/peerId，避免把未知来源写成确定的群/私聊。
  const entries = Array.isArray(batch.entries) ? batch.entries : []
  const kinds = new Set(entries.map((entry) => String(entry?.kind ?? '')).filter((value) => value !== ''))
  const peers = new Set(entries.map((entry) => String(entry?.peerId ?? '')).filter((value) => value !== ''))
  const sourceKind = target?.kind === 'group' || target?.kind === 'private'
    ? target.kind
    : (kinds.size === 1 ? [...kinds][0] : 'backlog')
  const sourcePeer = target?.id !== undefined
    ? String(target.id)
    : (peers.size === 1 ? [...peers][0] : '')
  const reviewed = await reviewForDisplay(ctx, sessionId, [{
    id: `backlog:${sessionId}:${batch.count}`,
    text: batch.text,
    source: { kind: sourceKind, peerId: sourcePeer, senderUin: '', senderName: '', isOwner: false, isForward: false, hasAttachment: false }
  }], getConfig())
  return { text: String(reviewed.visible[0] ?? ''), blocked: Number(reviewed.blocked ?? 0) }
}

/** 汇总一批 backlog 条目里保存的图片块与来源标签。 */
function batchImages(batch) {
  const blocks = []
  const labels = []
  for (const entry of Array.isArray(batch?.entries) ? batch.entries : []) {
    if (Array.isArray(entry?.item?.imageBlocks)) blocks.push(...entry.item.imageBlocks)
    if (Array.isArray(entry?.item?.imageLabels)) labels.push(...entry.item.imageLabels)
  }
  return { blocks, labels }
}

/** schedule restore 从 backlog 切回 ambient/wake 时主动投递该 writer target 的积压。 */
export async function flushBacklogTarget(ctx, target) {
  const kind = target?.kind === 'group' || target?.kind === 'private' ? target.kind : ''
  const peerId = String(target?.id ?? '')
  if (kind === '' || peerId === '') return 0
  const route = getConfig()?.routes?.[kind]?.[peerId]
  const sessionId = String(route?.sessionId ?? '')
  if (sessionId === '') return 0
  if (isArchived(sessionId)) {
    note('readers', `restore backlog 跳过归档会话 ${sessionId}，队列保留`)
    return 0
  }
  const limits = backlogBatchLimits(getConfig())
  let delivered = 0
  let agent
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const batch = peekForTarget(sessionId, { kind, peerId, ...limits })
    if (batch.count === 0 || batch.text === '') break
    if (agent === undefined) {
      agent = await ensureAgent(ctx, sessionId)
      if (agent === undefined || agent === null || typeof agent.followup !== 'function') {
        note('readers', `restore backlog 无法投递 ${kind}:${peerId}：会话 ${sessionId} 没有可用 agent，队列保留`)
        return 0
      }
    }
    let batchText
    let reviewed
    try {
      reviewed = await reviewBacklogText(ctx, sessionId, batch, { kind, peerId })
      batchText = reviewed.text
    } catch (error) {
      note('readers', `restore backlog review failed ${kind}:${peerId}: ${error instanceof Error ? error.message : error}`)
      break
    }
    if (batchText.trim() === '') {
      note('readers', `restore backlog review 返回空文本 ${kind}:${peerId}，队列保留`)
      break
    }
    try {
      const images = reviewed.blocked > 0 ? { blocks: [], labels: [] } : batchImages(batch)
      await agent.followup(makeUserMessage(ctx, batchText, images.blocks, images.labels))
    } catch (error) {
      note('readers', `restore backlog followup 失败 ${kind}:${peerId}: ${error instanceof Error ? error.message : error}，队列保留`)
      break
    }
    const removed = commitBacklogEntries(batch.entries)
    delivered += removed
    note('readers', `restore backlog 已注入 ${kind}:${peerId} -> ${sessionId}：${removed} 条${batch.remaining > 0 ? `，剩余 ${batch.remaining} 条` : ''}${batch.droppedEarlier > 0 ? `，历史丢弃 ${batch.droppedEarlier} 条` : ''}`)
    if (removed === 0) break
    if (batch.remaining === 0) break
  }
  return delivered
}
/**
 * Slice 2：session 下一次进入 pre-step 时，把 backlog 队列里的消息注入进去。
 * 只注入 autoInject=true（backlog 模式）；muted 需要 qq_read 显式读取。
 */
function registerBacklogInjector(ctx) {
  if (typeof ctx.on !== 'function') return
  try {
    const dispose = ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision === null || decision === undefined || decision.kind !== 'enter') return decision
      const sessionId = String(payload?.agent?.id ?? '')
      if (sessionId === '') return decision
      const batch = takeForStep(sessionId, { config: getConfig(), ...backlogBatchLimits(getConfig()) })
      if (batch.count === 0 || batch.text === '') return decision
      let batchText
      let reviewed
      try {
        reviewed = await reviewBacklogText(ctx, sessionId, batch)
        batchText = reviewed.text
      } catch (error) {
        note('readers', `backlog review failed: ${error instanceof Error ? error.message : error}`)
        return decision
      }
      note('readers', `backlog 注入 ${sessionId}：${batch.count} 条`)
      const images = reviewed.blocked > 0 ? { blocks: [], labels: [] } : batchImages(batch)
      return { ...decision, messages: [...(decision.messages ?? []), makeUserMessage(ctx, batchText, images.blocks, images.labels)] }
    })
    if (typeof dispose === 'function') ctx.effect(() => dispose, 'dsh-onebot-channel: backlog pre-step injector')
    note('readers', 'backlog pre-step injector registered')
  } catch (error) {
    note('readers', `backlog injector register failed: ${error instanceof Error ? error.message : error}`)
  }
}

export function apply(ctx) {
  note('apply', `started pid=${process.pid}`)

  // 配置先加载（含旧路由迁移），状态随后（自洁要靠配置里的监听集合）
  loadConfig()
  loadState()
  const config = getConfig()

  // API 先注册：配置不全或被禁用时，设置页也得能打开来改
  try {
    registerApi(ctx)
  } catch (error) {
    note('api', `register threw ${error instanceof Error ? error.message : error}`)
  }

  try {
    if (!config.enabled) return note('apply', 'disabled by config')
    if (config.token === '' || Number(config.peerUin) <= 0) return note('apply', 'config incomplete (token/peerUin)')

    const timers = []
    // 各循环的停止函数。自调度循环的停止函数：setInterval 把间隔写死了，改设置页里的
    // pollMs 不生效，所以改成「跑完再排下一次」，每轮重新读配置。
    const stopFns = []
    // dispose 可能发生在「等 OneBot 就绪」这段异步等待里 —— 用它挡住等待结束后再起循环，
    // 否则插件已经被卸载了，循环却又被拉起来，变成没人管的野循环。
    let disposed = false

    // 一次性诊断：把 agent 注册表和每个会话是否「活着」写进日志，省得靠猜。
    try {
      const agents = serviceOf(ctx, 'agents')
      const keys = agents !== undefined && agents !== null && typeof agents.keys === 'function' ? Array.from(agents.keys()) : []
      note('diag', `agents=${agents === undefined || agents === null ? 'missing' : typeof agents} keys=[${keys.join(',')}]`)
      const sessions = serviceOf(ctx, 'sessions')
      const list = sessions !== undefined && sessions !== null && typeof sessions.list === 'function' ? sessions.list() ?? [] : []
      for (const session of list) {
        const id = String(session?.header?.id ?? session?.id ?? '')
        if (id === '') continue
        let live = false
        try {
          live = agents !== undefined && agents !== null && typeof agents.get === 'function' && Boolean(agents.get(id))
        } catch (error) {
          live = false
        }
        note('diag', `${id} live=${live} cwd=${session?.header?.cwd ?? ''}`)
      }
    } catch (error) {
      note('diag', `failed ${error instanceof Error ? error.message : error}`)
    }

    // ---------------- 工具注册（不等探活）----------------
    // 工具是**出站**能力：qq_send 往 QQ 发消息、qq_emoji_search 查表情……
    // 它们不依赖 QQ 那边先登录好，端点通不通都能注册。
    // 反过来，如果把它们也押在探活后面，QQ 迟迟不登录时 agent 就一个工具都看不到，
    // 会误判成「插件没装上」。所以先注册。
    void registerSendTool(ctx)
    void registerSaveImageTool(ctx)
    void registerEmojiSearchTool(ctx)
    // 2026-10-31 按用户要求下线三个工具（省每轮 token）：qq_msg_history / qq_qzone_post / qq_remember。
    // 2026-11-01 用户要求恢复 qq_qzone_post（发说说），另两个继续关着。
    // 函数定义仍留在 tool.js，需要时把对应行取消注释 + 重启 DSH 即可恢复。
    void registerHistoryTool(ctx)
    void registerQzoneTool(ctx)
    void registerCollectTool(ctx)
    void registerFacePreviewTool(ctx)
    // 节奏三件套（2026-10-29 加）：等 / 划走 / 收尾 —— 把「什么时候说话」还给她
    void registerWaitTool(ctx)
    void registerPassTool(ctx)
    void registerCloseTool(ctx)
    void registerBacklogTools(ctx)
    void registerScheduleTool(ctx)
    void registerForwardReadTool(ctx)
    void registerPokeTool(ctx)
    void registerSendForwardTool(ctx)
    // void registerRememberTool(ctx)
    // AI 主动发消息的本地接口，跟收发主链路互不影响
    startSendApi(stopFns)

    if (config.autoForwardReply !== false) {
      timers.push(setInterval(() => { void flushOutbound() }, 1000))
      note('out', '回复转发已启动')
    }

    // ---------------- 入站通路（等 OneBot 就绪）----------------
    // 轮询与 WS 都往协议端要数据。协议端在 QQ 登录完成之前根本不 listen，
    // 这时候硬启就是对着没开的门敲 —— 满屏 timeout 和 1006 断连，
    // 真正出问题时反而没法在日志里找。
    //
    // 所以先探活，等端点真的能应答了再放行入站。
    // 探活超时（默认 150s，覆盖实测的 ~2 分钟登录窗口）也照样放行：
    // 与其让桥接彻底不动，不如让它在轮询里自己重试（错误分级保证不吵）。
    void (async () => {
      const ready = await waitForOneBotReady({ timeoutMs: 150000 })
      if (disposed) {
        note('apply', 'disposed during probe，未启动入站通路')
        return
      }
      if (!ready) note('apply', 'OneBot 未就绪仍启动入站通路，交给轮询重试')

      // ---------------- 单实例锁（2026-10-28）----------------
      // 两个 DSH 各加载一份插件时，会各跑一套轮询 + WS，共享同一个 state 文件：
      // 游标被来回覆盖、同一条消息投两次、回复发两遍，而且日志里看不出来。
      // 抢不到锁的实例降级成「只出站」：工具和设置页照常（人还能改配置、还能让她发消息），
      // 只是不启动入站收发 —— 入站交给抢到锁的那个实例。
      const lock = acquireInstanceLock()
      if (!lock.ok) {
        note(
          'apply',
          `另一个实例已在收发（pid=${lock.otherPid}，起于 ${lock.at}）→ 本实例只注册工具与设置页，不启动轮询/WS`
        )
        return
      }

      // backlog 注入器要等抢到锁再注册：抢不到锁的实例不消费共享队列
      // （否则两个实例各自 pre-step 取走一半，消息就丢了）。
      registerBacklogInjector(ctx)

      // 定时接收模式也要等抢到锁再启动：scheduler 会写 config/state，
      // 抢不到锁的实例绝不能拿自己的陈旧内存覆盖磁盘。
      stopFns.push(startAcceptanceScheduler(ctx, {
        getConfig,
        getState,
        saveConfig,
        saveState,
        flushBacklog: (target) => flushBacklogTarget(ctx, target)
      }))

      // ---------------- 上线补历史（2026-10-28）----------------
      // 轮询每轮只拉 10 条，掉线期间攒的消息超过 10 条就会永久丢，而且游标直接跳过。
      // 所以先翻一遍「游标之后」的窗口，再交给常规轮询。
      // 失败不影响主链路：补历史是「尽量多捞」，捞不到就按老行为继续。
      if (config.backfillOnStart !== false) {
        try {
          await runBackfill(ctx)
        } catch (error) {
          note('backfill', `失败（不影响收发）：${error instanceof Error ? error.message : error}`)
        }
        if (disposed) {
          note('apply', 'disposed during backfill，未启动入站通路')
          return
        }
      }

      // ---------------- 私聊 ----------------
      // 无条件启动（每轮先看配置）：设置页新绑一个好友，保存后立刻开始轮询，不用重启 DSH。
      stopFns.push(startPrivateLoop(ctx))

      // ---------------- 群聊（仅 @ / ambient） ----------------
      stopFns.push(startGroupLoop(ctx))
      stopFns.push(startAmbient(ctx))

      // ---------------- WS 事件推送 ----------------
      // 放在轮询之后起：WS 断了还有轮询兜底（反过来就不行了）。
      // 没配到 wsUrl/wsToken 时它自己跳过，退回纯轮询模式，不影响收发。
      stopFns.push(startWs((event) => { void handleWsEvent(ctx, event) }))

      // ---------------- 主动搭话（0.9.0）----------------
      // 必须放在单实例锁之后：两个实例各跑一个钟，会各主动说一遍（同一条冷启动重复）。
      // 开关在配置里（默认关），关着的时候只是个每 60 秒看一眼的定时器，不发任何消息。
      stopFns.push(startProactive(ctx))
    })()

    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        disposed = true
        for (const stop of stopFns) {
          try {
            stop()
          } catch {}
        }
        for (const timer of timers) clearInterval(timer)
        // 池子里攒着还没放行的消息：这时候不能投（ctx 正在卸载），记一条日志再丢
        try {
          drainMerge()
        } catch {}
        // 主动搭话的状态有写节流（30s），卸载前 flush 一次防丢
        try {
          flushProactivePersist()
        } catch {}
        // 关系卡同理
        try {
          flushMemoryPersist()
        } catch {}
        // 让出实例锁：下一个实例（或重载后的自己）能立刻接管收发
        releaseInstanceLock()
        note('apply', 'disposed')
      })
    } else {
      for (const timer of timers) if (typeof timer.unref === 'function') timer.unref()
    }
  } catch (error) {
    note('apply', `THREW ${error instanceof Error ? error.stack ?? error.message : error}`)
  }
}
