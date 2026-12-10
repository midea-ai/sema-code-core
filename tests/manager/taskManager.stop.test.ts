import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { isolate, wait } from '../helpers/isolate'
import { applyEvent, createSnapshot, pendingBlocks } from '../../webui/shared/transcript'

isolate('task-manager-stop')

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getTaskManager } = require('../../src/manager/TaskManager') as typeof import('../../src/manager/TaskManager')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { EventBus } = require('../../src/events/EventSystem') as typeof import('../../src/events/EventSystem')

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()!()
  }
})

test('stopTask 停止后台 SubAgent：触发 abort、发 task:end(killed)，不反向 _notify 唤醒主对话', async () => {
  const sessionId = 'sess-stop-subagent'
  const notifications: string[] = []
  const taskEnds: any[] = []
  const bus = EventBus.getInstance()
  const onEnd = (d: any) => taskEnds.push(d)
  bus.on('task:end', onEnd, sessionId)

  const tm = getTaskManager()
  tm.setNotifyCallback(sessionId, (msg) => notifications.push(msg))
  cleanups.push(() => {
    bus.off('task:end', onEnd)
    tm.removeNotifyCallback(sessionId)
    tm.disposeSession(sessionId)
  })

  let capturedSignal: AbortSignal | undefined
  tm.spawnAgentTask(
    'agent-bg-1',
    sessionId,
    'background research',
    'toolu_agent_1',
    (ac) => new Promise((_resolve, reject) => {
      capturedSignal = ac.signal
      ac.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
    }),
    'Explore',
  )

  const stopped = tm.stopTask('agent-bg-1')
  await wait(20)

  assert.equal(stopped, true)
  assert.equal(capturedSignal?.aborted, true)
  assert.equal(tm.getTask('agent-bg-1')?.status, 'killed')
  assert.equal(taskEnds.length, 1)
  assert.equal(taskEnds[0].taskId, 'agent-bg-1')
  assert.equal(taskEnds[0].status, 'killed')
  assert.equal(notifications.length, 0, '手动 stopTask 不应反向 _notify 唤醒主对话')
})

test('webui transcript: 主对话中断与回 idle 保留运行中后台子代理的未决权限卡，子代理结束或 worker 退出时作废', () => {
  const snap = createSnapshot({
    sessionId: 'sess-ui-bg',
    workingDir: '/tmp',
    agentMode: 'Agent',
    permissionLevel: 'AutoEdit',
  })

  // 1) 启动后台子代理 + 前台子代理 + 主代理各自挂一张权限卡
  applyEvent(snap, 'task:agent:start', { taskId: 'bg-1', agent_type: 'Default', title: 'bg', instructions: 'run', background: true }, 1)
  applyEvent(snap, 'task:agent:start', { taskId: 'fg-1', agent_type: 'Default', title: 'fg', instructions: 'run', background: false }, 2)
  applyEvent(snap, 'tool:permission:request', { agentId: 'bg-1', toolId: 'perm-bg', toolName: 'run_shell', title: 'npm test', content: '', options: {} }, 3)
  applyEvent(snap, 'tool:permission:request', { agentId: 'fg-1', toolId: 'perm-fg', toolName: 'run_shell', title: 'ls', content: '', options: {} }, 4)
  applyEvent(snap, 'tool:permission:request', { agentId: 'main', toolId: 'perm-main', toolName: 'run_shell', title: 'pwd', content: '', options: {} }, 5)

  assert.deepEqual(pendingBlocks(snap).map(b => b.id).sort(), ['perm-bg', 'perm-fg', 'perm-main'])

  // 2) 主对话中断 + 转 idle：只作废主代理和前台子代理，后台子代理权限卡保持未决
  applyEvent(snap, 'session:interrupted', { agentId: 'main', content: 'interrupted' }, 6)
  applyEvent(snap, 'state:update', { state: 'idle' }, 7)
  assert.deepEqual(pendingBlocks(snap).map(b => b.id), ['perm-bg'])

  // 3) 前台子代理通过 task:transfer 转后台后，再挂权限卡也不被主对话中断作废
  applyEvent(snap, 'task:agent:start', { taskId: 'fg-to-bg', agent_type: 'Default', title: 'transfer', instructions: 'run', background: false }, 8)
  applyEvent(snap, 'task:transfer', { taskId: 'fg-to-bg', type: 'SubAgent', status: 'running' }, 9)
  applyEvent(snap, 'tool:permission:request', { agentId: 'fg-to-bg', toolId: 'perm-transfer', toolName: 'write_file', title: 'a.ts', content: '', options: {} }, 10)
  applyEvent(snap, 'session:interrupted', { agentId: 'main', content: 'interrupted' }, 11)
  assert.deepEqual(pendingBlocks(snap).map(b => b.id).sort(), ['perm-bg', 'perm-transfer'])

  // 4) 单个后台子代理结束时，作废该子代理内残留的未决权限卡，不影响另一个后台子代理
  applyEvent(snap, 'task:agent:end', { taskId: 'bg-1', status: 'interrupted', content: 'stopped' }, 12)
  assert.deepEqual(pendingBlocks(snap).map(b => b.id), ['perm-transfer'])

  // 5) worker 进程退出时，全部未决权限卡（含后台子代理）一并作废
  applyEvent(snap, 'session:interrupted', { agentId: 'main', content: 'worker exited', workerExited: true }, 13)
  assert.deepEqual(pendingBlocks(snap), [])
})

