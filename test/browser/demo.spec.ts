import { expect, test } from '@playwright/test'

test('translates the hard cases, restores, and flips direction', async ({ page }) => {
  await page.goto('/?provider=fake')
  const select = page.locator('lingo-switcher select')

  await select.selectOption('es')
  await expect(page.locator('#stats')).toContainText('units')
  await expect(page).toHaveURL(/[?&]lang=es(?:&|$)/)

  await expect(page.locator('#dropdown li').first()).toHaveText('¤Laptops¤')
  await expect(page.locator('my-card p')).toHaveText('¤This text lives inside an open shadow root.¤')
  await expect
    .poll(() =>
      page.evaluate(() => {
        const host = document.querySelector('my-closed-card')
        if (!host || host.shadowRoot !== null) return 'not-closed'
        const preload = (
          window as unknown as {
            lingoweavePreload?: { getShadowRoot: (el: Element) => ShadowRoot | null }
          }
        ).lingoweavePreload
        return preload?.getShadowRoot(host)?.querySelector('p')?.textContent ?? ''
      }),
    )
    .toBe('¤This text lives inside a closed shadow root.¤')
  await expect(page.frameLocator('#demo-iframe').locator('p')).toHaveText(
    '¤This paragraph lives inside a same-origin iframe.¤',
  )
  await expect(page.locator('#glossary-sentence')).toHaveText(
    '¤Powered by LingoWeave Cloud for instant global reach.¤',
  )
  await expect(page.locator('#inline-code')).toHaveText('¤Run npm install lingoweave to start.¤')
  await expect(page.locator('input[placeholder]')).toHaveAttribute('placeholder', '¤Search products¤')
  await expect(page.locator('dialog h2')).toHaveText('¤Confirm your order¤')
  await expect(page.locator('fieldset p[translate="no"]')).toHaveText('Acme Corporation')
  await expect(page.locator('fieldset code')).toHaveText('npm install lingoweave')

  await page.click('#export')
  await expect(page.locator('#export-output')).toBeVisible()
  await expect(page.locator('#export-output')).toContainText('"Laptops": "¤Laptops¤"')

  await page.click('#add')
  await expect(page.locator('fieldset').first().locator('p').last()).toHaveText(/^¤Injected after load/)

  await select.selectOption('ar')
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
  await expect(page).toHaveURL(/[?&]lang=ar(?:&|$)/)

  await select.selectOption('en')
  await expect(page.locator('fieldset').first().locator('p').first()).toHaveText('Welcome to the store.')
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr')
  await expect(page.locator('#stats')).toHaveText('source language')
  await expect(page).not.toHaveURL(/[?&]lang=/)
  await expect(page.frameLocator('#demo-iframe').locator('p')).toHaveText(
    'This paragraph lives inside a same-origin iframe.',
  )
  await expect
    .poll(() =>
      page.evaluate(() => {
        const host = document.querySelector('my-closed-card')!
        const preload = (
          window as unknown as {
            lingoweavePreload?: { getShadowRoot: (el: Element) => ShadowRoot | null }
          }
        ).lingoweavePreload
        return preload?.getShadowRoot(host)?.querySelector('p')?.textContent ?? ''
      }),
    )
    .toBe('This text lives inside a closed shadow root.')
})
