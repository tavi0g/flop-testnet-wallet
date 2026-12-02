<p align="center"><img src="docs/avatar.png" width="120" alt="FLOP Testnet Wallet icon" /></p>

# FLOP Testnet Wallet (unofficial)

**⬇ [Download the latest version](https://github.com/tavi0g/flop-testnet-wallet/releases/latest)** · then see [Install](#install)

A small browser extension for the **FLOP testnet**: create or import a wallet, see its balance and vouchers, claim testnet FLOP from the faucet, send FLOP, and take back FLOP left in a stuck compute channel.

> **This is not a Flop Labs product.** It is independent community software. It is not affiliated with, endorsed by, or supported by Flop Labs or the FLOP Network. "FLOP" is used here only to name the network the extension talks to. Use it at your own risk.

Testnet FLOP is a test token with no monetary value. Vouchers record testnet activity; they cannot be transferred.

## What it does

- **Create a wallet** with a 12-word recovery phrase (ed25519). The phrase is shown once; the wallet is created only after you confirm you wrote it down.
- **Import a wallet**
  - from a Polkadot-style JSON keystore (the wallet file of the official `flop` CLI, or any tool that exports the same format), `ed25519` or `sr25519`;
  - from a 64-character hex seed or a 12–24 word recovery phrase;
  - or add an address as **watch-only** (no key, nothing can be sent).
- **Show** the spendable balance, the voucher balances of the running campaign (Agent, and any other kind the wallet holds), the number of transactions sent, and recent transactions.
- **Claim from the faucet.** Signs the official testnet agent claim (`flop-faucet-agent/v1|<genesis>|<address>|<nonce>`) with the wallet's key and sends it to the faucet, following its published rules: a claim with no answer is repeated with the same nonce (never paid twice); a "busy" refusal is retried in the tab with a new nonce until the faucet answers. The faucet pays 1 FLOP on a wallet's first claim, then 10 FLOP per 24 hours once the previous grant was spent on inference.
- **Take back stuck FLOP.** Lists the compute channels the wallet opened (channel ids derived from the open transactions the explorer lists) and reads each one on chain. A channel past its deadline can be refunded to the wallet that opened it with the chain's own permissionless calls: `computeChannel.timeout` for an open channel past its lifetime, `computeChannel.expireForceOpen` for a forced open no miner acknowledged.
- **Send FLOP** to another address with `balances.transferKeepAlive`. The fee is estimated first and shown on a confirmation screen; the chain's current fee level is shown too.
- **Back up** a wallet: download its encrypted keystore file again.
- Several wallets can be kept side by side and switched between.
- **Popup or tab.** The toolbar icon opens a compact popup with the balance, vouchers and the send form. Importing, backing up and removing wallets happen in a full tab (a file picker would close a popup); the popup's ⤢ button opens it.

## Install

Chrome, Edge, Brave and other Chromium browsers:

1. Open the [latest release](https://github.com/tavi0g/flop-testnet-wallet/releases/latest), download `flop-testnet-wallet-<version>.zip` under **Assets**, and unzip it. (Or build `dist/` yourself, see below.)
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Press **Load unpacked** and choose the unzipped folder (or `dist/`).
4. On first install a tab opens to import a wallet. After that, click the extension's icon in the toolbar (pin it for quick access) to open the popup.

## How keys are handled

- A new wallet's recovery phrase is shown once and never stored. Only the encrypted keystore is kept.
- A wallet is stored as its **encrypted** JSON keystore, in the extension's own storage in this browser. A file you import is stored exactly as it came; a seed or phrase is encrypted at once with the password you set.
- The key is unlocked in memory only to sign (a transfer, a refund, a faucet claim), with the password typed for that action, and locked again when it is done. While a faucet claim is being retried, the key stays unlocked in that tab until the faucet answers or you press Stop. The password is never stored.
- There are no content scripts and nothing is injected into web pages. This is not a dApp wallet.
- Removing a wallet deletes its keystore from the browser. Keep a backup file somewhere else.

A browser extension is only as safe as the browser profile it runs in. Do not use it for anything of value.

## What it talks to

| Host | Why |
|---|---|
| `wss://testnet.flop.network` | The public testnet node: balance, vouchers, fee estimate, sending. The connection is refused unless the node reports the published testnet genesis hash `0x918abd58…43cfd800`. |
| `https://testnet.flopscan.io` | The public explorer: the list of recent transactions and of the channels the wallet opened, and links to them. |
| `https://faucet.flop.network` | The official testnet faucet: its `/chain` and `/limits`, and the signed claim when you press Claim. |

Nothing else is contacted. There is no analytics and no server of this project.

## Where the numbers come from

| Shown | Read from the chain |
|---|---|
| Balance | `system.account`: free balance, less any frozen part not covered by the reserve |
| Vouchers | `ledger.instruments` lists the campaign's instruments and who earns each; `assets.account(instrument, address)` holds the wallet's units |
| Fee level | `transactionPayment.nextFeeMultiplier` (1.0 is normal) |
| Fee of a transfer | the runtime's fee query (`paymentInfo`) for the exact transfer, before anything is signed |

## Build from source

Releases are built by GitHub Actions (`.github/workflows/release.yml`) when a version tag is pushed, so the zip on the release page is built from the code in this repository.


Node.js 20 or newer. The build bundles everything into one script; the extension loads nothing from the network except the chain data listed above.

```bash
npm install
```

```bash
npm run build
```

The unpacked extension is written to `dist/`, and a zip next to it.

The bundle is built from `@polkadot/api`, `@polkadot/keyring` and `@polkadot/util-crypto` at the versions pinned in `package.json`.

## Limits

- Testnet only. The network address and genesis hash are fixed in `src/wallet.js`.
- One transfer at a time, entered by hand. There is no batch sending.
- The public testnet node is often slow. The first connection can take a while; later ones reuse the saved runtime metadata.
- The page must stay open until a transfer is final.

## License

MIT. See [LICENSE](LICENSE).
