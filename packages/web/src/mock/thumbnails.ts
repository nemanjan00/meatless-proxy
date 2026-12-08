/**
 * Stand-ins for the pictures the server takes of artifacts' and apps' pages (docs/spec.md "Page thumbnails"): a
 * 640×400 SVG drawn like a screenshot of a page, as a data URL, so the mock UI shows what a real picture looks like.
 */

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export function mockPageShot(o: { title: string; accent: string; layout: 'dashboard' | 'page' | 'app'; dark?: boolean }): string {
  const bg = o.dark ? '#0f1011' : '#ffffff'
  const fg = o.dark ? '#f7f8f8' : '#16171a'
  const muted = o.dark ? '#2a2c31' : '#eceef2'
  const text = o.dark ? '#8a8f98' : '#6b6f76'
  let body = ''
  if (o.layout === 'dashboard') {
    body += [0, 1, 2]
      .map(
        (i) =>
          `<rect x="${40 + i * 190}" y="90" width="170" height="70" rx="8" fill="none" stroke="${muted}"/><rect x="${56 + i * 190}" y="106" width="60" height="8" rx="4" fill="${text}"/><rect x="${56 + i * 190}" y="124" width="${80 - i * 12}" height="18" rx="4" fill="${fg}"/>`,
      )
      .join('')
    body += `<rect x="40" y="180" width="560" height="190" rx="8" fill="none" stroke="${muted}"/>`
    body += [52, 74, 61, 88, 70, 104, 96, 120]
      .map(
        (h, i) =>
          `<rect x="${70 + i * 64}" y="${350 - h}" width="34" height="${h}" rx="3" fill="${o.accent}" opacity="${i === 7 ? 1 : 0.55}"/>`,
      )
      .join('')
  } else if (o.layout === 'page') {
    body += [0, 1, 2, 3, 4, 5, 6]
      .map((i) => `<rect x="40" y="${100 + i * 24}" width="${i % 3 === 2 ? 340 : 520}" height="9" rx="4" fill="${muted}"/>`)
      .join('')
    body += `<rect x="40" y="280" width="560" height="90" rx="8" fill="${o.accent}" opacity="0.18"/>`
  } else {
    body += `<rect x="0" y="0" width="640" height="56" fill="${o.accent}"/><rect x="24" y="20" width="120" height="16" rx="4" fill="#ffffff" opacity="0.9"/>`
    body += [0, 1, 2, 3]
      .map(
        (i) =>
          `<rect x="40" y="${130 + i * 58}" width="560" height="46" rx="8" fill="none" stroke="${muted}"/><circle cx="66" cy="${153 + i * 58}" r="10" fill="${o.accent}" opacity="${0.4 + i * 0.15}"/><rect x="88" y="${148 + i * 58}" width="${220 - i * 30}" height="10" rx="4" fill="${text}"/>`,
      )
      .join('')
  }
  const titleY = o.layout === 'app' ? 100 : 60
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" fill="${bg}"/>${body}<text x="40" y="${titleY}" font-family="Inter, system-ui, sans-serif" font-size="24" font-weight="600" fill="${fg}">${esc(o.title)}</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
