import { expect, it } from 'vitest'
import type { Model } from '@earendil-works/pi-ai'
import { stream } from '@earendil-works/pi-ai/api/openai-completions'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { createAskTool } from '@shuvix/agent-runtime'

it('keeps nested fields in streamed OpenAI tool arguments', async () => {
  const args = JSON.stringify({
    question: '结构化表单测试',
    fields: [
      { key: 'username', label: 'Username', type: 'text' },
      { key: 'password', label: 'Password', type: 'secret' }
    ]
  })
  const first = {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              type: 'function',
              function: { name: 'ask', arguments: args }
            }
          ]
        },
        finish_reason: null
      }
    ]
  }
  const second = {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
  }
  const body = `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(second)}\n\ndata: [DONE]\n\n`
  const tool = createAskTool({
    requestUserInput: async () => ({ kind: 'cancel', reason: 'aborted' })
  })
  const model: Model<'openai-completions'> = {
    id: 'test',
    name: 'test',
    api: 'openai-completions',
    provider: 'openai',
    baseUrl: 'http://test.invalid/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 10000,
    maxTokens: 1000
  }
  const events = stream(model, normalizeContext({ messages: [], tools: [tool] }), {
    apiKey: 'test',
    fetch: async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  })
  const message = await events.result()
  const call = message.content[0]
  expect(call.type).toBe('toolCall')
  if (call.type !== 'toolCall') return
  const parsedArgs = call.arguments as unknown as { fields: Array<Record<string, unknown>> }
  expect(parsedArgs.fields).toHaveLength(2)
  expect(parsedArgs.fields[0]).toMatchObject({
    key: 'username',
    label: 'Username',
    type: 'text'
  })
  expect(parsedArgs.fields[1]).toMatchObject({
    key: 'password',
    label: 'Password',
    type: 'secret'
  })
})
