import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { isolate, KEY } from '../helpers/isolate'

// 模型调用日志与事件日志的开关：LLM 日志缺省不写，事件日志缺省跟随是否加密，都可显式指定、运行期改
const { project } = isolate('logs-switch')

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getConfManager } = require('../../src/manager/ConfManager') as typeof import('../../src/manager/ConfManager')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { logEvent, logLLMRequest, getLatestLLMLogFilePath } = require('../../src/util/logLLM') as typeof import('../../src/util/logLLM')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { flushLinesSync } = require('../../src/util/lineWriter') as typeof import('../../src/util/lineWriter')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getEventDir, getLLMLogsDir } = require('../../src/util/savePath') as typeof import('../../src/util/savePath')

const cm = getConfManager()

const countLines = (dir: string): number => {
  if (!existsSync(dir)) return 0
  return readdirSync(dir)
    .filter(file => file.endsWith('.log'))
    .reduce((n, file) => n + readFileSync(join(dir, file), 'utf8').trim().split('\n').filter(Boolean).length, 0)
}
const eventLines = () => countLines(getEventDir())
const llmLines = () => countLines(getLLMLogsDir())

test('没传密钥：LLM 日志缺省不写，事件日志照常写', async () => {
  await cm.setCoreConfig({ workingDir: project })
  assert.equal(cm.getCoreConfig()?.disableLLMLog, true)
  assert.equal(cm.getCoreConfig()?.disableEventLog, false)

  logEvent('input:received', { content: 'hi' }, 's1')
  logLLMRequest({ model: 'm', messages: [] }, 's1')
  flushLinesSync()
  assert.equal(eventLines(), 1)
  assert.equal(llmLines(), 0)
  assert.equal(existsSync(getLLMLogsDir()), false, 'LLM 日志缺省连目录都不建')
})

test('传了密钥：两个开关缺省都关，目录也不新建', async () => {
  const before = eventLines()
  await cm.setCoreConfig({ workingDir: project, encryption: { key: KEY } })
  assert.equal(cm.getCoreConfig()?.disableLLMLog, true)
  assert.equal(cm.getCoreConfig()?.disableEventLog, true)
  assert.equal((cm.getCoreConfig() as Record<string, unknown>).encryption, undefined, '密钥不进 coreConfig')

  logEvent('input:received', { content: 'secret' }, 's1')
  logLLMRequest({ model: 'm', messages: [{ role: 'user', content: 'secret' }] }, 's1')
  flushLinesSync()
  assert.equal(eventLines(), before)
  assert.equal(llmLines(), 0)
})

test('传了密钥但显式打开，或运行期改开关：下一条立即生效', async () => {
  await cm.setCoreConfig({ workingDir: project, encryption: { key: KEY }, disableEventLog: false })
  assert.equal(cm.getCoreConfig()?.disableEventLog, false)
  assert.equal(cm.getCoreConfig()?.disableLLMLog, true, '没显式写的那个仍按缺省')

  const before = eventLines()
  logEvent('x', {}, 's1')
  flushLinesSync()
  assert.equal(eventLines(), before + 1)

  cm.updateCoreConfig({ disableEventLog: true })
  logEvent('x', {}, 's1')
  flushLinesSync()
  assert.equal(eventLines(), before + 1)

  cm.updateCoreConfig({ disableEventLog: false })
  logEvent('x', {}, 's1')
  flushLinesSync()
  assert.equal(eventLines(), before + 2)
})

test('LLM 日志显式传 false 才写，运行期也能关掉', async () => {
  await cm.setCoreConfig({ workingDir: project, disableLLMLog: false })
  logLLMRequest({ model: 'm', messages: [] }, 's1')
  flushLinesSync()
  assert.equal(llmLines(), 1)

  cm.updateCoreConfig({ disableLLMLog: true })
  logLLMRequest({ model: 'm', messages: [] }, 's1')
  flushLinesSync()
  assert.equal(llmLines(), 1)
})

test('latest_llm.log：默认仅主会话覆写单行完整请求，图片 base64 脱敏，非主会话不写', async () => {
  await cm.setCoreConfig({ workingDir: project })
  const latestPath = getLatestLLMLogFilePath()
  if (existsSync(latestPath)) unlinkSync(latestPath)

  // 非主会话（快速模型 / 压缩 / 子代理，isMainSession=false）不写
  logLLMRequest({ model: 'quick', messages: [{ role: 'user', content: 'hi' }] }, 's1', false)
  flushLinesSync()
  assert.equal(existsSync(latestPath), false)

  // 第一次主会话调用：写入完整 body，图片 base64 替换占位且不改原对象
  const imgBody = {
    model: 'main-1',
    system: [{ type: 'text', text: 'sys' }],
    tools: [{ name: 'view_file' }],
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'first' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA1234' } },
      ],
    }],
  }
  logLLMRequest(imgBody, 's1', true)
  flushLinesSync()

  assert.equal(existsSync(latestPath), true)
  const firstRaw = readFileSync(latestPath, 'utf8')
  const firstLines = firstRaw.trim().split('\n')
  assert.equal(firstLines.length, 1)
  const m1 = firstLines[0].match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\](.+)$/)
  assert.ok(m1, '行格式为 [YYYY-MM-DD HH:mm:ss]{body}')
  const parsed1 = JSON.parse(m1[2])
  assert.equal(parsed1.model, 'main-1')
  assert.deepEqual(parsed1.tools, [{ name: 'view_file' }])
  assert.equal(parsed1.messages[0].content[1].source.data, '<image 8 bytes>')
  assert.equal(imgBody.messages[0].content[1].source.data, 'AAAA1234', '原请求对象不被修改')

  // 第二次主会话调用：覆写原文件，始终只有一行
  logLLMRequest({ model: 'main-2', messages: [{ role: 'user', content: 'second' }] }, 's2', true)
  flushLinesSync()

  const secondLines = readFileSync(latestPath, 'utf8').trim().split('\n')
  assert.equal(secondLines.length, 1)
  const m2 = secondLines[0].match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\](.+)$/)
  assert.ok(m2)
  assert.equal(JSON.parse(m2[2]).model, 'main-2')
})

test('latest_llm.log：打开全量日志（disableLLMLog=false）或开启加密时不写', async () => {
  const latestPath = getLatestLLMLogFilePath()
  if (existsSync(latestPath)) unlinkSync(latestPath)

  // disableLLMLog: false（已全量打印）不重复写 latest_llm.log
  await cm.setCoreConfig({ workingDir: project, disableLLMLog: false })
  logLLMRequest({ model: 'full', messages: [{ role: 'user', content: 'hi' }] }, 's1', true)
  flushLinesSync()
  assert.equal(existsSync(latestPath), false)

  // 开启加密：即使 disableLLMLog 为 true 且为主会话也不落明文 latest_llm.log
  await cm.setCoreConfig({ workingDir: project, encryption: { key: KEY } })
  logLLMRequest({ model: 'enc', messages: [{ role: 'user', content: 'secret' }] }, 's1', true)
  flushLinesSync()
  assert.equal(existsSync(latestPath), false)
})
