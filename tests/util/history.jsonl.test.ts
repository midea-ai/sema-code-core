import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { isolate, writeFile } from '../helpers/isolate'
import type { Message } from '../../src/types/message'

const { project, root } = isolate('history-jsonl')
const { HistoryStore, __historyTestHooks } = require('../../src/util/historyStore') as typeof import('../../src/util/historyStore')
const { getProjectHistoryDir } = require('../../src/util/savePath') as typeof import('../../src/util/savePath')
const { loadHistory, saveHistory, closeHistory, resolveHistoryFile, deleteSessionHistory, deleteProjectHistory } = require('../../src/util/history') as typeof import('../../src/util/history')
const { historySessionIds, historyGroups } = require('../../src/util/historyFiles') as typeof import('../../src/util/historyFiles')
const dir = getProjectHistoryDir(project)
const message = (uuid: string, content = uuid): Message => ({ type: 'user', uuid: uuid as any, message: { role: 'user', content } })
const data = (messages: Message[]) => ({ messages, todos: [] })
const meta = (stem: string) => JSON.parse(readFileSync(stem + '.meta.json', 'utf8'))

test('append serializes only new messages; metadata-only and repeat saves leave message bytes untouched', () => {
  const store = new HistoryStore(join(dir, 'append'), 'append')
  let serializations = 0
  const first = message('1', '大'.repeat(100_000))
  Object.defineProperty(first, 'toJSON', { value() { serializations++; return { type: first.type, uuid: first.uuid, message: first.message } } })
  store.save(data([first]))
  const before = readFileSync(store.messagePath)
  const second = message('2', '含\n换行和 Unicode 😀')
  store.save(data([first, second]))
  assert.equal(serializations, 1)
  assert.deepEqual(readFileSync(store.messagePath).subarray(0, before.length), before)
  const inode = statSync(store.messagePath).ino
  const revision = meta(store.stem).revision
  store.save(data([first, second]))
  assert.equal(meta(store.stem).revision, revision)
  const mtime = statSync(store.messagePath).mtimeMs
  store.save({ ...data([first, second]), readFileTimestamps: { '/file': 42 } })
  assert.equal(statSync(store.messagePath).ino, inode)
  assert.equal(statSync(store.messagePath).mtimeMs, mtime)
  assert.equal(serializations, 1)
  assert.equal(meta(store.stem).committedBytes, statSync(store.messagePath).size)
  assert.equal(meta(store.stem).historyEpoch, 1)
  store.close()
})

test('same UUID and count with changed content rewrites; empty history is a real commit', () => {
  const store = new HistoryStore(join(dir, 'micro'), 'micro')
  store.save(data([message('same', 'large tool result')]))
  store.save(data([message('same', '<cleared>')]))
  assert.equal(meta(store.stem).historyEpoch, 2)
  assert.deepEqual(store.load().messages, [message('same', '<cleared>')])
  store.save(data([]))
  assert.equal(meta(store.stem).messageCount, 0)
  assert.equal(meta(store.stem).lastMessageUuid, null)
  assert.deepEqual(store.load().messages, [])
  store.close()
})

test('a message larger than the read chunk survives a load', () => {
  const store = new HistoryStore(join(dir, 'big-line'), 'big-line')
  const big = message('big', 'z'.repeat(3 * 1024 * 1024))
  store.save(data([message('before'), big, message('after')]), true)
  const loaded = store.load()
  assert.deepEqual(loaded.messages.map(m => m.uuid), ['before', 'big', 'after'])
  assert.equal((loaded.messages[1].message.content as string).length, 3 * 1024 * 1024)
  store.close()
})

