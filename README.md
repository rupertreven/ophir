# Ophir

**The Treasury Operating System for the Tokenized Economy.**

Ophir is an AI-native European treasury infrastructure company being built from Belgium.

We believe capital is becoming programmable, financial assets are becoming tokenized, and corporate treasury will increasingly be operated by software and AI agents.

Ophir's goal is to give companies one intelligent control layer across banks, digital cash, tokenized assets, accounting systems and treasury workflows — without requiring finance teams to understand blockchains, wallets or smart contracts.

## Mission

**Build the operating system for digital capital.**

## Principles

- Treasury first, not crypto first.
- Non-custodial by default.
- Compliance by design.
- AI-native from day one.
- API-first infrastructure.
- Start small in Belgium; build for Europe and the world.
- Automate aggressively and keep the human organization exceptionally lean.

## Status

Ophir is currently in the research, validation and product-definition phase.

See [`docs/founder-memo.md`](docs/founder-memo.md) and [`docs/business-plan.md`](docs/business-plan.md).

## Ophir Treasury pilot

The Dutch-language pilot lets finance teams model an EUR cash forecast, calculate deployable cash above an operating buffer, and compare a bank and tokenized scenario using the same principal. It supports CSV input, authenticated scenario workspaces, report export and pilot feedback. The public pilot is for fictional or anonymized data. A paid pilot with a real baseline is still needed to validate willingness to pay.

Run locally with Node.js 22.13 or later:

```sh
npm test
OPHIR_REGISTRATION=open npm start
```

Open http://localhost:3048. The local SQLite database defaults to `data/ophir.sqlite`. The public pilot uses an isolated Rupert data directory and Unix socket.

To build an immutable release after committing and testing:

```sh
mkdir -p /tmp/ophir-releases
node scripts/package-rupert.mjs ophir-pilot-001 /tmp/ophir-releases
```

Stage the emitted directory with the Rupert runtime uploader. Pass the printed source commit and manifest SHA-256 to Rupert's `runtime-validate` and `runtime-deploy` operations, then verify `/healthz` and `/__rupert_release` on the public hostname.

The model uses EUR, calendar dates and simple ACT/365 returns. It reports results before taxes and uses user-supplied timing and fee assumptions. Product suitability, investment execution, custody, and bank/ERP connections are outside the pilot.
