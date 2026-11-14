/**
 * Feature flags configuration
 * Simple environment-based feature flags for safe rollout
 */

export const FEATURE_FLAGS = {
  PROXY_ENABLED: process.env.FEATURE_PROXY !== 'false', // Default to true unless explicitly disabled
  // Default to true (WebSocket capture is a core feature); set FEATURE_WEBSOCKET=false
  // to fully disable interception. Applied to the native layer on proxy start.
  WEBSOCKET_ENABLED: process.env.FEATURE_WEBSOCKET !== 'false',
  LOG_LEVEL: process.env.LOG_LEVEL || 'info'
} as const

export type FeatureFlagKey = keyof typeof FEATURE_FLAGS
export type FeatureFlagValue = boolean | string

/**
 * Check if a feature is enabled
 * @param flag - The feature flag key to check
 * @returns boolean indicating if the feature is enabled
 */
export function isFeatureEnabled(flag: FeatureFlagKey): boolean {
  const value = FEATURE_FLAGS[flag]
  return typeof value === 'boolean' ? value : true
}

/**
 * Get the value of a feature flag
 * @param flag - The feature flag key
 * @returns The flag value
 */
export function getFeatureFlag(flag: FeatureFlagKey): FeatureFlagValue {
  return FEATURE_FLAGS[flag]
}