test('pending rewrite marker makes the session rank as recent', () => {
  const groupsDir = join(dir, 'groups')
  mkdirSync(groupsDir, { recursive: true })
  for (const name of ['2025-01-01_old.meta.json', '2025-01-01_old.rewrite.json', '2025-01-02_new.meta.json']) {
    writeFile(join(groupsDir, name), '{}')
  }
  utimesSync(join(groupsDir, '2025-01-01_old.meta.json'), new Date('2025-01-01'), new Date('2025-01-01'))
  utimesSync(join(groupsDir, '2025-01-02_new.meta.json'), new Date('2025-01-02'), new Date('2025-01-02'))
  utimesSync(join(groupsDir, '2025-01-01_old.rewrite.json'), new Date('2025-03-01'), new Date('2025-03-01'))
  const groups = historyGroups(groupsDir)
  const old = groups.find(g => g.stem === '2025-01-01_old')!
  const fresh = groups.find(g => g.stem === '2025-01-02_new')!
  assert.equal(old.mtime, statSync(join(groupsDir, '2025-01-01_old.rewrite.json')).mtimeMs)
  assert.ok(old.mtime > fresh.mtime)
})

test('resume initializes append cursor without duplicating old messages', () => {
  const stem = join(dir, 'resume')
  const first = new HistoryStore(stem, 'resume')
  first.save(data([message('1')]))
  first.close()
  const reopened = new HistoryStore(stem, 'resume')
  const loaded = reopened.load()
  reopened.save(data([...loaded.messages, message('2')]))
  assert.equal(meta(stem).historyEpoch, 1)
  assert.deepEqual(reopened.load().messages.map(m => m.uuid), ['1', '2'])
  reopened.close()
})

test('uncommitted full lines and partial tails are excluded, then removed before append', () => {
  const store = new HistoryStore(join(dir, 'tail'), 'tail')
  store.save(data([message('1')]))
  appendFileSync(store.messagePath, JSON.stringify(message('uncommitted')) + '\n{"half":')
  const loaded = store.load()
  assert.deepEqual(loaded.messages.map(m => m.uuid), ['1'])
  store.save(data([...loaded.messages, message('2')]))
  assert.deepEqual(store.load().messages.map(m => m.uuid), ['1', '2'])
  store.close()
})

for (const boundary of ['append:messages', 'append:meta']) {
  test(`failed ${boundary} can be retried without duplicate messages`, () => {
    const store = new HistoryStore(join(dir, boundary.replace(':', '-')), boundary)
    const one = message('1'), two = message('2')
    store.save(data([one]))
    __historyTestHooks.afterStep = at => { if (at === boundary) throw new Error('injected disk failure') }
    try { assert.throws(() => store.save(data([one, two])), /injected/) }
    finally { __historyTestHooks.afterStep = undefined }
    store.save(data([one, two]))
    assert.deepEqual(store.load().messages.map(m => m.uuid), ['1', '2'])
    store.close()
  })
}

for (const boundary of ['rewrite:intent', 'rewrite:messages', 'rewrite:meta']) {
  test(`rewrite recovers after ${boundary}, including interrupted empty-history replacement`, () => {
    const id = boundary.replace(':', '-')
    const store = new HistoryStore(join(dir, id), id)
    store.save(data([message('old')]))
    __historyTestHooks.afterStep = at => { if (at === boundary) throw new Error('injected exit') }
    try { assert.throws(() => store.save(data([]), true), /injected/) }
    finally { __historyTestHooks.afterStep = undefined; store.close() }
    const reopened = new HistoryStore(join(dir, id), id)
    assert.deepEqual(reopened.load().messages, [])
    assert.equal(existsSync(reopened.stem + '.rewrite.json'), false)
    assert.equal(readdirSync(dir).some(f => f.startsWith(id + '.txn-')), false)
    reopened.close()
  })
}

test('v1 migration replaces same-name transcript using the legacy JSON as authority', async () => {
  const stem = join(dir, '2020-01-01_legacy')
  writeFile(stem + '.json', JSON.stringify(data([message('valid')])))
  writeFile(stem + '.jsonl', JSON.stringify(message('reverted-old-transcript')) + '\n')
  const loaded = await loadHistory('legacy', project)
  saveHistory('legacy', [...loaded.messages, message('new')], [], project)
  assert.equal(resolveHistoryFile('legacy', project).stem, stem)
  assert.equal(existsSync(stem + '.json'), false)
  assert.deepEqual((await loadHistory('legacy', project)).messages.map(m => m.uuid), ['valid', 'new'])
  closeHistory('legacy', project)
})

