export const MAX_TEMPLATE_NAME = 40
export const MAX_CREATOR = 100

const CONTROL_CHARS = /\p{Cc}/u

function hasCreatorControl(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function validateDisplayName(
  value: string,
  original: string
): { error: string; name: string | null } {
  const name = value.trim()
  if (name === '')
    return { error: '名称不能为空；要用回原名请点“恢复默认”。', name: null }
  if (name.length > MAX_TEMPLATE_NAME)
    return { error: `名称不能超过 ${MAX_TEMPLATE_NAME} 个字。`, name: null }
  if (CONTROL_CHARS.test(name))
    return { error: '名称不能包含控制字符。', name: null }
  return { error: '', name: name === original ? null : name }
}

export function validateCreator(value: string): string {
  if (value.length > MAX_CREATOR)
    return `创建者不能超过 ${MAX_CREATOR} 个字符。`
  if (hasCreatorControl(value)) return '创建者须为单行文本。'
  return ''
}

export function creatorPayload(value: string): string {
  return value.trim()
}

export function creatorEditBlocked(options: {
  usageReady: boolean
  usageError: string
  metadataError?: string
}): boolean {
  return (
    !options.usageReady ||
    options.usageError !== '' ||
    options.metadataError !== undefined
  )
}

export function creatorBlockReason(options: {
  usageReady: boolean
  usageError: string
  metadataError?: string
}): string {
  if (options.metadataError) return options.metadataError
  if (options.usageError) return `${options.usageError}。暂时不能编辑创建者。`
  if (!options.usageReady) return '创建者信息尚未读取完成。'
  return ''
}
