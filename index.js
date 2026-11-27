/**
 * dsh-screen-qa — macOS screen Q&A for DeepSeek Harness.
 *
 * Three model-facing tools:
 *   - screen_qa_answer        answer a question text with DeepSeek multi-sample voting
 *   - screen_qa_ocr           read text out of an image / a fresh screen capture (Apple Vision)
 *   - screen_qa_solve_screen  capture the screen, read the question, answer it
 *
 * Plus the bundled `screen-qa` skill that explains the workflow.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { createAnswerBridge } from './lib/bridge.js'
import { createModelProxy } from './lib/model-proxy.js'

/** Cordis plugin name. */
export const name = 'screen-qa'

/** Host services required by this plugin. */
export const inject = ['tools', 'skills', 'llm']

const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_VERSION = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8')).version
const PY_DIR = path.join(PACKAGE_DIR, 'python')
const SOLVER_PY = path.join(PY_DIR, 'solve_text.py')
const SKILL_MD = path.join(PACKAGE_DIR, 'docs', 'SKILL.md')
const OCR_SWIFT = path.join(PACKAGE_DIR, 'ocr', 'ocr.swift')
const OCR_BIN = path.join(PACKAGE_DIR, 'bin', 'screen-qa-ocr')
const SWIFT_CACHE = path.join(PACKAGE_DIR, '.swift-cache')
const PYTHON_FALLBACK = '/usr/bin/python3'
const SCREENCAPTURE = '/usr/sbin/screencapture'
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

/** User-facing plugin configuration. */
export const Config = z.object({
  apiKey: z
    .string()
    .default('')
    .description('DeepSeek API key. Empty falls back to the DEEPSEEK_API_KEY environment variable.'),
  model: z.string().default('deepseek-chat').description('DeepSeek model used for the answer samples.'),
  baseUrl: z.string().default('https://api.deepseek.com').description('OpenAI-compatible API base URL.'),
  samples: z.number().default(3).description('Independent answer samples (default 3).'),
  temperature: z.number().default(0.7).description('Sampling temperature (default 0.7).'),
  verify: z.boolean().default(true).description('Verify the answer numerically when possible.'),
  adaptive: z.boolean().default(true).description('Stop sampling early when an answer verifies.'),
  reasoner: z.boolean().default(true).description('Review low-confidence answers with deepseek-reasoner.'),
  useDshModel: z
    .boolean()
    .default(true)
    .description('With no API key configured, answer through the DeepSeek Harness account model instead.'),
  llmProvider: z
    .string()
    .default('')
    .description('Optional provider route for DSH-model mode. Empty follows the session default model.'),
  llmModel: z
    .string()
    .default('')
    .description('Optional model id for DSH-model mode. Empty follows the session default model.'),
  pythonPath: z.string().default(PYTHON_FALLBACK).description('Python 3 interpreter used to run the solver.'),
  timeoutSec: z.number().default(180).description('Per-request DeepSeek HTTP timeout in seconds.'),
  screenshotDir: z
    .string()
    .default('')
    .description('Directory for screen captures. Empty uses a temporary directory.'),
  keepScreenshots: z.boolean().default(false).description('Keep screen captures instead of cleaning them up.'),
  bridgePort: z
    .number()
    .default(53410)
    .description('Loopback port of the answer bridge used by the standalone ScreenQABar app. 0 disables it.'),
})

function expandHome(value) {
  if (!value) return ''
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2))
  return value
}

function pythonPathOf(config) {
  const configured = expandHome(String(config?.pythonPath || '').trim())
  return configured || PYTHON_FALLBACK
}