test('committed corruption never falls back to stale v1 or overwrites it as an empty conversation', async () => {
  saveHistory('corrupt', [message('new')], [], project, undefined, undefined, true)
  const stem = resolveHistoryFile('corrupt', project).stem
  closeHistory('corrupt', project)
  writeFile(stem + '.json', JSON.stringify(data([message('old')])) )
  truncateSync(stem + '.jsonl', 1)
  await assert.rejects(loadHistory('corrupt', project), { code: 'HISTORY_CORRUPT' })
  assert.equal(statSync(stem + '.jsonl').size, 1)
  assert.equal(existsSync(stem + '.json'), true)
})

test('invalid committed JSON is not silently skipped', () => {
  const store = new HistoryStore(join(dir, 'bad-line'), 'bad-line')
  store.save(data([message('a')]))
  const bytes = readFileSync(store.messagePath)
  bytes[0] = 33
  writeFileSync(store.messagePath, bytes)
  assert.throws(() => store.load(), { code: 'HISTORY_CORRUPT' })
  store.close()
})

test('subagents use their actual IDs, retain full images and cannot recreate files after clear', () => {
  const store = new HistoryStore(join(dir, 'children'), 'children')
  store.save(data([message('parent')]))
  assert.equal(existsSync(store.stem), false)
  const child = message('child')
  child.message.content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'encoded-image' } }]
  store.saveAgent('real-task_ID', [child])
  store.saveAgent('other-task_ID', [message('other')])
  assert.deepEqual(readdirSync(store.stem).sort(), ['other-task_ID.jsonl', 'real-task_ID.jsonl'])
  assert.deepEqual(JSON.parse(readFileSync(store.agentPath('real-task_ID'), 'utf8')), child)
  store.clearAgents()
  store.saveAgent('real-task_ID', [child, message('late')])
  assert.equal(existsSync(store.stem), false)
  store.saveAgent('new-task_ID', [message('new child')])
  assert.equal(existsSync(store.agentPath('new-task_ID')), true)
  store.close()
})

test('ownership discovery groups v1/v2/encryption/transactions into logical session IDs', () => {
  assert.deepEqual([...historySessionIds(['2026-11-25_s.meta.json', '2026-11-25_s.json', '2026-11-25_s.meta.json.enc', 'fixed.rewrite.json.enc', 'fixed.txn-1.meta.tmp', 's.attachments'])].sort(), ['fixed', 's'])
})

test('delete removes the child directory together with both main files', () => {
  saveHistory('delete-tree', [message('1')], [], project, undefined, undefined, true)
  const stem = resolveHistoryFile('delete-tree', project).stem
  writeFile(join(stem, 'real-agent.jsonl'), JSON.stringify(message('child')) + '\n')
  deleteSessionHistory('delete-tree', project)
  assert.equal(existsSync(stem), false)
  assert.equal(existsSync(stem + '.jsonl'), false)
  assert.equal(existsSync(stem + '.meta.json'), false)
})

test('legacy lock files (even with a live PID) never block loading', () => {
  const stem = join(dir, 'legacy-lock')
  const first = new HistoryStore(stem, 'legacy-lock')
  first.save(data([message('1')]))
  first.close()
  writeFile(stem + '.lock', JSON.stringify({ pid: process.pid, token: 'live-pid' }))
  writeFile(stem + '.lock.reclaim', JSON.stringify({ pid: process.pid, token: 'guard' }))
  const reopened = new HistoryStore(stem, 'legacy-lock')
  assert.deepEqual(reopened.load().messages.map(m => m.uuid), ['1'])
  reopened.close()
})

