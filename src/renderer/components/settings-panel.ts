/** Application settings dialog: capture logs, body processors, and local MCP access. */

import { createDialogShell, type DialogShell } from '../ui/dialog'
import { formatBytes } from '../src/http-utils'
import {
  MAX_BODY_PROCESSOR_MATCHER_BYTES,
  bodyProcessorScriptKey,
  normalizeBodyProcessorExactHostname,
  type BodyProcessorContext,
  type BodyProcessorRule,
  type BodyProcessorScriptKey,
  type BodyProcessorTestInput
} from '../../main/types/body-processor'
import { ProcessorCodeEditor, validateProcessorScriptSyntax } from './processor-code-editor'
import { McpSettings } from './mcp-settings'

const MIN_RETENTION_DAYS = 1
const MAX_RETENTION_DAYS = 365
const MIN_LOG_DISK_USAGE_MIB = 100
const MAX_LOG_DISK_USAGE_MIB = 102400

type SettingsTab = 'logs' | 'processor' | 'mcp'

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'logs', label: 'Logs' },
  { id: 'processor', label: 'Processor' },
  { id: 'mcp', label: 'MCP' }
]

const SCRIPT_TABS: Array<{ key: BodyProcessorScriptKey; label: string }> = [
  { key: 'httpRequest', label: 'HTTP Request' },
  { key: 'httpResponse', label: 'HTTP Response' },
  { key: 'websocketSent', label: 'Socket Sent' },
  { key: 'websocketReceived', label: 'Socket Received' }
]

export class SettingsPanel {
  private readonly shell: DialogShell
  private readonly container: HTMLDialogElement
  private readonly mcpSettings: McpSettings
  private activeSettingsTab: SettingsTab = 'logs'
  private retentionDays = 7
  private maxLogDiskUsageMiB = 1024
  private mediaPreviewMemoryLimitMiB: 5 | 10 | 20 | 50 = 5
  private processorEnabled = false
  private rules: BodyProcessorRule[] = []
  private persistedRules: BodyProcessorRule[] = []
  private readonly newRuleBaselines = new Map<string, BodyProcessorRule>()
  private selectedRuleId: string | null = null
  private activeScriptKey: BodyProcessorScriptKey = 'httpRequest'
  private codeEditor: ProcessorCodeEditor | null = null
  private draggedRuleId: string | null = null

  constructor(
    onClose: () => void,
    private readonly onBodyProcessorSaved: () => void = () => undefined,
    private readonly onStatus: (message: string, isError: boolean) => void = () => undefined
  ) {
    this.shell = createDialogShell({
      title: 'Settings',
      className: 'settings-overlay',
      onClose: () => {
        this.codeEditor?.destroy()
        onClose()
      }
    })
    this.container = this.shell.dialog
    this.mcpSettings = new McpSettings((message, isError) => this.onStatus(message, isError))
    this.shell.dialog.querySelector('.ui-dialog__surface')?.classList.add('settings-panel')
    this.renderSkeleton()
    this.shell.show()
    void this.load()
  }

  getElement(): HTMLElement {
    return this.container
  }

  private renderSkeleton(): void {
    const content = document.createDocumentFragment()
    const logsPanel = this.renderLogsSection()
    this.configureSettingsPanel(logsPanel, 'logs')
    const processorPanel = this.renderBodyProcessorSection()
    this.configureSettingsPanel(processorPanel, 'processor')
    const mcpPanel = this.mcpSettings.getElement()
    this.configureSettingsPanel(mcpPanel, 'mcp')
    content.append(this.renderSettingsTabs(), logsPanel, processorPanel, mcpPanel)

    this.shell.content.classList.add('settings-content')
    this.shell.content.replaceChildren(content)
    this.updateSettingsTabs()
    this.wireMediaPreviewControls()
    this.wireLogControls()
  }

  private renderSettingsTabs(): HTMLElement {
    const tabs = document.createElement('div')
    tabs.className = 'settings-tabs'
    tabs.setAttribute('role', 'tablist')
    tabs.setAttribute('aria-label', 'Settings sections')

    SETTINGS_TABS.forEach((tab, index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.id = `settings-tab-${tab.id}`
      button.className = 'settings-tab'
      button.textContent = tab.label
      button.setAttribute('role', 'tab')
      button.setAttribute('aria-controls', `settings-panel-${tab.id}`)
      button.addEventListener('click', () => this.selectSettingsTab(tab.id))
      button.addEventListener('keydown', (event) => {
        let nextIndex: number | null = null
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % SETTINGS_TABS.length
        else if (event.key === 'ArrowLeft') {
          nextIndex = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length
        } else if (event.key === 'Home') nextIndex = 0
        else if (event.key === 'End') nextIndex = SETTINGS_TABS.length - 1
        if (nextIndex === null) return
        event.preventDefault()
        this.selectSettingsTab(SETTINGS_TABS[nextIndex].id, true)
      })
      tabs.appendChild(button)
    })
    return tabs
  }

  private configureSettingsPanel(panel: HTMLElement, tab: SettingsTab): void {
    panel.id = `settings-panel-${tab}`
    panel.classList.add('settings-tab-panel')
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-labelledby', `settings-tab-${tab}`)
  }

  private selectSettingsTab(tab: SettingsTab, focus = false): void {
    this.activeSettingsTab = tab
    this.updateSettingsTabs()
    if (focus) this.query<HTMLButtonElement>(`#settings-tab-${tab}`).focus()
  }

  private updateSettingsTabs(): void {
    for (const tab of SETTINGS_TABS) {
      const selected = tab.id === this.activeSettingsTab
      const button = this.query<HTMLButtonElement>(`#settings-tab-${tab.id}`)
      button.setAttribute('aria-selected', String(selected))
      button.tabIndex = selected ? 0 : -1
      this.query<HTMLElement>(`#settings-panel-${tab.id}`).hidden = !selected
    }
    if (this.activeSettingsTab === 'processor') {
      queueMicrotask(() => this.codeEditor?.refresh())
    }
  }

