import { basicSetup, EditorView } from 'codemirror'
import { javascript } from '@codemirror/lang-javascript'
import * as prettier from 'prettier/standalone'
import babelPlugin from 'prettier/plugins/babel'
import estreePlugin from 'prettier/plugins/estree'

interface ProcessorCodeEditorOptions {
  parent: HTMLElement
  value: string
  ariaLabel: string
  onChange: (value: string) => void
  onSyntax: (error: string | null) => void
}

export class ProcessorCodeEditor {
  private readonly view: EditorView
  private validationTimer: ReturnType<typeof setTimeout> | null = null
  private validationVersion = 0

  constructor(private readonly options: ProcessorCodeEditorOptions) {
    this.view = new EditorView({
      parent: options.parent,
      doc: options.value,
      extensions: [
        basicSetup,
        javascript(),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': options.ariaLabel }),
        EditorView.theme({
          '&': {
            minHeight: '220px',
            backgroundColor: 'var(--ui-surface-primary)',
            color: 'var(--ui-text-primary)'
          },
          '.cm-content': {
            minHeight: '220px',
            fontFamily: 'var(--ui-font-mono)',
            fontSize: 'var(--ui-font-size-12)',
            caretColor: 'var(--ui-text-primary)'
          },
          '.cm-gutters': {
            backgroundColor: 'var(--ui-surface-secondary)',
            color: 'var(--ui-text-tertiary)',
            borderRight: '1px solid var(--ui-border-subtle)'
          },
          '&.cm-focused': { outline: '2px solid var(--ui-focus)' }
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return
          const value = update.state.doc.toString()
          options.onChange(value)
          this.scheduleValidation(value)
        })
      ]
    })
    this.scheduleValidation(options.value, 0)
  }

  getValue(): string {
    return this.view.state.doc.toString()
  }

  refresh(): void {
    this.view.requestMeasure()
  }

  async format(): Promise<void> {
    const formatted = await formatProcessorScript(this.getValue())
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: formatted }
    })
    this.view.focus()
  }

  destroy(): void {
    if (this.validationTimer) clearTimeout(this.validationTimer)
    this.validationVersion++
    this.view.destroy()
  }

  private scheduleValidation(value: string, delay = 300): void {
    if (this.validationTimer) clearTimeout(this.validationTimer)
    const version = ++this.validationVersion
    this.validationTimer = setTimeout(() => {
      this.validationTimer = null
      void validateProcessorScriptSyntax(value).then((error) => {
        if (version === this.validationVersion) this.options.onSyntax(error)
      })
    }, delay)
  }
}

export async function formatProcessorScript(source: string): Promise<string> {
  if (!source.trim()) return ''
  return prettier.format(source, {
    parser: 'babel',
    plugins: [babelPlugin, estreePlugin],
    semi: false,
    singleQuote: true,
    trailingComma: 'none'
  })
}

export async function validateProcessorScriptSyntax(source: string): Promise<string | null> {
  if (!source.trim()) return null
  try {
    await formatProcessorScript(source)
    return null
  } catch (error) {
    return formatSyntaxError(error)
  }
}

function formatSyntaxError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const firstLine = error.message.split('\n')[0]
  const located = error as Error & { loc?: { start?: { line?: number; column?: number } } }
  const line = located.loc?.start?.line
  const column = located.loc?.start?.column
  return line && column ? `${firstLine} (${line}:${column})` : firstLine
}
