/**
 * Lightweight i18n helper
 * Simple JSON-based translation with runtime switching
 */

type TranslationTree = { [key: string]: string | TranslationTree }

class I18n {
  private locale: string = 'en'
  private translations: TranslationTree = {}

  constructor(defaultLocale: string = 'en') {
    this.locale = defaultLocale
  }

  /**
   * Load locale data
   */
  async loadLocale(locale: string): Promise<void> {
    try {
      const module = await import(`./locales/${locale}.json`)
      this.translations = module.default
      this.locale = locale
    } catch (error) {
      console.warn(`Failed to load locale ${locale}, falling back to en`, error)
      if (locale !== 'en') {
        await this.loadLocale('en')
      }
    }
  }

  /**
   * Translate a key
   */
  t(key: string, params?: Record<string, string>): string {
    const keys = key.split('.')
    let value: string | TranslationTree | undefined = this.translations

    for (const k of keys) {
      if (value && typeof value === 'object') {
        value = value[k]
      } else {
        return key
      }
    }

    if (typeof value === 'string' && params) {
      // Use `k in params` rather than truthiness so an intentional empty-string
      // value renders as empty, not the literal `{k}` placeholder.
      return value.replace(/\{(\w+)\}/g, (_, k) => (k in params ? params[k] : `{${k}}`))
    }

    return typeof value === 'string' ? value : key
  }

  /**
   * Get current locale
   */
  getLocale(): string {
    return this.locale
  }
}

export const i18n = new I18n('en')
