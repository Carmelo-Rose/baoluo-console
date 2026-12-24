import { AdminPage } from './platform-admins'
import { ModelPage } from './platform-models'
import { SettingsPage } from './platform-settings'

export function PlatformPage({ path }: { path: string }) {
  switch (path.split('?')[0]) {
    case '/baoluo/models':
      return <ModelPage />
    case '/baoluo/settings':
      return <SettingsPage />
    case '/admins':
      return <AdminPage />
    default:
      return null
  }
}
