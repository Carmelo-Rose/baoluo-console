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
