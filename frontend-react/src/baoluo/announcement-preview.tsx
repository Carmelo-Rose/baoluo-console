import { useEffect, useMemo, useRef } from 'react'
import { useTheme } from '@/context/theme-provider'
import { StatusTag } from '@/components/status-tag'
import {
  PREVIEW_SURFACES,
  RELEASE_VIEWER_SRC,
  isReleaseReadyMessage,
  presentation,
  releasePaintMessage,
  sameOriginTarget,
  type Asset,
  type Edition,
  type PreviewSurface,
} from './announcement-logic'

function paintFrame(
  frame: HTMLIFrameElement,
  edition: ReturnType<typeof presentation>,
  dark: boolean
) {
  const target = sameOriginTarget(location.origin, location.origin)
  if (!target) return
  try {
    if (frame.contentWindow && frame.contentWindow.location.origin !== target)
      return
  } catch {
    return
  }
  frame.contentWindow?.postMessage(
    releasePaintMessage(frame.name, edition, dark),
    target
  )
}

export function AnnouncementPreview({
  doc,
  library,
}: {
  doc: Edition
  library: Asset[]
}) {
  const { resolvedTheme } = useTheme()
  const dark = resolvedTheme === 'dark'
  const frames = useRef<
    Partial<Record<PreviewSurface, HTMLIFrameElement | null>>
  >({})
  const edition = useMemo(() => presentation(doc, library), [doc, library])

  useEffect(() => {
    function paintAll() {
      for (const [surface] of PREVIEW_SURFACES) {
        const frame = frames.current[surface]
        if (frame) paintFrame(frame, edition, dark)
      }
    }
    function receive(event: MessageEvent) {
      if (!isReleaseReadyMessage(event.origin, event.data, location.origin))
        return
      const frame = PREVIEW_SURFACES.map(
        ([surface]) => frames.current[surface]
      ).find((item) => item?.contentWindow === event.source)
      if (frame) paintFrame(frame, edition, dark)
    }
    window.addEventListener('message', receive)
    paintAll()
    return () => window.removeEventListener('message', receive)
  }, [edition, dark])

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center gap-3'>
        <b>DSH 公告预览</b>
        <span className='text-sm text-muted-foreground'>
          共 {edition.pages.length} 项 · 体验按钮仅展示跳转目标
        </span>
      </div>
      {edition.pages.length ? (
        <div className='grid gap-3 overflow-auto xl:grid-cols-3'>
          {PREVIEW_SURFACES.map(([surface, label]) => (
            <section
              key={surface}
              className='overflow-hidden rounded-xl border bg-card'
            >
              <header className='flex h-12 items-center gap-2 px-4 font-semibold'>
                {label}
                {doc.layout === surface && (
                  <StatusTag tone='success'>已选</StatusTag>
                )}
              </header>
              <iframe
                ref={(node) => {
                  frames.current[surface] = node
                }}
                name={surface}
                title={label}
                src={RELEASE_VIEWER_SRC}
                className='block h-[clamp(535px,62vh,800px)] w-full border-0 border-t'
                onLoad={(event) =>
                  paintFrame(event.currentTarget, edition, dark)
                }
              />
            </section>
          ))}
        </div>
      ) : (
        <p className='py-12 text-center text-sm text-muted-foreground'>
          勾选选题并配齐视频和封面后，可在这里预览。
        </p>
      )}
    </div>
  )
}
