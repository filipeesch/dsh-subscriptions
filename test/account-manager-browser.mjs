// Optional standalone UI check and capture for the account rows, the Manage
// dialog, and the provider-wide settings panel. No live server or real account
// settings are used.
// PLAYWRIGHT_PATH=/path/to/playwright-core node test/account-manager-browser.mjs
import assert from 'node:assert/strict'
import { mkdir, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const dependencies = await readdir('node_modules/.pnpm')
const packagePath = (name) =>
  resolve(
    'node_modules/.pnpm',
    dependencies.find((entry) => entry.startsWith(`${name}@`)),
    'node_modules',
    name,
  )
const { build } = await import(
  pathToFileURL(`${packagePath('rolldown')}/dist/index.mjs`)
)
const { chromium } = await import(
  pathToFileURL(`${process.env.PLAYWRIGHT_PATH}/index.mjs`)
)
const result = await build({
  input: 'test/account-manager-browser.fixture.tsx',
  resolve: {
    alias: { 'react-dom/client': `${packagePath('react-dom')}/client.js` },
  },
  transform: { define: { 'process.env.NODE_ENV': '"production"' } },
  output: { format: 'iife' },
  write: false,
})
const code = result.output.find((file) => file.type === 'chunk').code
const outDir = resolve(process.env.CAPTURE_DIR ?? '.cache/apply-captures')
await mkdir(outDir, { recursive: true })
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}),
})
const TOKENS = `
:root {
  --dsw-alias-label-primary: #20212b;
  --dsw-alias-label-secondary: #444654;
  --dsw-alias-label-primary-foreground: #ffffff;
  --dsw-alias-label-tertiary: #626575;
  --dsw-alias-border-l1: #e8e9f0;
  --dsw-alias-border-l2: #dedee6;
  --dsw-alias-border-l3: #d2d3dc;
  --dsw-alias-border-l4: #c6c7d2;
  --dsw-alias-bg-layer-1: #ffffff;
  --dsw-alias-bg-layer-2: #f7f7fa;
  --dsw-alias-bg-layer-3: #ffffff;
  --dsw-alias-bg-skeleton: #f0f1f5;
  --dsw-alias-settings-card-fill: #ffffff;
  --dsw-alias-settings-card-stroke: #e3e4ea;
  --dsw-alias-state-warn-label: #b54708;
  --dsw-alias-state-error-primary: #b42318;
  --dsw-alias-state-business-primary: #5369dc;
  --dsw-alias-brand-primary: #5369dc;
  --dsw-alias-button-primary-fill: #20212b;
  --dsw-alias-button-primary-hover: #3a3c4a;
  --dsw-alias-interactive-bg-hover: #f0f1f5;
  --dsw-alias-interactive-bg-active: #e8e9f0;
  --dsw-alias-bg-mask-1: #0006;
  --dsw-elevation-prominent: 0 20px 70px #0004;
  --dsw-focus-ring-width: 2px;
  --dsw-focus-ring-color: #5369dc;
  --dsw-radius-sm: 6px;
  --dsw-radius-md: 8px;
  --dsw-radius-lg: 16px;
  --dsw-radius-xl: 20px;
  --dsw-radius-panel: 16px;
}
body[data-ds-dark-theme] {
  --dsw-alias-label-primary: #f2f2f5;
  --dsw-alias-label-secondary: #c9cad6;
  --dsw-alias-label-primary-foreground: #15161c;
  --dsw-alias-label-tertiary: #a0a2b0;
  --dsw-alias-border-l1: #2c2e3a;
  --dsw-alias-border-l2: #3a3c4a;
  --dsw-alias-border-l3: #444656;
  --dsw-alias-border-l4: #505266;
  --dsw-alias-bg-layer-1: #15161c;
  --dsw-alias-bg-layer-2: #1c1d25;
  --dsw-alias-bg-layer-3: #24252f;
  --dsw-alias-bg-skeleton: #24252f;
  --dsw-alias-settings-card-fill: #1c1d25;
  --dsw-alias-settings-card-stroke: #333544;
  --dsw-alias-state-warn-label: #f0b04c;
  --dsw-alias-state-error-primary: #f07a70;
  --dsw-alias-state-business-primary: #8f9bf5;
  --dsw-alias-brand-primary: #8f9bf5;
  --dsw-alias-button-primary-fill: #f2f2f5;
  --dsw-alias-button-primary-hover: #d7d8e2;
  --dsw-alias-interactive-bg-hover: #24252f;
  --dsw-alias-interactive-bg-active: #2c2e3a;
  --dsw-alias-bg-mask-1: #000a;
}
body { margin: 0; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: 14px system-ui; }
dialog::backdrop { background: var(--dsw-alias-bg-mask-1); }
`
const newPage = async ({ width, height, theme, locale = 'en' }) => {
  const page = await browser.newPage({ viewport: { width, height } })
  page.on('pageerror', (error) => {
    throw error
  })
  await page.setContent(`<style>${TOKENS}</style><div id="root"></div>`)
  await page.evaluate(
    ({ dark, lang }) => {
      document.body.toggleAttribute('data-ds-dark-theme', dark)
      window.__fixtureLocale = lang
    },
    { dark: theme === 'dark', lang: locale },
  )
  await page.addScriptTag({ content: code })
  await page.locator('.dsh-subscriptions-settings').waitFor()
  return page
}
const usageCalls = (page) =>
  page.evaluate(() =>
    window.calls
      .filter((call) => call.endpoint.endsWith('.usage'))
      .map((call) => call.payload.account),
  )
