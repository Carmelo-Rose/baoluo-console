import { AnnouncementContent } from './content-announcements'
import { FeedbackContent } from './content-feedback'
import { LuopanContent } from './content-luopan'
import { TemplatesContent, TemplateNamesContent } from './content-templates'
import { Empty } from './content-ui'

export function ContentPage({ path }: { path: string }) {
  switch (path.split('?')[0].replace(/\/$/, '')) {
    case '/baoluo/announcements':
      return <AnnouncementContent />
    case '/baoluo/feedback':
      return <FeedbackContent />
    case '/baoluo/product-templates':
      return <TemplatesContent />
    case '/content/template-names':
      return <TemplateNamesContent />
    case '/baoluo/luopan':
      return <LuopanContent />
    default:
      return <Empty>未找到内容页面</Empty>
  }
}
