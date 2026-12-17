import { supportedEfforts, type PublicState } from '../src/types.ts'

// Handle arguments before the composer consumes attachments or submits a prompt.
// Project commands and modes with an actual question still go through the host.
export function commandWithArgs(
  text: string,
  s: PublicState,
  send: (type: string, data?: Record<string, unknown>) => void,
  warn: (message: string) => void,
) {
  const match = /^\/([\w-]+)\s+([\s\S]+)$/.exec(text.trim())
  if (!match) return false
  const [, name, value] = match
  switch (name) {
    case 'output-style':
      if (['default', 'concise', 'explanatory'].includes(value)) send('outputStyle', { value })
      else warn('输出风格可选 default、concise 或 explanatory')
      break
    case 'model': {
      const model = s.models.find((m) => m.id === value)
      if (model) send('model', { model: 'cloud:' + model.id })
      else warn('模型不可用，请用 /model 查看可用模型')
      break
    }
    case 'effort': {
      const model = s.models.find((m) => 'cloud:' + m.id === s.session.model)
      if (model && supportedEfforts(model).some((level) => level === value))
        send('effort', { model: s.session.model, effort: value })
      else warn('当前模型不支持该思考强度，请用 /effort 选择')
      break
    }
    case 'focus':
      if (value === 'on' || value === 'off') send('focus', { value: value === 'on' })
      else warn('用法为 /focus on 或 /focus off')
      break
    default:
      if (
        !/^(login|logout|account|status|usage|settings|context|compact|agents|edits|sandbox|plugins|help|tasks|hooks|mcp|permissions|memory|rewind|export|undo)$/.test(
          name,
        )
      )
        return false
      warn(`/${name} 不接受参数，请单独输入 /${name}`)
  }
  return true
}
