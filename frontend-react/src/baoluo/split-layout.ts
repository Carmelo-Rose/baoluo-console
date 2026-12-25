export const paneSticky =
  'lg:sticky lg:top-4 lg:max-h-[calc(100vh-7.5rem)] lg:overflow-y-auto'

export const paneStickyNotice =
  'lg:sticky lg:top-4 lg:max-h-[calc(100vh-8.5rem)] lg:overflow-y-auto'

export function paneItemClass(selected: boolean, muted = false) {
  return (
    'flex w-auto items-center gap-2 rounded-md px-3 py-2 text-left text-sm lg:w-full ' +
    (selected
      ? 'bg-selected font-medium text-foreground'
      : 'hover:bg-accent') +
    (muted && !selected ? ' opacity-50' : '')
  )
}
