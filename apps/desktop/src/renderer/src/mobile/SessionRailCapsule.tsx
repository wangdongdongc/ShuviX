import { FolderOpen, Layers, Shapes, SlidersHorizontal } from 'lucide-react'
import { VerticalRailAction, VerticalRailCapsule } from './VerticalRail'
import type { SessionRailActionKind, SessionRailItem } from './sessionRailActions'

function renderSessionRailIcon(kind: SessionRailActionKind): React.JSX.Element {
  switch (kind) {
    case 'files':
      return <FolderOpen size={19} aria-hidden="true" />
    case 'artifacts':
      return <Shapes size={18} aria-hidden="true" />
    case 'tasks':
      return <Layers size={18} aria-hidden="true" />
    case 'config':
      return <SlidersHorizontal size={18} aria-hidden="true" />
  }
}

export function SessionRailCapsule({
  items,
  onAction
}: {
  items: readonly SessionRailItem[]
  onAction: (kind: SessionRailActionKind) => void
}): React.JSX.Element | null {
  if (items.length === 0) return null
  return (
    <VerticalRailCapsule>
      {items.map((item) => (
        <VerticalRailAction
          key={item.id}
          data-session-rail-action={item.kind}
          onClick={() => onAction(item.kind)}
          active={item.active}
          badge={item.badge}
          aria-label={item.label}
          title={item.label}
          label={item.label}
        >
          {renderSessionRailIcon(item.kind)}
        </VerticalRailAction>
      ))}
    </VerticalRailCapsule>
  )
}