  private renderLogsSection(): HTMLElement {
    const section = document.createElement('section')
    section.className = 'settings-section'
    const mediaHeading = document.createElement('h3')
    mediaHeading.textContent = 'Media Preview'
    section.appendChild(mediaHeading)

    const memoryLimit = document.createElement('select')
    memoryLimit.id = 'setting-media-preview-memory'
    memoryLimit.className = 'settings-select'
    for (const value of [5, 10, 20, 50] as const) {
      const option = document.createElement('option')
      option.value = String(value)
      option.textContent = `${value} MiB`
      memoryLimit.appendChild(option)
    }
    section.appendChild(
      this.createRow(
        'Inline preview limit',
        'Complete audio/video responses up to this size remain in memory. This does not change the 5 MiB limit for text, images, or request bodies.',
        memoryLimit
      )
    )

    const streamLarge = document.createElement('input')
    streamLarge.type = 'checkbox'
    streamLarge.id = 'setting-media-preview-stream'
    streamLarge.className = 'settings-toggle'
    section.appendChild(
      this.createRow(
        'Stream larger audio/video',
        'Store complete larger media in a private temporary session cache. Hard limits: 2 GiB per file and 5 GiB per capture session. Clear, Stop, and Quit remove the cache.',
        streamLarge
      )
    )

    const heading = document.createElement('h3')
    heading.className = 'settings-subsection-heading'
    heading.textContent = 'Capture Logs'
    section.appendChild(heading)

    const persist = document.createElement('input')
    persist.type = 'checkbox'
    persist.id = 'setting-persist'
    persist.className = 'settings-toggle'
    section.appendChild(
      this.createRow(
        'Save captures to disk',
        "Write each proxy session's traffic to a local JSON Lines file so you can inspect it after a restart. Bodies are kept up to their in-memory size cap.",
        persist
      )
    )

    const mediaBodies = document.createElement('input')
    mediaBodies.type = 'checkbox'
    mediaBodies.id = 'setting-media-bodies'
    mediaBodies.className = 'settings-toggle'
    section.appendChild(
      this.createRow(
        'Persist audio/video bodies',
        'Off by default. Live Preview is unaffected; saved logs still include headers, sizes, Range metadata, and an explicit omission marker.',
        mediaBodies
      )
    )

    const retention = document.createElement('input')
    retention.type = 'number'
    retention.id = 'setting-retention'
    retention.className = 'settings-number'
    retention.min = String(MIN_RETENTION_DAYS)
    retention.max = String(MAX_RETENTION_DAYS)
    retention.step = '1'
    section.appendChild(
      this.createRow(
        'Keep logs for (days)',
        `Day folders older than this are deleted automatically on launch. Between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}.`,
        retention
      )
    )

    const maxDiskUsage = document.createElement('input')
    maxDiskUsage.type = 'number'
    maxDiskUsage.id = 'setting-max-disk-usage'
    maxDiskUsage.className = 'settings-number'
    maxDiskUsage.min = String(MIN_LOG_DISK_USAGE_MIB)
    maxDiskUsage.max = String(MAX_LOG_DISK_USAGE_MIB)
    maxDiskUsage.step = '1'
    section.appendChild(
      this.createRow(
        'Maximum disk usage (MiB)',
        `Oldest closed log files are deleted first. Between ${MIN_LOG_DISK_USAGE_MIB} and ${MAX_LOG_DISK_USAGE_MIB} MiB.`,
        maxDiskUsage
      )
    )

    const storageUsage = document.createElement('p')
    storageUsage.id = 'setting-storage-usage'
    storageUsage.className = 'settings-row-desc settings-path'
    storageUsage.textContent = 'Calculating…'
    const storageValue = document.createElement('span')
    storageValue.className = 'settings-storage-placeholder'
    storageValue.setAttribute('aria-hidden', 'true')
    section.appendChild(this.createRow('Current usage', '', storageValue, storageUsage))

    const directory = document.createElement('p')
    directory.className = 'settings-row-desc settings-path'
    directory.id = 'setting-dir'
    directory.textContent = '…'
    const reveal = document.createElement('button')
    reveal.type = 'button'
    reveal.className = 'ui-button'
    reveal.id = 'setting-reveal'
    reveal.textContent = 'Open Folder'
    section.appendChild(this.createRow('Logs location', '', reveal, directory))
    return section
  }

  private renderBodyProcessorSection(): HTMLElement {
    const section = document.createElement('section')
    section.className = 'settings-section body-processor-settings'
    const enabled = document.createElement('input')
    enabled.type = 'checkbox'
    enabled.id = 'processor-enabled'
    enabled.className = 'settings-toggle'
    enabled.disabled = true
    enabled.addEventListener('change', () => void this.saveProcessorEnabled(enabled))
    section.appendChild(
      this.createRow(
        'Body Processor',
        'Transform HTTP bodies and WebSocket text/binary frames for display only. The first enabled matching rule is applied. Raw captures, forwarded traffic, and saved logs are never modified.',
        enabled
      )
    )

    const workspace = document.createElement('div')
    workspace.id = 'processor-workspace'
    workspace.className = 'processor-workspace'
    workspace.hidden = true
    section.appendChild(workspace)
    return section
  }

  private renderProcessorWorkspace(): void {
    const workspace = this.query<HTMLElement>('#processor-workspace')
    const selected = this.selectedRule()
    workspace.replaceChildren(this.renderRulePane(), this.renderRuleEditor(selected))
    workspace.hidden = false
  }

  private renderRulePane(): HTMLElement {
    const pane = document.createElement('aside')
    pane.className = 'processor-rule-pane'

    const header = document.createElement('div')
    header.className = 'processor-rule-pane-header'
    const title = document.createElement('strong')
    title.textContent = `Rules (${this.rules.length})`
    const add = document.createElement('button')
    add.type = 'button'
    add.id = 'processor-rule-add'
    add.className = 'ui-button'
    add.textContent = 'Add'
    add.addEventListener('click', () => this.addRule())
    header.append(title, add)

    const list = document.createElement('div')
    list.className = 'processor-rule-list'
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', 'Processor rules in priority order')
    if (this.rules.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'processor-rule-empty'
      empty.textContent = 'No rules. Add one to start processing captured content.'
      list.appendChild(empty)
    } else {
      this.rules.forEach((rule, index) => list.appendChild(this.renderRuleItem(rule, index)))
    }

    const orderStatus = document.createElement('p')
    orderStatus.id = 'processor-order-status'
    orderStatus.className = 'processor-order-status'
    orderStatus.setAttribute('aria-live', 'polite')
    pane.append(header, list, orderStatus)
    return pane
  }

