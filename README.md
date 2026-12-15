<h1 align="center">
  <a href="https://omnibus.cash"><img src="docs/brand/omnibus-cash.svg" width="100%" alt="Omnibus Cash — Pay by name. Verify the receipt."></a>
</h1>

<p align="center">
  <strong><a href="https://omnibus.cash/app">Open the app</a></strong> &nbsp; · &nbsp;
  <a href="https://omnibus.cash/docs">Guides</a> &nbsp; · &nbsp;
  <a href="https://omnibus.cash/quantum-proof">Verify&nbsp;a&nbsp;receipt</a> &nbsp; · &nbsp;
  <a href="https://omnibus.cash/reserves">Reserves</a>
</p>

**Omnibus Cash** is a custodial USDC account on Solana. Pay someone by their `.strt` handle, withdraw to a wallet, or use USDC to order a virtual card. Anyone with a signed receipt can check who issued it and whether the payment details have changed.

Use this guide to trace a payment, [check a signed receipt](#quantum-proof) or [verify your balance offline](#verify-a-snapshot-offline). Developers can [run the backend tests](#backend) locally or explore the [proposed API](#developer-preview).

> **Available today** · Solana USDC, payments by handle, signed receipts and USDC reserve checks. Card orders depend on the issuer. Bills require an open, funded series.
>
> **Planned** · Native Bitcoin, Lightning, BTC ↔ USDC conversion, Bitcoin publication of reserve commitments and token-based discounts. Do not send BTC to a Solana deposit address.

[Accounts](#accounts-and-payments) · [Cards and Bills](#cards-and-bills) · [Quantum Proof](#quantum-proof) · [Reserves](#proof-of-reserves) · [Fees](#fees-and-discounts) · [Roadmap](#product-roadmap) · [Backend](#backend) · [API preview](#developer-preview)

## Accounts and payments

### Choose the right destination

| To do this | Use | What happens |
| --- | --- | --- |
| Fund an account | [Deposit](https://omnibus.cash/docs/deposit) | Omnibus prepares a transfer of native USDC on Solana. Your wallet signs it and pays the network costs. The service credits the matching finalized transfer. |
| Pay another account | [Send](https://omnibus.cash/docs/send) | Enter a handle such as `alex.strt`. Omnibus debits one account and credits the other in a single ledger transaction. |
| Move USDC to a wallet | [Withdraw](https://omnibus.cash/docs/withdraw) | Enter a Solana wallet address. Omnibus reserves the amount, submits the transfer and records the transaction signature when available. |

**Start a deposit inside the app.** The prepared payment carries a reference that links it to your account. The identity in Settings identifies your account to Omnibus. Use the deposit flow for funding.

Solana deposits and withdrawals are public. An internal payment has an Omnibus reference and no separate on-chain transaction. The operator can see the ledger entries. Hiding amounts on your screen only changes what the device displays.

### Follow a payment from start to finish

Suppose you deposit **120 USDC**, send **35 USDC** to `alex.strt` and withdraw **25 USDC**. The same money moves through two different balances.

| Event | Available | Reserved | Evidence |
| --- | ---: | ---: | --- |
| Deposit credited | 120 USDC | 0 USDC | Solana transaction and account credit |
| Alex receives the payment | 85 USDC | 0 USDC | Internal payment reference |
| Withdrawal queued | 60 USDC | 25 USDC | Pending withdrawal record |
| Withdrawal completed | 60 USDC | 0 USDC | Solana transaction and completed receipt |

**Available** funds can be spent. **Reserved** funds are committed to a pending operation. If the service confirms a failure, it can release the reservation. If the result is uncertain, check the [original request](https://omnibus.cash/docs/status) before trying again. A pending withdrawal cannot produce a completed receipt.

### Access and custody

- **Account access.** Create or restore an account, set a device password and register a [handle](https://omnibus.cash/docs/handles). Email can help retrieve an encrypted backup. Keep your recovery words and backup credentials private.
- **Custody.** Omnibus controls the treasury keys and records customer balances on its ledger. Recovery words restore access to the account. They do not give the holder direct control of the pooled treasury.
- **Device approval.** You can enroll a browser under **Settings → Quantum Proof**. Store the separate recovery file securely before relying on that device. Lock the app before leaving a shared screen.

Read the [account guide](https://omnibus.cash/docs/account), [recovery instructions](https://omnibus.cash/docs/security) and [custody disclosures](https://omnibus.cash/docs/custody).

## Cards and Bills

### Virtual cards

A card order starts with a time-limited USDC quote. Check the opening card balance, issuer cost, Omnibus fee and total reservation. Requesting a quote leaves your balance unchanged.

1. **Review and confirm once.** Omnibus checks the quote and available balance before reserving the total.
2. **Track the existing order.** The issuer may accept, decline or keep it under review. An unresolved response needs reconciliation. Avoid placing a second order.
3. **Check the result.** A confirmed order settles the reservation. A confirmed rejection releases it. After issuance, the issuer holds the card balance separately from the Omnibus account.

The [card guide](https://omnibus.cash/docs/card) covers balance, activity, card details and freezing or unfreezing a supported card. Availability, eligible regions, verification requirements, merchant restrictions and refund terms depend on the issuer.

### Bills

A Bill commits USDC until maturity, when you can redeem it for its face value from Omnibus. For example, buying a **10 USDC** Bill for **9.90 USDC** commits the purchase amount until maturity. The treasury must allocate the remaining **0.10 USDC** from its share of earned revenue before that capacity can go on sale.

Customer deposits cannot fund that difference. Bills have no government backing or deposit insurance. There is no early redemption, resale or transfer. Review the exact price, closing date and maturity of the [available series](https://omnibus.cash/docs/bills).

## Quantum Proof

<a href="https://omnibus.cash/quantum-proof"><img src="docs/brand/quantum-proof.svg" width="100%" alt="The same receipt bytes must pass Ed25519 and ML-DSA-65 checks against the trusted issuer keys."></a>

**Quantum Proof v2** requires two valid signatures over the same canonical message. Omnibus combines [Ed25519](https://www.rfc-editor.org/rfc/rfc8032) and [ML-DSA-65](https://csrc.nist.gov/pubs/fips/204/final). The verifier checks the expected issuer identity independently of the keys supplied in a receipt.

| Record | Who signs | What the signatures cover |
| --- | --- | --- |
| Device approval | An enrolled device | The account, action, request fields, nonce and expiry. A withdrawal binds the destination and amount. |
| Payment receipt | Omnibus | The payment ID, kind, recipient, asset, amount, network, status and timestamps. A settled deposit or withdrawal also has a transaction signature. |
| Reserve report | The report publisher | The snapshot time, report mode, liability roots and sums, reserve readings and chain references where available. |

### Check a receipt without an account

1. The payer opens **Overview → Activity** and exports the signed JSON for a completed payment.
2. The recipient opens [Verify a receipt](https://omnibus.cash/quantum-proof) and selects the file. The browser checks both signatures.
3. Compare the recipient, amount, asset and payment reference with your own records. For a deposit or withdrawal, follow the transaction to Solana and check the destination.
4. If you are fulfilling an order, match the payment to one order and record its ID as used. A valid receipt can be copied and presented more than once.

A missing signature, a changed amount or an untrusted issuer fails the v2 check. Legacy single-signature records must be identified separately. A device approval authorizes a request, while a receipt records the operator’s report of completion. Only the custodian submits the treasury transaction.

> **Scope** · Quantum Proof covers Omnibus documents and device approvals. It leaves network signatures unchanged and cannot establish solvency or protect a compromised device. The implementation has not undergone an independent security audit.

If a trusted browser is lost, freeze new payments and use the [device recovery procedure](https://omnibus.cash/docs/quantum-proof). Previously accepted requests may still settle. Signing in by email alone cannot replace an enrolled device.

## Proof of reserves

A signed report answers three questions separately. **Who published it?** **Does it include my balance?** **How do the reported reserves compare with the recorded obligations?**

Open [Reserves](https://omnibus.cash/reserves) to review the USDC report. Check the snapshot time and finalized Solana slot. From an unlocked account, select **Verify my balance** and compare the amounts with your records at that same point in time. Today's available balance can differ from yesterday’s snapshot.

### How the totals work

- **Customer liabilities.** Each account contributes its available and reserved amounts once. Held USDC Bills count at face value. A salted Merkle sum tree commits to account data and amounts. The path for one account lets the holder recompute the root and its sum.
- **Reserves.** The USDC calculation sets aside operator revenue and unused Bill allocations. Issuer-held card balances, the project token and operating liquidity for Lightning sit outside the reported customer reserve.
- **Coverage.** Divide reserves by liabilities for the same asset at the same snapshot. The target is at least 100% for each asset. A missing reading is unverified. A surplus in one asset cannot cover a shortfall in another.

**Illustrative two-asset snapshot** · The numbers below demonstrate the calculation. They are fictional and include the proposed Bitcoin balance.

| Asset | Reserves | Liabilities | Coverage |
| --- | ---: | ---: | ---: |
| USDC on Solana | 501,000 USDC | 500,000 USDC | 100.2% |
| Native Bitcoin | 102.40 BTC | 100.00 BTC | 102.4% |

### Verify a snapshot offline

Download the report and verifier from [Reserves](https://omnibus.cash/reserves). For an account check, also download the private proof for that snapshot. Review the verifier before running it. From the download directory, use Node.js to check the signed report.

```bash
node verify-reserves.mjs omnibus-report.json
```

To include your own balance, replace the placeholder with the **public account identity** from Settings. Keep the proof file local. It contains account-level information.

```bash
node verify-reserves.mjs omnibus-report.json omnibus-proof.json "YOUR_PUBLIC_ACCOUNT_ID"
```

A report-only run leaves inclusion unchecked. A successful inclusion check means the supplied account amounts are in the signed tree. Compare those amounts with your own statement.

**Planned Bitcoin publication.** The proposed inscription commits to a hash of the signed report and both liability roots. Account-level paths stay private. An independent verifier would compare the commitment with the inscription and separately check its confirmation in Bitcoin.

Publication can make changes to an earlier report detectable. It cannot establish whether every customer was included, whether the operator owns the assets free of liens or what happened after the snapshot. See the [reserve guide](https://omnibus.cash/docs/reserves) and [Bitcoin Optech’s discussion of proof of reserves](https://bitcoinops.org/en/topics/proof-of-reserves/).

## Fees and discounts

Check the total in the app before confirmation. Compare the **service fee** with network costs, issuer charges and the amount that reaches the destination. The holder column describes a proposal.

| Operation | Standard service fee | Proposed holder fee |
| --- | ---: | ---: |
| USDC deposit or withdrawal | 0 USDC | 0 USDC |
| USDC payment by handle | 0 USDC | 0 USDC |
| Virtual card issuance | 0.08% of issuer price | 0% |
| Quantum Proof and reserve checks | Included | Included |
| BTC payment by handle · planned | 0 BTC | 0 BTC |
| BTC ↔ USDC conversion · planned | 0.50% | 0.25% |

Deposits and withdrawals start at **1 USDC**. The paying wallet covers the Solana costs of a deposit. Omnibus covers the withdrawal network fee. Check [fees and limits](https://omnibus.cash/docs/fees) and the current in-app quote before submitting.

**Card example.** If the issuer price is 100 USDC, the service fee is 0.08 USDC and the total is 100.08 USDC. A waiver would remove only the service fee. The issuer price can differ from the amount loaded onto the card.

**Exchange example.** On a proposed 1,000 USDC exchange, the standard service fee would be 5 USDC. A qualifying wallet would pay 2.50 USDC.

<details>
<summary><strong>Proposed token eligibility and creator fees</strong></summary>

The proposal uses a Solana token launched by the project team on Pump.fun. The user would prove control of a linked address, and Omnibus would check the token balance before quoting the discount. Tokens would stay in the user’s wallet. The qualifying threshold is still open.

Selling tokens could change future quotes. Access to the account, balances, existing cards, history and verification tools would remain independent of eligibility.

If the project receives creator fees, the proposed monthly statement would show how much went first to Bitcoin publication and the public verifier, then to budgeted subsidies for Lightning and USDC withdrawal costs. Core operations remain an operating-budget responsibility. Customer reserves are excluded from this budget.

</details>

## Product roadmap

The following seven updates are planned after launch. Their order expresses priorities, with no fixed release dates. Quantum Proof is already available.

| Release | Feature | What changes for the user |
| --- | --- | --- |
| 01 | **Drops** | Share a USDC claim link or QR code. Limit claims per account and return the unclaimed amount at expiry. |
| 02 | **Card Hub** | Manage multiple virtual cards with separate balances, labels and freeze controls, subject to issuer support. |
| 03 | **Multichain** | Receive native USDC on Base and choose Solana for withdrawal from one account balance. |
| 04 | **Deals** | Reserve a project budget and pay for approved milestones. Keep disputed funds separate from completed payments. |
| 05 | **Teams** | Give a manager permission to prepare a payout batch and an owner permission to approve the exact list. |
| 06 | **Bitcoin** | Add native BTC, Lightning invoices, payments by handle, conversion and Bitcoin commitments for reserve reports. |
| 07 | **Autopilot** | Preview a rule, set limits and split incoming funds between the team and operating expenses. Pause it when needed. |

### A day with the proposed Bitcoin account

A designer receives **600 USDC** by handle and **0.01 BTC** at a Bitcoin address. Separate balances let the designer choose which asset to spend. The example below excludes network and routing fees.

| Event | USDC | BTC in satoshis |
| --- | ---: | ---: |
| Both payments received | 600.00 | 1,000,000 |
| Send 100 USDC to a collaborator | 500.00 | 1,000,000 |
| Pay a Lightning invoice for 20,000 sats | 500.00 | 980,000 |
| Order a card at a total price of 100.08 USDC | 399.92 | 980,000 |

The proposed Bitcoin flow would show a native address for an on-chain payment or a BOLT 11 invoice for Lightning. Users would review the amount, routing fee and expiry before paying. A card order would draw from USDC. If the USDC balance were short, conversion would require a separate quote and confirmation.

## Backend

Use **Node.js 26** and npm. Run these commands from the repository root. The tests use synthetic accounts, temporary databases and local substitutes for external services. No wallet, API key or deposit is required.

```sh
npm ci
npm run typecheck
npm test
```

### Code map

| Area | Where to start | What to inspect |
| --- | --- | --- |
| Account ledger | [ledger.ts](services/node/src/custody/ledger.ts) | Signed requests, balances, reservations and transfers between handles |
| Revenue | [economics.ts](services/node/src/custody/economics.ts) | Integer arithmetic, rounding and the split of earned fees |
| Request format | [custodial.ts](packages/sdk/src/custodial.ts) | Signature domain, payment references and account records |
| Settlement | [chain.ts](services/node/src/custody/chain.ts) | Deposit references, finalized changes in USDC balances and withdrawal confirmation |
| Bills | [bills.ts](services/node/src/custody/bills.ts) | Funding rewards from earned treasury revenue and redeeming positions |
| Receipts and reserves | [quantum.ts](services/node/src/custody/quantum.ts) · [verify-reserves.ts](tools/verify-reserves.ts) | Device signatures, report identity and account inclusion |
| Bitcoin preview | [bitcoin.ts](services/node/src/custody/bitcoin.ts) | Optional Bitcoin, Lightning and conversion code under separate configuration |
| Virtual cards | [cards.ts](services/node/src/custody/cards.ts) · [vibed.ts](services/node/src/custody/vibed.ts) · [buvei.ts](services/node/src/buvei.ts) | Expiring quotes, one reservation per order, issuance and reconciliation |
| HTTP service | [main.ts](services/node/src/custody/main.ts) | Route registration, service configuration and worker startup |

### Trace one payment

Start with the [settlement tests](services/node/test/custody.test.ts). Follow a deposit reference into the ledger, then compare the sender’s debit with the recipient’s credit. For a different failure mode, read the [issuer tests](services/node/test/custody-vibed.test.ts). They exercise the gap between creating a card and confirming its opening balance.

**Operational boundary.** Running the service connects to Solana mainnet. Startup requires `RPC_URL`, `NODE_KEY`, `CUSTODY_DB_PATH` and `CUSTODY_TREASURY_FILE`. Keep sensitive files outside the checkout. The public tree excludes deployment credentials, customer data and operator configuration. The presence of a provider adapter does not establish availability on the hosted service.

### Source history

The public import combines three stages of development. The request router and rate limiter match the October 7, 2026 Git revision `6881f03`. Revenue calculations, recovery logic and history tests match the November 25 source archive. The December 16 export integrates the current service and test fixtures. The import commits record when this repository received the code.

The `backend/ledger`, `backend/settlement` and `backend/cards` branches preserve successive stages of the import. Use `main` for the complete service.

The operator service and shared protocol code use the [MIT license](packages/sdk/LICENSE). The country calling code dataset has its [own license](packages/sdk/src/card-countries.LICENSE).

## Developer preview

**Omnibus Core** is the working name for the proposed public TypeScript interfaces. The package names and methods below are proposals. The examples illustrate the intended behavior and cannot run against the hosted app.

### Money and identity

| Value | Representation | Example |
| --- | --- | --- |
| Recipient handle | Registered, normalized name | `alex.strt` |
| Public account identity | Account identifier used for an inclusion check | Copy from Settings |
| USDC amount | Decimal string of integer millionths | `"100000000"` means 100 USDC |
| BTC amount | Decimal string of integer satoshis | `"20000"` means 0.0002 BTC |
| Payment ID | Unique reference for a payment | Compare with a trusted order record |

Keep money in integer units throughout a calculation. For a quote, retain the asset, fee currency, amount to receive, total debit and expiry together. A change to the terms requires fresh approval.

### Proposed sandbox APIs

<details>
<summary><strong>01 · Prepare a payment and create a Lightning invoice</strong></summary>

```ts
import { Omnibus } from "@omnibus/sdk"

const client = new Omnibus({ network: "sandbox" })

const transfer = await client.payments.prepare({
  recipient: "alex.strt",
  asset: "USDC",
  amountMinor: "100000000",
  reference: "inv-1042"
})

const invoice = await client.lightning.createInvoice({
  amountSats: "20000",
  memo: "Design review"
})

console.log(transfer.recipient, transfer.fee, invoice.bolt11)
```

The first call prepares a payment for review. The second creates a request to **receive** bitcoin. Paying someone else’s invoice is a separate action.

</details>

<details>
<summary><strong>02 · Request independent conversion and card quotes</strong></summary>

```ts
const swap = await client.convert.quote({
  from: "BTC",
  to: "USDC",
  amountMinor: "100000"
})

const card = await client.cards.quote({
  offerId: "demo-card-100",
  fundingAsset: "USDC"
})

console.log(swap.rate, swap.fee, swap.receiveAmount, swap.expiresAt)
console.log(card.issuerPrice, card.serviceFee, card.total)
```

The user must confirm each quote separately. Requesting the card price must never trigger a BTC sale or reserve funds.

</details>

<details>
<summary><strong>03 · Check a receipt against a merchant’s order</strong></summary>

This proposed adapter takes a receipt from the payer and trusted issuer keys from merchant configuration. The merchant looks up the expected payment ID in its own records. An internal order number such as `inv-1042` and the Omnibus payment ID are separate identifiers.

```ts
import { verifyDocument } from "@omnibus/quantum-proof"

const check = await verifyDocument({
  document: receiptFile,
  trustedKeys: merchantConfig.receiptIssuerKeys,
  policy: {
    version: 2,
    kind: "receipt",
    requiredSignatures: ["Ed25519", "ML-DSA-65"]
  },
  expected: {
    id: order.omnibusPaymentId,
    kind: "transfer",
    network: "Omnibus",
    recipient: "alex.strt",
    asset: "USDC",
    amount: "100000000",
    status: "completed"
  }
})

if (!check.valid) throw new Error("Receipt verification failed")
```

Before fulfillment, confirm payment status in a trusted account record. Atomically bind the payment ID to a single order so two parallel submissions cannot both fulfill it.

</details>

<details>
<summary><strong>04 · Verify a future two-asset report and Bitcoin commitment</strong></summary>

```ts
import { verifyReserves } from "@omnibus/reserve-verifier"

const result = await verifyReserves({
  signedReport,
  trustedKeys: verifierConfig.reportIssuerKeys,
  expectedSnapshot: selectedSnapshot,
  requiredSignatures: ["Ed25519", "ML-DSA-65"],
  bitcoinInscription,
  proofs: { BTC: btcProof, USDC: usdcProof },
  expectedBalances: { BTC: btcAtSnapshot, USDC: usdcAtSnapshot }
})

if (!result.signaturesValid || !result.anchorMatches) {
  throw new Error("Report or commitment verification failed")
}

for (const asset of ["BTC", "USDC"] as const) {
  const check = result.assets[asset]
  console.log(asset, check.balanceIncluded, check.coveragePercent)
}
```

Use an independently fetched Bitcoin record and account amounts from the selected snapshot. Report signature validity, publication, personal inclusion and coverage separately. See [Verify a snapshot offline](#verify-a-snapshot-offline) for the current command-line flow.

</details>

### Architecture

The service runs on Node.js, records entries in SQLite and settles USDC on Solana. Omnibus maintains the ledger. The issuer operates issued cards. A future Bitcoin integration would add a Bitcoin node and Lightning channels with separate operating liquidity.

<details>
<summary><strong>Proposed public modules and their responsibilities</strong></summary>

| Module | Responsibility |
| --- | --- |
| `sdk` | Expose accounts, balances, history and operations through one TypeScript client. |
| `handles` | Register a handle and resolve a payment recipient. |
| `ledger` | Model balances, reservations and internal transfers separately for each asset. |
| `solana-indexer` | Match native USDC deposits and withdrawals to finalized Solana transactions. |
| `bitcoin` | Manage address requests, confirmation tracking and withdrawal state. |
| `lightning` | Create and decode BOLT 11 invoices, estimate fees and track settlement. |
| `convert` | Return expiring quotes and confirm an agreed pair of amounts. |
| `token-benefits` | Check wallet ownership and eligibility for proposed service discounts. |
| `receipts` | Match payment documents against expected order details. |
| `quantum-proof` | Enforce document type, version, trusted key identity and both signatures. |
| `reserve-verifier` | Check reports, inclusion paths, asset coverage and future Bitcoin commitments. |
| `card-sandbox` | Simulate issuance, declines, delayed results, reservation releases and refunds. |

The proposed SDK would provide a separate sandbox and runnable examples. Important test cases include a changed destination, an expired quote, a duplicated payment, a revoked device, a missing signature, a modified proof and an attempt to treat a legacy document as v2.

</details>

### Public and private material

Keep real customer receipts, personal inclusion proofs, recovery files, private keys, issuer credentials and treasury configuration out of public issues and commits. Use synthetic data to demonstrate a problem. Even a valid signed receipt can expose payment details.

## Technical references

| Topic | Reading |
| --- | --- |
| Settlement | [Circle native USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses) · [Solana fees](https://solana.com/developers/docs/core/fees) |
| Signatures | [EdDSA and Ed25519](https://www.rfc-editor.org/rfc/rfc8032) · [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) |
| Lightning | [BOLT 11 invoice format](https://github.com/lightning/bolts/blob/master/11-payment-encoding.md) · [LND invoices](https://lightning.engineering/api-docs/api/lnd/lightning/add-invoice/) |
| Bitcoin | [Ordinals inscriptions](https://docs.ordinals.com/inscriptions.html) · [BIP 322 message signing](https://github.com/bitcoin/bips/blob/master/bip-0322.mediawiki) |
| Reserve proofs | [Merkle sum trees](https://vitalik.eth.limo/general/2022/11/19/proof_of_solvency.html) · [Limits of reserve proofs](https://bitcoinops.org/en/topics/proof-of-reserves/) |

---

<p align="center">
  <strong>Omnibus Cash</strong> &nbsp; · &nbsp;
  <a href="https://omnibus.cash">Website</a> &nbsp; · &nbsp;
  <a href="https://omnibus.cash/docs">Documentation</a> &nbsp; · &nbsp;
  <a href="https://omnibus.cash/quantum-proof">Quantum Proof</a>
</p>