test('external meta change causes append to fall back to atomic rewrite without corrupting JSONL', () => {
  const stem = join(dir, 'external-change')
  const first = new HistoryStore(stem, 'external-change')
  const m1 = message('1', 'a'.repeat(500))
  const m2 = message('2', 'b'.repeat(500))
  first.save(data([m1, m2]))

  // 另一个写入者把历史重写/压缩成不同长度与 epoch
  const second = new HistoryStore(stem, 'external-change')
  second.load()
  second.save(data([message('compacted', 'short')]), true)
  second.close()

  // 原写入者继续追加：核对磁盘 meta 不一致，自动退回原子 rewrite 而非按旧偏移截断
  const m3 = message('3', 'next')
  first.save(data([m1, m2, m3]))
  const currentMeta = meta(stem)
  assert.ok(currentMeta.historyEpoch >= 3)
  assert.deepEqual(new HistoryStore(stem, 'external-change').load().messages.map(m => m.uuid), ['1', '2', '3'])
  first.close()
})

test('unchanged snapshot save does not overwrite newer history committed by another instance', () => {
  const stem = join(dir, 'noop-preserve')
  const a = new HistoryStore(stem, 'noop-preserve')
  const m1 = message('1', 'hello')
  a.save(data([m1]))

  const b = new HistoryStore(stem, 'noop-preserve')
  const bLoaded = b.load()
  // a 追加了一条新消息
  a.save(data([m1, message('2', 'newer')]))
  a.close()

  // b 无改动直接保存（模拟 dispose 兜底保存）：不应把 a 的新消息覆盖掉
  b.save(data(bLoaded.messages))
  b.close()
  assert.deepEqual(new HistoryStore(stem, 'noop-preserve').load().messages.map(m => m.uuid), ['1', '2'])
})

test('unchanged legacy v1 snapshot save does not rewrite or overwrite migrated v2 history', () => {
  const stem = join(dir, 'legacy-noop-preserve')
  writeFile(stem + '.json', JSON.stringify(data([message('old', 'legacy')])))

  const a = new HistoryStore(stem, 'legacy-noop-preserve')
  const aLoaded = a.load()
  const b = new HistoryStore(stem, 'legacy-noop-preserve')
  const bLoaded = b.load()

  // A 追加消息并迁移到 v2
  a.save(data([...aLoaded.messages, message('new', 'migrated')]))
  a.close()

  // B 原样保存（无改动）：不应覆盖 A 刚迁移后的新历史
  b.save(data(bLoaded.messages))
  b.close()
  assert.deepEqual(new HistoryStore(stem, 'legacy-noop-preserve').load().messages.map(m => m.uuid), ['old', 'new'])
})

test('explicit rewrite advances revision and epoch above current disk meta', () => {
  const stem = join(dir, 'monotonic-rewrite')
  const a = new HistoryStore(stem, 'monotonic-rewrite')
  a.save(data([message('0', 'init')]))

  const b = new HistoryStore(stem, 'monotonic-rewrite')
  b.load()

  // 两个实例加载同一版本后依次显式重写为等长消息，revision/epoch 必须严格递增
  const aReplaced = message('a', 'xxxx')
  a.save(data([aReplaced]), true)
  const metaAfterA = meta(stem)
  b.save(data([message('b', 'yyyy')]), true)
  const metaAfterB = meta(stem)
  assert.ok(metaAfterB.revision > metaAfterA.revision)
  assert.ok(metaAfterB.historyEpoch > metaAfterA.historyEpoch)

  // a 随后再追加时能检测到磁盘已变并退回 rewrite，不会把新消息拼到 b 的历史后面
  a.save(data([aReplaced, message('a2', 'next')]))
  assert.deepEqual(new HistoryStore(stem, 'monotonic-rewrite').load().messages.map(m => m.uuid), ['a', 'a2'])
  a.close()
  b.close()
})

test('pending external rewrite is recovered before an initialized store appends', () => {
  const stem = join(dir, 'pending-rewrite-before-append')
  const a = new HistoryStore(stem, 'pending-rewrite-before-append')
  const m1 = message('1', 'a'.repeat(500))
  a.save(data([m1]))

  const b = new HistoryStore(stem, 'pending-rewrite-before-append')
  b.load()
  // b 替换了 JSONL 但在替换 meta 前中断，磁盘残留 .rewrite.json + 旧 meta
  __historyTestHooks.afterStep = at => { if (at === 'rewrite:messages') throw new Error('crash after messages') }
  try { assert.throws(() => b.save(data([message('b', 'short')]), true), /crash after messages/) }
  finally { __historyTestHooks.afterStep = undefined; b.close() }
  assert.equal(existsSync(stem + '.rewrite.json'), true)

  // a 继续追加前先恢复待完成重写，感知到磁盘已变并退回 rewrite，不会产生损坏的历史
  a.save(data([m1, message('2', 'follow-up')]))
  a.close()
  assert.equal(existsSync(stem + '.rewrite.json'), false)
  assert.deepEqual(new HistoryStore(stem, 'pending-rewrite-before-append').load().messages.map(m => m.uuid), ['1', '2'])
})