/** Spawn a child process and collect its output, honouring a timeout and abort signal. */
function runProcess(file, args, options = {}) {
  const { input = null, env = process.env, timeoutMs = 120000, signal, maxBytes = MAX_OUTPUT_BYTES } = options
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    let child
    try {
      child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      reject(new Error(`cannot start ${file}: ${error.message}`))
      return
    }
    const stdout = []
    const stderr = []
    let outSize = 0
    let errSize = 0
    child.stdout.on('data', (chunk) => {
      outSize += chunk.length
      if (outSize <= maxBytes) stdout.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      errSize += chunk.length
      if (errSize <= maxBytes) stderr.push(chunk)
    })
    child.on('error', (error) => finish(new Error(`cannot run ${file}: ${error.message}`)))
    timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`${path.basename(file)} timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    const onAbort = signal
      ? () => {
          child.kill('SIGKILL')
          finish(new Error('screen-qa call was cancelled'))
        }
      : null
    if (signal) {
      if (signal.aborted) {
        child.kill('SIGKILL')
        finish(new Error('screen-qa call was cancelled'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.on('close', (code) => {
      finish(null, {
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
    if (input != null) child.stdin.end(input)
    else child.stdin.end()
  })
}

function ensureDir(dir) {
  if (!dir) return
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // already exists / not creatable
  }
}

/** Capture the whole screen to a PNG and return its absolute path. */
async function captureScreen(config, exec) {
  const baseDir = expandHome(String(config?.screenshotDir || '').trim()) || path.join(tmpdir(), 'dsh-screen-qa')
  ensureDir(baseDir)
  const target = path.join(baseDir, `screen-${Date.now()}.png`)
  const result = await runProcess(SCREENCAPTURE, ['-x', '-t', 'png', target], {
    timeoutMs: 30000,
    signal: exec?.signal,
  })
  if (result.code !== 0 || !existsSync(target)) {
    throw new Error(
      `screen capture failed (${(result.stderr || '').trim() || `exit ${result.code}`}); ` +
        'grant DeepSeek Harness the Screen Recording permission in System Settings > Privacy & Security',
    )
  }
  return target
}

/** Remove a capture the user did not ask to keep. */
function cleanupCapture(imagePath, config) {
  if (config?.keepScreenshots) return
  try {
    if (imagePath && imagePath.startsWith(path.join(tmpdir(), 'dsh-screen-qa'))) rmSync(imagePath, { force: true })
  } catch {
    // best effort
  }
}

/** Return a usable OCR binary path, compiling the Swift helper on first use. */
async function ensureOcrBinary(exec) {
  try {
    if (existsSync(OCR_BIN) && statSync(OCR_BIN).mtimeMs >= statSync(OCR_SWIFT).mtimeMs) return OCR_BIN
  } catch {
    // fall through to compilation
  }
  ensureDir(path.dirname(OCR_BIN))
  ensureDir(SWIFT_CACHE)
  const compiled = await runProcess(
    '/usr/bin/swiftc',
    ['-O', '-module-cache-path', SWIFT_CACHE, '-o', OCR_BIN, OCR_SWIFT],
    { timeoutMs: 180000, signal: exec?.signal },
  )
  if (compiled.code === 0 && existsSync(OCR_BIN)) return OCR_BIN
  return null
}

/** Run Apple Vision OCR over one image and return the recognized text. */
async function recognizeImage(imagePath, exec) {
  if (!existsSync(imagePath)) throw new Error(`image not found: ${imagePath}`)
  const binary = await ensureOcrBinary(exec)
  const result = binary
    ? await runProcess(binary, [imagePath], { timeoutMs: 120000, signal: exec?.signal })
    : await runProcess('/usr/bin/swift', [OCR_SWIFT, imagePath], {
        timeoutMs: 180000,
        signal: exec?.signal,
        env: { ...process.env, TMPDIR: SWIFT_CACHE },
      })
  if (result.code !== 0) {
    throw new Error(`OCR failed: ${(result.stderr || '').trim() || `exit ${result.code}`}`)
  }
  return result.stdout.replace(/\r\n/g, '\n').trim()
}

/** One lazily started loopback proxy per plugin instance, for DSH-model mode. */
let MODEL_PROXY = null

/**
 * Resolve the LLM route used for DSH-model mode: explicit config first, then the
 * session default model registered by the host.
 */
function resolveModelRoute(ctx, config) {
  let fallback = null
  try {
    fallback = ctx.get('agentDefaultModel')?.currentSelection?.() ?? null
  } catch {
    fallback = null
  }
  return {
    provider: String(config?.llmProvider || '').trim() || String(fallback?.provider || 'deepseek'),
    model: String(config?.llmModel || '').trim() || String(fallback?.model || 'deepseek-chat'),
  }
}

/** Start (once) the loopback proxy that serves the solver through ctx.llm. */
async function ensureModelProxy(ctx, config) {
  if (MODEL_PROXY) return MODEL_PROXY
  const proxy = createModelProxy({
    selection: () => resolveModelRoute(ctx, config),
    stream: (options) => ctx.llm.stream(options),
  })
  const port = await proxy.start()
  MODEL_PROXY = { baseUrl: `http://127.0.0.1:${port}`, close: () => proxy.close() }
  try {
    ctx.effect(() => () => {
      const active = MODEL_PROXY
      MODEL_PROXY = null
      if (active) active.close()
    })
  } catch {
    // disposal is best effort
  }
  return MODEL_PROXY
}

/**
 * Ask the vendored screen-qa solver for an answer to plain question text.
 * Uses the configured DeepSeek API key when present, otherwise DSH-model mode.
 */
