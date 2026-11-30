import { expect, test } from 'vitest'

import { refusalDisplayText, refusalTextWithDetail } from './refusal-text'

test('a refusal reads as its reason code, with the detail the gateway named under it', () => {
  expect(refusalDisplayText('model_resolution_failed', 'DeepSeek is not connected. Set DEEPSEEK_API_KEY.')).toBe(
    'model_resolution_failed\nDeepSeek is not connected. Set DEEPSEEK_API_KEY.'
  )
})

test('a refusal that names no detail is its reason code alone — unchanged from before', () => {
  expect(refusalDisplayText('model_resolution_failed', undefined)).toBe('model_resolution_failed')
  expect(refusalDisplayText('model_resolution_failed', '   ')).toBe('model_resolution_failed')
  // A detail that only repeats the code says nothing the code does not.
  expect(refusalDisplayText('model_resolution_failed', 'model_resolution_failed')).toBe('model_resolution_failed')
})

test('only a bare-code error that names a detail becomes refusal text', () => {
  const refusal = Object.assign(new Error('model_resolution_failed'), {
    data: { detail: 'DeepSeek is not connected. Set DEEPSEEK_API_KEY.', reason: 'model_resolution_failed' }
  })

  expect(refusalTextWithDetail(refusal)).toBe('model_resolution_failed\nDeepSeek is not connected. Set DEEPSEEK_API_KEY.')

  // The old shapes: no detail, a message that is not its reason, and a non-gateway error.
  expect(refusalTextWithDetail(Object.assign(new Error('model_resolution_failed'), { data: { reason: 'model_resolution_failed' } }))).toBe(null)
  expect(refusalTextWithDetail(Object.assign(new Error('something else'), { data: { detail: 'why', reason: 'model_resolution_failed' } }))).toBe(null)
  expect(refusalTextWithDetail(new Error('boom'))).toBe(null)
  expect(refusalTextWithDetail('model_resolution_failed')).toBe(null)
})
