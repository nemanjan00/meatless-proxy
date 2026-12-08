import { Folder, FolderOpen, FolderSymlink } from 'lucide-react'
import { getIcon } from 'material-file-icons'
import { cn } from '@/lib/utils.ts'

/**
 * A file's icon by its name, from the Material file icon set (material-file-icons, MIT): a language's
 * logo for code, and kinds for images, archives, documents, sheets, media… Folders are lucide's, in the
 * tertiary grey, open when expanded. The set's SVGs are static markup shipped in the package.
 */

/** The icon's name in the set: `typescript`, `image`, `zip`, `table`, `pdf`, `word`, … `file` when nothing matches. */
export const fileIconName = (name: string) => getIcon(name).name

export function FileTypeIcon({ name, className }: { name: string; className?: string }) {
  const icon = getIcon(name)
  return (
    <span
      aria-hidden
      data-icon={icon.name}
      data-testid="file-type-icon"
      className={cn('inline-flex size-4 shrink-0 items-center justify-center [&>svg]:size-full', className)}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: static SVGs from the icon package, never user input
      dangerouslySetInnerHTML={{ __html: icon.svg }}
    />
  )
}

export function FolderIcon({
  open = false,
  shared = false,
  className,
}: {
  open?: boolean
  shared?: boolean
  className?: string
}) {
  const Icon = shared ? FolderSymlink : open ? FolderOpen : Folder
  return (
    <Icon
      aria-hidden
      data-icon={shared ? 'folder-shared' : open ? 'folder-open' : 'folder'}
      className={cn('size-4 shrink-0 fill-[#8a8f98]/25 text-[#8a8f98]', className)}
    />
  )
}