async function solveQuestion(ctx, question, config, exec, overrides = {}) {
  const configuredKey = String(config?.apiKey || '').trim() || String(process.env.DEEPSEEK_API_KEY || '').trim()
  let apiKey = configuredKey
  let baseUrl = String(config?.baseUrl || '').trim() || 'https://api.deepseek.com'
  if (!configuredKey) {
    if (config?.useDshModel === false) {
      return {
        ok: false,
        error:
          '没有可用的 DeepSeek API Key。请在插件设置里填写 apiKey、为宿主设置 DEEPSEEK_API_KEY，' +
          '或保持 "使用 DSH 账号模型" 开启以复用已登录的 DeepSeek Harness 模型。',
      }
    }
    const proxy = await ensureModelProxy(ctx, config)
    baseUrl = proxy.baseUrl
    apiKey = 'dsh-model'
  }
  const request = {
    question,
    samples: overrides.samples ?? config?.samples ?? 3,
    verify: overrides.verify ?? config?.verify ?? true,
    adaptive: overrides.adaptive ?? config?.adaptive ?? true,
    reasoner: overrides.reasoner ?? config?.reasoner ?? true,
    fast: overrides.fast ?? false,
    temperature: overrides.temperature ?? config?.temperature ?? 0.7,
    baseUrl,
    model: configuredKey ? String(config?.model || '').trim() || 'deepseek-chat' : 'dsh-model',
    timeoutSec: Number(config?.timeoutSec) || 180,
  }
  const result = await runProcess(pythonPathOf(config), [SOLVER_PY], {
    input: JSON.stringify(request),
    timeoutMs: Math.max(120000, (Number(config?.timeoutSec) || 180) * 1000 + 60000),
    signal: exec?.signal,
    env: {
      ...process.env,
      DEEPSEEK_API_KEY: apiKey,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    },
  })
  const lines = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  let payload = null
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      payload = JSON.parse(lines[index])
      break
    } catch {
      // not the JSON line
    }
  }
  if (!payload || typeof payload !== 'object') {
    const detail = (result.stderr || result.stdout || '').trim().slice(-1200)
    throw new Error(`screen-qa solver produced no result (exit ${result.code})${detail ? `: ${detail}` : ''}`)
  }
  if (payload.ok !== true) {
    return { ok: false, error: String(payload.error || payload.warnings || 'solver failed') }
  }
  return payload
}

function formatAnswer(value) {
  const lines = [`屏幕问答结果（${value.confidence}，一致度 ${value.agreement}，${value.calls} 次采样，${value.elapsedSec}s）`]
  if (value.answer) lines.push(`【最终答案】${value.answer}`)
  if (value.fill) lines.push(`【填入答案】${value.fill}`)
  if (value.check) lines.push(`本地验算：${value.check}${value.checkNote ? `（${value.checkNote}）` : ''}`)
  if (value.reasonerUsed) lines.push('已用 deepseek-reasoner 复核低置信度答案。')
  if (value.reasoning) lines.push(`推理摘要：${value.reasoning}`)
  if (value.error) lines.push(`注意：${value.error}`)
  if (!value.answer && !value.fill) lines.push('未得到答案。')
  return lines.join('\n')
}

const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', required: true },
    answer: { type: 'string', required: true },
    fill: { type: 'string', required: true },
    confidence: { type: 'string', required: true },
    agreement: { type: 'number', required: true },
    calls: { type: 'integer', required: true },
    elapsedSec: { type: 'number', required: true },
    check: { type: 'string', required: true },
    checkNote: { type: 'string', required: true },
    reasonerUsed: { type: 'boolean', required: true },
    reasoning: { type: 'string', required: true },
    error: { type: 'string', required: true },
  },
  additionalProperties: false,
}

function answerValue(payload) {
  if (payload.ok !== true) {
    return {
      ok: false,
      answer: '',
      fill: '',
      confidence: '',
      agreement: 0,
      calls: 0,
      elapsedSec: 0,
      check: '',
      checkNote: '',
      reasonerUsed: false,
      reasoning: '',
      error: String(payload.error || 'solver failed'),
    }
  }
  return {
    ok: true,
    answer: String(payload.answer || ''),
    fill: String(payload.fill || ''),
    confidence: String(payload.confidence || ''),
    agreement: Number(payload.agreement) || 0,
    calls: Math.round(Number(payload.calls) || 0),
    elapsedSec: Number(payload.elapsedSec) || 0,
    check: String(payload.check || ''),
    checkNote: String(payload.checkNote || ''),
    reasonerUsed: Boolean(payload.reasonerUsed),
    reasoning: String(payload.reasoning || '').slice(0, 1500),
    error: String(payload.error || ''),
  }
}

