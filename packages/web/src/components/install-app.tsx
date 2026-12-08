import { Download } from 'lucide-react'
import { toast } from 'sonner'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu.tsx'
import { useInstall } from '@/lib/pwa.ts'

export const IOS_INSTALL_HINT = 'In Safari, tap Share, then Add to Home Screen. Push notifications on iPhone and iPad need it.'

/**
 * "Install app" in the account menu: the browser's own install dialog where it offers one, the
 * steps on iPhone and iPad, and nothing once installed (or where the browser can't install it).
 */
export function InstallAppMenuItem() {
  const { mode, install } = useInstall()
  if (mode === 'installed' || mode === 'none') return null
  return (
    <DropdownMenuItem
      onSelect={() => {
        if (mode === 'prompt') void install()
        else toast('Install vegan', { description: IOS_INSTALL_HINT, duration: 12_000 })
      }}
    >
      <Download className="size-4" />
      Install app
    </DropdownMenuItem>
  )
}
