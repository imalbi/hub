import { expect, type Locator, type Page } from '@playwright/test';

/** The open proposal card of an assistant turn (step 195): `ApprovalCard` is a fieldset, role group. */
export function proposalCard(scope: Page | Locator, title: string) {
  return scope.getByRole('group', { name: `Proposta, non ancora salvata: ${title}` });
}

/** Checks the proposal shows `detail`, taps Aggiungi and waits for the collapsed "Aggiunto" row. */
export async function addProposal(scope: Page | Locator, title: string, detail: string) {
  const card = proposalCard(scope, title);
  await expect(card.getByText(detail)).toBeVisible();
  await card.getByRole('button', { name: 'Aggiungi', exact: true }).click();
  await expect(proposalCard(scope, title)).toHaveCount(0);
  await expect(scope.getByRole('group', { name: /^Aggiunto: / }).first()).toBeVisible();
}
