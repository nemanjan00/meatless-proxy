import type { ProjectData } from '@mp/api'

/** The made-up git host of the mock projects. */
const HOST = 'git.example.com'

/** Repository groups (GitLab groups and subgroups) and the repositories in each: enough to exercise the Projects tree. */
const CATALOG: Record<string, string[]> = {
  'acme/billing': ['billing-api', 'dunning', 'tax-rates', 'ledger-sync', 'receipts', 'invoice-renderer'],
  'acme/billing/integrations': ['card-gateway', 'bank-feeds', 'erp-export'],
  'acme/platform/infra': ['infra-modules', 'cluster-config', 'dns', 'secrets-operator', 'ci-runners', 'base-images'],
  'acme/platform/observability': ['metrics-gateway', 'log-shipper', 'alert-rules', 'dashboards', 'tracing-collector'],
  'acme/platform/identity': ['auth-service', 'sso-bridge', 'permissions', 'session-store'],
  'acme/web/storefront': ['storefront', 'checkout-ui', 'product-pages', 'search-ui', 'cart-widget'],
  'acme/web/marketing': ['landing-pages', 'blog', 'brand-assets'],
  'acme/web/shared': ['ui-kit', 'icons', 'lint-config', 'web-utils'],
  'acme/mobile/ios': ['shop-ios', 'driver-ios'],
  'acme/mobile/android': ['shop-android', 'driver-android'],
  'acme/mobile/shared': ['mobile-api-client', 'push-service'],
  'acme/data/pipelines': ['orders-etl', 'events-ingest', 'clickstream', 'nightly-rollups', 'cdc-connector'],
  'acme/data/warehouse': ['warehouse-models', 'data-catalog', 'metrics-layer'],
  'acme/data/ml': ['recommendations', 'fraud-scoring', 'demand-forecast', 'feature-store'],
  'acme/support': ['help-centre', 'ticket-router', 'reply-macros'],
  'acme/internal/tools': ['admin-console', 'release-bot', 'oncall-schedule', 'changelog', 'cost-reports', 'access-requests'],
  'acme/logistics/warehouse': ['pick-and-pack', 'inventory-sync', 'label-printer'],
  'acme/logistics/delivery': ['route-planner', 'courier-api', 'tracking-page', 'eta-service'],
  'acme/partners': ['partner-portal', 'partner-webhooks', 'affiliate-links'],
  'labs/experiments': ['pricing-experiments', 'ab-framework', 'voice-orders'],
  'labs/prototypes/2026': ['ar-preview', 'chat-checkout', 'gift-finder'],
  'acme/billing/reports': ['revenue-reports', 'refund-reports', 'payout-reports'],
  'acme/platform/networking': ['edge-proxy', 'service-mesh', 'vpn-config', 'load-balancers'],
  'acme/web/accounts': ['account-settings', 'signup-flow', 'password-reset'],
  'acme/data/quality': ['data-tests', 'freshness-checks'],
  'labs/research': ['search-ranking', 'image-tagging'],
}

/** Words written in capitals in a project's name. */
const ACRONYMS = new Set(['api', 'ui', 'ios', 'etl', 'ml', 'sso', 'dns', 'ci', 'eta', 'ar', 'ab', 'erp', 'cdc'])
/** A few with aliases, so search by alias has something to find. */
const ALIASES: Record<string, string[]> = {
  'billing-api': ['bapi'],
  'secrets-operator': ['vault-sync'],
  'checkout-ui': ['checkout'],
  'fraud-scoring': ['risk'],
  'oncall-schedule': ['pager'],
}
/** Some are no longer worked on. */
const STATUS: Record<string, string> = { blog: 'maintenance', 'driver-ios': 'archived', 'erp-export': 'maintenance' }

const title = (slug: string) =>
  slug
    .split('-')
    .map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1)))
    .join(' ')

/** The catalog's projects, numbered from 100 (`idOf` makes the id); every other one has an ssh URL, the rest https. */
export function catalogProjects(idOf: (n: number) => string): { id: string; data: ProjectData; updated: number }[] {
  const repos = Object.entries(CATALOG).flatMap(([group, slugs]) => slugs.map((slug) => ({ group, slug })))
  const projects = repos.map(({ group, slug }, i) => {
    const path = `${group}/${slug}`
    const url = i % 2 ? `git@${HOST}:${path}.git` : `https://${HOST}/${path}`
    return {
      id: idOf(100 + i),
      // Older than the hand-written projects (20 days), so pickers that list recent ones first still lead with those.
      updated: 60 * 24 * 21 + 60 * ((i * 37) % 900),
      data: {
        name: title(slug),
        ...(ALIASES[slug] ? { aliases: ALIASES[slug] } : {}),
        description: `The ${slug.replace(/-/g, ' ')} repository of ${group.split('/').slice(1).join(' ') || group}.`,
        status: STATUS[slug] ?? 'active',
        repositories: [{ url, defaultBranch: 'main' }],
      } satisfies ProjectData,
    }
  })
  // And a few with no repository yet: they sit under "Other".
  const loose = ['Vendor review', 'Q3 roadmap', 'Office move'].map((name, i) => ({
    id: idOf(100 + repos.length + i),
    updated: 60 * 24 * (40 + i),
    data: { name, description: `${name}: planning only, no code yet.`, status: 'active' } satisfies ProjectData,
  }))
  return [...projects, ...loose]
}