test('real process exit during rewrite recovers cleanly', () => {
  const stem = join(dir, 'process-exit')
  const store = new HistoryStore(stem, 'process-exit')
  store.save(data([message('old')]))
  store.close()
  const result = spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, '../helpers/historyCrash.ts'), stem], { env: { ...process.env, SEMA_ROOT: root }, encoding: 'utf8' })
  assert.equal(result.status, 37, result.stderr)
  const reopened = new HistoryStore(stem, 'process-exit')
  assert.deepEqual(reopened.load().messages.map(m => m.uuid), ['replacement'])
  reopened.close()
})

test('session and project deletion remove legacy lock files and crashed rewrite artifacts', () => {
  saveHistory('delete-legacy-lock', [message('1')], [], project, undefined, undefined, true)
  const stem = resolveHistoryFile('delete-legacy-lock', project).stem
  closeHistory('delete-legacy-lock', project)
  writeFile(stem + '.lock', JSON.stringify({ pid: process.pid, token: 'live' }))
  writeFile(stem + '.lock.reclaim', JSON.stringify({ pid: process.pid, token: 'guard' }))
  deleteSessionHistory('delete-legacy-lock', project)
  assert.equal(existsSync(stem + '.jsonl'), false)
  assert.equal(existsSync(stem + '.meta.json'), false)
  assert.equal(existsSync(stem + '.lock'), false)
  assert.equal(existsSync(stem + '.lock.reclaim'), false)

  const crashStem = join(dir, 'crash-delete')
  const store = new HistoryStore(crashStem, 'crash-delete')
  store.save(data([message('old')]))
  store.close()
  const result = spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, '../helpers/historyCrash.ts'), crashStem, 'crash-delete'], { env: { ...process.env, SEMA_ROOT: root }, encoding: 'utf8' })
  assert.equal(result.status, 37, result.stderr)
  assert.equal(existsSync(crashStem + '.rewrite.json'), true)
  deleteSessionHistory('crash-delete', project)
  assert.equal(existsSync(crashStem + '.jsonl'), false)
  assert.equal(existsSync(crashStem + '.meta.json'), false)
  assert.equal(existsSync(crashStem + '.rewrite.json'), false)

  const other = join(root, 'stale-project')
  mkdirSync(join(other, '.sema'), { recursive: true })
  saveHistory('stale', [message('1')], [], other, undefined, undefined, true)
  const otherStem = resolveHistoryFile('stale', other).stem
  closeHistory('stale', other)
  writeFile(otherStem + '.lock', JSON.stringify({ pid: process.pid, token: 'live' }))
  deleteProjectHistory(other)
  assert.equal(existsSync(getProjectHistoryDir(other)), false)
})

test('project deletion discards a rewrite transaction left by a crashed writer', () => {
  const other = join(root, 'crash-project')
  mkdirSync(join(other, '.sema'), { recursive: true })
  const stem = join(getProjectHistoryDir(other), 'crash-rewrite')
  const store = new HistoryStore(stem, 'crash-rewrite')
  store.save(data([message('old')]))
  store.close()
  const result = spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, '../helpers/historyCrash.ts'), stem, 'crash-rewrite'], { env: { ...process.env, SEMA_ROOT: root }, encoding: 'utf8' })
  assert.equal(result.status, 37, result.stderr)
  assert.equal(existsSync(stem + '.rewrite.json'), true)
  deleteProjectHistory(other)
  assert.equal(existsSync(getProjectHistoryDir(other)), false)
})