  private renderRuleItem(rule: BodyProcessorRule, index: number): HTMLElement {
    const item = document.createElement('div')
    item.className = 'processor-rule-item'
    item.dataset.ruleId = rule.id
    item.draggable = true
    item.setAttribute('role', 'option')
    item.setAttribute('aria-selected', String(rule.id === this.selectedRuleId))
    item.classList.toggle('is-selected', rule.id === this.selectedRuleId)
    item.classList.toggle('is-disabled', !rule.enabled)
    item.classList.toggle('is-dirty', this.isRuleDirty(rule))

    const grip = document.createElement('button')
    grip.type = 'button'
    grip.className = 'processor-rule-grip'
    grip.textContent = '⋮⋮'
    grip.setAttribute('aria-label', `Reorder ${rule.name}`)
    grip.title = 'Drag or use Arrow Up/Down to reorder'
    grip.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      this.moveRule(rule.id, event.key === 'ArrowUp' ? -1 : 1)
    })

    const select = document.createElement('button')
    select.type = 'button'
    select.className = 'processor-rule-select'
    const name = document.createElement('span')
    name.className = 'processor-rule-name'
    name.textContent = rule.name
    const matcher = document.createElement('span')
    matcher.className = 'processor-rule-matcher'
    matcher.textContent = `${rule.matcher.type === 'exact' ? 'Exact' : 'RegExp'}: ${rule.matcher.value}`
    const dirty = document.createElement('span')
    dirty.className = 'processor-rule-dirty'
    dirty.textContent = this.isRuleDirty(rule) ? 'Unsaved' : ''
    select.append(name, matcher, dirty)
    select.addEventListener('click', () => this.selectRule(rule.id))

    const enabled = document.createElement('input')
    enabled.type = 'checkbox'
    enabled.className = 'processor-rule-enabled'
    enabled.checked = rule.enabled
    enabled.setAttribute('aria-label', `Enable ${rule.name}`)
    enabled.addEventListener('change', () => void this.saveRuleEnabled(rule.id, enabled, item))

    item.addEventListener('dragstart', (event) => {
      this.syncEditorValue()
      this.draggedRuleId = rule.id
      event.dataTransfer?.setData('text/plain', rule.id)
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
      item.classList.add('is-dragging')
    })
    item.addEventListener('dragend', () => {
      this.draggedRuleId = null
      item.classList.remove('is-dragging')
    })
    item.addEventListener('dragover', (event) => {
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    })
    item.addEventListener('drop', (event) => {
      event.preventDefault()
      const sourceId = this.draggedRuleId ?? event.dataTransfer?.getData('text/plain')
      if (sourceId) this.moveRuleBefore(sourceId, rule.id)
    })

    item.append(grip, select, enabled)
    if (index === 0) item.dataset.priority = 'highest'
    return item
  }

  private renderRuleEditor(rule: BodyProcessorRule | null): HTMLElement {
    this.codeEditor?.destroy()
    this.codeEditor = null

    const editor = document.createElement('section')
    editor.className = 'processor-rule-editor'
    if (!rule) {
      const empty = document.createElement('p')
      empty.className = 'processor-rule-empty'
      empty.textContent = 'Select or add a rule to edit it.'
      editor.appendChild(empty)
      return editor
    }

    const header = document.createElement('div')
    header.className = 'processor-rule-editor-header'
    const title = document.createElement('strong')
    title.textContent = 'Rule settings'
    const actions = document.createElement('div')
    actions.className = 'processor-rule-editor-actions'
    const saveState = document.createElement('span')
    saveState.id = 'processor-rule-save-state'
    saveState.className = 'processor-rule-save-state'
    saveState.setAttribute('aria-live', 'polite')
    saveState.textContent = this.isRuleDirty(rule) ? 'Unsaved changes' : ''
    const save = document.createElement('button')
    save.type = 'button'
    save.id = 'processor-rule-save'
    save.className = 'ui-button ui-button--primary processor-rule-save'
    save.textContent = 'Save Rule'
    save.setAttribute('aria-label', `Save ${rule.name}`)
    save.addEventListener('click', () => void this.saveRule(rule.id, save))
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.id = 'processor-rule-delete'
    remove.className = 'ui-button ui-button--danger processor-rule-delete'
    remove.textContent = 'Delete Rule'
    remove.setAttribute('aria-label', `Delete ${rule.name}`)
    remove.addEventListener('click', () => void this.deleteRule(rule.id, remove))
    actions.append(saveState, save, remove)
    header.append(title, actions)

    const fields = document.createElement('div')
    fields.className = 'processor-rule-fields'
    const name = this.textInput('processor-rule-name', 'Rule name', rule.name)
    name.querySelector('input')!.maxLength = 100
    name.querySelector('input')!.addEventListener('input', (event) => {
      rule.name = (event.target as HTMLInputElement).value
      this.refreshRuleListOnly()
      this.updateRuleDirtyState(rule.id)
    })

    const matcherType = document.createElement('label')
    matcherType.className = 'processor-sample-field'
    matcherType.append(document.createTextNode('Match type'))
    const select = document.createElement('select')
    select.id = 'processor-rule-match-type'
    select.append(new Option('Exact hostname', 'exact'), new Option('JavaScript RegExp', 'regex'))
    select.value = rule.matcher.type
    select.addEventListener('change', () => {
      rule.matcher.type = select.value as 'exact' | 'regex'
      this.refreshRuleListOnly()
      this.updateMatcherValidation(rule)
      this.updateRuleDirtyState(rule.id)
    })
    matcherType.appendChild(select)

    const matcherValue = this.textInput(
      'processor-rule-match-value',
      'Hostname / expression',
      rule.matcher.value
    )
    const matcherInput = matcherValue.querySelector<HTMLInputElement>('input')!
    matcherInput.setAttribute('aria-describedby', 'processor-rule-match-status')
    matcherInput.addEventListener('input', (event) => {
      rule.matcher.value = (event.target as HTMLInputElement).value
      this.refreshRuleListOnly()
      this.updateMatcherValidation(rule)
      this.updateRuleDirtyState(rule.id)
    })
    const matcherStatus = document.createElement('span')
    matcherStatus.id = 'processor-rule-match-status'
    matcherStatus.className = 'processor-rule-match-status'
    matcherStatus.setAttribute('aria-live', 'polite')
    matcherValue.appendChild(matcherStatus)
    fields.append(name, matcherType, matcherValue)
    this.updateMatcherValidation(rule, matcherInput, matcherStatus)

    const tabs = document.createElement('div')
    tabs.className = 'processor-script-tabs'
    tabs.setAttribute('role', 'tablist')
    SCRIPT_TABS.forEach((tab, index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'processor-script-tab'
      button.dataset.scriptKey = tab.key
      button.id = `processor-tab-${tab.key}`
      button.setAttribute('role', 'tab')
      button.setAttribute('aria-selected', String(tab.key === this.activeScriptKey))
      button.tabIndex = tab.key === this.activeScriptKey ? 0 : -1
      button.textContent = tab.label
      button.addEventListener('click', () => this.selectScriptTab(tab.key))
      button.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const delta = event.key === 'ArrowLeft' ? -1 : 1
        const next = SCRIPT_TABS[(index + delta + SCRIPT_TABS.length) % SCRIPT_TABS.length]
        this.selectScriptTab(next.key, true)
      })
      tabs.appendChild(button)
    })

    const contract = document.createElement('p')
    contract.className = 'settings-row-desc processor-contract'
    contract.textContent =
      'JavaScript async function body. Read the frozen context object; return string or JSON, or undefined to keep the raw content.'

    const editorToolbar = document.createElement('div')
    editorToolbar.className = 'processor-editor-toolbar'
    const label = document.createElement('span')
    label.textContent = SCRIPT_TABS.find((tab) => tab.key === this.activeScriptKey)!.label
    const format = document.createElement('button')
    format.type = 'button'
    format.id = 'processor-format'
    format.className = 'ui-button'
    format.textContent = 'Format'
    format.addEventListener('click', () => void this.formatCurrentScript(format))
    editorToolbar.append(label, format)

    const codeHost = document.createElement('div')
    codeHost.id = 'processor-code-editor'
    codeHost.className = 'processor-code-editor'
    codeHost.setAttribute('role', 'group')
    codeHost.setAttribute('aria-labelledby', `processor-tab-${this.activeScriptKey}`)

    const syntax = document.createElement('p')
    syntax.id = 'processor-syntax-status'
    syntax.className = 'processor-syntax-status'
    syntax.setAttribute('aria-live', 'polite')

    const testArea = this.renderTestArea()
    editor.append(header, fields, tabs, contract, editorToolbar, codeHost, syntax, testArea)

    queueMicrotask(() => {
      if (!codeHost.isConnected || this.selectedRuleId !== rule.id) return
      this.codeEditor = new ProcessorCodeEditor({
        parent: codeHost,
        value: rule.scripts[this.activeScriptKey],
        ariaLabel: `${rule.name} ${this.activeScriptKey} JavaScript`,
        onChange: (value) => {
          rule.scripts[this.activeScriptKey] = value
          this.updateRuleDirtyState(rule.id)
        },
        onSyntax: (error) => {
          syntax.textContent = error ? `Syntax error: ${error}` : 'Syntax valid.'
          syntax.dataset.state = error ? 'error' : 'ok'
        }
      })
    })

    return editor
  }

  private renderTestArea(): HTMLElement {
    const area = document.createElement('fieldset')
    area.className = 'processor-test-area'
    const legend = document.createElement('legend')
    legend.textContent = 'Sample and test'

    const sampleGrid = document.createElement('div')
    sampleGrid.className = 'processor-sample-grid'
    sampleGrid.append(
      this.textInput('processor-sample-url', 'Sample URL', 'https://example.com/api'),
      this.textInput(
        'processor-sample-method',
        'Method',
        this.activeScriptKey.startsWith('websocket') ? 'GET' : 'POST'
      ),
      this.textInput(
        'processor-sample-status',
        'Status',
        this.activeScriptKey.startsWith('websocket') ? '101' : '200'
      )
    )

    if (this.activeScriptKey.startsWith('websocket')) {
      const opcodeLabel = document.createElement('label')
      opcodeLabel.className = 'processor-sample-field'
      opcodeLabel.append(document.createTextNode('Opcode'))
      const opcode = document.createElement('select')
      opcode.id = 'processor-sample-opcode'
      opcode.append(new Option('Text', 'text'), new Option('Binary (Base64)', 'binary'))
      opcodeLabel.appendChild(opcode)
      sampleGrid.appendChild(opcodeLabel)
    }

    const bodyLabel = document.createElement('label')
    bodyLabel.htmlFor = 'processor-sample-body'
    bodyLabel.textContent = 'Sample body / payload'
    const body = document.createElement('textarea')
    body.id = 'processor-sample-body'
    body.className = 'processor-sample-body'
    body.spellcheck = false
    body.value = '{}'

    const requestHeadersLabel = document.createElement('label')
    requestHeadersLabel.htmlFor = 'processor-sample-request-headers'
    requestHeadersLabel.textContent = 'Sample request headers (JSON)'
    const requestHeaders = this.headersInput('processor-sample-request-headers')

    const responseHeadersLabel = document.createElement('label')
    responseHeadersLabel.htmlFor = 'processor-sample-response-headers'
    responseHeadersLabel.textContent = 'Sample response headers (JSON)'
    const responseHeaders = this.headersInput('processor-sample-response-headers')

    const test = document.createElement('button')
    test.type = 'button'
    test.id = 'processor-test'
    test.className = 'ui-button processor-test'
    test.textContent = 'Test current rule'
    test.addEventListener('click', () => void this.testProcessor(test))
    const output = document.createElement('pre')
    output.className = 'processor-test-output'
    output.id = 'processor-test-output'
    output.setAttribute('aria-live', 'polite')
    output.textContent = 'No test run.'

    area.append(
      legend,
      sampleGrid,
      bodyLabel,
      body,
      requestHeadersLabel,
      requestHeaders,
      responseHeadersLabel,
      responseHeaders,
      test,
      output
    )
    return area
  }

  private headersInput(id: string): HTMLTextAreaElement {
    const headers = document.createElement('textarea')
    headers.id = id
    headers.className = 'processor-sample-headers'
    headers.spellcheck = false
    headers.value = '{\n  "content-type": "application/json"\n}'
    return headers
  }

  private textInput(id: string, labelText: string, value: string): HTMLElement {
    const wrapper = document.createElement('label')
    wrapper.className = 'processor-sample-field'
    wrapper.htmlFor = id
    wrapper.append(document.createTextNode(labelText))
    const input = document.createElement('input')
    input.id = id
    input.type = 'text'
    input.value = value
    wrapper.appendChild(input)
    return wrapper
  }

  private createRow(
    labelText: string,
    description: string,
    control: HTMLElement,
    customDescription?: HTMLElement
  ): HTMLElement {
    const row = document.createElement('div')
    row.className = 'settings-row'
    const main = document.createElement('div')
    main.className = 'settings-row-main'
    const label = document.createElement('label')
    label.className = 'settings-row-label'
    label.textContent = labelText
    if (control.id) label.htmlFor = control.id
    main.appendChild(label)
    if (customDescription) main.appendChild(customDescription)
    else if (description) {
      const descriptionElement = document.createElement('p')
      descriptionElement.className = 'settings-row-desc'
      descriptionElement.textContent = description
      main.appendChild(descriptionElement)
    }
    row.append(main, control)
    return row
  }

  private wireMediaPreviewControls(): void {
    const memoryLimit = this.query<HTMLSelectElement>('#setting-media-preview-memory')
    const streamLarge = this.query<HTMLInputElement>('#setting-media-preview-stream')

    memoryLimit.addEventListener('change', async () => {
      const value = Number(memoryLimit.value)
      if (value !== 5 && value !== 10 && value !== 20 && value !== 50) {
        memoryLimit.value = String(this.mediaPreviewMemoryLimitMiB)
        this.setStatus('logs', 'Choose 5, 10, 20, or 50 MiB.', true)
        return
      }
      memoryLimit.disabled = true
      try {
        const response = await window.api.mediaPreview.setMemoryLimit(value)
        if (!response.success) throw new Error(response.error)
        this.mediaPreviewMemoryLimitMiB = response.data.mediaPreviewMemoryLimitMiB
        memoryLimit.value = String(this.mediaPreviewMemoryLimitMiB)
        this.setStatus('logs', 'Media inline preview limit updated for future traffic.')
      } catch (error) {
        memoryLimit.value = String(this.mediaPreviewMemoryLimitMiB)
        this.setStatus(
          'logs',
          error instanceof Error ? error.message : 'Failed to update media preview limit.',
          true
        )
      } finally {
        memoryLimit.disabled = false
      }
    })

    streamLarge.addEventListener('change', async () => {
      const enabled = streamLarge.checked
      streamLarge.disabled = true
      try {
        const response = await window.api.mediaPreview.setStreamLarge(enabled)
        if (!response.success) throw new Error(response.error)
        streamLarge.checked = response.data.streamLargeMediaPreviews
        this.setStatus(
          'logs',
          enabled
            ? 'Large audio/video streaming enabled for future traffic.'
            : 'Large audio/video streaming disabled for future traffic.'
        )
      } catch (error) {
        streamLarge.checked = !enabled
        this.setStatus(
          'logs',
          error instanceof Error ? error.message : 'Failed to update media streaming.',
          true
        )
      } finally {
        streamLarge.disabled = false
      }
    })
  }

  private wireLogControls(): void {
    const persist = this.query<HTMLInputElement>('#setting-persist')
    const mediaBodies = this.query<HTMLInputElement>('#setting-media-bodies')
    const retention = this.query<HTMLInputElement>('#setting-retention')
    const maxDiskUsage = this.query<HTMLInputElement>('#setting-max-disk-usage')
    const reveal = this.query<HTMLButtonElement>('#setting-reveal')

    persist.addEventListener('change', async () => {
      const enabled = persist.checked
      try {
        const res = await window.api.logs.setPersist(enabled)
        if (res.success)
          this.setStatus('logs', enabled ? 'Capture logging enabled.' : 'Capture logging disabled.')
        else {
          persist.checked = !enabled
          this.setStatus('logs', res.error, true)
        }
      } catch {
        persist.checked = !enabled
        this.setStatus('logs', 'Failed to update setting.', true)
      }
    })

    mediaBodies.addEventListener('change', async () => {
      const enabled = mediaBodies.checked
      try {
        const res = await window.api.logs.setMediaBodies(enabled)
        if (res.success) {
          this.setStatus(
            'logs',
            enabled ? 'Audio/video bodies will be saved.' : 'Audio/video bodies will be omitted.'
          )
        } else {
          mediaBodies.checked = !enabled
          this.setStatus('logs', res.error, true)
        }
      } catch {
        mediaBodies.checked = !enabled
        this.setStatus('logs', 'Failed to update media body persistence.', true)
      }
    })

    retention.addEventListener('change', async () => {
      const raw = Number(retention.value)
      const days = raw
      if (!Number.isInteger(days) || days < MIN_RETENTION_DAYS || days > MAX_RETENTION_DAYS) {
        retention.value = String(this.retentionDays)
        this.setStatus(
          'logs',
          `Enter a whole number between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}.`,
          true
        )
        return
      }
      retention.value = String(days)
      try {
        const res = await window.api.logs.setRetention(days)
        if (res.success) {
          this.retentionDays = days
          this.setStatus('logs', 'Retention updated.')
        } else {
          retention.value = String(this.retentionDays)
          this.setStatus('logs', res.error, true)
        }
      } catch {
        retention.value = String(this.retentionDays)
        this.setStatus('logs', 'Failed to update retention.', true)
      }
    })

    maxDiskUsage.addEventListener('change', async () => {
      const raw = Number(maxDiskUsage.value)
      const value = raw
      if (
        !Number.isInteger(value) ||
        value < MIN_LOG_DISK_USAGE_MIB ||
        value > MAX_LOG_DISK_USAGE_MIB
      ) {
        maxDiskUsage.value = String(this.maxLogDiskUsageMiB)
        this.setStatus(
          'logs',
          `Enter a whole number between ${MIN_LOG_DISK_USAGE_MIB} and ${MAX_LOG_DISK_USAGE_MIB}.`,
          true
        )
        return
      }
      maxDiskUsage.value = String(value)
      try {
        const res = await window.api.logs.setMaxDiskUsage(value)
        if (res.success) {
          this.maxLogDiskUsageMiB = value
          this.updateStorageUsage(res.data.usedBytes, res.data.quotaBytes)
          this.setStatus('logs', 'Disk usage limit updated.')
        } else {
          maxDiskUsage.value = String(this.maxLogDiskUsageMiB)
          this.setStatus('logs', res.error, true)
        }
      } catch {
        maxDiskUsage.value = String(this.maxLogDiskUsageMiB)
        this.setStatus('logs', 'Failed to update disk usage limit.', true)
      }
    })

    reveal.addEventListener('click', async () => {
      try {
        const res = await window.api.logs.reveal()
        if (!res.success) this.setStatus('logs', res.error, true)
      } catch {
        this.setStatus('logs', 'Failed to open logs folder.', true)
      }
    })
  }

  private addRule(): void {
    this.syncEditorValue()
    const number = this.rules.length + 1
    const rule: BodyProcessorRule = {
      id: createRuleId(),
      name: `Processor ${number}`,
      enabled: false,
      matcher: { type: 'exact', value: 'example.com' },
      scripts: {
        httpRequest: '',
        httpResponse: '',
        websocketSent: '',
        websocketReceived: ''
      }
    }
    this.newRuleBaselines.set(rule.id, cloneRule(rule))
    this.rules.push(rule)
    this.selectedRuleId = rule.id
    this.activeScriptKey = 'httpRequest'
    this.renderProcessorWorkspace()
  }

  private async deleteRule(id: string, button: HTMLButtonElement): Promise<void> {
    this.syncEditorValue()
    const index = this.rules.findIndex((rule) => rule.id === id)
    if (index < 0) return

    const persisted = this.persistedRules.some((rule) => rule.id === id)
    button.disabled = true
    try {
      if (persisted) {
        await this.persistProcessorConfig(
          this.persistedRules.filter((rule) => rule.id !== id),
          this.processorEnabled
        )
      }
      this.rules.splice(index, 1)
      if (this.selectedRuleId === id) {
        this.selectedRuleId = this.rules[Math.min(index, this.rules.length - 1)]?.id ?? null
      }
      this.renderProcessorWorkspace()
      this.setStatus('processor', persisted ? 'Rule deleted.' : 'Draft rule deleted.')
      this.newRuleBaselines.delete(id)
      if (persisted) this.onBodyProcessorSaved()
    } catch (error) {
      this.setStatus(
        'processor',
        error instanceof Error ? error.message : 'Failed to delete rule.',
        true
      )
      button.disabled = false
    }
  }

  private selectRule(id: string): void {
    if (this.selectedRuleId === id) return
    this.syncEditorValue()
    this.selectedRuleId = id
    this.renderProcessorWorkspace()
  }

  private selectScriptTab(key: BodyProcessorScriptKey, focus = false): void {
    if (this.activeScriptKey === key) return
    this.syncEditorValue()
    this.activeScriptKey = key
    this.renderProcessorWorkspace()
    if (focus) {
      queueMicrotask(() => this.query<HTMLButtonElement>(`#processor-tab-${key}`).focus())
    }
  }

  private moveRule(id: string, delta: number): void {
    const index = this.rules.findIndex((rule) => rule.id === id)
    const target = index + delta
    if (index < 0 || target < 0 || target >= this.rules.length) return
    this.syncEditorValue()
    const [rule] = this.rules.splice(index, 1)
    this.rules.splice(target, 0, rule)
    this.renderProcessorWorkspace()
    this.announceRuleOrder(rule, target)
    void this.saveRuleOrder()
    queueMicrotask(() =>
      this.container
        .querySelector<HTMLButtonElement>(
          `.processor-rule-item[data-rule-id="${rule.id}"] .processor-rule-grip`
        )
        ?.focus()
    )
  }

  private moveRuleBefore(sourceId: string, targetId: string): void {
    if (sourceId === targetId) return
    const sourceIndex = this.rules.findIndex((rule) => rule.id === sourceId)
    const targetIndex = this.rules.findIndex((rule) => rule.id === targetId)
    if (sourceIndex < 0 || targetIndex < 0) return
    this.syncEditorValue()
    const [rule] = this.rules.splice(sourceIndex, 1)
    const adjustedTarget = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex
    this.rules.splice(adjustedTarget, 0, rule)
    this.draggedRuleId = null
    this.renderProcessorWorkspace()
    this.announceRuleOrder(rule, adjustedTarget)
    void this.saveRuleOrder()
  }

  private announceRuleOrder(rule: BodyProcessorRule, index: number): void {
    queueMicrotask(() => {
      const status = this.container.querySelector<HTMLElement>('#processor-order-status')
      if (status) status.textContent = `${rule.name} moved to priority ${index + 1}.`
    })
  }

  private refreshRuleListOnly(): void {
    const pane = this.container.querySelector<HTMLElement>('.processor-rule-pane')
    if (!pane) return
    pane.replaceWith(this.renderRulePane())
  }

  private updateRuleDirtyState(id: string): void {
    const rule = this.rules.find((entry) => entry.id === id)
    if (!rule) return
    const dirty = this.isRuleDirty(rule)
    const item = this.container.querySelector<HTMLElement>(
      `.processor-rule-item[data-rule-id="${rule.id}"]`
    )
    item?.classList.toggle('is-dirty', dirty)
    const badge = item?.querySelector<HTMLElement>('.processor-rule-dirty')
    if (badge) badge.textContent = dirty ? 'Unsaved' : ''
    if (this.selectedRuleId === id) {
      const state = this.container.querySelector<HTMLElement>('#processor-rule-save-state')
      if (state) state.textContent = dirty ? 'Unsaved changes' : ''
    }
  }

  private isRuleDirty(rule: BodyProcessorRule): boolean {
    const persisted = this.persistedRules.find((entry) => entry.id === rule.id)
    return !persisted || !areRuleFormFieldsEqual(rule, persisted)
  }

  private updateMatcherValidation(
    rule: BodyProcessorRule,
    input = this.container.querySelector<HTMLInputElement>('#processor-rule-match-value'),
    status = this.container.querySelector<HTMLElement>('#processor-rule-match-status')
  ): string | null {
    const error = matcherValidationError(rule)
    if (input) {
      input.setCustomValidity(error ?? '')
      input.setAttribute('aria-invalid', String(Boolean(error)))
    }
    if (status) {
      status.textContent = error ?? ''
      status.hidden = !error
      status.dataset.state = error ? 'error' : 'ok'
    }
    return error
  }

  private syncEditorValue(): void {
    const rule = this.selectedRule()
    if (rule && this.codeEditor) rule.scripts[this.activeScriptKey] = this.codeEditor.getValue()
  }

  private selectedRule(): BodyProcessorRule | null {
    return this.rules.find((rule) => rule.id === this.selectedRuleId) ?? null
  }

  private async formatCurrentScript(button: HTMLButtonElement): Promise<void> {
    if (!this.codeEditor) return
    button.disabled = true
    try {
      await this.codeEditor.format()
      this.setStatus('processor', 'Current script formatted.')
    } catch (error) {
      this.setStatus(
        'processor',
        error instanceof Error ? error.message.split('\n')[0] : String(error),
        true
      )
    } finally {
      button.disabled = false
    }
  }

  private async testProcessor(button: HTMLButtonElement): Promise<void> {
    const output = this.query<HTMLElement>('#processor-test-output')
    button.disabled = true
    output.dataset.state = 'loading'
    output.textContent = 'Running…'
    try {
      const input = this.readTestInput()
      const syntaxError = await validateProcessorScriptSyntax(
        input.rule.scripts[bodyProcessorScriptKey(input.context)]
      )
      if (syntaxError) throw new Error(syntaxError)
      const response = await window.api.bodyProcessor.test(input)
      if (!response.success) throw new Error(response.error)
      output.dataset.state = 'ok'
      output.textContent = !response.data.matched
        ? 'Sample URL does not match this rule, or the current script is empty.'
        : response.data.applied
          ? (response.data.body ?? '')
          : 'Rule matched; script returned undefined.'
    } catch (error) {
      output.dataset.state = 'error'
      output.textContent = error instanceof Error ? error.message : String(error)
    } finally {
      button.disabled = false
    }
  }

  private readTestInput(): BodyProcessorTestInput {
    this.syncEditorValue()
    const rule = this.selectedRule()
    if (!rule) throw new Error('Select a processor rule first.')
    const matcherError = this.updateMatcherValidation(rule)
    if (matcherError) throw new Error(matcherError)
    const status = Number(this.query<HTMLInputElement>('#processor-sample-status').value)
    if (!Number.isInteger(status) || status < 0 || status > 999) {
      throw new Error('Sample status must be an integer between 0 and 999.')
    }

    const isSocket = this.activeScriptKey.startsWith('websocket')
    const direction =
      this.activeScriptKey === 'httpRequest'
        ? 'request'
        : this.activeScriptKey === 'httpResponse'
          ? 'response'
          : this.activeScriptKey === 'websocketSent'
            ? 'sent'
            : 'received'
    const opcode = isSocket
      ? this.query<HTMLSelectElement>('#processor-sample-opcode').value === 'binary'
        ? 'binary'
        : 'text'
      : undefined
    const body = this.query<HTMLTextAreaElement>('#processor-sample-body').value
    const context: BodyProcessorContext = {
      transport: isSocket ? 'websocket' : 'http',
      direction,
      body,
      bodyEncoding: opcode === 'binary' ? 'base64' : 'utf8',
      url: this.query<HTMLInputElement>('#processor-sample-url').value,
      method: this.query<HTMLInputElement>('#processor-sample-method').value,
      status,
      requestHeaders: this.readSampleHeaders(
        '#processor-sample-request-headers',
        'request headers'
      ),
      responseHeaders: this.readSampleHeaders(
        '#processor-sample-response-headers',
        'response headers'
      )
    }
    if (opcode) {
      context.websocket = {
        opcode,
        isFinal: true,
        payloadSize: body.length,
        payloadTruncated: false
      }
    }
    return { rule: { ...cloneRule(rule), enabled: true }, context }
  }

  private readSampleHeaders(selector: string, name: string): Record<string, string> {
    const parsed = JSON.parse(this.query<HTMLTextAreaElement>(selector).value) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Sample ${name} must be a JSON object.`)
    }
    for (const value of Object.values(parsed)) {
      if (typeof value !== 'string') {
        throw new Error(`Every sample ${name} value must be a string.`)
      }
    }
    return parsed as Record<string, string>
  }

  private async saveRule(id: string, button: HTMLButtonElement): Promise<void> {
    if (this.selectedRuleId === id) this.syncEditorValue()
    const rule = this.rules.find((entry) => entry.id === id)
    if (!rule) return

    button.disabled = true
    try {
      const matcherError = this.updateMatcherValidation(rule)
      if (matcherError) {
        this.query<HTMLInputElement>('#processor-rule-match-value').focus()
        throw new Error(matcherError)
      }
      for (const script of Object.values(rule.scripts)) {
        const syntaxError = await validateProcessorScriptSyntax(script)
        if (syntaxError) throw new Error(`${rule.name}: ${syntaxError}`)
      }

      await this.persistProcessorConfig(this.mergePersistedRule(rule), this.processorEnabled)
      const savedRule = this.persistedRules.find((entry) => entry.id === id)
      const localIndex = this.rules.findIndex((entry) => entry.id === id)
      if (savedRule && localIndex >= 0) this.rules[localIndex] = cloneRule(savedRule)
      this.newRuleBaselines.delete(id)
      this.renderProcessorWorkspace()
      this.setStatus('processor', `${savedRule?.name ?? rule.name} saved.`)
      this.onBodyProcessorSaved()
    } catch (error) {
      this.setStatus(
        'processor',
        error instanceof Error ? error.message : 'Failed to save rule.',
        true
      )
      button.disabled = false
    }
  }

  private async saveRuleEnabled(
    id: string,
    input: HTMLInputElement,
    item: HTMLElement
  ): Promise<void> {
    const rule = this.rules.find((entry) => entry.id === id)
    if (!rule) return

    const enabled = input.checked
    const persisted = this.persistedRules.find((entry) => entry.id === id)
    const baseline = persisted ?? this.newRuleBaselines.get(id) ?? cloneRule(rule)
    rule.enabled = enabled
    item.classList.toggle('is-disabled', !enabled)
    input.disabled = true
    try {
      await this.persistProcessorConfig(
        this.mergePersistedRule({ ...cloneRule(baseline), enabled }),
        this.processorEnabled
      )
      const savedRule = this.persistedRules.find((entry) => entry.id === id)
      rule.enabled = savedRule?.enabled ?? enabled
      input.checked = rule.enabled
      item.classList.toggle('is-disabled', !rule.enabled)
      this.newRuleBaselines.delete(id)
      this.updateRuleDirtyState(id)
      this.onBodyProcessorSaved()
    } catch (error) {
      rule.enabled = baseline.enabled
      input.checked = rule.enabled
      item.classList.toggle('is-disabled', !rule.enabled)
      this.setStatus(
        'processor',
        error instanceof Error ? error.message : 'Failed to update rule status.',
        true
      )
    } finally {
      input.disabled = false
    }
  }

  private mergePersistedRule(rule: BodyProcessorRule): BodyProcessorRule[] {
    const rules = this.persistedRules.map(cloneRule)
    const persistedIndex = rules.findIndex((entry) => entry.id === rule.id)
    if (persistedIndex >= 0) {
      rules[persistedIndex] = cloneRule(rule)
      return rules
    }

    const localIndex = this.rules.findIndex((entry) => entry.id === rule.id)
    const persistedIds = new Set(rules.map((entry) => entry.id))
    const insertionIndex = this.rules
      .slice(0, Math.max(localIndex, 0))
      .filter((entry) => persistedIds.has(entry.id)).length
    rules.splice(insertionIndex, 0, cloneRule(rule))
    return rules
  }

  private async saveProcessorEnabled(input: HTMLInputElement): Promise<void> {
    const enabled = input.checked
    input.disabled = true
    try {
      await this.persistProcessorConfig(this.persistedRules, enabled)
      input.checked = this.processorEnabled
      this.onBodyProcessorSaved()
    } catch (error) {
      input.checked = this.processorEnabled
      this.setStatus(
        'processor',
        error instanceof Error ? error.message : 'Failed to update body processor.',
        true
      )
    } finally {
      input.disabled = false
    }
  }

  private async saveRuleOrder(): Promise<void> {
    const persistedById = new Map(this.persistedRules.map((rule) => [rule.id, rule] as const))
    const rules = this.rules
      .map((rule) => persistedById.get(rule.id))
      .filter((rule): rule is BodyProcessorRule => rule !== undefined)
      .map(cloneRule)
    if (rules.every((rule, index) => rule.id === this.persistedRules[index]?.id)) return

    try {
      await this.persistProcessorConfig(rules, this.processorEnabled)
      this.onBodyProcessorSaved()
    } catch (error) {
      this.setStatus(
        'processor',
        error instanceof Error ? error.message : 'Failed to save rule order.',
        true
      )
    }
  }

  private async persistProcessorConfig(
    rules: BodyProcessorRule[],
    enabled: boolean
  ): Promise<void> {
    const response = await window.api.bodyProcessor.saveConfig({
      enabled,
      rules: rules.map(cloneRule)
    })
    if (!response.success) throw new Error(response.error)
    this.processorEnabled = response.data.enabled
    this.persistedRules = response.data.rules.map(cloneRule)
  }

  private async load(): Promise<void> {
    await Promise.all([
      this.loadMediaPreview(),
      this.loadLogs(),
      this.loadProcessor(),
      this.mcpSettings.load()
    ])
  }

  private async loadMediaPreview(): Promise<void> {
    const memoryLimit = this.query<HTMLSelectElement>('#setting-media-preview-memory')
    const streamLarge = this.query<HTMLInputElement>('#setting-media-preview-stream')
    try {
      const response = await window.api.mediaPreview.getSettings()
      if (!response.success) throw new Error(response.error)
      this.mediaPreviewMemoryLimitMiB = response.data.mediaPreviewMemoryLimitMiB
      memoryLimit.value = String(this.mediaPreviewMemoryLimitMiB)
      streamLarge.checked = response.data.streamLargeMediaPreviews
    } catch (error) {
      memoryLimit.value = String(this.mediaPreviewMemoryLimitMiB)
      streamLarge.checked = true
      this.setStatus(
        'logs',
        error instanceof Error ? error.message : 'Failed to load media preview settings.',
        true
      )
    }
  }

  private async loadLogs(): Promise<void> {
    const persist = this.query<HTMLInputElement>('#setting-persist')
    const mediaBodies = this.query<HTMLInputElement>('#setting-media-bodies')
    const retention = this.query<HTMLInputElement>('#setting-retention')
    const maxDiskUsage = this.query<HTMLInputElement>('#setting-max-disk-usage')
    const directory = this.query<HTMLElement>('#setting-dir')
    try {
      const [settings, storage, dir] = await Promise.all([
        window.api.logs.getSettings(),
        window.api.logs.getStorageStatus(),
        window.api.logs.getDir()
      ])
      if (settings.success) {
        persist.checked = settings.data.persistLogs
        mediaBodies.checked = settings.data.persistMediaBodies
        this.retentionDays = settings.data.logRetentionDays
        this.maxLogDiskUsageMiB = settings.data.maxLogDiskUsageMiB
        retention.value = String(this.retentionDays)
        maxDiskUsage.value = String(this.maxLogDiskUsageMiB)
      } else this.setStatus('logs', settings.error, true)
      if (storage.success) this.updateStorageUsage(storage.data.usedBytes, storage.data.quotaBytes)
      else {
        this.query<HTMLElement>('#setting-storage-usage').textContent = 'Unavailable'
        this.setStatus('logs', storage.error, true)
      }
      directory.textContent = dir.success ? dir.data : 'Unavailable'
      if (!dir.success) this.setStatus('logs', dir.error, true)
    } catch {
      directory.textContent = 'Unavailable'
      this.setStatus('logs', 'Failed to load log settings.', true)
    }
  }

  private updateStorageUsage(usedBytes: number, quotaBytes: number): void {
    this.query<HTMLElement>('#setting-storage-usage').textContent =
      `${formatBytes(usedBytes)} / ${formatBytes(quotaBytes)}`
  }

  private async loadProcessor(): Promise<void> {
    const processorEnabled = this.query<HTMLInputElement>('#processor-enabled')
    try {
      const processor = await window.api.bodyProcessor.getConfig()
      if (processor.success) {
        this.processorEnabled = processor.data.enabled
        processorEnabled.checked = this.processorEnabled
        this.persistedRules = processor.data.rules.map(cloneRule)
        this.rules = this.persistedRules.map(cloneRule)
        this.selectedRuleId = this.rules[0]?.id ?? null
        this.renderProcessorWorkspace()
      } else this.setStatus('processor', processor.error, true)
    } catch {
      this.setStatus('processor', 'Failed to load body processor settings.', true)
    } finally {
      processorEnabled.disabled = false
    }
  }

  private query<T extends Element>(selector: string): T {
    return this.container.querySelector<T>(selector)!
  }

  private setStatus(_tab: SettingsTab, message: string, isError = false): void {
    this.onStatus(message, isError)
  }
}

function cloneRule(rule: BodyProcessorRule): BodyProcessorRule {
  return { ...rule, matcher: { ...rule.matcher }, scripts: { ...rule.scripts } }
}

function areRuleFormFieldsEqual(left: BodyProcessorRule, right: BodyProcessorRule): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.matcher.type === right.matcher.type &&
    left.matcher.value === right.matcher.value &&
    SCRIPT_TABS.every(({ key }) => left.scripts[key] === right.scripts[key])
  )
}

function matcherValidationError(rule: BodyProcessorRule): string | null {
  if (new TextEncoder().encode(rule.matcher.value).byteLength > MAX_BODY_PROCESSOR_MATCHER_BYTES) {
    return 'Hostname or expression exceeds the 4 KiB limit.'
  }
  if (rule.matcher.type === 'exact') {
    try {
      normalizeBodyProcessorExactHostname(rule.matcher.value)
      return null
    } catch (error) {
      return error instanceof Error ? `${error.message}.` : 'Enter a valid hostname.'
    }
  }

  if (!rule.matcher.value.trim()) return 'Regular expression is required.'
  try {
    new RegExp(rule.matcher.value, 'i')
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `Invalid regular expression: ${message}.`
  }
}

function createRuleId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `processor-${Date.now()}-${Math.random().toString(36).slice(2)}`
}