test('webui transcript: bgTasks 随 task:start / task:transfer / task:progress / task:end / cleared / workerExited 实时维护', () => {
  const snap = createSnapshot({
    sessionId: 'sess-ui-bgtasks',
    workingDir: '/tmp',
    agentMode: 'Agent',
    permissionLevel: 'AutoEdit',
  })

  applyEvent(snap, 'task:start', { taskId: 'sh-1', type: 'RunShell', command: 'npm run dev', status: 'running' }, 1)
  applyEvent(snap, 'task:start', { taskId: 'mcp-1', type: 'MCPTool', command: 'design/render', status: 'running', progress: 'step 1/3' }, 2)
  applyEvent(snap, 'task:transfer', { taskId: 'ag-1', type: 'SubAgent', command: 'explore codebase', agentType: 'Explore', status: 'running' }, 3)

  assert.equal(snap.bgTasks?.length, 3)
  assert.deepEqual(snap.bgTasks?.map(t => [t.taskId, t.type]), [
    ['sh-1', 'RunShell'],
    ['mcp-1', 'MCPTool'],
    ['ag-1', 'SubAgent'],
  ])

  // MCP 进度覆盖更新
  applyEvent(snap, 'task:progress', { taskId: 'mcp-1', progress: 'step 2/3' }, 4)
  assert.equal(snap.bgTasks?.find(t => t.taskId === 'mcp-1')?.progress, 'step 2/3')

  // 普通主对话中断不移除 bgTasks
  applyEvent(snap, 'session:interrupted', { agentId: 'main', content: 'interrupted' }, 5)
  assert.equal(snap.bgTasks?.length, 3)

  // 单个任务结束移除
  applyEvent(snap, 'task:end', { taskId: 'sh-1', status: 'completed', summary: 'RunShell "npm run dev" completed' }, 6)
  assert.deepEqual(snap.bgTasks?.map(t => t.taskId), ['mcp-1', 'ag-1'])

  // 清空会话清空 bgTasks
  applyEvent(snap, 'session:cleared', { sessionId: snap.sessionId }, 7)
  assert.equal(snap.bgTasks, undefined)

  // worker 退出清空 bgTasks
  applyEvent(snap, 'task:start', { taskId: 'sh-2', type: 'RunShell', command: 'sleep 60', status: 'running' }, 8)
  assert.equal(snap.bgTasks?.length, 1)
  applyEvent(snap, 'session:interrupted', { agentId: 'main', content: 'worker exited', workerExited: true }, 9)
  assert.equal(snap.bgTasks, undefined)
})
