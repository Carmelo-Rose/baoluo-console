/** In-place member drawer stays on the current hash path. */

export function memberDrawerQuery(user: string, tab: string) {
  return { member: user, tab }
}

export function clearMemberDrawerQuery() {
  return { member: '', tab: '' }
}

export function memberDrawerPath(hash: string) {
  return hash.replace(/^#/, '').split('?')[0].replace(/\/$/, '') || '/overview'
}

export function staysOnPage(currentHash: string, nextHash: string) {
  return memberDrawerPath(currentHash) === memberDrawerPath(nextHash)
}

/** Drop in-place drawer query keys before opening the full member archive. */
export function archiveFromRoute(current: string) {
  const [path, query] = current.replace(/^#/, '').split('?')
  const params = new URLSearchParams(query)
  if (params.has('member')) {
    params.delete('member')
    params.delete('tab')
  }
  return path + (params.size ? '?' + params.toString() : '')
}
