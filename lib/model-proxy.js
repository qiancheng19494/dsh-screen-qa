/**
 * A loopback OpenAI-compatible chat proxy that serves the vendored screen-qa
 * solver through DeepSeek Harness's own LLM service.
 *
 * The Python engine talks to `POST {baseUrl}/chat/completions`. When the user
 * has no DeepSeek API key configured, the plugin points that base URL at this
 * proxy, so answers ride on whichever model the DSH account is logged in with
 * instead of a separate key.
 */
import { createServer } from 'node:http'

const MAX_BODY_BYTES = 4 * 1024 * 1024

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => String(block.text || ''))
    .join('\n')
}

/**
 * Flatten OpenAI-style chat messages into the one-shot pair DSH accepts:
 * system text plus a single user message. The screen-qa solver is one-shot per
 * sample, so nothing is lost by collapsing intermediate roles.
 */
export function flattenMessages(messages) {
  const systemParts = []
  const bodyParts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role || 'user')
    const text = textOfContent(message?.content)
    if (!text) continue
    if (role === 'system') systemParts.push(text)
    else if (role === 'assistant') bodyParts.push(`[previous assistant answer]\n${text}`)
    else bodyParts.push(text)
  }
  return { system: systemParts.join('\n\n').trim(), text: bodyParts.join('\n\n').trim() }
}

function sendJson(response, status, value) {
  const payload = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

/**
 * Create the proxy. `stream` is the DSH LLM streaming call, `selection` returns
 * the `{ provider, model }` route to call. `start()` resolves to the assigned
 * loopback port; `close()` shuts the server down.
 */
export function createModelProxy({ stream, selection }) {
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || !(request.url || '').startsWith('/chat/completions')) {
        sendJson(response, 404, { error: { message: 'not found' } })
        return
      }
      const raw = await readBody(request)
      let payload = {}
      try {
        payload = JSON.parse(raw || '{}')
      } catch {
        sendJson(response, 400, { error: { message: 'invalid JSON body' } })
        return
      }
      const { system, text } = flattenMessages(payload.messages)
      if (!text) {
        sendJson(response, 400, { error: { message: 'empty messages' } })
        return
      }
      const route = selection() || {}
      const provider = String(route.provider || 'deepseek')
      const model = String(route.model || 'deepseek-chat')
      const controller = new AbortController()
      const onClose = () => controller.abort()
      request.on('close', onClose)
      let output = ''
      let sawDelta = false
      try {
        /** @type {AsyncIterable<any>} */
        const chunks = stream({
          provider,
          model,
          system: system || undefined,
          messages: [{ role: 'user', content: [{ type: 'text', text }] }],
          temperature: typeof payload.temperature === 'number' ? payload.temperature : undefined,
          maxTokens: typeof payload.max_tokens === 'number' ? payload.max_tokens : undefined,
          signal: controller.signal,
        })
        for await (const chunk of chunks) {
          if (!chunk) continue
          if (chunk.type === 'text-delta') {
            output += String(chunk.text || '')
            sawDelta = true
          } else if (!sawDelta && chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
            output += String(chunk.block.text || '')
          }
        }
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        sendJson(response, 502, { error: { message: `DSH model call failed: ${message}` } })
        return
      } finally {
        request.off('close', onClose)
      }
      sendJson(response, 200, {
        id: `chatcmpl-dsh-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: `${provider}/${model}`,
        choices: [{ index: 0, message: { role: 'assistant', content: output }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
    } catch (error) {
      try {
        sendJson(response, 500, { error: { message: String(error && error.message ? error.message : error) } })
      } catch {
        // response already gone
      }
    }
  })

  let listening = null
  return {
    /** Start on an ephemeral loopback port and resolve to that port. */
    start() {
      if (listening) return listening
      listening = new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          const address = server.address()
          if (address && typeof address === 'object') resolve(address.port)
          else reject(new Error('model proxy failed to bind a loopback port'))
        })
      })
      return listening
    },
    /** Stop accepting requests. */
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

export default createModelProxy