test('cross-date orphan JSONL is reported instead of creating a second history', async () => {
  const stem = join(dir, '2020-01-01_orphan')
  writeFile(stem + '.jsonl', JSON.stringify(message('orphan')) + '\n')
  await assert.rejects(loadHistory('orphan', project), { code: 'HISTORY_CORRUPT' })
  assert.equal(resolveHistoryFile('orphan', project).stem, stem)
})

test('an unreadable entry in the directory scan is skipped instead of failing the lookup', { skip: process.platform === 'win32' }, () => {
  const stem = join(dir, '2020-01-02_readable')
  const store = new HistoryStore(stem, 'readable')
  store.save(data([message('1')]))
  store.close()
  const dangling = join(dir, '2099-01-01_readable.json')
  symlinkSync(join(dir, 'missing-target'), dangling)
  try { assert.equal(resolveHistoryFile('readable', project).stem, stem) }
  finally { unlinkSync(dangling) }
})

test('unpublished temporary files are reclaimed without changing committed data', () => {
  const store = new HistoryStore(join(dir, 'staged'), 'staged')
  store.save(data([message('valid')]))
  writeFile(store.stem + '.txn-abandoned.messages.tmp', 'incomplete')
  assert.deepEqual(store.load().messages.map(m => m.uuid), ['valid'])
  assert.equal(existsSync(store.stem + '.txn-abandoned.messages.tmp'), false)
  store.close()
})

test('saving an empty brand-new session creates no files or project history directory', async () => {
  const freshProject = join(root, 'empty-session-project')
  mkdirSync(join(freshProject, '.sema'), { recursive: true })
  const freshDir = getProjectHistoryDir(freshProject)

  // 从未打开过的随机空会话：不建项目历史目录，也不写 .jsonl / .meta.json
  saveHistory('never-used', [], [], freshProject)
  assert.equal(existsSync(freshDir), false)

  // 指定新 sessionId 经 loadHistory 打开后未发消息直接保存并关闭：不建目录，也不留 .jsonl / .meta.json
  const loaded = await loadHistory('fixed-empty', freshProject)
  assert.deepEqual(loaded.messages, [])
  saveHistory('fixed-empty', [], [], freshProject, {}, [], true)
  closeHistory('fixed-empty', freshProject)
  assert.equal(resolveHistoryFile('fixed-empty', freshProject).exists, false)
  assert.equal(existsSync(freshDir), false)

  // 一旦写入过消息，后续清空（replace=true）仍会正常提交为空历史
  saveHistory('fixed-empty', [message('m1')], [], freshProject, {}, [], true)
  assert.equal(resolveHistoryFile('fixed-empty', freshProject).exists, true)
  saveHistory('fixed-empty', [], [], freshProject, {}, [], true, undefined, true)
  assert.deepEqual((await loadHistory('fixed-empty', freshProject)).messages, [])
  closeHistory('fixed-empty', freshProject)
})

test('windows rename EPERM/EBUSY is retried for transient locks and surfaces persistent ones', () => {
  const store = new HistoryStore(join(dir, 'win-rename'), 'win-rename')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const fsError = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code })
  let attempts = 0
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try {
    const first = message('win'), second = message('ok'), third = message('later')
    store.save(data([first]))
    __historyTestHooks.afterStep = at => {
      if (at === 'rename' && attempts < 2) throw fsError(attempts++ === 0 ? 'EPERM' : 'EBUSY')
      if (at === 'rename') attempts++
    }
    store.save(data([first, second]))
    assert.equal(attempts, 3)
    assert.equal(meta(store.stem).messageCount, 2)

    attempts = 0
    __historyTestHooks.afterStep = at => { if (at === 'rename') { attempts++; throw fsError('EPERM') } }
    assert.throws(() => store.save(data([first, second, third])), /EPERM/)
    assert.equal(attempts, 6)
    assert.equal(meta(store.stem).messageCount, 2)
  } finally {
    __historyTestHooks.afterStep = undefined
    Object.defineProperty(process, 'platform', platform)
    store.close()
  }
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.tmp')).length, 0)
})
