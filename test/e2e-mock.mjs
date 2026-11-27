// End-to-end mock test: loopback model proxy -> vendored screen-qa solver.
// No network, no API key: the fake LLM stream returns a canned answer.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createModelProxy } from '../lib/model-proxy.js'

const PACKAGE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SOLVER = path.join(PACKAGE_DIR, 'python', 'solve_text.py')

const calls = []

const proxy = createModelProxy({
  selection: () => ({ provider: 'mock', model: 'mock-model' }),
  stream: async function* (options) {
    calls.push(options.messages?.[0]?.content?.[0]?.text || '')
    const answer = '## 最终答案\n4\n\n## 推理\n1 加 3 等于 4。'
    for (const piece of answer.match(/.{1,8}/gs) || []) {
      yield { type: 'text-delta', index: 0, text: piece }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
    yield { type: 'finish', reason: 'stop' }
  },
})

const port = await proxy.start()
console.log(`proxy listening on 127.0.0.1:${port}`)

const child = spawn('/usr/bin/python3', [SOLVER], {
  env: { ...process.env, DEEPSEEK_API_KEY: 'dsh-model', PYTHONIOENCODING: 'utf-8' },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let stdout = ''
let stderr = ''
child.stdout.on('data', (chunk) => (stdout += chunk))
child.stderr.on('data', (chunk) => (stderr += chunk))
child.stdin.end(
  JSON.stringify({
    question: '1+3 等于几？',
    samples: 2,
    verify: false,
    reasoner: false,
    adaptive: false,
    baseUrl: `http://127.0.0.1:${port}`,
    model: 'dsh-model',
    timeoutSec: 30,
  }),
)
const code = await new Promise((resolve) => child.on('close', resolve))
await proxy.close()

console.log('--- python exit:', code)
console.log('--- stderr:', stderr.trim().slice(0, 800))
console.log('--- stdout:', stdout.trim().slice(0, 1500))
console.log('--- model calls:', calls.length)
const payload = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop())
if (payload.ok !== true || payload.answer !== '4' || calls.length < 1) {
  console.error('FAILED:', payload)
  process.exit(1)
}
console.log('PASS: proxy -> solver -> answer =', payload.answer, '| confidence =', payload.confidence)
