/** Unsaved role-permission leave guard, aligned with the luopan hash guard. */

export const rolesLeave = {
  dirty: false,
  allow: false,
  stay: '#/baoluo/roles',
  pending: '',
  prompt: null as null | (() => void),
}

export function rolesPath(hash: string) {
  return hash.replace(/^#/, '').split('?')[0].replace(/\/$/, '') || '/overview'
}

export function blockRolesLeave(nextHash: string, event?: Event) {
  if (rolesLeave.allow || !rolesLeave.dirty) return false
  if (rolesPath(nextHash) === '/baoluo/roles') return false
  rolesLeave.pending = nextHash.startsWith('#') ? nextHash : '#' + nextHash
  history.replaceState(history.state, '', rolesLeave.stay)
  event?.stopImmediatePropagation()
  rolesLeave.prompt?.()
  return true
}

export function confirmRolesLeave() {
  const next = rolesLeave.pending
  rolesLeave.allow = true
  rolesLeave.dirty = false
  if (next) location.hash = next
  rolesLeave.allow = false
  rolesLeave.pending = ''
}

if (typeof window !== 'undefined') {
  window.addEventListener(
    'hashchange',
    (event) => {
      blockRolesLeave(location.hash, event)
    },
    true
  )
  window.addEventListener('popstate', (event) => {
    blockRolesLeave(location.hash, event)
  })
  document.addEventListener(
    'click',
    (event) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return
      const anchor = (event.target as Element | null)?.closest?.('a[href^="#"]')
      if (!(anchor instanceof HTMLAnchorElement)) return
      const href = anchor.getAttribute('href') || ''
      if (!blockRolesLeave(href)) return
      event.preventDefault()
      event.stopPropagation()
    },
    true
  )
}