const assertNoOverflow = async (page, label) => {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  )
  assert.equal(overflow, false, `no horizontal scroll: ${label}`)
}
const assertTargets = async (page, label) => {
  const small = await page.evaluate(() => {
    const roots = [
      ...document.querySelectorAll(
        '.dsh-subscriptions-settings, dialog.dsh-subscription-manager',
      ),
    ]
    const targets = []
    for (const root of roots) {
      for (const element of root.querySelectorAll(
        'button, summary, input:not([type=checkbox]), select, label',
      )) {
        if (element.tagName === 'LABEL') {
          if (!element.querySelector(':scope > input[type="checkbox"]'))
            continue
        }
        const rect = element.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) continue
        const dialog = element.closest('dialog')
        if (dialog !== null && !dialog.open) continue
        if (rect.height < 43.5)
          targets.push({
            tag: element.tagName,
            text: element.textContent?.trim().slice(0, 40),
            height: rect.height,
          })
      }
    }
    return targets
  })
  assert.deepEqual(small, [], `44 px targets: ${label}`)
}
const shot = async (page, name) => {
  await page.screenshot({
    path: join(outDir, name),
    fullPage: false,
  })
}
try {
  for (const [width, height] of [
    [390, 900],
    [768, 1000],
    [1280, 1000],
  ]) {
    for (const theme of ['light', 'dark']) {
      const label = `${width}-${theme}`
      const page = await newPage({ width, height, theme })
      const accountRows = page.getByRole('button', {
        name: /^Claude · /,
      })
      assert.equal(await accountRows.count(), 2, 'two visible account rows')
      assert.match(
        await page.locator('.dsh-subscriptions-settings').innerText(),
        /2 accounts connected · each has its own group in the model picker/,
      )
      assert.deepEqual(
        await usageCalls(page),
        [],
        'no usage read while collapsed',
      )
      await assertTargets(page, `collapsed ${label}`)
      await assertNoOverflow(page, `collapsed ${label}`)
      await shot(page, `roster-${label}.png`)

      await page.getByRole('button', { name: /^Claude · Work/ }).click()
      await page.getByText('Weekly').first().waitFor()
      assert.deepEqual(await usageCalls(page), ['work'], 'only Work was read')
      await assertNoOverflow(page, `work-open ${label}`)
      await shot(page, `work-open-${label}.png`)

      await page.getByRole('button', { name: 'Manage', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByText('Manage Claude · Work').waitFor()
      await dialog.getByRole('button', { name: 'Save account' }).waitFor()
      assert.equal(
        await dialog.getByRole('button', { name: 'Save account' }).isDisabled(),
        true,
        'a clean account form cannot save',
      )
      await assertTargets(page, `manage ${label}`)
      await assertNoOverflow(page, `manage ${label}`)
      await shot(page, `manage-work-${label}.png`)

      await dialog.getByLabel('Account name').fill('Trabalho')
      await dialog.getByText('Unsaved changes to Trabalho').waitFor()
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.deepEqual(
        await page.evaluate(() => window.saved),
        [],
        'Cancel wrote nothing',
      )

      await page.getByRole('button', { name: 'Manage', exact: true }).click()
      const dialog2 = page.getByRole('dialog')
      await dialog2.getByText('Manage Claude · Work').waitFor()
      await dialog2.getByText('Advanced · Automatic account pool').click()
      await dialog2.getByText('Separate from the picker').waitFor()
      await assertTargets(page, `manage-pool ${label}`)
      await shot(page, `manage-work-pool-${label}.png`)
      await dialog2.getByLabel('Account name').fill('Trabalho')
      await dialog2.getByRole('button', { name: 'Save account' }).click()
      await dialog2.waitFor({ state: 'detached' })
      const saved = await page.evaluate(() => window.saved)
      assert.equal(saved.length, 1, 'one save wrote one settings document')
      assert.equal(saved[0].accounts.work.alias, 'Trabalho')
      assert.deepEqual(saved[0].accounts.personal, {
        entryModels: ['claude-sonnet-4-8'],
      })

      await page
        .getByRole('button', {
          name: 'Provider settings · All Claude accounts',
        })
        .click()
      await page.getByText('These apply to every Claude account').waitFor()
      await page.getByText('Edit model list').waitFor()
      await assertTargets(page, `provider-settings ${label}`)
      await assertNoOverflow(page, `provider-settings ${label}`)
      await shot(page, `provider-settings-${label}.png`)

      await page
        .getByRole('button', { name: 'Add account', exact: true })
        .click()
      const addDialog = page.getByRole('dialog')
      await addDialog.getByText('Add a Claude account').waitFor()
      assert.ok(
        await addDialog
          .getByRole('button', { name: 'Import Claude Code' })
          .isVisible(),
        'the Claude Code import path stays reachable',
      )
      await assertTargets(page, `add-account ${label}`)
      await shot(page, `add-account-${label}.png`)
      await addDialog.getByRole('button', { name: 'Cancel' }).click()
      await addDialog.waitFor({ state: 'detached' })

      if (theme === 'light' && width === 390) {
        await page.evaluate(() => {
          window.catalogUnavailable = true
        })
        await page.getByRole('button', { name: /^Claude · Work/ }).click()
        await page.getByRole('button', { name: /^Claude · Work/ }).click()
        await page.getByText('Model list unavailable').waitFor()
        assert.ok(
          await page
            .getByRole('button', { name: 'Retry reading models' })
            .isVisible(),
        )
        await shot(page, `catalog-unavailable-${label}.png`)
      }
      await page.close()
    }
  }

  // Chinese rendering check of the row and the Manage dialog.
  const zhPage = await newPage({
    width: 390,
    height: 900,
    theme: 'light',
    locale: 'zh',
  })
  await zhPage.getByRole('button', { name: /^Claude · Work/ }).click()
  await zhPage.getByText('每周').first().waitFor()
  await zhPage.getByRole('button', { name: '管理', exact: true }).click()
  const zhDialog = zhPage.getByRole('dialog')
  await zhDialog.getByText('管理 Claude · Work').waitFor()
  assert.match(
    await zhDialog.innerText(),
    /选择器中的模型/,
    'the Manage dialog renders Chinese copy',
  )
  await assertNoOverflow(zhPage, 'zh manage')
  await assertTargets(zhPage, 'zh manage')
  await shot(zhPage, 'manage-work-390-light-zh.png')
  await zhPage.close()
  console.log('account manager browser check passed; captures in', outDir)
} finally {
  await browser.close()
}
