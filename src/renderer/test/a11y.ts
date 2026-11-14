import axe, { AxeResults } from 'axe-core'

/**
 * Runs the jsdom-compatible axe rules against a rendered component.
 * Color contrast depends on layout/paint information jsdom does not provide and
 * remains part of the manual visual checklist.
 */
export async function runA11y(root: Element | Document): Promise<AxeResults> {
  return await axe.run(root, {
    rules: {
      'color-contrast': { enabled: false }
    }
  })
}

export function formatA11yViolations(results: AxeResults): string {
  return results.violations
    .map(
      (violation) =>
        `${violation.id}: ${violation.help}\n${violation.nodes
          .map((node) => `  ${node.target.join(' ')}: ${node.failureSummary ?? ''}`)
          .join('\n')}`
    )
    .join('\n')
}
