export type IconName =
  | 'play'
  | 'stop'
  | 'trash'
  | 'settings'
  | 'close'
  | 'copy'
  | 'expand-all'
  | 'collapse-all'
  | 'chevron-down'
  | 'chevron-right'
  | 'arrow-left'
  | 'send'

const SVG_NS = 'http://www.w3.org/2000/svg'

type IconPart = [name: string, attributes: Record<string, string>]

const ICONS: Record<IconName, IconPart[]> = {
  play: [['polygon', { points: '5 5 19 12 5 19' }]],
  stop: [['rect', { x: '5', y: '5', width: '14', height: '14', rx: '2' }]],
  trash: [
    ['polyline', { points: '3 6 5 6 21 6' }],
    [
      'path',
      { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }
    ]
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    [
      'path',
      {
        d: 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5v.2a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1A2 2 0 1 1 4.4 17l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1A2 2 0 1 1 7 4.4l.1.1a1.7 1.7 0 0 0 1.8.3h.2a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1A2 2 0 1 1 19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.8v.2a1.7 1.7 0 0 0 1.5 1h.1a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z'
      }
    ]
  ],
  close: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }]
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]
  ],
  'expand-all': [
    ['path', { d: 'm7 6 5 5 5-5' }],
    ['path', { d: 'm7 13 5 5 5-5' }]
  ],
  'collapse-all': [
    ['path', { d: 'm7 11 5-5 5 5' }],
    ['path', { d: 'm7 18 5-5 5 5' }]
  ],
  'chevron-down': [['path', { d: 'm6 9 6 6 6-6' }]],
  'chevron-right': [['path', { d: 'm9 18 6-6-6-6' }]],
  'arrow-left': [
    ['path', { d: 'm15 18-6-6 6-6' }],
    ['path', { d: 'M9 12h10' }]
  ],
  send: [
    ['path', { d: 'm22 2-7 20-4-9-9-4Z' }],
    ['path', { d: 'M22 2 11 13' }]
  ]
}

export function createIcon(name: IconName, className = 'ui-icon'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add(...className.split(' ').filter(Boolean))

  for (const [tag, attributes] of ICONS[name]) {
    const child = document.createElementNS(SVG_NS, tag)
    for (const [key, value] of Object.entries(attributes)) child.setAttribute(key, value)
    svg.appendChild(child)
  }
  return svg
}

export function createIconButton(name: IconName, label: string): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'ui-button ui-button--icon'
  button.setAttribute('aria-label', label)
  button.title = label
  button.appendChild(createIcon(name))
  return button
}