const OCR_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', required: true },
    source: { type: 'string', required: true },
    imagePath: { type: 'string', required: true },
    lineCount: { type: 'integer', required: true },
    text: { type: 'string', required: true },
    error: { type: 'string', required: true },
  },
  additionalProperties: false,
}

const SOLVE_SCREEN_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', required: true },
    ocrText: { type: 'string', required: true },
    imagePath: { type: 'string', required: true },
    answer: { type: 'string', required: true },
    fill: { type: 'string', required: true },
    confidence: { type: 'string', required: true },
    agreement: { type: 'number', required: true },
    calls: { type: 'integer', required: true },
    elapsedSec: { type: 'number', required: true },
    reasoning: { type: 'string', required: true },
    error: { type: 'string', required: true },
  },
  additionalProperties: false,
}

function emptySolveScreenValue(imagePath, error) {
  return {
    ok: false,
    ocrText: '',
    imagePath,
    answer: '',
    fill: '',
    confidence: '',
    agreement: 0,
    calls: 0,
    elapsedSec: 0,
    reasoning: '',
    error,
  }
}


/** Build the three model-facing tool definitions bound to one plugin config. */
function buildTools(ctx, config) {
  const answerTool = defineTool({
    name: 'screen_qa_answer',
    description:
      'Answer one question (multiple-choice, fill-in-the-blank, math, coding, reading comprehension, etc.) using ' +
      'screen-qa: several independent DeepSeek samples are collected and majority-voted, low-confidence answers are ' +
      'reviewed with deepseek-reasoner, and simple numeric answers are verified locally. Returns the final answer, the ' +
      'value to type into the blank, a confidence level with agreement ratio, and a short reasoning summary. Use this ' +
      'when the user pastes or dictates a question and wants the answer; use screen_qa_ocr first when the question is ' +
      'an image.',
    parameters: {
      question: {
        type: 'string',
        required: true,
        description:
          'The full question text. Include the answer options (A/B/C/D) and any data or code the question refers to.',
      },
      samples: { type: 'integer', description: 'Number of independent samples, 1-9. Defaults to the plugin config (3).' },
      verify: { type: 'boolean', description: 'Run local numeric verification when the question permits it.' },
      adaptive: { type: 'boolean', description: 'Stop sampling early once an answer verifies.' },
      reasoner: { type: 'boolean', description: 'Review a low-confidence answer with deepseek-reasoner.' },
      fast: { type: 'boolean', description: 'Single sample, no verification, no review. Cheapest and fastest.' },
      temperature: { type: 'number', description: 'Sampling temperature, 0-2. Defaults to the plugin config (0.7).' },
    },
    output: {
      schema: ANSWER_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: value.ok ? formatAnswer(value) : `屏幕问答失败：${value.error}` }]
      },
    },
    timeoutMs: 600000,
    async execute(args, exec) {
      const payload = await solveQuestion(ctx, String(args.question || '').trim(), config, exec, {
        samples: args.samples,
        verify: args.verify,
        adaptive: args.adaptive,
        reasoner: args.reasoner,
        fast: args.fast,
        temperature: args.temperature,
      })
      return answerValue(payload)
    },
  })

  const ocrTool = defineTool({
    name: 'screen_qa_ocr',
    description:
      'Read text from an image with Apple Vision OCR (on-device, no network). Pass an absolute image path, or omit it ' +
      'to take a fresh full-screen capture on macOS first. Returns the recognized text line by line, top-to-bottom. ' +
      'Use this to read a question from a screenshot before answering it with screen_qa_answer, or to extract text the ' +
      'user points at on screen.',
    parameters: {
      imagePath: {
        type: 'string',
        description: 'Absolute path of a PNG/JPEG image to read. Omit to capture the current screen first.',
      },
    },
    output: {
      schema: OCR_SCHEMA,
      render(_args, value) {
        return [
          {
            type: 'text',
            text: value.ok
              ? `OCR 结果（${value.lineCount} 行，来源：${value.source}，图片：${value.imagePath}）\n${value.text || '(未识别到文字)'}`
              : `OCR 失败：${value.error}`,
          },
        ]
      },
    },
    timeoutMs: 180000,
    async execute(args, exec) {
      const provided = String(args.imagePath || '').trim()
      const imagePath = provided ? expandHome(provided) : await captureScreen(config, exec)
      const source = provided ? 'image' : 'screen'
      try {
        const text = await recognizeImage(imagePath, exec)
        if (!provided) cleanupCapture(imagePath, config)
        return { ok: true, source, imagePath, lineCount: text ? text.split('\n').length : 0, text, error: '' }
      } catch (error) {
        return { ok: false, source, imagePath, lineCount: 0, text: '', error: error.message }
      }
    },
  })

  const solveScreenTool = defineTool({
    name: 'screen_qa_solve_screen',
    description:
      'One-shot screen Q&A: capture the current screen (or use an image path), read the question with Apple Vision ' +
      'OCR, and answer it with screen-qa multi-sample voting. Returns both the recognized question text and the ' +
      'answer, so you can confirm the question was read correctly. Use this when the user says "answer what is on my ' +
      'screen" or presses the screen-qa hotkey flow.',
    parameters: {
      imagePath: {
        type: 'string',
        description: 'Absolute path of a pre-made screenshot. Omit to capture the current screen.',
      },
      questionHint: {
        type: 'string',
        description:
          'Optional extra instruction appended to the OCR text, e.g. "only the multiple-choice question at the top".',
      },
      samples: { type: 'integer', description: 'Number of independent samples, 1-9. Defaults to the plugin config (3).' },
      fast: { type: 'boolean', description: 'Single sample, no verification, no review.' },
    },
    output: {
      schema: SOLVE_SCREEN_SCHEMA,
      render(_args, value) {
        if (!value.ok) return [{ type: 'text', text: `屏幕问答失败：${value.error}` }]
        const lines = [
          `从屏幕读到的问题（${value.imagePath}）：`,
          value.ocrText || '(未识别到文字)',
          '',
          formatAnswer(value),
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 600000,
    async execute(args, exec) {
      const provided = String(args.imagePath || '').trim()
      const imagePath = provided ? expandHome(provided) : await captureScreen(config, exec)
      let ocrText
      try {
        ocrText = await recognizeImage(imagePath, exec)
      } catch (error) {
        return emptySolveScreenValue(imagePath, error.message)
      }
      if (!ocrText.trim()) {
        return emptySolveScreenValue(
          imagePath,
          '没有从屏幕/图片中识别到文字；请让用户把题目区域完整显示在屏幕上，或改用 screen_qa_answer 直接传题目文本',
        )
      }
      const hint = String(args.questionHint || '').trim()
      const question = hint ? `${ocrText}\n\n补充要求：${hint}` : ocrText
      const payload = await solveQuestion(ctx, question, config, exec, {
        samples: args.samples,
        fast: args.fast,
      })
      const answer = answerValue(payload)
      if (!provided) cleanupCapture(imagePath, config)
      return {
        ok: answer.ok,
        ocrText,
        imagePath,
        answer: answer.answer,
        fill: answer.fill,
        confidence: answer.confidence,
        agreement: answer.agreement,
        calls: answer.calls,
        elapsedSec: answer.elapsedSec,
        reasoning: answer.reasoning,
        error: answer.error,
      }
    },
  })

  return [answerTool, ocrTool, solveScreenTool]
}

/** Register the bundled skill and model-facing tools. */
export function apply(ctx, config) {
  const skillBody = readFileSync(SKILL_MD, 'utf8')
  ctx.effect(() =>
    ctx.skills.register({
      name: 'screen-qa',
      description:
        'Screen Q&A on macOS: read a question off the screen with Apple Vision OCR, then answer it with DeepSeek ' +
        'multi-sample voting. Use when the user asks you to answer a question that is visible on their screen, or to ' +
        'read/extract text from a screenshot or window.',
      source: 'runtime',
      content: skillBody,
    }),
  )
  for (const tool of buildTools(ctx, config)) {
    ctx.effect(() => ctx.tools.register(tool))
  }
  // Loopback bridge for the standalone menu-bar app: answers with the plugin's
  // own key / DSH-account model, so the app needs no separate configuration.
  const bridgePort = Number(config?.bridgePort ?? 53410)
  if (Number.isFinite(bridgePort) && bridgePort > 0) {
    const bridge = createAnswerBridge({
      version: PACKAGE_VERSION,
      solve: (question, overrides) => solveQuestion(ctx, question, config, null, overrides),
    })
    ctx.effect(() => {
      bridge.start(bridgePort).then(
        (port) => ctx.logger?.info?.('screen-qa answer bridge listening on 127.0.0.1:' + port),
        (error) => ctx.logger?.warn?.('screen-qa answer bridge unavailable: ' + (error?.message || error)),
      )
      return () => {
        bridge.close()
      }
    })
  }
}
