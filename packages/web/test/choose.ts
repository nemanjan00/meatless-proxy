import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

/** Picks an option of one of the app's dropdowns (Radix Select): opens it, then clicks the option by its name. */
export async function choose(trigger: HTMLElement, option: string | RegExp, user: Pick<typeof userEvent, 'click'> = userEvent) {
  await user.click(trigger)
  const item = await screen.findByRole('option', { name: option })
  await user.click(item)
  // Radix ignores the first pointer-up after opening when the pointer hasn't moved (jsdom never moves it), so a
  // menu that opened late is still open here: click once more.
  if (item.isConnected) await user.click(item)
}
