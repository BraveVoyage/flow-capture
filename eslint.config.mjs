import { defineConfig } from 'eslint/config'
import tseslint from '@electron-toolkit/eslint-config-ts'
import eslintConfigPrettier from '@electron-toolkit/eslint-config-prettier'

export default defineConfig(
  {
    ignores: [
      '**/node_modules',
      '**/dist',
      '**/out',
      // Auto-generated / hand-written native (CJS) binding glue.
      'native/**/*.js'
    ]
  },
  tseslint.configs.recommended,
  {
    rules: {
      // Honor the `_`-prefix convention already used across the codebase for
      // intentionally-unused arguments, bindings, and caught errors.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_'
        }
      ]
    }
  },
  eslintConfigPrettier
)
